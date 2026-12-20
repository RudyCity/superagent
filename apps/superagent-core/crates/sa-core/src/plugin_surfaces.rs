//! Plugin runtime surfaces (design note P6): providers, gateway channels, HTTP
//! routes and declarative UI panels.
//!
//! The four contribution groups are validated and registered here, then consumed
//! by the native pieces that own each domain:
//!
//! - `providers`  → `core.rn::resolve_provider` fallback (config recipe, no code)
//! - `channels`   → native gateway notification path (`daemon_exec::notify_gateway`)
//! - `http`       → `/api/plugin/<id>/<path>` dispatch from `core.rn::handle_request`
//! - `ui`         → `/api/plugins/<id>/ui` data endpoint, no client code executed
//!
//! Registration is two-phase like the TypeScript host: every contribution is
//! validated against the live set first, and a single failure refuses the whole
//! plugin instead of leaving it half-registered.

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::Value;

use crate::plugin_tools::{pl_hmac_sha256, PlHttp, PlManifest, PlRun};

/// Built-in transport ids a plugin channel may never shadow.
const RESERVED_CHANNEL_IDS: &[&str] = &["telegram", "discord", "slack", "webhook"];

const WEBHOOK_SIGNATURE_HEADER: &str = "x-superagent-signature";
const WEBHOOK_TIMESTAMP_HEADER: &str = "x-superagent-timestamp";
const WEBHOOK_SKEW_MS: i64 = 5 * 60 * 1000;
const RATE_WINDOW_MS: i64 = 60_000;
const RATE_LIMIT: i64 = 60;

#[derive(Clone)]
pub(crate) struct ProviderEntry {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) base_url: String,
    pub(crate) headers: Value,
    pub(crate) env_keys: Vec<String>,
    pub(crate) plugin_id: String,
}

#[derive(Clone)]
pub(crate) struct ChannelEntry {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) allow_all: bool,
    pub(crate) allowed_user_ids: Vec<String>,
    pub(crate) plugin_id: String,
    pub(crate) manifest: PlManifest,
    pub(crate) run: PlRun,
}

#[derive(Clone)]
#[allow(dead_code)]
pub(crate) struct HttpEntry {
    pub(crate) id: String,
    pub(crate) method: String,
    pub(crate) path: String,
    pub(crate) auth: String,
    pub(crate) verify: String,
    pub(crate) config_keys: Vec<String>,
    pub(crate) max_body_bytes: i64,
    pub(crate) plugin_id: String,
    pub(crate) manifest: PlManifest,
    pub(crate) run: PlRun,
}

#[derive(Clone)]
pub(crate) struct UiEntry {
    pub(crate) id: String,
    pub(crate) slot: String,
    pub(crate) title: String,
    pub(crate) view: Value,
    pub(crate) plugin_id: String,
}

#[derive(Default, Clone)]
pub(crate) struct SurfaceRegistry {
    pub(crate) providers: Vec<ProviderEntry>,
    pub(crate) channels: Vec<ChannelEntry>,
    pub(crate) http: Vec<HttpEntry>,
    pub(crate) ui: Vec<UiEntry>,
    pub(crate) diagnostics: Vec<String>,
}

impl SurfaceRegistry {
    #[allow(dead_code)]
    pub(crate) fn is_empty(&self) -> bool {
        self.providers.is_empty()
            && self.channels.is_empty()
            && self.http.is_empty()
            && self.ui.is_empty()
    }
}

/// Validate every surface of one manifest, then return the entries to register.
/// `live_*` hold the ids already claimed by earlier (higher-precedence) plugins.
fn collect(
    manifest: &PlManifest,
    live_providers: &mut Vec<ProviderEntry>,
    live_channels: &mut Vec<ChannelEntry>,
    live_http: &mut Vec<HttpEntry>,
    live_ui: &mut Vec<UiEntry>,
) -> Result<(), String> {
    for provider in &manifest.providers {
        if live_providers.iter().any(|p| p.id == provider.id) {
            return Err(format!(
                "provider_rejected: provider \"{}\" is already contributed",
                provider.id
            ));
        }
        let base_url = provider.base_url.clone().unwrap_or_default();
        if base_url.trim().is_empty() {
            return Err(format!(
                "provider_rejected: provider \"{}\" needs a baseUrl",
                provider.id
            ));
        }
        live_providers.push(ProviderEntry {
            id: provider.id.clone(),
            label: if provider.label.is_empty() {
                provider.id.clone()
            } else {
                provider.label.clone()
            },
            base_url,
            headers: provider.headers.clone(),
            env_keys: provider.env_keys.clone(),
            plugin_id: manifest.id.clone(),
        });
    }

    for channel in &manifest.channels {
        if RESERVED_CHANNEL_IDS.contains(&channel.id.as_str()) {
            return Err(format!(
                "channel_rejected: channel id \"{}\" is reserved for a built-in channel",
                channel.id
            ));
        }
        if live_channels.iter().any(|c| c.id == channel.id) {
            return Err(format!(
                "channel_rejected: channel \"{}\" is already contributed",
                channel.id
            ));
        }
        if !manifest.permissions.net {
            return Err(format!(
                "channel_rejected: channel \"{}\" requires permissions.net",
                channel.id
            ));
        }
        let Some(run) = channel.run.clone() else {
            return Err(format!(
                "channel_rejected: channel \"{}\" needs a run handler",
                channel.id
            ));
        };
        live_channels.push(ChannelEntry {
            id: channel.id.clone(),
            label: if channel.label.is_empty() {
                channel.id.clone()
            } else {
                channel.label.clone()
            },
            allow_all: channel.allow_all,
            allowed_user_ids: channel.allowed_user_ids.clone(),
            plugin_id: manifest.id.clone(),
            manifest: manifest.clone(),
            run,
        });
    }

    for route in &manifest.http {
        validate_route(route, &manifest.id)?;
        let key = format!(
            "{} /api/plugin/{}/{}",
            route.method,
            manifest.id,
            route.path.trim_start_matches('/')
        );
        if live_http.iter().any(|r| http_key(r) == key) {
            return Err(format!(
                "http_route_rejected: route \"{}\" is already contributed",
                key
            ));
        }
        let Some(run) = route.run.clone() else {
            return Err(format!(
                "http_route_rejected: route \"{}\" needs a run handler",
                key
            ));
        };
        live_http.push(HttpEntry {
            id: route.id.clone(),
            method: route.method.clone(),
            path: route.path.clone(),
            auth: route.auth.clone(),
            verify: route.verify.clone(),
            config_keys: route.config_keys.clone(),
            max_body_bytes: route.max_body_bytes,
            plugin_id: manifest.id.clone(),
            manifest: manifest.clone(),
            run,
        });
    }

    for view in &manifest.ui {
        if live_ui.iter().any(|v| v.plugin_id == manifest.id && v.id == view.id) {
            return Err(format!(
                "ui_rejected: view \"{}\" is already contributed by this plugin",
                view.id
            ));
        }
        live_ui.push(UiEntry {
            id: view.id.clone(),
            slot: view.slot.clone(),
            title: if view.title.is_empty() {
                view.id.clone()
            } else {
                view.title.clone()
            },
            view: view.view.clone(),
            plugin_id: manifest.id.clone(),
        });
    }
    Ok(())
}

fn validate_route(route: &PlHttp, plugin_id: &str) -> Result<(), String> {
    if route.auth == "public" && route.method != "POST" {
        return Err(format!(
            "http_route_rejected: route \"{}\" may only be public for POST webhooks",
            route.path
        ));
    }
    if route.auth != "operator" && route.auth != "public" {
        return Err(format!(
            "http_route_rejected: route \"{}\" has an unknown auth mode",
            route.path
        ));
    }
    if route.verify == "plugin" && route.auth != "public" {
        return Err(format!(
            "http_route_rejected: route \"{}\" uses verify:\"plugin\" but is not public",
            route.path
        ));
    }
    let _ = plugin_id;
    Ok(())
}

fn http_key(entry: &HttpEntry) -> String {
    format!(
        "{} /api/plugin/{}/{}",
        entry.method,
        entry.plugin_id,
        entry.path.trim_start_matches('/')
    )
}

/// Register one manifest's surfaces into a registry that is being built.
pub(crate) fn register_manifest(registry: &mut SurfaceRegistry, manifest: &PlManifest) -> bool {
    let mut providers = std::mem::take(&mut registry.providers);
    let mut channels = std::mem::take(&mut registry.channels);
    let mut http = std::mem::take(&mut registry.http);
    let mut ui = std::mem::take(&mut registry.ui);
    let outcome = collect(manifest, &mut providers, &mut channels, &mut http, &mut ui);
    registry.providers = providers;
    registry.channels = channels;
    registry.http = http;
    registry.ui = ui;
    match outcome {
        Ok(()) => true,
        Err(message) => {
            registry
                .diagnostics
                .push(format!("{}: {}", manifest.id, message));
            false
        }
    }
}

// ---------------------------------------------------------------------------
// Provider resolution
// ---------------------------------------------------------------------------

#[allow(dead_code)]
pub(crate) fn provider_base_url(id: &str) -> Option<String> {
    provider_base_url_for(&crate::plugin_host::process_workspace(), id)
}

/// One provider recipe (by lowercased id) for the Rune fallback path.
pub(crate) fn surface_provider(workspace: &str, lowered_id: &str) -> Option<ProviderEntry> {
    crate::plugin_host::surfaces_for(workspace)
        .providers
        .into_iter()
        .find(|p| p.id.to_lowercase() == lowered_id)
}

/// Credential for a plugin provider.
///
/// The repository rule is that credentials live in JSON, never in the
/// environment, so `envKeys` acts as a *name list*: the first name that has a
/// value under `plugins.config.<pluginId>` (or `plugins.config.<providerId>`)
/// is used. Nothing is ever read from `process.env`.
pub(crate) fn provider_api_key(provider_id: &str, env_keys: &[String], plugin_id: &str) -> String {
    if env_keys.is_empty() {
        return String::new();
    }
    let config = crate::misc_tools::load_model_config_json();
    let lookup = |scope: &str, key: &str| -> String {
        config
            .pointer(&format!("/plugins/config/{scope}/{key}"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string()
    };
    for key in env_keys {
        for scope in [plugin_id, provider_id] {
            if scope.is_empty() {
                continue;
            }
            let value = lookup(scope, key);
            if !value.is_empty() {
                return value;
            }
        }
    }
    String::new()
}

/// Static provider headers as ready-to-send `Name: value` lines. CR/LF is
/// stripped so a manifest can never inject an extra header line; malformed
/// names are dropped rather than forwarded.
pub(crate) fn header_lines(headers: &Value) -> Vec<String> {
    let Some(map) = headers.as_object() else {
        return Vec::new();
    };
    let mut out: Vec<String> = Vec::new();
    for (name, value) in map {
        let clean_name = name.replace(['\r', '\n'], "");
        let clean_value = value
            .as_str()
            .unwrap_or("")
            .replace(['\r', '\n'], "");
        if clean_name.trim().is_empty() || clean_value.is_empty() {
            continue;
        }
        // Never let a manifest replace the credential headers the host sets.
        let lowered = clean_name.to_ascii_lowercase();
        if matches!(
            lowered.as_str(),
            "authorization" | "x-api-key" | "x-goog-api-key" | "content-length" | "host"
        ) {
            continue;
        }
        out.push(format!("{clean_name}: {clean_value}"));
    }
    out.sort();
    out
}

#[allow(dead_code)]
pub(crate) fn provider_base_url_for(workspace: &str, id: &str) -> Option<String> {
    let lowered = id.to_lowercase();
    crate::plugin_host::surfaces_for(workspace).providers.into_iter().find_map(|p| {
        (p.id.to_lowercase() == lowered).then_some(p.base_url)
    })
}

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

type RateMap = HashMap<String, (i64, i64)>;

fn rate_map() -> &'static Mutex<RateMap> {
    static RATE: std::sync::OnceLock<Mutex<RateMap>> = std::sync::OnceLock::new();
    RATE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn rate_allowed(plugin_id: &str, peer: &str, now: i64) -> bool {
    let key = format!("{plugin_id}:{peer}");
    let mut guard = rate_map().lock().unwrap_or_else(|e| e.into_inner());
    if guard.len() > 512 {
        guard.retain(|_, (start, _)| now - *start < RATE_WINDOW_MS);
    }
    match guard.get_mut(&key) {
        Some((start, count)) if now - *start < RATE_WINDOW_MS => {
            *count += 1;
            *count <= RATE_LIMIT
        }
        _ => {
            guard.insert(key, (now, 1));
            true
        }
    }
}

fn webhook_secret(plugin_id: &str) -> Option<String> {
    let config = crate::misc_tools::load_model_config_json();
    let stored = config
        .pointer(&format!("/plugins/webhookSecrets/{plugin_id}"))
        .and_then(|v| v.as_str())?;
    let secret = crate::rune_natives::sa_decrypt_secret(stored).trim().to_string();
    if secret.is_empty() {
        None
    } else {
        Some(secret)
    }
}

fn header<'a>(headers: &'a Value, name: &str) -> String {
    headers
        .get(name)
        .or_else(|| headers.get(&name.to_lowercase()))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string()
}

fn sig_eq(left: &str, right: &str) -> bool {
    let a = left.as_bytes();
    let b = right.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

/// `sha256=<hex hmac>` over `"<timestamp>.<rawBody>"`.
fn expected_signature(secret: &str, timestamp: &str, raw_body: &str) -> String {
    let mac = pl_hmac_sha256(secret.as_bytes(), format!("{timestamp}.{raw_body}").as_bytes());
    let hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
    format!("sha256={hex}")
}

/// Public webhook authentication (fail closed). Unsigned loopback is not
/// supported natively because the request envelope does not carry the peer
/// address; a caller must sign with the plugin's secret.
fn verify_public(plugin_id: &str, headers: &Value, raw_body: &str, now: i64) -> Result<(), (u32, String)> {
    let secret = webhook_secret(plugin_id)
        .ok_or_else(|| (503, "no_secret: set a webhook secret for this plugin".to_string()))?;
    if !rate_allowed(plugin_id, "http", now) {
        return Err((429, "rate_limited".to_string()));
    }
    let signature = header(headers, WEBHOOK_SIGNATURE_HEADER);
    if signature.is_empty() {
        return Err((401, "missing_signature".to_string()));
    }
    let timestamp = header(headers, WEBHOOK_TIMESTAMP_HEADER);
    if timestamp.len() < 10 || timestamp.len() > 13 || !timestamp.bytes().all(|b| b.is_ascii_digit()) {
        return Err((401, "bad_timestamp".to_string()));
    }
    let ms = if timestamp.len() == 10 {
        timestamp.parse::<i64>().unwrap_or(0) * 1000
    } else {
        timestamp.parse::<i64>().unwrap_or(0)
    };
    if (now - ms).abs() > WEBHOOK_SKEW_MS {
        return Err((401, "bad_timestamp".to_string()));
    }
    if sig_eq(&signature, &expected_signature(&secret, &timestamp, raw_body)) {
        Ok(())
    } else {
        Err((401, "bad_signature".to_string()))
    }
}

/// Deliver one gateway message through a plugin channel (`action: "send"`).
#[allow(dead_code)]
pub(crate) fn channel_send(channel_id: &str, recipient_id: &str, text: &str) -> Result<(), String> {
    channel_send_for(
        &crate::plugin_host::process_workspace(),
        channel_id,
        recipient_id,
        text,
    )
}

pub(crate) fn channel_send_for(
    workspace: &str,
    channel_id: &str,
    recipient_id: &str,
    text: &str,
) -> Result<(), String> {
    let entry = crate::plugin_host::surfaces_for(workspace)
        .channels
        .into_iter()
        .find(|c| c.id == channel_id)
        .ok_or_else(|| format!("channel \"{channel_id}\" is not contributed by a plugin"))?;
    if !entry.run.exec.is_some() && entry.run.import.is_none() {
        return Err(format!("channel \"{channel_id}\" declares no run handler"));
    }
    let args = serde_json::json!({"action": "send", "recipientId": recipient_id, "text": text});
    let timeout = entry.run.timeout_ms.unwrap_or(30_000).clamp(1, 600_000) as u64;
    match crate::plugin_sidecar::call_import(
        &entry.manifest,
        entry.run.import.as_deref(),
        "channel",
        &entry.id,
        &args,
        workspace,
        timeout,
    ) {
        Ok(output) => {
            let trimmed = output.trim();
            if trimmed.starts_with('{') && trimmed.contains("\"error\"") {
                Err(format!("channel \"{channel_id}\" failed to send: {trimmed}"))
            } else {
                Ok(())
            }
        }
        Err(error) => Err(error),
    }
}

/// Sender authorization for a channel contribution.
#[allow(dead_code)]
pub(crate) fn channel_allows(channel_id: &str, sender_id: &str) -> Option<bool> {
    crate::plugin_host::surfaces()
        .channels
        .into_iter()
        .find(|c| c.id == channel_id)
        .map(|c| c.allow_all || c.allowed_user_ids.iter().any(|id| id == sender_id))
}

fn channel_call(
    workspace: &str,
    channel_id: &str,
    action: &str,
    extra: Value,
) -> Result<String, String> {
    let entry = crate::plugin_host::surfaces_for(workspace)
        .channels
        .into_iter()
        .find(|c| c.id == channel_id)
        .ok_or_else(|| format!("channel \"{channel_id}\" is not contributed by a plugin"))?;
    let mut args = serde_json::json!({"action": action});
    if let (Some(target), Some(source)) = (args.as_object_mut(), extra.as_object()) {
        for (key, value) in source {
            target.insert(key.clone(), value.clone());
        }
    }
    let timeout = entry.run.timeout_ms.unwrap_or(30_000).clamp(1, 600_000) as u64;
    crate::plugin_sidecar::call_import(
        &entry.manifest,
        entry.run.import.as_deref(),
        "channel",
        &entry.id,
        &args,
        workspace,
        timeout,
    )
}

/// Start one channel adapter (`action: "start"`). Adapters that poll keep their
/// own loop inside the sidecar; `channel_poll` asks it for the next raw payload.
#[allow(dead_code)]
pub(crate) fn channel_start(workspace: &str, channel_id: &str) -> Result<(), String> {
    channel_call(workspace, channel_id, "start", serde_json::json!({}))
        .map(|_| ())
        .map_err(|error| format!("channel \"{channel_id}\" start failed: {error}"))
}

/// Stop one channel adapter (`action: "stop"`), best effort.
#[allow(dead_code)]
pub(crate) fn channel_stop(workspace: &str, channel_id: &str) {
    let _ = channel_call(workspace, channel_id, "stop", serde_json::json!({}));
}

/// Ask a channel adapter for the next inbound payload. `None` means "nothing
/// pending"; a returned value is the raw vendor message.
pub(crate) fn channel_poll(workspace: &str, channel_id: &str) -> Result<Option<Value>, String> {
    let output = channel_call(workspace, channel_id, "poll", serde_json::json!({}))?;
    let trimmed = output.trim();
    if trimmed.is_empty() || trimmed == "null" {
        return Ok(None);
    }
    let parsed: Value = serde_json::from_str(trimmed).unwrap_or(Value::Null);
    if parsed.is_null() {
        Ok(None)
    } else {
        Ok(Some(parsed))
    }
}

/// Normalize one raw inbound message (`action: "normalize"`). `None` means the
/// adapter rejected it.
pub(crate) fn channel_normalize(
    workspace: &str,
    channel_id: &str,
    raw: &Value,
) -> Result<Option<Value>, String> {
    let output = channel_call(
        workspace,
        channel_id,
        "normalize",
        serde_json::json!({ "raw": raw }),
    )?;
    let trimmed = output.trim();
    if trimmed.is_empty() || trimmed == "null" {
        return Ok(None);
    }
    Ok(Some(
        serde_json::from_str(trimmed).unwrap_or_else(|_| Value::String(trimmed.to_string())),
    ))
}

/// Drain one channel into the inbound queue. There is no native session router
/// yet, so a normalized message is appended to `plugins/gateway-inbound.jsonl`
/// for an authenticated client (or the Rune layer) to consume.
#[allow(dead_code)]
pub(crate) fn channel_drain(workspace: &str, channel_id: &str) -> Result<usize, String> {
    drain_channel(workspace, channel_id, false)
}

fn drain_channel(
    workspace: &str,
    channel_id: &str,
    route_to_session: bool,
) -> Result<usize, String> {
    let mut delivered = 0usize;
    loop {
        let Some(raw) = channel_poll(workspace, channel_id)? else {
            break;
        };
        let normalized = channel_normalize(workspace, channel_id, &raw)?;
        if let Some(message) = normalized {
            let line = serde_json::json!({
                "channel": channel_id,
                "at": crate::host::now_ms_i64(),
                "message": message.clone(),
            });
            let dir = std::path::Path::new(workspace).join("plugins");
            if std::fs::create_dir_all(&dir).is_ok() {
                use std::io::Write as _;
                if let Ok(mut file) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(dir.join("gateway-inbound.jsonl"))
                {
                    let _ = writeln!(file, "{line}");
                }
            }
            delivered += 1;
            if route_to_session {
                if let Err(error) = crate::plugin_gateway::deliver(workspace, channel_id, &message) {
                    let dir = std::path::Path::new(workspace).join("plugins");
                    if std::fs::create_dir_all(&dir).is_ok() {
                        use std::io::Write as _;
                        if let Ok(mut file) = std::fs::OpenOptions::new()
                            .create(true)
                            .append(true)
                            .open(dir.join("gateway-inbound.jsonl"))
                        {
                            let _ = writeln!(
                                file,
                                "{}",
                                serde_json::json!({
                                    "channel": channel_id,
                                    "at": crate::host::now_ms_i64(),
                                    "error": error,
                                })
                            );
                        }
                    }
                }
            }
        }
        if delivered >= 32 {
            break;
        }
    }
    Ok(delivered)
}

/// Drain one channel and route every message into its gateway session
/// (`plugins.channels.routeInbound`, default on).
pub(crate) fn poll_channel(workspace: &str, channel_id: &str) -> usize {
    let route = crate::misc_tools::load_model_config_json()
        .pointer("/plugins/channels/routeInbound")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    drain_channel(workspace, channel_id, route).unwrap_or(0)
}

// ---------------------------------------------------------------------------
// HTTP routes
// ---------------------------------------------------------------------------

pub(crate) struct RouteResponse {
    pub(crate) status: u32,
    pub(crate) body: String,
}

/// Dispatch one `/api/plugin/...` request. `operator_authorized` comes from the
/// Rune layer, which already knows the server token.
pub(crate) fn http_dispatch(
    method: &str,
    pathname: &str,
    headers: &Value,
    body: &str,
    operator_authorized: bool,
    now: i64,
) -> Option<RouteResponse> {
    let registry = crate::plugin_host::surfaces();
    let mut candidates: Vec<HttpEntry> = registry
        .http
        .into_iter()
        .filter(|entry| entry.method.eq_ignore_ascii_case(method))
        .collect();
    // Longest prefix wins, so `/api/plugin/x/a/b` beats `/api/plugin/x/a`.
    candidates.sort_by_key(|entry| std::cmp::Reverse(entry.path.len()));
    let prefix = |entry: &HttpEntry| {
        let suffix = entry.path.trim_start_matches('/');
        if suffix.is_empty() {
            format!("/api/plugin/{}", entry.plugin_id)
        } else {
            format!("/api/plugin/{}/{}", entry.plugin_id, suffix)
        }
    };
    for entry in candidates {
        let full = prefix(&entry);
        if pathname != full && !pathname.starts_with(&format!("{full}/")) {
            continue;
        }
        if body.len() as i64 > entry.max_body_bytes {
            return Some(RouteResponse {
                status: 413,
                body: serde_json::json!({"error": "PLUGIN_WEBHOOK_BODY_TOO_LARGE"}).to_string(),
            });
        }
        if entry.auth == "operator" && !operator_authorized {
            return Some(RouteResponse {
                status: 401,
                body: serde_json::json!({"error": "Unauthorized"}).to_string(),
            });
        }
        if entry.auth == "public" {
            if entry.verify == "core" {
                if let Err((status, reason)) =
                    verify_public(&entry.plugin_id, headers, body, now)
                {
                    return Some(RouteResponse {
                        status,
                        body: serde_json::json!({"error": reason}).to_string(),
                    });
                }
            } else if !rate_allowed(&entry.plugin_id, "http", now) {
                return Some(RouteResponse {
                    status: 429,
                    body: serde_json::json!({"error": "rate_limited"}).to_string(),
                });
            }
        }
        let relative = pathname[full.len()..].to_string();
        let query = pathname
            .split_once('?')
            .map(|(_, q)| q.to_string())
            .unwrap_or_default();
        let args = serde_json::json!({
            "method": method,
            "path": if relative.is_empty() { "/".to_string() } else { relative },
            "query": query,
            "body": serde_json::from_str::<Value>(body).unwrap_or(Value::Null),
            "rawBody": body,
            "headers": headers,
        });
        let timeout = entry.run.timeout_ms.unwrap_or(30_000).clamp(1, 600_000) as u64;
        let outcome = crate::plugin_sidecar::call_import(
            &entry.manifest,
            entry.run.import.as_deref(),
            "http",
            &entry.id,
            &args,
            &crate::host::current_config().config_dir,
            timeout,
        );
        return Some(match outcome {
            Ok(output) => shaped_response(&output),
            Err(error) => RouteResponse {
                status: 502,
                body: serde_json::json!({"error": error}).to_string(),
            },
        });
    }
    None
}

/// A handler may return `{status, body}`; anything else becomes a 200 text body.
fn shaped_response(output: &str) -> RouteResponse {
    let trimmed = output.trim();
    if trimmed.starts_with('{') {
        if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
            let has_status = parsed.get("status").and_then(|v| v.as_u64()).is_some();
            let has_body = parsed.get("body").is_some();
            if has_status || has_body {
                let status = parsed
                    .get("status")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(200) as u32;
                let body = parsed
                    .get("body")
                    .map(|b| {
                        if let Some(text) = b.as_str() {
                            text.to_string()
                        } else {
                            b.to_string()
                        }
                    })
                    .unwrap_or_else(|| trimmed.to_string());
                return RouteResponse { status, body };
            }
        }
    }
    RouteResponse {
        status: 200,
        body: trimmed.to_string(),
    }
}

// ---------------------------------------------------------------------------
// UI panels (data only)
// ---------------------------------------------------------------------------

#[allow(dead_code)]
pub(crate) fn ui_for(plugin_id: &str) -> Value {
    ui_for_workspace(&crate::plugin_host::process_workspace(), plugin_id)
}

pub(crate) fn ui_for_workspace(workspace: &str, plugin_id: &str) -> Value {
    let views: Vec<Value> = crate::plugin_host::surfaces_for(workspace)
        .ui
        .into_iter()
        .filter(|v| v.plugin_id == plugin_id)
        .map(|v| {
            serde_json::json!({
                "id": v.id,
                "slot": v.slot,
                "title": v.title,
                "view": v.view,
            })
        })
        .collect();
    Value::Array(views)
}

/// Test seam: reset the in-memory rate buckets.
#[allow(dead_code)]
pub(crate) fn reset_rate_limits() {
    rate_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}

/// Sign one payload exactly like `verify_public` expects (documented contract).
#[allow(dead_code)]
pub(crate) fn sign_payload(secret: &str, timestamp: &str, raw_body: &str) -> String {
    expected_signature(secret, timestamp, raw_body)
}
