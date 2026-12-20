// Provider transport pool.
//
// Every provider round used to open a fresh TCP+TLS connection: the rustls
// ClientConfig (and its root store) was rebuilt per call and the request
// carried `Connection: close`. An N-round agent turn therefore paid N
// handshakes — measured ~0.46 s each against a distant endpoint — before the
// model could even start streaming.
//
// This module keeps one connection per (scheme, host, port) alive across the
// rounds of a turn and shares a single ClientConfig process-wide, so rustls
// keeps its TLS session cache and a reconnect can resume instead of running a
// full handshake. Only sockets whose response framing was fully consumed are
// pooled; anything close-delimited or abandoned is dropped (see provider.rs).
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub(crate) const READ_TIMEOUT: Duration = Duration::from_secs(120);
pub(crate) const WRITE_TIMEOUT: Duration = Duration::from_secs(15);
/// Idle sockets older than this are closed instead of reused.
const IDLE_TTL: Duration = Duration::from_secs(30);
/// Cap per key so parallel turns cannot hoard sockets.
const MAX_IDLE_PER_KEY: usize = 2;

#[derive(Clone, PartialEq, Eq, Hash, Debug)]
pub(crate) struct PoolKey {
    pub(crate) tls: bool,
    pub(crate) host: String,
    pub(crate) port: u16,
}

impl PoolKey {
    pub(crate) fn new(tls: bool, host: &str, port: u16) -> Self {
        PoolKey {
            tls,
            host: host.to_ascii_lowercase(),
            port,
        }
    }
}

pub(crate) enum ProviderIo {
    Plain(TcpStream),
    Tls(rustls::StreamOwned<rustls::ClientConnection, TcpStream>),
}

impl ProviderIo {
    pub(crate) fn set_read_timeout(&self, timeout: Option<Duration>) {
        let _ = match self {
            ProviderIo::Plain(sock) => sock.set_read_timeout(timeout),
            ProviderIo::Tls(stream) => stream.sock.set_read_timeout(timeout),
        };
    }

    pub(crate) fn set_write_timeout(&self, timeout: Option<Duration>) {
        let _ = match self {
            ProviderIo::Plain(sock) => sock.set_write_timeout(timeout),
            ProviderIo::Tls(stream) => stream.sock.set_write_timeout(timeout),
        };
    }

    pub(crate) fn try_clone_stream(&self) -> std::io::Result<TcpStream> {
        match self {
            ProviderIo::Plain(sock) => sock.try_clone(),
            ProviderIo::Tls(stream) => stream.sock.try_clone(),
        }
    }
}

impl Read for ProviderIo {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            ProviderIo::Plain(sock) => sock.read(buf),
            ProviderIo::Tls(stream) => stream.read(buf),
        }
    }
}

impl Write for ProviderIo {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            ProviderIo::Plain(sock) => sock.write(buf),
            ProviderIo::Tls(stream) => stream.write(buf),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            ProviderIo::Plain(sock) => sock.flush(),
            ProviderIo::Tls(stream) => stream.flush(),
        }
    }
}

struct Idle {
    io: ProviderIo,
    at: Instant,
}

static POOL: OnceLock<Mutex<HashMap<PoolKey, Vec<Idle>>>> = OnceLock::new();

fn pool() -> &'static Mutex<HashMap<PoolKey, Vec<Idle>>> {
    POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Hand out a live pooled connection for `key`, or None when the pool is cold.
pub(crate) fn take(key: &PoolKey) -> Option<ProviderIo> {
    let mut guard = pool().lock().ok()?;
    let idle_list = guard.get_mut(key)?;
    while let Some(idle) = idle_list.pop() {
        if idle.at.elapsed() > IDLE_TTL {
            continue;
        }
        idle.io.set_read_timeout(Some(READ_TIMEOUT));
        idle.io.set_write_timeout(Some(WRITE_TIMEOUT));
        return Some(idle.io);
    }
    None
}

/// Return a connection whose framing was fully consumed and whose response
/// allowed keep-alive. Callers must not pass a connection with unread bytes.
pub(crate) fn put(key: PoolKey, io: ProviderIo) {
    let Ok(mut guard) = pool().lock() else {
        return;
    };
    let idle_list = guard.entry(key).or_default();
    idle_list.retain(|idle| idle.at.elapsed() <= IDLE_TTL);
    if idle_list.len() >= MAX_IDLE_PER_KEY {
        return;
    }
    idle_list.push(Idle {
        io,
        at: Instant::now(),
    });
}

/// Process-wide TLS client config (root store + session resumption cache).
pub(crate) fn tls_config() -> Result<Arc<rustls::ClientConfig>, String> {
    static CONFIG: OnceLock<Arc<rustls::ClientConfig>> = OnceLock::new();
    if let Some(config) = CONFIG.get() {
        return Ok(config.clone());
    }
    // Intentionally pinned to ring (see Cargo.toml) to avoid CMake/NASM build requirements on Windows.
    #[allow(deprecated)]
    let crypto_provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut root_store = rustls::RootCertStore::empty();
    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = rustls::ClientConfig::builder_with_provider(crypto_provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_root_certificates(root_store)
        .with_no_client_auth();
    let config = Arc::new(config);
    let _ = CONFIG.set(config.clone());
    Ok(config)
}

/// Open a fresh connection (TCP, then TLS when the scheme is https).
pub(crate) fn connect(key: &PoolKey) -> Result<ProviderIo, String> {
    let tcp = TcpStream::connect((key.host.as_str(), key.port))
        .map_err(|e| format!("Could not connect to {}:{}: {e}", key.host, key.port))?;
    let _ = tcp.set_read_timeout(Some(READ_TIMEOUT));
    let _ = tcp.set_write_timeout(Some(WRITE_TIMEOUT));
    // Streaming deltas are tiny frames; Nagle would add a round trip to each.
    let _ = tcp.set_nodelay(true);
    if !key.tls {
        return Ok(ProviderIo::Plain(tcp));
    }
    let config = tls_config()?;
    let server_name =
        rustls::pki_types::ServerName::try_from(key.host.clone()).map_err(|e| e.to_string())?;
    let conn = rustls::ClientConnection::new(config, server_name).map_err(|e| e.to_string())?;
    Ok(ProviderIo::Tls(rustls::StreamOwned::new(conn, tcp)))
}
