// Context compaction family: thresholds, checkpoint building,
// heuristic summarization, tool-output archival and history loading
// with watermark-based re-compaction skipping.
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use crate::host::{
    current_config, new_uuid, now_ms_i64, open_rw, resolve_path, text_of_stored, TurnRequest,
};
use crate::provider::provider_http;

pub(crate) fn est_tokens_text(text: &str) -> i64 {
    ((text.chars().count() as i64) + 3) / 4
}

pub(crate) fn content_text_of(m: &Value) -> String {
    m.get("content")
        .and_then(|c| c.as_str())
        .unwrap_or("")
        .to_string()
}

pub(crate) fn msg_est(m: &Value) -> i64 {
    est_tokens_text(&content_text_of(m))
}

/// Port of computeCompactionThreshold with reserve=1 (anthropic=false in slice).
#[allow(dead_code)]
pub(crate) fn compute_threshold(model_limit_in: i64, working_override: i64) -> i64 {
    compute_threshold_full(model_limit_in, working_override, 1.0, false)
}

pub(crate) fn compute_threshold_full(
    model_limit_in: i64,
    working_override: i64,
    reserve: f64,
    is_anthropic: bool,
) -> i64 {
    let model_limit = if model_limit_in <= 0 {
        128_000
    } else {
        model_limit_in.max(1000)
    };
    let max_buffer_total = model_limit * 35 / 100;
    let mut response_buffer = (model_limit * 5 / 100).clamp(1000, 8000);
    let mut tool_buffer = (model_limit * 5 / 100).clamp(1500, 10000);
    if response_buffer + tool_buffer > max_buffer_total {
        let denom = response_buffer + tool_buffer;
        response_buffer = response_buffer * max_buffer_total / denom;
        tool_buffer = tool_buffer * max_buffer_total / denom;
    }
    let threshold = model_limit - response_buffer - tool_buffer;
    let cap_pct = if is_anthropic || model_limit >= 100_000 { 80 } else { 70 };
    let safe_min = (model_limit * 50 / 100).max(1000);
    let calculated = safe_min.max((model_limit * cap_pct / 100).min(threshold));
    let working = if working_override > 0 {
        working_override
    } else if model_limit >= 500_000 {
        300_000
    } else {
        model_limit
    };
    let reserve = if reserve > 0.0 { reserve } else { 1.0 };
    (((calculated.min(working)) as f64) * reserve).floor() as i64
}

/// Model window resolved the same way the CLI resolves it for the footer:
/// the persisted `contextWindowLimit` override wins, otherwise the cached
/// provider/static limit in `model_caches`. Without this fallback the Core
/// treated every model as 128k, so a 1.05M model compacted at ~102k while the
/// footer showed the 300k working cap.
fn effective_model_limit(req: &TurnRequest) -> i64 {
    if req.model_limit > 0 {
        return req.model_limit;
    }
    cached_model_limit(&req.provider_model).unwrap_or(0)
}

fn cached_model_limit(model: &str) -> Option<i64> {
    let clean = model.rsplit_once('@').map(|(_, name)| name).unwrap_or(model);
    let conn = Connection::open_with_flags(
        &current_config().db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .ok()?;
    let mut stmt = conn
        .prepare("select context_limit from model_caches where id = ?1")
        .ok()?;
    let limit: Option<i64> = stmt.query_row([clean], |row| row.get(0)).ok();
    // Provider misreports below this threshold are ignored, matching the CLI.
    limit.filter(|value| *value >= 16_384)
}

pub(crate) fn ensure_compaction_fallback_column(conn: &Connection) {
    let _ = conn.execute(
        "ALTER TABLE compaction_events ADD COLUMN used_fallback INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE compaction_events ADD COLUMN through_seq INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE compaction_events ADD COLUMN quality_passed INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE compaction_events ADD COLUMN quality_score INTEGER NOT NULL DEFAULT 0",
        [],
    );
}

#[allow(dead_code)]
pub(crate) struct ContextCheckpoint {
    pub(crate) goal: String,
    pub(crate) decisions: Vec<String>,
    pub(crate) completed: Vec<String>,
    pub(crate) pending: Vec<String>,
    pub(crate) blockers: Vec<String>,
    pub(crate) files: Vec<String>,
    pub(crate) tools: Vec<String>,
    pub(crate) verification: Vec<String>,
    pub(crate) session_summary: String,
}

pub(crate) fn ctx_limit_text(s: &str, max: usize) -> String {
    s.chars().take(max).collect::<String>().trim().to_string()
}

pub(crate) fn ctx_active_user_request(msgs: &[Value]) -> String {
    for m in msgs.iter().rev() {
        if m.get("role").and_then(|r| r.as_str()) == Some("user") {
            let text = content_text_of(m).trim().to_string();
            if !text.is_empty()
                && !is_summary_text_value(m)
            {
                return text;
            }
        }
    }
    String::new()
}

pub(crate) fn build_context_checkpoint(msgs: &[Value]) -> ContextCheckpoint {
    let goal = ctx_limit_text(&ctx_active_user_request(msgs), 1200);
    let mut decisions: Vec<String> = Vec::new();
    let mut completed: Vec<String> = Vec::new();
    let mut pending: Vec<String> = Vec::new();
    let mut blockers: Vec<String> = Vec::new();
    let mut verification: Vec<String> = Vec::new();
    let mut files: Vec<String> = Vec::new();
    let mut tools: Vec<String> = Vec::new();
    let mut session_summary = String::new();
    let file_re = regex::Regex::new(r"[\w.-]+/[\w.-]+(?:/[\w.-]+)*").unwrap();
    for m in msgs {
        let text = content_text_of(m);
        if is_summary_text_value(m) {
            session_summary = ctx_limit_text(&text, 2400);
        }
        for found in file_re.find_iter(&text.chars().take(4096).collect::<String>()) {
            let f = found.as_str().trim().to_string();
            if files.len() < 24
                && !f.is_empty()
                && !f.contains("node_modules")
                && !f.contains(".git")
                && !files.contains(&f)
            {
                files.push(f);
            }
        }
        if let Some(calls) = m.get("tool_calls").and_then(|v| v.as_array()) {
            for tc in calls {
                let name = tc
                    .get("name")
                    .or_else(|| tc.pointer("/function/name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if !name.is_empty() && !tools.contains(&name) {
                    tools.push(name);
                }
                let args_value: Option<Value> = tc
                    .get("arguments")
                    .cloned()
                    .or_else(|| tc.pointer("/function/arguments").cloned());
                let args_obj: Option<Value> = match &args_value {
                    Some(Value::String(s)) => serde_json::from_str(s).ok(),
                    Some(v) => Some(v.clone()),
                    None => None,
                };
                if let Some(obj) = args_obj.and_then(|v| v.as_object().cloned()) {
                    for (_, value) in obj.iter() {
                        if let Some(s) = value.as_str() {
                            if s.contains('/') || s.contains('\\') {
                                let clean = ctx_limit_text(s, 200);
                                if !clean.is_empty()
                                    && !clean.contains("node_modules")
                                    && !clean.contains(".git")
                                    && files.len() < 24
                                    && !files.contains(&clean)
                                {
                                    files.push(clean);
                                }
                            }
                        }
                    }
                }
            }
        }
        if m.get("role").and_then(|r| r.as_str()) == Some("tool") {
            let is_error = m.get("isError") == Some(&Value::Bool(true))
                || m.get("is_error") == Some(&Value::Bool(true));
            if is_error && blockers.len() < 8 {
                let tname = m
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("tool");
                blockers.push(ctx_limit_text(&format!("{}: {}", tname, text), 350));
            }
        }
        let head: String = text.chars().take(32_000).collect();
        for line in head.lines().take(100) {
            let l = line.trim();
            if l.is_empty() || l.chars().count() > 1400 {
                continue;
            }
            let lower = l.to_lowercase();
            if (lower.starts_with("decision:")
                || lower.starts_with("- decision:")
                || lower.starts_with("* decision:")
                || lower.starts_with("keputusan:")
                || lower.starts_with("- keputusan:")
                || lower.starts_with("diputuskan:"))
                && decisions.len() < 12
            {
                decisions.push(ctx_limit_text(l, 350));
            }
            if (l.starts_with("- [x]")
                || l.starts_with("- [X]")
                || l.starts_with("* [x]")
                || l.starts_with("* [X]"))
                && completed.len() < 16
            {
                completed.push(ctx_limit_text(l, 350));
            }
            if (l.starts_with("- [ ]") || l.starts_with("* [ ]")) && pending.len() < 16 {
                pending.push(ctx_limit_text(l, 350));
            }
            if ["blocked", "blocker", "gagal", "failed", "error"]
                .iter()
                .any(|w| lower.contains(w))
                && blockers.len() < 8
            {
                blockers.push(ctx_limit_text(l, 350));
            }
            if ["passed", "tests passed", "build succeeded", "build berhasil", "lulus"]
                .iter()
                .any(|w| lower.contains(w))
                && m.get("role").and_then(|r| r.as_str()) != Some("user")
                && verification.len() < 8
            {
                verification.push(ctx_limit_text(l, 350));
            }
        }
    }
    tools.truncate(30);
    ContextCheckpoint {
        goal,
        decisions,
        completed,
        pending,
        blockers,
        files,
        tools,
        verification,
        session_summary,
    }
}

pub(crate) fn ctx_carries_fact(text: &str, fact: &str) -> bool {
    let normalize = |value: &str| -> String {
        let mut out = String::with_capacity(value.len());
        let mut last_space = true;
        for c in value.to_lowercase().chars() {
            if c.is_ascii_alphanumeric() {
                out.push(c);
                last_space = false;
            } else if !last_space {
                out.push(' ');
                last_space = true;
            }
        }
        out.trim().to_string()
    };
    let needle = normalize(fact);
    needle.is_empty() || normalize(text).contains(&needle)
}

pub(crate) fn preserve_context_facts(source: &[Value], target: &mut Vec<Value>) {
    let checkpoint = build_context_checkpoint(source);
    let all = target
        .iter()
        .map(|m| content_text_of(m))
        .collect::<Vec<_>>()
        .join("\n");
    let mut facts: Vec<String> = Vec::new();
    for fact in checkpoint
        .decisions
        .iter()
        .chain(checkpoint.pending.iter())
        .chain(checkpoint.blockers.iter())
        .chain(checkpoint.completed.iter())
        .chain(checkpoint.verification.iter())
        .chain(checkpoint.files.iter().take(12))
    {
        if !ctx_carries_fact(&all, fact) && !facts.contains(fact) {
            facts.push(fact.clone());
        }
        if facts.len() >= 32 {
            break;
        }
    }
    if facts.is_empty() {
        return;
    }
    let annotation = format!(
        "\n### Preserved facts from older context (verify against source logs)\n{}",
        facts
            .iter()
            .map(|f| format!("- {}", f))
            .collect::<Vec<_>>()
            .join("\n")
    );
    if let Some(idx) = target.iter().position(|m| is_summary_text_value(m)) {
        let new_content = format!("{}{}", content_text_of(&target[idx]), annotation);
        target[idx]["content"] = Value::String(new_content);
    } else {
        target.insert(
            0,
            serde_json::json!({
                "role": "user",
                "content": format!("[System Conversation Summary]:\n{}", annotation),
            }),
        );
    }
}

pub(crate) fn validate_compaction_quality(
    source: &[Value],
    target: &[Value],
) -> (bool, i64, Vec<String>, Vec<String>) {
    let mut missing: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    if target.is_empty() {
        missing.push("empty-result".to_string());
    }
    let current = ctx_active_user_request(source);
    let after = target
        .iter()
        .map(|m| content_text_of(m))
        .collect::<Vec<_>>()
        .join("\n");
    if !current.is_empty() {
        let prefix: String = current.chars().take(180.min(current.chars().count())).collect();
        if !after.contains(&prefix) {
            missing.push("active-user-goal".to_string());
        }
    }
    let checkpoint = build_context_checkpoint(source);
    for (category, facts) in [
        ("decisions", &checkpoint.decisions),
        ("pending-tasks", &checkpoint.pending),
        ("blockers", &checkpoint.blockers),
    ] {
        if facts.iter().any(|f| !ctx_carries_fact(&after, f)) {
            missing.push(category.to_string());
        }
    }
    if checkpoint
        .verification
        .iter()
        .any(|f| !ctx_carries_fact(&after, f))
    {
        warnings.push("verification-evidence".to_string());
    }
    let summary_before = source.iter().any(|m| is_summary_text_value(m));
    if summary_before
        && !after.contains("System Conversation Summary")
        && !after.contains("Emergency Summary")
    {
        warnings.push("prior-summary-not-visible".to_string());
    }
    let mut seen_calls: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut orphans = 0usize;
    for m in target {
        if let Some(calls) = m.get("tool_calls").and_then(|v| v.as_array()) {
            for tc in calls {
                if let Some(id) = tc.get("id").and_then(|v| v.as_str()) {
                    seen_calls.insert(id.to_string());
                }
            }
        }
        if m.get("role").and_then(|r| r.as_str()) == Some("tool") {
            if let Some(id) = m.get("tool_call_id").and_then(|v| v.as_str()) {
                if !seen_calls.contains(id) {
                    orphans += 1;
                }
            }
        }
    }
    if orphans > 0 {
        missing.push("orphaned-tool-results".to_string());
    }
    let score = (100 - missing.len() as i64 * 35 - warnings.len() as i64 * 10).max(0);
    (missing.is_empty(), score, missing, warnings)
}

pub(crate) fn compaction_reserve_for(session_id: &str) -> f64 {
    let Ok(conn) = open_rw() else {
        return 1.0;
    };
    ensure_compaction_fallback_column(&conn);
    let last: Option<i64> = conn
        .query_row(
            "SELECT used_fallback FROM compaction_events WHERE session_id = ?1 ORDER BY timestamp DESC LIMIT 1",
            rusqlite::params![session_id],
            |r| r.get(0),
        )
        .ok();
    if last == Some(1) {
        0.9
    } else {
        1.0
    }
}

pub(crate) fn is_summary_text_value(m: &Value) -> bool {
    let t = content_text_of(m);
    t.contains("[System Conversation Summary") || t.contains("[Emergency Summary - Context Pruned")
}

pub(crate) fn select_keep_count(ests: &[i64], min_keep: i64, keep_budget: i64) -> i64 {
    let total = ests.len() as i64;
    let floor = min_keep.clamp(0, total.max(0));
    if total == 0 || keep_budget <= 0 {
        return floor;
    }
    let mut count = 0i64;
    let mut tokens = 0i64;
    for i in (0..total).rev() {
        let cost = ests[i as usize].max(0);
        if count >= floor && tokens + cost > keep_budget {
            break;
        }
        count += 1;
        tokens += cost;
    }
    count.min(total).max(floor)
}

const SUMMARY_SYSTEM_PROMPT: &str =
    "You are a helpful system agent that summarizes conversation history logs to save token context window space.";

pub(crate) fn build_final_prompt(material: &str) -> String {
    format!(
        "You are a helper system node. Summarize the assistant conversation history into a clear, human-readable summary.\n\nStructure:\n### 🎯 User Goal\n- What the user requested.\n\n### 🛠️ Key Actions Taken\n- Key actions, research, writing, artifacts, commands, and decisions where relevant.\n\n### 🔍 Current State\n- Current state, open questions, and test/build status where relevant.\n\n### 📌 Decisions, Pending Work & Blockers\n- Explicit decisions and their reasons.\n- Unfinished tasks, pending checklist items, and next steps.\n- Blockers, errors, and failed attempts with their cause.\n\nKeep the summary natural, clear, direct, and formatted with clean Markdown bullet points. Preserve key file paths, function names, and technical decisions. This summary is also stored in long-term memory for later recall, so keep durable user preferences, decisions, constraints, and unfinished tasks explicit. Do not invent details that are absent below.\n\n---\nCONVERSATION MATERIAL:\n{material}"
    )
}

pub(crate) fn format_summary_input(msgs: &[Value]) -> String {
    let mut id_to_name: std::collections::HashMap<String, String> =
        std::collections::HashMap::new();
    for m in msgs {
        if m.get("role").and_then(|r| r.as_str()) == Some("assistant") {
            if let Some(calls) = m.get("tool_calls").and_then(|v| v.as_array()) {
                for tc in calls {
                    let id = tc.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let name = tc
                        .pointer("/function/name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if !id.is_empty() {
                        id_to_name.insert(id.to_string(), name.to_string());
                    }
                }
            }
        }
    }
    let joined = msgs
        .iter()
        .map(|m| {
            let role = m
                .get("role")
                .and_then(|r| r.as_str())
                .unwrap_or("")
                .to_uppercase();
            let text = content_text_of(m);
            let text = if m.get("role").and_then(|r| r.as_str()) == Some("tool") {
                let name = m
                    .get("tool_call_id")
                    .and_then(|v| v.as_str())
                    .and_then(|id| id_to_name.get(id))
                    .cloned()
                    .unwrap_or_default();
                format_tool_evidence(&text, &name, false, 900, None)
            } else {
                text
            };
            format!("[{role}]: {}", text)
        })
        .collect::<Vec<_>>()
        .join("\n\n");
    let max_chars = 160_000usize;
    if joined.chars().count() <= max_chars {
        return joined;
    }
    let head_chars = max_chars * 70 / 100;
    let tail_chars = max_chars - head_chars;
    let head: String = joined.chars().take(head_chars).collect();
    let skip = joined.chars().count() - tail_chars;
    let tail: String = joined.chars().skip(skip).collect();
    format!("{head}\n[... middle omitted for summary input ...]\n{tail}")
}

pub(crate) fn heuristic_extract_key_points(msgs: &[Value]) -> Vec<(String, String)> {
    // SemanticAnalyzer.extractKeyPoints port (score >= 75).
    let any_re = |patterns: &[&str], text: &str| -> bool {
        patterns
            .iter()
            .any(|p| regex::Regex::new(p).map(|re| re.is_match(text)).unwrap_or(false))
    };
    let file_re = regex::Regex::new(r"(?:\/|\\)|[\w.-]+(?:\/|\\)[\w.-]+(?:\.\w+)?").unwrap();
    let mut out: Vec<(String, String)> = Vec::new();
    for m in msgs {
        let text = content_text_of(m);
        let role = m.get("role").and_then(|r| r.as_str()).unwrap_or("");
        let decision = any_re(
            &[
                r"(?i)we (?:decided|will use|chose|selected)",
                r"(?i)let's (?:use|go with|implement)",
                r"(?i)the (?:best|right) (?:approach|solution|way)",
                r"(?i)conclusion:",
            ],
            &text,
        );
        let arch = any_re(
            &[
                r"(?i)architecture",
                r"(?i)design pattern",
                r"(?i)we'll (?:structure|organize)",
                r"(?i)component (?:structure|hierarchy)",
            ],
            &text,
        );
        let requirement = role == "user"
            && any_re(
                &[r"(?i)i (?:need|want|require)", r"(?i)please (?:add|implement|create)"],
                &text,
            );
        let error = any_re(&[r"(?i)error|failed|exception|warning"], &text);
        let has_file = file_re.is_match(&text);
        let routine = m
            .get("tool_calls")
            .and_then(|v| v.as_array())
            .map(|calls| {
                calls.iter().any(|tc| {
                    let name = tc
                        .get("name")
                        .or_else(|| tc.pointer("/function/name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    ["read_file", "list_directory", "grep"].contains(&name)
                })
            })
            .unwrap_or(false);
        let verbose = text.chars().count() > 2000 && text.lines().count() > 50;
        let mut score: i64 = 50;
        if decision {
            score += 30;
        }
        if arch {
            score += 25;
        }
        if requirement {
            score += 20;
        }
        if error {
            score += 15;
        }
        if has_file {
            score += 10;
        }
        if routine {
            score -= 20;
        }
        if verbose {
            score -= 15;
        }
        score = score.clamp(0, 100);
        if score >= 75 {
            let kind = if decision {
                "decision"
            } else if requirement {
                "requirement"
            } else if error {
                "error"
            } else {
                "conclusion"
            };
            out.push((
                kind.to_string(),
                text.chars().take(200).collect::<String>(),
            ));
        }
    }
    out
}

pub(crate) fn heuristic_summary(msgs: &[Value]) -> String {
    let user_count = msgs
        .iter()
        .filter(|m| m.get("role").and_then(|r| r.as_str()) == Some("user"))
        .count();
    let assistant_count = msgs
        .iter()
        .filter(|m| m.get("role").and_then(|r| r.as_str()) == Some("assistant"))
        .count();
    let error_count = msgs
        .iter()
        .filter(|m| {
            let t = content_text_of(m).to_lowercase();
            t.contains("error") || t.contains("failed") || t.contains("exception")
        })
        .count();
    let mut parts: Vec<String> = vec![format!(
        "Conversation had {} messages ({} user, {} assistant).",
        msgs.len(),
        user_count,
        assistant_count
    )];
    let previous: Vec<&Value> = msgs.iter().filter(|m| is_summary_text_value(m)).collect();
    if !previous.is_empty() {
        let joined = previous
            .iter()
            .rev()
            .take(2)
            .rev()
            .map(|m| content_text_of(m).chars().take(1000).collect::<String>())
            .collect::<Vec<_>>()
            .join(" | ");
        parts.push(format!("Earlier compacted context: {joined}"));
    }
    let actual_users: Vec<&Value> = msgs
        .iter()
        .filter(|m| {
            m.get("role").and_then(|r| r.as_str()) == Some("user") && !is_summary_text_value(m)
        })
        .collect();
    if let Some(last) = actual_users.last() {
        let text: String = content_text_of(last).chars().take(600).collect();
        parts.push(format!("Last user request: {text}"));
    }
    // Files referenced (TS regex, deduped in encounter order, cap 10).
    let file_re = regex::Regex::new(r"[\w.-]+(?:\/|\\)[\w.-]+(?:\.\w+)?").unwrap();
    let mut file_matches: Vec<String> = Vec::new();
    for m in msgs {
        for found in file_re.find_iter(&content_text_of(m)) {
            let v = found.as_str().to_string();
            if !file_matches.contains(&v) {
                file_matches.push(v);
            }
            if file_matches.len() >= 10 {
                break;
            }
        }
        if file_matches.len() >= 10 {
            break;
        }
    }
    if !file_matches.is_empty() {
        parts.push(format!("Files referenced: {}.", file_matches.join(", ")));
    }
    if error_count > 0 {
        parts.push(format!("{error_count} error-related messages encountered."));
    }
    let key_points = heuristic_extract_key_points(msgs);
    if !key_points.is_empty() {
        let kps = key_points
            .iter()
            .take(5)
            .map(|(kind, content)| format!("[{}] {}", kind.to_uppercase(), content))
            .collect::<Vec<_>>()
            .join(" | ");
        parts.push(format!("Key semantic points: {kps}."));
    }
    parts.push("Key topics and actions were preserved in task files.".to_string());
    parts.join(" ")
}

pub(crate) fn summarize_messages(req: &TurnRequest, to_summarize: &[Value]) -> (String, bool) {
    let material = format_summary_input(to_summarize);
    let body = serde_json::json!({
        "model": req.provider_model,
        "stream": false,
        "messages": [
            {"role": "system", "content": SUMMARY_SYSTEM_PROMPT},
            {"role": "user", "content": build_final_prompt(&material)},
        ],
    })
    .to_string();
    match provider_http(req, &body, false, &mut |_, _| {}) {
        Ok(outcome) if !outcome.text.trim().is_empty() => (outcome.text, false),
        _ => (heuristic_summary(to_summarize), true),
    }
}

/// SummarizationStrategy port (provider summary with heuristic fallback).
/// Rewrites the provider message list to [summary, ...kept] and records a
/// compaction_events row. DB history itself is left untouched (U37).
pub(crate) fn tool_evidence_as_line(input: &str) -> String {
    let mut out = String::with_capacity(input.len().min(200));
    let mut last_ws = false;
    for c in input.chars() {
        if c.is_whitespace() {
            if !last_ws {
                out.push(' ');
            }
            last_ws = true;
        } else {
            out.push(c);
            last_ws = false;
        }
    }
    out.chars().take(180).collect()
}

pub(crate) struct ToolEvidenceData {
    pub(crate) kind: String,
    pub(crate) status: Option<String>,
    pub(crate) paths: Vec<String>,
    pub(crate) messages: Vec<String>,
    pub(crate) counts: Vec<String>,
    pub(crate) tail: Vec<String>,
}

pub(crate) fn extract_tool_evidence(output: &str) -> ToolEvidenceData {
    use sha2::{Digest, Sha256};
    let _ = Sha256::digest(b""); // keep sha2 path referenced for archive fns below
    let mut out = ToolEvidenceData {
        kind: "text".to_string(),
        status: None,
        paths: Vec::new(),
        messages: Vec::new(),
        counts: Vec::new(),
        tail: Vec::new(),
    };
    let trimmed = output.trim_start();
    let redacted_re = regex::Regex::new(
        r"(?i)(?:api.?key|token|secret|password|authorization|cookie|credential|private.?key)",
    )
    .unwrap();
    let evidence_keys_re = regex::Regex::new(
        r"(?i)^(?:status|success|ok|error|errors|warning|warnings|message|reason|code|exitCode|path|file|files|changed|modified|created|deleted|count|total|tests|passed|failed)$",
    )
    .unwrap();
    if (trimmed.starts_with('{') || trimmed.starts_with('['))
        && output.chars().count() < 2_000_000
    {
        if let Ok(json) = serde_json::from_str::<Value>(trimmed) {
            out.kind = "json".to_string();
            fn visit(
                obj: &Value,
                depth: usize,
                out: &mut ToolEvidenceData,
                evidence_keys_re: &regex::Regex,
                redacted_re: &regex::Regex,
            ) {
                if depth > 2 {
                    return;
                }
                match obj {
                    Value::Array(items) => {
                        for v in items.iter().take(4) {
                            visit(v, depth + 1, out, evidence_keys_re, redacted_re);
                        }
                    }
                    Value::Object(map) => {
                        for (key, value) in map.iter().take(32) {
                            if redacted_re.is_match(key) {
                                continue;
                            }
                            if value.is_object() || value.is_array() {
                                if evidence_keys_re.is_match(key) {
                                    visit(value, depth + 1, out, evidence_keys_re, redacted_re);
                                }
                                continue;
                            }
                            if !evidence_keys_re.is_match(key) {
                                continue;
                            }
                            let value_str = match value {
                                Value::String(s) => s.clone(),
                                Value::Null => String::new(),
                                other => other.to_string(),
                            };
                            let entry = format!("{}: {}", key, tool_evidence_as_line(&value_str));
                            if key.eq_ignore_ascii_case("status")
                                || key.eq_ignore_ascii_case("success")
                                || key.eq_ignore_ascii_case("ok")
                            {
                                out.status = Some(entry);
                            } else if key.eq_ignore_ascii_case("code")
                                || key.eq_ignore_ascii_case("exitCode")
                            {
                                if out.status.is_none() {
                                    out.status = Some(entry);
                                } else {
                                    out.counts.push(entry);
                                }
                            } else if matches!(
                                key.to_lowercase().as_str(),
                                "count" | "total" | "tests" | "passed" | "failed"
                            ) {
                                out.counts.push(entry);
                            } else if matches!(
                                key.to_lowercase().as_str(),
                                "path"
                                    | "file"
                                    | "files"
                                    | "changed"
                                    | "modified"
                                    | "created"
                                    | "deleted"
                            ) {
                                out.paths.push(entry);
                            } else {
                                out.messages.push(entry);
                            }
                        }
                    }
                    _ => {}
                }
            }
            visit(&json, 0, &mut out, &evidence_keys_re, &redacted_re);
        }
    }
    let path_like_re =
        regex::Regex::new(r#"(?:^|[\s\"'(])(?:[A-Za-z0-9_.\-]+[/\\]){1,10}[A-Za-z0-9_.\-]+"#)
            .unwrap();
    let status_line_re =
        regex::Regex::new(r"(?i)^(?:exit code|status|result|error code)\s*:").unwrap();
    let message_line_re =
        regex::Regex::new(r"(?i)(?:\b(error|failed|exception|warning|succeeded|passed|tests?)\b|^\s*[-+]\s+\S)")
            .unwrap();
    let head: String = output.chars().take(750_000).collect();
    for line in head.lines() {
        let l = line.trim();
        if l.is_empty() || l.chars().count() > 3000 || redacted_re.is_match(l) {
            continue;
        }
        if status_line_re.is_match(l) && out.status.is_none() {
            out.status = Some(tool_evidence_as_line(l));
        }
        if path_like_re.is_match(l) && out.paths.len() < 6 {
            out.paths.push(tool_evidence_as_line(l));
        }
        if message_line_re.is_match(l) && out.messages.len() < 9 {
            out.messages.push(tool_evidence_as_line(l));
        }
    }
    let total_chars = output.chars().count();
    let tail_start = total_chars.saturating_sub(2000);
    let tail_text: String = output.chars().skip(tail_start).collect();
    let tail_lines: Vec<&str> = tail_text.lines().collect();
    let last_two: Vec<&str> = tail_lines.iter().rev().take(2).rev().copied().collect();
    out.tail = last_two
        .into_iter()
        .filter(|l| !l.is_empty())
        .map(tool_evidence_as_line)
        .collect();
    out
}

pub(crate) fn is_schema_bearing_tool_result(name: &str, output: &str) -> bool {
    let n = name.trim().to_lowercase();
    if !matches!(
        n.as_str(),
        "describe_tool" | "list_tools" | "get_skills" | "use_skill"
    ) {
        return false;
    }
    regex::Regex::new(r#""(?:parameters|properties|input_schema|inputSchema|required)"\s*:"#)
        .map(|re| re.is_match(output))
        .unwrap_or(false)
}

pub(crate) fn format_tool_evidence(
    output: &str,
    name: &str,
    is_error: bool,
    max_chars: usize,
    archive_id: Option<&str>,
) -> String {
    let output_len = output.chars().count();
    if output_len <= max_chars {
        return output.to_string();
    }
    if is_schema_bearing_tool_result(name, output) {
        return output.to_string();
    }
    let data = extract_tool_evidence(output);
    let budget = (max_chars.saturating_sub(160)).max(100);
    let mut facts: Vec<String> = vec![format!(
        "Tool: {}{}",
        name,
        if is_error { " (error)" } else { "" }
    )];
    facts.push(format!("Format: {}", data.kind));
    if let Some(s) = &data.status {
        facts.push(s.clone());
    }
    facts.extend(data.counts.iter().take(3).cloned());
    facts.extend(data.paths.iter().take(5).cloned());
    facts.extend(data.messages.iter().take(8).cloned());
    let tail_len = data.tail.len().min(2);
    facts.extend(data.tail.iter().skip(data.tail.len() - tail_len).cloned());
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let unique: Vec<String> = facts
        .into_iter()
        .filter(|f| seen.insert(f.clone()))
        .collect();
    let joined = unique.join("\n");
    let unique_sliced: String = joined.chars().take(budget).collect();
    let archive_suffix = match archive_id {
        Some(id) => format!("; /compact tool {id} [offset] to inspect original"),
        None => "; original may be unavailable".to_string(),
    };
    format!(
        "{unique_sliced}\n[truncated — structured tool result: {output_len} characters{archive_suffix}]"
    )
}

pub(crate) fn archive_session_key(session_path: &str) -> String {
    use sha2::{Digest, Sha256};
    let resolved = resolve_path(session_path).to_lowercase();
    let digest = Sha256::digest(resolved.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect::<String>()[..32].to_string()
}

pub(crate) fn archive_tool_output(
    session_path: &str,
    output: &str,
    name: &str,
    is_error: bool,
) -> Option<String> {
    use sha2::{Digest, Sha256};
    if session_path.is_empty()
        || output.chars().count() < 800
        || output.len() > 512 * 1024
    {
        return None;
    }
    let session_id = archive_session_key(session_path);
    let id_input = format!("{}\0{}", name, output);
    let id_digest = Sha256::digest(id_input.as_bytes());
    let id: String = id_digest.iter().map(|b| format!("{b:02x}")).collect::<String>()[..24]
        .to_string();
    let conn = open_rw().ok()?;
    let _ = conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS compaction_tool_archive (session_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, is_error INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(session_id,id))",
    );
    let now = now_ms_i64();
    let _ = conn.execute(
        "INSERT OR IGNORE INTO compaction_tool_archive (session_id,id,name,is_error,body,created_at) VALUES (?1,?2,?3,?4,?5,?6)",
        rusqlite::params![
            session_id,
            id,
            name.chars().take(128).collect::<String>(),
            if is_error { 1 } else { 0 },
            output,
            now
        ],
    );
    let _ = conn.execute(
        "DELETE FROM compaction_tool_archive WHERE created_at < ?1",
        rusqlite::params![now - 30 * 86400_000],
    );
    let _ = conn.execute(
        "DELETE FROM compaction_tool_archive WHERE session_id=?1 AND id NOT IN (SELECT id FROM compaction_tool_archive WHERE session_id=?1 ORDER BY created_at DESC LIMIT 40)",
        rusqlite::params![session_id],
    );
    Some(id)
}

pub(crate) fn read_archived_tool_output(
    session_path: &str,
    id: &str,
    offset: i64,
    page_size: i64,
) -> Option<(String, String, usize, Option<usize>)> {
    if session_path.is_empty()
        || id.len() != 24
        || !id.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    {
        return None;
    }
    let session_id = archive_session_key(session_path);
    let conn = open_rw().ok()?;
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT name,body FROM compaction_tool_archive WHERE session_id=?1 AND id=?2",
            rusqlite::params![session_id, id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .ok();
    let (name, body) = row?;
    let total = body.chars().count();
    let at = (offset.max(0) as usize).min(total);
    let page = page_size.clamp(200, 5000) as usize;
    let end = (at + page).min(total);
    let text: String = body.chars().skip(at).take(end - at).collect();
    let next = if end < total { Some(end) } else { None };
    Some((name, text, total, next))
}

pub(crate) fn session_file_path(req: &TurnRequest) -> Option<String> {
    let conn = open_rw().ok()?;
    conn.query_row(
        "SELECT file_path FROM sessions WHERE id = ?1",
        rusqlite::params![req.session_id],
        |r| r.get::<_, String>(0),
    )
    .ok()
    .filter(|s| !s.is_empty())
}

pub(crate) fn strip_old_tool_results(session_path: Option<&str>, messages: &mut Vec<Value>) {
    const KEEP_CYCLES: usize = 2;
    const ROUTINE: &[&str] = &[
        "read_file",
        "read",
        "list_directory",
        "list_dir",
        "grep",
        "grep_search",
        "glob",
        "view_file",
        "view",
    ];
    let mut id_to_name: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for m in messages.iter() {
        if m.get("role").and_then(|r| r.as_str()) == Some("assistant") {
            if let Some(calls) = m.get("tool_calls").and_then(|v| v.as_array()) {
                for tc in calls {
                    let id = tc.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let name = tc
                        .pointer("/function/name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if !id.is_empty() {
                        id_to_name.insert(id.to_string(), name.to_string());
                    }
                }
            }
        }
    }
    let mut tool_seen: usize = 0;
    for idx in (0..messages.len()).rev() {
        let is_tool = messages[idx].get("role").and_then(|r| r.as_str()) == Some("tool");
        if !is_tool {
            continue;
        }
        tool_seen += 1;
        let name = messages[idx]
            .get("tool_call_id")
            .and_then(|v| v.as_str())
            .and_then(|id| id_to_name.get(id))
            .cloned()
            .unwrap_or_default();
        let keep_cycles = if ROUTINE.contains(&name.as_str()) {
            (KEEP_CYCLES - 1).max(1)
        } else {
            KEEP_CYCLES
        };
        if tool_seen <= keep_cycles {
            continue;
        }
        let Some(content) = messages[idx].get("content").and_then(|v| v.as_str()).map(|s| s.to_string()) else {
            continue;
        };
        if content.contains("[truncated —") || content.contains("[Error truncated]") {
            continue;
        }
        if content.chars().count() <= 1200 {
            continue;
        }
        let archive_id = session_path
            .and_then(|sp| archive_tool_output(sp, &content, &name, false));
        let compacted =
            format_tool_evidence(&content, &name, false, 1200, archive_id.as_deref());
        messages[idx]["content"] = Value::String(compacted);
    }
}

pub(crate) fn maybe_compact(req: &TurnRequest, messages: &mut Vec<Value>, seqs: &mut Vec<i64>) {
    if messages.len() <= 10 {
        return;
    }
    let sys_est = est_tokens_text(&req.system_prompt);
    let total: i64 = sys_est + messages.iter().map(msg_est).sum::<i64>();
    let is_anthropic = req.provider_type.to_lowercase().contains("anthropic");
    let reserve = compaction_reserve_for(&req.session_id);
    let threshold = compute_threshold_full(
        effective_model_limit(req),
        req.working_limit,
        reserve,
        is_anthropic,
    );
    if total <= threshold {
        return;
    }
    let previous: Vec<Value> = messages
        .iter()
        .filter(|m| is_summary_text_value(m))
        .cloned()
        .collect();
    let filtered_pairs: Vec<(Value, i64)> = messages
        .iter()
        .cloned()
        .zip(seqs.iter().copied().chain(std::iter::repeat(0)))
        .filter(|(m, _)| !is_summary_text_value(m))
        .collect();
    let filtered: Vec<Value> = filtered_pairs.iter().map(|(m, _)| m.clone()).collect();
    let filtered_seqs: Vec<i64> = filtered_pairs.iter().map(|(_, s)| *s).collect();
    let keep_budget = (threshold * 75 / 100) - 4000;
    let ests: Vec<i64> = filtered.iter().map(msg_est).collect();
    let keep_count = if total > threshold {
        select_keep_count(&ests, 20, keep_budget)
    } else {
        20.min(filtered.len() as i64)
    };
    let mut keep_index = (filtered.len() as i64 - keep_count).max(0) as usize;
    while keep_index < filtered.len()
        && filtered[keep_index].get("role").and_then(|r| r.as_str()) == Some("tool")
    {
        keep_index += 1;
    }
    let mut to_summarize: Vec<Value> = previous;
    to_summarize.extend(filtered[..keep_index].iter().cloned());
    let mut moved_from_keep: usize = 0;
    let mut to_keep: Vec<Value> = filtered[keep_index..].to_vec();
    let mut keep_tokens: i64 = to_keep.iter().map(msg_est).sum();
    while keep_tokens > keep_budget && !to_keep.is_empty() {
        let moved = to_keep.remove(0);
        keep_tokens -= msg_est(&moved);
        to_summarize.push(moved);
        moved_from_keep += 1;
    }
    while !to_keep.is_empty()
        && to_keep[0].get("role").and_then(|r| r.as_str()) == Some("tool")
    {
        let moved = to_keep.remove(0);
        to_summarize.push(moved);
        moved_from_keep += 1;
    }
    let final_keep_start = keep_index + moved_from_keep;
    let through_seq: i64 = filtered_seqs[..final_keep_start.min(filtered_seqs.len())]
        .iter()
        .copied()
        .max()
        .unwrap_or(0);
    let mut appended_latest_user = false;
    if let Some(latest_user) = messages.iter().rev().find(|m| {
        m.get("role").and_then(|r| r.as_str()) == Some("user") && !is_summary_text_value(m)
    }) {
        let lu_text = content_text_of(latest_user);
        let present = to_keep.iter().any(|m| {
            m.get("role").and_then(|r| r.as_str()) == Some("user")
                && content_text_of(m) == lu_text
        });
        if !present {
            to_keep.push(serde_json::json!({
                "role": "user",
                "content": lu_text.chars().take(1200).collect::<String>(),
            }));
            appended_latest_user = true;
        }
    }
    let (summary, used_fallback) = if to_summarize.is_empty() {
        ("No earlier messages needed summarization.".to_string(), false)
    } else {
        summarize_messages(req, &to_summarize)
    };
    let before_count = messages.len();
    let mut result: Vec<Value> = vec![serde_json::json!({
        "role": "user",
        "content": format!("[System Conversation Summary]:\n{summary}"),
    })];
    result.extend(to_keep.iter().cloned());
    preserve_context_facts(messages, &mut result);
    let (quality_passed, quality_score, _q_missing, _q_warnings) =
        validate_compaction_quality(messages, &result);
    if crate::remember_auto::auto_memory_enabled()
        && !used_fallback
        && req.subagent.is_none()
        && !to_summarize.is_empty()
        && !summary.trim().is_empty()
    {
        let _ = crate::remember_auto::remember_store_compaction_summary(
            &req.workspace,
            &req.session_id,
            through_seq,
            &summary,
            quality_score,
            quality_passed,
            &req.provider_model,
        );
    }
    let tokens_after: i64 = sys_est + result.iter().map(msg_est).sum::<i64>();
    if let Ok(conn) = open_rw() {
        ensure_compaction_fallback_column(&conn);
        let _ = conn.execute(
            "INSERT INTO compaction_events (id,session_id,timestamp,strategy,messages_before,messages_after,tokens_before,tokens_after,summary,summary_tokens,reason,used_fallback,through_seq,quality_passed,quality_score) VALUES (?1,?2,?3,'summarization',?4,?5,?6,?7,?8,?9,'token_threshold',?10,?11,?12,?13)",
            rusqlite::params![
                new_uuid(),
                req.session_id,
                now_ms_i64(),
                before_count as i64,
                result.len() as i64,
                total,
                tokens_after,
                summary,
                est_tokens_text(&summary),
                if used_fallback { 1i64 } else { 0i64 },
                through_seq,
                if quality_passed { 1i64 } else { 0i64 },
                quality_score,
            ],
        );
    }
    // TS eviction-time work-ledger persistence: write the compact summary
    // next to the session placeholder so work state survives later compaction.
    if req.subagent.is_none() {
        if let Some(session_path) = session_file_path(req) {
            let ledger = format!(
                "# Work ledger\n\nUpdated: {}\n\n{}\n",
                crate::browser_tools::ms_to_iso8601(now_ms_i64()),
                summary
            );
            if let Some(parent) = std::path::Path::new(&session_path).parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = std::fs::write(format!("{session_path}.ledger.md"), ledger);
        }
    }
    {
        let mut new_seqs: Vec<i64> = vec![0];
        new_seqs.extend(
            filtered_seqs[final_keep_start.min(filtered_seqs.len())..].iter().copied(),
        );
        if appended_latest_user {
            new_seqs.push(0);
        }
        *seqs = new_seqs;
    }
    *messages = result;
}

pub(crate) fn load_history_messages(req: &TurnRequest) -> Result<(Vec<Value>, Vec<i64>), String> {
    // Watermark reuse (slice 75): if a previous compaction recorded a
    // through_seq, skip summarized DB rows and prepend its summary
    // instead of re-summarizing the same prefix every turn.
    let mut watermark_seq: i64 = 0;
    let mut watermark_summary = String::new();
    if let Ok(wconn) = open_rw() {
        ensure_compaction_fallback_column(&wconn);
        if let Ok((summary, through)) = wconn.query_row(
            "SELECT summary, through_seq FROM compaction_events WHERE session_id = ?1 AND through_seq > 0 ORDER BY timestamp DESC LIMIT 1",
            rusqlite::params![req.session_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
        ) {
            watermark_seq = through;
            watermark_summary = summary;
        }
    }
    let conn = Connection::open_with_flags(
        &current_config().db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare("SELECT role, content, sequence_order FROM messages WHERE session_id = ?1 ORDER BY sequence_order ASC")
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(rusqlite::params![req.session_id])
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    let mut seqs: Vec<i64> = Vec::new();
    if watermark_seq > 0 && !watermark_summary.is_empty() {
        out.push(serde_json::json!({
            "role": "user",
            "content": format!("[System Conversation Summary]:\n{}", watermark_summary),
        }));
        seqs.push(0);
    }
    while let Ok(Some(row)) = rows.next() {
        let role: String = row.get(0).unwrap_or_default();
        let content: String = row.get(1).unwrap_or_default();
        let seq: i64 = row.get(2).unwrap_or(0);
        if watermark_seq > 0 && seq <= watermark_seq {
            continue;
        }
        if matches!(role.as_str(), "user" | "assistant" | "system") {
            out.push(serde_json::json!({"role": role, "content": text_of_stored(&content)}));
            seqs.push(seq);
        }
    }
    Ok((out, seqs))
}
