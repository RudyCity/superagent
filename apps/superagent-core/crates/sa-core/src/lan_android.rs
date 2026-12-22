//! Android LAN controller: pinned TLS 1.3 transport, device/session registry,
//! bounded semantic screen/input operations and operator-grant authorization.
//!
//! Protocol source of truth: `src/core/lanRemote/transport.ts` (target side) and
//! `src/core/lanRemote/controller.ts` (controller side). One request per TLS
//! connection, newline-delimited JSON, full SHA-256 certificate pinning.
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpStream;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub(crate) const LAN_PORT: u16 = 17845;
const MAX_REPLY_BYTES: usize = 512 * 1024;
const MAX_GRANT_BYTES: u64 = 64 * 1024;
const MAX_ELEMENT_PATH: usize = 48;
const MAX_INPUT_TEXT: usize = 160;

#[derive(Clone, Debug)]
struct Device {
    id: String,
    host: String,
    port: u16,
    fingerprint: String,
    label: String,
    platform: String,
    pair_id: String,
    pair_token: String,
    session_id: Option<String>,
    session_token: Option<String>,
}

fn devices() -> &'static Mutex<HashMap<String, Device>> {
    static DEVICES: OnceLock<Mutex<HashMap<String, Device>>> = OnceLock::new();
    DEVICES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Local opaque device handle. It is not a credential: the pair/session tokens
/// come from the target. Built without an extra RNG dependency.
fn new_device_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let sequence = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut hasher = Sha256::new();
    hasher.update(nanos.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(sequence.to_le_bytes());
    let digest = hasher.finalize();
    let hex: String = digest
        .iter()
        .take(16)
        .map(|b| format!("{b:02x}"))
        .collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

fn config_dir() -> std::path::PathBuf {
    if let Ok(value) = std::env::var("SUPERAGENT_CONFIG_DIR") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return std::path::PathBuf::from(trimmed);
        }
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    std::path::PathBuf::from(home).join(".superagent-r")
}

// ---------------------------------------------------------------------------
// Pinned TLS 1.3 client
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct PinnedCert {
    fingerprint: Vec<u8>,
    provider: Arc<rustls::crypto::CryptoProvider>,
}

impl rustls::client::danger::ServerCertVerifier for PinnedCert {
    fn verify_server_cert(
        &self,
        end_entity: &rustls::pki_types::CertificateDer<'_>,
        _intermediates: &[rustls::pki_types::CertificateDer<'_>],
        _server_name: &rustls::pki_types::ServerName<'_>,
        _ocsp_response: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        let digest = Sha256::digest(end_entity.as_ref());
        if digest.as_slice() != self.fingerprint.as_slice() {
            return Err(rustls::Error::General(
                "LAN certificate fingerprint mismatch".to_string(),
            ));
        }
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

fn tls_config(fingerprint: &str) -> Result<Arc<rustls::ClientConfig>, String> {
    let raw = hex_bytes(fingerprint)
        .ok_or_else(|| "Provide the complete 64-character fingerprint displayed on the target.".to_string())?;
    if raw.len() != 32 {
        return Err("Provide the complete 64-character fingerprint displayed on the target.".to_string());
    }
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| format!("LAN TLS configuration rejected: {e}"))?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(PinnedCert {
            fingerprint: raw,
            provider,
        }))
        .with_no_client_auth();
    Ok(Arc::new(config))
}

fn hex_bytes(value: &str) -> Option<Vec<u8>> {
    if value.len() % 2 != 0 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = Vec::with_capacity(value.len() / 2);
    let bytes = value.as_bytes();
    for pair in bytes.chunks(2) {
        let hi = (pair[0] as char).to_digit(16)?;
        let lo = (pair[1] as char).to_digit(16)?;
        out.push((hi * 16 + lo) as u8);
    }
    Some(out)
}

fn exchange(
    host: &str,
    port: u16,
    fingerprint: &str,
    body: &Value,
    max_wait: Duration,
) -> Result<Vec<Value>, String> {
    let config = tls_config(fingerprint)?;
    let tcp = TcpStream::connect((host, port))
        .map_err(|e| format!("LAN connection failed: {e}"))?;
    tcp.set_read_timeout(Some(max_wait))
        .map_err(|e| format!("LAN timeout setup failed: {e}"))?;
    tcp.set_write_timeout(Some(max_wait))
        .map_err(|e| format!("LAN timeout setup failed: {e}"))?;
    let _ = tcp.set_nodelay(true);
    let name = rustls::pki_types::ServerName::try_from(host.to_string())
        .map_err(|_| "LAN target name is invalid.".to_string())?;
    let conn = rustls::ClientConnection::new(config, name)
        .map_err(|e| format!("LAN TLS handshake rejected: {e}"))?;
    let mut stream = rustls::StreamOwned::new(conn, tcp);

    let mut line = serde_json::to_string(body).map_err(|_| "LAN request is not serializable.".to_string())?;
    line.push('\n');
    stream
        .write_all(line.as_bytes())
        .map_err(|e| format!("LAN request write failed: {e}"))?;
    stream
        .flush()
        .map_err(|e| format!("LAN request write failed: {e}"))?;

    let mut reader = BufReader::new(stream);
    let mut frames: Vec<Value> = Vec::new();
    let mut total = 0usize;
    loop {
        let mut buffer = String::new();
        match reader.read_line(&mut buffer) {
            Ok(0) => break,
            Ok(n) => {
                total += n;
                if total > MAX_REPLY_BYTES {
                    return Err("Excessive LAN protocol output.".to_string());
                }
                let trimmed = buffer.trim_end_matches(['\r', '\n']);
                if trimmed.is_empty() {
                    continue;
                }
                let frame: Value = serde_json::from_str(trimmed)
                    .map_err(|_| "Malformed LAN reply.".to_string())?;
                let event = frame
                    .get("event")
                    .and_then(|v| v.as_str())
                    .map(|v| v.to_string());
                let denied = frame.get("ok").and_then(|v| v.as_bool()) == Some(false)
                    && event.as_deref() != Some("done");
                let error_text = frame
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Operation denied.")
                    .to_string();
                let complete = event.as_deref() == Some("done")
                    || (frame.get("ok").is_some() && event.as_deref() != Some("output"));
                frames.push(frame);
                if denied {
                    return Err(error_text);
                }
                if complete {
                    break;
                }
            }
            Err(error) => {
                if frames.is_empty() {
                    return Err(format!("LAN reply failed: {error}"));
                }
                break;
            }
        }
    }
    if frames.is_empty() {
        return Err("Target closed the connection without a response.".to_string());
    }
    Ok(frames)
}

// ---------------------------------------------------------------------------
// Operator grant (Agent Control Grant) reader
// ---------------------------------------------------------------------------

/// Reads the operator-issued grant store written by the Tray/CLI. A grant is
/// required for agent-driven Android input; pairing, listing and closing stay
/// available without one so an operator can always revoke access.
fn agent_grant_allows(device: &Device, action: &str) -> Result<(), String> {
    let path = config_dir().join("agent-control-grants.json");
    let metadata = match std::fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(_) => {
            return Err("AGENT_CONTROL_GRANT_MISSING: no operator grant exists for this Android device.".to_string())
        }
    };
    if !metadata.file_type().is_file() || metadata.file_type().is_symlink() || metadata.len() > MAX_GRANT_BYTES {
        return Err("AGENT_CONTROL_STORE_INVALID: operator grant store is not a bounded regular file.".to_string());
    }
    let text = std::fs::read_to_string(&path)
        .map_err(|_| "AGENT_CONTROL_STORE_INVALID: operator grant store is unreadable.".to_string())?;
    let store: Value = serde_json::from_str(&text)
        .map_err(|_| "AGENT_CONTROL_STORE_INVALID: operator grant store JSON is invalid.".to_string())?;
    let grants = store
        .get("grants")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "AGENT_CONTROL_STORE_INVALID: operator grant store shape is invalid.".to_string())?;
    let now = now_ms();
    for grant in grants {
        let target = grant.get("target");
        let kind = target.and_then(|t| t.get("kind")).and_then(|v| v.as_str());
        let device_id = target.and_then(|t| t.get("deviceId")).and_then(|v| v.as_str());
        let fingerprint = target.and_then(|t| t.get("fingerprint")).and_then(|v| v.as_str());
        if kind != Some("android")
            || device_id != Some(device.id.as_str())
            || fingerprint.map(|f| f.eq_ignore_ascii_case(&device.fingerprint)) != Some(true)
        {
            continue;
        }
        let expires = grant.get("expiresAt").and_then(|v| v.as_u64()).unwrap_or(0);
        if expires <= now {
            return Err("AGENT_CONTROL_GRANT_EXPIRED: operator grant expired; request a new approval.".to_string());
        }
        let allowed = grant
            .get("actions")
            .and_then(|v| v.as_array())
            .map(|list| list.iter().any(|a| a.as_str() == Some(action)))
            .unwrap_or(false);
        if !allowed {
            return Err(format!(
                "AGENT_CONTROL_ACTION_NOT_GRANTED: action '{action}' is not covered by the operator grant."
            ));
        }
        return Ok(());
    }
    Err("AGENT_CONTROL_GRANT_MISSING: no operator grant exists for this Android device.".to_string())
}

// ---------------------------------------------------------------------------
// Device and session lifecycle
// ---------------------------------------------------------------------------

fn authenticated(id: &str) -> Result<Device, String> {
    let guard = devices().lock().map_err(|_| "LAN device registry unavailable.".to_string())?;
    let device = guard
        .get(id)
        .cloned()
        .ok_or_else(|| "Unknown LAN handle. Pair this laptop again.".to_string())?;
    if device.platform != "android" {
        return Err("Screen control requires an Android LAN Client.".to_string());
    }
    if device.session_id.is_none() || device.session_token.is_none() {
        return Err("Open a user-approved support session first.".to_string());
    }
    Ok(device)
}

pub(crate) fn list() -> String {
    let guard = match devices().lock() {
        Ok(guard) => guard,
        Err(_) => return "[]".to_string(),
    };
    let mut items: Vec<Value> = guard
        .values()
        .map(|d| {
            json!({
                "id": d.id,
                "host": d.host,
                "port": d.port,
                "fingerprint": d.fingerprint,
                "label": d.label,
                "platform": d.platform,
                "paired": true,
                "connected": d.session_token.is_some(),
                "transport": "lan",
            })
        })
        .collect();
    items.sort_by(|a, b| {
        a.get("label").and_then(|v| v.as_str()).unwrap_or("")
            .cmp(b.get("label").and_then(|v| v.as_str()).unwrap_or(""))
    });
    serde_json::to_string_pretty(&Value::Array(items)).unwrap_or_else(|_| "[]".to_string())
}

pub(crate) fn pair(
    host: &str,
    port: u16,
    code: &str,
    fingerprint: &str,
    controller: &str,
    segment_tag: Option<&str>,
) -> Result<String, String> {
    if code.len() != 8 || !code.bytes().all(|b| b.is_ascii_digit()) {
        return Err("Expected an 8-digit pairing code.".to_string());
    }
    let mut request = json!({
        "op": "pair",
        "code": code,
        "label": controller.chars().take(60).collect::<String>(),
    });
    if let Some(tag) = segment_tag {
        request["segmentTag"] = Value::String(tag.to_string());
    }
    let frames = exchange(host, port, fingerprint, &request, Duration::from_secs(120))?;
    let reply = frames.first().ok_or_else(|| "Pairing failed.".to_string())?;
    if let Some(tag) = segment_tag {
        if reply.get("segmentTag").and_then(|v| v.as_str()) != Some(tag) {
            return Err("Pairing network segment mismatch.".to_string());
        }
    }
    let pair_id = reply
        .get("pairId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Pairing failed.".to_string())?
        .to_string();
    let pair_token = reply
        .get("pairToken")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Pairing failed.".to_string())?
        .to_string();
    let platform = if reply.get("platform").and_then(|v| v.as_str()) == Some("android") {
        "android"
    } else {
        "windows"
    };
    let device_name = reply
        .get("deviceName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control())
        .take(60)
        .collect::<String>();
    let label = if device_name.trim().is_empty() {
        format!("{} LAN Client ({host})", if platform == "android" { "Android" } else { "Windows" })
    } else {
        device_name.trim().to_string()
    };
    let id = new_device_id();
    let device = Device {
        id: id.clone(),
        host: host.to_string(),
        port,
        fingerprint: fingerprint.to_ascii_lowercase(),
        label: label.clone(),
        platform: platform.to_string(),
        pair_id,
        pair_token,
        session_id: None,
        session_token: None,
    };
    devices()
        .lock()
        .map_err(|_| "LAN device registry unavailable.".to_string())?
        .insert(id.clone(), device);
    Ok(json!({
        "id": id,
        "host": host,
        "port": port,
        "fingerprint": fingerprint.to_ascii_lowercase(),
        "label": label,
        "platform": platform,
        "paired": true,
        "connected": false,
        "transport": "lan",
    })
    .to_string())
}

pub(crate) fn open_session(id: &str) -> Result<String, String> {
    let device = {
        let guard = devices().lock().map_err(|_| "LAN device registry unavailable.".to_string())?;
        guard
            .get(id)
            .cloned()
            .ok_or_else(|| "Unknown LAN handle. Pair this laptop again.".to_string())?
    };
    if device.session_id.is_some() || device.session_token.is_some() {
        return Err("Device session already open or awaiting owner approval.".to_string());
    }
    let frames = exchange(
        &device.host,
        device.port,
        &device.fingerprint,
        &json!({"op": "open", "pairId": device.pair_id, "pairToken": device.pair_token}),
        Duration::from_secs(120),
    )?;
    let reply = frames.first().ok_or_else(|| "Session approval failed.".to_string())?;
    let session_id = reply
        .get("sessionId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Session approval failed.".to_string())?
        .to_string();
    let session_token = reply
        .get("sessionToken")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Session approval failed.".to_string())?
        .to_string();
    {
        let mut guard = devices().lock().map_err(|_| "LAN device registry unavailable.".to_string())?;
        let entry = guard
            .get_mut(id)
            .ok_or_else(|| "Device was revoked during approval.".to_string())?;
        entry.session_id = Some(session_id);
        entry.session_token = Some(session_token);
    }
    Ok(json!({
        "id": device.id,
        "host": device.host,
        "port": device.port,
        "fingerprint": device.fingerprint,
        "label": device.label,
        "platform": device.platform,
        "paired": true,
        "connected": true,
    })
    .to_string())
}

pub(crate) fn close_session(id: &str) -> Result<String, String> {
    let device = authenticated_optional_session(id)?;
    if let (Some(session_id), Some(session_token)) = (&device.session_id, &device.session_token) {
        let _ = exchange(
            &device.host,
            device.port,
            &device.fingerprint,
            &json!({
                "op": "close",
                "pairId": device.pair_id,
                "pairToken": device.pair_token,
                "sessionId": session_id,
                "sessionToken": session_token,
            }),
            Duration::from_secs(15),
        );
    }
    let mut guard = devices().lock().map_err(|_| "LAN device registry unavailable.".to_string())?;
    if let Some(entry) = guard.get_mut(id) {
        entry.session_id = None;
        entry.session_token = None;
    }
    Ok(json!({"ok": true, "closed": true}).to_string())
}

fn authenticated_optional_session(id: &str) -> Result<Device, String> {
    let guard = devices().lock().map_err(|_| "LAN device registry unavailable.".to_string())?;
    guard
        .get(id)
        .cloned()
        .ok_or_else(|| "Unknown LAN handle. Pair this laptop again.".to_string())
}

pub(crate) fn revoke(id: &str) -> String {
    let removed = devices()
        .lock()
        .map(|mut guard| guard.remove(id).is_some())
        .unwrap_or(false);
    json!({"ok": true, "revoked": removed, "deviceId": id}).to_string()
}

// ---------------------------------------------------------------------------
// Android screen / schema / element / input
// ---------------------------------------------------------------------------

fn session_body(device: &Device, op: &str) -> Value {
    json!({
        "op": op,
        "pairId": device.pair_id,
        "pairToken": device.pair_token,
        "sessionId": device.session_id,
        "sessionToken": device.session_token,
    })
}

pub(crate) fn screen(id: &str) -> Result<String, String> {
    let device = authenticated(id)?;
    agent_grant_allows(&device, "frame")?;
    let frames = exchange(
        &device.host,
        device.port,
        &device.fingerprint,
        &session_body(&device, "screen"),
        Duration::from_secs(8),
    )?;
    let done_ok = frames
        .iter()
        .any(|f| f.get("event").and_then(|v| v.as_str()) == Some("done")
            && f.get("ok").and_then(|v| v.as_bool()) == Some(true));
    let frame = frames
        .iter()
        .find(|f| f.get("event").and_then(|v| v.as_str()) == Some("frame"))
        .ok_or_else(|| "Android screen capture is not available or not approved.".to_string())?;
    if !done_ok {
        return Err("Android screen capture is not available or not approved.".to_string());
    }
    let width = frame.get("width").and_then(|v| v.as_i64()).unwrap_or(0);
    let height = frame.get("height").and_then(|v| v.as_i64()).unwrap_or(0);
    let data = frame.get("data").and_then(|v| v.as_str()).unwrap_or("");
    let mime = frame.get("mime").and_then(|v| v.as_str()).unwrap_or("");
    let valid_base64 = !data.is_empty()
        && data.len() <= 290_000
        && data
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=');
    if mime != "image/jpeg" || !(1..=480).contains(&width) || !(1..=1080).contains(&height) || !valid_base64 {
        return Err("Invalid or oversized screen frame.".to_string());
    }
    Ok(json!({"mime": mime, "width": width, "height": height, "data": data}).to_string())
}

pub(crate) fn schema(id: &str, known_revision: i64) -> Result<String, String> {
    let device = authenticated(id)?;
    agent_grant_allows(&device, "schema")?;
    if !(0..=1_000_000_000).contains(&known_revision) {
        return Err("Invalid last-known UI schema revision.".to_string());
    }
    let mut body = session_body(&device, "schema");
    body["knownRevision"] = json!(known_revision);
    let frames = exchange(
        &device.host,
        device.port,
        &device.fingerprint,
        &body,
        Duration::from_secs(5),
    )?;
    let done_ok = frames
        .iter()
        .any(|f| f.get("event").and_then(|v| v.as_str()) == Some("done")
            && f.get("ok").and_then(|v| v.as_bool()) == Some(true));
    let snapshot = frames
        .iter()
        .find(|f| f.get("event").and_then(|v| v.as_str()) == Some("schema"))
        .and_then(|f| f.get("schema"))
        .cloned()
        .ok_or_else(|| "Invalid Android schema response.".to_string())?;
    if !done_ok {
        return Err("Invalid Android schema response.".to_string());
    }
    let revision = snapshot.get("revision").and_then(|v| v.as_i64()).unwrap_or(-1);
    let changed = snapshot.get("changed").and_then(|v| v.as_bool());
    if !(1..=1_000_000_000).contains(&revision) || changed.is_none() {
        return Err("Invalid Android schema response.".to_string());
    }
    if changed == Some(false) {
        if revision != known_revision || snapshot.get("nodes").is_some() {
            return Err("Invalid unchanged schema.".to_string());
        }
        return Ok(json!({"version": 1, "revision": known_revision, "changed": false}).to_string());
    }
    let width = snapshot.get("width").and_then(|v| v.as_i64()).unwrap_or(0);
    let height = snapshot.get("height").and_then(|v| v.as_i64()).unwrap_or(0);
    let nodes = snapshot
        .get("nodes")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "Invalid UI schema bounds.".to_string())?;
    if !(1..=10_000).contains(&width) || !(1..=10_000).contains(&height) || nodes.len() > 96 {
        return Err("Invalid UI schema bounds.".to_string());
    }
    for node in nodes {
        if !node_is_valid(node) {
            return Err("Malformed Android UI node.".to_string());
        }
    }
    Ok(snapshot.to_string())
}

fn node_is_valid(node: &Value) -> bool {
    let id = node.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let role = node.get("role").and_then(|v| v.as_str()).unwrap_or("");
    let resource_ok = match node.get("resource").and_then(|v| v.as_str()) {
        None => true,
        Some(value) => {
            !value.is_empty()
                && value.len() <= 48
                && value
                    .bytes()
                    .enumerate()
                    .all(|(i, b)| if i == 0 { b.is_ascii_alphabetic() || b == b'_' } else { b.is_ascii_alphanumeric() || b == b'_' || b == b'.' || b == b'-' })
        }
    };
    let bounds_ok = node
        .get("bounds")
        .map(|b| {
            ["x", "y", "w", "h"].iter().all(|k| {
                b.get(*k)
                    .and_then(|v| v.as_f64())
                    .map(|n| n.is_finite() && (0.0..=1.0).contains(&n))
                    .unwrap_or(false)
            }) && b.get("w").and_then(|v| v.as_f64()).unwrap_or(0.0) > 0.0
                && b.get("h").and_then(|v| v.as_f64()).unwrap_or(0.0) > 0.0
        })
        .unwrap_or(false);
    let flags_ok = ["clickable", "enabled", "editable", "scrollable", "focused"]
        .iter()
        .all(|k| node.get(*k).and_then(|v| v.as_bool()).is_some());
    element_path_ok(id)
        && !role.is_empty()
        && role.len() <= 24
        && role.bytes().all(|b| b.is_ascii_lowercase() || b == b'-')
        && resource_ok
        && bounds_ok
        && flags_ok
}

fn element_path_ok(value: &str) -> bool {
    if value.is_empty() || value.len() > MAX_ELEMENT_PATH {
        return false;
    }
    let mut rest = value;
    if !rest.starts_with('0') {
        return false;
    }
    rest = &rest[1..];
    while let Some(tail) = rest.strip_prefix('.') {
        let digits: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
        if digits.is_empty() || digits.len() > 2 {
            return false;
        }
        rest = &tail[digits.len()..];
    }
    rest.is_empty()
}

pub(crate) fn element_click(id: &str, revision: i64, element_id: &str) -> Result<String, String> {
    let device = authenticated(id)?;
    agent_grant_allows(&device, "element")?;
    if !(1..=1_000_000_000).contains(&revision) {
        return Err("Invalid UI schema revision.".to_string());
    }
    if !element_path_ok(element_id) {
        return Err("Invalid UI element path.".to_string());
    }
    let mut body = session_body(&device, "element");
    body["kind"] = json!("click");
    body["revision"] = json!(revision);
    body["elementId"] = json!(element_id);
    let frames = exchange(
        &device.host,
        device.port,
        &device.fingerprint,
        &body,
        Duration::from_secs(5),
    )?;
    let reply = frames.first().ok_or_else(|| "Android refused stale or unauthorized element click.".to_string())?;
    if reply.get("ok").and_then(|v| v.as_bool()) != Some(true)
        || reply.get("accepted").and_then(|v| v.as_bool()) != Some(true)
        || reply.get("kind").and_then(|v| v.as_str()) != Some("click")
    {
        return Err("Android refused stale or unauthorized element click.".to_string());
    }
    Ok(json!({"ok": true, "kind": "click"}).to_string())
}

pub(crate) fn input(id: &str, args: &Value) -> Result<String, String> {
    let device = authenticated(id)?;
    agent_grant_allows(&device, "input")?;
    let kind = args.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    let command = match kind {
        "tap" | "swipe" => {
            let coords = if kind == "tap" {
                vec!["x", "y"]
            } else {
                vec!["x", "y", "endX", "endY"]
            };
            let mut out = json!({"kind": kind});
            for key in coords {
                let value = args
                    .get(key)
                    .and_then(|v| v.as_f64())
                    .ok_or_else(|| "Input coordinate out of bounds.".to_string())?;
                if !value.is_finite() || !(0.0..=1.0).contains(&value) {
                    return Err("Input coordinate out of bounds.".to_string());
                }
                out[key] = json!(value);
            }
            if kind == "swipe" {
                let duration = args.get("durationMs").and_then(|v| v.as_i64()).unwrap_or(-1);
                if !(100..=1500).contains(&duration) {
                    return Err("Invalid swipe duration.".to_string());
                }
                out["durationMs"] = json!(duration);
            }
            out
        }
        "text" => {
            let text = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
            if text.is_empty() || text.chars().count() > MAX_INPUT_TEXT || text.contains('\n') || text.contains('\r') {
                return Err(format!(
                    "Remote text must be 1-{MAX_INPUT_TEXT} characters and contain no newline."
                ));
            }
            json!({"kind": "text", "text": text})
        }
        "back" | "home" | "recents" => json!({"kind": kind}),
        _ => return Err("Invalid Android input operation.".to_string()),
    };
    let mut body = session_body(&device, "input");
    if let (Some(map), Some(target)) = (command.as_object(), body.as_object_mut()) {
        for (key, value) in map {
            target.insert(key.clone(), value.clone());
        }
    }
    let frames = exchange(
        &device.host,
        device.port,
        &device.fingerprint,
        &body,
        Duration::from_secs(8),
    )?;
    let reply = frames
        .first()
        .ok_or_else(|| "Android did not accept the input. Check Accessibility and on-phone consent.".to_string())?;
    if reply.get("ok").and_then(|v| v.as_bool()) != Some(true)
        || reply.get("accepted").and_then(|v| v.as_bool()) != Some(true)
        || reply.get("kind").and_then(|v| v.as_str()) != Some(kind)
    {
        return Err("Android did not accept the input. Check Accessibility and on-phone consent.".to_string());
    }
    Ok(json!({"ok": true, "kind": kind}).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn element_paths_accept_bounded_accessibility_paths() {
        assert!(element_path_ok("0"));
        assert!(element_path_ok("0.1.2"));
        assert!(element_path_ok("0.12.3.4.5.6.7.8.9.10.11.12"));
        assert!(!element_path_ok(""));
        assert!(!element_path_ok("1.2"));
        assert!(!element_path_ok("0."));
        assert!(!element_path_ok("0.123"));
        assert!(!element_path_ok("0.a"));
        assert!(!element_path_ok("../0"));
    }

    #[test]
    fn hex_pin_requires_exactly_32_bytes() {
        assert_eq!(hex_bytes(&"ab".repeat(32)).map(|v| v.len()), Some(32));
        assert!(hex_bytes("abc").is_none());
        assert!(hex_bytes(&"zz".repeat(32)).is_none());
        assert!(tls_config("short").is_err());
        assert!(tls_config(&"ab".repeat(32)).is_ok());
    }

    #[test]
    fn schema_nodes_reject_password_like_or_malformed_payloads() {
        let valid = json!({
            "id": "0.1", "role": "button",
            "bounds": {"x": 0.1, "y": 0.1, "w": 0.2, "h": 0.1},
            "clickable": true, "enabled": true, "editable": false,
            "scrollable": false, "focused": false
        });
        assert!(node_is_valid(&valid));
        let mut out_of_range = valid.clone();
        out_of_range["bounds"]["x"] = json!(1.5);
        assert!(!node_is_valid(&out_of_range));
        let mut missing_flag = valid.clone();
        missing_flag.as_object_mut().unwrap().remove("focused");
        assert!(!node_is_valid(&missing_flag));
        let mut bad_role = valid.clone();
        bad_role["role"] = json!("BUTTON");
        assert!(!node_is_valid(&bad_role));
        let mut bad_resource = valid;
        bad_resource["resource"] = json!("../secret");
        assert!(!node_is_valid(&bad_resource));
    }

    #[test]
    fn grant_store_denies_without_operator_approval() {
        let dir = std::env::temp_dir().join(format!(
            "lan-grant-{}-{}",
            std::process::id(),
            new_device_id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let previous = std::env::var("SUPERAGENT_CONFIG_DIR").ok();
        std::env::set_var("SUPERAGENT_CONFIG_DIR", &dir);
        let device = Device {
            id: "123e4567-e89b-12d3-a456-426614174000".to_string(),
            host: "192.168.1.5".to_string(),
            port: 17845,
            fingerprint: "ab".repeat(32),
            label: "Phone".to_string(),
            platform: "android".to_string(),
            pair_id: "p".to_string(),
            pair_token: "t".to_string(),
            session_id: Some("s".to_string()),
            session_token: Some("k".to_string()),
        };
        assert!(agent_grant_allows(&device, "input").is_err());

        let now = now_ms();
        let store = json!({
            "version": 1,
            "grants": [{
                "version": 1,
                "id": "318f3277-3edd-4e56-b777-6dd18769d5df",
                "target": {"kind": "android", "deviceId": device.id, "fingerprint": device.fingerprint},
                "actions": ["input", "tap", "schema"],
                "createdAt": now,
                "expiresAt": now + 60_000,
                "createdBy": "operator",
                "projectDirectory": null
            }],
            "audit": []
        });
        std::fs::write(dir.join("agent-control-grants.json"), serde_json::to_vec(&store).unwrap()).unwrap();
        assert!(agent_grant_allows(&device, "input").is_ok());
        let denied = agent_grant_allows(&device, "frame").unwrap_err();
        assert!(denied.starts_with("AGENT_CONTROL_ACTION_NOT_GRANTED"));

        let expired = json!({
            "version": 1,
            "grants": [{
                "version": 1, "id": "318f3277-3edd-4e56-b777-6dd18769d5df",
                "target": {"kind": "android", "deviceId": device.id, "fingerprint": device.fingerprint},
                "actions": ["input"],
                "createdAt": now - 120_000, "expiresAt": now - 60_000,
                "createdBy": "operator", "projectDirectory": null
            }],
            "audit": []
        });
        std::fs::write(dir.join("agent-control-grants.json"), serde_json::to_vec(&expired).unwrap()).unwrap();
        let expired_err = agent_grant_allows(&device, "input").unwrap_err();
        assert!(expired_err.starts_with("AGENT_CONTROL_GRANT_EXPIRED"));

        match previous {
            Some(value) => std::env::set_var("SUPERAGENT_CONFIG_DIR", value),
            None => std::env::remove_var("SUPERAGENT_CONFIG_DIR"),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
