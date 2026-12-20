// Selfdev family: lesson store, injection block, review/synthesize
// executors and feedback reads (TS slices 25+ port).
use std::path::Path;
use std::sync::OnceLock;

use serde_json::Value;

use crate::pdf_tools::{pdf_within, strip_extended_prefix};
use crate::team_tools::{team_arg_i64, team_arg_string, team_arg_string_array};
use crate::host::{
    current_config, load_model_config_json, new_uuid, now_ms_i64, open_rw, path_last_segment,
    resolve_path,
    rand_hex, redact_memory_secrets_cap, slash_norm_path, TurnRequest,
};

pub(crate) fn selfdev_injection_block(workspace: &str, session_id: &str) -> String {
    let cfg = selfdev_config_full();
    if !cfg.0 || !cfg.1 {
        return String::new();
    }
    let Ok(path) = selfdev_store_path() else {
        return String::new();
    };
    let Ok(data) = selfdev_read_store(&path) else {
        return String::new();
    };
    let mut lessons: Vec<Value> = data
        .get("lessons")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|l| {
                    l.get("workspace").and_then(|v| v.as_str()) == Some(workspace)
                        && l.get("status").and_then(|v| v.as_str()) == Some("active")
                        && selfdev_is_valid_lesson(l)
                })
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    lessons.sort_by(|a, b| {
        let key = |l: &Value| -> i64 {
            l.get("approvedAt")
                .and_then(|v| v.as_i64())
                .or_else(|| l.get("updatedAt").and_then(|v| v.as_i64()))
                .unwrap_or(0)
        };
        key(b).cmp(&key(a))
    });
    lessons.truncate(5);
    if lessons.is_empty() {
        return String::new();
    }
    selfdev_record_injected(workspace, session_id, &lessons);
    let mut lines: Vec<String> = vec![
        "=== WORKSPACE OPERATIONAL LESSONS ===".to_string(),
        "The following advisory lessons were previously verified and approved for this workspace:"
            .to_string(),
    ];
    for lesson in &lessons {
        let stmt = lesson
            .get("statement")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let shown = if stmt.chars().count() > 280 {
            format!("{}...", stmt.chars().take(277).collect::<String>())
        } else {
            stmt.to_string()
        };
        lines.push(format!("- {}", shown));
    }
    lines.push(
        "Use these operational lessons as helpful context to avoid previously encountered issues."
            .to_string(),
    );
    lines.push("=====================================".to_string());
    lines.join("\n")
}

const SELFDEV_FEEDBACK_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS selfdev_feedback (
  workspace TEXT NOT NULL, session_id TEXT NOT NULL, lesson_id TEXT NOT NULL,
  version INTEGER NOT NULL, metric TEXT NOT NULL, ts INTEGER NOT NULL,
  PRIMARY KEY (workspace, session_id, lesson_id, version, metric)
);
CREATE INDEX IF NOT EXISTS idx_selfdev_feedback_lesson ON selfdev_feedback(workspace, lesson_id);
";

fn selfdev_record_injected(workspace: &str, session_id: &str, lessons: &[Value]) {
    if workspace.trim().is_empty()
        || workspace.chars().count() > 200
        || session_id.trim().is_empty()
        || session_id.chars().count() > 200
    {
        return;
    }
    let Ok(conn) = open_rw() else {
        return;
    };
    let _ = conn.execute_batch(SELFDEV_FEEDBACK_SCHEMA);
    let now = now_ms_i64();
    for lesson in lessons {
        let Some(id) = lesson.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        if id.trim().is_empty() || id.chars().count() > 200 {
            continue;
        }
        let Some(version) = lesson
            .get("version")
            .and_then(|v| v.as_i64())
            .filter(|v| *v >= 1)
        else {
            continue;
        };
        let _ = conn.execute(
            "INSERT OR IGNORE INTO selfdev_feedback (workspace, session_id, lesson_id, version, metric, ts) VALUES (?1,?2,?3,?4,'injected',?5)",
            rusqlite::params![workspace, session_id, id, version, now],
        );
    }
}

const SELFDEV_CONFIG_VERSION: i64 = 1;

/// Port of TS `src/core/selfdev/settings.ts:migratePersistedSelfDevConfig`.
/// Returns `(migrated_config, needs_persist)`.
fn migrate_persisted_selfdev_config(raw: Option<&Value>) -> (Value, bool) {
    if let Some(obj) = raw.and_then(|v| v.as_object()) {
        if obj
            .get("configVersion")
            .and_then(|v| v.as_i64())
            .map(|ver| ver >= SELFDEV_CONFIG_VERSION)
            .unwrap_or(false)
        {
            return (Value::Object(obj.clone()), false);
        }
        let explicit_opt_out = obj.get("userOptOut").and_then(|v| v.as_bool()) == Some(true);
        let has_valid_legacy_enabled = match obj.get("enabled") {
            None => true,
            Some(Value::Bool(_)) => true,
            Some(_) => false,
        };
        let enabled = if explicit_opt_out {
            false
        } else {
            has_valid_legacy_enabled
        };
        let mut next = obj.clone();
        next.insert("enabled".to_string(), Value::Bool(enabled));
        next.insert("userOptOut".to_string(), Value::Bool(explicit_opt_out));
        next.insert(
            "configVersion".to_string(),
            Value::Number(SELFDEV_CONFIG_VERSION.into()),
        );
        return (Value::Object(next), true);
    }
    let enabled = raw.is_none();
    (
        serde_json::json!({
            "enabled": enabled,
            "userOptOut": false,
            "configVersion": SELFDEV_CONFIG_VERSION,
        }),
        true,
    )
}

fn selfdev_config_full() -> (bool, bool, Option<String>) {
    let mut raw = load_model_config_json();
    let existing = raw.get("settings").and_then(|x| x.get("selfdev")).cloned();
    let (s, needs_persist) = migrate_persisted_selfdev_config(existing.as_ref());
    if needs_persist && raw.is_object() {
        let cfg_dir = crate::host::current_config().config_dir;
        if !cfg_dir.is_empty() && Path::new(&cfg_dir).exists() {
            if raw.get("settings").map(|v| !v.is_object()).unwrap_or(true) {
                raw["settings"] = serde_json::json!({});
            }
            raw["settings"]["selfdev"] = s.clone();
            let _ = crate::mcp_tools::save_model_config_json(&raw);
        }
    }
    if !s.is_object() {
        return (false, true, None);
    }
    let mut enabled = true;
    let mut injection = true;
    let mut invalid = false;
    for key in [
        "enabled",
        "collectionEnabled",
        "injectionEnabled",
        "redactSecrets",
        "requireKnownEvidence",
        "userOptOut",
    ] {
        match s.get(key) {
            None => {}
            Some(Value::Bool(b)) => {
                if key == "enabled" {
                    enabled = *b;
                }
                if key == "injectionEnabled" {
                    injection = *b;
                }
                if key == "userOptOut" && *b {
                    enabled = false;
                }
            }
            Some(_) => invalid = true,
        }
    }
    if invalid {
        enabled = false;
    }
    let store_path = s
        .get("storePath")
        .and_then(|v| v.as_str())
        .filter(|p| !p.trim().is_empty() && p.chars().count() <= 4096)
        .map(|p| p.to_string());
    (enabled, injection, store_path)
}

pub(crate) struct SelfDevCfg {
    pub(crate) enabled: bool,
    pub(crate) store_path: Option<String>,
}

pub(crate) fn selfdev_config() -> SelfDevCfg {
    let (enabled, _injection, store_path) = selfdev_config_full();
    SelfDevCfg {
        enabled,
        store_path,
    }
}

fn selfdev_store_path() -> Result<String, String> {
    let cfg = selfdev_config();
    let path = match cfg.store_path {
        Some(p) => p,
        None => Path::new(&current_config().config_dir)
            .join("selfdev.json")
            .to_string_lossy()
            .replace('\\', "/"),
    };
    if !Path::new(&path).is_absolute() {
        return Err("storePath must be absolute".to_string());
    }
    Ok(path)
}

fn selfdev_empty_store() -> Value {
    serde_json::json!({
        "schemaVersion": 1,
        "updatedAt": 0,
        "lessons": [],
        "reviewDecisions": [],
    })
}

fn selfdev_read_store(path: &str) -> Result<Value, String> {
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(selfdev_empty_store())
        }
        Err(e) => return Err(e.to_string()),
    };
    if meta.len() > 16 * 1024 * 1024 {
        return Err("Store file too large".to_string());
    }
    let content = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    if content.trim().is_empty() {
        return Ok(selfdev_empty_store());
    }
    let parsed: Value = serde_json::from_str(&content).map_err(|e| e.to_string())?;
    match parsed.get("lessons") {
        Some(Value::Array(_)) => {}
        _ => return Err("Invalid store structure".to_string()),
    }
    if let Some(rd) = parsed.get("reviewDecisions") {
        if !rd.is_array() {
            return Err("Invalid review audit data".to_string());
        }
    }
    Ok(parsed)
}

fn selfdev_mutate<F>(path: &str, mutator: F) -> Result<Value, String>
where
    F: FnOnce(&mut Value) -> Result<Value, String>,
{
    let lock_path = format!("{path}.lock");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    let mut acquired = false;
    while std::time::Instant::now() < deadline {
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock_path)
        {
            Ok(_) => {
                acquired = true;
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    if !acquired {
        return Err("Could not acquire store lock".to_string());
    }
    let run = (|| -> Result<Value, String> {
        let mut data = selfdev_read_store(path)?;
        let result = mutator(&mut data)?;
        let result_time = result
            .get("updatedAt")
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        let prev_updated = data
            .get("updatedAt")
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        let new_updated = now_ms_i64().max(prev_updated).max(result_time);
        if let Value::Object(map) = &mut data {
            map.insert("updatedAt".to_string(), Value::Number(new_updated.into()));
        }
        let temp_path = format!("{path}.{}.tmp", rand_hex(16));
        let write_result = (|| -> Result<(), String> {
            let mut file = std::fs::File::create(&temp_path)
                .map_err(|e| e.to_string())?;
            use std::io::Write as _;
            file.write_all(
                serde_json::to_string_pretty(&data)
                    .unwrap_or_default()
                    .as_bytes(),
            )
            .map_err(|e| e.to_string())?;
            file.sync_all().map_err(|e| e.to_string())?;
            drop(file);
            std::fs::rename(&temp_path, path).map_err(|e| e.to_string())?;
            Ok(())
        })();
        if write_result.is_err() {
            let _ = std::fs::remove_file(&temp_path);
        }
        write_result?;
        Ok(result)
    })();
    let _ = std::fs::remove_file(&lock_path);
    run
}

fn selfdev_is_valid_lesson(v: &Value) -> bool {
    let text_ok = |val: Option<&Value>, max: usize| -> bool {
        match val {
            Some(Value::String(s)) => {
                !s.trim().is_empty() && s.chars().count() <= max
            }
            _ => false,
        }
    };
    let ts_ok = |val: Option<&Value>| -> Option<i64> {
        match val {
            Some(Value::Number(n)) => n.as_i64().filter(|x| *x >= 0),
            _ => None,
        }
    };
    let strings_ok = |val: Option<&Value>, max_items: usize, max_len: usize| -> bool {
        match val {
            Some(Value::Array(items)) => {
                items.len() <= max_items
                    && items.iter().all(|i| text_ok(Some(i), max_len))
                    && {
                        let mut seen: Vec<String> = Vec::new();
                        let mut dup = false;
                        for i in items {
                            if let Value::String(s) = i {
                                if seen.contains(s) {
                                    dup = true;
                                }
                                seen.push(s.clone());
                            }
                        }
                        !dup
                    }
            }
            _ => false,
        }
    };
    if !v.is_object() {
        return false;
    }
    if !text_ok(v.get("id"), 200) {
        return false;
    }
    let Some(version) = ts_ok(v.get("version")) else {
        return false;
    };
    if version < 1 {
        return false;
    }
    let status = v.get("status").and_then(|x| x.as_str()).unwrap_or("");
    if !matches!(status, "candidate" | "active" | "retired") {
        return false;
    }
    if !text_ok(v.get("workspace"), 200) {
        return false;
    }
    if !text_ok(v.get("statement"), 2000) {
        return false;
    }
    if v.get("rationale").is_some() && !text_ok(v.get("rationale"), 4000) {
        return false;
    }
    if !strings_ok(v.get("evidenceIds"), 20, 200) {
        return false;
    }
    if v.get("evidenceIds").and_then(|x| x.as_array()).map(|a| a.len()) != Some(
        v.get("evidenceIds")
            .and_then(|x| x.as_array())
            .map(|a| a.len())
            .unwrap_or(0),
    ) {
        return false;
    }
    if v.get("evidenceIds").and_then(|x| x.as_array()).map(|a| a.is_empty()) == Some(true) {
        return false;
    }
    if !strings_ok(v.get("tags"), 20, 64) {
        return false;
    }
    let (Some(created), Some(updated)) = (ts_ok(v.get("createdAt")), ts_ok(v.get("updatedAt")))
    else {
        return false;
    };
    if updated < created {
        return false;
    }
    let has_approval = v.get("approvedBy").is_some() || v.get("approvedAt").is_some();
    if has_approval {
        if !text_ok(v.get("approvedBy"), 200) {
            return false;
        }
        let Some(aa) = ts_ok(v.get("approvedAt")) else {
            return false;
        };
        if aa < created || aa > updated {
            return false;
        }
    }
    if status == "active" && !has_approval {
        return false;
    }
    if status == "candidate" && has_approval {
        return false;
    }
    if v.get("retiredReason").is_some() && !text_ok(v.get("retiredReason"), 4000) {
        return false;
    }
    if status == "retired" {
        let Some(ra) = ts_ok(v.get("retiredAt")) else {
            return false;
        };
        if ra < created || ra > updated {
            return false;
        }
        if has_approval {
            if let Some(aa) = ts_ok(v.get("approvedAt")) {
                if ra < aa {
                    return false;
                }
            }
        }
        return true;
    }
    v.get("retiredAt").is_none() && v.get("retiredReason").is_none()
}

fn review_reason_re(cell: &'static OnceLock<regex::Regex>, pattern: &str) -> &'static regex::Regex {
    cell.get_or_init(|| regex::Regex::new(pattern).expect("redactReviewReason regex"))
}

/// Port of TS `redactReviewReason` (src/core/selfdev/reviewService.ts:38-45).
/// Replacement order and marker spellings match TS exactly: private-key
/// blocks, Bearer/Basic auth, sk-/gh*/github_pat_/AKIA/xox tokens, then URLs
/// as [URL REDACTED], every other hit as [REDACTED], then trim + a
/// 500-character cap. Word boundaries use ASCII semantics like JS `\b`.
fn selfdev_redact_reason(input: &str) -> String {
    static PRIVATE_KEY: OnceLock<regex::Regex> = OnceLock::new();
    static AUTH: OnceLock<regex::Regex> = OnceLock::new();
    static TOKENS: OnceLock<regex::Regex> = OnceLock::new();
    static URL: OnceLock<regex::Regex> = OnceLock::new();
    let keyed = review_reason_re(
        &PRIVATE_KEY,
        r"-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )?PRIVATE KEY-----|$)",
    )
    .replace_all(input.trim(), "[REDACTED]")
    .into_owned();
    let authed = review_reason_re(
        &AUTH,
        r"(?i)(?-u:\b)(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=:-]+",
    )
    .replace_all(&keyed, "[REDACTED]")
    .into_owned();
    let tokened = review_reason_re(
        &TOKENS,
        r"(?-u:\b)(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AKIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{8,})(?-u:\b)",
    )
    .replace_all(&authed, "[REDACTED]")
    .into_owned();
    let urled = review_reason_re(&URL, r"(?i)https?://[^\s)\]}]+")
        .replace_all(&tokened, "[URL REDACTED]")
        .into_owned();
    urled.chars().take(500).collect()
}

#[cfg(test)]
mod review_redaction_tests {
    use super::selfdev_redact_reason;

    #[test]
    fn review_reason_uses_ts_markers_and_caps_at_500_chars() {
        let input =
            "Bearer abc.def.ghi key=sk-abcdefgh12345678 see https://example.com/secret?q=1 then";
        let out = selfdev_redact_reason(input);
        assert!(out.contains("[REDACTED]"), "{out}");
        assert!(!out.contains("[REDACTED_AUTH]"), "{out}");
        assert!(out.contains("[URL REDACTED]"), "{out}");
        assert!(!out.contains("sk-abcdefgh12345678"), "{out}");
        assert!(!out.contains("https://"), "{out}");

        let pem = "-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----";
        assert_eq!(selfdev_redact_reason(pem), "[REDACTED]");
        assert_eq!(
            selfdev_redact_reason(&"x".repeat(600)).chars().count(),
            500
        );
    }
}

fn selfdev_append_decision(
    data: &mut Value,
    workspace: &str,
    lesson_id: &str,
    lesson_version: i64,
    action: &str,
    actor: &str,
    reason: Option<&str>,
) -> Result<(), String> {
    let actor_clean: String = {
        let a: String = actor.trim().chars().take(120).collect();
        if a.is_empty() {
            "human_reviewer".to_string()
        } else {
            a
        }
    };
    let reason_clean = reason.map(selfdev_redact_reason);
    let existing_len = data
        .get("reviewDecisions")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    if existing_len >= 500 {
        return Err(
            "Review audit limit reached; export/retention is required before more decisions."
                .to_string(),
        );
    }
    let mut decision = serde_json::Map::new();
    decision.insert(
        "workspace".to_string(),
        Value::String(workspace.to_string()),
    );
    decision.insert(
        "lessonId".to_string(),
        Value::String(lesson_id.to_string()),
    );
    decision.insert(
        "lessonVersion".to_string(),
        Value::Number(lesson_version.into()),
    );
    decision.insert(
        "action".to_string(),
        Value::String(action.to_string()),
    );
    decision.insert("actor".to_string(), Value::String(actor_clean));
    decision.insert(
        "timestamp".to_string(),
        Value::Number(now_ms_i64().into()),
    );
    if let Some(r) = reason_clean {
        if !r.is_empty() {
            decision.insert("reason".to_string(), Value::String(r));
        }
    }
    if let Value::Object(map) = data {
        match map.get_mut("reviewDecisions") {
            Some(Value::Array(arr)) => arr.push(Value::Object(decision)),
            _ => {
                map.insert(
                    "reviewDecisions".to_string(),
                    Value::Array(vec![Value::Object(decision)]),
                );
            }
        }
    }
    let event_kind = match action {
        "approve" | "approved" => "lesson_approved",
        "retire" | "retired" => "lesson_retired",
        "propose" | "proposed" => "lesson_proposed",
        _ => "review_finding",
    };
    let summary = format!("selfdev {action}: {lesson_id} (v{lesson_version})");
    let _ = selfdev_record_event(
        workspace,
        actor,
        event_kind,
        &summary,
        &[format!("{lesson_id}:v{lesson_version}")],
        &["selfdev".to_string(), action.to_string()],
        reason.map(|r| serde_json::json!({ "reason": r })),
        true,
    );
    Ok(())
}

pub(crate) const SELFDEV_EVENTS_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS selfdev_events (
  workspace TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER NOT NULL,
  session_id TEXT NOT NULL, kind TEXT NOT NULL, event_json TEXT NOT NULL,
  PRIMARY KEY (workspace, id)
);
CREATE INDEX IF NOT EXISTS selfdev_events_workspace_time ON selfdev_events(workspace, ts DESC, id DESC);
";

fn event_secret_patterns() -> &'static Vec<regex::Regex> {
    static PATTERNS: OnceLock<Vec<regex::Regex>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        let raw: [&str; 6] = [
            r"-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )?PRIVATE KEY-----|$)",
            r"(?i)(?-u:\b)(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=:-]+",
            r"(?-u:\b)(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AKIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{8,})(?-u:\b)",
            r"(?-u:\b)eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?-u:\b)",
            r#"(?i)(?-u:\b)(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization|cookie|client[_-]?secret)(?-u:\b)["']?\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;&}]+)"#,
            r"(?i)(?-u:\b)[a-z][a-z0-9+.-]*://[^\s/@:]+:[^\s/@]+@",
        ];
        raw.iter()
            .map(|p| regex::Regex::new(p).expect("event validation regex"))
            .collect()
    })
}

fn event_redact(text: &str, count: &mut u64) -> String {
    let mut out = text.to_string();
    for re in event_secret_patterns() {
        out = re
            .replace_all(&out, |_caps: &regex::Captures| {
                *count += 1;
                "[REDACTED]".to_string()
            })
            .into_owned();
    }
    out
}

fn event_text(value: &Value, max: usize) -> Option<String> {
    let s = value.as_str()?;
    if s.trim().is_empty() || s.encode_utf16().count() > max {
        return None;
    }
    if s.chars().any(|c| {
        matches!(
            c,
            '\u{0}'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{7f}'
        )
    }) {
        return None;
    }
    Some(s.to_string())
}

fn event_identity(value: &Value, max: usize) -> Option<String> {
    let result = event_text(value, max)?;
    let mut count = 0u64;
    if event_redact(&result, &mut count) != result {
        return None;
    }
    Some(result)
}

fn event_int(value: &Value, max: i64) -> Option<i64> {
    let n = value.as_i64()?;
    if n < 0 || n > max {
        return None;
    }
    Some(n)
}

fn event_string_list(
    value: Option<&Value>,
    count: usize,
    length: usize,
) -> Option<Vec<String>> {
    let Some(value) = value else {
        return Some(Vec::new());
    };
    let arr = value.as_array()?;
    if arr.len() > count {
        return None;
    }
    let mut result: Vec<String> = Vec::new();
    for item in arr {
        let text = event_text(item, length)?;
        if !result.contains(&text) {
            result.push(text);
        }
    }
    Some(result)
}

fn event_sensitive_key(key: &str) -> bool {
    let normalized: String = key
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if ["secret", "password", "passwd", "token", "apikey", "authorization", "cookie", "credential", "privatekey"]
        .iter()
        .any(|needle| normalized.contains(needle))
    {
        return true;
    }
    matches!(
        normalized.as_str(),
        "transcript"
            | "rawtranscript"
            | "messages"
            | "conversation"
            | "prompt"
            | "rawprompt"
            | "completion"
            | "stdout"
            | "stderr"
            | "rawoutput"
            | "rawinput"
            | "command"
            | "commandline"
            | "input"
            | "output"
            | "body"
            | "content"
    )
}

fn event_walk(
    value: &Value,
    depth: usize,
    nodes: &mut usize,
    budget: &mut usize,
    count: &mut u64,
) -> Option<Value> {
    *nodes += 1;
    if *nodes > 2048 || depth > 8 {
        return None;
    }
    match value {
        Value::Null | Value::Bool(_) => {
            *budget += 5;
            if *budget > 16384 {
                return None;
            }
            Some(value.clone())
        }
        Value::Number(n) => {
            *budget += n.to_string().len() + 1;
            if *budget > 16384 {
                return None;
            }
            Some(value.clone())
        }
        Value::String(s) => {
            *budget += s.encode_utf16().count() + 2;
            if *budget > 16384 {
                return None;
            }
            Some(Value::String(event_redact(s, count)))
        }
        Value::Array(arr) => {
            if arr.len() > 2048 {
                return None;
            }
            *budget += 2;
            if *budget > 16384 {
                return None;
            }
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                *budget += 1;
                if *budget > 16384 {
                    return None;
                }
                out.push(event_walk(item, depth + 1, nodes, budget, count)?);
            }
            Some(Value::Array(out))
        }
        Value::Object(obj) => {
            *budget += 2;
            if *budget > 16384 {
                return None;
            }
            let mut clean = serde_json::Map::new();
            for (key, child) in obj {
                *budget += key.encode_utf16().count() + 4;
                if *budget > 16384 {
                    return None;
                }
                let sanitized = event_walk(child, depth + 1, nodes, budget, count)?;
                let clean_key = event_redact(key, count);
                if clean.contains_key(&clean_key) {
                    return None;
                }
                let out = if event_sensitive_key(key) {
                    *count += 1;
                    Value::String("[REDACTED]".to_string())
                } else {
                    sanitized
                };
                clean.insert(clean_key, out);
            }
            Some(Value::Object(clean))
        }
    }
}

/// TS `SelfDevEventStore.decode` / `validateEvent` port for stored evidence.
fn selfdev_decode_event(parsed: Value, workspace: &str) -> Option<Value> {
    let mut obj = parsed.as_object().cloned()?;
    let base_redactions = obj.get("redactionCount").and_then(|v| event_int(v, 9_007_199_254_740_991))?;
    obj.remove("redactionCount");
    let allowed = [
        "id", "ts", "sessionId", "workspace", "kind", "summary", "evidence", "tags", "payload",
    ];
    if obj.keys().any(|k| !allowed.contains(&k.as_str())) {
        return None;
    }
    let data = Value::Object(obj);
    let ws = event_identity(data.get("workspace")?, 200)?;
    if ws != workspace {
        return None;
    }
    let id = match data.get("id") {
        Some(v) => event_identity(v, 200)?,
        None => new_uuid(),
    };
    let session_id = event_identity(data.get("sessionId")?, 200)?;
    let ts = match data.get("ts") {
        Some(v) => event_int(v, 9_007_199_254_740_991)?,
        None => now_ms_i64(),
    };
    let kind = data.get("kind")?.as_str()?;
    let kinds = [
        "task_started",
        "task_completed",
        "task_incomplete",
        "task_failed",
        "task_aborted",
        "command_executed",
        "test_result",
        "build_result",
        "review_finding",
        "user_feedback",
        "lesson_proposed",
        "lesson_approved",
        "lesson_retired",
        "custom",
    ];
    if !kinds.contains(&kind) {
        return None;
    }
    let raw_summary = event_text(data.get("summary")?, 2000)?;
    let mut count = 0u64;
    let summary = event_redact(&raw_summary, &mut count);
    if event_text(&Value::String(summary.clone()), 2000).is_none() {
        return None;
    }
    let evidence = event_string_list(data.get("evidence"), 20, 200)?;
    let evidence: Vec<Value> = evidence
        .into_iter()
        .map(|v| Value::String(event_redact(&v, &mut count)))
        .collect();
    let evidence = event_string_list(Some(&Value::Array(evidence)), 20, 200)?;
    let tags = event_string_list(data.get("tags"), 20, 64)?;
    let tags: Vec<Value> = tags
        .into_iter()
        .map(|v| Value::String(event_redact(&v, &mut count)))
        .collect();
    let tags = event_string_list(Some(&Value::Array(tags)), 20, 64)?;
    let payload = match data.get("payload") {
        Some(v) if v.is_object() => {
            let mut nodes = 0usize;
            let mut budget = 0usize;
            let walked = event_walk(v, 0, &mut nodes, &mut budget, &mut count)?;
            let serialized = serde_json::to_string(&walked).ok()?;
            if serialized.encode_utf16().count() > 16384 {
                return None;
            }
            Some(walked)
        }
        Some(_) => return None,
        None => None,
    };
    let mut out = serde_json::Map::new();
    out.insert("id".into(), Value::String(id));
    out.insert("ts".into(), Value::Number(ts.into()));
    out.insert("sessionId".into(), Value::String(session_id));
    out.insert("workspace".into(), Value::String(ws));
    out.insert("kind".into(), Value::String(kind.to_string()));
    out.insert("summary".into(), Value::String(summary));
    out.insert(
        "evidence".into(),
        Value::Array(evidence.into_iter().map(Value::String).collect()),
    );
    out.insert("tags".into(), Value::Array(tags.into_iter().map(Value::String).collect()));
    if let Some(payload) = payload {
        out.insert("payload".into(), payload);
    }
    out.insert(
        "redactionCount".into(),
        Value::Number((base_redactions + count as i64).into()),
    );
    Some(Value::Object(out))
}

pub(crate) fn selfdev_event_get(workspace: &str, id: &str, enabled: bool) -> Option<Value> {
    if !enabled || id.trim().is_empty() || id.chars().count() > 200 {
        return None;
    }
    let conn = open_rw().ok()?;
    let _ = conn.execute_batch(SELFDEV_EVENTS_SCHEMA);
    let raw: Option<String> = conn
        .query_row(
            "SELECT event_json FROM selfdev_events WHERE workspace = ?1 AND id = ?2",
            rusqlite::params![workspace, id],
            |r| r.get::<_, String>(0),
        )
        .ok();
    let raw = raw?;
    if raw.chars().count() > 40000 {
        return None;
    }
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    selfdev_decode_event(parsed, workspace)
}

fn selfdev_record_event_conn(
    conn: &rusqlite::Connection,
    workspace: &str,
    session_id: &str,
    kind: &str,
    summary: &str,
    evidence: &[String],
    tags: &[String],
    payload: Option<Value>,
) -> Option<String> {
    let ts = now_ms_i64();
    let id = format!("ev_{ts}_{}", &crate::rune_natives::rand_hex(6));
    let mut raw = serde_json::json!({
        "id": id,
        "ts": ts,
        "sessionId": session_id,
        "workspace": workspace,
        "kind": kind,
        "summary": summary,
        "evidence": evidence,
        "tags": tags,
        "redactionCount": 0,
    });
    if let Some(p) = payload {
        raw["payload"] = p;
    }
    let sanitized = selfdev_decode_event(raw, workspace)?;
    let stored_id = sanitized.get("id")?.as_str()?.to_string();
    let stored_ts = sanitized.get("ts")?.as_i64()?;
    let stored_kind = sanitized.get("kind")?.as_str()?.to_string();
    let event_json = serde_json::to_string(&sanitized).ok()?;
    if event_json.chars().count() > 40000 {
        return None;
    }
    let _ = conn.execute_batch(SELFDEV_EVENTS_SCHEMA);
    conn.execute(
        "INSERT OR REPLACE INTO selfdev_events (workspace, id, ts, session_id, kind, event_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params![workspace, stored_id, stored_ts, session_id, stored_kind, event_json],
    )
    .ok()?;
    Some(stored_id)
}

/// Native event collector/writer matching TS `selfdev_events` table format.
/// Validates and secret-redacts via `selfdev_decode_event` before persisting.
#[allow(clippy::too_many_arguments)]
pub(crate) fn selfdev_record_event(
    workspace: &str,
    session_id: &str,
    kind: &str,
    summary: &str,
    evidence: &[String],
    tags: &[String],
    payload: Option<Value>,
    enabled: bool,
) -> Option<String> {
    if !enabled || workspace.trim().is_empty() || session_id.trim().is_empty() {
        return None;
    }
    let conn = open_rw().ok()?;
    selfdev_record_event_conn(&conn, workspace, session_id, kind, summary, evidence, tags, payload)
}

fn selfdev_has_evidence(workspace: &str, id: &str, enabled: bool) -> bool {
    selfdev_event_get(workspace, id, enabled).is_some()
}

fn selfdev_find_lesson<'a>(data: &'a Value, workspace: &str, id: &str) -> Option<(usize, &'a Value)> {
    data.get("lessons")
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter().enumerate().find(|(_, l)| {
                l.get("workspace").and_then(|v| v.as_str()) == Some(workspace)
                    && l.get("id").and_then(|v| v.as_str()) == Some(id)
            })
        })
}

fn selfdev_lesson_version(lesson: &Value) -> i64 {
    lesson.get("version").and_then(|v| v.as_i64()).unwrap_or(0)
}

pub(crate) fn execute_selfdev_review(req: &TurnRequest, args: &Value) -> (String, bool) {
    let action = team_arg_string(args, "action");
    let workspace = req.workspace.clone();
    let lesson_id = team_arg_string(args, "lessonId");
    let expected_version = team_arg_i64(args, "version");
    let enabled = selfdev_config().enabled;
    let path_result = selfdev_store_path();
    let run = (|| -> Result<String, String> {
        let path = path_result?;
        match action.as_str() {
            "list" => {
                if !enabled {
                    let status = team_arg_string(args, "status");
                    return Ok(format!(
                        "No {} lessons found for workspace: {}",
                        status, workspace
                    ));
                }
                let data = selfdev_read_store(&path)?;
                let status_filter = team_arg_string(args, "status");
                let lessons: Vec<Value> = data
                    .get("lessons")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter(|l| {
                                l.get("workspace").and_then(|v| v.as_str())
                                    == Some(workspace.as_str())
                                    && (status_filter.is_empty()
                                        || l.get("status")
                                            .and_then(|v| v.as_str())
                                            == Some(status_filter.as_str()))
                            })
                            .cloned()
                            .collect()
                    })
                    .unwrap_or_default();
                if lessons.is_empty() {
                    return Ok(format!(
                        "No {} lessons found for workspace: {}",
                        status_filter, workspace
                    ));
                }
                Ok(serde_json::to_string_pretty(&Value::Array(lessons))
                    .unwrap_or_else(|_| "[]".to_string()))
            }
            "inspect" => {
                if lesson_id.trim().is_empty() {
                    return Ok("Error: lessonId is required for inspect action".to_string());
                }
                if !enabled {
                    return Ok(format!("Lesson not found: {}", lesson_id));
                }
                let data = selfdev_read_store(&path)?;
                let Some((_, lesson)) =
                    selfdev_find_lesson(&data, &workspace, &lesson_id)
                else {
                    return Ok(format!("Lesson not found: {}", lesson_id));
                };
                let lesson_clone = lesson.clone();
                let mut result = serde_json::Map::new();
                result.insert("lesson".to_string(), lesson_clone.clone());
                let evidence_ids: Vec<String> = lesson_clone
                    .get("evidenceIds")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();
                if !evidence_ids.is_empty() {
                    let events: Vec<Value> = evidence_ids
                        .iter()
                        .filter_map(|eid| selfdev_event_get(&workspace, eid, enabled))
                        .collect();
                    result.insert("evidenceEvents".to_string(), Value::Array(events));
                }
                Ok(serde_json::to_string_pretty(&Value::Object(result))
                    .unwrap_or_else(|_| "{}".to_string()))
            }
            "approve" => {
                if lesson_id.trim().is_empty() {
                    return Ok("Error: lessonId is required for approve action".to_string());
                }
                if expected_version.is_none() {
                    return Ok(
                        "Error: version is required for approve action to verify revision"
                            .to_string(),
                    );
                }
                let expected = expected_version.unwrap();
                if !enabled {
                    return Err("Self-dev review is disabled".to_string());
                }
                let ws_ev = workspace.clone();
                let updated = selfdev_mutate(&path, |data| {
                    let Some((idx, lesson)) =
                        selfdev_find_lesson(data, &workspace, &lesson_id).map(|(i, l)| (i, l.clone()))
                    else {
                        return Err("Lesson not found".to_string());
                    };
                    let version = selfdev_lesson_version(&lesson);
                    if version != expected {
                        return Err("Lesson version conflict".to_string());
                    }
                    let status = lesson
                        .get("status")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if status != "candidate" {
                        return Err(format!(
                            "Cannot approve lesson with status: {}",
                            status
                        ));
                    }
                    let evidence_ids: Vec<String> = lesson
                        .get("evidenceIds")
                        .and_then(|v| v.as_array())
                        .map(|a| {
                            a.iter()
                                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                                .collect()
                        })
                        .unwrap_or_default();
                    if evidence_ids.is_empty()
                        || evidence_ids
                            .iter()
                            .any(|eid| !selfdev_has_evidence(&ws_ev, eid, enabled))
                    {
                        return Err(
                            "Cannot approve lesson: supporting evidence is missing or invalid"
                                .to_string(),
                        );
                    }
                    let now = now_ms_i64();
                    let mut updated = lesson.clone();
                    if let Value::Object(map) = &mut updated {
                        map.insert(
                            "status".to_string(),
                            Value::String("active".to_string()),
                        );
                        map.insert(
                            "version".to_string(),
                            Value::Number((version + 1).into()),
                        );
                        map.insert(
                            "approvedBy".to_string(),
                            Value::String("human_reviewer".to_string()),
                        );
                        map.insert(
                            "approvedAt".to_string(),
                            Value::Number(now.into()),
                        );
                        let cur_updated = lesson
                            .get("updatedAt")
                            .and_then(|v| v.as_i64())
                            .unwrap_or(0);
                        map.insert(
                            "updatedAt".to_string(),
                            Value::Number(now.max(cur_updated).into()),
                        );
                    }
                    if !selfdev_is_valid_lesson(&updated) {
                        return Err("Invalid lesson after approval".to_string());
                    }
                    if let Some(Value::Array(arr)) = data.get_mut("lessons") {
                        arr[idx] = updated.clone();
                    }
                    selfdev_append_decision(
                        data,
                        &workspace,
                        &lesson_id,
                        version,
                        "approved",
                        "human_reviewer",
                        Some("Approved after evidence review."),
                    )?;
                    Ok(updated)
                })?;
                let new_version = selfdev_lesson_version(&updated);
                Ok(format!(
                    "Successfully approved lesson {} (new version {}, status: active)",
                    lesson_id, new_version
                ))
            }
            "reject" => {
                if lesson_id.trim().is_empty() {
                    return Ok("Error: lessonId is required for reject action".to_string());
                }
                if expected_version.is_none() {
                    return Ok(
                        "Error: version is required for reject action to verify revision"
                            .to_string(),
                    );
                }
                let expected = expected_version.unwrap();
                if !enabled {
                    return Err("Self-dev review is disabled".to_string());
                }
                let reason = {
                    let r = team_arg_string(args, "reason");
                    if r.is_empty() {
                        "rejected_by_user".to_string()
                    } else {
                        r
                    }
                };
                selfdev_mutate(&path, |data| {
                    let Some((idx, lesson)) =
                        selfdev_find_lesson(data, &workspace, &lesson_id).map(|(i, l)| (i, l.clone()))
                    else {
                        return Err("Lesson not found".to_string());
                    };
                    let version = selfdev_lesson_version(&lesson);
                    if version != expected {
                        return Err("Lesson version conflict".to_string());
                    }
                    let status = lesson
                        .get("status")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if status != "candidate" {
                        return Err(format!(
                            "Cannot reject non-candidate lesson: {}",
                            status
                        ));
                    }
                    selfdev_append_decision(
                        data,
                        &workspace,
                        &lesson_id,
                        version,
                        "rejected",
                        "human_reviewer",
                        Some(&reason),
                    )?;
                    if let Some(Value::Array(arr)) = data.get_mut("lessons") {
                        arr.remove(idx);
                    }
                    Ok(lesson)
                })?;
                Ok(format!(
                    "Successfully rejected and deleted candidate lesson {}",
                    lesson_id
                ))
            }
            "retire" => {
                if lesson_id.trim().is_empty() {
                    return Ok("Error: lessonId is required for retire action".to_string());
                }
                if expected_version.is_none() {
                    return Ok(
                        "Error: version is required for retire action to verify revision"
                            .to_string(),
                    );
                }
                let reason = team_arg_string(args, "reason");
                if reason.trim().is_empty() {
                    return Ok(
                        "Error: reason is required when retiring an active lesson".to_string(),
                    );
                }
                let expected = expected_version.unwrap();
                if !enabled {
                    return Err("Self-dev review is disabled".to_string());
                }
                let updated = selfdev_mutate(&path, |data| {
                    let Some((idx, lesson)) =
                        selfdev_find_lesson(data, &workspace, &lesson_id).map(|(i, l)| (i, l.clone()))
                    else {
                        return Err("Lesson not found".to_string());
                    };
                    let version = selfdev_lesson_version(&lesson);
                    if version != expected {
                        return Err("Lesson version conflict".to_string());
                    }
                    let status = lesson
                        .get("status")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if status != "active" {
                        return Err(format!(
                            "Cannot retire lesson with status: {}",
                            status
                        ));
                    }
                    let now = now_ms_i64();
                    let mut updated = lesson.clone();
                    if let Value::Object(map) = &mut updated {
                        map.insert(
                            "status".to_string(),
                            Value::String("retired".to_string()),
                        );
                        map.insert(
                            "version".to_string(),
                            Value::Number((version + 1).into()),
                        );
                        map.insert(
                            "retiredAt".to_string(),
                            Value::Number(now.into()),
                        );
                        map.insert(
                            "retiredReason".to_string(),
                            Value::String(
                                selfdev_redact_reason(&reason)
                                    .chars()
                                    .take(4000)
                                    .collect(),
                            ),
                        );
                        let cur_updated = lesson
                            .get("updatedAt")
                            .and_then(|v| v.as_i64())
                            .unwrap_or(0);
                        map.insert(
                            "updatedAt".to_string(),
                            Value::Number(now.max(cur_updated).into()),
                        );
                    }
                    if !selfdev_is_valid_lesson(&updated) {
                        return Err("Invalid lesson after retirement".to_string());
                    }
                    if let Some(Value::Array(arr)) = data.get_mut("lessons") {
                        arr[idx] = updated.clone();
                    }
                    selfdev_append_decision(
                        data,
                        &workspace,
                        &lesson_id,
                        version,
                        "retired",
                        "human_reviewer",
                        Some(&reason),
                    )?;
                    Ok(updated)
                })?;
                let retired_reason = updated
                    .get("retiredReason")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                Ok(format!(
                    "Successfully retired lesson {} (status: retired, reason: {})",
                    lesson_id, retired_reason
                ))
            }
            "edit" => {
                if lesson_id.trim().is_empty() {
                    return Ok("Error: lessonId is required for edit action".to_string());
                }
                if expected_version.is_none() {
                    return Ok(
                        "Error: version is required for edit action to verify revision".to_string(),
                    );
                }
                let expected = expected_version.unwrap();
                if !enabled {
                    return Err("Self-dev review is disabled".to_string());
                }
                let patch_statement = match args.get("statement") {
                    Some(Value::String(s)) => Some(s.clone()),
                    _ => None,
                };
                let patch_rationale = match args.get("rationale") {
                    Some(Value::String(s)) => Some(s.clone()),
                    _ => None,
                };
                let patch_tags = team_arg_string_array(args, "tags");
                let updated = selfdev_mutate(&path, |data| {
                    let Some((idx, lesson)) =
                        selfdev_find_lesson(data, &workspace, &lesson_id).map(|(i, l)| (i, l.clone()))
                    else {
                        return Err("Lesson not found".to_string());
                    };
                    let version = selfdev_lesson_version(&lesson);
                    if version != expected {
                        return Err("Lesson version conflict".to_string());
                    }
                    if lesson.get("status").and_then(|v| v.as_str()) == Some("retired") {
                        return Err("Cannot edit a retired lesson".to_string());
                    }
                    let next_statement = match &patch_statement {
                        Some(s) => s.trim().to_string(),
                        None => lesson
                            .get("statement")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                    };
                    let next_rationale: Option<String> = match &patch_rationale {
                        Some(s) => Some(s.trim().to_string()),
                        None => lesson
                            .get("rationale")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string()),
                    };
                    let next_tags: Vec<String> = match &patch_tags {
                        Some(t) => t.clone(),
                        None => lesson
                            .get("tags")
                            .and_then(|v| v.as_array())
                            .map(|a| {
                                a.iter()
                                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                                    .collect()
                            })
                            .unwrap_or_default(),
                    };
                    let now = now_ms_i64();
                    let mut updated = serde_json::Map::new();
                    updated.insert(
                        "id".to_string(),
                        lesson.get("id").cloned().unwrap_or(Value::Null),
                    );
                    updated.insert(
                        "workspace".to_string(),
                        lesson
                            .get("workspace")
                            .cloned()
                            .unwrap_or(Value::Null),
                    );
                    updated.insert(
                        "statement".to_string(),
                        Value::String(next_statement),
                    );
                    if let Some(r) = next_rationale {
                        updated.insert("rationale".to_string(), Value::String(r));
                    }
                    updated.insert(
                        "evidenceIds".to_string(),
                        lesson
                            .get("evidenceIds")
                            .cloned()
                            .unwrap_or(Value::Array(Vec::new())),
                    );
                    updated.insert(
                        "tags".to_string(),
                        Value::Array(next_tags.into_iter().map(Value::String).collect()),
                    );
                    updated.insert(
                        "version".to_string(),
                        Value::Number((version + 1).into()),
                    );
                    updated.insert(
                        "status".to_string(),
                        Value::String("candidate".to_string()),
                    );
                    updated.insert(
                        "createdAt".to_string(),
                        lesson.get("createdAt").cloned().unwrap_or(Value::Null),
                    );
                    let cur_updated = lesson
                        .get("updatedAt")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                    updated.insert(
                        "updatedAt".to_string(),
                        Value::Number(now.max(cur_updated).into()),
                    );
                    let updated_value = Value::Object(updated);
                    if !selfdev_is_valid_lesson(&updated_value) {
                        return Err("Invalid lesson after edit".to_string());
                    }
                    if let Some(Value::Array(arr)) = data.get_mut("lessons") {
                        arr[idx] = updated_value.clone();
                    }
                    selfdev_append_decision(
                        data,
                        &workspace,
                        &lesson_id,
                        version,
                        "edited",
                        "human_reviewer",
                        Some("Lesson edited; any previous approval was cleared."),
                    )?;
                    Ok(updated_value)
                })?;
                let new_version = selfdev_lesson_version(&updated);
                Ok(format!(
                    "Successfully updated lesson {} (version {}, demoted to candidate for re-review)",
                    lesson_id, new_version
                ))
            }
            _ => Ok(format!("Unknown review action: {}", action)),
        }
    })();
    match run {
        Ok(text) => (text, false),
        Err(e) => (format!("Self-dev review error: {}", e), false),
    }
}

fn skill_redact_text(input: &str) -> (String, usize) {
    let base = redact_memory_secrets_cap(input, 12000);
    let mut count = 0usize;
    let mut out = base.clone();
    for marker in [
        "[REDACTED_PRIVATE_KEY]",
        "[REDACTED_AUTH]",
        "[REDACTED_JWT]",
        "[REDACTED_CONNECTION_STRING]",
        "[REDACTED_COOKIE]",
    ] {
        count += out.matches(marker).count();
        out = out.replace(marker, "[REDACTED]");
    }
    count += out.matches("[REDACTED]").count().saturating_sub(count);
    (out, count)
}

pub(crate) fn skill_to_kebab(input: &str) -> String {
    let mut out = String::new();
    let mut last_dash = true;
    for ch in input.to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

fn skill_sanitize_one_line(value: &str, limit: usize) -> String {
    let mut collapsed = String::with_capacity(value.len());
    let mut last_ws = false;
    for ch in value.chars() {
        let is_ctrl = ch.is_control()
            || matches!(ch, '\u{0085}' | '\u{2028}' | '\u{2029}');
        if is_ctrl || ch.is_whitespace() {
            if !last_ws {
                collapsed.push(' ');
            }
            last_ws = true;
        } else {
            collapsed.push(ch);
            last_ws = false;
        }
    }
    let trimmed = collapsed.trim().to_string();
    // Strip leading markdown heading #'s (#{1,6}\s* repeated).
    let mut text = trimmed;
    loop {
        let stripped = text.trim_start_matches('#');
        if stripped.len() == text.len() {
            break;
        }
        text = stripped.trim_start().to_string();
        if !text.starts_with('#') {
            break;
        }
    }
    // Collapse 3+ dashes to "--".
    let mut out = String::with_capacity(text.len());
    let mut dash_run = 0usize;
    for ch in text.chars() {
        if ch == '-' {
            dash_run += 1;
            if dash_run <= 2 {
                out.push(ch);
            }
        } else {
            dash_run = 0;
            out.push(ch);
        }
    }
    out.chars().take(limit).collect()
}

fn skill_frontmatter_scalar(value: &str, limit: usize) -> String {
    let cleaned = skill_sanitize_one_line(value, limit);
    let colon_replaced: String = cleaned.chars().flat_map(|c| {
        if c == ':' {
            " - ".chars().collect::<Vec<_>>()
        } else {
            vec![c]
        }
    }).collect();
    let trimmed = colon_replaced
        .trim_start_matches(['-', '*', '•', ' '])
        .trim_start()
        .to_string();
    trimmed.chars().take(limit).collect()
}

#[allow(dead_code)]
fn skill_sanitize_body_step(value: &str, limit: usize) -> String {
    let one = skill_sanitize_one_line(value, limit);
    let mut text = one.trim_start().to_string();
    loop {
        let before = text.clone();
        // Strip leading numbering "1. " / "1) " repeatedly.
        let mut idx = 0usize;
        let bytes: Vec<char> = text.chars().collect();
        while idx < bytes.len() && bytes[idx].is_ascii_digit() {
            idx += 1;
        }
        if idx > 0 && idx < bytes.len() && (bytes[idx] == '.' || bytes[idx] == ')') {
            text = bytes[idx + 1..].iter().collect::<String>().trim_start().to_string();
            continue;
        }
        let stripped = text
            .trim_start_matches(['-', '*', '#', '•'])
            .trim_start()
            .to_string();
        if stripped == before {
            break;
        }
        text = stripped;
    }
    text.trim().to_string()
}

#[allow(dead_code)]
fn skill_sanitize_tool_name(value: &str) -> String {
    value
        .chars()
        .filter(|c| !c.is_control() && *c != '`' && *c != '\u{0085}' && *c != '\u{2028}' && *c != '\u{2029}')
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
        .take(60)
        .collect()
}

#[allow(dead_code)]
fn skill_sanitize_error_item(value: &str, limit: usize) -> String {
    skill_sanitize_body_step(&skill_sanitize_one_line(value, limit), limit)
        .trim()
        .to_string()
}

#[allow(dead_code)]
fn skill_metadata_list(values: Option<&Value>, limit: usize) -> Vec<String> {
    let Some(Value::Array(items)) = values else {
        return Vec::new();
    };
    let mut out: Vec<String> = Vec::new();
    for item in items.iter().take(limit) {
        let s = match item {
            Value::String(s) => skill_sanitize_body_step(s, 220),
            _ => continue,
        };
        if s.chars().count() >= 3 && !out.contains(&s) {
            out.push(s);
        }
    }
    out
}

fn skill_sanitize_name(value: &str) -> String {
    let normalized: String = skill_to_kebab(&value.chars().take(320).collect::<String>())
        .chars()
        .take(80)
        .collect();
    if normalized.is_empty() {
        "synthesized-skill".to_string()
    } else {
        normalized
    }
}

fn skill_sanitize_category(value: &str) -> String {
    let normalized: String = skill_to_kebab(&value.chars().take(320).collect::<String>())
        .chars()
        .take(60)
        .collect();
    if normalized.is_empty() {
        "automation".to_string()
    } else {
        normalized
    }
}

fn skill_bounded_redacted(value: &Value, limit: usize) -> Option<String> {
    let Value::String(s) = value else {
        return None;
    };
    let single_line: String = {
        let mut collapsed = String::with_capacity(s.len());
        let mut last_ws = false;
        for ch in s.chars() {
            if ch.is_control()
                || matches!(ch, '\u{0085}' | '\u{2028}' | '\u{2029}')
                || ch.is_whitespace()
            {
                if !last_ws {
                    collapsed.push(' ');
                }
                last_ws = true;
            } else {
                collapsed.push(ch);
                last_ws = false;
            }
        }
        collapsed.trim().to_string()
    };
    if single_line.is_empty() {
        return None;
    }
    let (redacted, _) = skill_redact_text(&single_line);
    let cut: String = redacted.chars().take(limit).collect();
    if cut.is_empty() {
        None
    } else {
        Some(cut)
    }
}

fn skill_sanitize_metadata(input: Option<&Value>) -> Option<Value> {
    let Some(obj) = input.filter(|v| v.is_object()) else {
        return None;
    };
    let mut meta = serde_json::Map::new();
    let clean_list = |key: &str, obj: &Value| -> Option<Vec<String>> {
        let v = obj.get(key)?;
        let items = v.as_array()?;
        let mut out: Vec<String> = Vec::new();
        for item in items.iter().take(10) {
            if let Some(s) = skill_bounded_redacted(item, 240) {
                if !out.contains(&s) {
                    out.push(s);
                }
            }
        }
        if out.is_empty() {
            None
        } else {
            Some(out)
        }
    };
    if let Some(v) = obj.get("taskId").and_then(|x| skill_bounded_redacted(x, 120)) {
        meta.insert("taskId".to_string(), Value::String(v));
    }
    if let Some(v) = obj.get("provider").and_then(|x| skill_bounded_redacted(x, 80)) {
        meta.insert("provider".to_string(), Value::String(v));
    }
    if let Some(v) = obj.get("model").and_then(|x| skill_bounded_redacted(x, 100)) {
        meta.insert("model".to_string(), Value::String(v));
    }
    if let Some(mode) = obj.get("executionMode").and_then(|v| v.as_str()) {
        if ["single", "multi", "interactive", "background", "unknown"].contains(&mode) {
            meta.insert(
                "executionMode".to_string(),
                Value::String(mode.to_string()),
            );
        }
    }
    if let Some(v) = obj.get("errorSummary").and_then(|x| skill_bounded_redacted(x, 600)) {
        meta.insert("errorSummary".to_string(), Value::String(v));
    }
    if let Some(v) = obj
        .get("recoverySummary")
        .and_then(|x| skill_bounded_redacted(x, 600))
    {
        meta.insert("recoverySummary".to_string(), Value::String(v));
    }
    for key in [
        "applicability",
        "preconditions",
        "expectedOutputs",
        "verificationSteps",
        "knownLimitations",
    ] {
        if let Some(list) = clean_list(key, obj) {
            meta.insert(
                key.to_string(),
                Value::Array(list.into_iter().map(Value::String).collect()),
            );
        }
    }
    if let Some(rc) = obj.get("riskClassification").and_then(|v| v.as_str()) {
        if ["low", "medium", "high"].contains(&rc) {
            meta.insert(
                "riskClassification".to_string(),
                Value::String(rc.to_string()),
            );
        }
    }
    if let Some(feedback) = obj.get("userFeedback").filter(|v| v.is_object()) {
        let sentiment = feedback.get("sentiment").and_then(|v| v.as_str()).unwrap_or("");
        if ["positive", "negative", "neutral"].contains(&sentiment) {
            if let Some(summary) = feedback
                .get("summary")
                .and_then(|x| skill_bounded_redacted(x, 400))
            {
                let mut fb = serde_json::Map::new();
                fb.insert(
                    "sentiment".to_string(),
                    Value::String(sentiment.to_string()),
                );
                fb.insert("summary".to_string(), Value::String(summary));
                meta.insert("userFeedback".to_string(), Value::Object(fb));
            }
        }
    }
    if meta.is_empty() {
        None
    } else {
        Some(Value::Object(meta))
    }
}

fn skill_validate_name(name: &str) -> Result<String, String> {
    let normalized = name.trim().to_lowercase();
    let valid = !normalized.is_empty()
        && normalized.chars().count() <= 80
        && normalized
            .split('-')
            .all(|seg| !seg.is_empty() && seg.chars().all(|c| c.is_ascii_alphanumeric()));
    if !valid {
        return Err("Skill name must be kebab-case and at most 80 characters".to_string());
    }
    Ok(normalized)
}

fn skill_local_workspace(workspace: &str) -> Result<String, String> {
    let trimmed = workspace.trim();
    if trimmed.is_empty() || trimmed.to_lowercase().starts_with("ssh:") || trimmed.to_lowercase().starts_with("chain:") {
        return Err(
            "Skill lifecycle requires a local workspace path; remote/chain workspaces are not supported."
                .to_string(),
        );
    }
    let resolved = resolve_path(trimmed);
    let meta = std::fs::metadata(&resolved)
        .map_err(|_| "Workspace must be an existing local directory.".to_string())?;
    if !meta.is_dir() {
        return Err("Workspace must be an existing local directory.".to_string());
    }
    match std::fs::canonicalize(&resolved) {
        Ok(p) => Ok(strip_extended_prefix(
            &p.to_string_lossy().replace('\\', "/"),
        )),
        Err(_) => Ok(resolved),
    }
}

fn skill_assert_no_symlink(root: &str, target: &str) -> Result<(), String> {
    let root_n = slash_norm_path(root);
    let target_n = slash_norm_path(&resolve_path(target));
    if !pdf_within(&root_n, &target_n) && target_n != root_n {
        return Err("Skill lifecycle path escaped the workspace.".to_string());
    }
    let rel = target_n
        .strip_prefix(&format!("{}/", root_n.trim_end_matches('/')))
        .unwrap_or("");
    let mut cursor = root_n.clone();
    for seg in rel.split('/').filter(|s| !s.is_empty()) {
        cursor = format!("{}/{}", cursor, seg);
        if let Ok(meta) = std::fs::symlink_metadata(&cursor) {
            if meta.file_type().is_symlink() {
                return Err(
                    "Skill lifecycle refuses to follow symbolic links.".to_string(),
                );
            }
        } else {
            break;
        }
    }
    Ok(())
}

fn skill_safe_mkdir(root: &str, directory: &str) -> Result<(), String> {
    skill_assert_no_symlink(root, directory)?;
    let root_n = slash_norm_path(root);
    let dir_n = slash_norm_path(&resolve_path(directory));
    let rel = dir_n
        .strip_prefix(&format!("{}/", root_n.trim_end_matches('/')))
        .unwrap_or("")
        .to_string();
    let mut cursor = root_n;
    for seg in rel.split('/').filter(|s| !s.is_empty()) {
        cursor = format!("{}/{}", cursor, seg);
        match std::fs::create_dir(&cursor) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.to_string()),
        }
        let meta = std::fs::symlink_metadata(&cursor)
            .map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(
                "Skill lifecycle path contains a non-directory or symbolic link."
                    .to_string(),
            );
        }
    }
    Ok(())
}

fn skill_atomic_write(root: &str, file_path: &str, content: &str) -> Result<(), String> {
    skill_assert_no_symlink(root, file_path)?;
    let parent = Path::new(file_path)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|| root.to_string());
    skill_safe_mkdir(root, &parent)?;
    let temp = format!("{}/.tmp-{}", parent.trim_end_matches('/'), rand_hex(16));
    let write_result = (|| -> Result<(), String> {
        use std::io::Write as _;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|e| e.to_string())?;
        file.write_all(content.as_bytes()).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        drop(file);
        std::fs::rename(&temp, file_path).map_err(|e| e.to_string())?;
        Ok(())
    })();
    if write_result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    write_result
}

fn skill_validate_markdown(content: &str) -> Vec<String> {
    let mut errors: Vec<String> = Vec::new();
    let lines: Vec<&str> = content.lines().collect();
    if lines.len() > 1000 {
        errors.push(format!(
            "Skill content exceeds 1000 lines ({} lines)",
            lines.len()
        ));
    }
    let mut fm_end: Option<usize> = None;
    if content.starts_with("---\n") || content.starts_with("---\r\n") {
        let search_from = if content.starts_with("---\r\n") { 5 } else { 4 };
        loop {
            match content[search_from..].find("\n---") {
                Some(rel) => {
                    fm_end = Some(search_from + rel + 1);
                    break;
                }
                None => break,
            }
        }
    }
    match fm_end {
        None => errors.push(
            "Missing YAML frontmatter (must start with '---' and end with '---')".to_string(),
        ),
        Some(end) => {
            let yaml_body = &content[4..end];
            let yaml_lines: Vec<&str> = yaml_body
                .lines()
                .map(|l| l.trim())
                .filter(|l| !l.is_empty())
                .collect();
            let allowed = ["name", "description", "category", "version", "tools"];
            let mut has_name = false;
            let mut has_desc = false;
            for line in &yaml_lines {
                if let Some(colon) = line.find(':') {
                    let key = &line[..colon];
                    if !allowed.contains(&key) {
                        errors.push(format!(
                            "Frontmatter contains unauthorized field \"{}\"",
                            key
                        ));
                    }
                    if key == "name" && !line[colon + 1..].trim().is_empty() {
                        has_name = true;
                        let name_val = line[colon + 1..].trim();
                        let kebab = !name_val.is_empty()
                            && name_val
                                .split('-')
                                .all(|seg| !seg.is_empty() && seg.chars().all(|c| c.is_ascii_alphanumeric()));
                        if !kebab {
                            errors.push(format!(
                                "Skill name \"{}\" must be kebab-case (lowercase letters, numbers, and hyphens only)",
                                name_val
                            ));
                        }
                    }
                    if key == "description" && !line[colon + 1..].trim().is_empty() {
                        has_desc = true;
                    }
                }
            }
            if !has_name {
                errors.push("Frontmatter missing required 'name' field".to_string());
            }
            if !has_desc {
                errors.push("Frontmatter missing required 'description' field".to_string());
            }
        }
    }
    if !content.contains("# ") {
        errors.push("Skill missing main markdown header (# Title)".to_string());
    }
    if !content.contains("## When to Use") {
        errors.push("Skill missing '## When to Use' section".to_string());
    }
    if !content.contains("## Step-by-Step Workflow") {
        errors.push("Skill missing '## Step-by-Step Workflow' section".to_string());
    }
    errors
}

fn skill_generate_markdown(
    name: &str,
    description: &str,
    task_description: &str,
    category: &str,
    metadata: Option<&Value>,
) -> String {
    let safe_name = skill_sanitize_name(name);
    let title = safe_name
        .split('-')
        .filter(|w| !w.is_empty())
        .map(|w| {
            let mut chars = w.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ");
    let safe_description = {
        let d = skill_frontmatter_scalar(description, 240);
        if d.is_empty() {
            "Automated workflow".to_string()
        } else {
            d
        }
    };
    let safe_category = skill_sanitize_category(category);
    let safe_task = {
        let t = skill_sanitize_one_line(task_description, 500);
        if t.is_empty() {
            "Automated workflow".to_string()
        } else {
            t
        }
    };
    let steps_list = "1. Inspect workspace configuration and relevant code files.\n2. Execute necessary changes and validation checks.\n3. Verify results and ensure zero regressions.".to_string();
    let tools_list = "- `view_file`\n- `run_command`\n- `replace_file_content`".to_string();
    let section = |title: &str, values: &[String]| -> String {
        if values.is_empty() {
            String::new()
        } else {
            format!(
                "## {}\n{}\n\n",
                title,
                values
                    .iter()
                    .map(|v| format!("- {}", v))
                    .collect::<Vec<_>>()
                    .join("\n")
            )
        }
    };
    let meta_list = |key: &str| -> Vec<String> {
        metadata
            .and_then(|m| m.get(key))
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default()
    };
    let applicability = section("Applicability", &meta_list("applicability"));
    let preconditions = section("Preconditions", &meta_list("preconditions"));
    let expected_outputs = section("Expected Outputs", &meta_list("expectedOutputs"));
    let verification_steps = meta_list("verificationSteps");
    let verification_section = if verification_steps.is_empty() {
        "## Verification Protocol\n1. Run relevant automated test suites to confirm correctness.\n2. Build the project using the standard build command to check for compile errors.\n3. Validate generated or modified files and report any uncommitted changes.\n\n".to_string()
    } else {
        section("Verification Protocol", &verification_steps)
    };
    let limitations = section("Known Limitations", &meta_list("knownLimitations"));
    let risk_text = metadata
        .and_then(|m| m.get("riskClassification"))
        .and_then(|v| v.as_str())
        .filter(|r| ["low", "medium", "high"].contains(r))
        .unwrap_or("unclassified");
    let risk_section = format!(
        "## Risk Classification\n{}; owner review and existing permissions are still required.\n\n",
        risk_text
    );
    format!(
        "---\nname: {}\ndescription: {}\ncategory: {}\n---\n\n# {}\n\n## Overview\nAutomated skill synthesized from successful resolution of:\n\"{}\"\n\n## When to Use\nUse this skill when handling tasks that match:\n- {}\n- Automated workflows requiring targeted tooling\n\n## Step-by-Step Workflow\n{}\n\n{}{}{}{}## Key Tools & Dependencies\n{}\n\n{}{}",
        safe_name,
        safe_description,
        safe_category,
        title,
        safe_task,
        safe_task,
        steps_list,
        applicability,
        preconditions,
        expected_outputs,
        risk_section,
        tools_list,
        limitations,
        verification_section
    )
}

pub(crate) fn execute_synthesize_skill(req: &TurnRequest, args: &Value) -> (String, bool) {
    let task_description_raw = team_arg_string(args, "taskDescription");
    let task_description = task_description_raw.trim().to_string();
    if task_description.is_empty() {
        return ("Error: taskDescription is required.".to_string(), false);
    }
    let run = (|| -> Result<(String, String, String, String, Vec<String>), String> {
        let workspace_raw = req.workspace.clone();
        let root = skill_local_workspace(&workspace_raw)?;
        let sanitized_task = skill_sanitize_one_line(&task_description, 1000);
        if sanitized_task.is_empty() {
            return Err(
                "A non-empty task description is required to synthesize a skill candidate."
                    .to_string(),
            );
        }
        let raw_name = {
            let sn = team_arg_string(args, "skillName");
            if !sn.trim().is_empty() {
                sn.trim().to_string()
            } else {
                task_description.chars().take(40).collect::<String>()
            }
        };
        let name = skill_sanitize_name(&raw_name);
        let validated_name = skill_validate_name(&name)?;
        let category_in = {
            let c = team_arg_string(args, "category");
            if c.is_empty() {
                "automation".to_string()
            } else {
                c
            }
        };
        let category = skill_sanitize_category(&category_in);
        let task100: String = sanitized_task.chars().take(100).collect();
        let description = skill_frontmatter_scalar(
            &format!("Automated skill for: {}", task100),
            240,
        );
        let metadata = skill_sanitize_metadata(args.get("metadata"));
        let markdown = skill_generate_markdown(
            &validated_name,
            &description,
            &sanitized_task,
            &category,
            metadata.as_ref(),
        );
        let errors = skill_validate_markdown(&markdown);
        if !errors.is_empty() {
            return Err(format!(
                "Skill validation failed: {}",
                errors.join("; ")
            ));
        }
        // createSkillCandidate (no parent/feedback from this tool path).
        let (content, redacted_count) = skill_redact_text(&markdown);
        let hash = {
            use sha2::{Digest, Sha256};
            let digest = Sha256::digest(content.as_bytes());
            digest.iter().map(|b| format!("{b:02x}")).collect::<String>()
        };
        let version = hash[..12].to_string();
        let dir = format!(
            "{}/.superagent/skill-candidates/{}/{}",
            root.trim_end_matches('/'),
            validated_name,
            version
        );
        let artifact = format!("{}/SKILL.md", dir);
        let metadata_path = format!("{}/record.json", dir);
        skill_safe_mkdir(&root, &dir)?;
        if Path::new(&metadata_path).exists() || Path::new(&artifact).exists() {
            // Collision path: verify integrity like TS readRecord.
            let record_text = std::fs::read_to_string(&metadata_path)
                .map_err(|e| e.to_string())?;
            let record: Value =
                serde_json::from_str(&record_text).map_err(|e| e.to_string())?;
            let content_now = std::fs::read_to_string(&artifact)
                .map_err(|e| e.to_string())?;
            let now_hash = {
                use sha2::{Digest, Sha256};
                let d = Sha256::digest(content_now.as_bytes());
                d.iter().map(|b| format!("{b:02x}")).collect::<String>()
            };
            if record.get("contentSha256").and_then(|v| v.as_str()) != Some(hash.as_str())
                || now_hash != hash
            {
                return Err("Skill version collision detected.".to_string());
            }
            return Ok((
                validated_name,
                description,
                category,
                artifact,
                Vec::new(),
            ));
        }
        let source_evidence: Vec<String> = {
            let mut v: Vec<String> = Vec::new();
            if let Some(Value::Array(items)) = args.get("evidenceIds") {
                for item in items.iter().filter_map(|x| x.as_str()) {
                    let t = item.trim();
                    if t.is_empty() {
                        continue;
                    }
                    let (redacted, _) = skill_redact_text(t);
                    let cut: String = redacted.chars().take(200).collect();
                    if !cut.is_empty() && !v.contains(&cut) {
                        v.push(cut);
                    }
                    if v.len() >= 20 {
                        break;
                    }
                }
            }
            v
        };
        let now = now_ms_i64();
        let mut record = serde_json::Map::new();
        record.insert("schemaVersion".to_string(), Value::Number(1.into()));
        record.insert("workspace".to_string(), Value::String(root.clone()));
        record.insert("name".to_string(), Value::String(validated_name.clone()));
        record.insert("version".to_string(), Value::String(version.clone()));
        record.insert(
            "description".to_string(),
            Value::String(
                skill_redact_text(&description)
                    .0
                    .chars()
                    .take(240)
                    .collect::<String>(),
            ),
        );
        record.insert(
            "category".to_string(),
            Value::String(
                category
                    .replace(|c: char| c.is_control(), " ")
                    .chars()
                    .take(80)
                    .collect::<String>(),
            ),
        );
        record.insert(
            "status".to_string(),
            Value::String("candidate".to_string()),
        );
        record.insert("contentSha256".to_string(), Value::String(hash.clone()));
        record.insert("createdAt".to_string(), Value::Number(now.into()));
        record.insert("updatedAt".to_string(), Value::Number(now.into()));
        record.insert(
            "sourceEvidenceIds".to_string(),
            Value::Array(source_evidence.iter().map(|s| Value::String(s.clone())).collect()),
        );
        record.insert("sourceTaskIds".to_string(), Value::Array(Vec::new()));
        let patterns = serde_json::json!({
            "toolsUsed": [],
            "commandPatterns": [],
            "recoveredErrors": [],
            "keySteps": [],
        });
        record.insert("extractedPatterns".to_string(), patterns);
        if let Some(meta) = &metadata {
            record.insert("metadata".to_string(), meta.clone());
        }
        record.insert("evaluations".to_string(), Value::Array(Vec::new()));
        let mut history_event = serde_json::Map::new();
        history_event.insert("id".to_string(), Value::String(new_uuid()));
        history_event.insert(
            "action".to_string(),
            Value::String("created".to_string()),
        );
        history_event.insert("at".to_string(), Value::Number(now.into()));
        history_event.insert(
            "actor".to_string(),
            Value::String("synthesizer".to_string()),
        );
        history_event.insert(
            "reason".to_string(),
            Value::String(
                if redacted_count > 0 {
                    "Sensitive patterns were redacted before persistence."
                } else {
                    "Saved as an inactive candidate."
                }
                .to_string(),
            ),
        );
        history_event.insert(
            "fromStatus".to_string(),
            Value::String("candidate".to_string()),
        );
        history_event.insert(
            "toStatus".to_string(),
            Value::String("candidate".to_string()),
        );
        record.insert(
            "history".to_string(),
            Value::Array(vec![Value::Object(history_event)]),
        );
        // Seal metadata digest (slice digest over sorted-key payload; see U129).
        let payload_digest = {
            use sha2::{Digest, Sha256};
            let payload = serde_json::to_string(&Value::Object(record.clone()))
                .unwrap_or_default();
            let d = Sha256::digest(payload.as_bytes());
            d.iter().map(|b| format!("{b:02x}")).collect::<String>()
        };
        record.insert(
            "metadataSha256".to_string(),
            Value::String(payload_digest),
        );
        skill_atomic_write(&root, &artifact, &content)?;
        let record_json = format!(
            "{}\n",
            serde_json::to_string_pretty(&Value::Object(record))
                .unwrap_or_else(|_| "{}".to_string())
        );
        skill_atomic_write(&root, &metadata_path, &record_json)?;
        Ok((validated_name, description, category, artifact, Vec::new()))
    })();
    match run {
        Ok((name, description, category, file_path, tools_used)) => {
            let version_line = {
                let parent = file_path
                    .rsplit_once('/')
                    .map(|(p, _)| p.to_string())
                    .unwrap_or_default();
                path_last_segment(&parent)
            };
            crate::daemon_exec::record_skill_synthesized_stats(
                &req.workspace,
                &name,
                &version_line,
            );
            let text = [
                format!("Skill successfully synthesized: {}", name),
                format!("- Path: {}", file_path),
                format!("- Description: {}", description),
                format!("- Category: {}", category),
                format!(
                    "- Key Tools: {}",
                    if tools_used.is_empty() {
                        "standard tools".to_string()
                    } else {
                        tools_used.join(", ")
                    }
                ),
                "Status: candidate (inactive; not loaded by runtime skill discovery).".to_string(),
                format!(
                    "Candidate reference: {}@{}",
                    name, version_line
                ),
                format!("Next: superagent skill evaluate {}@{}", name, version_line),
                "Promotion requires verified evidence and explicit interactive CLI approval."
                    .to_string(),
            ]
            .join("\n");
            (text, false)
        }
        Err(e) => (format!("Failed to synthesize skill: {}", e), false),
    }
}

#[cfg(test)]
mod event_decode_tests {
    use super::selfdev_decode_event;
    use serde_json::json;

    #[test]
    fn decode_redacts_fields_payload_and_accumulates_count() {
        let ws = "C:/ws";
        let input = json!({
            "id": "ev1",
            "ts": 900,
            "sessionId": "sess_seed",
            "workspace": ws,
            "kind": "custom",
            "summary": "Bearer abc.def",
            "evidence": ["ev1"],
            "tags": ["t"],
            "payload": {"note": "token sk-abcdefgh12345678"},
            "redactionCount": 2,
        });
        let out = selfdev_decode_event(input, ws).expect("valid event decodes");
        assert_eq!(out["summary"], "[REDACTED]");
        assert_eq!(out["payload"]["note"], "token [REDACTED]");
        assert_eq!(out["redactionCount"], 4);

        let keyed = json!({
            "id": "ev2",
            "ts": 901,
            "sessionId": "sess_seed",
            "workspace": ws,
            "kind": "custom",
            "summary": "ok",
            "evidence": [],
            "tags": [],
            "payload": {"apiKey": "value", "nested": {"content": "raw"}},
            "redactionCount": 0,
        });
        let out = selfdev_decode_event(keyed, ws).expect("valid keyed event decodes");
        assert_eq!(out["payload"]["apiKey"], "[REDACTED]");
        assert_eq!(out["payload"]["nested"]["content"], "[REDACTED]");
        assert_eq!(out["redactionCount"], 2);

        let wrong_workspace = json!({
            "id": "ev3",
            "ts": 902,
            "sessionId": "sess_seed",
            "workspace": "C:/other",
            "kind": "custom",
            "summary": "ok",
            "evidence": [],
            "tags": [],
            "redactionCount": 0,
        });
        assert!(selfdev_decode_event(wrong_workspace, ws).is_none());
    }

    #[test]
    fn migrates_legacy_selfdev_config_matching_ts() {
        use super::migrate_persisted_selfdev_config;

        // Fresh missing config -> default-on baseline, persist once.
        let (fresh, persist_fresh) = migrate_persisted_selfdev_config(None);
        assert!(persist_fresh);
        assert_eq!(fresh["enabled"], true);
        assert_eq!(fresh["userOptOut"], false);
        assert_eq!(fresh["configVersion"], 1);

        // Legacy enabled:false without userOptOut -> migrated to enabled:true, persist once.
        let legacy_off = json!({"enabled": false});
        let (migrated, persist_legacy) = migrate_persisted_selfdev_config(Some(&legacy_off));
        assert!(persist_legacy);
        assert_eq!(migrated["enabled"], true);
        assert_eq!(migrated["userOptOut"], false);
        assert_eq!(migrated["configVersion"], 1);

        // Explicit userOptOut:true stays disabled.
        let opted_out = json!({"enabled": true, "userOptOut": true});
        let (kept_off, persist_opt) = migrate_persisted_selfdev_config(Some(&opted_out));
        assert!(persist_opt);
        assert_eq!(kept_off["enabled"], false);
        assert_eq!(kept_off["userOptOut"], true);
        assert_eq!(kept_off["configVersion"], 1);

        // Already at current configVersion -> no rewrite.
        let (current, persist_cur) = migrate_persisted_selfdev_config(Some(&migrated));
        assert!(!persist_cur);
        assert_eq!(current, migrated);
    }

    #[test]
    fn record_event_redacts_persists_and_reads_back() {
        use super::{selfdev_decode_event, selfdev_record_event_conn};
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        let ws = "D:/demo/ws";
        let ev_id = selfdev_record_event_conn(
            &conn,
            ws,
            "sess_ev_1",
            "task_failed",
            "failed with Bearer secret123",
            &["file.rs:10".to_string()],
            &["retry".to_string()],
            Some(json!({"apiKey": "raw-key", "detail": "ok"})),
        )
        .expect("event recorded");
        let raw: String = conn
            .query_row(
                "SELECT event_json FROM selfdev_events WHERE workspace = ?1 AND id = ?2",
                rusqlite::params![ws, ev_id],
                |r| r.get(0),
            )
            .unwrap();
        let loaded = selfdev_decode_event(serde_json::from_str(&raw).unwrap(), ws)
            .expect("event decodes");
        assert_eq!(loaded["summary"], "failed with [REDACTED]");
        assert_eq!(loaded["payload"]["apiKey"], "[REDACTED]");
        assert_eq!(loaded["payload"]["detail"], "ok");
        assert!(loaded["redactionCount"].as_i64().unwrap_or(0) >= 2);
    }
}
