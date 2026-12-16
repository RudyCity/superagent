//! HTTP REST + SSE transport for the already-running SuperAgent Core.
//!
//! Deliberately dependency-light: plain `TcpStream` HTTP/1.1 with chunked
//! decoding. That covers the loopback `http://` Core this client attaches to;
//! `https://` remotes are rejected with a clear error instead of silently
//! downgrading. All protocol *logic* (arg parsing, event reduction, session
//! commands) lives in the Rune script (`attach.rn`); this module is only the
//! transport the script's host natives call into.

use serde_json::Value;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;

pub struct ClientConfig {
    pub base_url: String,
    pub port: u32,
    pub token: String,
}

struct ChunkedReader {
    inner: BufReader<TcpStream>,
    remaining: usize,
    need_crlf: bool,
    done: bool,
}

impl ChunkedReader {
    fn read_line(&mut self) -> io::Result<Vec<u8>> {
        let mut line = Vec::new();
        let n = self.inner.read_until(b'\n', &mut line)?;
        if n == 0 && line.is_empty() {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "eof in chunk"));
        }
        Ok(line)
    }

    fn read_chunk_size(&mut self) -> io::Result<usize> {
        let line = self.read_line()?;
        let text = String::from_utf8_lossy(&line);
        let size_text = text.trim().split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "bad chunk size"))?;
        if size == 0 {
            // Consume trailers up to the blank line.
            loop {
                let trailer = self.read_line()?;
                if trailer == b"\r\n" || trailer == b"\n" || trailer.is_empty() {
                    break;
                }
            }
        }
        Ok(size)
    }
}

impl Read for ChunkedReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.done {
            return Ok(0);
        }
        if self.remaining == 0 {
            if self.need_crlf {
                let _ = self.read_line();
                self.need_crlf = false;
            }
            self.remaining = self.read_chunk_size()?;
            if self.remaining == 0 {
                self.done = true;
                return Ok(0);
            }
        }
        let to_read = buf.len().min(self.remaining);
        let n = self.inner.read(&mut buf[..to_read])?;
        self.remaining -= n;
        if self.remaining == 0 {
            self.need_crlf = true;
        }
        Ok(n)
    }
}

enum BodyReader {
    Chunked(ChunkedReader),
    Limited(io::Take<BufReader<TcpStream>>),
    Plain(BufReader<TcpStream>),
}

impl Read for BodyReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            BodyReader::Chunked(r) => r.read(buf),
            BodyReader::Limited(r) => r.read(buf),
            BodyReader::Plain(r) => r.read(buf),
        }
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// Locate the end of the first complete SSE frame. Returns (frame_end, consumed).
fn frame_boundary(buf: &[u8]) -> Option<(usize, usize)> {
    let lf = find_subslice(buf, b"\n\n").map(|p| (p, p + 2));
    let crlf = find_subslice(buf, b"\r\n\r\n").map(|p| (p, p + 4));
    match (lf, crlf) {
        (Some(a), Some(b)) => Some(if a.1 <= b.1 { a } else { b }),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

fn parse_sse_frame(frame: &[u8]) -> Option<Value> {
    let text = String::from_utf8_lossy(frame);
    let mut data_lines: Vec<&str> = Vec::new();
    for line in text.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if let Some(rest) = line.strip_prefix("data:") {
            data_lines.push(rest.strip_prefix(' ').unwrap_or(rest));
        }
        // `: comment` keepalives and typed fields (event:/id:/retry:) carry no payload.
    }
    if data_lines.is_empty() {
        return None;
    }
    serde_json::from_str(&data_lines.join("\n")).ok()
}

/// Split a raw SSE buffer into parsed `data:` payloads; keeps the partial tail.
/// Kept as the tested pure-function counterpart of the streaming reader.
#[allow(dead_code)]
pub fn parse_sse_frames(buffer: &str) -> (Vec<Value>, String) {
    let mut bytes = buffer.as_bytes().to_vec();
    let mut events = Vec::new();
    while let Some((end, consumed)) = frame_boundary(&bytes) {
        if let Some(event) = parse_sse_frame(&bytes[..end]) {
            events.push(event);
        }
        bytes.drain(..consumed);
    }
    (events, String::from_utf8_lossy(&bytes).into_owned())
}

pub fn sanitize_header(value: &str) -> String {
    value.chars().filter(|c| *c != '\r' && *c != '\n').collect()
}

pub fn url_encode_component(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

pub struct Client {
    base_url: String,
    authority: String,
    connect_host: String,
    port: u32,
    prefix: String,
    is_https: bool,
    token: String,
    cwd: String,
}

pub struct Subscription {
    pub rx: mpsc::Receiver<Value>,
    closed: Arc<AtomicBool>,
}

impl Subscription {
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }
}

/// One raw HTTP round-trip outcome handed to the Rune script.
pub struct RawResponse {
    pub status: u32,
    pub body_text: String,
    /// Set when the request never reached the Core (connect/write/read error).
    pub transport_error: String,
}

impl Client {
    pub fn new(config: ClientConfig, cwd: String) -> Client {
        let base = &config.base_url;
        let lower = base.to_ascii_lowercase();
        let is_https = lower.starts_with("https://");
        let rest = base.split_once("://").map(|(_, r)| r).unwrap_or(base.as_str());
        let authority = rest.split('/').next().unwrap_or("").to_string();
        let prefix = rest[authority.len()..].to_string();
        let (connect_host, port) = if let Some(stripped) = authority.strip_prefix('[') {
            match stripped.split_once(']') {
                Some((host, tail)) => {
                    let p = tail
                        .strip_prefix(':')
                        .and_then(|s| s.parse::<u32>().ok())
                        .filter(|p| *p != 0)
                        .unwrap_or(config.port);
                    (host.to_string(), p)
                }
                None => (authority.clone(), config.port),
            }
        } else {
            match authority.rsplit_once(':') {
                Some((host, p)) if p.chars().all(|c| c.is_ascii_digit()) && !p.is_empty() => {
                    let parsed = p.parse::<u32>().unwrap_or(config.port);
                    (host.to_string(), if parsed == 0 { config.port } else { parsed })
                }
                _ => (authority.clone(), config.port),
            }
        };
        Client {
            base_url: base.clone(),
            authority,
            connect_host,
            port,
            prefix,
            is_https,
            token: config.token,
            cwd,
        }
    }

    fn ensure_http(&self) -> Result<(), String> {
        if self.is_https {
            return Err(
                "https Core URLs are not supported by the Rust attach client; use a loopback http:// Core URL"
                    .to_string(),
            );
        }
        Ok(())
    }

    fn open(
        &self,
        method: &str,
        path: &str,
        body: Option<&str>,
        accept: &str,
    ) -> Result<(u32, BodyReader), String> {
        self.ensure_http()?;
        let mut stream = TcpStream::connect((self.connect_host.as_str(), self.port as u16))
            .map_err(|e| format!("Could not connect to Core at {}: {e}", self.base_url))?;
        let _ = stream.set_read_timeout(Some(Duration::from_secs(60)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

        let mut head = format!("{method} {}{path} HTTP/1.1\r\n", self.prefix);
        head.push_str(&format!("Host: {}\r\n", sanitize_header(&self.authority)));
        if !self.token.is_empty() {
            head.push_str(&format!("Authorization: Bearer {}\r\n", sanitize_header(&self.token)));
        }
        head.push_str("x-client-mode: tline\r\n");
        head.push_str(&format!("x-workspace-path: {}\r\n", sanitize_header(&self.cwd)));
        head.push_str(&format!("Accept: {accept}\r\n"));
        head.push_str("Accept-Encoding: identity\r\n");
        head.push_str("Connection: close\r\n");
        if let Some(b) = body {
            head.push_str("Content-Type: application/json\r\n");
            head.push_str(&format!("Content-Length: {}\r\n", b.len()));
        }
        head.push_str("\r\n");

        stream.write_all(head.as_bytes()).map_err(|e| e.to_string())?;
        if let Some(b) = body {
            stream.write_all(b.as_bytes()).map_err(|e| e.to_string())?;
        }

        let mut reader = BufReader::with_capacity(8192, stream);
        let (status, headers) = read_status_and_headers(&mut reader)?;
        let is_chunked = headers.iter().any(|(k, v)| {
            k.eq_ignore_ascii_case("transfer-encoding")
                && v.to_ascii_lowercase().contains("chunked")
        });
        let content_length = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
            .and_then(|(_, v)| v.trim().parse::<u64>().ok());
        let body_reader = if is_chunked {
            BodyReader::Chunked(ChunkedReader {
                inner: reader,
                remaining: 0,
                need_crlf: false,
                done: false,
            })
        } else if let Some(len) = content_length {
            BodyReader::Limited(reader.take(len))
        } else {
            BodyReader::Plain(reader)
        };
        Ok((status, body_reader))
    }

    /// Perform one request and return the raw outcome; error mapping
    /// (status → message) is the Rune script's job, mirroring `thinClientCore`.
    pub fn raw_request(&self, method: &str, path: &str, body: Option<&str>) -> RawResponse {
        match self.open(method, path, body, "application/json") {
            Ok((status, mut reader)) => {
                let mut bytes = Vec::new();
                match reader.read_to_end(&mut bytes) {
                    Ok(_) => RawResponse {
                        status,
                        body_text: String::from_utf8_lossy(&bytes).into_owned(),
                        transport_error: String::new(),
                    },
                    Err(e) => RawResponse {
                        status: 0,
                        body_text: String::new(),
                        transport_error: e.to_string(),
                    },
                }
            }
            Err(e) => RawResponse {
                status: 0,
                body_text: String::new(),
                transport_error: e,
            },
        }
    }

    /// Subscribe to the Core SSE bus. Reconnect is the caller's job; transport
    /// failures simply end the stream (matching the TypeScript client).
    pub fn subscribe(&self, session_id: Option<&str>) -> Subscription {
        let closed = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::channel::<Value>();
        let path = match session_id.filter(|s| !s.is_empty()) {
            Some(id) => format!("/api/events?sessionId={}", url_encode_component(id)),
            None => "/api/events".to_string(),
        };
        let authority = self.authority.clone();
        let connect_host = self.connect_host.clone();
        let port = self.port;
        let prefix = self.prefix.clone();
        let token = self.token.clone();
        let cwd = self.cwd.clone();
        let closed_thread = closed.clone();
        std::thread::spawn(move || {
            let Ok(mut stream) = TcpStream::connect((connect_host.as_str(), port as u16)) else {
                return;
            };
            let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
            let mut head = format!("GET {prefix}{path} HTTP/1.1\r\n");
            head.push_str(&format!("Host: {}\r\n", sanitize_header(&authority)));
            if !token.is_empty() {
                head.push_str(&format!("Authorization: Bearer {}\r\n", sanitize_header(&token)));
            }
            head.push_str("x-client-mode: tline\r\n");
            head.push_str(&format!("x-workspace-path: {}\r\n", sanitize_header(&cwd)));
            head.push_str("Accept: text/event-stream\r\n");
            head.push_str("Accept-Encoding: identity\r\n");
            head.push_str("Connection: close\r\n\r\n");
            if stream.write_all(head.as_bytes()).is_err() {
                return;
            }
            let mut reader = BufReader::with_capacity(8192, stream);
            let Ok((status, headers)) = read_status_and_headers(&mut reader) else {
                return;
            };
            if !(200..300).contains(&status) {
                return;
            }
            let is_chunked = headers.iter().any(|(k, v)| {
                k.eq_ignore_ascii_case("transfer-encoding")
                    && v.to_ascii_lowercase().contains("chunked")
            });
            let content_length = headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
                .and_then(|(_, v)| v.trim().parse::<u64>().ok());
            let mut body: BodyReader = if is_chunked {
                BodyReader::Chunked(ChunkedReader {
                    inner: reader,
                    remaining: 0,
                    need_crlf: false,
                    done: false,
                })
            } else if let Some(len) = content_length {
                BodyReader::Limited(reader.take(len))
            } else {
                BodyReader::Plain(reader)
            };
            let mut buffer: Vec<u8> = Vec::new();
            let mut chunk = [0u8; 8192];
            'read_loop: loop {
                if closed_thread.load(Ordering::SeqCst) {
                    break;
                }
                match body.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        buffer.extend_from_slice(&chunk[..n]);
                        while let Some((end, consumed)) = frame_boundary(&buffer) {
                            if let Some(event) = parse_sse_frame(&buffer[..end]) {
                                if tx.send(event).is_err() {
                                    break 'read_loop;
                                }
                            }
                            buffer.drain(..consumed);
                        }
                    }
                    Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {
                        continue;
                    }
                    Err(_) => break,
                }
            }
        });
        Subscription { rx, closed }
    }
}

fn read_status_and_headers(
    reader: &mut BufReader<TcpStream>,
) -> Result<(u32, Vec<(String, String)>), String> {
    let mut status_line = Vec::new();
    let n = reader
        .read_until(b'\n', &mut status_line)
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err("empty response from Core".to_string());
    }
    let text = String::from_utf8_lossy(&status_line);
    let status: u32 = text
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("bad status line: {}", text.trim()))?;
    let mut headers = Vec::new();
    loop {
        let mut line = Vec::new();
        let n = reader.read_until(b'\n', &mut line).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        let text = String::from_utf8_lossy(&line);
        let trimmed = text.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            headers.push((name.trim().to_string(), value.trim().to_string()));
        }
    }
    Ok((status, headers))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sse_frames_split_and_keep_partial_tail() {
        let buffer = ": connected\n\ndata: {\"a\":1}\n\ndata: {\"type\":\"x\"}\npartial";
        let (events, rest) = parse_sse_frames(buffer);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0], json!({"a": 1}));
        assert_eq!(rest, "data: {\"type\":\"x\"}\npartial");
    }

    #[test]
    fn sse_frames_join_multiline_data_and_handle_crlf() {
        let buffer = "data: {\"a\":\r\ndata: 1}\r\n\r\n";
        let (events, rest) = parse_sse_frames(buffer);
        assert_eq!(events, vec![json!({"a": 1})]);
        assert_eq!(rest, "");
    }

    #[test]
    fn url_encoding_keeps_unreserved() {
        assert_eq!(url_encode_component("sess_1/x y"), "sess_1%2Fx%20y");
        assert_eq!(url_encode_component("a+b=&"), "a%2Bb%3D%26");
    }
}
