//! Native MCP stdio server host.
//!
//! Owns stdin/stdout JSON-RPC framing for the Rune protocol script
//! (`mcp.rn`, apps/superagent-mcp) and executes tools/call against the
//! same dispatch machinery the Core agent uses, so MCP tool semantics
//! match Core tool semantics by construction. Local stdio identity is
//! trusted exactly as in the TS server (auto-granted session); the
//! transport carries no OAuth (HTTP MCP transport remains TS-side).

use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex, OnceLock};

use rune::{Context, Module, Source, Sources, Vm};
use serde_json::{json, Map, Value};

use crate::background_logs::{perform_log_slice, ResolvedLog};
use crate::dispatch::execute_tool;
use crate::host::{background_snapshots, state, TurnRequest};
use crate::mcp_catalog::{
    MCP_CONVERSATION_CAPABILITIES_JSON, MCP_DIRECT_MAP, MCP_DISABLED_TOOLS, MCP_GATEWAY_ADVERTISED_TOOLS,
    MCP_INSTRUCTIONS, MCP_PRIVILEGED_TOOLS, MCP_TOOL_CATALOG_JSON, MCP_TOOL_CLASSIFICATION,
    MCP_WORKSPACE_SCOPED_TOOLS,
};
use crate::misc_tools::load_model_config_json;
use crate::provider::ToolCallAccum;
use crate::rune_natives::{grant_session, rand_hex, sa_decrypt_secret, sa_random_session_id};

static ACTIVE_WORKSPACE: OnceLock<Mutex<String>> = OnceLock::new();
static MCP_SESSION_ID: OnceLock<String> = OnceLock::new();

fn active_workspace() -> String {
    ACTIVE_WORKSPACE
        .get()
        .and_then(|m| m.lock().ok())
        .map(|g| g.clone())
        .unwrap_or_default()
}

pub(crate) fn set_active_workspace(ws: &str) {
    if let Some(m) = ACTIVE_WORKSPACE.get() {
        if let Ok(mut g) = m.lock() {
            *g = ws.to_string();
        }
    }
}

pub(crate) fn mcp_session_id() -> &'static str {
    MCP_SESSION_ID.get_or_init(sa_random_session_id)
}

fn classification_of(name: &str) -> Option<&'static str> {
    MCP_TOOL_CLASSIFICATION
        .iter()
        .find(|(n, _)| *n == name)
        .map(|(_, level)| *level)
}

fn is_privileged(name: &str) -> bool {
    MCP_PRIVILEGED_TOOLS.contains(&name)
}

fn is_workspace_scoped(name: &str) -> bool {
    MCP_WORKSPACE_SCOPED_TOOLS.contains(&name)
}

fn annotations_for(name: &str) -> Option<Value> {
    if name == "superagent_tool_execute" {
        return Some(json!({
            "readOnlyHint": false, "destructiveHint": true,
            "idempotentHint": false, "openWorldHint": true,
        }));
    }
    match classification_of(name) {
        Some("safe") => Some(json!({
            "readOnlyHint": true, "destructiveHint": false,
            "idempotentHint": true, "openWorldHint": false,
        })),
        Some("dangerous") => Some(json!({
            "readOnlyHint": false, "destructiveHint": true,
            "idempotentHint": false, "openWorldHint": true,
        })),
        _ => None,
    }
}

fn approval_requirement(name: &str) -> Value {
    if name == "superagent_tool_execute" {
        return json!({
            "kind": "target_dependent",
            "note": "The nested target is reauthorized for OAuth scopes, project-scoped operation grants and host file policy.",
        });
    }
    if is_privileged(name) {
        return json!({
            "kind": "operator_admin",
            "oauthScope": "mcp:tools:admin",
            "requiredOAuthScopes": ["mcp:tools:write", "mcp:tools:admin"],
            "note": "Operator authorization requires BOTH write and admin OAuth scopes; native approval and host policy remain separate.",
        });
    }
    if is_workspace_scoped(name) {
        let dangerous = classification_of(name) == Some("dangerous");
        let scope = if dangerous { "mcp:tools:write" } else { "mcp:tools" };
        if name == "superagent_git_action" {
            return json!({
                "kind": "project",
                "oauthScope": scope,
                "capabilityMode": "action_dependent",
                "capabilitiesByAction": {
                    "status": "read", "diff": "read", "log": "read",
                    "add": "git", "commit": "git", "restore": "git", "clean": "git",
                },
                "note": "The authenticated MCP connection must have operator-approved Execute on the active registered local project. Host file policy and native consent remain independent.",
            });
        }
        return json!({
            "kind": "project",
            "oauthScope": scope,
            "note": "The authenticated MCP connection must have operator-approved Execute on the active registered local project. Host file policy and native consent remain independent.",
        });
    }
    if classification_of(name) == Some("dangerous") {
        json!({ "kind": "dangerous", "oauthScope": "mcp:tools:write" })
    } else {
        json!({ "kind": "safe", "oauthScope": "mcp:tools" })
    }
}

fn redact_secrets(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                let lower = k.to_lowercase();
                if lower.contains("apikey") || lower.contains("api_key") || lower.contains("secret") || lower.contains("token") {
                    *v = Value::String("***".to_string());
                } else {
                    redact_secrets(v);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                redact_secrets(item);
            }
        }
        _ => {}
    }
}

/// Resolve the active provider the same way core.rn `resolve_provider` does.
pub(crate) fn resolve_provider_rs(config: &Value) -> (String, String, String, String, String) {
    let active_id = match config.get("activePresetId") {
        Some(Value::Object(o)) => match o.get("single") {
            Some(Value::String(s)) if !s.is_empty() => s.clone(),
            _ => "default-single".to_string(),
        },
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => "default-single".to_string(),
    };
    let arr = config
        .get("presets")
        .and_then(|p| p.get("single"))
        .and_then(|v| v.as_array());
    let preset = arr.and_then(|items| {
        items.iter().find(|p| {
            let id = p.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let nm = p.get("name").and_then(|v| v.as_str()).unwrap_or("");
            id.eq_ignore_ascii_case(&active_id) || nm.eq_ignore_ascii_case(&active_id)
        })
    });
    let Some(preset) = preset else {
        return (String::new(), String::new(), String::new(), String::new(), "No active model preset configured".to_string());
    };
    let tier = preset
        .get("models")
        .and_then(|m| m.get("superagent"))
        .cloned()
        .unwrap_or(Value::Null);
    let mut profile_id = tier
        .get("providerProfileId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if profile_id.is_empty() {
        profile_id = tier
            .get("providerId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
    }
    let model = tier
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let providers = config
        .get("providers")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let profile = providers.iter().find(|p| {
        p.get("id").and_then(|v| v.as_str()).unwrap_or("") == profile_id
            || p.get("name").and_then(|v| v.as_str()).unwrap_or("") == profile_id
    });
    let Some(profile) = profile else {
        return (String::new(), String::new(), model, String::new(), format!("Provider profile not found: {profile_id}"));
    };
    let mut ptype = profile
        .get("provider")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if ptype.is_empty() {
        ptype = "custom".to_string();
    }
    let base_url = profile
        .get("baseUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let api_key = sa_decrypt_secret(
        profile
            .get("apiKey")
            .and_then(|v| v.as_str())
            .unwrap_or(""),
    );
    (base_url, api_key, model, ptype, String::new())
}

fn build_turn_request(workspace: &str) -> TurnRequest {
    let config = load_model_config_json();
    let (base_url, api_key, model, ptype, provider_error) = resolve_provider_rs(&config);
    let working = config
        .get("settings")
        .and_then(|s| s.get("contextWorkingLimit"))
        .and_then(|v| v.as_i64())
        .unwrap_or(200_000);
    TurnRequest {
        session_id: mcp_session_id().to_string(),
        workspace: workspace.to_string(),
        client_mode: "tline".to_string(),
        agent_profile: String::new(),
        provider_base_url: base_url,
        provider_api_key: api_key,
        provider_model: model,
        provider_type: ptype,
        provider_error,
        provider_headers: Vec::new(),
        system_prompt: MCP_INSTRUCTIONS.to_string(),
        model_limit: working,
        working_limit: working,
        subagent: None,
    }
}

fn text_result(text: String, is_error: bool) -> String {
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": is_error,
    })
    .to_string()
}

pub(crate) fn set_gateway_exposure(on: bool) {
    GATEWAY_MODE.store(on, std::sync::atomic::Ordering::SeqCst);
}

static GATEWAY_MODE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn resolve_workspace_from(args: &Value, hint: Option<&str>) -> String {
    if let Some(h) = hint {
        if !h.trim().is_empty() {
            // Explicit per-call overrides still win below; hint is the
            // session anchor only when args carry no workspace keys.
            let has_override = ["workspace", "cwd", "worktreePath"]
                .iter()
                .any(|k| args.get(*k).and_then(|v| v.as_str()).map(|v| !v.trim().is_empty()).unwrap_or(false));
            if !has_override {
                return h.to_string();
            }
        }
    }
    for key in ["workspace", "cwd", "worktreePath"] {
        if let Some(s) = args.get(key).and_then(|v| v.as_str()) {
            if !s.trim().is_empty() {
                return s.to_string();
            }
        }
    }
    active_workspace()
}

fn strip_routing_keys(args: &Value) -> Value {
    let mut out = match args {
        Value::Object(map) => {
            let mut m = Map::new();
            for (k, v) in map {
                if matches!(k.as_str(), "workspace" | "cwd" | "worktreePath" | "projectId") {
                    continue;
                }
                m.insert(k.clone(), v.clone());
            }
            Value::Object(m)
        }
        other => other.clone(),
    };
    if let Value::Object(map) = &mut out {
        map.remove("workspace");
    }
    out
}

fn execute_core_tool(core_name: &str, core_args: Value, workspace: &str) -> (String, bool) {
    let req = build_turn_request(workspace);
    let tc = ToolCallAccum {
        id: format!("mcp_{}", rand_hex(8)),
        name: core_name.to_string(),
        args_text: core_args.to_string(),
    };
    let description = crate::tool_schemas::tool_description(core_name, &core_args);
    execute_tool(&req, &tc, &core_args, &description)
}

fn apply_patch_operations(original: &str, operations: &[Value]) -> Result<String, String> {
    let eol = if original.contains("\r\n") { "\r\n" } else { "\n" };
    let normalized = original.replace("\r\n", "\n");
    let mut lines: Vec<String> = normalized.split('\n').map(|s| s.to_string()).collect();
    let total = lines.len() as i64;

    let mut indexed: Vec<(usize, &Value)> = operations.iter().enumerate().collect();
    let sort_line = |op: &Value| -> i64 {
        if op.get("kind").and_then(|v| v.as_str()) == Some("replace_block") {
            op.get("startLine").and_then(|v| v.as_i64()).unwrap_or(0)
        } else {
            op.get("line").and_then(|v| v.as_i64()).unwrap_or(0)
        }
    };
    indexed.sort_by(|a, b| sort_line(b.1).cmp(&sort_line(a.1)).then(b.0.cmp(&a.0)));

    for (_, op) in indexed {
        let kind = op.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        match kind {
            "replace_block" => {
                let start = op.get("startLine").and_then(|v| v.as_i64()).unwrap_or(0);
                let end = op.get("endLine").and_then(|v| v.as_i64()).unwrap_or(0);
                if start < 1 || end < start || end > total {
                    return Err(format!("Invalid replace_block range {start}..{end} for {total} lines."));
                }
                if let Some(expected) = op.get("expectedSnippet").and_then(|v| v.as_str()) {
                    let current = lines[(start - 1) as usize..end as usize].join("\n");
                    if !current.contains(&expected.replace("\r\n", "\n")) {
                        return Err(format!("Expected snippet mismatch on lines {start}..{end}."));
                    }
                }
                let replacement = op
                    .get("replacement")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .replace("\r\n", "\n");
                let repl_lines: Vec<String> = replacement.split('\n').map(|s| s.to_string()).collect();
                lines.splice((start - 1) as usize..end as usize, repl_lines);
            }
            "insert_before" => {
                let line_no = op.get("line").and_then(|v| v.as_i64()).unwrap_or(0);
                if line_no < 1 || line_no > total + 1 {
                    return Err(format!("Invalid insert_before line {line_no} for {total} lines."));
                }
                if let Some(expected) = op.get("expectedLineSnippet").and_then(|v| v.as_str()) {
                    if line_no <= total {
                        let current = lines.get((line_no - 1) as usize).map(|s| s.as_str()).unwrap_or("");
                        if !current.contains(&expected.replace("\r\n", "\n")) {
                            return Err(format!("Expected line snippet mismatch on line {line_no}."));
                        }
                    }
                }
                let content = op
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .replace("\r\n", "\n");
                let insert_lines: Vec<String> = content.split('\n').map(|s| s.to_string()).collect();
                lines.splice((line_no - 1) as usize..(line_no - 1) as usize, insert_lines);
            }
            "insert_after" => {
                let line_no = op.get("line").and_then(|v| v.as_i64()).unwrap_or(0);
                if line_no < 0 || line_no > total {
                    return Err(format!("Invalid insert_after line {line_no} for {total} lines."));
                }
                if let Some(expected) = op.get("expectedLineSnippet").and_then(|v| v.as_str()) {
                    if line_no >= 1 {
                        let current = lines.get((line_no - 1) as usize).map(|s| s.as_str()).unwrap_or("");
                        if !current.contains(&expected.replace("\r\n", "\n")) {
                            return Err(format!("Expected line snippet mismatch on line {line_no}."));
                        }
                    }
                }
                let content = op
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .replace("\r\n", "\n");
                let insert_lines: Vec<String> = content.split('\n').map(|s| s.to_string()).collect();
                lines.splice(line_no as usize..line_no as usize, insert_lines);
            }
            other => return Err(format!("Unknown patch operation kind: {other}")),
        }
    }
    Ok(lines.join("\n").replace('\n', eol))
}

fn handle_patch_file(args: &Value, workspace: &str) -> (String, bool) {
    let file_path = args
        .get("filePath")
        .or_else(|| args.get("path"))
        .or_else(|| args.get("file"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let operations = args
        .get("operations")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if file_path.is_empty() || operations.is_empty() {
        return ("Error: 'filePath' and non-empty 'operations' array are required.".to_string(), true);
    }
    let resolved = if std::path::Path::new(&file_path).is_absolute() {
        file_path.clone()
    } else {
        format!("{}/{}", workspace.trim_end_matches(['/', '\\']), file_path.replace('\\', "/"))
    };
    let original = match std::fs::read_to_string(&resolved) {
        Ok(text) => text,
        Err(e) => return (format!("Error: Target file not found: {resolved} ({e})"), true),
    };
    match apply_patch_operations(&original, &operations) {
        Ok(updated) => match std::fs::write(&resolved, &updated) {
            Ok(()) => (
                format!("Patched {} ({} operation(s); {} chars total).", resolved, operations.len(), updated.len()),
                false,
            ),
            Err(e) => (format!("Error patching file: {e}"), true),
        },
        Err(e) => (format!("Error patching file: {e}"), true),
    }
}

fn gateway_search(args: &Value) -> (String, bool) {
    let query = args
        .get("query")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_lowercase();
    let intent = args
        .get("intent")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_lowercase();
    let limit = args
        .get("limit")
        .and_then(|v| v.as_i64())
        .unwrap_or(10)
        .clamp(1, 50) as usize;
    let catalog: Value = serde_json::from_str(MCP_TOOL_CATALOG_JSON).unwrap_or(Value::Null);
    let needles: Vec<&str> = query.split_whitespace().chain(intent.split_whitespace()).collect();
    let mut scored: Vec<(i64, Value)> = Vec::new();
    if let Some(items) = catalog.as_array() {
        for tool in items {
            let name = tool.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if MCP_DISABLED_TOOLS.contains(&name) {
                continue;
            }
            let desc = tool.get("description").and_then(|v| v.as_str()).unwrap_or("");
            let _hay = format!("{name} {desc}").to_lowercase();
            let mut score: i64 = 0;
            for needle in &needles {
                if needle.is_empty() {
                    continue;
                }
                if name.to_lowercase().contains(needle) {
                    score += 3;
                }
                if desc.to_lowercase().contains(needle) {
                    score += 1;
                }
            }
            let trimmed = name.trim_start_matches("superagent_");
            if !query.is_empty() && trimmed == query {
                score += 10;
            }
            if score > 0 {
                scored.push((score, json!({ "name": name, "description": desc })));
            }
        }
    }
    scored.sort_by(|a, b| b.0.cmp(&a.0));
    let out: Vec<Value> = scored.into_iter().take(limit).map(|(_, v)| v).collect();
    (serde_json::to_string(&Value::Array(out)).unwrap_or_default(), false)
}

fn gateway_describe(args: &Value) -> (String, bool) {
    let name = args.get("name").and_then(|v| v.as_str()).unwrap_or("");
    let catalog: Value = serde_json::from_str(MCP_TOOL_CATALOG_JSON).unwrap_or(Value::Null);
    let found = catalog
        .as_array()
        .and_then(|items| items.iter().find(|t| t.get("name").and_then(|v| v.as_str()) == Some(name)));
    match found {
        Some(tool) => {
            let mut annotated = tool.clone();
            if let Some(ann) = annotations_for(name) {
                if let Value::Object(map) = &mut annotated {
                    map.insert("annotations".to_string(), ann);
                }
            }
            (serde_json::to_string(&annotated).unwrap_or_default(), false)
        }
        None => (format!("Unknown tool: {name}"), true),
    }
}

/// Maps the advertised Android MCP tool names onto the single `lan_support`
/// entry point with a fixed action. Unknown suffixes stay unrouted.
fn android_lan_adapted(name: &str, args: &Value) -> Option<(&'static str, Value)> {
    let suffix = name
        .strip_prefix("superagent_lan_android_")
        .or_else(|| name.strip_prefix("superagent_device_android_"))?;
    let mut out = serde_json::Map::new();
    if let Some(device_id) = args.get("deviceId") {
        out.insert("deviceId".to_string(), device_id.clone());
    }
    let action: &'static str = match suffix {
        "input" => {
            for key in ["kind", "x", "y", "endX", "endY", "durationMs", "text"] {
                if let Some(value) = args.get(key) {
                    out.insert(key.to_string(), value.clone());
                }
            }
            "input"
        }
        "screen" => "screen",
        "ui_schema" => {
            if let Some(value) = args.get("knownRevision") {
                out.insert("knownRevision".to_string(), value.clone());
            }
            "schema"
        }
        "ui_click" => {
            for key in ["revision", "elementId"] {
                if let Some(value) = args.get(key) {
                    out.insert(key.to_string(), value.clone());
                }
            }
            "element"
        }
        "diagnostic" => {
            if let Some(value) = args.get("diagnostic") {
                out.insert("command".to_string(), value.clone());
            }
            "exec"
        }
        "shell" => {
            if let Some(value) = args.get("command") {
                out.insert("command".to_string(), value.clone());
            }
            "android_shell"
        }
        _ => return None,
    };
    out.insert("action".to_string(), Value::String(action.to_string()));
    Some(("lan_support", Value::Object(out)))
}

fn mcp_execute_inner(name: &str, args: &Value, depth: u32, workspace_hint: Option<&str>) -> (String, bool) {
    let workspace = resolve_workspace_from(args, workspace_hint);

    // Gateway tools (recursive dispatch stays host-side).
    match name {
        "superagent_tool_search" => return gateway_search(args),
        "superagent_tool_describe" => return gateway_describe(args),
        "superagent_tool_execute" => {
            if depth > 0 {
                return ("Gateway recursion is blocked.".to_string(), true);
            }
            let target = args.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let target_args = args.get("arguments").cloned().unwrap_or(json!({}));
            if target.is_empty() {
                return ("Error: 'name' is required for superagent_tool_execute.".to_string(), true);
            }
            let (text, is_err) = mcp_execute_inner(target, &target_args, depth + 1, workspace_hint);
            return (text, is_err);
        }
        "superagent_tool_status" => {
            let catalog: Value = serde_json::from_str(MCP_TOOL_CATALOG_JSON).unwrap_or(Value::Null);
            let total = catalog.as_array().map(|a| a.len()).unwrap_or(0);
            let visible = total - MCP_DISABLED_TOOLS.len();
            return (
                json!({
                    "server": "superagent-mcp-server",
                    "transport": "stdio",
                    "toolsVisible": visible,
                    "toolsTotal": total,
                    "toolsDisabled": MCP_DISABLED_TOOLS.len(),
                    "workspace": workspace,
                })
                .to_string(),
                false,
            );
        }
        "superagent_tool_preflight" => {
            let target = args.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let catalog: Value = serde_json::from_str(MCP_TOOL_CATALOG_JSON).unwrap_or(Value::Null);
            let found = catalog
                .as_array()
                .and_then(|items| items.iter().find(|t| t.get("name").and_then(|v| v.as_str()) == Some(target)));
            return match found {
                Some(tool) => {
                    let required = tool
                        .get("inputSchema")
                        .and_then(|s| s.get("required"))
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();
                    let call_args = args.get("arguments").cloned().unwrap_or(json!({}));
                    let missing: Vec<String> = required
                        .iter()
                        .filter_map(|r| r.as_str())
                        .filter(|key| call_args.get(key).is_none())
                        .map(|s| s.to_string())
                        .collect();
                    if missing.is_empty() {
                        (json!({ "tool": target, "ok": true, "missing": [] }).to_string(), false)
                    } else {
                        (json!({ "tool": target, "ok": false, "missing": missing }).to_string(), true)
                    }
                }
                None => (format!("Unknown tool: {target}"), true),
            };
        }
        "superagent_tool_doctor" => {
            let config = load_model_config_json();
            let (_, _, model, _, provider_error) = resolve_provider_rs(&config);
            let lines = vec![
                format!("server: superagent-mcp-server"),
                format!("workspace: {workspace} (exists: {})", std::path::Path::new(&workspace).exists()),
                format!("model-config: {}", if config.is_object() { "readable" } else { "unreadable" }),
                format!("active model: {model}"),
                format!("provider error: {}", if provider_error.is_empty() { "none" } else { &provider_error }),
            ];
            return (lines.join("\n"), false);
        }
        _ => {}
    }

    // Host-native specials (process-state surfaces).
    match name {
        "superagent_get_workspace" => {
            return (json!({ "workspace": workspace }).to_string(), false);
        }
        "superagent_switch_workspace" => {
            let target = args
                .get("workspace")
                .or_else(|| args.get("path"))
                .or_else(|| args.get("cwd"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if target.trim().is_empty() {
                return ("Error: 'workspace' is required.".to_string(), true);
            }
            set_active_workspace(&target);
            return (json!({ "success": true, "workspace": target }).to_string(), false);
        }
        "superagent_list_active" => {
            let guard = state().lock().unwrap();
            let sessions: Vec<Value> = guard
                .sessions
                .iter()
                .map(|s| json!({
                    "sessionId": s.session_id,
                    "workspace": s.workspace,
                    "clientMode": s.client_mode,
                    "mode": s.mode,
                }))
                .collect();
            let subagents: Vec<Value> = guard
                .sub_records
                .iter()
                .map(|r| json!({ "id": r.id, "typeName": r.type_name, "role": r.role, "status": r.status }))
                .collect();
            let running: Vec<String> = guard.running_sessions.clone();
            drop(guard);
            let background: Vec<Value> = background_snapshots()
                .iter()
                .map(|b| json!({
                    "id": b.id, "pid": b.pid, "command": b.command, "cwd": b.cwd,
                    "hasExited": b.has_exited, "exitCode": b.exit_code,
                }))
                .collect();
            return (
                json!({
                    "sessions": sessions,
                    "runningSessions": running,
                    "subagents": subagents,
                    "background": background,
                })
                .to_string(),
                false,
            );
        }
        "superagent_get_process_status" => {
            let guard = state().lock().unwrap();
            let payload = json!({
                "runningSessions": guard.running_sessions.len(),
                "sessions": guard.sessions.len(),
                "subagents": guard.sub_records.len(),
                "background": guard.background.len(),
                "mcpSessions": guard.mcp_sessions.len(),
                "server": "superagent-mcp-server (native, stdio)",
                "pid": std::process::id(),
            });
            return (payload.to_string(), false);
        }
        "superagent_get_logs" => {
            let id = args.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let limit = args.get("limit").and_then(|v| v.as_i64()).unwrap_or(100);
            let snap = background_snapshots()
                .into_iter()
                .find(|b| b.id == id || b.pid.to_string() == id);
            return match snap {
                Some(b) => {
                    let log_path = if b.log_path.is_empty() { None } else { Some(b.log_path.clone()) };
                    let lines: Vec<String> = match &log_path {
                        Some(p) => std::fs::read_to_string(p)
                            .map(|text| text.lines().map(|l| l.to_string()).collect())
                            .unwrap_or_default(),
                        None => Vec::new(),
                    };
                    let total = lines.len();
                    let resolved = ResolvedLog {
                        task_id: Some(b.id.clone()),
                        pid: Some(b.pid),
                        command: b.command.clone(),
                        log_path,
                        lines,
                        total_lines: total,
                        file_size_bytes: 0,
                        status_text: if b.has_exited { "exited".to_string() } else { "running".to_string() },
                    };
                    (perform_log_slice(&resolved, None, Some(limit as f64)), false)
                }
                None => (format!("No background task found with id: {id}"), true),
            };
        }
        "superagent_get_config" => {
            let mut config = load_model_config_json();
            redact_secrets(&mut config);
            return (config.to_string(), false);
        }
        "superagent_server_health" => {
            return (
                json!({ "status": "ok", "server": "superagent-mcp-server", "workspace": workspace }).to_string(),
                false,
            );
        }
        "superagent_lifecycle" | "superagent_lifecycle_status" => {
            use sha2::{Digest as _, Sha256};
            let sha_hex = |input: &str| -> String {
                Sha256::digest(input.as_bytes())
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect()
            };
            let sid = mcp_session_id();
            let actor = std::env::var("SUPERAGENT_MCP_ACTOR")
                .ok()
                .filter(|v| v.starts_with("mcp:") && v.len() == 68)
                .unwrap_or_else(|| format!("mcp:{}", sha_hex(&format!("stdio-actor:{sid}"))));
            let principal = std::env::var("SUPERAGENT_MCP_PRINCIPAL")
                .ok()
                .filter(|v| v.starts_with("principal:") && v.len() == 74)
                .unwrap_or_else(|| format!("principal:{}", sha_hex("stdio-principal:local")));
            let action = if name == "superagent_lifecycle_status" {
                "status"
            } else {
                args.get("action").and_then(|v| v.as_str()).unwrap_or("")
            };
            let config_dir = std::path::PathBuf::from(&crate::host::current_config().config_dir);
            let ctx = crate::daemon_exec::ExternalLifecycleContext {
                workspace: workspace.clone(),
                actor,
                principal,
                admin: false,
            };
            return match crate::daemon_exec::external_lifecycle_action(&config_dir, action, args, &ctx) {
                Ok(v) => (serde_json::to_string(&v).unwrap_or_default(), false),
                Err(e) => (e, true),
            };
        }
        "superagent_get_token_usage" => {
            let total_chars: i64 = crate::host::open_rw()
                .ok()
                .and_then(|conn| {
                    conn.query_row("SELECT COALESCE(SUM(LENGTH(content)),0) FROM messages", [], |r| r.get(0))
                        .ok()
                })
                .unwrap_or(0);
            return (
                json!({
                    "approximateTokens": total_chars / 4,
                    "basis": "SUM(LENGTH(messages.content))/4 (native estimate)",
                })
                .to_string(),
                false,
            );
        }
        "superagent_query_history" => {
            let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
            let limit = args.get("limit").and_then(|v| v.as_i64()).unwrap_or(20).clamp(1, 100);
            if query.trim().is_empty() {
                return ("Error: 'query' is required.".to_string(), true);
            }
            let like = format!("%{query}%");
            let rows: Vec<Value> = match crate::host::open_rw() {
                Ok(conn) => {
                    let mut stmt = match conn.prepare(
                        "SELECT session_id, role, substr(content,1,240) FROM messages WHERE content LIKE ?1 ORDER BY timestamp DESC LIMIT ?2",
                    ) {
                        Ok(s) => s,
                        Err(_) => return ("Error: history database unavailable.".to_string(), true),
                    };
                    let mapped = stmt.query_map(rusqlite::params![like, limit], |row| {
                        Ok(json!({
                            "sessionId": row.get::<_, String>(0)?,
                            "role": row.get::<_, String>(1)?,
                            "snippet": row.get::<_, String>(2)?,
                        }))
                    });
                    match mapped {
                        Ok(iter) => iter.filter_map(|r| r.ok()).collect(),
                        Err(_) => Vec::new(),
                    }
                }
                Err(_) => return ("Error: history database unavailable.".to_string(), true),
            };
            return (serde_json::to_string(&Value::Array(rows)).unwrap_or_default(), false);
        }
        "superagent_interrupt" | "superagent_pause" | "superagent_resume" => {
            return (
                "No agent is hosted by the MCP server process; drive the running Core over HTTP instead (chat/sessions).".to_string(),
                true,
            );
        }
        "superagent_visual_blocks" => {
            return (
                "Visual blocks are rendered by chat clients from agent events, not by the MCP server.".to_string(),
                true,
            );
        }
        "superagent_patch_file" => {
            return handle_patch_file(args, &workspace);
        }
        "superagent_run_task" => {
            let task_args = json!({
                "typeName": args.get("typeName").and_then(|v| v.as_str()).unwrap_or(""),
                "role": args.get("role").and_then(|v| v.as_str()).unwrap_or("coder"),
                "prompt": args.get("task").and_then(|v| v.as_str()).unwrap_or(""),
                "wait": true,
            });
            let type_name = if task_args["typeName"].as_str().unwrap_or("").is_empty() {
                args.get("role").and_then(|v| v.as_str()).unwrap_or("coder").to_string()
            } else {
                task_args["typeName"].as_str().unwrap_or("").to_string()
            };
            let invoke_args = json!({ "typeName": type_name, "prompt": task_args["prompt"], "wait": true });
            let (text, is_err) = execute_core_tool("invoke_subagent", invoke_args, &workspace);
            return (text, is_err);
        }
        _ => {}
    }

    // Adapted mappings (MCP singular/plural shapes -> Core tool args).
    let adapted: Option<(&'static str, Value)> = match name {
        "superagent_exec_command" => {
            if let Some(cmd_id) = args.get("commandId").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                let offset = args.get("offsetBytes").and_then(|v| v.as_i64()).unwrap_or(0);
                let max_bytes = args.get("maxBytes").and_then(|v| v.as_i64()).unwrap_or(12_000);
                return read_command_output_page(cmd_id, &workspace, offset, max_bytes);
            }
            if args.get("command").and_then(|v| v.as_str()).unwrap_or("").trim().is_empty() {
                return ("Error: 'command' or 'commandId' is required.".to_string(), true);
            }
            let mut m = Map::new();
            m.insert("command".to_string(), args.get("command").cloned().unwrap_or(Value::Null));
            if let Some(t) = args.get("timeoutMs").or_else(|| args.get("timeout")) {
                m.insert("timeout".to_string(), t.clone());
            }
            Some(("bash", Value::Object(m)))
        }
        "superagent_read_file" => {
            let file_path = args.get("filePath").and_then(|v| v.as_str()).unwrap_or("");
            let mut m = Map::new();
            m.insert("filePaths".to_string(), json!([file_path]));
            for key in ["startLine", "endLine"] {
                if let Some(v) = args.get(key) {
                    m.insert(key.to_string(), v.clone());
                }
            }
            Some(("read_file", Value::Object(m)))
        }
        "superagent_read_files" => {
            let mut paths: Vec<Value> = Vec::new();
            let mut first_slice: Option<(Value, Value)> = None;
            if let Some(items) = args.get("files").and_then(|v| v.as_array()) {
                for item in items {
                    match item {
                        Value::String(s) => paths.push(Value::String(s.clone())),
                        Value::Object(o) => {
                            let p = o
                                .get("filePath")
                                .or_else(|| o.get("path"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            paths.push(Value::String(p));
                            if first_slice.is_none() {
                                if let (Some(s), Some(e)) = (o.get("startLine"), o.get("endLine")) {
                                    first_slice = Some((s.clone(), e.clone()));
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            let mut m = Map::new();
            m.insert("filePaths".to_string(), Value::Array(paths));
            if let Some((s, e)) = first_slice {
                m.insert("startLine".to_string(), s);
                m.insert("endLine".to_string(), e);
            }
            Some(("read_file", Value::Object(m)))
        }
        "superagent_write_file" => {
            let file_path = args
                .get("filePath")
                .or_else(|| args.get("path"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let content = args.get("content").and_then(|v| v.as_str()).unwrap_or("");
            Some((
                "write_file",
                json!({ "files": [{ "path": file_path, "content": content }] }),
            ))
        }
        "superagent_write_files" => {
            let mut files: Vec<Value> = Vec::new();
            if let Some(items) = args.get("files").and_then(|v| v.as_array()) {
                for item in items {
                    let p = item
                        .get("filePath")
                        .or_else(|| item.get("path"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let c = item.get("content").and_then(|v| v.as_str()).unwrap_or("");
                    files.push(json!({ "path": p, "content": c }));
                }
            }
            Some(("write_file", json!({ "files": files })))
        }
        "superagent_list_files" => {
            let dir_path = args
                .get("dirPath")
                .or_else(|| args.get("path"))
                .and_then(|v| v.as_str())
                .unwrap_or(&workspace);
            Some(("list_directory", json!({ "path": dir_path })))
        }
        "superagent_grep_search" => {
            let mut m = Map::new();
            m.insert(
                "pattern".to_string(),
                args.get("query").cloned().unwrap_or(Value::Null),
            );
            let path = args
                .get("path")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .or_else(|| {
                    args.get("filePaths")
                        .and_then(|v| v.as_array())
                        .and_then(|arr| arr.first())
                        .and_then(|v| v.as_str())
                        .map(|first| {
                            std::path::Path::new(first)
                                .parent()
                                .map(|p| p.to_string_lossy().to_string())
                                .unwrap_or_else(|| workspace.clone())
                        })
                })
                .unwrap_or_else(|| workspace.clone());
            m.insert("path".to_string(), Value::String(path));
            for key in ["include", "isRegex", "caseSensitive"] {
                if let Some(v) = args.get(key) {
                    m.insert(key.to_string(), v.clone());
                }
            }
            Some(("grep", Value::Object(m)))
        }
        "superagent_find_files" => {
            let mut m = Map::new();
            m.insert(
                "pattern".to_string(),
                args.get("pattern").cloned().unwrap_or(Value::Null),
            );
            m.insert(
                "path".to_string(),
                args.get("path")
                    .cloned()
                    .unwrap_or_else(|| Value::String(workspace.clone())),
            );
            Some(("glob", Value::Object(m)))
        }
        "superagent_studio_list" => Some(("studio_list_projects", strip_routing_keys(args))),
        "superagent_team_goal_get" => {
            let mut m = Map::new();
            m.insert("action".to_string(), Value::String("get".to_string()));
            for (k, v) in args.as_object().cloned().unwrap_or_default() {
                if !matches!(k.as_str(), "workspace" | "cwd" | "projectId") {
                    m.insert(k, v);
                }
            }
            Some(("team_goal", Value::Object(m)))
        }
        "superagent_team_goal_amend" => {
            let mut m = Map::new();
            m.insert("action".to_string(), Value::String("amend".to_string()));
            for (k, v) in args.as_object().cloned().unwrap_or_default() {
                if !matches!(k.as_str(), "workspace" | "cwd" | "projectId") {
                    m.insert(k, v);
                }
            }
            Some(("team_goal", Value::Object(m)))
        }
        "superagent_team_task_list" => {
            let mut m = Map::new();
            m.insert("action".to_string(), Value::String("list".to_string()));
            for (k, v) in args.as_object().cloned().unwrap_or_default() {
                if !matches!(k.as_str(), "workspace" | "cwd" | "projectId") {
                    m.insert(k, v);
                }
            }
            Some(("team_task", Value::Object(m)))
        }
        "superagent_memory_search" => Some(("remember_recall", strip_routing_keys(args))),
        "superagent_core_status" => {
            let mut m = strip_routing_keys(args).as_object().cloned().unwrap_or_default();
            m.insert("action".to_string(), Value::String("status".to_string()));
            Some(("manage_core", Value::Object(m)))
        }
        "superagent_core_plan" => {
            let mut m = Map::new();
            m.insert("action".to_string(), Value::String("plan".to_string()));
            if let Some(target_action) = args.get("action").cloned() {
                m.insert("targetAction".to_string(), target_action);
            }
            if let Some(port) = args.get("port").cloned() {
                m.insert("port".to_string(), port);
            }
            Some(("manage_core", Value::Object(m)))
        }
        "superagent_core_restart" | "superagent_core_rollback" | "superagent_core_drain" => {
            let act = name.strip_prefix("superagent_core_").unwrap_or("status");
            let mut m = strip_routing_keys(args).as_object().cloned().unwrap_or_default();
            m.insert("action".to_string(), Value::String(act.to_string()));
            Some(("manage_core", Value::Object(m)))
        }
        "superagent_services_status" => {
            let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("status");
            let read_only = matches!(
                action,
                "status" | "inventory" | "owner_status" | "doctor" | "health" | "dashboard" | "logs" | "profile" | "watchdog"
            );
            if !read_only || args.get("confirm") == Some(&Value::Bool(true)) {
                return (
                    "SERVICE_INVALID_INSPECTION_ARGUMENTS: use only documented read-only action, service, port and limit fields."
                        .to_string(),
                    true,
                );
            }
            let mut forwarded = strip_routing_keys(args);
            if let Value::Object(ref mut map) = forwarded {
                map.entry("action".to_string())
                    .or_insert_with(|| Value::String(action.to_string()));
            }
            Some(("manage_services", forwarded))
        }
        "superagent_chrome_vision" => Some(("control_chrome_vision", strip_routing_keys(args))),
        "superagent_launch_chrome" => Some(("launch_chrome_profile", strip_routing_keys(args))),
        "superagent_get_remote_status" => Some(("get_remote_service_status", strip_routing_keys(args))),
        "superagent_studio_inspect" => Some(("studio_inspect_project", strip_routing_keys(args))),
        "superagent_studio_edit" => Some(("studio_edit_project", strip_routing_keys(args))),
        "superagent_list_workspace_chains" => {
            let cfg = crate::misc_tools::load_model_config_json();
            let chains = cfg
                .get("workspaceChains")
                .cloned()
                .unwrap_or_else(|| Value::Array(Vec::new()));
            let active_id = cfg
                .get("activeWorkspaceChainId")
                .cloned()
                .unwrap_or(Value::Null);
            return (
                serde_json::json!({
                    "activeWorkspaceChainId": active_id,
                    "workspaceChains": chains,
                })
                .to_string(),
                false,
            );
        }
        "superagent_list_projects" => {
            let projects_path = std::path::Path::new(&crate::host::current_config().config_dir).join("projects.json");
            let data = std::fs::read_to_string(&projects_path)
                .ok()
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                .unwrap_or_else(|| serde_json::json!({"projects": []}));
            return (data.to_string(), false);
        }
        "superagent_get_status" => {
            let (sessions, running, mcp_connected, subagents) = {
                let guard = crate::host::state().lock().unwrap();
                (
                    guard.sessions.len(),
                    guard.running_sessions.len(),
                    guard.mcp_sessions.len(),
                    guard.sub_records.iter().filter(|r| r.status == "running").count(),
                )
            };
            return (
                serde_json::json!({
                    "runtime": "sa-core",
                    "sessions": sessions,
                    "runningTurns": running,
                    "connectedMcpClients": mcp_connected,
                    "activeSubagents": subagents,
                })
                .to_string(),
                false,
            );
        }
        "superagent_chrome_cdp" => Some(("control_chrome_cdp", strip_routing_keys(args))),
        "superagent_chrome_cdp_observe" => {
            let cmd = args.get("command").and_then(|v| v.as_str()).unwrap_or("");
            if cmd != "transport_status" && cmd != "list_targets" {
                return (
                    format!("Error: superagent_chrome_cdp_observe only allows transport_status or list_targets (got '{cmd}')."),
                    true,
                );
            }
            Some(("control_chrome_cdp", strip_routing_keys(args)))
        }
        "superagent_manage_worktrees" => {
            let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("");
            if action != "list" && action != "remove" {
                return (
                    format!("Error: superagent_manage_worktrees only allows list or remove (got '{action}')."),
                    true,
                );
            }
            Some(("git_worktree", strip_routing_keys(args)))
        }
        "superagent_memory_save" => {
            let mut a = strip_routing_keys(args);
            if let Value::Object(map) = &mut a {
                if !map.contains_key("content") {
                    let content = args
                        .get("text")
                        .or_else(|| args.get("memory"))
                        .cloned()
                        .unwrap_or(Value::Null);
                    map.insert("content".to_string(), content);
                }
                if !map.contains_key("tags") {
                    if let Some(Value::String(tag)) = map.remove("tag") {
                        if !tag.trim().is_empty() {
                            map.insert(
                                "tags".to_string(),
                                Value::Array(vec![Value::String(tag)]),
                            );
                        }
                    }
                } else {
                    map.remove("tag");
                }
            }
            Some(("remember_add", a))
        }
        "superagent_lan_list_devices" => Some(("lan_support", json!({"action": "list"}))),
        "superagent_lan_session_open" => Some((
            "lan_support",
            json!({"action": "open", "deviceId": args.get("deviceId").cloned().unwrap_or(Value::Null)}),
        )),
        "superagent_lan_session_close" => Some((
            "lan_support",
            json!({"action": "close", "deviceId": args.get("deviceId").cloned().unwrap_or(Value::Null)}),
        )),
        "superagent_lan_revoke_device" => Some((
            "lan_support",
            json!({"action": "revoke", "deviceId": args.get("deviceId").cloned().unwrap_or(Value::Null)}),
        )),
        "superagent_lan_pair" => {
            let mut out = serde_json::Map::new();
            out.insert("action".to_string(), json!("pair"));
            for key in ["host", "port", "code", "fingerprint", "controller", "segment"] {
                if let Some(value) = args.get(key) {
                    out.insert(key.to_string(), value.clone());
                }
            }
            Some(("lan_support", Value::Object(out)))
        }
        n if n.starts_with("superagent_lan_android_") || n.starts_with("superagent_device_android_") => {
            android_lan_adapted(n, args)
        }
        _ => None,
    };
    if let Some((core_name, core_args)) = adapted {
        let (text, is_err) = execute_core_tool(core_name, core_args, &workspace);
        return (text, is_err);
    }

    // Direct strip-prefix mapping (generated table).
    if let Some((_, core_name)) = MCP_DIRECT_MAP.iter().find(|(mcp, _)| *mcp == name) {
        let core_args = strip_routing_keys(args);
        let (text, is_err) = execute_core_tool(core_name, core_args, &workspace);
        return (text, is_err);
    }

    (
        format!(
            "Tool '{name}' is not yet available in the native MCP server (port pending). \
             The native Core covers the chat/tool surface over HTTP; migrate this tool in a follow-up slice."
        ),
        true,
    )
}

#[rune::function(keep)]
pub(crate) fn sa_mcp_capabilities() -> String {
    format!(
        "{{\"tools\":{{\"listChanged\":true}},\"resources\":{{}},\"prompts\":{{}},\"experimental\":{{\"superagentConversation\":{}}}}}",
        MCP_CONVERSATION_CAPABILITIES_JSON
    )
}

#[rune::function(keep)]
pub(crate) fn sa_mcp_instructions() -> String {
    MCP_INSTRUCTIONS.to_string()
}

#[rune::function(keep)]
pub(crate) fn sa_mcp_tools_list() -> String {
    let catalog: Value = serde_json::from_str(MCP_TOOL_CATALOG_JSON).unwrap_or(Value::Null);
    let items = match catalog.as_array() {
        Some(a) => a.clone(),
        None => return "[]".to_string(),
    };
    let mut out: Vec<Value> = Vec::new();
    for tool in items {
        let name = tool.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if MCP_DISABLED_TOOLS.contains(&name) {
            continue;
        }
        if GATEWAY_MODE.load(std::sync::atomic::Ordering::SeqCst)
            && !MCP_GATEWAY_ADVERTISED_TOOLS.contains(&name)
        {
            continue;
        }
        let mut entry = tool.clone();
        if let Some(map) = entry.as_object_mut() {
            if let Some(ann) = annotations_for(name) {
                map.insert("annotations".to_string(), ann);
            }
            let dangerous_note = if classification_of(name) == Some("dangerous") {
                json!("dangerous tool: requires --allow-dangerous opt-in")
            } else {
                Value::Null
            };
            map.insert(
                "_meta".to_string(),
                json!({
                    "securitySchemes": [{ "type": "http", "scheme": "bearer", "note": dangerous_note }],
                    "mcpApproval": approval_requirement(name),
                    "filePolicy": {
                        "active": false,
                        "readiness": "inactive",
                        "requirement": "Host permanent file policy is not registered.",
                        "note": "File-policy readiness is not an execution grant; per-action OAuth, project and host approvals still apply.",
                    },
                }),
            );
        }
        out.push(entry);
    }
    serde_json::to_string(&Value::Array(out)).unwrap_or_else(|_| "[]".to_string())
}

#[rune::function(keep)]
pub(crate) fn sa_mcp_execute(name: String, args_json: String) -> String {
    let args: Value = serde_json::from_str(&args_json).unwrap_or(json!({}));
    let (text, is_error) = mcp_execute_inner(&name, &args, 0, None);
    text_result(text, is_error)
}

#[rune::function(keep)]
pub(crate) fn sa_mcp_execute_ws(name: String, args_json: String, workspace: String) -> String {
    let args: Value = serde_json::from_str(&args_json).unwrap_or(json!({}));
    let hint = if workspace.trim().is_empty() { None } else { Some(workspace.as_str()) };
    let (text, is_error) = mcp_execute_inner(&name, &args, 0, hint);
    text_result(text, is_error)
}

#[rune::function(keep)]
pub(crate) fn sa_mcp_resources_list() -> String {
    json!([
        {
            "uri": "superagent://status/live",
            "name": "Superagent Live Status",
            "description": "Real-time process status of the active Superagent, running subagents, and background processes.",
            "mimeType": "application/json",
        },
        {
            "uri": "superagent://config/current",
            "name": "Superagent Active Configuration",
            "description": "Current active AI provider, model presets across tiers, and system settings.",
            "mimeType": "application/json",
        },
        {
            "uri": "superagent://workspace/info",
            "name": "Superagent Workspace Info",
            "description": "Current workspace path and active Git branch.",
            "mimeType": "application/json",
        },
        {
            "uri": "superagent://history/sessions",
            "name": "Recent Superagent Sessions",
            "description": "List of recent conversation sessions and message counts from SQLite database.",
            "mimeType": "application/json",
        },
        {
            "uri": "superagent://instructions/agentic-mcp",
            "name": "Superagent Agentic MCP Instructions",
            "description": "Optional general-purpose assistant guidance for external MCP clients. Client system policies and consent requirements always take precedence.",
            "mimeType": "text/markdown",
        },
    ])
    .to_string()
}

fn resource_error(code: i64, message: &str) -> String {
    json!({ "error_code": code, "error_message": message }).to_string()
}

#[rune::function(keep)]
pub(crate) fn sa_mcp_resource_read(uri: String) -> String {
    let workspace = active_workspace();
    match uri.as_str() {
        "superagent://instructions/agentic-mcp" => json!({
            "contents": [{ "uri": uri, "mimeType": "text/markdown", "text": MCP_INSTRUCTIONS }],
        })
        .to_string(),
        "superagent://workspace/info" => json!({
            "contents": [{
                "uri": uri,
                "mimeType": "application/json",
                "text": json!({ "workspace": workspace, "cwd": std::env::current_dir().map(|p| p.to_string_lossy().to_string()).unwrap_or_default() }).to_string(),
            }],
        })
        .to_string(),
        "superagent://config/current" => {
            let mut config = load_model_config_json();
            redact_secrets(&mut config);
            json!({
                "contents": [{ "uri": uri, "mimeType": "application/json", "text": config.to_string() }],
            })
            .to_string()
        }
        "superagent://status/live" => {
            let guard = state().lock().unwrap();
            let payload = json!({
                "runningSessions": guard.running_sessions,
                "sessions": guard.sessions.len(),
                "subagents": guard.sub_records.iter().map(|r| json!({ "id": r.id, "typeName": r.type_name, "status": r.status })).collect::<Vec<_>>(),
                "background": guard.background.len(),
            });
            json!({
                "contents": [{ "uri": uri, "mimeType": "application/json", "text": payload.to_string() }],
            })
            .to_string()
        }
        "superagent://history/sessions" => {
            let rows: Vec<Value> = match crate::host::open_rw() {
                Ok(conn) => {
                    let mut collected: Vec<Value> = Vec::new();
                    if let Ok(mut stmt) = conn.prepare(
                        "SELECT session_id FROM sessions ORDER BY rowid DESC LIMIT 20",
                    ) {
                        if let Ok(mut iter) = stmt.query([]) {
                            while let Ok(Some(row)) = iter.next() {
                                if let Ok(sid) = row.get::<_, String>(0) {
                                    collected.push(json!({ "sessionId": sid }));
                                }
                            }
                        }
                    }
                    collected
                }
                Err(_) => return resource_error(-32002, "history database unavailable"),
            };
            json!({
                "contents": [{ "uri": uri, "mimeType": "application/json", "text": serde_json::to_string(&rows).unwrap_or_default() }],
            })
            .to_string()
        }
        _ => resource_error(-32002, &format!("Resource not found: {uri}")),
    }
}

#[rune::function(keep)]
pub(crate) fn sa_mcp_prompts_list() -> String {
    json!([
        {
            "name": "superagent_orchestrate",
            "description": "Template for planning and executing feature development with the single agent plus ephemeral subagents.",
            "arguments": [
                { "name": "feature", "description": "The feature description or task to implement", "required": true },
                { "name": "acceptanceCriteria", "description": "Optional comma-separated acceptance criteria checklist", "required": false },
            ],
        },
        {
            "name": "superagent_debug",
            "description": "Template for systematic debugging and root-cause tracing with Superagent subagents.",
            "arguments": [
                { "name": "error", "description": "The error message, stack trace, or failing symptom to diagnose", "required": true },
                { "name": "file", "description": "Optional suspected file path or component", "required": false },
            ],
        },
        {
            "name": "superagent_review",
            "description": "Template for automated subagent code review against acceptance criteria and safety constraints.",
            "arguments": [
                { "name": "targetBranch", "description": "The feature branch to review", "required": false },
            ],
        },
        {
            "name": "superagent_agentic_mcp",
            "description": "Template for authorized general-purpose task execution using MCP tools, verification, and confirmation gates.",
            "arguments": [
                { "name": "task", "description": "The task or objective to execute autonomously via MCP tools", "required": true },
                { "name": "targetWorkspace", "description": "Target workspace or project directory path (optional)", "required": false },
                { "name": "constraints", "description": "Optional execution constraints, rules, or testing commands", "required": false },
            ],
        },
    ])
    .to_string()
}

fn prompt_result(description: &str, text: String) -> String {
    json!({
        "description": description,
        "messages": [{ "role": "user", "content": { "type": "text", "text": text } }],
    })
    .to_string()
}

#[rune::function(keep)]
pub(crate) fn sa_mcp_prompt_get(name: String, args_json: String) -> String {
    let args: Value = serde_json::from_str(&args_json).unwrap_or(json!({}));
    let get = |key: &str| args.get(key).and_then(|v| v.as_str()).unwrap_or("").to_string();
    match name.as_str() {
        "superagent_orchestrate" => {
            let feature = get("feature");
            let criteria = get("acceptanceCriteria");
            let mut parts: Vec<String> = vec![format!("# Feature Implementation Goal: {feature}")];
            if !criteria.is_empty() {
                parts.push(format!("\n## Acceptance Criteria:\n{criteria}"));
            }
            parts.push("\n## Execution Strategy:".to_string());
            parts.push("1. Establish the work plan from the goal and acceptance criteria.".to_string());
            parts.push("2. Execute the work directly through the available tools; delegate independent atomic pieces to ephemeral subagents only when that genuinely helps.".to_string());
            parts.push("3. Monitor progress via 'superagent_get_process_status'.".to_string());
            parts.push("4. Run verification tests with 'superagent_exec_command'.".to_string());
            parts.push("5. Report the completed work and verification evidence.".to_string());
            prompt_result(&format!("Orchestrate: {feature}"), parts.join("\n"))
        }
        "superagent_debug" => {
            let error = get("error");
            let file = get("file");
            let mut parts: Vec<String> = vec![
                "# Systematic Debugging Task".to_string(),
                format!("Target Issue / Error:\n{error}"),
            ];
            if !file.is_empty() {
                parts.push(format!("\nSuspected File: {file}"));
            }
            parts.push("1. Search for relevant definitions using 'superagent_grep_search' and inspect related files in one call with 'superagent_read_files'.".to_string());
            parts.push("2. Trace the error call stack and inspect recent execution logs with 'superagent_get_logs'.".to_string());
            parts.push("3. Isolate minimal failing test case and verify fix before committing.".to_string());
            let short: String = error.chars().take(60).collect();
            prompt_result(&format!("Debug: {short}..."), parts.join("\n"))
        }
        "superagent_review" => {
            let target = {
                let t = get("targetBranch");
                if t.is_empty() { "current".to_string() } else { t }
            };
            let text = [
                "# Subagent Code Review".to_string(),
                format!("Target Branch: {target}"),
                "\n## Review Instructions:".to_string(),
                "1. Inspect changes using 'superagent_exec_command' (git diff) and batch related reads with 'superagent_read_files'.".to_string(),
                "2. Verify that all changes adhere to architectural constraints and contain no regressions.".to_string(),
                "3. Run unit tests via 'superagent_exec_command' and return a structured review report.".to_string(),
            ]
            .join("\n");
            prompt_result(&format!("Code Review: {target}"), text)
        }
        "superagent_agentic_mcp" => {
            let task = get("task");
            let target_ws = get("targetWorkspace");
            let constraints = get("constraints");
            let mut parts: Vec<String> = vec![
                "# AUTONOMOUS MCP AGENTIC EXECUTION MANDATE".to_string(),
                format!("Task Objective: {task}"),
            ];
            if !target_ws.is_empty() {
                parts.push(format!("Target Workspace: {target_ws}"));
            }
            if !constraints.is_empty() {
                parts.push(format!("Specific Constraints:\n{constraints}"));
            }
            parts.push("\n## EXECUTION PROTOCOL (TOOL_FIRST):".to_string());
            parts.push("1. ACTION-BASED ROUTING: Use MCP tools when the requested work requires actions or fresh evidence; ordinary questions and drafting can be answered directly.".to_string());
            parts.push("2. NEVER DELEGATE TO USER: Never tell the user to run commands, edit files, or test changes manually. Execute commands with 'superagent_exec_command'; batch reads/writes where supported.".to_string());
            parts.push("3. INTENT-BASED DYNAMIC GATEWAY DISCOVERY & ROUTING: The MCP catalog initially advertises a lean, curated core set of tools. Infer the user's goal automatically and discover tools via 'superagent_tool_search' instead of asking the user which tool to use.".to_string());
            parts.push("4. SAFE EXECUTION LOOP: Inspect -> Plan when needed -> Act when authorized -> Verify -> Conclude. Respect confirmation, permission and destructive-action gates; never bypass host policy.".to_string());
            parts.push("5. RIGOROUS VERIFICATION: Verify the requested outcome appropriately; for coding changes, run relevant project tests and builds with authorized tools.".to_string());
            parts.push("6. RESILIENT RECOVERY: If a tool fails, analyze the error output, adapt your parameters, and retry. Never output raw error dumps or surrender.".to_string());
            let short: String = task.chars().take(60).collect();
            prompt_result(&format!("Agentic MCP: {short}..."), parts.join("\n"))
        }
        _ => resource_error(-32602, &format!("Prompt template not found: {name}")),
    }
}

pub(crate) fn mcp_natives_module() -> Result<Module, rune::ContextError> {
    let mut m = Module::new();
    m.function_meta(sa_mcp_capabilities__meta)?;
    m.function_meta(sa_mcp_instructions__meta)?;
    m.function_meta(sa_mcp_tools_list__meta)?;
    m.function_meta(sa_mcp_execute__meta)?;
    m.function_meta(sa_mcp_execute_ws__meta)?;
    m.function_meta(sa_mcp_resources_list__meta)?;
    m.function_meta(sa_mcp_resource_read__meta)?;
    m.function_meta(sa_mcp_prompts_list__meta)?;
    m.function_meta(sa_mcp_prompt_get__meta)?;
    Ok(m)
}

/// Run the stdio MCP server until stdin EOF. The caller must have
/// invoked `configure` first (config dir / db path / version).
pub fn run_stdio_server(script: &str, workspace: String) -> i32 {
    crate::host::ensure_runtime_tables();
    let _ = ACTIVE_WORKSPACE.set(Mutex::new(workspace));
    let session_id = mcp_session_id().to_string();
    grant_session(&session_id);

    let mut context = match Context::with_default_modules() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("superagent-mcp: failed to build Rune context: {e}");
            return 1;
        }
    };
    let natives = match crate::rune_natives::module() {
        Ok(m) => m,
        Err(e) => {
            eprintln!("superagent-mcp: failed to build host natives module: {e}");
            return 1;
        }
    };
    if let Err(e) = context.install(natives) {
        eprintln!("superagent-mcp: failed to install host natives: {e}");
        return 1;
    }
    let mcp_natives = match mcp_natives_module() {
        Ok(m) => m,
        Err(e) => {
            eprintln!("superagent-mcp: failed to build MCP natives module: {e}");
            return 1;
        }
    };
    if let Err(e) = context.install(mcp_natives) {
        eprintln!("superagent-mcp: failed to install MCP natives: {e}");
        return 1;
    }
    let runtime = match context.runtime() {
        Ok(r) => Arc::new(r),
        Err(e) => {
            eprintln!("superagent-mcp: failed to build runtime: {e}");
            return 1;
        }
    };
    let mut sources = Sources::new();
    match Source::memory(script) {
        Ok(source) => {
            if let Err(e) = sources.insert(source) {
                eprintln!("superagent-mcp: failed to add Rune source: {e}");
                return 1;
            }
        }
        Err(e) => {
            eprintln!("superagent-mcp: failed to add Rune source: {e}");
            return 1;
        }
    }
    let mut diagnostics = rune::Diagnostics::new();
    let result = rune::prepare(&mut sources)
        .with_context(&context)
        .with_diagnostics(&mut diagnostics)
        .build();
    let unit = match result {
        Ok(u) => u,
        Err(error) => {
            if !diagnostics.is_empty() {
                use rune::termcolor::{ColorChoice, StandardStream};
                let mut writer = StandardStream::stderr(ColorChoice::Never);
                let _ = diagnostics.emit(&mut writer, &sources);
            }
            eprintln!("superagent-mcp: failed to build Rune script: {error}");
            return 1;
        }
    };
    let mut vm = Vm::new(runtime, Arc::new(unit));

    let stdin = std::io::stdin();
    let mut reader = std::io::BufReader::new(stdin.lock());
    let stdout = std::io::stdout();
    let mut out = std::io::BufWriter::new(stdout.lock());
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(e) => {
                eprintln!("superagent-mcp: stdin read error: {e}");
                break;
            }
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let output: Result<String, String> = match vm.call(["handle_line"], (trimmed.to_string(),)) {
            Ok(v) => rune::from_value::<String>(v).map_err(|e| e.to_string()),
            Err(e) => Err(e.to_string()),
        };
        match output {
            Ok(resp) => {
                if !resp.trim().is_empty() {
                    let _ = writeln!(out, "{resp}");
                    let _ = out.flush();
                }
            }
            Err(e) => {
                eprintln!("superagent-mcp: handle_line error: {e}");
            }
        }
    }
    0
}

fn is_valid_command_id(command_id: &str) -> bool {
    let Some(rest) = command_id.strip_prefix("cmd_") else {
        return false;
    };
    let Some((ts, suffix)) = rest.split_once('_') else {
        return false;
    };
    (10..=16).contains(&ts.len())
        && ts.bytes().all(|b| b.is_ascii_digit())
        && suffix.len() == 5
        && suffix.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

fn read_command_output_page_in_dir(
    logs_dir: &std::path::Path,
    command_id: &str,
    authorized_workspace: &str,
    offset_bytes: i64,
    max_bytes: i64,
) -> (String, bool) {
    use std::io::{Read, Seek, SeekFrom};
    if !is_valid_command_id(command_id) {
        return ("Error reading command log: Invalid commandId.".to_string(), true);
    }
    if offset_bytes < 0 {
        return (
            "Error reading command log: offsetBytes must be a non-negative integer.".to_string(),
            true,
        );
    }
    if max_bytes < 256 {
        return (
            "Error reading command log: maxBytes must be at least 256.".to_string(),
            true,
        );
    }
    let file_path = logs_dir.join(format!("{command_id}.log"));
    let meta = match std::fs::symlink_metadata(&file_path) {
        Ok(m) => m,
        Err(e) => return (format!("Error reading command log: {e}"), true),
    };
    if !meta.is_file() || meta.file_type().is_symlink() {
        return ("Error reading command log: Invalid command log.".to_string(), true);
    }
    let mut file = match std::fs::File::open(&file_path) {
        Ok(f) => f,
        Err(e) => return (format!("Error reading command log: {e}"), true),
    };
    let mut header = vec![0u8; 8192];
    let n = file.read(&mut header).unwrap_or(0);
    let header_text = String::from_utf8_lossy(&header[..n]);
    let cwd = header_text.lines().find_map(|line| {
        line.strip_prefix("CWD:")
            .map(|rest| rest.trim().to_string())
            .filter(|s| !s.is_empty())
    });
    let Some(cwd_str) = cwd else {
        return (
            "Error reading command log: Command log has no valid workspace metadata.".to_string(),
            true,
        );
    };
    let cwd_path = std::path::PathBuf::from(&cwd_str);
    if !cwd_path.is_absolute() {
        return (
            "Error reading command log: Command log has no valid workspace metadata.".to_string(),
            true,
        );
    }
    let (Ok(real_cwd), Ok(real_ws)) = (
        std::fs::canonicalize(&cwd_path),
        std::fs::canonicalize(authorized_workspace),
    ) else {
        return (
            "Error reading command log: Command log is outside the authorized workspace."
                .to_string(),
            true,
        );
    };
    if !real_cwd.starts_with(&real_ws) {
        return (
            "Error reading command log: Command log is outside the authorized workspace."
                .to_string(),
            true,
        );
    }
    let total_bytes = meta.len();
    let start = (offset_bytes as u64).min(total_bytes);
    let available = (max_bytes.min(32_000) as u64).min(total_bytes.saturating_sub(start));
    if file.seek(SeekFrom::Start(start)).is_err() {
        return ("Error reading command log: seek failed.".to_string(), true);
    }
    let mut buf = vec![0u8; available as usize];
    let read_bytes = file.read(&mut buf).unwrap_or(0);
    let text = String::from_utf8_lossy(&buf[..read_bytes]);
    let next_offset = start + read_bytes as u64;
    let has_more = next_offset < total_bytes;
    (
        format!(
            "CommandId: {command_id}\nBytes: {start}-{next_offset} / {total_bytes}\nHas more: {has_more}\nNext offsetBytes: {next_offset}\n\n{text}"
        ),
        false,
    )
}

fn read_command_output_page(
    command_id: &str,
    authorized_workspace: &str,
    offset_bytes: i64,
    max_bytes: i64,
) -> (String, bool) {
    let logs_dir = std::path::PathBuf::from(crate::host::current_config().config_dir)
        .join("logs")
        .join("commands");
    read_command_output_page_in_dir(&logs_dir, command_id, authorized_workspace, offset_bytes, max_bytes)
}

#[cfg(test)]
mod command_paging_tests {
    use super::{is_valid_command_id, read_command_output_page_in_dir};

    #[test]
    fn validates_command_id_and_pages_within_workspace() {
        assert!(is_valid_command_id("cmd_1700000000000_ab12z"));
        assert!(!is_valid_command_id("../cmd_1700000000000_ab12z"));
        assert!(!is_valid_command_id("cmd_short_ab12z"));

        let base = std::env::temp_dir().join(format!("sa-cmd-page-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let ws = base.join("ws");
        let other = base.join("other");
        let logs = base.join("logs");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        std::fs::create_dir_all(&logs).unwrap();

        let body = format!("CWD: {}\n{}", ws.display(), "0123456789".repeat(40));
        let id = "cmd_1700000000000_ab12z";
        std::fs::write(logs.join(format!("{id}.log")), &body).unwrap();

        let (page, is_err) =
            read_command_output_page_in_dir(&logs, id, &ws.to_string_lossy(), 0, 256);
        assert!(!is_err, "{page}");
        assert!(page.contains("Has more: true"), "{page}");
        assert!(page.contains("Next offsetBytes: 256"), "{page}");

        let (tail, is_err) =
            read_command_output_page_in_dir(&logs, id, &ws.to_string_lossy(), 256, 256);
        assert!(!is_err, "{tail}");
        assert!(tail.contains("Has more: false"), "{tail}");

        let (denied, is_err) =
            read_command_output_page_in_dir(&logs, id, &other.to_string_lossy(), 0, 256);
        assert!(is_err, "{denied}");
        assert!(denied.contains("outside the authorized workspace"), "{denied}");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn services_status_rejects_mutating_actions_and_confirm() {
        let (out, is_err) = super::mcp_execute_inner(
            "superagent_services_status",
            &serde_json::json!({"action": "restart"}),
            0,
            None,
        );
        assert!(is_err, "{out}");
        assert!(out.contains("SERVICE_INVALID_INSPECTION_ARGUMENTS"), "{out}");

        let (out2, is_err2) = super::mcp_execute_inner(
            "superagent_services_status",
            &serde_json::json!({"action": "status", "confirm": true}),
            0,
            None,
        );
        assert!(is_err2, "{out2}");
        assert!(out2.contains("SERVICE_INVALID_INSPECTION_ARGUMENTS"), "{out2}");

        let (out3, _is_err3) = super::mcp_execute_inner(
            "superagent_services_status",
            &serde_json::json!({}),
            0,
            None,
        );
        assert!(!out3.contains("SERVICE_UNKNOWN_ACTION"), "{out3}");
    }

    #[test]
    fn readonly_status_and_chain_adapters_return_json() {
        let (st, is_err) = super::mcp_execute_inner("superagent_get_status", &serde_json::json!({}), 0, None);
        assert!(!is_err, "{st}");
        let v: serde_json::Value = serde_json::from_str(&st).unwrap();
        assert_eq!(v["runtime"], "sa-core");

        let (ch, is_err2) = super::mcp_execute_inner("superagent_list_workspace_chains", &serde_json::json!({}), 0, None);
        assert!(!is_err2, "{ch}");
        let cv: serde_json::Value = serde_json::from_str(&ch).unwrap();
        assert!(cv.get("workspaceChains").is_some());
    }
}

#[cfg(test)]
mod mcp_lan_routing_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn android_tool_names_map_to_bounded_lan_actions() {
        let args = json!({
            "deviceId": "123e4567-e89b-12d3-a456-426614174000",
            "kind": "tap", "x": 0.5, "y": 0.25,
            "revision": 2, "elementId": "0.1", "knownRevision": 1,
            "diagnostic": "android.info", "command": "id"
        });
        for (name, action) in [
            ("superagent_lan_android_input", "input"),
            ("superagent_lan_android_screen", "screen"),
            ("superagent_lan_android_ui_schema", "schema"),
            ("superagent_lan_android_ui_click", "element"),
            ("superagent_lan_android_diagnostic", "exec"),
            ("superagent_lan_android_shell", "android_shell"),
            ("superagent_device_android_input", "input"),
        ] {
            let (tool, mapped) = android_lan_adapted(name, &args).expect(name);
            assert_eq!(tool, "lan_support");
            assert_eq!(mapped.get("action").and_then(|v| v.as_str()), Some(action));
            assert_eq!(
                mapped.get("deviceId").and_then(|v| v.as_str()),
                Some("123e4567-e89b-12d3-a456-426614174000")
            );
        }
        assert!(android_lan_adapted("superagent_lan_android_unknown", &args).is_none());
        assert!(android_lan_adapted("superagent_lan_list_devices", &args).is_none());

        let (_, input) = android_lan_adapted("superagent_lan_android_input", &args).unwrap();
        assert_eq!(input.get("kind").and_then(|v| v.as_str()), Some("tap"));
        assert_eq!(input.get("x").and_then(|v| v.as_f64()), Some(0.5));

        let (_, click) = android_lan_adapted("superagent_lan_android_ui_click", &args).unwrap();
        assert_eq!(click.get("revision").and_then(|v| v.as_i64()), Some(2));
        assert_eq!(click.get("elementId").and_then(|v| v.as_str()), Some("0.1"));

        let (_, schema) = android_lan_adapted("superagent_lan_android_ui_schema", &args).unwrap();
        assert_eq!(schema.get("knownRevision").and_then(|v| v.as_i64()), Some(1));
    }
}
