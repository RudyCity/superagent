//! Native reloadable MCP owner gateway (HTTP mode of superagent-core).
//!
//! Mirrors src/core/runtime/mcpReloadableOwner.ts semantics:
//! /_internal/owner/* control plane (status/drain/stop/configure/reload/
//! backend-plan/backend-activate), /mcp streamable-HTTP JSON-RPC via the
//! Rune mcp.rn protocol script (executed on the main-thread VM like the
//! stdio server), owner lease + state files, optional owned quick tunnel,
//! and native OAuth mode (DurableOAuthStore + OAuthService endpoints).
//! Bootstrap rotate remains oauth-gated (409 in static-bearer mode).

use std::collections::HashMap;
use std::io::Write;
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use rune::{Context, Source, Sources, Vm};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::host::{current_config, ensure_runtime_tables};
use crate::mcp_anchor::{
    is_permitted_ingress, kill_process_tree, parse_head, read_request_body, read_until_head,
    start_quick_tunnel, tunnel_state_path,
};
use crate::mcp_oauth::{generate_bootstrap_code, OAuthService};
use crate::mcp_catalog::MCP_TOOL_CLASSIFICATION;
use crate::rune_natives::{grant_session, now_ms_i64, rand_bytes};

#[derive(Clone, Debug)]
pub struct McpOwnerConfig {
    pub port: u16,
    pub nonce: String,
    pub created_at: i64,
    pub workspace: String,
    pub allow_dangerous: bool,
    pub tool_exposure: String,
    pub external_base_url: Option<String>,
    pub auth_mode: String,
    pub skip_quick_tunnel: bool,
}

const DEFAULT_SESSION_IDLE_TIMEOUT_MS: i64 = 10 * 60 * 1000;

fn session_idle_timeout_ms() -> i64 {
    std::env::var("SUPERAGENT_MCP_SESSION_IDLE_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.trim().parse::<i64>().ok())
        .filter(|&ms| ms > 0)
        .unwrap_or(DEFAULT_SESSION_IDLE_TIMEOUT_MS)
}

#[derive(Clone)]
#[allow(dead_code)]
struct SessionInfo {
    workspace: String,
    scopes: Vec<String>,
    client_id: String,
    created_at: i64,
    last_activity_at: i64,
}

fn prune_expired_sessions_with_ttl(shared: &mut OwnerShared, now_ms: i64, ttl_ms: i64) -> usize {
    let before = shared.sessions.len();
    shared
        .sessions
        .retain(|_, info| now_ms.saturating_sub(info.last_activity_at) < ttl_ms);
    before.saturating_sub(shared.sessions.len())
}

fn prune_expired_sessions(shared: &mut OwnerShared, now_ms: i64) -> usize {
    prune_expired_sessions_with_ttl(shared, now_ms, session_idle_timeout_ms())
}

struct OwnerShared {
    config: McpOwnerConfig,
    oauth_service: Option<Arc<std::sync::Mutex<OAuthService>>>,
    bearer_token: String,
    base_url: String,
    sessions: HashMap<String, SessionInfo>,
    in_flight: i64,
    draining: bool,
    closing: bool,
    configuring: bool,
    generation: i64,
    last_reload_at: Option<i64>,
    tunnel_child: Option<std::process::Child>,
    owned_tunnel: bool,
}

fn sha_equal(received: &str, expected: &str) -> bool {
    if received.is_empty() || expected.is_empty() {
        return false;
    }
    Sha256::digest(received.as_bytes()).as_slice() == Sha256::digest(expected.as_bytes()).as_slice()
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn owner_lease_path(port: u16) -> PathBuf {
    PathBuf::from(current_config().config_dir).join(format!("mcp-owner-{port}.json"))
}

fn owner_token_path(port: u16) -> PathBuf {
    PathBuf::from(current_config().config_dir).join(format!("mcp-owner-{port}.token"))
}

fn home_state_dir() -> PathBuf {
    crate::host::home_dir().join(".superagent-r")
}

fn write_owner_lease(shared: &OwnerShared) -> Result<(), String> {
    let cfg = &shared.config;
    let lease = json!({
        "version": 1,
        "kind": "managed_mcp_tunnel_owner",
        "pid": std::process::id(),
        "port": cfg.port,
        "nonce": cfg.nonce,
        "createdAt": cfg.created_at,
        "workspace": cfg.workspace,
    });
    let file = owner_lease_path(cfg.port);
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        }
        if std::fs::symlink_metadata(dir).map(|m| m.file_type().is_symlink()).unwrap_or(false) {
            return Err("MCP owner lease directory unsafe".to_string());
        }
    }
    let text = format!("{}\n", lease.to_string());
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&file).map_err(|e| format!("MCP owner lease exists or unwritable: {e}"))?;
    f.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    Ok(())
}

fn clean_owner_lease(port: u16) {
    let _ = std::fs::remove_file(owner_lease_path(port));
    let _ = std::fs::remove_file(owner_token_path(port));
}

fn bootstrap_file_path(port: u16) -> PathBuf {
    PathBuf::from(current_config().config_dir).join(format!("mcp-owner-{port}.bootstrap"))
}

fn write_bootstrap_file(port: u16, code: &str) {
    let file = bootstrap_file_path(port);
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    if let Ok(mut f) = opts.open(&file) {
        let _ = f.write_all(format!("{code}\n").as_bytes());
    }
}

fn write_owner_state(shared: &OwnerShared) {
    let cfg = &shared.config;
    let mut state = json!({
        "port": cfg.port,
        "pid": std::process::id(),
        "publicUrl": format!("{}/mcp", shared.base_url),
        "localUrl": format!("http://127.0.0.1:{}", cfg.port),
        "toolMode": if shared.config.allow_dangerous { "dangerous" } else { "safe" },
        "toolExposure": shared.config.tool_exposure,
        "startedAt": cfg.created_at,
        "workspace": cfg.workspace,
        "authMode": cfg.auth_mode,
        "reloadable": true,
        "backendPid": std::process::id(),
        "backendGeneration": shared.generation + 1,
        "lastReloadAt": shared.last_reload_at,
        "oauthStatePersistent": shared
            .oauth_service
            .as_ref()
            .map(|svc| svc.lock().unwrap().store.is_usable())
            .unwrap_or(true),
    });
    if shared.owned_tunnel || shared.config.external_base_url.is_some() {
        state["tunnelProvider"] = Value::String("cloudflare".to_string());
    }
    let dir = home_state_dir();
    let _ = std::fs::create_dir_all(&dir);
    let file = dir.join(format!("mcp-{}.json", cfg.port));
    let text = format!("{}\n", serde_json::to_string_pretty(&state).unwrap_or_default());
    let _ = std::fs::write(&file, text);
}

fn write_token_file(shared: &OwnerShared) {
    let file = owner_token_path(shared.config.port);
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    if let Ok(mut f) = opts.open(&file) {
        let _ = f.write_all(format!("{}\n", shared.bearer_token).as_bytes());
    }
}

fn owner_status(shared: &OwnerShared) -> Value {
    let cfg = &shared.config;
    let now = now_ms_i64();
    let oldest_session_age_ms = shared
        .sessions
        .values()
        .map(|s| now.saturating_sub(s.created_at).max(0))
        .max();
    let oldest_idle_ms = shared
        .sessions
        .values()
        .map(|s| now.saturating_sub(s.last_activity_at).max(0))
        .max();
    json!({
        "version": 1,
        "kind": "private_mcp_owner",
        "pid": std::process::id(),
        "port": cfg.port,
        "startedAt": cfg.created_at,
        "mode": "managed-tunnel",
        "activeSessions": shared.sessions.len(),
        "inFlightRequests": shared.in_flight,
        "activeSseStreams": 0,
        "nonStreamInFlightRequests": shared.in_flight,
        "inFlightToolCalls": 0,
        "draining": shared.draining,
        "configuring": shared.configuring,
        "inflightToolEffects": "unknown",
        "safeToolsOnly": !cfg.allow_dangerous,
        "toolMode": if cfg.allow_dangerous { "dangerous" } else { "safe" },
        "toolExposure": cfg.tool_exposure,
        "oauthEnabled": cfg.auth_mode == "oauth",
        "publicTunnelStarted": cfg.external_base_url.is_some() || shared.owned_tunnel,
        "ingressMode": if cfg.external_base_url.is_some() { "external-anchor" } else { "owner-quick-tunnel" },
        "oauthStatePersistent": shared
            .oauth_service
            .as_ref()
            .map(|svc| svc.lock().unwrap().store.is_usable())
            .unwrap_or(true),
        "backendPid": std::process::id(),
        "backendGenerations": 1,
        "backendHealthy": true,
        "backendGenerationDetails": [{
            "pid": std::process::id(),
            "current": true,
            "alive": true,
            "sessions": shared.sessions.len(),
            "backendSessions": shared.sessions.len(),
            "inFlight": shared.in_flight,
            "inFlightToolCalls": 0,
            "retireAt": null,
            "rssBytes": null,
            "heapUsedBytes": null,
            "healthAgeMs": 0,
            "memoryTrendSuspicious": false,
        }],
        "connectedAgents": null,
        "connectedAgentsState": "unavailable",
        "connectedAgentsObservedAt": null,
        "sessionTelemetry": {
            "backendActiveSessions": shared.sessions.len(),
            "inFlightSessions": null,
            "retiringSessions": null,
            "capacity": null,
            "maxSessionsPerPrincipal": null,
            "createdTotal": null,
            "removedTotal": null,
            "removals": null,
            "activePrincipals": null,
            "largestPrincipalSessionCount": null,
            "oldestSessionAgeMs": oldest_session_age_ms,
            "oldestIdleMs": oldest_idle_ms,
            "rejectedTotal": null,
            "affinityDrift": 0,
            "staleAffinityReclaimed": 0,
        },
        "memoryTelemetry": {
            "rssBytes": null,
            "heapUsedBytes": null,
            "externalBytes": null,
            "arrayBuffersBytes": null,
            "healthAgeMs": null,
            "trend": {
                "suspicious": false,
                "sampleCount": 0,
                "windowMs": 0,
                "rssGrowthBytes": 0,
                "heapGrowthBytes": 0,
                "rssSlopeBytesPerMinute": 0,
                "heapSlopeBytesPerMinute": 0,
                "reasons": [],
            },
        },
        "autoRecovery": {
            "enabled": true,
            "maxPerHour": 2,
            "attemptsLastHour": 0,
            "lastRecoveredAt": null,
            "lastMemoryRecoveredAt": null,
        },
        "reloadable": true,
        "publicUrl": format!("{}/mcp", shared.base_url),
        "backendGeneration": shared.generation + 1,
        "lastReloadAt": shared.last_reload_at,
        "backendReleaseDigest": null,
    })
}

fn do_reload(shared: &mut OwnerShared, config_override: Option<(bool, String)>) -> Result<Value, String> {
    if shared.closing || shared.draining {
        return Err("MCP_RELOAD_BUSY_OR_DRAINING".to_string());
    }
    let previous_pid = std::process::id();
    if let Some((allow_dangerous, exposure)) = config_override {
        shared.config.allow_dangerous = allow_dangerous;
        shared.config.tool_exposure = exposure;
        crate::mcp_server::set_gateway_exposure(shared.config.tool_exposure == "gateway");
    }
    let sessions_closed = shared.sessions.len();
    shared.sessions.clear();
    shared.generation += 1;
    shared.last_reload_at = Some(now_ms_i64());
    write_owner_state(shared);
    Ok(json!({
        "success": true,
        "pid": std::process::id(),
        "previousPid": previous_pid,
        "url": format!("{}/mcp", shared.base_url),
        "releaseDigest": null,
        "sessionsClosed": sessions_closed,
    }))
}

fn format_http_response(
    status: u16,
    content_type: &str,
    extra_headers: &[(String, String)],
    body: &str,
) -> String {
    let reason = match status {
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        302 => "Found",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Status",
    };
    let has_header = |name: &str| extra_headers.iter().any(|(k, _)| k.eq_ignore_ascii_case(name));
    let mut resp = format!("HTTP/1.1 {status} {reason}\r\n");
    if !content_type.is_empty() && !has_header("content-type") {
        resp.push_str(&format!("Content-Type: {content_type}\r\n"));
    }
    if !has_header("cache-control") {
        resp.push_str("Cache-Control: no-store\r\n");
    }
    resp.push_str(&format!("Content-Length: {}\r\nConnection: close\r\n", body.len()));
    for (k, v) in extra_headers {
        resp.push_str(&format!("{k}: {v}\r\n"));
    }
    resp.push_str("\r\n");
    resp.push_str(body);
    resp
}

fn oauth2_security_scheme(tool_name: &str) -> Value {
    let level = MCP_TOOL_CLASSIFICATION
        .iter()
        .find(|(n, _)| *n == tool_name)
        .map(|(_, l)| *l);
    let scopes: &[&str] = if crate::mcp_catalog::MCP_PRIVILEGED_TOOLS.contains(&tool_name) {
        &["mcp:tools", "mcp:tools:write", "mcp:tools:admin"]
    } else if level == Some("dangerous") {
        &["mcp:tools", "mcp:tools:write"]
    } else {
        &["mcp:tools"]
    };
    json!([{ "type": "oauth2", "scopes": scopes }])
}

fn filter_and_annotate_oauth_tools(value: &mut Value, identity_scopes: &[String]) {
    let can_read = identity_scopes
        .iter()
        .any(|s| s == "mcp:tools" || s == "mcp:tools:read" || s == "mcp:tools:write");
    let can_write = identity_scopes.iter().any(|s| s == "mcp:tools:write");
    let can_admin = can_write && identity_scopes.iter().any(|s| s == "mcp:tools:admin");
    if let Some(tools) = value
        .get_mut("result")
        .and_then(|r| r.get_mut("tools"))
        .and_then(|t| t.as_array_mut())
    {
        tools.retain(|tool| {
            let tname = tool.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if !can_read {
                return false;
            }
            let level = MCP_TOOL_CLASSIFICATION
                .iter()
                .find(|(n, _)| *n == tname)
                .map(|(_, l)| *l);
            if level == Some("dangerous") && !can_write {
                return false;
            }
            if crate::mcp_catalog::MCP_PRIVILEGED_TOOLS.contains(&tname) && !can_admin {
                return false;
            }
            true
        });
        for tool in tools.iter_mut() {
            let tname = tool
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if let Some(obj) = tool.as_object_mut() {
                let meta = obj.entry("_meta".to_string()).or_insert_with(|| json!({}));
                if let Some(meta_obj) = meta.as_object_mut() {
                    meta_obj.insert("securitySchemes".to_string(), oauth2_security_scheme(&tname));
                }
            }
        }
    }
}

fn mcp_audit_stage(rpc_method: &str) -> Option<&'static str> {
    match rpc_method {
        "initialize" => Some("mcp.initialize"),
        "tools/list" => Some("mcp.tools_list"),
        "tools/call" => Some("mcp.tools_call"),
        _ => None,
    }
}

fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    extra_headers: &[(String, String)],
    body: &str,
) {
    let resp = format_http_response(status, content_type, extra_headers, body);
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn json_rpc_error(id_raw: &str, code: i64, message: &str) -> String {
    json!({
        "jsonrpc": "2.0",
        "id": serde_json::from_str::<Value>(id_raw).unwrap_or(Value::Null),
        "error": { "code": code, "message": message },
    })
    .to_string()
}

struct VmJob {
    body: String,
    reply: mpsc::Sender<(String, Option<String>)>, // (response_body, new_session_id)
}

fn header_value(headers: &[(String, String)], name: &str) -> Option<String> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.clone())
}

fn extract_bearer_token(header: &str) -> String {
    let trimmed = header.trim();
    let Some((scheme, rest)) = trimmed.split_once(char::is_whitespace) else {
        return String::new();
    };
    if !scheme.eq_ignore_ascii_case("bearer") {
        return String::new();
    }
    rest.trim().to_string()
}

const MAX_OAUTH_BODY_BYTES: usize = 1024 * 1024;

fn handle_owner_connection(
    mut stream: TcpStream,
    shared: Arc<Mutex<OwnerShared>>,
    job_tx: mpsc::Sender<VmJob>,
    stop_flag: Arc<AtomicBool>,
) {
    // On Windows, sockets accepted from a non-blocking TcpListener inherit
    // non-blocking mode and abort immediately with WSAEWOULDBLOCK on read.
    let _ = stream.set_nonblocking(false);
    stream.set_read_timeout(Some(Duration::from_secs(30))).ok();
    let (head_text, prefix) = match read_until_head(&mut stream, 64 * 1024) {
        Ok(v) => v,
        Err(_) => return,
    };
    let head = match parse_head(&head_text) {
        Ok(h) => h,
        Err(_) => {
            write_http_response(&mut stream, 400, "application/json", &[], "");
            return;
        }
    };
    let pathname = head.raw_target.split('?').next().unwrap_or("").to_string();
    let method = head.method.clone();
    let port = shared.lock().unwrap().config.port;

    if pathname.starts_with("/_internal/owner/") {
        let peer_ok = stream.peer_addr().map(|a| a.ip().is_loopback()).unwrap_or(false);
        let host = header_value(&head.headers, "host").unwrap_or_default().to_lowercase();
        if !peer_ok || (host != format!("127.0.0.1:{port}") && host != format!("localhost:{port}")) {
            write_http_response(&mut stream, 404, "application/json", &[], "");
            return;
        }
        let bearer = header_value(&head.headers, "authorization")
            .map(|v| extract_bearer_token(&v))
            .unwrap_or_default();
        let expected_nonce = shared.lock().unwrap().config.nonce.clone();
        if !sha_equal(&bearer, &expected_nonce) {
            write_http_response(&mut stream, 401, "application/json", &[], "");
            return;
        }
        let body_value: Value = if method == "POST" {
            match read_request_body(&mut stream, &head, &prefix) {
                Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or(Value::Null),
                Err(_) => Value::Null,
            }
        } else {
            Value::Null
        };
        handle_owner_control(&shared, &pathname, &method, &body_value, &head.raw_target, &mut stream, &stop_flag);
        return;
    }

    // Non-control plane: draining/configuring gate mirrors the TS proxy.
    {
        let st = shared.lock().unwrap();
        if st.draining || st.closing || st.configuring {
            let msg = if st.configuring {
                "MCP owner reconfiguring; reconnect after the configuration change"
            } else {
                "MCP owner draining"
            };
            write_http_response(&mut stream, 503, "application/json", &[], &json!({ "error": msg }).to_string());
            return;
        }
    }

    if !is_permitted_ingress(&method, &head.raw_target) {
        write_http_response(&mut stream, 404, "application/json", &[], "");
        return;
    }

    // OAuth/well-known paths: served only in oauth mode (static-bearer
    // owners answer 404 like the TS static backend with no OAuth routes).
    if pathname.starts_with("/oauth/") || pathname.starts_with("/.well-known/") {
        let oauth: Option<(
            Arc<std::sync::Mutex<crate::mcp_oauth::OAuthService>>,
            String,
        )> = {
            let st = shared.lock().unwrap();
            if st.config.auth_mode == "oauth" {
                st.oauth_service.clone().map(|svc| (svc, st.base_url.clone()))
            } else {
                None
            }
        };
        match oauth {
            Some((svc, base_url)) => {
                let query = head.raw_target.split('?').nth(1).unwrap_or("").to_string();
                let oauth_body = if method == "POST" {
                    if head.content_length > MAX_OAUTH_BODY_BYTES {
                        write_http_response(&mut stream, 400, "application/json", &[], "");
                        return;
                    }
                    match read_request_body(&mut stream, &head, &prefix) {
                        Ok(b) => b,
                        Err(_) => {
                            write_http_response(&mut stream, 400, "application/json", &[], "");
                            return;
                        }
                    }
                } else {
                    Vec::new()
                };
                match crate::mcp_oauth::handle_oauth_route(
                    &method,
                    &pathname,
                    &query,
                    &head.headers,
                    &oauth_body,
                    &svc,
                    &base_url,
                    std::time::Instant::now(),
                ) {
                    Some((status, hdrs, resp_body)) => {
                        write_http_response(&mut stream, status, "application/json", &hdrs, &resp_body);
                    }
                    None => write_http_response(&mut stream, 404, "application/json", &[], ""),
                }
            }
            None => write_http_response(&mut stream, 404, "application/json", &[], ""),
        }
        return;
    }

    if pathname != "/mcp" {
        write_http_response(&mut stream, 404, "application/json", &[], "");
        return;
    }

    // Bearer auth for the MCP endpoint: static token in static mode,
    // OAuth access token (store-verified) in oauth mode.
    let mcp_started = std::time::Instant::now();
    let auth_header_raw = header_value(&head.headers, "authorization");
    let auth_header_kind: &'static str = match auth_header_raw.as_deref() {
        None => "absent",
        Some(v) if !extract_bearer_token(v).is_empty() => "bearer",
        Some(_) => "other",
    };
    let bearer = auth_header_raw
        .as_deref()
        .map(extract_bearer_token)
        .unwrap_or_default();
    let (expected_token, base_url, auth_mode, oauth_svc) = {
        let st = shared.lock().unwrap();
        (
            st.bearer_token.clone(),
            st.base_url.clone(),
            st.config.auth_mode.clone(),
            st.oauth_service.clone(),
        )
    };
    let mut identity_scopes: Vec<String> = Vec::new();
    let mut identity_client: String = String::new();
    let authed = if auth_mode == "oauth" {
        match &oauth_svc {
            Some(svc) => {
                let expected_resource = format!("{base_url}/mcp");
                let verified = {
                    let guard = svc.lock().unwrap();
                    guard.store.verify_access_token(&bearer, Some(&expected_resource))
                };
                match verified {
                    Ok(Some(rec)) => {
                        identity_scopes = rec.scope.clone();
                        identity_client = rec.client_id.clone();
                        true
                    }
                    _ => false,
                }
            }
            None => false,
        }
    } else {
        sha_equal(&bearer, &expected_token)
    };
    if authed {
        if identity_scopes.is_empty() && auth_mode != "oauth" {
            identity_scopes = vec![
                "mcp:tools".to_string(),
                "mcp:tools:write".to_string(),
                "mcp:tools:admin".to_string(),
            ];
            identity_client = "static-bearer".to_string();
        }
    } else {
        let challenge = format!(
            "Bearer resource_metadata=\"{base_url}/.well-known/oauth-protected-resource\", error=\"invalid_token\", error_description=\"Valid Bearer token required\""
        );
        let body = if method == "HEAD" {
            String::new()
        } else {
            json!({
                "jsonrpc": "2.0",
                "id": null,
                "error": { "code": -32000, "message": "Unauthorized: valid Bearer token required" },
            })
            .to_string()
        };
        crate::mcp_oauth::audit_log(
            "mcp.endpoint_probe",
            &method,
            401,
            Some(mcp_started.elapsed().as_millis() as i64),
            Some(auth_header_kind),
            if bearer.is_empty() { None } else { Some(&bearer) },
        );
        write_http_response(
            &mut stream,
            401,
            "application/json",
            &[("WWW-Authenticate".to_string(), challenge)],
            &body,
        );
        return;
    }

    if method == "GET" || method == "HEAD" {
        crate::mcp_oauth::audit_log(
            "mcp.endpoint_probe",
            &method,
            405,
            Some(mcp_started.elapsed().as_millis() as i64),
            Some(auth_header_kind),
            if bearer.is_empty() { None } else { Some(&bearer) },
        );
        write_http_response(&mut stream, 405, "application/json", &[], "");
        return;
    }

    let session_header = header_value(&head.headers, "mcp-session-id").unwrap_or_default();

    if method == "DELETE" {
        let mut st = shared.lock().unwrap();
        prune_expired_sessions(&mut st, now_ms_i64());
        if !session_header.is_empty() && st.sessions.remove(&session_header).is_some() {
            write_http_response(&mut stream, 200, "application/json", &[], "");
        } else {
            write_http_response(&mut stream, 404, "application/json", &[], "");
        }
        return;
    }

    if method != "POST" {
        write_http_response(&mut stream, 405, "application/json", &[], "");
        return;
    }

    let body_bytes = match read_request_body(&mut stream, &head, &prefix) {
        Ok(b) => b,
        Err(_) => {
            write_http_response(&mut stream, 400, "application/json", &[], "");
            return;
        }
    };
    let body_text = String::from_utf8_lossy(&body_bytes).to_string();
    let parsed: Value = serde_json::from_str(&body_text).unwrap_or(Value::Null);
    let rpc_method = parsed.get("method").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let rpc_id_raw = parsed
        .get("id")
        .map(|v| v.to_string())
        .unwrap_or_else(|| "null".to_string());
    let is_initialize = rpc_method == "initialize";

    // Session gate (streamable HTTP): initialize creates; non-empty session IDs
    // must exist; read-only discovery requests with no session header are allowed statelessly.
    let stateless_discovery = session_header.is_empty()
        && matches!(
            rpc_method.as_str(),
            "tools/list" | "ping" | "resources/list" | "prompts/list"
        );
    let session_workspace: Option<String> = {
        let mut st = shared.lock().unwrap();
        let now = now_ms_i64();
        prune_expired_sessions(&mut st, now);
        if is_initialize || stateless_discovery {
            Some(st.config.workspace.clone())
        } else if session_header.is_empty() {
            None
        } else {
            st.sessions.get_mut(&session_header).map(|s| {
                s.last_activity_at = now;
                s.workspace.clone()
            })
        }
    };
    if !is_initialize && session_workspace.is_none() {
        // Notifications (no id) are accepted statelessly; requests need a session.
        let is_notification = parsed.get("id").is_none();
        if is_notification {
            // Dispatch best-effort with owner workspace, respond 202.
            let (tx, rx) = mpsc::channel();
            let _ = job_tx.send(VmJob { body: body_text.clone(), reply: tx });
            let _ = rx.recv_timeout(Duration::from_secs(30));
            write_http_response(&mut stream, 202, "application/json", &[], "");
        } else {
            if let Some(stage) = mcp_audit_stage(&rpc_method) {
                crate::mcp_oauth::audit_log(
                    stage,
                    &method,
                    404,
                    Some(mcp_started.elapsed().as_millis() as i64),
                    Some(auth_header_kind),
                    if bearer.is_empty() { None } else { Some(&bearer) },
                );
            }
            write_http_response(
                &mut stream,
                404,
                "application/json",
                &[],
                &json_rpc_error(&rpc_id_raw, -32600, "Session not found"),
            );
        }
        return;
    }

    // Safe-only gate for tools/call (mirrors lockSafeTools check).
    if rpc_method == "tools/call" {
        let (allow_dangerous, tool_name) = {
            let st = shared.lock().unwrap();
            (
                st.config.allow_dangerous,
                parsed
                    .get("params")
                    .and_then(|p| p.get("name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
            )
        };
        if !allow_dangerous {
            let level = MCP_TOOL_CLASSIFICATION
                .iter()
                .find(|(n, _)| *n == tool_name.as_str())
                .map(|(_, l)| *l);
            let privileged = crate::mcp_catalog::MCP_PRIVILEGED_TOOLS.contains(&tool_name.as_str());
            if level != Some("safe") || privileged {
                let body = json_rpc_error(
                    &rpc_id_raw,
                    -32600,
                    "Safe-only MCP owner forbids unknown, dangerous, and administrative tool calls.",
                );
                write_http_response(&mut stream, 200, "application/json", &[], &body);
                return;
            }
        }
    }

    if rpc_method == "tools/call" {
        let gate_tool = parsed
            .get("params")
            .and_then(|p| p.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if crate::mcp_catalog::MCP_DISABLED_TOOLS.contains(&gate_tool.as_str()) {
            let body = json_rpc_error(
                &rpc_id_raw,
                -32602,
                &format!("Tool '{gate_tool}' is disabled and not exposed by this MCP server."),
            );
            write_http_response(&mut stream, 200, "application/json", &[], &body);
            return;
        }
        if auth_mode == "oauth" {
            let level = MCP_TOOL_CLASSIFICATION
                .iter()
                .find(|(n, _)| *n == gate_tool.as_str())
                .map(|(_, l)| *l);
            let is_dangerous = level == Some("dangerous");
            let allowed = if is_dangerous {
                identity_scopes.iter().any(|s| s == "mcp:tools:write")
            } else {
                identity_scopes
                    .iter()
                    .any(|s| s == "mcp:tools" || s == "mcp:tools:read" || s == "mcp:tools:write")
            };
            let required: Option<&str> = if !allowed {
                Some(if is_dangerous { "mcp:tools:write" } else { "mcp:tools" })
            } else if crate::mcp_catalog::MCP_PRIVILEGED_TOOLS.contains(&gate_tool.as_str())
                && !identity_scopes.iter().any(|s| s == "mcp:tools:admin")
            {
                Some("mcp:tools:admin")
            } else {
                None
            };
            if let Some(required_scope) = required {
                let reason = format!(
                    "Tool requires OAuth {required_scope} scope; Security Approval cannot elevate token permissions."
                );
                let body = json_rpc_error(&rpc_id_raw, -32600, &reason);
                write_http_response(&mut stream, 200, "application/json", &[], &body);
                return;
            }
        }
    }

    // Workspace hint: params.workspace/roots on initialize, else stored.
    let hint_workspace = if is_initialize {
        pick_initialize_workspace(&parsed, &shared.lock().unwrap().config.workspace)
    } else {
        session_workspace.clone()
    };
    if is_initialize {
        if let Some(ws) = &hint_workspace {
            set_active_workspace_for_session(ws);
        }
    }

    {
        let mut st = shared.lock().unwrap();
        st.in_flight += 1;
    }
    let (tx, rx) = mpsc::channel();
    let effective_body = {
        let mut value: Value = parsed.clone();
        if rpc_method == "tools/call" {
            if let Some(ws) = &hint_workspace {
                if let Some(params) = value.get_mut("params") {
                    if let Some(args) = params.get_mut("arguments") {
                        if let Value::Object(map) = args {
                            let has_ws = ["workspace", "cwd", "worktreePath"]
                                .iter()
                                .any(|k| map.get(*k).and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false));
                            if !has_ws {
                                map.insert("workspace".to_string(), Value::String(ws.clone()));
                            }
                        }
                    }
                }
            }
        }
        value.to_string()
    };
    let send_result = job_tx.send(VmJob { body: effective_body, reply: tx });
    let response = match send_result {
        Ok(()) => rx.recv_timeout(Duration::from_secs(120)),
        Err(_) => Err(mpsc::RecvTimeoutError::Disconnected),
    };
    {
        let mut st = shared.lock().unwrap();
        st.in_flight = (st.in_flight - 1).max(0);
    }
    match response {
        Ok((resp_body, _)) => {
            if resp_body.trim().is_empty() {
                write_http_response(&mut stream, 202, "application/json", &[], "");
                return;
            }
            let mut resp_body = resp_body;
            if auth_mode == "oauth" && rpc_method == "tools/list" {
                if let Ok(mut value) = serde_json::from_str::<Value>(&resp_body) {
                    filter_and_annotate_oauth_tools(&mut value, &identity_scopes);
                    resp_body = value.to_string();
                }
            }
            let mut extra: Vec<(String, String)> = Vec::new();
            if is_initialize {
                // Create session after successful initialize response.
                let parsed_resp: Value = serde_json::from_str(&resp_body).unwrap_or(Value::Null);
                if parsed_resp.get("result").is_some() && parsed_resp.get("error").is_none() {
                    let sid = format!("{}-{}", hex_encode(&rand_bytes(8)), hex_encode(&rand_bytes(8)));
                    let ws = hint_workspace.clone().unwrap_or_default();
                    grant_session(&sid);
                    let mut st = shared.lock().unwrap();
                    let now = now_ms_i64();
                    prune_expired_sessions(&mut st, now);
                    st.sessions.insert(
                        sid.clone(),
                        SessionInfo {
                            workspace: ws,
                            scopes: identity_scopes.clone(),
                            client_id: identity_client.clone(),
                            created_at: now,
                            last_activity_at: now,
                        },
                    );
                    extra.push(("Mcp-Session-Id".to_string(), sid));
                }
            }
            if let Some(stage) = mcp_audit_stage(&rpc_method) {
                crate::mcp_oauth::audit_log(
                    stage,
                    &method,
                    200,
                    Some(mcp_started.elapsed().as_millis() as i64),
                    Some(auth_header_kind),
                    if bearer.is_empty() { None } else { Some(&bearer) },
                );
            }
            write_http_response(&mut stream, 200, "application/json", &extra, &resp_body);
        }
        Err(_) => {
            write_http_response(
                &mut stream,
                502,
                "application/json",
                &[],
                &json_rpc_error(&rpc_id_raw, -32603, "MCP backend unavailable"),
            );
        }
    }
}

fn set_active_workspace_for_session(ws: &str) {
    crate::mcp_server::set_active_workspace(ws);
}

fn pick_initialize_workspace(params: &Value, fallback: &str) -> Option<String> {
    if let Some(ws) = params.get("workspace").and_then(|v| v.as_str()) {
        if !ws.trim().is_empty() {
            return Some(ws.to_string());
        }
    }
    if let Some(roots) = params.get("roots").and_then(|v| v.as_array()) {
        if let Some(uri) = roots.first().and_then(|r| r.get("uri")).and_then(|v| v.as_str()) {
            if let Some(path) = uri.strip_prefix("file://") {
                let decoded = path.replace("%20", " ");
                if cfg!(windows) {
                    // file:///D:/x → D:/x ; file://host/x → //host/x (keep simple)
                    let trimmed = decoded.strip_prefix('/').unwrap_or(&decoded);
                    return Some(trimmed.to_string());
                }
                return Some(decoded);
            }
        }
    }
    Some(fallback.to_string())
}

fn handle_owner_control(
    shared: &Arc<Mutex<OwnerShared>>,
    pathname: &str,
    method: &str,
    body: &Value,
    raw_target: &str,
    stream: &mut TcpStream,
    stop_flag: &Arc<AtomicBool>,
) {
    match (pathname, method) {
        ("/_internal/owner/status", "GET") => {
            let mut st = shared.lock().unwrap();
            prune_expired_sessions(&mut st, now_ms_i64());
            write_http_response(stream, 200, "application/json", &[], &owner_status(&st).to_string());
        }
        ("/_internal/owner/drain", "POST") => {
            let st = {
                let mut st = shared.lock().unwrap();
                prune_expired_sessions(&mut st, now_ms_i64());
                st.draining = true;
                owner_status(&st)
            };
            write_http_response(stream, 200, "application/json", &[], &st.to_string());
        }
        ("/_internal/owner/bootstrap/rotate", "POST") => {
            // OAuth-only operation; static-bearer owners fail closed.
            let oauth = {
                let st = shared.lock().unwrap();
                st.config.auth_mode == "oauth" && st.oauth_service.is_some()
            };
            if !oauth {
                write_http_response(
                    stream,
                    409,
                    "application/json",
                    &[],
                    &json!({ "error": "MCP_BOOTSTRAP_OAUTH_REQUIRED" }).to_string(),
                );
                return;
            }
            let (code, _hash) = {
                let st = shared.lock().unwrap();
                let svc = st.oauth_service.as_ref().unwrap();
                let (code, hash) = generate_bootstrap_code();
                *svc.lock().unwrap().bootstrap_hash.lock().unwrap() = hash;
                (code, ())
            };
            write_bootstrap_file(shared.lock().unwrap().config.port, &code);
            let payload = {
                let st = shared.lock().unwrap();
                json!({
                    "success": true,
                    "code": code,
                    "url": format!("{}/mcp", st.base_url),
                    "backendPid": std::process::id(),
                })
            };
            write_http_response(
                stream,
                200,
                "application/json",
                &[
                    ("Pragma".to_string(), "no-cache".to_string()),
                    ("Referrer-Policy".to_string(), "no-referrer".to_string()),
                ],
                &payload.to_string(),
            );
        }
        ("/_internal/owner/configure", "POST") => {
            let result: Result<Value, String> = (|| {
                let tool_mode = body.get("toolMode").and_then(|v| v.as_str()).unwrap_or("");
                let tool_exposure = body.get("toolExposure").and_then(|v| v.as_str()).unwrap_or("");
                let expected_pid = body.get("expectedBackendPid").and_then(|v| v.as_i64());
                let expected_url = body.get("expectedPublicUrl").and_then(|v| v.as_str()).unwrap_or("");
                let keys_ok = body.as_object().map(|o| {
                    o.len() == 4
                        && o.contains_key("toolMode")
                        && o.contains_key("toolExposure")
                        && o.contains_key("expectedBackendPid")
                        && o.contains_key("expectedPublicUrl")
                }).unwrap_or(false);
                if !keys_ok
                    || !matches!(tool_mode, "safe" | "dangerous")
                    || !matches!(tool_exposure, "gateway" | "full")
                    || expected_pid.is_none()
                    || expected_url.is_empty()
                {
                    return Err("MCP_CONFIG_REQUEST_INVALID".to_string());
                }
                let mut st = shared.lock().unwrap();
                if st.configuring || st.draining || st.closing {
                    return Err("MCP_CONFIG_OWNER_BUSY_OR_DRAINING".to_string());
                }
                let self_pid = std::process::id() as i64;
                if expected_pid != Some(self_pid)
                    || expected_url != format!("{}/mcp", st.base_url)
                {
                    return Err("MCP_CONFIG_OWNER_IDENTITY_CHANGED".to_string());
                }
                st.configuring = true;
                let out = do_reload(&mut st, Some((tool_mode == "dangerous", tool_exposure.to_string())));
                st.configuring = false;
                match out {
                    Ok(reloaded) => Ok(json!({
                        "success": true,
                        "pid": self_pid,
                        "backendPid": reloaded.get("pid").cloned().unwrap_or(Value::Null),
                        "previousBackendPid": reloaded.get("previousPid").cloned().unwrap_or(Value::Null),
                        "url": reloaded.get("url").cloned().unwrap_or(Value::Null),
                        "toolMode": tool_mode,
                        "toolExposure": tool_exposure,
                        "sessionsClosed": reloaded.get("sessionsClosed").cloned().unwrap_or(json!(0)),
                    })),
                    Err(e) => Err(e),
                }
            })();
            match result {
                Ok(payload) => write_http_response(stream, 200, "application/json", &[], &payload.to_string()),
                Err(e) => write_http_response(stream, 409, "application/json", &[], &json!({ "error": e }).to_string()),
            }
        }
        ("/_internal/owner/reload", "POST") => {
            let mut st = shared.lock().unwrap();
            match do_reload(&mut st, None) {
                Ok(payload) => write_http_response(stream, 200, "application/json", &[], &payload.to_string()),
                Err(e) => write_http_response(stream, 409, "application/json", &[], &json!({ "error": e }).to_string()),
            }
        }
        ("/_internal/owner/backend/plan", "GET") => {
            let digest = raw_target
                .split('?')
                .nth(1)
                .unwrap_or("")
                .split('&')
                .find_map(|kv| kv.strip_prefix("digest="))
                .unwrap_or("")
                .to_string();
            let result: Result<Value, String> = (|| {
                let st = shared.lock().unwrap();
                if st.draining || st.closing {
                    return Err("MCP_RELEASE_OWNER_NOT_READY".to_string());
                }
                let exe = std::env::current_exe().map_err(|e| e.to_string())?;
                let bytes = std::fs::read(&exe).map_err(|e| e.to_string())?;
                let actual = hex_encode(&sha2::Sha256::digest(&bytes));
                if actual != digest {
                    return Err("MCP_RELEASE_UNVERIFIED".to_string());
                }
                Ok(json!({
                    "ready": true,
                    "digest": actual,
                    "fileCount": 1,
                    "ownerPid": std::process::id(),
                    "expectedBackendPid": std::process::id(),
                    "publicUrl": format!("{}/mcp", st.base_url),
                    "noTunnelRestart": true,
                    "noImplicitReplay": true,
                }))
            })();
            match result {
                Ok(payload) => write_http_response(stream, 200, "application/json", &[], &payload.to_string()),
                Err(e) => write_http_response(stream, 409, "application/json", &[], &json!({ "error": e }).to_string()),
            }
        }
        ("/_internal/owner/backend/activate", "POST") => {
            let query = raw_target.split('?').nth(1).unwrap_or("");
            let param = |k: &str| -> String {
                query
                    .split('&')
                    .find_map(|kv| kv.strip_prefix(&format!("{k}=")))
                    .unwrap_or("")
                    .to_string()
            };
            let digest = param("digest");
            let expected_pid: i64 = param("expectedBackendPid").parse().unwrap_or(0);
            let expected_url = param("expectedPublicUrl");
            let reviewed = param("reviewed") == "1";
            let result: Result<Value, String> = (|| {
                let self_pid = std::process::id() as i64;
                {
                    let st = shared.lock().unwrap();
                    if !reviewed
                        || expected_pid <= 0
                        || expected_url != format!("{}/mcp", st.base_url)
                    {
                        return Err("MCP_RELEASE_REVIEW_OR_IDENTITY_REQUIRED".to_string());
                    }
                }
                let exe = std::env::current_exe().map_err(|e| e.to_string())?;
                let bytes = std::fs::read(&exe).map_err(|e| e.to_string())?;
                if hex_encode(&sha2::Sha256::digest(&bytes)) != digest {
                    return Err("MCP_RELEASE_UNVERIFIED".to_string());
                }
                let mut st = shared.lock().unwrap();
                if expected_pid != self_pid {
                    return Err("MCP_RELEASE_BACKEND_PID_CHANGED".to_string());
                }
                do_reload(&mut st, None)
            })();
            match result {
                Ok(payload) => write_http_response(stream, 200, "application/json", &[], &payload.to_string()),
                Err(e) => write_http_response(stream, 409, "application/json", &[], &json!({ "error": e }).to_string()),
            }
        }
        ("/_internal/owner/stop", "POST") => {
            let force = raw_target.contains("force=1");
            let (accepted, payload) = {
                let mut st = shared.lock().unwrap();
                prune_expired_sessions(&mut st, now_ms_i64());
                let ok = force || (st.draining && st.sessions.is_empty() && st.in_flight == 0);
                (ok, owner_status(&st))
            };
            if !accepted {
                let mut body = json!({ "error": "MCP_OWNER_NOT_DRAINED" });
                if let (Some(m), Some(s)) = (body.as_object_mut(), payload.as_object()) {
                    for (k, v) in s {
                        m.insert(k.clone(), v.clone());
                    }
                }
                write_http_response(stream, 409, "application/json", &[], &body.to_string());
                return;
            }
            write_http_response(stream, 200, "application/json", &[], &payload.to_string());
            stop_flag.store(true, Ordering::SeqCst);
        }
        _ => {
            write_http_response(stream, 404, "application/json", &[], "");
        }
    }
}

#[cfg(windows)]
mod ctrl_handler {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::OnceLock;

    static STOP: OnceLock<AtomicBool> = OnceLock::new();

    extern "system" fn handler(_ctrl_type: u32) -> i32 {
        if let Some(flag) = STOP.get() {
            flag.store(true, Ordering::SeqCst);
        }
        1
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn SetConsoleCtrlHandler(handler: Option<extern "system" fn(u32) -> i32>, add: bool) -> i32;
    }

    pub fn install() {
        let _ = STOP.set(AtomicBool::new(false));
        unsafe {
            SetConsoleCtrlHandler(Some(handler), true);
        }
    }

    pub fn triggered() -> bool {
        STOP.get().map(|f| f.load(Ordering::SeqCst)).unwrap_or(false)
    }
}

fn external_origin(url: &str) -> Option<String> {
    // https://host[:port] origin extraction for external anchor base URLs.
    let rest = url.strip_prefix("https://")?;
    let host = rest.split('/').next().unwrap_or("");
    if host.is_empty() {
        return None;
    }
    Some(format!("https://{host}"))
}

/// Run the MCP owner HTTP gateway until stop. Caller must have invoked
/// `configure` first. The Rune VM (mcp.rn) runs on this thread; owner
/// control routes are handled inline by connection threads.
pub fn run_mcp_owner_server(script: &str, config: McpOwnerConfig) -> i32 {
    ensure_runtime_tables();
    crate::mcp_server::set_active_workspace(&config.workspace);
    crate::mcp_server::set_gateway_exposure(config.tool_exposure == "gateway");
    // Local gateway trust (mirrors stdio auto-grant): the execute path
    // runs under the process session id, so grant it up front or gated
    // executors would block on permission prompts nobody can answer.
    grant_session(crate::mcp_server::mcp_session_id());

    let bearer_token = hex_encode(&rand_bytes(32));
    let mut shared = OwnerShared {
        config: config.clone(),
        oauth_service: None,
        bearer_token,
        base_url: config
            .external_base_url
            .as_deref()
            .and_then(external_origin)
            .unwrap_or_default(),
        sessions: HashMap::new(),
        in_flight: 0,
        draining: false,
        closing: false,
        configuring: false,
        generation: 0,
        last_reload_at: None,
        tunnel_child: None,
        owned_tunnel: false,
    };

    // Quick tunnel when no external anchor base was provided (unless
    // the caller manages the public ingress itself, e.g. OpenAI
    // tunnel-client mode: --mcp-skip-tunnel).
    if shared.base_url.is_empty() && config.skip_quick_tunnel {
        shared.base_url = format!("http://127.0.0.1:{}", config.port);
    }
    if shared.base_url.is_empty() {
        match start_quick_tunnel(config.port) {
            Ok(tunnel) => {
                shared.base_url = tunnel.public_url.clone();
                shared.tunnel_child = Some(tunnel.child);
                shared.owned_tunnel = true;
            }
            Err(e) => {
                eprintln!("superagent-core mcp-owner: quick tunnel failed: {e}");
                return 1;
            }
        }
    }

    // OAuth store init (issuer = public base url), mirrors TS backend
    // startup failing closed on tampered/unusable durable state.
    if config.auth_mode == "oauth" {
        if shared.config.external_base_url.is_none() && shared.base_url.is_empty() {
            eprintln!("superagent-core mcp-owner: oauth mode requires a public base URL");
            cleanup_tunnel(&Arc::new(Mutex::new(shared)));
            return 1;
        }
        let issuer = shared.base_url.clone();
        let config_dir = PathBuf::from(current_config().config_dir.clone());
        let profile_dir = crate::mcp_oauth::issuer_oauth_state_dir(&config_dir, &issuer);
        let symlink_safe = std::fs::symlink_metadata(&config_dir)
            .map(|m| !m.file_type().is_symlink())
            .unwrap_or(false)
            && !std::fs::symlink_metadata(config_dir.join("mcp-oauth"))
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false)
            && !std::fs::symlink_metadata(&profile_dir)
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false);
        if !symlink_safe {
            eprintln!("superagent-core mcp-owner: oauth store directory unsafe");
            cleanup_tunnel(&Arc::new(Mutex::new(shared)));
            return 1;
        }
        if let Err(e) = std::fs::create_dir_all(&profile_dir) {
            eprintln!("superagent-core mcp-owner: oauth store directory unavailable: {e}");
            cleanup_tunnel(&Arc::new(Mutex::new(shared)));
            return 1;
        }
        match crate::mcp_oauth::DurableOAuthStore::load(&profile_dir, &issuer) {
            Ok(store) => {
                let (code, hash) = generate_bootstrap_code();
                shared.oauth_service = Some(Arc::new(std::sync::Mutex::new(
                    crate::mcp_oauth::OAuthService::new(store, hash),
                )));
                write_bootstrap_file(config.port, &code);
            }
            Err(e) => {
                eprintln!("superagent-core mcp-owner: oauth store unavailable: {e}");
                cleanup_tunnel(&Arc::new(Mutex::new(shared)));
                return 1;
            }
        }
    }

    let shared = Arc::new(Mutex::new(shared));
    // Reclaim a stale lease from a dead owner (mirrors TS: clean when the
    // recorded pid is not running and nothing listens on the port).
    if owner_lease_path(config.port).exists() {
        let stale = match std::fs::read_to_string(owner_lease_path(config.port)) {
            Ok(raw) => serde_json::from_str::<Value>(&raw)
                .ok()
                .and_then(|v| v.get("pid").and_then(|x| x.as_i64()))
                .map(|pid| {
                    let dead = pid <= 0 || !crate::mcp_anchor::process_alive(pid as u32);
                    let listening = crate::process_tools::inspect_port_impl(config.port)
                        .iter()
                        .any(|i| i.pid > 0);
                    dead && !listening
                })
                .unwrap_or(false),
            Err(_) => false,
        };
        if stale {
            let _ = std::fs::remove_file(owner_lease_path(config.port));
            let _ = std::fs::remove_file(owner_token_path(config.port));
        }
    }
    if let Err(e) = write_owner_lease(&shared.lock().unwrap()) {
        eprintln!("superagent-core mcp-owner: {e}");
        cleanup_tunnel(&shared);
        return 1;
    }
    write_token_file(&shared.lock().unwrap());
    write_owner_state(&shared.lock().unwrap());

    // Build Rune VM (mcp.rn protocol) on this thread.
    let mut context = match Context::with_default_modules() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("superagent-core mcp-owner: context: {e}");
            cleanup_owner(&shared);
            return 1;
        }
    };
    match crate::rune_natives::module() {
        Ok(m) => {
            if let Err(e) = context.install(m) {
                eprintln!("superagent-core mcp-owner: install natives: {e}");
                cleanup_owner(&shared);
                return 1;
            }
        }
        Err(e) => {
            eprintln!("superagent-core mcp-owner: natives module: {e}");
            cleanup_owner(&shared);
            return 1;
        }
    }
    match crate::mcp_server::mcp_natives_module() {
        Ok(m) => {
            if let Err(e) = context.install(m) {
                eprintln!("superagent-core mcp-owner: install mcp natives: {e}");
                cleanup_owner(&shared);
                return 1;
            }
        }
        Err(e) => {
            eprintln!("superagent-core mcp-owner: mcp natives module: {e}");
            cleanup_owner(&shared);
            return 1;
        }
    }
    let runtime = match context.runtime() {
        Ok(r) => Arc::new(r),
        Err(e) => {
            eprintln!("superagent-core mcp-owner: runtime: {e}");
            cleanup_owner(&shared);
            return 1;
        }
    };
    let mut sources = Sources::new();
    match Source::memory(script) {
        Ok(s) => {
            if let Err(e) = sources.insert(s) {
                eprintln!("superagent-core mcp-owner: source: {e}");
                cleanup_owner(&shared);
                return 1;
            }
        }
        Err(e) => {
            eprintln!("superagent-core mcp-owner: source: {e}");
            cleanup_owner(&shared);
            return 1;
        }
    }
    let mut diagnostics = rune::Diagnostics::new();
    let prepared = rune::prepare(&mut sources)
        .with_context(&context)
        .with_diagnostics(&mut diagnostics)
        .build();
    let unit = match prepared {
        Ok(u) => u,
        Err(error) => {
            if !diagnostics.is_empty() {
                use rune::termcolor::{ColorChoice, StandardStream};
                let mut writer = StandardStream::stderr(ColorChoice::Never);
                let _ = diagnostics.emit(&mut writer, &sources);
            }
            eprintln!("superagent-core mcp-owner: script build: {error}");
            cleanup_owner(&shared);
            return 1;
        }
    };
    let mut vm = Vm::new(runtime, Arc::new(unit));

    let listener = match TcpListener::bind(("127.0.0.1", config.port)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("superagent-core mcp-owner: bind failed: {e}");
            cleanup_owner(&shared);
            return 1;
        }
    };
    listener.set_nonblocking(true).ok();

    #[cfg(windows)]
    ctrl_handler::install();
    let stop_flag = Arc::new(AtomicBool::new(false));

    let (job_tx, job_rx) = mpsc::channel::<VmJob>();
    let accept_shared = shared.clone();
    let accept_stop = stop_flag.clone();
    let accept_thread = std::thread::spawn(move || {
        loop {
            if accept_stop.load(Ordering::SeqCst) {
                break;
            }
            #[cfg(windows)]
            if ctrl_handler::triggered() {
                break;
            }
            match listener.accept() {
                Ok((stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    let shared = accept_shared.clone();
                    let job_tx = job_tx.clone();
                    let stop_flag = accept_stop.clone();
                    std::thread::spawn(move || {
                        handle_owner_connection(stream, shared, job_tx, stop_flag);
                    });
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(_) => {
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        }
    });

    // Main thread: serve VM jobs until stopped.
    loop {
        if stop_flag.load(Ordering::SeqCst) {
            break;
        }
        #[cfg(windows)]
        if ctrl_handler::triggered() {
            break;
        }
        match job_rx.recv_timeout(Duration::from_millis(100)) {
            Ok(job) => {
                let output: Result<String, String> =
                    match vm.call(["handle_line"], (job.body.clone(),)) {
                        Ok(v) => rune::from_value::<String>(v).map_err(|e| e.to_string()),
                        Err(e) => Err(e.to_string()),
                    };
                let text = match output {
                    Ok(t) => t,
                    Err(e) => {
                        eprintln!("superagent-core mcp-owner: handle_line error: {e}");
                        let parsed: Value = serde_json::from_str(&job.body).unwrap_or(Value::Null);
                        if parsed.get("id").is_some() {
                            let id_raw = parsed.get("id").map(|v| v.to_string()).unwrap_or_else(|| "null".to_string());
                            json_rpc_error(&id_raw, -32603, &format!("MCP backend error: {e}"))
                        } else {
                            String::new()
                        }
                    }
                };
                let _ = job.reply.send((text, None));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    let _ = accept_thread.join();
    cleanup_owner(&shared);
    0
}

fn cleanup_tunnel(shared: &Arc<Mutex<OwnerShared>>) {
    let (child, owned) = {
        let mut st = shared.lock().unwrap();
        (st.tunnel_child.take(), st.owned_tunnel)
    };
    if owned {
        if let Some(mut c) = child {
            let pid = c.id();
            kill_process_tree(pid);
            let _ = c.wait();
        }
        let port = shared.lock().unwrap().config.port;
        let _ = std::fs::remove_file(tunnel_state_path(port));
    }
}

fn cleanup_owner(shared: &Arc<Mutex<OwnerShared>>) {
    cleanup_tunnel(shared);
    let port = shared.lock().unwrap().config.port;
    clean_owner_lease(port);
}

#[cfg(test)]
mod owner_state_tests {
    use super::{
        do_reload, extract_bearer_token, filter_and_annotate_oauth_tools, format_http_response,
        handle_owner_connection, home_state_dir, owner_status, prune_expired_sessions_with_ttl,
        write_owner_state, McpOwnerConfig, OwnerShared, SessionInfo, VmJob,
    };
    use crate::mcp_oauth::{generate_bootstrap_code, DurableOAuthStore, OAuthService};
    use serde_json::Value;
    use std::collections::HashMap;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::atomic::AtomicBool;
    use std::sync::{mpsc, Arc, Mutex};
    use std::time::Duration;

    fn make_shared(port: u16, mode: &str, owned_tunnel: bool, external_base_url: Option<String>) -> OwnerShared {
        OwnerShared {
            config: McpOwnerConfig {
                port,
                nonce: "n".to_string(),
                created_at: 1,
                workspace: "/tmp".to_string(),
                allow_dangerous: false,
                tool_exposure: "direct".to_string(),
                external_base_url,
                auth_mode: mode.to_string(),
                skip_quick_tunnel: !owned_tunnel,
            },
            oauth_service: None,
            bearer_token: "tok".to_string(),
            base_url: format!("http://127.0.0.1:{port}"),
            sessions: HashMap::new(),
            in_flight: 0,
            draining: false,
            closing: false,
            configuring: false,
            generation: 0,
            last_reload_at: None,
            tunnel_child: None,
            owned_tunnel,
        }
    }

    #[test]
    fn write_owner_state_reflects_auth_mode_and_tunnel_provider() {
        for mode in ["oauth", "static-bearer"] {
            let port = 58_991u16;
            let shared = make_shared(port, mode, false, None);
            write_owner_state(&shared);
            let file = home_state_dir().join(format!("mcp-{port}.json"));
            let parsed: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
            let _ = std::fs::remove_file(&file);
            assert_eq!(parsed["authMode"], mode, "{parsed}");
            assert!(parsed.get("tunnelProvider").is_none(), "{parsed}");
        }

        let port = 58_992u16;
        let shared = make_shared(port, "oauth", true, None);
        write_owner_state(&shared);
        let file = home_state_dir().join(format!("mcp-{port}.json"));
        let parsed: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        let _ = std::fs::remove_file(&file);
        assert_eq!(parsed["tunnelProvider"], "cloudflare", "{parsed}");
        assert_eq!(parsed["oauthStatePersistent"], true, "{parsed}");
    }

    #[test]
    fn format_http_response_deduplicates_headers_and_sets_reason_phrases() {
        let html = format_http_response(
            200,
            "application/json",
            &[("Content-Type".to_string(), "text/html; charset=utf-8".to_string())],
            "<h1>ok</h1>",
        );
        assert!(html.starts_with("HTTP/1.1 200 OK\r\n"), "{html}");
        assert_eq!(html.matches("Content-Type:").count(), 1, "{html}");
        assert!(html.contains("Content-Type: text/html; charset=utf-8\r\n"), "{html}");

        let reg = format_http_response(
            201,
            "application/json",
            &[
                ("Content-Type".to_string(), "application/json".to_string()),
                ("Cache-Control".to_string(), "no-store".to_string()),
            ],
            "{}",
        );
        assert!(reg.starts_with("HTTP/1.1 201 Created\r\n"), "{reg}");
        assert_eq!(reg.matches("Content-Type:").count(), 1, "{reg}");
        assert_eq!(reg.matches("Cache-Control:").count(), 1, "{reg}");

        let redir = format_http_response(302, "application/json", &[("Location".to_string(), "https://example.com".to_string())], "");
        assert!(redir.starts_with("HTTP/1.1 302 Found\r\n"), "{redir}");

        let bad_gw = format_http_response(502, "application/json", &[], "");
        assert!(bad_gw.starts_with("HTTP/1.1 502 Bad Gateway\r\n"), "{bad_gw}");
    }

    #[test]
    fn extract_bearer_token_is_case_insensitive_and_strict_on_scheme() {
        assert_eq!(extract_bearer_token("Bearer abc123"), "abc123");
        assert_eq!(extract_bearer_token("bearer   xyz789 "), "xyz789");
        assert_eq!(extract_bearer_token("BEARER tok"), "tok");
        assert_eq!(extract_bearer_token("Basic dXNlcjpwYXNz"), "");
        assert_eq!(extract_bearer_token("justatoken"), "");
    }

    #[test]
    fn do_reload_clears_stale_sessions_and_reports_count() {
        let port = 58_993u16;
        let mut shared = make_shared(port, "oauth", false, None);
        shared.sessions.insert(
            "s1".to_string(),
            SessionInfo {
                workspace: "/tmp".to_string(),
                scopes: vec![],
                client_id: "c1".to_string(),
                created_at: 1000,
                last_activity_at: 1000,
            },
        );
        shared.sessions.insert(
            "s2".to_string(),
            SessionInfo {
                workspace: "/tmp".to_string(),
                scopes: vec![],
                client_id: "c2".to_string(),
                created_at: 1000,
                last_activity_at: 1000,
            },
        );
        let result = do_reload(&mut shared, None).unwrap();
        let _ = std::fs::remove_file(home_state_dir().join(format!("mcp-{port}.json")));
        assert_eq!(result["sessionsClosed"], 2, "{result}");
        assert!(shared.sessions.is_empty());
    }

    #[test]
    fn prune_expired_sessions_evicts_idle_and_reports_telemetry() {
        let mut shared = make_shared(58_994u16, "oauth", false, None);
        let now = crate::rune_natives::now_ms_i64();
        shared.sessions.insert(
            "stale".to_string(),
            SessionInfo {
                workspace: "/tmp".to_string(),
                scopes: vec![],
                client_id: "c1".to_string(),
                created_at: now - 700_000,
                last_activity_at: now - 600_000,
            },
        );
        shared.sessions.insert(
            "active".to_string(),
            SessionInfo {
                workspace: "/tmp".to_string(),
                scopes: vec![],
                client_id: "c2".to_string(),
                created_at: now - 700_000,
                last_activity_at: now - 5_000,
            },
        );
        let evicted = prune_expired_sessions_with_ttl(&mut shared, now, 600_000);
        assert_eq!(evicted, 1);
        assert!(!shared.sessions.contains_key("stale"));
        assert!(shared.sessions.contains_key("active"));

        let status = owner_status(&shared);
        assert_eq!(status["activeSessions"], 1, "{status}");
        assert!(status["sessionTelemetry"]["oldestSessionAgeMs"].as_i64().unwrap() >= 700_000, "{status}");
        assert!(status["sessionTelemetry"]["oldestIdleMs"].as_i64().unwrap() >= 5_000, "{status}");
    }

    #[test]
    fn filter_and_annotate_oauth_tools_emits_oauth2_security_schemes() {
        let mut resp = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": {
                "tools": [
                    { "name": "superagent_get_workspace", "_meta": { "securitySchemes": [{ "type": "http", "scheme": "bearer", "note": null }] } },
                    { "name": "superagent_exec_command", "_meta": { "securitySchemes": [{ "type": "http", "scheme": "bearer", "note": "dangerous" }] } },
                    { "name": "superagent_grant_project_access", "_meta": { "securitySchemes": [{ "type": "http", "scheme": "bearer", "note": "dangerous" }] } }
                ]
            }
        });
        let scopes = vec!["mcp:tools".into(), "mcp:tools:write".into(), "mcp:tools:admin".into()];
        filter_and_annotate_oauth_tools(&mut resp, &scopes);
        let tools = resp["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 3);
        assert_eq!(
            tools[0]["_meta"]["securitySchemes"],
            serde_json::json!([{ "type": "oauth2", "scopes": ["mcp:tools"] }])
        );
        assert_eq!(
            tools[1]["_meta"]["securitySchemes"],
            serde_json::json!([{ "type": "oauth2", "scopes": ["mcp:tools", "mcp:tools:write"] }])
        );
        assert_eq!(
            tools[2]["_meta"]["securitySchemes"],
            serde_json::json!([{ "type": "oauth2", "scopes": ["mcp:tools", "mcp:tools:write", "mcp:tools:admin"] }])
        );
    }

    #[test]
    fn handle_owner_connection_head_mcp_returns_401_empty_body() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let shared = Arc::new(Mutex::new(make_shared(port, "oauth", false, None)));
        let stop = Arc::new(AtomicBool::new(false));
        let (job_tx, _job_rx) = mpsc::channel::<VmJob>();

        let s_clone = shared.clone();
        let stop_clone = stop.clone();
        let server = std::thread::spawn(move || {
            let stream = loop {
                match listener.accept() {
                    Ok((s, _)) => break s,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(e) => panic!("accept failed: {e}"),
                }
            };
            handle_owner_connection(stream, s_clone, job_tx, stop_clone);
        });

        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client
            .write_all(format!("HEAD /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n").as_bytes())
            .unwrap();
        client.flush().unwrap();
        let mut raw = String::new();
        client.read_to_string(&mut raw).unwrap();
        server.join().unwrap();

        let (head, body) = raw.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("HTTP/1.1 401 Unauthorized\r\n"), "{head}");
        assert!(head.contains("WWW-Authenticate: Bearer resource_metadata="), "{head}");
        assert!(body.is_empty(), "{body}");
    }

    #[test]
    fn issuer_oauth_state_dir_isolates_rotating_quick_tunnel_issuers() {
        let base = std::env::temp_dir().join(format!("sa-mcp-issuer-iso-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        let issuer_a = "https://alpha-one.trycloudflare.com";
        let issuer_b = "https://beta-two.trycloudflare.com";
        let dir_a = crate::mcp_oauth::issuer_oauth_state_dir(&base, issuer_a);
        let dir_a_slash = crate::mcp_oauth::issuer_oauth_state_dir(&base, "https://alpha-one.trycloudflare.com/");
        let dir_b = crate::mcp_oauth::issuer_oauth_state_dir(&base, issuer_b);
        assert_eq!(dir_a, dir_a_slash);
        assert_ne!(dir_a, dir_b);
        assert!(dir_a.starts_with(base.join("mcp-oauth")));
        let leaf = dir_a.file_name().unwrap().to_string_lossy();
        assert!(leaf.starts_with("issuer-") && leaf.len() == "issuer-".len() + 16, "{leaf}");

        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();
        let store_a = DurableOAuthStore::load(&dir_a, issuer_a).unwrap();
        let store_b = DurableOAuthStore::load(&dir_b, issuer_b).unwrap();
        assert!(store_a.is_usable());
        assert!(store_b.is_usable());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn handle_owner_connection_reads_split_packet_oauth_post_body() {
        let dir = std::env::temp_dir().join(format!("sa-mcp-gw-split-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let issuer = format!("http://127.0.0.1:{port}");
        let store = DurableOAuthStore::load(&dir, &issuer).unwrap();
        let (_, hash) = generate_bootstrap_code();
        let mut shared = make_shared(port, "oauth", false, None);
        shared.oauth_service = Some(Arc::new(Mutex::new(OAuthService::new(store, hash))));
        let shared = Arc::new(Mutex::new(shared));
        let stop = Arc::new(AtomicBool::new(false));
        let (job_tx, _job_rx) = mpsc::channel::<VmJob>();

        let s_clone = shared.clone();
        let stop_clone = stop.clone();
        let server = std::thread::spawn(move || {
            let stream = loop {
                match listener.accept() {
                    Ok((s, _)) => break s,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(e) => panic!("accept failed: {e}"),
                }
            };
            handle_owner_connection(stream, s_clone, job_tx, stop_clone);
        });

        let body = r#"{"redirect_uris":["https://chatgpt.com/connector/oauth/test"],"client_name":"Test"}"#;
        let head = format!(
            "POST /oauth/register HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client.write_all(head.as_bytes()).unwrap();
        client.flush().unwrap();
        std::thread::sleep(Duration::from_millis(80));
        client.write_all(body.as_bytes()).unwrap();
        client.flush().unwrap();

        let mut raw = String::new();
        client.read_to_string(&mut raw).unwrap();
        server.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);

        assert!(raw.starts_with("HTTP/1.1 201 Created\r\n"), "{raw}");
        assert_eq!(raw.matches("Content-Type:").count(), 1, "{raw}");
        assert_eq!(raw.matches("Cache-Control:").count(), 1, "{raw}");
        assert!(raw.contains("\"client_id\""), "{raw}");
    }
}
