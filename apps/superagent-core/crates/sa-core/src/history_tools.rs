// Session inspection + history/pinned-knowledge search family.
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use crate::bg_tools::session_working_dir_public;
use crate::shared_tools::import_legacy_pinned;
use crate::host::{
    current_config, inside_root, open_rw, text_of_stored, TurnRequest, MEMORY_SCHEMA,
};

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn take_utf16(text: &str, max_units: usize) -> String {
    let mut out = String::new();
    let mut units = 0;
    for ch in text.chars() {
        let n = ch.len_utf16();
        if units + n > max_units {
            break;
        }
        out.push(ch);
        units += n;
    }
    out
}

fn tail_utf16(text: &str, max_units: usize) -> String {
    let total = utf16_len(text);
    if total <= max_units {
        return text.to_string();
    }
    let skip = total - max_units;
    let mut units = 0;
    for (idx, ch) in text.char_indices() {
        let n = ch.len_utf16();
        if units >= skip {
            return text[idx..].to_string();
        }
        if units + n > skip {
            return text[idx + ch.len_utf8()..].to_string();
        }
        units += n;
    }
    String::new()
}

fn extract_session_token(raw: &str) -> String {
    static SESSION_ID_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = SESSION_ID_RE
        .get_or_init(|| regex::Regex::new(r"(?i)sess_\d+_[A-Za-z0-9]+").expect("session id regex"));
    if let Some(found) = re.find(raw) {
        return found.as_str().to_string();
    }
    raw.trim()
        .trim_matches(|c| matches!(c, '`' | '"' | '\''))
        .to_string()
}

pub(crate) fn execute_inspect_session(req: &TurnRequest, args: &Value) -> (String, bool) {
    let raw = args
        .get("session")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if raw.trim().is_empty() {
        return (
            "Error: The 'session' parameter is required.".to_string(),
            true,
        );
    }
    let session_id = extract_session_token(&raw);
    let include_messages = args
        .get("include_messages")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let limit = args
        .get("message_limit")
        .and_then(|v| v.as_i64())
        .unwrap_or(8)
        .clamp(1, 50);
    let conn = match Connection::open_with_flags(
        &current_config().db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    ) {
        Ok(c) => c,
        Err(e) => {
            return (
                format!("Error inspecting session \"{raw}\": {e}"),
                true,
            )
        }
    };
    let workspace = &req.workspace;
    let target_lower = session_id.to_lowercase();
    let is_generic_recent = session_id.is_empty()
        || matches!(
            target_lower.as_str(),
            "recent" | "latest" | "cek sesi" | "check session" | "inspect session" | "lihat sesi"
        );
    let mut resolved_id: Option<String> = None;
    if is_generic_recent {
        resolved_id = conn
            .query_row(
                "SELECT id FROM sessions WHERE working_directory = ?1 ORDER BY last_modified DESC LIMIT 1",
                rusqlite::params![workspace],
                |r| r.get::<_, String>(0),
            )
            .ok();
    }
    if resolved_id.is_none() && !session_id.is_empty() {
        resolved_id = conn
            .query_row(
                "SELECT id FROM sessions WHERE id = ?1",
                rusqlite::params![session_id],
                |r| r.get::<_, String>(0),
            )
            .ok();
    }
    if resolved_id.is_none() {
        let query = if session_id.is_empty() {
            raw.trim().to_string()
        } else {
            session_id.clone()
        };
        let like = format!("%{query}%");
        resolved_id = conn
            .query_row(
                "SELECT id FROM sessions WHERE working_directory = ?1 AND (id = ?2 OR id LIKE ?3 OR display_name LIKE ?3 OR file_path LIKE ?3) ORDER BY last_modified DESC LIMIT 1",
                rusqlite::params![workspace, query, like],
                |r| r.get::<_, String>(0),
            )
            .ok();
    }
    let (session_id, display_name, working_directory, message_count, last_modified_iso) = match resolved_id {
        Some(id) => {
            let row = conn.query_row(
                "SELECT display_name, working_directory, message_count, strftime('%Y-%m-%dT%H:%M:%fZ', last_modified/1000.0, 'unixepoch') FROM sessions WHERE id = ?1",
                rusqlite::params![id],
                |row| {
                    Ok((
                        row.get::<_, String>(0).unwrap_or_default(),
                        row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                        row.get::<_, i64>(2).unwrap_or(0),
                        row.get::<_, String>(3).unwrap_or_default(),
                    ))
                },
            );
            match row {
                Ok((display_name, working_directory, message_count, last_modified_iso)) => (
                    id,
                    display_name,
                    working_directory,
                    message_count,
                    last_modified_iso,
                ),
                Err(e) => {
                    return (
                        format!("Error inspecting session \"{raw}\": {e}"),
                        true,
                    )
                }
            }
        }
        None => {
            let mut recent_lines: Vec<String> = Vec::new();
            if let Ok(mut stmt) = conn.prepare(
                "SELECT id, display_name, working_directory FROM sessions WHERE working_directory = ?1 ORDER BY last_modified DESC LIMIT 5",
            ) {
                if let Ok(mut rows) = stmt.query(rusqlite::params![workspace]) {
                    while let Ok(Some(r)) = rows.next() {
                        let id: String = r.get(0).unwrap_or_default();
                        let name: String = r.get(1).unwrap_or_default();
                        let wd: String = r.get(2).unwrap_or_default();
                        recent_lines.push(format!(
                            "- {} ({} | {})",
                            id,
                            if name.is_empty() { "Untitled" } else { &name },
                            if wd.is_empty() { "N/A" } else { &wd }
                        ));
                    }
                }
            }
            let mut msg = format!(
                "Session \"{}\" could not be found in history database or local storage.",
                raw
            );
            if !recent_lines.is_empty() {
                msg.push_str("\n\nRecent active sessions available:\n");
                msg.push_str(&recent_lines.join("\n"));
            }
            return (msg, false);
        }
    };
    let mut lines: Vec<String> = vec![
        format!("Session: {session_id}"),
        format!("Working directory: {working_directory}"),
        format!("Display name: {display_name}"),
        format!("Messages: {message_count} (last modified {last_modified_iso})"),
    ];
    if include_messages {
        lines.push("--- recent messages ---".to_string());
        let mut stmt = match conn.prepare(
            "SELECT role, content FROM messages WHERE session_id = ?1 ORDER BY sequence_order DESC LIMIT ?2",
        ) {
            Ok(s) => s,
            Err(e) => {
                return (
                    format!("Error inspecting session \"{raw}\": {e}"),
                    true,
                )
            }
        };
        let mut recent: Vec<String> = Vec::new();
        if let Ok(mut rows) = stmt.query(rusqlite::params![session_id, limit]) {
            while let Ok(Some(row)) = rows.next() {
                let role: String = row.get(0).unwrap_or_default();
                let content: String = row.get(1).unwrap_or_default();
        let shown: String = take_utf16(&text_of_stored(&content), 300);
                recent.push(format!("[{role}] {shown}"));
            }
        }
        recent.reverse();
        lines.extend(recent);
    }
    (lines.join("\n"), false)
}

fn history_search_rows(query: &str, limit: usize) -> Vec<(String, String, String, i64, String)> {
    let Ok(conn) = Connection::open_with_flags(
        &current_config().db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    ) else {
        return Vec::new();
    };
    let clean: String = query
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c.is_whitespace() {
                c
            } else {
                ' '
            }
        })
        .collect();
    let tokens: Vec<&str> = clean.split_whitespace().collect();
    if !tokens.is_empty() {
        let fts_query = tokens
            .iter()
            .map(|t| format!("{t}*"))
            .collect::<Vec<_>>()
            .join(" ");
        if let Ok(mut stmt) = conn.prepare(
            "SELECT f.session_id, f.role, f.content, m.timestamp, s.display_name FROM messages_fts f JOIN messages m ON f.rowid = m.id JOIN sessions s ON f.session_id = s.id WHERE messages_fts MATCH ?1 ORDER BY m.timestamp DESC LIMIT ?2",
        ) {
            if let Ok(rows) = stmt.query(rusqlite::params![fts_query, limit as i64]) {
                let mut out: Vec<(String, String, String, i64, String)> = Vec::new();
                let mut rows = rows;
                while let Ok(Some(row)) = rows.next() {
                    out.push((
                        row.get(0).unwrap_or_default(),
                        row.get(1).unwrap_or_default(),
                        row.get(2).unwrap_or_default(),
                        row.get(3).unwrap_or(0),
                        row.get(4).unwrap_or_default(),
                    ));
                }
                if !out.is_empty() {
                    return out;
                }
            }
        }
    }
    let pattern = format!("%{query}%");
    let mut out: Vec<(String, String, String, i64, String)> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT m.session_id, m.role, m.content, m.timestamp, s.display_name FROM messages m JOIN sessions s ON m.session_id = s.id WHERE m.content LIKE ?1 ORDER BY m.timestamp DESC LIMIT ?2",
    ) {
        if let Ok(mut rows) = stmt.query(rusqlite::params![pattern, limit as i64]) {
            while let Ok(Some(row)) = rows.next() {
                out.push((
                    row.get(0).unwrap_or_default(),
                    row.get(1).unwrap_or_default(),
                    row.get(2).unwrap_or_default(),
                    row.get(3).unwrap_or(0),
                    row.get(4).unwrap_or_default(),
                ));
            }
        }
    }
    out
}

fn history_search_debug_prefix(
    query: &str,
    cross: bool,
    terms: &[&str],
    matched_rows: usize,
) -> String {
    let terms_json = serde_json::to_string(terms).unwrap_or_else(|_| "[]".to_string());
    format!(
        "[DEBUG LOGS]\n[DEBUG] Starting history search for query: \"{query}\" (isMulti: false, crossSession: {cross})\n[DEBUG] Tokenized query terms: {terms_json}\n[DEBUG] Native FTS keyword search matched {matched_rows} message row(s).\n[DEBUG] Ranking: hybrid BM25+subsequence over native FTS matches (ties: timestamp DESC)."
    )
}

fn rank_history_rows(
    mut rows: Vec<(String, String, String, i64, String)>,
    query: &str,
) -> Vec<(String, String, String, i64, String)> {
    if rows.len() <= 1 {
        return rows;
    }
    let terms = pinned_query_terms(query);
    if terms.is_empty() {
        return rows;
    }
    let num_docs = rows.len();
    let lengths: Vec<f64> = rows
        .iter()
        .map(|(_, _, content, _, _)| content.split_whitespace().count().max(1) as f64)
        .collect();
    let avg_doc_length = lengths.iter().sum::<f64>() / num_docs as f64;
    let mut doc_freqs: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for (_, _, content, _, _) in &rows {
        let lower = content.to_lowercase();
        for term in &terms {
            if lower.contains(term.as_str()) || pinned_subsequence(&lower, term) {
                *doc_freqs.entry(term.clone()).or_insert(0) += 1;
            }
        }
    }
    let mut scored: Vec<(f64, i64, usize)> = rows
        .iter()
        .enumerate()
        .map(|(i, (_, _, content, ts, _))| {
            let s = lexical_bm25_score(content, "", &terms, &doc_freqs, num_docs, lengths[i], avg_doc_length);
            (s, *ts, i)
        })
        .collect();
    scored.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.1.cmp(&a.1))
    });
    let mut out = Vec::with_capacity(rows.len());
    for (_, _, idx) in scored {
        out.push(std::mem::take(&mut rows[idx]));
    }
    out
}

pub(crate) fn execute_search_history(req: &TurnRequest, args: &Value) -> (String, bool) {
    let query = args
        .get("query")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if query.is_empty() {
        return ("Error: query parameter is required.".to_string(), true);
    }
    let cross = args
        .get("cross_session")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let debug = args
        .get("debug")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let rows = rank_history_rows(history_search_rows(&query, 150), &query);
    let mut lines: Vec<String> = Vec::new();
    for (session_id, role, content, timestamp, _display) in &rows {
        if !cross {
            let wd = session_working_dir_public(session_id);
            if wd.is_empty() || !inside_root(&req.workspace, &wd) {
                continue;
            }
        }
        let shown: String = take_utf16(&content, 150);
        lines.push(format!("- [{role}] {session_id} @{timestamp}: {shown}"));
        if lines.len() >= 20 {
            break;
        }
    }
    let result = if lines.is_empty() {
        ("No results found.".to_string(), false)
    } else {
        (lines.join("\n"), false)
    };
    if debug {
        let clean: String = query
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c.is_whitespace() {
                    c
                } else {
                    ' '
                }
            })
            .collect();
        let terms: Vec<&str> = clean.split_whitespace().collect();
        let prefix = history_search_debug_prefix(&query, cross, &terms, rows.len());
        return (format!("{prefix}\n\n{}", result.0), result.1);
    }
    result
}

struct PinnedEntryRow {
    content: String,
    role: String,
    agent_tag: Option<Value>,
    tag: Option<String>,
    source_session_path: String,
    working_directory: String,
    preview: String,
    pinned_at: i64,
}

fn pinned_entry_rows(conn: &Connection, limit: usize) -> Vec<PinnedEntryRow> {
    let mut rows: Vec<PinnedEntryRow> = Vec::new();
    let limit_i = limit.min(i32::MAX as usize) as i64;
    if let Ok(mut stmt) = conn.prepare(
        "SELECT content, role, agent_tag, tag, source_session_path, working_directory, preview, COALESCE(pinned_at, 0) FROM memory_records WHERE kind = 'pinned' ORDER BY pinned_at DESC LIMIT ?1",
    ) {
        if let Ok(mut rs) = stmt.query(rusqlite::params![limit_i]) {
            while let Ok(Some(r)) = rs.next() {
                let agent_tag_raw: Option<String> = r.get::<_, Option<String>>(2).ok().flatten();
                rows.push(PinnedEntryRow {
                    content: r.get::<_, String>(0).unwrap_or_default(),
                    role: r.get::<_, String>(1).unwrap_or_default(),
                    agent_tag: agent_tag_raw.and_then(|t| {
                        if t == "null" {
                            None
                        } else {
                            serde_json::from_str::<Value>(&t).ok()
                        }
                    }),
                    tag: r.get::<_, Option<String>>(3).ok().flatten(),
                    source_session_path: r.get::<_, String>(4).unwrap_or_default(),
                    working_directory: r.get::<_, String>(5).unwrap_or_default(),
                    preview: r.get::<_, Option<String>>(6).ok().flatten().unwrap_or_default(),
                    pinned_at: r.get::<_, i64>(7).unwrap_or(0),
                });
            }
        }
    }
    rows
}

fn pinned_path_eq(a: &str, b: &str) -> bool {
    fn norm(s: &str) -> String {
        s.trim().replace('\\', "/").trim_end_matches('/').to_lowercase()
    }
    norm(a) == norm(b)
}

fn pinned_subsequence(content_lower: &str, term: &str) -> bool {
    let mut last: Option<usize> = None;
    for ch in term.chars() {
        let from = last.map(|i| i + ch.len_utf8()).unwrap_or(0);
        match content_lower[from.min(content_lower.len())..].find(ch) {
            Some(off) => last = Some(from + off),
            None => return false,
        }
    }
    true
}

fn pinned_query_terms(query: &str) -> Vec<String> {
    const STOP_WORDS: &[&str] = &[
        "a", "an", "the", "and", "or", "but", "if", "then", "else", "of", "at", "by", "for",
        "with", "about", "against", "between", "into", "through", "during", "before", "after",
        "above", "below", "to", "from", "up", "down", "in", "out", "on", "off", "over", "under",
        "again", "further", "once", "here", "there", "when", "where", "why", "how", "all", "any",
        "both", "each", "few", "more", "most", "other", "some", "such", "no", "nor", "not", "only",
        "own", "same", "so", "than", "too", "very", "can", "will", "just", "should", "now",
    ];
    let cleaned: String = query
        .to_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-' || c.is_whitespace())
        .collect();
    let terms: Vec<String> = cleaned
        .split_whitespace()
                .filter(|k| utf16_len(k) > 1 && !STOP_WORDS.contains(k))
        .map(|s| s.to_string())
        .collect();
    if terms.is_empty() {
        query
            .to_lowercase()
            .split_whitespace()
            .map(|s| s.to_string())
            .collect()
    } else {
        terms
    }
}

fn lexical_bm25_score(
    content_raw: &str,
    tag_raw: &str,
    terms: &[String],
    doc_freqs: &std::collections::HashMap<String, usize>,
    num_docs: usize,
    doc_length: f64,
    avg_doc_length: f64,
) -> f64 {
    let content = content_raw.to_lowercase();
    let tag = tag_raw.to_lowercase();
    let k1 = 1.2f64;
    let b = 0.75f64;
    let mut score = 0.0f64;
    for term in terms {
        let df = *doc_freqs.get(term).unwrap_or(&0) as f64;
        let n = num_docs as f64;
        let idf = ((n - df + 0.5) / (df + 0.5) + 1.0).ln();
        let mut tf = 0.0f64;
        let mut penalty = 1.0f64;
        if !tag.is_empty() && tag.contains(term.as_str()) {
            tf += 3.0;
        }
        if content.contains(term.as_str()) {
            let mut pos = 0usize;
            while let Some(off) = content[pos..].find(term.as_str()) {
                tf += 1.0;
                pos += off + term.len();
            }
        } else if pinned_subsequence(&content, term) {
            tf = 1.0;
            penalty = 0.4;
        }
        if tf > 0.0 {
            let adjusted = tf * penalty;
            let denom_len = if avg_doc_length == 0.0 { 1.0 } else { avg_doc_length };
            let tf_weight =
                (adjusted * (k1 + 1.0)) / (adjusted + k1 * (1.0 - b + b * (doc_length / denom_len)));
            score += idf * tf_weight;
        }
    }
    score
}

fn pinned_bm25_score(
    entry: &PinnedEntryRow,
    terms: &[String],
    doc_freqs: &std::collections::HashMap<String, usize>,
    num_docs: usize,
    doc_length: f64,
    avg_doc_length: f64,
) -> f64 {
    let tag = entry.tag.as_deref().unwrap_or("");
    lexical_bm25_score(&entry.content, tag, terms, doc_freqs, num_docs, doc_length, avg_doc_length)
}

pub(crate) fn execute_search_pinned_knowledge(req: &TurnRequest, args: &Value) -> (String, bool) {
    let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
    if query.is_empty() {
        return ("Error: query parameter is required.".to_string(), true);
    }
    let wd_arg = args
        .get("working_directory")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let wd_filter = if wd_arg.is_empty() {
        req.workspace.as_str()
    } else {
        wd_arg
    };
    let tag_filter = args.get("tag").and_then(|v| v.as_str()).unwrap_or("");
    let limit: usize = match args.get("limit").and_then(|v| v.as_f64()) {
        Some(f) if f.is_finite() && f.trunc() >= 1.0 => f.trunc() as usize,
        _ => 20,
    };
    let conn = match open_rw() {
        Ok(c) => c,
        Err(e) => {
            return (
                format!("Error searching pinned knowledge: {e}"),
                true,
            )
        }
    };
    let _ = conn.execute_batch(MEMORY_SCHEMA);
    import_legacy_pinned(&conn);
    let all = pinned_entry_rows(&conn, usize::MAX);
    let filtered: Vec<&PinnedEntryRow> = all
        .iter()
        .filter(|e| pinned_path_eq(&e.working_directory, wd_filter))
        .filter(|e| {
            tag_filter.is_empty()
                || e.tag
                    .as_deref()
                    .map(|t| t.eq_ignore_ascii_case(tag_filter))
                    .unwrap_or(false)
        })
        .collect();
    let terms = pinned_query_terms(query);
    let num_docs = filtered.len();
    let mut doc_freqs: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for term in &terms {
        let mut freq = 0usize;
        for e in &filtered {
            let c = e.content.to_lowercase();
            let t = e.tag.clone().unwrap_or_default().to_lowercase();
            if c.contains(term.as_str()) || t.contains(term.as_str()) {
                freq += 1;
            } else if pinned_subsequence(&c, term) {
                freq += 1;
            }
        }
        doc_freqs.insert(term.clone(), freq);
    }
    let word_count = |text: &str| text.split_whitespace().count() as f64;
    let total_length: f64 = filtered.iter().map(|e| word_count(&e.content)).sum();
    let avg_doc_length = if num_docs > 0 {
        total_length / num_docs as f64
    } else {
        1.0
    };
    let mut scored: Vec<(&PinnedEntryRow, f64)> = filtered
        .iter()
        .map(|e| {
            (
                *e,
                pinned_bm25_score(e, &terms, &doc_freqs, num_docs, word_count(&e.content), avg_doc_length),
            )
        })
        .filter(|(_, s)| *s > 0.0)
        .collect();
    scored.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(b.0.pinned_at.cmp(&a.0.pinned_at))
    });
    scored.truncate(limit);
    if scored.is_empty() {
        return (
            format!("No pinned knowledge entries found for: \"{query}\""),
            false,
        );
    }
    let mut lines: Vec<String> = Vec::new();
    lines.push(format!(
        "📌 Found {} pinned knowledge entries for \"{}\":\n",
        scored.len(),
        query
    ));
    for (i, (e, _)) in scored.iter().enumerate() {
        let tag_str = match &e.tag {
            Some(t) if !t.is_empty() => format!(" #{}", t),
            _ => String::new(),
        };
        let agent_str = match &e.agent_tag {
            Some(tag) => {
                let tier = tag.get("tier").and_then(|v| v.as_str()).unwrap_or("");
                let sub = tag.get("subagentType").and_then(|v| v.as_str()).unwrap_or("");
                if sub.is_empty() {
                    format!(" [{}]", tier)
                } else {
                    format!(" [{}:{}]", tier, sub)
                }
            }
            None => String::new(),
        };
        lines.push(format!(
            "[{}] {}{}{}",
            i + 1,
            e.role.to_uppercase(),
            agent_str,
            tag_str
        ));
        let preview_src = if e.preview.is_empty() {
            e.content.as_str()
        } else {
            e.preview.as_str()
        };
        let preview_flat: String = preview_src.chars().map(|c| if c == '\n' { ' ' } else { c }).collect();
        lines.push(format!(
            "    {}",
            take_utf16(&preview_flat, 200)
        ));
        lines.push(format!("    📁 Session: {}", e.source_session_path));
        lines.push(format!("    📂 Project: {}", e.working_directory));
        lines.push(String::new());
    }
    lines.push(
        "Tip: Use load_pinned_session(session_path) to read the full conversation from any of these sessions."
            .to_string(),
    );
    (lines.join("\n"), false)
}

fn pinned_transcript_from_messages(msgs: &[Value]) -> Option<String> {
    let mut lines: Vec<String> = Vec::new();
    for m in msgs {
        let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
        if role == "user" || role == "assistant" {
            let content = match m.get("content") {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Null) | None => String::new(),
                Some(other) => other.to_string(),
            };
            lines.push(format!("[{}]: {}", role.to_uppercase(), content));
        }
    }
    let joined = lines.join("\n\n");
    if joined.is_empty() {
        None
    } else {
        Some(joined)
    }
}

pub(crate) fn execute_load_pinned_session(args: &Value) -> (String, bool) {
    let session_path = args
        .get("session_path")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if session_path.is_empty() {
        return ("Error: session_path parameter is required.".to_string(), true);
    }
    let max_chars: usize = match args.get("max_chars").and_then(|v| v.as_f64()) {
        Some(f) if f.is_finite() && f.trunc() >= 1.0 => f.trunc() as usize,
        _ => 30000,
    };
    let conn_opt = open_rw().ok();
    if let Some(c) = &conn_opt {
        let _ = c.execute_batch(MEMORY_SCHEMA);
        import_legacy_pinned(c);
    }
    let entries: Vec<PinnedEntryRow> = match &conn_opt {
        Some(c) => pinned_entry_rows(c, 500),
        None => Vec::new(),
    };
    // TS primary path: JSON transcript file at the session path.
    let mut transcript: Option<String> = None;
    if let Ok(text) = std::fs::read_to_string(session_path) {
        if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
            let msgs: Option<&Vec<Value>> = match &parsed {
                Value::Object(_) => parsed
                    .get("messages")
                    .and_then(|v| v.as_array()),
                Value::Array(_) => parsed.as_array(),
                _ => None,
            };
            if let Some(msgs) = msgs {
                transcript = pinned_transcript_from_messages(msgs);
            }
        }
    }
    // Slice fallback (U140): the same session's SQLite messages.
    if transcript.is_none() {
        if let Some(c) = &conn_opt {
            if let Ok(mut stmt) = c.prepare(
                "SELECT s.id FROM sessions s WHERE s.file_path = ?1 OR REPLACE(s.file_path, '\\', '/') = REPLACE(?1, '\\', '/') LIMIT 1",
            ) {
                let sid: Option<String> = stmt
                    .query_row(rusqlite::params![session_path], |r| {
                        r.get::<_, String>(0)
                    })
                    .ok();
                if let Some(sid) = sid {
                    if let Ok(mut mstmt) = c.prepare(
                        "SELECT role, content FROM messages WHERE session_id = ?1 ORDER BY sequence_order ASC, id ASC",
                    ) {
                        let mut msgs: Vec<Value> = Vec::new();
                        if let Ok(mut rs) = mstmt.query(rusqlite::params![sid]) {
                            while let Ok(Some(r)) = rs.next() {
                                msgs.push(serde_json::json!({
                                    "role": r.get::<_, String>(0).unwrap_or_default(),
                                    "content": r.get::<_, String>(1).unwrap_or_default(),
                                }));
                            }
                        }
                        transcript = pinned_transcript_from_messages(&msgs);
                    }
                }
            }
        }
    }
    let Some(mut transcript) = transcript else {
        return (
            format!(
                "Error: Could not read session at {session_path}. File may not exist or is corrupted."
            ),
            true,
        );
    };
    if utf16_len(&transcript) > max_chars {
        transcript = format!(
            "... [earlier content truncated] ...\n\n{}",
            tail_utf16(&transcript, max_chars)
        );
    }
    let pinned_from: Vec<&PinnedEntryRow> = entries
        .iter()
        .filter(|e| pinned_path_eq(&e.source_session_path, session_path))
        .collect();
    let mut header = format!("📁 SESSION TRANSCRIPT: {session_path}\n");
    if !pinned_from.is_empty() {
        header.push_str(&format!(
            "📌 {} pinned message(s) from this session:\n",
            pinned_from.len()
        ));
        for p in pinned_from.iter().take(5) {
            let tag_str = match &p.tag {
                Some(t) if !t.is_empty() => format!(" #{}", t),
                _ => String::new(),
            };
            header.push_str(&format!(
                "  - [{}] {}{}\n",
                p.role,
                take_utf16(&p.preview, 100),
                tag_str
            ));
        }
    }
    header.push_str(&format!("\n{}\n\n", "─".repeat(60)));
    (format!("{header}{transcript}"), false)
}

#[cfg(test)]
mod utf16_length_tests {
    use super::{pinned_bm25_score, tail_utf16, take_utf16, utf16_len, PinnedEntryRow};

    fn pinned_entry(content: &str) -> PinnedEntryRow {
        PinnedEntryRow {
            content: content.to_string(),
            role: "user".to_string(),
            agent_tag: None,
            tag: None,
            source_session_path: String::new(),
            working_directory: "/workspace".to_string(),
            preview: String::new(),
            pinned_at: 0,
        }
    }

    #[test]
    fn utf16_caps_count_code_units() {
        assert_eq!(utf16_len("abc"), 3);
        assert_eq!(utf16_len("😀"), 2);
        assert_eq!(take_utf16("😀ab", 3), "😀a");
        assert_eq!(take_utf16("😀ab", 2), "😀");
        assert_eq!(take_utf16("😀ab", 1), "");
        assert_eq!(tail_utf16("a😀b", 3), "😀b");
        assert_eq!(tail_utf16("a😀b", 2), "b");
    }

    #[test]
    fn non_ascii_bm25_counts_repeated_terms_despite_byte_offsets() {
        let terms = vec!["数据".to_string()];
        let mut df = std::collections::HashMap::new();
        df.insert("数据".to_string(), 1usize);
        let once = pinned_bm25_score(&pinned_entry("数据"), &terms, &df, 1, 1.0, 1.0);
        let twice = pinned_bm25_score(&pinned_entry("数据 数据"), &terms, &df, 1, 2.0, 2.0);
        assert!(once > 0.0);
        assert!(twice > once, "tf must count both non-ASCII occurrences: {once} vs {twice}");
    }
}

#[cfg(test)]
mod session_query_tests {
    use super::{extract_session_token, history_search_debug_prefix};

    #[test]
    fn extracts_ts_session_ids_and_strips_wrapping_quotes() {
        assert_eq!(
            extract_session_token("Session: `sess_1788744193171_qdfllz`"),
            "sess_1788744193171_qdfllz"
        );
        assert_eq!(
            extract_session_token("path/to/sess_1788744193171_qdfllz.json"),
            "sess_1788744193171_qdfllz"
        );
        assert_eq!(extract_session_token("`sess_seed01`"), "sess_seed01");
        assert_eq!(extract_session_token("  \"recent\"  "), "recent");
        assert_eq!(
            extract_session_token("sess_abc_not_numeric"),
            "sess_abc_not_numeric"
        );
    }

    #[test]
    fn debug_prefix_exposes_ts_debug_wrapper_and_terms() {
        let prefix = history_search_debug_prefix("needle", true, &["needle"], 3);
        assert!(prefix.starts_with("[DEBUG LOGS]\n"));
        assert!(prefix.contains("Starting history search for query: \"needle\""));
        assert!(prefix.contains("crossSession: true"));
        assert!(prefix.contains("Tokenized query terms: [\"needle\"]"));
        assert!(prefix.contains("matched 3 message row(s)"));
        assert!(prefix.contains("hybrid BM25+subsequence"));
    }

    #[test]
    fn hybrid_bm25_ranks_more_relevant_older_row_above_newer_match() {
        let rows = vec![
            (
                "s_new".to_string(),
                "user".to_string(),
                "unrelated filler text mentioning alpha once in passing".to_string(),
                2000,
                "new".to_string(),
            ),
            (
                "s_old".to_string(),
                "user".to_string(),
                "alpha alpha beta beta alpha exact match".to_string(),
                1000,
                "old".to_string(),
            ),
        ];
        let ranked = super::rank_history_rows(rows, "alpha beta");
        assert_eq!(ranked[0].0, "s_old");
        assert_eq!(ranked[1].0, "s_new");
    }
}
