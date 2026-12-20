// Plugin authoring family: manifest parse/validate/trust, scaffold,
// validate/test/diff/enable executors (TS slice 56 port).
use std::io::Write as _;
use std::path::Path;
use std::sync::Mutex;

use serde_json::{Map, Value};
use crate::remember_tools::rm_arg_string;

use crate::host::{
    ask_permission, current_config, hidden_command, load_model_config_json, ms_to_iso8601,
    now_ms_i64,
    session_granted, yolo_mode, ToolCallAccum, TurnRequest, PLUGIN_DEFAULT_TIMEOUT_MS,
    PLUGIN_KINDS, PLUGIN_KNOWN_EVENTS, PLUGIN_KNOWN_PROMPT_SLOTS, PLUGIN_SCHEMA_V2,
};

#[derive(Clone, Default)]
pub(crate) struct PlRun {
    pub(crate) exec: Option<String>,
    pub(crate) import: Option<String>,
    pub(crate) timeout_ms: Option<i64>,
}

#[derive(Clone)]
#[allow(dead_code)]
pub(crate) struct PlTool {
    pub(crate) name: String,
    pub(crate) description: String,
    pub(crate) parameters: Value,
    pub(crate) tier: String,
    pub(crate) risk: String,
    pub(crate) toolsets: Vec<String>,
    pub(crate) run: PlRun,
}

#[derive(Clone)]
#[allow(dead_code)]
pub(crate) struct PlCommand {
    pub(crate) name: String,
    pub(crate) aliases: Vec<String>,
    pub(crate) description: String,
    pub(crate) run: PlRun,
}

#[derive(Clone)]
pub(crate) struct PlEvent {
    pub(crate) event: String,
    pub(crate) on_tools: Vec<String>,
    pub(crate) can_deny: bool,
    pub(crate) can_patch: bool,
    pub(crate) run: PlRun,
}

#[derive(Clone)]
pub(crate) struct PlPrompt {
    pub(crate) id: String,
    pub(crate) slot: String,
    pub(crate) path: String,
    pub(crate) priority: f64,
    pub(crate) budget_tokens: f64,
    pub(crate) when: Value,
}

#[derive(Clone)]
#[allow(dead_code)]
pub(crate) struct PlProvider {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) description: String,
    pub(crate) base_url: Option<String>,
    pub(crate) env_keys: Vec<String>,
    pub(crate) headers: Value,
    pub(crate) run: Option<PlRun>,
}

#[derive(Clone)]
pub(crate) struct PlChannel {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) allow_all: bool,
    pub(crate) allowed_user_ids: Vec<String>,
    pub(crate) run: Option<PlRun>,
}

#[derive(Clone)]
pub(crate) struct PlHttp {
    pub(crate) id: String,
    pub(crate) method: String,
    pub(crate) path: String,
    pub(crate) auth: String,
    pub(crate) verify: String,
    pub(crate) allow_unsigned_loopback: bool,
    pub(crate) max_body_bytes: i64,
    pub(crate) config_keys: Vec<String>,
    pub(crate) run: Option<PlRun>,
}

#[derive(Clone)]
pub(crate) struct PlUi {
    pub(crate) id: String,
    pub(crate) slot: String,
    pub(crate) title: String,
    pub(crate) view: Value,
}

#[derive(Clone, Default)]
pub(crate) struct PlPermissions {
    pub(crate) fs_read: Vec<String>,
    pub(crate) fs_write: Vec<String>,
    pub(crate) net: bool,
    pub(crate) exec: Vec<(String, Option<String>)>,
    pub(crate) env_read: Vec<String>,
}

#[derive(Clone)]
#[allow(dead_code)]
pub(crate) struct PlManifest {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) version: String,
    pub(crate) description: String,
    pub(crate) author: Option<String>,
    pub(crate) schema: String,
    pub(crate) legacy: bool,
    pub(crate) dir_name: String,
    pub(crate) dir: String,
    pub(crate) source_file: String,
    pub(crate) kind: Vec<String>,
    pub(crate) engine_entry: Option<String>,
    pub(crate) engine_superagent: Option<String>,
    pub(crate) config_defaults: Value,
    pub(crate) permissions: PlPermissions,
    pub(crate) tools: Vec<PlTool>,
    pub(crate) commands: Vec<PlCommand>,
    pub(crate) events: Vec<PlEvent>,
    pub(crate) prompts: Vec<PlPrompt>,
    pub(crate) skills: Vec<String>,
    pub(crate) providers: Vec<PlProvider>,
    pub(crate) channels: Vec<PlChannel>,
    pub(crate) http: Vec<PlHttp>,
    pub(crate) ui: Vec<PlUi>,
}

#[derive(Clone)]
pub(crate) struct PlIssue {
    pub(crate) severity: String,
    pub(crate) code: String,
    pub(crate) message: String,
}

impl PlIssue {
    fn err(code: &str, message: String) -> Self {
        PlIssue {
            severity: "error".to_string(),
            code: code.to_string(),
            message,
        }
    }
    fn warn(code: &str, message: String) -> Self {
        PlIssue {
            severity: "warning".to_string(),
            code: code.to_string(),
            message,
        }
    }
}

pub(crate) fn pl_valid_slug(s: &str) -> bool {
    // ^[a-z0-9][a-z0-9-]{1,48}$
    let b = s.as_bytes();
    if b.len() < 2 || b.len() > 49 {
        return false;
    }
    (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

pub(crate) fn pl_as_string(v: Option<&Value>, fallback: &str) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        _ => fallback.to_string(),
    }
}

fn pl_as_string_array(v: Option<&Value>) -> Vec<String> {
    match v {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|e| e.as_str().map(|s| s.to_string()))
            .collect(),
        _ => Vec::new(),
    }
}

fn pl_as_number(v: Option<&Value>, fallback: f64) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().filter(|f| f.is_finite()).unwrap_or(fallback),
        _ => fallback,
    }
}

fn pl_default_parameters() -> Value {
    serde_json::json!({"type": "object", "properties": {}, "required": []})
}

pub(crate) fn pl_normalize_run(raw: Option<&Value>, fallback_exec: Option<&str>) -> Option<PlRun> {
    let mut run = PlRun::default();
    if let Some(obj) = raw.and_then(|v| v.as_object()) {
        let exec = pl_as_string(obj.get("exec"), "");
        let imported_raw = pl_as_string(obj.get("import"), "");
        let imported = if imported_raw.is_empty() {
            pl_as_string(obj.get("handler"), "")
        } else {
            imported_raw
        };
        if !exec.is_empty() {
            run.exec = Some(exec);
        }
        if !imported.is_empty() {
            run.import = Some(imported);
        }
        if let Some(t) = obj.get("timeoutMs").and_then(|v| v.as_f64()) {
            run.timeout_ms = Some(t as i64);
        }
    }
    if run.exec.is_none() && run.import.is_none() {
        if let Some(fb) = fallback_exec {
            if !fb.is_empty() {
                run.exec = Some(fb.to_string());
            }
        }
    }
    if run.timeout_ms.is_none() {
        run.timeout_ms = Some(PLUGIN_DEFAULT_TIMEOUT_MS);
    }
    if run.exec.is_some() || run.import.is_some() {
        Some(run)
    } else {
        None
    }
}

fn pl_normalize_permissions(raw: Option<&Value>) -> PlPermissions {
    let mut permissions = PlPermissions::default();
    let Some(obj) = raw.and_then(|v| v.as_object()) else {
        return permissions;
    };
    if let Some(fs) = obj.get("fs").and_then(|v| v.as_object()) {
        permissions.fs_read = pl_as_string_array(fs.get("read"));
        permissions.fs_write = pl_as_string_array(fs.get("write"));
    }
    permissions.net = obj.get("net") == Some(&Value::Bool(true));
    if let Some(Value::Array(arr)) = obj.get("exec") {
        for entry in arr {
            if let Some(s) = entry.as_str() {
                permissions.exec.push((s.to_string(), None));
            } else if let Some(bin) = entry.get("bin").and_then(|v| v.as_str()) {
                let scope = pl_as_string(entry.get("scope"), "");
                permissions.exec.push((
                    bin.to_string(),
                    if scope.is_empty() { None } else { Some(scope) },
                ));
            }
        }
    }
    if let Some(env) = obj.get("env").and_then(|v| v.as_object()) {
        permissions.env_read = pl_as_string_array(env.get("read"));
    }
    permissions
}

fn pl_permissions_json(p: &PlPermissions) -> Value {
    serde_json::json!({
        "fs": {"read": p.fs_read, "write": p.fs_write},
        "net": p.net,
        "exec": p.exec.iter().map(|(bin, scope)| {
            let mut m = Map::new();
            m.insert("bin".to_string(), Value::String(bin.clone()));
            if let Some(s) = scope {
                m.insert("scope".to_string(), Value::String(s.clone()));
            }
            Value::Object(m)
        }).collect::<Vec<_>>(),
        "env": {"read": p.env_read},
    })
}

fn pl_derive_kind(m: &PlManifest) -> Vec<String> {
    let mut kind: Vec<String> = Vec::new();
    if !m.tools.is_empty() {
        kind.push("tool".to_string());
    }
    if !m.commands.is_empty() {
        kind.push("command".to_string());
    }
    if !m.events.is_empty() {
        kind.push("event".to_string());
    }
    if !m.prompts.is_empty() {
        kind.push("prompt".to_string());
    }
    if !m.skills.is_empty() {
        kind.push("skill".to_string());
    }
    if !m.providers.is_empty() {
        kind.push("provider".to_string());
    }
    if !m.channels.is_empty() {
        kind.push("channel".to_string());
    }
    if !m.http.is_empty() {
        kind.push("http".to_string());
    }
    if !m.ui.is_empty() {
        kind.push("ui".to_string());
    }
    kind
}

fn pl_version_valid(v: &str) -> bool {
    // ^\d+\.\d+\.\d+(?:[-+].*)?$
    let (core, _suffix) = match v.find(['-', '+']) {
        Some(i) => (&v[..i], Some(&v[i + 1..])),
        None => (v, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

fn pl_validate_manifest(m: &PlManifest) -> Vec<PlIssue> {
    let mut issues: Vec<PlIssue> = Vec::new();
    if m.legacy {
        if m.tools.first().map(|t| t.name.trim().is_empty()).unwrap_or(true) {
            issues.push(PlIssue::err(
                "legacy_missing_name",
                "hook.json is missing a tool name".to_string(),
            ));
        }
        if m.description.is_empty() {
            issues.push(PlIssue::err(
                "legacy_missing_description",
                "hook.json is missing a description".to_string(),
            ));
        }
        return issues;
    }
    if !pl_valid_slug(&m.id) {
        issues.push(PlIssue::err(
            "id_invalid",
            format!(
                "Plugin id \"{}\" must be a lowercase slug (2-49 chars)",
                m.id
            ),
        ));
    }
    if !pl_version_valid(&m.version) {
        issues.push(PlIssue::warn(
            "version_invalid",
            format!("Plugin version \"{}\" is not semver", m.version),
        ));
    }
    if m.kind.is_empty() {
        issues.push(PlIssue::err(
            "kind_empty",
            "Plugin declares no contributions".to_string(),
        ));
    }
    let counts: Vec<(&str, usize)> = vec![
        ("tool", m.tools.len()),
        ("command", m.commands.len()),
        ("event", m.events.len()),
        ("prompt", m.prompts.len()),
        ("skill", m.skills.len()),
        ("provider", m.providers.len()),
        ("channel", m.channels.len()),
        ("http", m.http.len()),
        ("ui", m.ui.len()),
    ];
    for declared in &m.kind {
        if counts.iter().find(|(k, _)| *k == declared.as_str()).map(|(_, c)| *c).unwrap_or(0) == 0 {
            issues.push(PlIssue::err(
                "kind_mismatch",
                format!("kind declares \"{}\" but contributes none", declared),
            ));
        }
    }
    for (kind_key, count) in &counts {
        if *count > 0 && !m.kind.iter().any(|k| k == kind_key) {
            issues.push(PlIssue::warn(
                "kind_undeclared",
                format!("contributes.{}s present but not listed in kind", kind_key),
            ));
        }
    }
    for tool in &m.tools {
        let name_ok = !tool.name.is_empty()
            && tool.name.len() <= 64
            && tool
                .name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
        if !name_ok {
            issues.push(PlIssue::err(
                "tool_name_invalid",
                format!("Tool name \"{}\" must match ^[A-Za-z0-9_-]{{1,64}}$", tool.name),
            ));
        }
        if tool.description.trim().is_empty() {
            issues.push(PlIssue::err(
                "tool_description_missing",
                format!("Tool \"{}\" has no description", tool.name),
            ));
        }
        if tool.run.exec.is_none() && tool.run.import.is_none() {
            issues.push(PlIssue::err(
                "tool_run_missing",
                format!("Tool \"{}\" has no executable run spec", tool.name),
            ));
        }
    }
    for command in &m.commands {
        if command.name.is_empty() {
            issues.push(PlIssue::err(
                "command_name_missing",
                "Command contribution has no name".to_string(),
            ));
        }
    }
    for provider in &m.providers {
        if !pl_valid_slug(&provider.id) {
            issues.push(PlIssue::err(
                "provider_id_invalid",
                format!(
                    "Provider id \"{}\" must be a lowercase slug (2-49 chars)",
                    provider.id
                ),
            ));
        }
        if provider.base_url.is_none() && provider.run.is_none() {
            issues.push(PlIssue::err(
                "provider_base_url_missing",
                format!(
                    "Provider \"{}\" needs a baseUrl or an in-process run handler",
                    provider.id
                ),
            ));
        }
    }
    for channel in &m.channels {
        let has_run = channel
            .run
            .as_ref()
            .map(|r| r.exec.is_some() || r.import.is_some())
            .unwrap_or(false);
        if !has_run {
            issues.push(PlIssue::err(
                "channel_run_missing",
                format!("Channel \"{}\" has no run handler", channel.id),
            ));
        }
    }
    for route in &m.http {
        let has_run = route
            .run
            .as_ref()
            .map(|r| r.exec.is_some() || r.import.is_some())
            .unwrap_or(false);
        if route.path.is_empty() {
            issues.push(PlIssue::err(
                "http_path_missing",
                format!("HTTP route \"{}\" has no path", route.id),
            ));
        }
        if !has_run {
            issues.push(PlIssue::err(
                "http_run_missing",
                format!("HTTP route \"{}\" has no run handler", route.id),
            ));
        }
        if route.verify == "plugin" && route.auth != "public" {
            issues.push(PlIssue::err(
                "http_verify_requires_public",
                format!(
                    "HTTP route \"{}\" uses verify:\"plugin\" but is not a public webhook",
                    route.id
                ),
            ));
        }
        if route.verify == "plugin" {
            issues.push(PlIssue::warn(
                "webhook_plugin_verified",
                format!(
                    "HTTP route \"{}\" delegates signature verification to the plugin; keep the handler's compare constant-time",
                    route.id
                ),
            ));
        }
        if route.allow_unsigned_loopback {
            issues.push(PlIssue::warn(
                "webhook_unsigned_loopback",
                format!(
                    "HTTP route \"{}\" accepts unsigned loopback callers; any TCP forward to localhost also looks local",
                    route.id
                ),
            ));
        }
    }
    for view in &m.ui {
        if view.slot.is_empty() {
            issues.push(PlIssue::err(
                "ui_slot_missing",
                format!("UI view \"{}\" has no slot", view.id),
            ));
        }
    }
    issues
}

fn pl_parse_v2(
    raw: &Value,
    dir: &str,
    dir_name: &str,
    source_file: &str,
) -> (Option<PlManifest>, Vec<PlIssue>) {
    let mut issues: Vec<PlIssue> = Vec::new();
    let empty_obj = Map::new();
    let contributes = raw
        .get("contributes")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let _ = &empty_obj;
    let engine_raw = raw
        .get("engine")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let entry = pl_as_string(engine_raw.get("entry"), "");
    let entry_opt = if entry.is_empty() { None } else { Some(entry.clone()) };
    let engine_superagent = {
        let value = pl_as_string(engine_raw.get("superagent"), "");
        if value.is_empty() { None } else { Some(value) }
    };

    let mut tools: Vec<PlTool> = Vec::new();
    if let Some(Value::Array(raw_tools)) = contributes.get("tools") {
        for item in raw_tools {
            let Some(obj) = item.as_object() else {
                issues.push(PlIssue::err(
                    "tool_not_object",
                    "contributes.tools entries must be objects".to_string(),
                ));
                continue;
            };
            let name = pl_as_string(obj.get("name"), "").trim().to_string();
            let fallback = if entry.is_empty() {
                None
            } else {
                Some(format!("{} --tool {}", entry, name))
            };
            let run = pl_normalize_run(obj.get("run"), fallback.as_deref());
            let Some(run) = run else {
                issues.push(PlIssue::err(
                    "tool_run_missing",
                    format!(
                        "Tool \"{}\" has no run.exec or run.import",
                        if name.is_empty() { "(unnamed)".to_string() } else { name.clone() }
                    ),
                ));
                continue;
            };
            let tier_raw = pl_as_string(obj.get("tier"), "");
            let tier = if tier_raw == "subagent" || tier_raw == "both" {
                tier_raw
            } else {
                "primary".to_string()
            };
            let risk_raw = pl_as_string(obj.get("risk"), "");
            let risk = if risk_raw == "read" || risk_raw == "exec" || risk_raw == "write" {
                risk_raw
            } else {
                "read".to_string()
            };
            tools.push(PlTool {
                name,
                description: pl_as_string(obj.get("description"), ""),
                parameters: obj
                    .get("parameters")
                    .filter(|p| p.is_object())
                    .cloned()
                    .unwrap_or_else(pl_default_parameters),
                tier,
                risk,
                toolsets: pl_as_string_array(obj.get("toolsets")),
                run,
            });
        }
    }

    let mut commands: Vec<PlCommand> = Vec::new();
    if let Some(Value::Array(raw_commands)) = contributes.get("commands") {
        for item in raw_commands {
            let Some(obj) = item.as_object() else {
                issues.push(PlIssue::err(
                    "command_not_object",
                    "contributes.commands entries must be objects".to_string(),
                ));
                continue;
            };
            let name = pl_as_string(obj.get("name"), "")
                .trim()
                .trim_start_matches('/')
                .to_string();
            let run = pl_normalize_run(obj.get("run"), entry_opt.as_deref());
            let Some(run) = run else {
                issues.push(PlIssue::err(
                    "command_invalid",
                    format!(
                        "Command \"{}\" needs a name and a run command",
                        if name.is_empty() { "(unnamed)".to_string() } else { name.clone() }
                    ),
                ));
                continue;
            };
            if name.is_empty() {
                issues.push(PlIssue::err(
                    "command_invalid",
                    "Command \"(unnamed)\" needs a name and a run command".to_string(),
                ));
                continue;
            }
            commands.push(PlCommand {
                name,
                aliases: pl_as_string_array(obj.get("aliases")),
                description: pl_as_string(
                    obj.get("description"),
                    &format!("Custom command for plugin {}", pl_as_string(raw.get("id"), "")),
                ),
                run,
            });
        }
    }

    let mut events: Vec<PlEvent> = Vec::new();
    if let Some(Value::Array(raw_events)) = contributes.get("events") {
        for item in raw_events {
            let Some(obj) = item.as_object() else {
                issues.push(PlIssue::err(
                    "event_not_object",
                    "contributes.events entries must be objects".to_string(),
                ));
                continue;
            };
            let event = pl_as_string(obj.get("event"), "").trim().to_string();
            let run = pl_normalize_run(obj.get("run"), entry_opt.as_deref());
            let Some(run) = run else {
                issues.push(PlIssue::err(
                    "event_invalid",
                    "Event contribution needs an event name and a run command".to_string(),
                ));
                continue;
            };
            if event.is_empty() {
                issues.push(PlIssue::err(
                    "event_invalid",
                    "Event contribution needs an event name and a run command".to_string(),
                ));
                continue;
            }
            if !PLUGIN_KNOWN_EVENTS.contains(&event.as_str()) {
                issues.push(PlIssue::warn(
                    "event_unknown",
                    format!("Event \"{}\" is not a known M0 event and will not fire", event),
                ));
            }
            events.push(PlEvent {
                event,
                on_tools: pl_as_string_array(obj.get("onTools")),
                can_deny: obj.get("canDeny") == Some(&Value::Bool(true)),
                can_patch: obj.get("canPatch") == Some(&Value::Bool(true)),
                run,
            });
        }
    }

    let mut prompts: Vec<PlPrompt> = Vec::new();
    if let Some(Value::Array(raw_prompts)) = contributes.get("prompts") {
        for item in raw_prompts {
            let Some(obj) = item.as_object() else {
                issues.push(PlIssue::err(
                    "prompt_not_object",
                    "contributes.prompts entries must be objects".to_string(),
                ));
                continue;
            };
            let slot = pl_as_string(obj.get("slot"), "").trim().to_string();
            let id = pl_as_string(
                obj.get("id"),
                &pl_as_string(obj.get("slot"), "prompt"),
            )
            .trim()
            .to_string();
            let prompt_path = pl_as_string(obj.get("path"), "").trim().to_string();
            if slot.is_empty() || prompt_path.is_empty() {
                issues.push(PlIssue::err(
                    "prompt_invalid",
                    "Prompt contribution needs slot and path".to_string(),
                ));
                continue;
            }
            let slot_known = PLUGIN_KNOWN_PROMPT_SLOTS.contains(&slot.as_str())
                || slot.starts_with("subagent.");
            if !slot_known {
                issues.push(PlIssue::warn(
                    "prompt_slot_unknown",
                    format!("Prompt slot \"{}\" is not recognized", slot),
                ));
            }
            prompts.push(PlPrompt {
                id,
                slot,
                path: prompt_path,
                priority: pl_as_number(obj.get("priority"), 0.0),
                budget_tokens: pl_as_number(obj.get("budgetTokens"), 600.0),
                when: obj.get("when").cloned().unwrap_or(Value::Null),
            });
        }
    }

    let mut providers: Vec<PlProvider> = Vec::new();
    if let Some(Value::Array(raw_providers)) = contributes.get("providers") {
        for item in raw_providers {
            let Some(obj) = item.as_object() else {
                issues.push(PlIssue::err(
                    "provider_not_object",
                    "contributes.providers entries must be objects".to_string(),
                ));
                continue;
            };
            let id = pl_as_string(obj.get("id"), "").trim().to_string();
            if id.is_empty() {
                issues.push(PlIssue::err(
                    "provider_invalid",
                    "Provider contribution needs an id".to_string(),
                ));
                continue;
            }
            let fallback = if entry.is_empty() {
                None
            } else {
                Some(format!("{} --provider {}", entry, id))
            };
            let base_url = pl_as_string(obj.get("baseUrl"), "");
            providers.push(PlProvider {
                id: id.clone(),
                label: pl_as_string(obj.get("label"), &id).trim().to_string(),
                description: pl_as_string(obj.get("description"), "").trim().to_string(),
                base_url: if base_url.is_empty() { None } else { Some(base_url) },
                env_keys: pl_as_string_array(obj.get("envKeys")),
                headers: obj
                    .get("headers")
                    .filter(|v| v.is_object())
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({})),
                run: pl_normalize_run(obj.get("run"), fallback.as_deref()),
            });
        }
    }

    let mut channels: Vec<PlChannel> = Vec::new();
    if let Some(Value::Array(raw_channels)) = contributes.get("channels") {
        for item in raw_channels {
            let Some(obj) = item.as_object() else {
                issues.push(PlIssue::err(
                    "channel_not_object",
                    "contributes.channels entries must be objects".to_string(),
                ));
                continue;
            };
            let id = pl_as_string(obj.get("id"), "").trim().to_string();
            let fallback = if entry.is_empty() {
                None
            } else {
                Some(format!("{} --channel {}", entry, id))
            };
            let run = pl_normalize_run(obj.get("run"), fallback.as_deref());
            let Some(run) = run else {
                issues.push(PlIssue::err(
                    "channel_invalid",
                    format!(
                        "Channel \"{}\" needs an id and a run handler",
                        if id.is_empty() { "(unnamed)".to_string() } else { id.clone() }
                    ),
                ));
                continue;
            };
            if id.is_empty() {
                issues.push(PlIssue::err(
                    "channel_invalid",
                    "Channel \"(unnamed)\" needs an id and a run handler".to_string(),
                ));
                continue;
            }
            channels.push(PlChannel {
                label: pl_as_string(obj.get("label"), &id).trim().to_string(),
                allow_all: obj.get("allowAll") == Some(&Value::Bool(true)),
                allowed_user_ids: pl_as_string_array(obj.get("allowedUserIds")),
                id,
                run: Some(run),
            });
        }
    }

    let mut http: Vec<PlHttp> = Vec::new();
    if let Some(Value::Array(raw_http)) = contributes.get("http") {
        for item in raw_http {
            let Some(obj) = item.as_object() else {
                issues.push(PlIssue::err(
                    "http_not_object",
                    "contributes.http entries must be objects".to_string(),
                ));
                continue;
            };
            let route_path = pl_as_string(obj.get("path"), "")
                .trim()
                .trim_start_matches('/')
                .to_string();
            let method = {
                let m = pl_as_string(obj.get("method"), "POST").trim().to_string();
                let m = if m.is_empty() { "POST".to_string() } else { m };
                m.to_uppercase()
            };
            let fallback = if entry.is_empty() {
                None
            } else {
                Some(format!("{} --http {}", entry, route_path))
            };
            let run = pl_normalize_run(obj.get("run"), fallback.as_deref());
            let Some(run) = run else {
                issues.push(PlIssue::err(
                    "http_invalid",
                    format!(
                        "HTTP route \"{}\" needs a path and a run handler",
                        if route_path.is_empty() {
                            "(unnamed)".to_string()
                        } else {
                            route_path.clone()
                        }
                    ),
                ));
                continue;
            };
            if route_path.is_empty() {
                issues.push(PlIssue::err(
                    "http_invalid",
                    "HTTP route \"(unnamed)\" needs a path and a run handler".to_string(),
                ));
                continue;
            }
            let requested = pl_as_number(obj.get("maxBodyBytes"), 5_242_880.0);
            let clamped = requested.floor().clamp(1024.0, 26_214_400.0);
            if obj.contains_key("maxBodyBytes") && requested != clamped {
                issues.push(PlIssue::warn(
                    "http_max_body_bytes_clamped",
                    format!(
                        "HTTP route \"{}\" maxBodyBytes {} was clamped to the supported range",
                        route_path, requested as i64
                    ),
                ));
            }
            let mut config_keys: Vec<String> = Vec::new();
            for key in pl_as_string_array(obj.get("configKeys")) {
                let valid = !key.is_empty()
                    && key.len() <= 64
                    && key
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'.' || b == b'-');
                if valid {
                    config_keys.push(key);
                } else {
                    issues.push(PlIssue::warn(
                        "http_config_key_invalid",
                        format!(
                            "HTTP route \"{}\" configKeys entry \"{}\" was ignored",
                            route_path, key
                        ),
                    ));
                }
            }
            http.push(PlHttp {
                id: pl_as_string(obj.get("id"), &format!("{}:{}", method, route_path))
                    .trim()
                    .to_string(),
                method,
                path: route_path,
                auth: if pl_as_string(obj.get("auth"), "") == "public" {
                    "public".to_string()
                } else {
                    "operator".to_string()
                },
                verify: if pl_as_string(obj.get("verify"), "") == "plugin" {
                    "plugin".to_string()
                } else {
                    "core".to_string()
                },
                allow_unsigned_loopback: obj.get("allowUnsignedLoopback") == Some(&Value::Bool(true)),
                max_body_bytes: clamped as i64,
                config_keys,
                run: Some(run),
            });
        }
    }

    let mut ui: Vec<PlUi> = Vec::new();
    if let Some(Value::Array(raw_ui)) = contributes.get("ui") {
        for item in raw_ui {
            let Some(obj) = item.as_object() else {
                issues.push(PlIssue::err(
                    "ui_not_object",
                    "contributes.ui entries must be objects".to_string(),
                ));
                continue;
            };
            let slot = pl_as_string(obj.get("slot"), "").trim().to_string();
            let id = pl_as_string(obj.get("id"), if slot.is_empty() { "panel" } else { &slot })
                .trim()
                .to_string();
            if slot.is_empty() {
                issues.push(PlIssue::err(
                    "ui_slot_missing",
                    format!("UI view \"{}\" needs a slot", id),
                ));
                continue;
            }
            ui.push(PlUi {
                id,
                slot,
                title: pl_as_string(obj.get("title"), "").trim().to_string(),
                view: obj
                    .get("view")
                    .filter(|v| v.is_object())
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({})),
            });
        }
    }

    let skills = pl_as_string_array(contributes.get("skills"));
    let config_raw = raw.get("config").and_then(|v| v.as_object()).cloned().unwrap_or_default();
    let config_defaults = config_raw
        .get("defaults")
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| serde_json::json!({}));
    let mut manifest = PlManifest {
        id: pl_as_string(raw.get("id"), "").trim().to_string(),
        name: pl_as_string(raw.get("name"), &pl_as_string(raw.get("id"), "")).trim().to_string(),
        version: pl_as_string(raw.get("version"), "0.0.0").trim().to_string(),
        description: pl_as_string(raw.get("description"), "").trim().to_string(),
        author: {
            let a = pl_as_string(raw.get("author"), "");
            if a.is_empty() { None } else { Some(a) }
        },
        schema: PLUGIN_SCHEMA_V2.to_string(),
        legacy: false,
        dir_name: dir_name.to_string(),
        dir: dir.to_string(),
        source_file: source_file.to_string(),
        kind: Vec::new(),
        engine_entry: entry_opt,
        engine_superagent,
        config_defaults,
        permissions: pl_normalize_permissions(raw.get("permissions")),
        tools,
        commands,
        events,
        prompts,
        skills,
        providers,
        channels,
        http,
        ui,
    };
    let declared_kind: Vec<String> = pl_as_string_array(raw.get("kind"))
        .into_iter()
        .filter(|k| PLUGIN_KINDS.contains(&k.as_str()))
        .collect();
    manifest.kind = if declared_kind.is_empty() {
        pl_derive_kind(&manifest)
    } else {
        declared_kind
    };
    issues.extend(pl_validate_manifest(&manifest));
    (Some(manifest), issues)
}

fn pl_parse_legacy(
    raw: &Value,
    dir: &str,
    dir_name: &str,
    source_file: &str,
) -> (Option<PlManifest>, Vec<PlIssue>) {
    let mut issues: Vec<PlIssue> = Vec::new();
    let name = pl_as_string(raw.get("name"), "").trim().to_string();
    let description = pl_as_string(raw.get("description"), "").trim().to_string();
    let tool_command_raw = pl_as_string(raw.get("command"), "bun index.js");
    let tool_command = {
        let t = tool_command_raw.trim();
        if t.is_empty() { "bun index.js".to_string() } else { t.to_string() }
    };
    let mut tools: Vec<PlTool> = Vec::new();
    if !name.is_empty() && !description.is_empty() {
        tools.push(PlTool {
            name: name.clone(),
            description: description.clone(),
            parameters: raw
                .get("parameters")
                .filter(|p| p.is_object())
                .cloned()
                .unwrap_or_else(pl_default_parameters),
            tier: "primary".to_string(),
            risk: "write".to_string(),
            toolsets: Vec::new(),
            run: PlRun {
                exec: Some(tool_command.clone()),
                import: None,
                timeout_ms: Some(PLUGIN_DEFAULT_TIMEOUT_MS),
            },
        });
    }
    let mut commands: Vec<PlCommand> = Vec::new();
    let raw_commands = if let Some(Value::Array(a)) = raw.get("slash_commands") {
        a.clone()
    } else if let Some(Value::Array(a)) = raw.get("slashCommands") {
        a.clone()
    } else {
        Vec::new()
    };
    for item in &raw_commands {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let command_name = pl_as_string(obj.get("name"), "")
            .trim()
            .trim_start_matches('/')
            .to_string();
        if command_name.is_empty() {
            continue;
        }
        commands.push(PlCommand {
            name: command_name,
            aliases: pl_as_string_array(obj.get("aliases")),
            description: pl_as_string(
                obj.get("description"),
                &format!(
                    "Custom slash command for hook {}",
                    if name.is_empty() { dir_name } else { &name }
                ),
            ),
            run: PlRun {
                exec: Some(pl_as_string(obj.get("command"), "bun index.js")),
                import: None,
                timeout_ms: Some(PLUGIN_DEFAULT_TIMEOUT_MS),
            },
        });
    }
    let mut events: Vec<PlEvent> = Vec::new();
    let raw_events = if let Some(Value::Array(a)) = raw.get("event_hooks") {
        a.clone()
    } else if let Some(Value::Array(a)) = raw.get("hooks") {
        a.clone()
    } else {
        Vec::new()
    };
    for item in &raw_events {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let event = pl_as_string(obj.get("event"), "").trim().to_string();
        let command = pl_as_string(obj.get("command"), "").trim().to_string();
        if event.is_empty() || command.is_empty() {
            continue;
        }
        events.push(PlEvent {
            event,
            on_tools: Vec::new(),
            can_deny: false,
            can_patch: false,
            run: PlRun {
                exec: Some(command),
                import: None,
                timeout_ms: Some(PLUGIN_DEFAULT_TIMEOUT_MS),
            },
        });
    }
    let mut skills: Vec<String> = Vec::new();
    for candidate in ["skills", ".agents/skills"] {
        if Path::new(dir).join(candidate).exists() {
            skills.push(candidate.to_string());
        }
    }
    let mut manifest = PlManifest {
        id: dir_name.to_string(),
        name: if name.is_empty() { dir_name.to_string() } else { name },
        version: pl_as_string(raw.get("version"), "0.0.0"),
        description,
        author: None,
        schema: "superagent.hook/1".to_string(),
        legacy: true,
        dir_name: dir_name.to_string(),
        dir: dir.to_string(),
        source_file: source_file.to_string(),
        kind: Vec::new(),
        engine_entry: None,
        engine_superagent: None,
        config_defaults: serde_json::json!({}),
        permissions: pl_normalize_permissions(None),
        tools,
        commands,
        events,
        prompts: Vec::new(),
        skills,
        providers: Vec::new(),
        channels: Vec::new(),
        http: Vec::new(),
        ui: Vec::new(),
    };
    manifest.kind = pl_derive_kind(&manifest);
    issues.extend(pl_validate_manifest(&manifest));
    (Some(manifest), issues)
}

pub(crate) fn pl_read_manifest(dir: &str, dir_name: &str) -> (Option<PlManifest>, Vec<PlIssue>) {
    for file_name in ["plugin.json", "hook.json"] {
        let candidate = Path::new(dir).join(file_name);
        if !candidate.is_file() {
            continue;
        }
        let candidate_str = candidate.to_string_lossy().replace('\\', "/");
        let text = match std::fs::read_to_string(&candidate) {
            Ok(t) => t,
            Err(e) => {
                return (
                    None,
                    vec![PlIssue::err(
                        "manifest_json_invalid",
                        format!("{}: {}", file_name, e),
                    )],
                )
            }
        };
        let raw: Value = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(e) => {
                return (
                    None,
                    vec![PlIssue::err(
                        "manifest_json_invalid",
                        format!("{}: {}", file_name, e),
                    )],
                )
            }
        };
        if !raw.is_object() {
            return (
                None,
                vec![PlIssue::err(
                    "manifest_not_object",
                    format!("{} must contain a JSON object", file_name),
                )],
            );
        }
        let is_v2 = file_name == "plugin.json"
            || raw.get("$schema").and_then(|v| v.as_str()) == Some(PLUGIN_SCHEMA_V2)
            || raw.get("contributes").map(|v| v.is_object()).unwrap_or(false);
        if is_v2 {
            return pl_parse_v2(&raw, dir, dir_name, &candidate_str);
        }
        return pl_parse_legacy(&raw, dir, dir_name, &candidate_str);
    }
    (
        None,
        vec![PlIssue::err(
            "manifest_missing",
            "No plugin.json or hook.json found".to_string(),
        )],
    )
}

#[cfg(test)]
mod scaffold_manifest_tests {
    use super::{
        ScaffoldContributes, ScaffoldEngine, ScaffoldEnvPerm, ScaffoldFsPerm, ScaffoldManifest,
        ScaffoldParameters, ScaffoldPermissions, ScaffoldPrompt, ScaffoldTool, ScaffoldToolRun,
        ScaffoldWhen,
    };

    #[test]
    fn scaffold_manifest_uses_ts_top_level_key_order() {
        let manifest = ScaffoldManifest {
            schema: "superagent.plugin/2",
            id: "demo".to_string(),
            name: "demo".to_string(),
            version: "0.1.0",
            description: "Demo".to_string(),
            kind: vec!["tool".to_string()],
            author: "agent",
            engine: ScaffoldEngine {
                superagent: ">=1.14.0",
                runtime: "bun",
                entry: "index.js",
            },
            permissions: ScaffoldPermissions {
                fs: ScaffoldFsPerm {
                    read: vec!["workspace"],
                    write: vec![],
                },
                net: false,
                exec: vec![],
                env: ScaffoldEnvPerm { read: vec![] },
            },
            contributes: ScaffoldContributes {
                tools: Some(vec![ScaffoldTool {
                    name: "demo_run".to_string(),
                    description: "Run".to_string(),
                    parameters: ScaffoldParameters {
                        typ: "object",
                        properties: serde_json::json!({}),
                        required: vec![],
                    },
                    tier: "primary",
                    risk: "read",
                    run: ScaffoldToolRun {
                        exec: "node index.js".to_string(),
                        timeout_ms: 60000,
                    },
                }]),
                prompts: Some(vec![ScaffoldPrompt {
                    id: "demo.guidance".to_string(),
                    slot: "task.guidance",
                    when: ScaffoldWhen { regex: "demo".to_string() },
                    path: "prompts/guidance.md",
                    priority: 50,
                    budget_tokens: 400,
                }]),
                ..Default::default()
            },
        };
        let text = serde_json::to_string_pretty(&manifest).unwrap();
        let keys = [
            "\"$schema\"",
            "\"id\"",
            "\"name\"",
            "\"version\"",
            "\"description\"",
            "\"kind\"",
            "\"author\"",
            "\"engine\"",
            "\"permissions\"",
            "\"contributes\"",
        ];
        let mut last = 0usize;
        for key in keys {
            let pos = text[last..]
                .find(key)
                .map(|p| p + last)
                .unwrap_or_else(|| panic!("missing {key}: {text}"));
            assert!(pos >= last, "key {key} out of TS insertion order: {text}");
            last = pos;
        }
        let ordered = [
            "\"superagent\"",
            "\"runtime\"",
            "\"entry\"",
            "\"fs\"",
            "\"read\"",
            "\"write\"",
            "\"net\"",
            "\"exec\"",
            "\"env\"",
            "\"tools\"",
            "\"name\"",
            "\"description\"",
            "\"parameters\"",
            "\"type\"",
            "\"properties\"",
            "\"required\"",
            "\"tier\"",
            "\"risk\"",
            "\"run\"",
            "\"exec\"",
            "\"timeoutMs\"",
            "\"prompts\"",
            "\"id\"",
            "\"slot\"",
            "\"when\"",
            "\"regex\"",
            "\"path\"",
            "\"priority\"",
            "\"budgetTokens\"",
        ];
        let mut last = 0usize;
        for key in ordered {
            let pos = text[last..]
                .find(key)
                .map(|p| p + last)
                .unwrap_or_else(|| panic!("missing {key}: {text}"));
            assert!(pos >= last, "nested key {key} out of TS insertion order: {text}");
            last = pos;
        }
    }
}

pub(crate) struct PlResolved {
    pub(crate) dir: String,
    pub(crate) staged: bool,
    pub(crate) manifest: PlManifest,
    pub(crate) issues: Vec<PlIssue>,
}

pub(crate) fn pl_resolve_plugin(workspace: &str, id: &str) -> Option<PlResolved> {
    let slug = id.trim();
    if !pl_valid_slug(slug) {
        return None;
    }
    let candidates = [
        (format!("{}/plugins/.staging/{}", workspace, slug), true),
        (format!("{}/plugins/{}", workspace, slug), false),
        (format!("{}/internal-hooks/{}", workspace, slug), false),
    ];
    for (dir, staged) in candidates {
        let has_manifest = Path::new(&dir).join("plugin.json").is_file()
            || Path::new(&dir).join("hook.json").is_file();
        if !Path::new(&dir).is_dir() || !has_manifest {
            continue;
        }
        let (manifest_opt, issues) = pl_read_manifest(&dir, slug);
        let Some(manifest) = manifest_opt else {
            continue;
        };
        return Some(PlResolved {
            dir,
            staged,
            manifest,
            issues,
        });
    }
    None
}

pub(crate) fn pl_master_key() -> Option<Vec<u8>> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let dir = Path::new(&current_config().config_dir).to_path_buf();
    let _ = std::fs::create_dir_all(&dir);
    let key_path = dir.join(".secret-key");
    let bak_path = dir.join(".secret-key.bak");
    let decode_key = |text: &str| -> Option<Vec<u8>> {
        let key = STANDARD.decode(text.trim()).ok()?;
        if key.len() == 32 {
            Some(key)
        } else {
            None
        }
    };
    let primary_raw = std::fs::read_to_string(&key_path).ok();
    if primary_raw
        .as_ref()
        .map(|s| s.trim().is_empty())
        .unwrap_or(true)
    {
        if let Ok(bak_raw) = std::fs::read_to_string(&bak_path) {
            if !bak_raw.trim().is_empty() && decode_key(&bak_raw).is_some() {
                let _ = std::fs::copy(&bak_path, &key_path);
            }
        }
    }
    if let Ok(raw) = std::fs::read_to_string(&key_path) {
        if let Some(key) = decode_key(&raw) {
            // Keep the backup in sync with a valid primary key.
            let bak_raw = std::fs::read_to_string(&bak_path).unwrap_or_default();
            if bak_raw.trim() != raw.trim() {
                let _ = std::fs::write(&bak_path, raw.trim());
            }
            return Some(key);
        }
        if let Ok(bak_raw) = std::fs::read_to_string(&bak_path) {
            if let Some(key) = decode_key(&bak_raw) {
                let _ = std::fs::copy(&bak_path, &key_path);
                return Some(key);
            }
        }
        // Wrong-size key: refuse to overwrite silently (TS contract).
        return None;
    }
    let fresh = crate::rune_natives::rand_bytes(32);
    let fresh_b64 = STANDARD.encode(&fresh);
    std::fs::write(&key_path, &fresh_b64).ok()?;
    let _ = std::fs::write(&bak_path, &fresh_b64);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600));
        let _ = std::fs::set_permissions(&bak_path, std::fs::Permissions::from_mode(0o600));
    }
    Some(fresh)
}

pub(crate) fn pl_hmac_sha256(key: &[u8], msg: &[u8]) -> Vec<u8> {
    use sha2::{Digest, Sha256};
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        let h = Sha256::digest(key);
        key_block[..32].copy_from_slice(&h);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0u8; 64];
    let mut opad = [0u8; 64];
    for i in 0..64 {
        ipad[i] = key_block[i] ^ 0x36;
        opad[i] = key_block[i] ^ 0x5c;
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(msg);
    let inner_hash = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    outer.finalize().to_vec()
}

fn pl_sign_provenance(key: &[u8], id: &str, version: &str) -> String {
    let subject = format!("{}:{}:agent", id, version);
    pl_hmac_sha256(key, subject.as_bytes())
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect()
}

fn pl_record_provenance(dir: &str, id: &str, version: &str) -> bool {
    let id = id.trim();
    let version = version.trim();
    if id.is_empty() || version.is_empty() {
        return false;
    }
    let Some(key) = pl_master_key() else {
        return false;
    };
    let record = serde_json::json!({
        "id": id,
        "version": version,
        "author": "agent",
        "issuedAt": ms_to_iso8601(now_ms_i64()),
        "hmac": pl_sign_provenance(&key, id, version),
    });
    let text = format!(
        "{}\n",
        serde_json::to_string_pretty(&record).unwrap_or_default()
    );
    let dir_path = Path::new(dir);
    if std::fs::create_dir_all(dir_path).is_err() {
        return false;
    }
    let target = dir_path.join(".provenance.json");
    let temp = dir_path.join(format!(
        ".provenance.json.{}.{}.tmp",
        std::process::id(),
        now_ms_i64()
    ));
    if std::fs::write(&temp, text).is_err() {
        return false;
    }
    std::fs::rename(temp, &target).is_ok()
}

fn pl_read_provenance(dir: &str) -> Option<Value> {
    let text = std::fs::read_to_string(Path::new(dir).join(".provenance.json")).ok()?;
    let cleaned = text.trim_start_matches('\u{feff}');
    let parsed: Value = serde_json::from_str(cleaned).ok()?;
    let obj = parsed.as_object()?;
    let hmac = obj.get("hmac").and_then(|v| v.as_str()).unwrap_or("");
    let hmac_ok = hmac.len() == 64 && hmac.bytes().all(|b| b.is_ascii_hexdigit());
    if obj.get("id").and_then(|v| v.as_str()).map(|s| s.is_empty()).unwrap_or(true)
        || obj.get("version").and_then(|v| v.as_str()).map(|s| s.is_empty()).unwrap_or(true)
        || obj.get("author").and_then(|v| v.as_str()) != Some("agent")
        || !hmac_ok
    {
        return None;
    }
    Some(parsed)
}

fn pl_verify_provenance(record: &Value, id: &str, version: &str) -> bool {
    if record.get("author").and_then(|v| v.as_str()) != Some("agent") {
        return false;
    }
    if record.get("id").and_then(|v| v.as_str()) != Some(id)
        || record.get("version").and_then(|v| v.as_str()) != Some(version)
    {
        return false;
    }
    let Some(key) = pl_master_key() else {
        return false;
    };
    let expected = pl_sign_provenance(&key, id, version);
    let actual = record.get("hmac").and_then(|v| v.as_str()).unwrap_or("");
    actual.eq_ignore_ascii_case(&expected)
}

fn pl_has_verified_provenance(dir: &str, id: &str, version: &str) -> bool {
    match pl_read_provenance(dir) {
        Some(record) => pl_verify_provenance(&record, id, version),
        None => false,
    }
}

fn pl_trust_override(plugin_id: &str) -> Option<String> {
    let cfg = load_model_config_json();
    let v = cfg
        .pointer(&format!("/plugins/trust/{}", plugin_id))
        .and_then(|v| v.as_str())?;
    match v {
        "agent" | "user" | "bundled" => Some(v.to_string()),
        _ => None,
    }
}

pub(crate) fn pl_resolve_trust(manifest: &PlManifest) -> String {
    if let Some(ov) = pl_trust_override(&manifest.id) {
        return ov;
    }
    if manifest.author.as_deref() == Some("agent") {
        return "agent".to_string();
    }
    if pl_has_verified_provenance(&manifest.dir, &manifest.id, &manifest.version) {
        return "agent".to_string();
    }
    "user".to_string()
}

pub(crate) fn pl_provenance_findings(manifest: &PlManifest) -> Vec<PlIssue> {
    if manifest.dir.is_empty() {
        return Vec::new();
    }
    if !Path::new(&manifest.dir).join(".provenance.json").exists() {
        return Vec::new();
    }
    let Some(record) = pl_read_provenance(&manifest.dir) else {
        return vec![PlIssue::err(
            "provenance_invalid",
            ".provenance.json exists but is not a valid agent provenance record".to_string(),
        )];
    };
    if !pl_verify_provenance(&record, record.get("id").and_then(|v| v.as_str()).unwrap_or(""), record.get("version").and_then(|v| v.as_str()).unwrap_or("")) {
        // verifyProvenance with record's own id/version checks signature only
        // when id/version match record; mismatch handled below. Recompute:
        let rid = record.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let rver = record.get("version").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if !pl_verify_provenance(&record, &rid, &rver) {
            return vec![PlIssue::err(
                "provenance_invalid",
                ".provenance.json signature does not verify; the record was tampered with or signed by a different key"
                    .to_string(),
            )];
        }
    }
    let rid = record.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let rver = record.get("version").and_then(|v| v.as_str()).unwrap_or("");
    if rid != manifest.id || rver != manifest.version {
        return vec![PlIssue::err(
            "provenance_mismatch",
            format!(
                ".provenance.json records {}@{} but the manifest is {}@{}",
                rid, rver, manifest.id, manifest.version
            ),
        )];
    }
    Vec::new()
}

pub(crate) fn pl_has_runtime_surfaces(m: &PlManifest) -> bool {
    if !m.providers.is_empty() || !m.channels.is_empty() || !m.http.is_empty() || !m.ui.is_empty() {
        return true;
    }
    let any_import = |runs: Vec<PlRun>| runs.iter().any(|r| r.import.is_some());
    any_import(m.tools.iter().map(|t| t.run.clone()).collect())
        || any_import(m.commands.iter().map(|c| c.run.clone()).collect())
        || any_import(m.events.iter().map(|e| e.run.clone()).collect())
        || any_import(m.channels.iter().filter_map(|c| c.run.clone()).collect())
        || any_import(m.http.iter().filter_map(|h| h.run.clone()).collect())
        || any_import(m.providers.iter().filter_map(|p| p.run.clone()).collect())
}

pub(crate) fn pl_operator_findings(manifest: &PlManifest) -> Vec<PlIssue> {
    if pl_trust_override(&manifest.id).is_some() {
        return Vec::new();
    }
    let mut findings: Vec<PlIssue> = Vec::new();
    if pl_has_runtime_surfaces(manifest) {
        findings.push(PlIssue::err(
            "operator_trust_required",
            format!(
                "Project-scope plugin \"{}\" contributes runtime surfaces (providers/channels/http/ui or in-process handlers) without an operator trust override; set plugins.trust.{} to \"user\" to approve it",
                manifest.id, manifest.id
            ),
        ));
    }
    let exec_risk: Vec<String> = manifest
        .tools
        .iter()
        .filter(|t| t.risk == "exec")
        .map(|t| t.name.clone())
        .collect();
    if !exec_risk.is_empty() {
        findings.push(PlIssue::err(
            "operator_trust_required",
            format!(
                "Project-scope plugin \"{}\" declares exec-risk tools ({}) without an operator trust override; set plugins.trust.{} to \"user\" to approve it",
                manifest.id,
                exec_risk.join(", "),
                manifest.id
            ),
        ));
    }
    findings
}

pub(crate) fn pl_read_entry(manifest: &PlManifest) -> Option<(String, String)> {
    let entry = manifest
        .engine_entry
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "index.js".to_string());
    let root = Path::new(&manifest.dir).canonicalize().ok()?;
    let resolved = root.join(&entry).canonicalize().ok()?;
    if resolved.parent() != Some(root.as_path()) && !resolved.starts_with(&root) {
        return None;
    }
    // TS: resolved must be root itself or under root + separator.
    let root_str = root.to_string_lossy().replace('\\', "/");
    let resolved_str = resolved.to_string_lossy().replace('\\', "/");
    if resolved_str != root_str && !resolved_str.starts_with(&format!("{}/", root_str)) {
        return None;
    }
    let meta = std::fs::metadata(&resolved).ok()?;
    if !meta.is_file() || meta.len() > 200_000 {
        return None;
    }
    let content = std::fs::read_to_string(&resolved).ok()?;
    Some((entry, content))
}

pub(crate) fn pl_content_matches(pattern: &str, content: &str) -> bool {
    match regex::Regex::new(pattern) {
        Ok(re) => re.is_match(content),
        Err(_) => false,
    }
}

fn pl_undeclared_exec_spawn(manifest: &PlManifest) -> Option<String> {
    let source = pl_read_entry(manifest)?;
    if !pl_content_matches(r"child_process|Bun\.spawn|Bun\.\$|process\.binding", &source.1) {
        return None;
    }
    if !manifest.permissions.exec.is_empty() {
        return None;
    }
    Some(source.0)
}

fn pl_first_command_token(command: &str) -> String {
    let t = command.trim();
    if let Some(rest) = t.strip_prefix('"') {
        if let Some(end) = rest.find('"') {
            return rest[..end].trim().to_string();
        }
    }
    if let Some(rest) = t.strip_prefix('\'') {
        if let Some(end) = rest.find('\'') {
            return rest[..end].trim().to_string();
        }
    }
    t.split_whitespace().next().unwrap_or("").trim().to_string()
}

fn pl_unlisted_exec_binaries(manifest: &PlManifest) -> Vec<String> {
    if manifest.permissions.exec.is_empty() {
        return Vec::new();
    }
    let allowed: std::collections::HashSet<String> = manifest
        .permissions
        .exec
        .iter()
        .map(|(bin, _)| bin.clone())
        .collect();
    let mut offenders: Vec<String> = Vec::new();
    let mut consider = |run: &PlRun| {
        if let Some(cmd) = &run.exec {
            let bin = pl_first_command_token(cmd);
            if !bin.is_empty() && !allowed.contains(&bin) && !offenders.contains(&bin) {
                offenders.push(bin);
            }
        }
    };
    for t in &manifest.tools {
        consider(&t.run);
    }
    for c in &manifest.commands {
        consider(&c.run);
    }
    for e in &manifest.events {
        consider(&e.run);
    }
    offenders
}

pub(crate) fn pl_validate_trust_policy(manifest: &PlManifest, trust: &str) -> (Vec<String>, Vec<String>) {
    let mut errors: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    if trust == "staged" {
        errors.push("staged plugins are never loaded until they are promoted and activated".to_string());
    }
    if !manifest.channels.is_empty() && !manifest.permissions.net {
        errors.push("channel contributions require permissions.net".to_string());
    }
    if let Some(file) = pl_undeclared_exec_spawn(manifest) {
        errors.push(format!(
            "{}: spawns child processes but declares no permissions.exec",
            file
        ));
    }
    let unlisted = pl_unlisted_exec_binaries(manifest);
    if !unlisted.is_empty() {
        warnings.push(format!(
            "run.exec uses {} but permissions.exec does not list {}",
            unlisted.join(", "),
            if unlisted.len() > 1 { "them" } else { "it" }
        ));
    }
    if trust == "agent" {
        if manifest.permissions.net {
            errors.push("agent-authored plugins may not request network access".to_string());
        }
        if manifest.events.iter().any(|e| e.can_deny) {
            errors.push("agent-authored plugins may not register veto-capable events".to_string());
        }
        for (surface, count) in [
            ("provider", manifest.providers.len()),
            ("channel", manifest.channels.len()),
            ("http", manifest.http.len()),
            ("ui", manifest.ui.len()),
        ] {
            if count > 0 {
                errors.push(format!(
                    "agent-authored plugins may not contribute {} surfaces",
                    surface
                ));
            }
        }
        let in_process_direct = manifest.tools.iter().any(|t| t.run.import.is_some())
            || manifest.commands.iter().any(|c| c.run.import.is_some())
            || manifest.events.iter().any(|e| e.run.import.is_some())
            || manifest
                .channels
                .iter()
                .filter_map(|c| c.run.as_ref())
                .any(|r| r.import.is_some())
            || manifest
                .http
                .iter()
                .filter_map(|h| h.run.as_ref())
                .any(|r| r.import.is_some());
        if in_process_direct {
            errors.push("agent-authored plugins may not use in-process handlers".to_string());
        }
    }
    (errors, warnings)
}

pub(crate) fn pl_analyze_entry(manifest: &PlManifest) -> (Vec<String>, Vec<String>) {
    let mut errors: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let Some((file, content)) = pl_read_entry(manifest) else {
        return (errors, warnings);
    };
    if pl_content_matches(r"\beval\s*\(", &content) {
        errors.push(format!("{}: eval() is not allowed in a plugin entrypoint", file));
    }
    if pl_content_matches(r"new\s+Function\s*\(", &content) {
        errors.push(format!(
            "{}: new Function() is not allowed in a plugin entrypoint",
            file
        ));
    }
    if let Some(f) = pl_undeclared_exec_spawn(manifest) {
        errors.push(format!(
            "{}: spawns child processes but declares no permissions.exec",
            f
        ));
    }
    if pl_content_matches(r"(?:\bfetch\s*\(|[^.\w]https?\.request|net\.connect)", &content)
        && !manifest.permissions.net
    {
        warnings.push(format!(
            "{}: network access detected but permissions.net is false",
            file
        ));
    }
    if pl_content_matches(
        r"(?:writeFileSync|appendFileSync|mkdirSync|rmSync|unlinkSync|renameSync)",
        &content,
    ) && manifest.permissions.fs_write.is_empty()
    {
        warnings.push(format!(
            "{}: filesystem writes detected but permissions.fs.write is empty",
            file
        ));
    }
    for required in ["README.md", "CHANGELOG.md"] {
        if !Path::new(&manifest.dir).join(required).exists() {
            warnings.push(format!("missing {}", required));
        }
    }
    (errors, warnings)
}

pub(crate) fn pl_summarize_permissions(m: &PlManifest) -> Value {
    serde_json::json!({
        "fsRead": m.permissions.fs_read,
        "fsWrite": m.permissions.fs_write,
        "net": m.permissions.net,
        "exec": m.permissions.exec.iter().map(|(bin, _)| bin.clone()).collect::<Vec<_>>(),
        "env": m.permissions.env_read,
    })
}

pub(crate) fn pl_compact_json(v: &Value) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "{}".to_string())
}

pub(crate) fn pl_pretty_json(v: &Value) -> String {
    serde_json::to_string_pretty(v).unwrap_or_else(|_| "{}".to_string())
}

#[derive(serde::Serialize)]
struct ScaffoldEngine {
    superagent: &'static str,
    runtime: &'static str,
    entry: &'static str,
}

#[derive(serde::Serialize)]
struct ScaffoldFsPerm {
    read: Vec<&'static str>,
    write: Vec<&'static str>,
}

#[derive(serde::Serialize)]
struct ScaffoldEnvPerm {
    read: Vec<&'static str>,
}

#[derive(serde::Serialize)]
struct ScaffoldPermissions {
    fs: ScaffoldFsPerm,
    net: bool,
    exec: Vec<&'static str>,
    env: ScaffoldEnvPerm,
}

#[derive(serde::Serialize)]
struct ScaffoldToolRun {
    exec: String,
    #[serde(rename = "timeoutMs")]
    timeout_ms: i64,
}

#[derive(serde::Serialize)]
struct ScaffoldParameters {
    #[serde(rename = "type")]
    typ: &'static str,
    properties: Value,
    required: Vec<&'static str>,
}

#[derive(serde::Serialize)]
struct ScaffoldTool {
    name: String,
    description: String,
    parameters: ScaffoldParameters,
    tier: &'static str,
    risk: &'static str,
    run: ScaffoldToolRun,
}

#[derive(serde::Serialize)]
struct ScaffoldRun {
    exec: String,
}

#[derive(serde::Serialize)]
struct ScaffoldCommand {
    name: String,
    description: String,
    run: ScaffoldRun,
}

#[derive(serde::Serialize)]
struct ScaffoldEvent {
    event: &'static str,
    #[serde(rename = "onTools")]
    on_tools: Vec<&'static str>,
    #[serde(rename = "canDeny")]
    can_deny: bool,
    run: ScaffoldRun,
}

#[derive(serde::Serialize)]
struct ScaffoldWhen {
    regex: String,
}

#[derive(serde::Serialize)]
struct ScaffoldPrompt {
    id: String,
    slot: &'static str,
    when: ScaffoldWhen,
    path: &'static str,
    priority: i64,
    #[serde(rename = "budgetTokens")]
    budget_tokens: i64,
}

#[derive(serde::Serialize, Default)]
struct ScaffoldContributes {
    #[serde(skip_serializing_if = "Option::is_none")]
    tools: Option<Vec<ScaffoldTool>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    commands: Option<Vec<ScaffoldCommand>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    events: Option<Vec<ScaffoldEvent>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    prompts: Option<Vec<ScaffoldPrompt>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    skills: Option<Vec<&'static str>>,
}

#[derive(serde::Serialize)]
struct ScaffoldManifest {
    #[serde(rename = "$schema")]
    schema: &'static str,
    id: String,
    name: String,
    version: &'static str,
    description: String,
    kind: Vec<String>,
    author: &'static str,
    engine: ScaffoldEngine,
    permissions: ScaffoldPermissions,
    contributes: ScaffoldContributes,
}

pub(crate) fn execute_plugin_scaffold(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let id = rm_arg_string(args, "id").trim().to_string();
    if !pl_valid_slug(&id) {
        return (
            pl_compact_json(&serde_json::json!({
                "ok": false,
                "error": "id must match ^[a-z0-9][a-z0-9-]{1,48}$",
            })),
            false,
        );
    }
    if pl_resolve_plugin(&req.workspace, &id).is_some() {
        return (
            pl_compact_json(&serde_json::json!({
                "ok": false,
                "error": format!("plugin '{}' already exists", id),
            })),
            false,
        );
    }
    let kinds: Vec<String> = match args.get("kinds") {
        Some(Value::Array(arr)) => arr
            .iter()
            .map(|v| match v {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            })
            .collect(),
        _ => vec!["tool".to_string()],
    };
    let invalid: Vec<String> = kinds
        .iter()
        .filter(|k| !["tool", "command", "event", "prompt", "skill"].contains(&k.as_str()))
        .cloned()
        .collect();
    if !invalid.is_empty() {
        return (
            pl_compact_json(&serde_json::json!({
                "ok": false,
                "error": format!("unknown kinds: {}", invalid.join(", ")),
            })),
            false,
        );
    }
    let confirmed = session_granted(&req.session_id)
        || yolo_mode() == "full"
        || yolo_mode() == "scoped"
        || ask_permission(req, tc, args, description, false);
    if !confirmed {
        return ("Permission denied by user".to_string(), true);
    }
    let kind_effective: Vec<String> = if kinds.is_empty() {
        vec!["tool".to_string()]
    } else {
        kinds.clone()
    };
    let description_text = {
        let d = rm_arg_string(args, "description");
        if d.is_empty() {
            format!("Plugin {}.", id)
        } else {
            d
        }
    };
    let mut contributes = ScaffoldContributes::default();
    if kind_effective.iter().any(|k| k == "tool") {
        contributes.tools = Some(vec![ScaffoldTool {
            name: format!("{}_run", id.replace('-', "_")),
            description: format!("Run the {} plugin.", id),
            parameters: ScaffoldParameters {
                typ: "object",
                properties: Value::Object(Map::new()),
                required: vec![],
            },
            tier: "primary",
            risk: "read",
            run: ScaffoldToolRun {
                exec: "node index.js".to_string(),
                timeout_ms: 60000,
            },
        }]);
    }
    if kind_effective.iter().any(|k| k == "command") {
        contributes.commands = Some(vec![ScaffoldCommand {
            name: id.clone(),
            description: format!("Run the {} plugin command.", id),
            run: ScaffoldRun {
                exec: "node index.js --cmd".to_string(),
            },
        }]);
    }
    if kind_effective.iter().any(|k| k == "event") {
        contributes.events = Some(vec![ScaffoldEvent {
            event: "pre_tool",
            on_tools: vec![],
            can_deny: false,
            run: ScaffoldRun {
                exec: "node index.js --event pre_tool".to_string(),
            },
        }]);
    }
    if kind_effective.iter().any(|k| k == "prompt") {
        contributes.prompts = Some(vec![ScaffoldPrompt {
            id: format!("{}.guidance", id),
            slot: "task.guidance",
            when: ScaffoldWhen {
                regex: id.replace('-', "|"),
            },
            path: "prompts/guidance.md",
            priority: 50,
            budget_tokens: 400,
        }]);
    }
    if kind_effective.iter().any(|k| k == "skill") {
        contributes.skills = Some(vec!["skills/"]);
    }
    let manifest = ScaffoldManifest {
        schema: PLUGIN_SCHEMA_V2,
        id: id.clone(),
        name: id.clone(),
        version: "0.1.0",
        description: description_text.clone(),
        kind: kind_effective.clone(),
        author: "agent",
        engine: ScaffoldEngine {
            superagent: ">=1.14.0",
            runtime: "bun",
            entry: "index.js",
        },
        permissions: ScaffoldPermissions {
            fs: ScaffoldFsPerm {
                read: vec!["workspace"],
                write: vec![],
            },
            net: false,
            exec: vec![],
            env: ScaffoldEnvPerm { read: vec![] },
        },
        contributes,
    };
    let index_js = format!(
        "// {} plugin entrypoint. Reads one JSON request from stdin, prints a JSON result.\nconst chunks = [];\nprocess.stdin.on(\"data\", (chunk) => chunks.push(chunk));\nprocess.stdin.on(\"end\", () => {{\n  let request = {{}};\n  try {{\n    request = JSON.parse(Buffer.concat(chunks).toString(\"utf-8\") || \"{{}}\");\n  }} catch {{\n    request = {{}};\n  }}\n  const args = request.args || request || {{}};\n  console.log(JSON.stringify({{ ok: true, display: {{ kind: \"text\", text: \"{} ok\" }}, data: {{ args }} }}));\n}});\n",
        id, id
    );
    let today: String = ms_to_iso8601(now_ms_i64()).chars().take(10).collect();
    let mut files: Vec<(String, String)> = vec![
        (
            "plugin.json".to_string(),
            format!("{}\n", serde_json::to_string_pretty(&manifest).unwrap_or_default()),
        ),
        ("index.js".to_string(), index_js),
        (
            "README.md".to_string(),
            format!(
                "# {}\n\n{}\n\n## Usage\n\n- Validate: `plugin_validate({{id:'{}'}})`\n- Dry run: `plugin_test({{id:'{}'}})`\n- Activate: `plugin_enable({{id:'{}'}})`\n- Manual toggle: `/plugin enable {}` / `/plugin disable {}`\n",
                id, description_text, id, id, id, id, id
            ),
        ),
        (
            "CHANGELOG.md".to_string(),
            format!(
                "# Changelog\n\n## [0.1.0] - {}\n\n### Added\n- Initial scaffold.\n",
                today
            ),
        ),
        (
            "test/fixtures/default.json".to_string(),
            format!("{}\n", serde_json::to_string_pretty(&serde_json::json!({"args": {}})).unwrap_or_default()),
        ),
    ];
    if kind_effective.iter().any(|k| k == "prompt") {
        files.push((
            "prompts/guidance.md".to_string(),
            format!(
                "- When the user works with {}, prefer its tools over ad-hoc shell commands.\n",
                id
            ),
        ));
    }
    if kind_effective.iter().any(|k| k == "skill") {
        files.push((
            "skills/README.md".to_string(),
            format!("# {} skills\n\nAdd <name>/SKILL.md bundles here.\n", id),
        ));
    }
    let dir = format!("{}/plugins/.staging/{}", req.workspace.trim_end_matches('/'), id);
    for (relative, content) in &files {
        let target = format!("{}/{}", dir, relative);
        if let Some(parent) = Path::new(&target).parent() {
            if std::fs::create_dir_all(parent).is_err() {
                let _ = std::fs::remove_dir_all(&dir);
                return (
                    pl_compact_json(&serde_json::json!({
                        "ok": false,
                        "error": format!("failed to create the staging directory for {relative}; the plugin was not staged"),
                    })),
                    false,
                );
            }
        }
        if std::fs::write(&target, content).is_err() {
            // A silently ignored write used to leave a manifest-only staging
            // folder that later reads as "already exists".
            let _ = std::fs::remove_dir_all(&dir);
            return (
                pl_compact_json(&serde_json::json!({
                    "ok": false,
                    "error": format!("failed to write {relative}; the plugin was not staged"),
                })),
                false,
            );
        }
    }
    if !pl_record_provenance(&dir, &id, "0.1.0") {
        let _ = std::fs::remove_dir_all(&dir);
        return (
            pl_compact_json(&serde_json::json!({
                "ok": false,
                "error": "failed to record agent provenance; the plugin was not staged",
            })),
            false,
        );
    }
    let mut file_names: Vec<String> = files.iter().map(|(n, _)| n.clone()).collect();
    file_names.push(".provenance.json".to_string());
    (
        pl_pretty_json(&serde_json::json!({
            "ok": true,
            "id": id,
            "dir": format!("plugins/.staging/{}", id),
            "staged": true,
            "author": "agent",
            "provenance": ".provenance.json",
            "files": file_names,
            "next": [
                format!("plugin_validate({{id:'{}'}})", id),
                format!("plugin_test({{id:'{}'}})", id),
                format!("plugin_enable({{id:'{}'}})", id),
            ],
        })),
        false,
    )
}

fn pl_validation_errors(
    manifest: &PlManifest,
    issues: &[PlIssue],
) -> (Vec<String>, Vec<String>) {
    let (static_errors, static_warnings) = pl_analyze_entry(manifest);
    let mut errors: Vec<String> = issues
        .iter()
        .filter(|i| i.severity == "error")
        .map(|i| format!("{}: {}", i.code, i.message))
        .collect();
    errors.extend(static_errors);
    let mut warnings: Vec<String> = issues
        .iter()
        .filter(|i| i.severity == "warning")
        .map(|i| format!("{}: {}", i.code, i.message))
        .collect();
    warnings.extend(static_warnings);
    (errors, warnings)
}

pub(crate) fn execute_plugin_validate(req: &TurnRequest, args: &Value) -> (String, bool) {
    let id = rm_arg_string(args, "id");
    let Some(resolved) = pl_resolve_plugin(&req.workspace, &id) else {
        return (
            pl_compact_json(&serde_json::json!({"ok": false, "error": "plugin not found"})),
            false,
        );
    };
    let (errors, warnings) = pl_validation_errors(&resolved.manifest, &resolved.issues);
    let ok = errors.is_empty();
    (
        pl_pretty_json(&serde_json::json!({
            "ok": ok,
            "id": resolved.manifest.id,
            "staged": resolved.staged,
            "legacy": resolved.manifest.legacy,
            "errors": errors,
            "warnings": warnings,
            "permissions": pl_permissions_json(&resolved.manifest.permissions),
            "contributions": {
                "tools": resolved.manifest.tools.iter().map(|t| serde_json::json!({
                    "name": t.name, "tier": t.tier, "risk": t.risk,
                })).collect::<Vec<_>>(),
                "commands": resolved.manifest.commands.iter().map(|c| c.name.clone()).collect::<Vec<_>>(),
                "events": resolved.manifest.events.iter().map(|e| e.event.clone()).collect::<Vec<_>>(),
                "prompts": resolved.manifest.prompts.iter().map(|p| format!("{}:{}", p.slot, p.id)).collect::<Vec<_>>(),
                "skills": resolved.manifest.skills,
            },
        })),
        false,
    )
}

pub(crate) fn pl_split_shell_words(input: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut chars = input.chars().peekable();
    let mut in_single = false;
    let mut in_double = false;
    let mut has_token = false;
    while let Some(c) = chars.next() {
        if in_single {
            if c == '\'' {
                in_single = false;
            } else {
                cur.push(c);
            }
            continue;
        }
        if in_double {
            if c == '"' {
                in_double = false;
            } else if c == '\\' {
                if let Some(n) = chars.next() {
                    cur.push(n);
                }
            } else {
                cur.push(c);
            }
            continue;
        }
        match c {
            '\'' => {
                in_single = true;
                has_token = true;
            }
            '"' => {
                in_double = true;
                has_token = true;
            }
            '\\' => {
                if let Some(n) = chars.next() {
                    cur.push(n);
                    has_token = true;
                }
            }
            c if c.is_whitespace() => {
                if has_token || !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                    has_token = false;
                }
            }
            _ => {
                cur.push(c);
                has_token = true;
            }
        }
    }
    if has_token || !cur.is_empty() {
        out.push(cur);
    }
    out
}

pub(crate) fn pl_restricted_env(allowlist: &[String]) -> Vec<(String, String)> {
    const KEYS: &[&str] = &[
        "PATH", "Path", "PATHEXT", "HOME", "USERPROFILE", "SystemRoot", "WINDIR", "TEMP", "TMP",
        "APPDATA", "LOCALAPPDATA", "ComSpec", "SHELL", "LANG", "LC_ALL",
    ];
    let mut out: Vec<(String, String)> = Vec::new();
    for key in KEYS {
        if let Ok(v) = std::env::var(key) {
            out.push((key.to_string(), v));
        }
    }
    for pattern in allowlist {
        if let Some(prefix) = pattern.strip_suffix('*') {
            for (k, v) in std::env::vars() {
                if k.starts_with(prefix) && !out.iter().any(|(ek, _)| ek == &k) {
                    out.push((k, v));
                }
            }
        } else if let Ok(v) = std::env::var(pattern) {
            if !out.iter().any(|(ek, _)| ek == pattern) {
                out.push((pattern.clone(), v));
            }
        }
    }
    out
}

pub(crate) fn execute_plugin_test(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let id = rm_arg_string(args, "id");
    let Some(resolved) = pl_resolve_plugin(&req.workspace, &id) else {
        return (
            pl_compact_json(&serde_json::json!({"ok": false, "error": "plugin not found"})),
            false,
        );
    };
    let contribution_name = rm_arg_string(args, "contribution");
    let contribution = if !contribution_name.is_empty() {
        resolved
            .manifest
            .tools
            .iter()
            .find(|t| t.name == contribution_name)
    } else {
        resolved.manifest.tools.first()
    };
    let Some(contribution) = contribution else {
        return (
            pl_compact_json(&serde_json::json!({
                "ok": false,
                "error": "plugin has no tool contribution to test",
            })),
            false,
        );
    };
    let (contrib_name, contrib_run) = (contribution.name.clone(), contribution.run.clone());
    let confirmed = session_granted(&req.session_id)
        || yolo_mode() == "full"
        || yolo_mode() == "scoped"
        || ask_permission(req, tc, args, description, false);
    if !confirmed {
        return ("Permission denied by user".to_string(), true);
    }
    let payload = args
        .get("payload")
        .filter(|p| p.is_object())
        .cloned()
        .unwrap_or_else(|| serde_json::json!({}));
    let stdin_text = if resolved.manifest.legacy {
        payload.to_string()
    } else {
        serde_json::json!({
            "api": 1,
            "plugin": resolved.manifest.id,
            "contribution": {"type": "tool", "id": contrib_name},
            "args": payload,
            "context": {"cwd": req.workspace, "dryRun": true},
            "config": resolved.manifest.config_defaults,
        })
        .to_string()
    };
    let timeout_ms: u64 = contrib_run
        .timeout_ms
        .unwrap_or(10_000)
        .clamp(1, 10_000) as u64;
    let started = std::time::Instant::now();
    // `run.import` contributions are exercised through the same sidecar the
    // runtime uses, so a dry run proves the handler really loads.
    let Some(exec) = contrib_run.exec.clone() else {
        let result = crate::plugin_sidecar::call_import(
            &resolved.manifest,
            contrib_run.import.as_deref(),
            "tool",
            &contrib_name,
            &payload,
            &req.workspace,
            timeout_ms,
        );
        let duration_ms = started.elapsed().as_millis() as i64;
        return match result {
            Ok(value) => (
                pl_pretty_json(&serde_json::json!({
                    "ok": true,
                    "mode": "import",
                    "exitCode": 0,
                    "durationMs": duration_ms,
                    "stdout": value,
                    "stderr": "",
                })),
                false,
            ),
            Err(error) => (
                pl_pretty_json(&serde_json::json!({
                    "ok": false,
                    "mode": "import",
                    "exitCode": -1,
                    "durationMs": duration_ms,
                    "error": error,
                })),
                false,
            ),
        };
    };
    let run_result = if exec.trim().is_empty() {
        Err("spawn:empty command".to_string())
    } else {
        // TS executeHookCommand runs contribution.run.exec through the platform
        // shell (PowerShell/Git Bash on Windows, /bin/sh elsewhere), not argv
        // split by whitespace.
        let mut cmd = if cfg!(windows) {
            let mut c = hidden_command("powershell");
            c.args(["-NoProfile", "-Command", exec.as_str()]);
            c
        } else {
            let mut c = hidden_command("/bin/sh");
            c.args(["-c", exec.as_str()]);
            c
        };
        cmd.current_dir(&resolved.dir);
        cmd.stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        cmd.env_clear();
        for (k, v) in pl_restricted_env(&resolved.manifest.permissions.env_read) {
            cmd.env(k, v);
        }
        cmd.env("SUPERAGENT_HOOK_DIR", &resolved.dir)
            .env("SUPERAGENT_CWD", &req.workspace)
            .env("SUPERAGENT_WORKSPACE", &req.workspace);
        // Inline spawn with stdin JSON + timeout (mirrors run_stdin_json shape).
        match cmd.spawn() {
            Ok(mut child) => {
                let input_owned = stdin_text.clone();
                let mut stdin_handle = child.stdin.take();
                let writer = std::thread::spawn(move || {
                    if let Some(mut si) = stdin_handle.take() {
                        let _ = si.write_all(input_owned.as_bytes());
                    }
                });
                use std::io::Read as _;
                let out_buf = std::sync::Arc::new(Mutex::new(Vec::<u8>::new()));
                let err_buf = std::sync::Arc::new(Mutex::new(Vec::<u8>::new()));
                let mut stdout_handle = child.stdout.take();
                let reader = {
                    let buf = out_buf.clone();
                    std::thread::spawn(move || {
                        if let Some(mut so) = stdout_handle.take() {
                            let mut chunk = [0u8; 8192];
                            loop {
                                match so.read(&mut chunk) {
                                    Ok(0) | Err(_) => break,
                                    Ok(n) => {
                                        let mut g = buf.lock().unwrap();
                                        if g.len() <= 1_048_576 {
                                            g.extend_from_slice(&chunk[..n]);
                                        }
                                    }
                                }
                            }
                        }
                    })
                };
                let mut stderr_handle = child.stderr.take();
                let err_reader = {
                    let buf = err_buf.clone();
                    std::thread::spawn(move || {
                        if let Some(mut se) = stderr_handle.take() {
                            let mut chunk = [0u8; 8192];
                            loop {
                                match se.read(&mut chunk) {
                                    Ok(0) | Err(_) => break,
                                    Ok(n) => {
                                        let mut g = buf.lock().unwrap();
                                        if g.len() <= 1_048_576 {
                                            g.extend_from_slice(&chunk[..n]);
                                        }
                                    }
                                }
                            }
                        }
                    })
                };
                let deadline = std::time::Instant::now()
                    + std::time::Duration::from_millis(timeout_ms);
                let mut timed_out = false;
                let status_opt = loop {
                    match child.try_wait() {
                        Ok(Some(s)) => break Some(s),
                        Ok(None) => {
                            if std::time::Instant::now() >= deadline {
                                timed_out = true;
                                let _ = child.kill();
                                break None;
                            }
                            std::thread::sleep(std::time::Duration::from_millis(10));
                        }
                        Err(_) => break None,
                    }
                };
                let _ = child.wait();
                let _ = writer.join();
                let _ = reader.join();
                let _ = err_reader.join();
                let stdout_text =
                    String::from_utf8_lossy(&out_buf.lock().unwrap()).into_owned();
                let stderr_text =
                    String::from_utf8_lossy(&err_buf.lock().unwrap()).into_owned();
                if timed_out {
                    Err(format!("timeout:{}", stderr_text))
                } else if let Some(status) = status_opt {
                    if status.success() {
                        Ok((stdout_text, stderr_text, status.code().unwrap_or(0)))
                    } else {
                        Err(format!(
                            "exit:{}:{}",
                            status.code().unwrap_or(-1),
                            stderr_text
                        ))
                    }
                } else {
                    Err(format!("exit:-1:{}", stderr_text))
                }
            }
            Err(e) => Err(format!("spawn:{}", e)),
        }
    };
    let duration_ms = started.elapsed().as_millis() as i64;
    match run_result {
        Ok((stdout, stderr, exit_code)) => (
            pl_pretty_json(&serde_json::json!({
                "ok": exit_code == 0,
                "exitCode": exit_code,
                "durationMs": duration_ms,
                "stdout": stdout,
                "stderr": stderr,
            })),
            false,
        ),
        Err(kind) => {
            let (exit_code, error_text) = if let Some(rest) = kind.strip_prefix("exit:") {
                let mut parts = rest.splitn(2, ':');
                let code: i64 = parts.next().and_then(|c| c.parse().ok()).unwrap_or(-1);
                let tail = parts.next().unwrap_or("").to_string();
                (code, tail)
            } else if let Some(rest) = kind.strip_prefix("timeout:") {
                (-1i64, if rest.is_empty() { "timed out".to_string() } else { rest.to_string() })
            } else if let Some(rest) = kind.strip_prefix("spawn:") {
                (-1i64, rest.to_string())
            } else {
                (-1i64, kind.clone())
            };
            (
                pl_pretty_json(&serde_json::json!({
                    "ok": false,
                    "exitCode": exit_code,
                    "durationMs": duration_ms,
                    "error": error_text,
                })),
                false,
            )
        }
    }
}

pub(crate) fn execute_plugin_diff(req: &TurnRequest, args: &Value) -> (String, bool) {
    let id = rm_arg_string(args, "id");
    let Some(resolved) = pl_resolve_plugin(&req.workspace, &id) else {
        return (
            pl_compact_json(&serde_json::json!({"ok": false, "error": "plugin not found"})),
            false,
        );
    };
    let source = pl_read_entry(&resolved.manifest);
    let content = source.as_ref().map(|s| s.1.clone()).unwrap_or_default();
    let has_source = source.is_some();
    let detected_spawn = has_source && pl_content_matches(r"child_process", &content);
    let detected_net = has_source
        && pl_content_matches(r"(?:\bfetch\s*\(|[^.\w]https?\.request|net\.connect)", &content);
    let detected_fs = has_source
        && pl_content_matches(
            r"(?:writeFileSync|appendFileSync|mkdirSync|rmSync|unlinkSync|renameSync)",
            &content,
        );
    (
        pl_pretty_json(&serde_json::json!({
            "ok": true,
            "id": resolved.manifest.id,
            "staged": resolved.staged,
            "declaredPermissions": pl_permissions_json(&resolved.manifest.permissions),
            "detectedNeeds": {
                "spawnsChildProcess": detected_spawn,
                "networkAccess": detected_net,
                "filesystemWrites": detected_fs,
            },
            "gaps": {
                "exec": detected_spawn && resolved.manifest.permissions.exec.is_empty(),
                "net": detected_net && !resolved.manifest.permissions.net,
                "fsWrite": detected_fs && resolved.manifest.permissions.fs_write.is_empty(),
            },
            "promptSlots": resolved.manifest.prompts.iter().map(|p| serde_json::json!({
                "slot": p.slot,
                "id": p.id,
                "priority": p.priority,
                "budgetTokens": p.budget_tokens,
            })).collect::<Vec<_>>(),
        })),
        false,
    )
}

fn pl_active_marker_path(workspace: &str) -> String {
    format!("{}/plugins/.active.json", workspace.trim_end_matches('/'))
}

/// Workspace keys that may name the same project in `activeHooks`.
/// The TS host keyed by `process.cwd()` (backslash form on Windows); the Rust
/// host receives a normalized workspace path. Both forms must resolve to the
/// same activation list.
pub(crate) fn pl_workspace_keys(workspace: &str) -> Vec<String> {
    let trimmed = workspace.trim_end_matches('/');
    let mut keys = vec![trimmed.to_string()];
    let forward = trimmed.replace('\\', "/");
    if !keys.contains(&forward) {
        keys.push(forward.clone());
    }
    let back = forward.replace('/', "\\");
    if !keys.contains(&back) {
        keys.push(back);
    }
    keys
}

fn pl_string_array(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default()
}

/// Activation state for one workspace. `None` means "no explicit list has ever
/// been written", which the loader reads as "every non-quarantined plugin is
/// active" (the TS `activeHooks === null` rule).
pub(crate) fn pl_active_state(workspace: &str) -> Option<Vec<String>> {
    let config = load_model_config_json();
    if let Some(hooks) = config.get("activeHooks").and_then(|v| v.as_object()) {
        let keys = pl_workspace_keys(workspace);
        for key in &keys {
            if let Some(list) = hooks.get(key) {
                return Some(pl_string_array(Some(list)));
            }
        }
        // Fallback: compare normalized forms so a differently-cased or
        // differently-separated key still resolves.
        let norm = |s: &str| s.replace('\\', "/").trim_end_matches('/').to_lowercase();
        let target = norm(workspace);
        for (key, list) in hooks {
            if norm(key) == target {
                return Some(pl_string_array(Some(list)));
            }
        }
    }
    let marker = pl_active_marker_path(workspace);
    if !Path::new(&marker).is_file() {
        return None;
    }
    let text = std::fs::read_to_string(&marker).unwrap_or_default();
    let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    Some(pl_string_array(parsed.get("active")))
}

/// Canonical activation list for one workspace, empty when nothing is stored.
pub(crate) fn pl_active_list(workspace: &str) -> Vec<String> {
    pl_active_state(workspace).unwrap_or_default()
}

fn pl_write_model_config(config: &Value) -> bool {
    let dir = std::path::PathBuf::from(current_config().config_dir);
    let target = dir.join("model-config.json");
    if std::fs::read_to_string(&target).is_ok() {
        let _ = std::fs::copy(&target, dir.join("model-config.json.bak"));
    }
    let tmp = dir.join(format!(
        ".model-config.json.{}.tmp",
        std::process::id()
    ));
    let text = serde_json::to_string_pretty(config).unwrap_or_default();
    if std::fs::write(&tmp, text).is_err() {
        return false;
    }
    std::fs::rename(&tmp, &target).is_ok()
}

/// Persist one workspace activation list. Canonical target is
/// `model-config.json → activeHooks`; while the TS fallback can still serve a
/// turn the legacy `.active.json` marker is dual-written too.
pub(crate) fn pl_save_active_list(workspace: &str, active: &[String]) -> bool {
    let mut config = load_model_config_json();
    if !config.is_object() {
        config = serde_json::json!({});
    }
    let hooks = config
        .as_object_mut()
        .unwrap()
        .entry("activeHooks".to_string())
        .or_insert_with(|| serde_json::json!({}));
    if !hooks.is_object() {
        *hooks = serde_json::json!({});
    }
    let value = serde_json::json!(active);
    for key in pl_workspace_keys(workspace) {
        hooks
            .as_object_mut()
            .unwrap()
            .insert(key, value.clone());
    }
    let config_ok = pl_write_model_config(&config);
    let marker = pl_active_marker_path(workspace);
    if let Some(parent) = Path::new(&marker).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let marker_ok = std::fs::write(
        &marker,
        format!(
            "{}\n",
            serde_json::to_string_pretty(&serde_json::json!({"active": active})).unwrap_or_default()
        ),
    )
    .is_ok();
    config_ok && marker_ok
}

pub(crate) fn execute_plugin_enable(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let id = rm_arg_string(args, "id");
    let Some(resolved) = pl_resolve_plugin(&req.workspace, &id) else {
        return (
            pl_compact_json(&serde_json::json!({"ok": false, "error": "plugin not found"})),
            false,
        );
    };
    let manifest = &resolved.manifest;
    let (static_errors, _static_warnings) = pl_analyze_entry(manifest);
    let expected_trust = pl_resolve_trust(manifest);
    let mut security_findings = pl_provenance_findings(manifest);
    security_findings.extend(pl_operator_findings(manifest));
    let provenance_errors: Vec<String> = if pl_read_provenance(&resolved.dir).is_some()
        || pl_trust_override(&manifest.id).is_some()
    {
        Vec::new()
    } else {
        vec![format!(
            "provenance_required: project-scope plugin \"{}\" has no signed .provenance.json record; re-scaffold it with plugin_scaffold or grant operator trust via plugins.trust.{}",
            manifest.id, manifest.id
        )]
    };
    let (policy_errors, _policy_warnings) = pl_validate_trust_policy(manifest, &expected_trust);
    let mut errors: Vec<String> = resolved
        .issues
        .iter()
        .filter(|i| i.severity == "error")
        .map(|i| format!("{}: {}", i.code, i.message))
        .collect();
    errors.extend(static_errors);
    errors.extend(
        security_findings
            .iter()
            .map(|i| format!("{}: {}", i.code, i.message)),
    );
    errors.extend(policy_errors);
    errors.extend(provenance_errors.clone());
    if !errors.is_empty() {
        let only_provenance = !provenance_errors.is_empty()
            && errors.len() == provenance_errors.len();
        return (
            pl_pretty_json(&serde_json::json!({
                "ok": false,
                "error": if only_provenance {
                    "plugin provenance is required before activation"
                } else {
                    "plugin has validation errors; fix them before activation"
                },
                "id": manifest.id,
                "errors": errors,
            })),
            false,
        );
    }
    let confirmed = session_granted(&req.session_id)
        || yolo_mode() == "full"
        || yolo_mode() == "scoped"
        || ask_permission(req, tc, args, description, false);
    if !confirmed {
        return ("Permission denied by user".to_string(), true);
    }
    let mut active_list = pl_active_list(&req.workspace);
    let already_active = !resolved.staged
        && active_list.iter().any(|d| d == &manifest.dir_name);
    let mut promoted_dir = format!("plugins/{}", manifest.id);
    let mut effective_dir = resolved.dir.clone();
    if resolved.staged {
        let target = format!(
            "{}/plugins/{}",
            req.workspace.trim_end_matches('/'),
            manifest.id
        );
        if Path::new(&target).exists() {
            return (
                pl_pretty_json(&serde_json::json!({
                    "ok": false,
                    "error": format!("plugins/{} already exists", manifest.id),
                })),
                false,
            );
        }
        match std::fs::rename(&resolved.dir, &target) {
            Ok(()) => {
                effective_dir = target.clone();
                promoted_dir = format!("plugins/{}", manifest.id);
            }
            Err(e) => {
                return (
                    pl_pretty_json(&serde_json::json!({
                        "ok": false,
                        "error": format!("promotion failed: {}", e),
                    })),
                    false,
                );
            }
        }
    }
    let _ = &effective_dir;
    if !already_active && !active_list.iter().any(|d| d == &manifest.dir_name) {
        active_list.push(manifest.dir_name.clone());
    }
    let persisted = pl_save_active_list(&req.workspace, &active_list);
    // Promote + activation must be callable in the same session: drop the cached
    // registry so the next tool schema request re-reads the manifests.
    crate::plugin_host::invalidate();
    let registry = crate::plugin_host::loaded(&req.workspace);
    let runtime_loaded = registry.tools.iter().any(|e| e.plugin_id == manifest.id)
        || registry.commands.iter().any(|e| e.plugin_id == manifest.id)
        || registry.events.iter().any(|e| e.plugin_id == manifest.id)
        || registry.prompts.iter().any(|e| e.plugin_id == manifest.id);
    let tools: Vec<String> = manifest.tools.iter().map(|t| t.name.clone()).collect();
    let next: Vec<String> = if !tools.is_empty() {
        vec![
            format!(
                "describe_tool(names:{}) if the schema is not exposed yet",
                serde_json::to_string(&tools).unwrap_or_default()
            ),
            format!("call {}", tools[0]),
            format!("/plugin logs {} for first-run output", manifest.id),
        ]
    } else {
        vec![format!("/plugin info {}", manifest.id)]
    };
    (
        pl_pretty_json(&serde_json::json!({
            "ok": true,
            "id": manifest.id,
            "dir": promoted_dir,
            "promoted": resolved.staged,
            "alreadyActive": already_active,
            "active": true,
            "statePersisted": persisted,
            "trust": expected_trust,
            "permissions": pl_summarize_permissions(manifest),
            "tools": tools,
            "reloaded": runtime_loaded,
            "reason": if runtime_loaded { serde_json::Value::Null } else { serde_json::json!("runtime_not_wired") },
            "next": next,
            "note": "Activation is per project and reversible with /plugin disable <id>.",
        })),
        false,
    )
}
