// RMemory tool family: slice-local lexical store, search/save/revise,
// retention/review, archive recovery and native/consolidate gates.
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use rusqlite::Connection;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::host::{
    ask_permission, current_config, iso_canonical, iso_from_ms, iso_parse_ms,
    load_model_config_json, ms_to_iso8601, normalized_project_path, now_ms_i64,
    redact_memory_secrets, request_question, selfdev_config, selfdev_event_get,
    session_granted, sha256_hex, yolo_mode, ToolCallAccum, TurnRequest,
};
use crate::team_tools::{team_arg_i64, team_arg_string};

pub(crate) fn rmemory_project_id(workspace: &str) -> String {
    let normalized = normalized_project_path(workspace);
    let stable = if cfg!(windows) {
        normalized.to_lowercase()
    } else {
        normalized
    };
    format!("p_{}", &sha256_hex(&stable)[..16])
}

struct RmPerf {
    searches: i64,
    errors: i64,
    results: i64,
    cache_hits: i64,
    ingested: i64,
    skipped_duplicates: i64,
    durations: std::collections::VecDeque<i64>,
}

static RM_PERF: OnceLock<Mutex<RmPerf>> = OnceLock::new();

fn rm_perf() -> &'static Mutex<RmPerf> {
    RM_PERF.get_or_init(|| {
        Mutex::new(RmPerf {
            searches: 0,
            errors: 0,
            results: 0,
            cache_hits: 0,
            ingested: 0,
            skipped_duplicates: 0,
            durations: std::collections::VecDeque::new(),
        })
    })
}

fn rm_record_search(ms: i64, count: i64, failed: bool) {
    let mut g = rm_perf().lock().unwrap();
    g.searches += 1;
    if failed {
        g.errors += 1;
    }
    g.results += count.max(0);
    let clamped = ms.clamp(0, 60_000);
    g.durations.push_back(clamped);
    while g.durations.len() > 256 {
        g.durations.pop_front();
    }
}

fn rm_record_ingestion(inserted: i64, duplicates: i64) {
    let mut g = rm_perf().lock().unwrap();
    g.ingested += inserted.max(0);
    g.skipped_duplicates += duplicates.max(0);
}

fn rm_perf_snapshot() -> Value {
    let g = rm_perf().lock().unwrap();
    let mut sorted: Vec<i64> = g.durations.iter().cloned().collect();
    sorted.sort();
    let pct = |p: f64| -> Value {
        if sorted.is_empty() {
            Value::Null
        } else {
            let idx = ((sorted.len() as f64) * p).ceil() as usize;
            let idx = idx.min(sorted.len()).max(1) - 1;
            Value::Number(sorted[idx].into())
        }
    };
    serde_json::json!({
        "searches": g.searches,
        "errors": g.errors,
        "results": g.results,
        "cacheHits": g.cache_hits,
        "ingested": g.ingested,
        "skippedDuplicates": g.skipped_duplicates,
        "latencyMs": {"p50": pct(0.5), "p95": pct(0.95), "samples": sorted.len()}
    })
}

pub(crate) const RMEMORY_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS rmemory_atomic (
  storage_id TEXT PRIMARY KEY,
  logical_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  project_id TEXT,
  content TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rm_atomic_scope ON rmemory_atomic(scope, project_id);
CREATE TABLE IF NOT EXISTS rmemory_revisions (
  revision_storage_id TEXT PRIMARY KEY,
  logical_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  project_id TEXT,
  revision_number INTEGER NOT NULL,
  content TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rmemory_conversations (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  timestamp_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rm_conv_session ON rmemory_conversations(session_id);
CREATE INDEX IF NOT EXISTS idx_rm_conv_project ON rmemory_conversations(project_id);
";

fn rmemory_db_path() -> std::path::PathBuf {
    Path::new(&current_config().config_dir)
        .join("rmemory")
        .join("slice-memories.db")
}

pub(crate) fn open_rmemory_db() -> Result<Connection, String> {
    let path = rmemory_db_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let conn = Connection::open(&path).map_err(|e| e.to_string())?;
    let _ = conn.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;",
    );
    conn.execute_batch(RMEMORY_SCHEMA)
        .map_err(|e| e.to_string())?;
    Ok(conn)
}

#[derive(Clone)]
struct RmAtomic {
    storage_id: String,
    logical_id: String,
    scope: String,
    project_id: Option<String>,
    content: String,
    metadata: Value,
    created_ms: i64,
    updated_ms: i64,
}

fn rm_atomic_from_row(row: &rusqlite::Row) -> rusqlite::Result<RmAtomic> {
    let meta_raw = row.get::<_, String>(5).unwrap_or_default();
    Ok(RmAtomic {
        storage_id: row.get::<_, String>(0)?,
        logical_id: row.get::<_, String>(1).unwrap_or_default(),
        scope: row.get::<_, String>(2).unwrap_or_default(),
        project_id: row.get::<_, Option<String>>(3).ok().flatten(),
        content: row.get::<_, String>(4).unwrap_or_default(),
        metadata: serde_json::from_str(&meta_raw).unwrap_or(Value::Null),
        created_ms: row.get::<_, i64>(6).unwrap_or(0),
        updated_ms: row.get::<_, i64>(7).unwrap_or(0),
    })
}

const RM_ATOMIC_COLS: &str =
    "storage_id, logical_id, scope, project_id, content, metadata_json, created_ms, updated_ms";

fn rm_storage_id(logical_id: &str, scope: &str, project_id: Option<&str>) -> String {
    match (scope, project_id) {
        ("project", Some(pid)) => format!("{pid}:{logical_id}"),
        _ => logical_id.to_string(),
    }
}

fn rm_find_atomic(
    conn: &Connection,
    logical_id: &str,
    scope: &str,
    project_id: &str,
) -> Option<RmAtomic> {
    let candidates: Vec<String> = if scope == "project" {
        vec![
            rm_storage_id(logical_id, "project", Some(project_id)),
            logical_id.to_string(),
        ]
    } else {
        vec![logical_id.to_string()]
    };
    let mut seen: Vec<String> = Vec::new();
    for storage_id in candidates {
        if seen.contains(&storage_id) {
            continue;
        }
        seen.push(storage_id.clone());
        let found = conn
            .query_row(
                &format!("SELECT {RM_ATOMIC_COLS} FROM rmemory_atomic WHERE storage_id = ?1"),
                rusqlite::params![storage_id],
                rm_atomic_from_row,
            )
            .ok();
        if let Some(row) = found {
            let meta_scope = row
                .metadata
                .get("scope")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let meta_pid = row
                .metadata
                .get("projectId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let matches = if scope == "global" {
                meta_scope == "global"
            } else {
                meta_scope == "project" && meta_pid == project_id
            };
            if matches {
                return Some(row);
            }
        }
    }
    None
}

fn rm_upsert_atomic(
    conn: &Connection,
    storage_id: &str,
    logical_id: &str,
    scope: &str,
    project_id: Option<&str>,
    content: &str,
    metadata: &Value,
    now_ms: i64,
) -> Result<(), String> {
    let existing_created: Option<i64> = conn
        .query_row(
            "SELECT created_ms FROM rmemory_atomic WHERE storage_id = ?1",
            rusqlite::params![storage_id],
            |r| r.get::<_, i64>(0),
        )
        .ok();
    conn.execute(
        "INSERT INTO rmemory_atomic (storage_id, logical_id, scope, project_id, content, metadata_json, created_ms, updated_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT(storage_id) DO UPDATE SET logical_id = excluded.logical_id, scope = excluded.scope, project_id = excluded.project_id, content = excluded.content, metadata_json = excluded.metadata_json, updated_ms = excluded.updated_ms",
        rusqlite::params![
            storage_id,
            logical_id,
            scope,
            project_id,
            content,
            metadata.to_string(),
            existing_created.unwrap_or(now_ms),
            now_ms,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn rm_scoped_rows(conn: &Connection, project_id: &str) -> Vec<RmAtomic> {
    let mut out: Vec<RmAtomic> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(&format!(
        "SELECT {RM_ATOMIC_COLS} FROM rmemory_atomic WHERE scope = 'global' OR (scope = 'project' AND project_id = ?1)"
    )) {
        if let Ok(mut rows) = stmt.query(rusqlite::params![project_id]) {
            while let Ok(Some(r)) = rows.next() {
                if let Ok(a) = rm_atomic_from_row(r) {
                    out.push(a);
                }
            }
        }
    }
    out
}

fn rm_clean_str(v: Option<&Value>, max: usize) -> Option<String> {
    let s = v.and_then(|x| x.as_str())?;
    let cleaned: String = s.trim().chars().take(max).collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

struct RmMetaInput {
    memory_id: String,
    memory_type: Option<String>,
    scope: String,
    project_id: Option<String>,
    session_id: Option<String>,
    task_id: Option<String>,
    source: String,
    agent_tier: Option<String>,
    created_at: Option<String>,
    validation_status: Option<String>,
    existing: Option<Value>,
}

/// Port of createMemoryRecordMetadata for the fields the slice writes.
fn rm_create_metadata(input: &RmMetaInput, now_iso: &str) -> Result<Value, String> {
    let memory_id_raw = input.memory_id.trim();
    if memory_id_raw.is_empty() {
        return Err("memoryId must be a non-empty identifier".to_string());
    }
    if memory_id_raw.chars().count() > 160 {
        return Err("memoryId must not exceed 160 characters".to_string());
    }
    let memory_id = memory_id_raw.to_string();
    if input.scope != "global" && input.scope != "project" {
        return Err("scope must be either global or project".to_string());
    }
    let project_id: Option<String> = match &input.project_id {
        None => None,
        Some(p) => {
            let t = p.trim();
            if t.is_empty() {
                return Err("projectId must be a non-empty identifier".to_string());
            }
            if t.chars().count() > 128 {
                return Err("projectId must not exceed 128 characters".to_string());
            }
            Some(t.to_string())
        }
    };
    if input.scope == "project" && project_id.is_none() {
        return Err("projectId is required for project-scoped memory".to_string());
    }
    let source_clean: String = input.source.trim().chars().take(80).collect();
    if source_clean.is_empty() {
        return Err("source must be a non-empty provenance label".to_string());
    }
    let existing = input.existing.clone().unwrap_or(Value::Null);
    let ex = |key: &str| existing.get(key);
    let created_at = input
        .created_at
        .as_deref()
        .and_then(iso_canonical)
        .or_else(|| ex("createdAt").and_then(|v| v.as_str()).and_then(iso_canonical))
        .unwrap_or_else(|| now_iso.to_string());
    let memory_type = input
        .memory_type
        .as_deref()
        .map(|s| s.trim().chars().take(64).collect::<String>())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "fact".to_string());
    let session_id = input
        .session_id
        .as_deref()
        .map(|s| s.trim().chars().take(128).collect::<String>())
        .filter(|s| !s.is_empty());
    let task_id = input
        .task_id
        .as_deref()
        .map(|s| s.trim().chars().take(128).collect::<String>())
        .filter(|s| !s.is_empty());
    let agent_tier = input
        .agent_tier
        .as_deref()
        .map(|s| s.trim().chars().take(40).collect::<String>())
        .filter(|s| !s.is_empty());
    let validation_status = match input.validation_status.as_deref() {
        Some(v @ ("unverified" | "candidate" | "verified" | "stale" | "rejected")) => v.to_string(),
        _ => "unverified".to_string(),
    };
    let retention_class = ex("retentionClass")
        .and_then(|v| v.as_str())
        .filter(|s| {
            matches!(
                *s,
                "durable" | "temporary" | "environment" | "decision" | "task-summary" | "superseded"
            )
        })
        .map(|s| s.to_string());
    let review_state = ex("reviewState")
        .and_then(|v| v.as_str())
        .filter(|s| matches!(*s, "unreviewed" | "reviewed" | "quarantined"))
        .unwrap_or("unreviewed")
        .to_string();
    let lifecycle_state = ex("lifecycleState")
        .and_then(|v| v.as_str())
        .filter(|s| matches!(*s, "active" | "conflicted" | "superseded" | "expired"))
        .unwrap_or("active")
        .to_string();
    let mut m = serde_json::Map::new();
    m.insert("schemaVersion".to_string(), Value::Number(1.into()));
    m.insert("memoryId".to_string(), Value::String(memory_id));
    m.insert("type".to_string(), Value::String("memory".to_string()));
    m.insert("memoryType".to_string(), Value::String(memory_type));
    m.insert("scope".to_string(), Value::String(input.scope.clone()));
    if input.scope == "project" {
        if let Some(pid) = project_id {
            m.insert("projectId".to_string(), Value::String(pid));
        }
    }
    if let Some(s) = &session_id {
        m.insert("sessionId".to_string(), Value::String(s.clone()));
    }
    if let Some(t) = &task_id {
        m.insert("taskId".to_string(), Value::String(t.clone()));
    }
    m.insert("createdAt".to_string(), Value::String(created_at));
    m.insert("updatedAt".to_string(), Value::String(now_iso.to_string()));
    m.insert(
        "validationStatus".to_string(),
        Value::String(validation_status),
    );
    m.insert("reviewState".to_string(), Value::String(review_state));
    m.insert(
        "lifecycleState".to_string(),
        Value::String(lifecycle_state),
    );
    if let Some(rc) = retention_class {
        m.insert("retentionClass".to_string(), Value::String(rc));
    }
    if let Some(ak) = rm_clean_str(ex("assertionKey"), 160) {
        m.insert("assertionKey".to_string(), Value::String(ak));
    }
    for key in ["lastVerifiedAt", "expiresAt", "reviewedAt"] {
        if let Some(ts) = ex(key)
            .and_then(|v| v.as_str())
            .and_then(iso_canonical)
        {
            m.insert(key.to_string(), Value::String(ts));
        }
    }
    if let Some(rb) = rm_clean_str(ex("reviewedBy"), 128) {
        m.insert("reviewedBy".to_string(), Value::String(rb));
    }
    if let Some(qr) = rm_clean_str(ex("quarantineReason"), 240) {
        m.insert("quarantineReason".to_string(), Value::String(qr));
    }
    if let Some(Value::Array(items)) = ex("conflictWithMemoryIds") {
        let mut ids: Vec<String> = Vec::new();
        for item in items {
            if let Some(s) = item.as_str() {
                let c: String = s.trim().chars().take(160).collect();
                if !c.is_empty() && !ids.contains(&c) {
                    ids.push(c);
                }
            }
        }
        ids.truncate(20);
        if !ids.is_empty() {
            m.insert(
                "conflictWithMemoryIds".to_string(),
                Value::Array(ids.into_iter().map(Value::String).collect()),
            );
        }
    }
    for key in ["conflictDetectedAt"] {
        if let Some(ts) = ex(key)
            .and_then(|v| v.as_str())
            .and_then(iso_canonical)
        {
            m.insert(key.to_string(), Value::String(ts));
        }
    }
    if let Some(v) = rm_clean_str(ex("conflictDetectedBy"), 128) {
        m.insert("conflictDetectedBy".to_string(), Value::String(v));
    }
    if let Some(v) = rm_clean_str(ex("conflictReason"), 240) {
        m.insert("conflictReason".to_string(), Value::String(v));
    }
    for key in ["supersedesMemoryId", "supersededByMemoryId"] {
        if let Some(v) = rm_clean_str(ex(key), 160) {
            m.insert(key.to_string(), Value::String(v));
        }
    }
    if let Some(ts) = ex("supersededAt")
        .and_then(|v| v.as_str())
        .and_then(iso_canonical)
    {
        m.insert("supersededAt".to_string(), Value::String(ts));
    }
    if let Some(n) = ex("revisionNumber").and_then(|v| v.as_i64()) {
        if (1..=100_000).contains(&n) {
            m.insert("revisionNumber".to_string(), Value::Number(n.into()));
        }
    }
    let mut prov = serde_json::Map::new();
    prov.insert("source".to_string(), Value::String(source_clean));
    if let Some(at) = agent_tier {
        prov.insert("agentTier".to_string(), Value::String(at));
    }
    let prov_session = session_id
        .clone()
        .or_else(|| rm_clean_str(ex("sessionId"), 128))
        .or_else(|| {
            ex("provenance")
                .and_then(|p| p.get("sessionId"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim().chars().take(128).collect::<String>())
                .filter(|s| !s.is_empty())
        });
    if let Some(ps) = prov_session {
        prov.insert("sessionId".to_string(), Value::String(ps));
    }
    let prov_task = task_id
        .clone()
        .or_else(|| rm_clean_str(ex("taskId"), 128))
        .or_else(|| {
            ex("provenance")
                .and_then(|p| p.get("taskId"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim().chars().take(128).collect::<String>())
                .filter(|s| !s.is_empty())
        });
    if let Some(pt) = prov_task {
        prov.insert("taskId".to_string(), Value::String(pt));
    }
    m.insert("provenance".to_string(), Value::Object(prov));
    Ok(Value::Object(m))
}

fn rm_safe_metadata(meta: &Value) -> Value {
    let get = |k: &str| meta.get(k);
    let mut out = serde_json::Map::new();
    let put_str = |out: &mut serde_json::Map<String, Value>, key: &str, v: Option<&Value>, cap: usize| {
        if let Some(Value::String(s)) = v {
            let cut: String = s.chars().take(cap).collect();
            out.insert(key.to_string(), Value::String(cut));
        }
    };
    if let Some(v) = get("schemaVersion") {
        out.insert("schemaVersion".to_string(), v.clone());
    }
    put_str(&mut out, "memoryId", get("memoryId"), 160);
    put_str(&mut out, "memoryType", get("memoryType"), usize::MAX);
    put_str(&mut out, "scope", get("scope"), usize::MAX);
    put_str(&mut out, "projectId", get("projectId"), usize::MAX);
    put_str(&mut out, "sessionId", get("sessionId"), 128);
    put_str(&mut out, "taskId", get("taskId"), 128);
    put_str(&mut out, "createdAt", get("createdAt"), usize::MAX);
    put_str(&mut out, "updatedAt", get("updatedAt"), usize::MAX);
    put_str(&mut out, "validationStatus", get("validationStatus"), usize::MAX);
    put_str(&mut out, "reviewState", get("reviewState"), usize::MAX);
    put_str(&mut out, "lifecycleState", get("lifecycleState"), usize::MAX);
    put_str(&mut out, "retentionClass", get("retentionClass"), usize::MAX);
    put_str(&mut out, "assertionKey", get("assertionKey"), 160);
    put_str(&mut out, "lastVerifiedAt", get("lastVerifiedAt"), usize::MAX);
    put_str(&mut out, "expiresAt", get("expiresAt"), usize::MAX);
    put_str(&mut out, "reviewedAt", get("reviewedAt"), usize::MAX);
    put_str(&mut out, "reviewedBy", get("reviewedBy"), 128);
    put_str(&mut out, "quarantineReason", get("quarantineReason"), 240);
    if let Some(Value::Array(items)) = get("conflictWithMemoryIds") {
        out.insert(
            "conflictWithMemoryIds".to_string(),
            Value::Array(items.iter().take(20).cloned().collect()),
        );
    }
    put_str(&mut out, "conflictDetectedAt", get("conflictDetectedAt"), usize::MAX);
    put_str(&mut out, "conflictDetectedBy", get("conflictDetectedBy"), 128);
    put_str(&mut out, "conflictReason", get("conflictReason"), 240);
    put_str(&mut out, "supersedesMemoryId", get("supersedesMemoryId"), 160);
    put_str(&mut out, "supersededByMemoryId", get("supersededByMemoryId"), 160);
    put_str(&mut out, "supersededAt", get("supersededAt"), usize::MAX);
    if let Some(v) = get("revisionNumber") {
        out.insert("revisionNumber".to_string(), v.clone());
    }
    put_str(&mut out, "mappedFromLegacyId", get("mappedFromLegacyId"), 160);
    put_str(&mut out, "mappedAt", get("mappedAt"), usize::MAX);
    put_str(&mut out, "mappingReason", get("mappingReason"), 200);
    if let Some(Value::Array(items)) = get("evidence") {
        let kept: Vec<Value> = items
            .iter()
            .take(10)
            .filter_map(|item| {
                let id = item.get("id")?.as_str()?;
                let kind = item.get("kind")?.as_str()?;
                let mut e = serde_json::Map::new();
                e.insert(
                    "id".to_string(),
                    Value::String(id.chars().take(160).collect()),
                );
                e.insert(
                    "kind".to_string(),
                    Value::String(kind.chars().take(24).collect()),
                );
                if let Some(Value::String(st)) = item.get("status") {
                    e.insert(
                        "status".to_string(),
                        Value::String(st.chars().take(32).collect()),
                    );
                }
                Some(Value::Object(e))
            })
            .collect();
        out.insert("evidence".to_string(), Value::Array(kept));
    }
    if let Some(prov) = get("provenance") {
        let src = prov.get("source").and_then(|v| v.as_str());
        let tier = prov.get("agentTier").and_then(|v| v.as_str());
        let sess = prov.get("sessionId").and_then(|v| v.as_str());
        let task = prov.get("taskId").and_then(|v| v.as_str());
        if src.is_some() || tier.is_some() || sess.is_some() || task.is_some() {
            let mut p = serde_json::Map::new();
            if let Some(s) = src {
                p.insert("source".to_string(), Value::String(s.to_string()));
            }
            if let Some(s) = tier {
                p.insert("agentTier".to_string(), Value::String(s.to_string()));
            }
            if let Some(s) = sess {
                p.insert("sessionId".to_string(), Value::String(s.to_string()));
            }
            if let Some(s) = task {
                p.insert("taskId".to_string(), Value::String(s.to_string()));
            }
            out.insert("provenance".to_string(), Value::Object(p));
        }
    }
    Value::Object(out)
}

fn rm_infer_retention(meta: &Value) -> Option<&'static str> {
    if let Some(rc) = meta.get("retentionClass").and_then(|v| v.as_str()) {
        return match rc {
            "durable" => Some("durable"),
            "temporary" => Some("temporary"),
            "environment" => Some("environment"),
            "decision" => Some("decision"),
            "task-summary" => Some("task-summary"),
            "superseded" => Some("superseded"),
            _ => None,
        };
    }
    let ty = meta
        .get("memoryType")
        .or_else(|| meta.get("type"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_lowercase();
    let has = |needles: &[&str]| needles.iter().any(|n| ty.contains(n));
    if has(&["preference", "convention", "persona", "stable", "durable"]) {
        return Some("durable");
    }
    if has(&["temporary", "incident", "deadline", "ephemeral", "short-lived", "shortlived", "short lived"]) {
        return Some("temporary");
    }
    if has(&["environment", "runtime", "deployment", "version", "host-state", "host state"]) {
        return Some("environment");
    }
    if has(&["decision", "architecture", "project-decision", "project decision"]) {
        return Some("decision");
    }
    if has(&["task-summary", "task summary"]) {
        return Some("task-summary");
    }
    None
}

/// Returns (should_inject, state, age_days).
fn rm_assess_freshness(meta: &Value, now_ms: i64) -> (bool, &'static str, Option<i64>) {
    let retention = rm_infer_retention(meta);
    let lifecycle = meta
        .get("lifecycleState")
        .and_then(|v| v.as_str())
        .unwrap_or("active");
    let validation = meta
        .get("validationStatus")
        .and_then(|v| v.as_str())
        .unwrap_or("unverified");
    let review = meta
        .get("reviewState")
        .and_then(|v| v.as_str())
        .unwrap_or("unreviewed");
    let expires_ms = meta
        .get("expiresAt")
        .and_then(|v| v.as_str())
        .and_then(iso_parse_ms);
    let has_conflicts = meta
        .get("conflictWithMemoryIds")
        .and_then(|v| v.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    if review == "quarantined" {
        return (false, "quarantined", None);
    }
    if lifecycle == "superseded"
        || meta.get("supersededByMemoryId").is_some()
        || retention == Some("superseded")
    {
        return (false, "superseded", None);
    }
    if lifecycle == "conflicted" || has_conflicts {
        return (false, "conflicted", None);
    }
    if lifecycle == "expired" || expires_ms.map(|e| e <= now_ms).unwrap_or(false) {
        return (false, "expired", None);
    }
    if validation == "rejected" {
        return (false, "rejected", None);
    }
    if validation == "stale" {
        return (false, "stale", None);
    }
    let max_age_days: Option<i64> = match retention {
        Some("temporary") => Some(7),
        Some("environment") => Some(30),
        Some("decision") => Some(180),
        Some("task-summary") => Some(30),
        _ => None,
    };
    let anchor = meta
        .get("lastVerifiedAt")
        .and_then(|v| v.as_str())
        .and_then(iso_parse_ms)
        .or_else(|| {
            meta.get("updatedAt")
                .and_then(|v| v.as_str())
                .and_then(iso_parse_ms)
        })
        .or_else(|| {
            meta.get("createdAt")
                .and_then(|v| v.as_str())
                .and_then(iso_parse_ms)
        });
    if let (Some(max_days), Some(anchor_ms)) = (max_age_days, anchor) {
        let age_ms = (now_ms - anchor_ms).max(0);
        let age_days = age_ms / 86_400_000;
        if age_ms > max_days * 86_400_000 {
            return (false, "stale", Some(age_days));
        }
        if validation == "unverified" || validation == "candidate" {
            return (true, "unverified", Some(age_days));
        }
        return (true, "fresh", Some(age_days));
    }
    if validation == "unverified" || validation == "candidate" {
        return (true, "unverified", None);
    }
    (true, "fresh", None)
}

fn rm_scoped_identity(meta: &Value) -> Option<String> {
    match meta.get("scope").and_then(|v| v.as_str()) {
        Some("global") => Some("global".to_string()),
        Some("project") => {
            let pid = meta.get("projectId").and_then(|v| v.as_str())?.trim();
            if pid.is_empty() {
                None
            } else {
                Some(format!("project:{pid}"))
            }
        }
        _ => None,
    }
}

fn rm_normalized_assertion(content: &str) -> String {
    let stripped = rm_strip_scope_prefix(content);
    let mut out = String::with_capacity(stripped.len());
    let mut last_ws = false;
    for ch in stripped.chars() {
        if ch.is_whitespace() {
            if !last_ws {
                out.push(' ');
            }
            last_ws = true;
        } else {
            out.extend(ch.to_lowercase());
            last_ws = false;
        }
    }
    out.trim().to_string()
}

fn rm_strip_scope_prefix(content: &str) -> &str {
    let lower_start: String = content.chars().take(9).collect::<String>().to_lowercase();
    if lower_start.starts_with("[global]") {
        return content[8..].trim_start();
    }
    if content.starts_with('[') {
        if let Some(end) = content.find(']') {
            let inside = &content[1..end];
            if inside.to_lowercase().starts_with("project") {
                return content[end + 1..].trim_start();
            }
        }
    }
    content
}

/// Returns conflict tuples (assertionKey, scopeKey, idA, idB).
fn rm_detect_conflicts(records: &[(String, String, Value)]) -> Vec<(String, String, String, String)> {
    let mut groups: Vec<(String, String, Vec<(String, String, Value)>)> = Vec::new();
    for (id, content, meta) in records {
        let assertion_key = meta
            .get("assertionKey")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let scope_key = rm_scoped_identity(meta);
        if assertion_key.is_empty() || scope_key.is_none() || id.is_empty() {
            continue;
        }
        if meta.get("reviewState").and_then(|v| v.as_str()) == Some("quarantined") {
            continue;
        }
        if meta.get("lifecycleState").and_then(|v| v.as_str()) == Some("superseded") {
            continue;
        }
        let scope_key = scope_key.unwrap();
        match groups
            .iter_mut()
            .find(|(sk, ak, _)| sk == &scope_key && ak == &assertion_key)
        {
            Some((_, _, items)) => items.push((id.clone(), content.clone(), meta.clone())),
            None => groups.push((
                scope_key.clone(),
                assertion_key.clone(),
                vec![(id.clone(), content.clone(), meta.clone())],
            )),
        }
    }
    let mut out: Vec<(String, String, String, String)> = Vec::new();
    for (scope_key, assertion_key, items) in &groups {
        let mut reps: Vec<(String, String)> = Vec::new();
        for (id, content, _) in items {
            let norm = rm_normalized_assertion(content);
            if !reps.iter().any(|(_, n)| n == &norm) {
                reps.push((id.clone(), norm));
            }
        }
        for i in 0..reps.len() {
            for j in (i + 1)..reps.len() {
                if reps[i].0 != reps[j].0 {
                    out.push((
                        assertion_key.clone(),
                        scope_key.clone(),
                        reps[i].0.clone(),
                        reps[j].0.clone(),
                    ));
                }
            }
        }
    }
    out
}

pub(crate) fn rm_arg_string(args: &Value, key: &str) -> String {
    team_arg_string(args, key)
}

fn rm_arg_i64(args: &Value, key: &str) -> Option<i64> {
    team_arg_i64(args, key)
}

fn rm_arg_f64(args: &Value, key: &str) -> Option<f64> {
    args.get(key).and_then(|v| v.as_f64())
}

fn rm_truncate8000(content: &str) -> String {
    let truncated: String = if content.chars().count() > 8000 {
        let head: String = content.chars().take(8000).collect();
        format!("{head}... [truncated]")
    } else {
        content.to_string()
    };
    redact_memory_secrets(&truncated)
}

fn rm_tier_name(req: &TurnRequest) -> &'static str {
    if req.subagent.is_some() {
        "subagent"
    } else {
        "single"
    }
}

fn rm_primary_gate(req: &TurnRequest, message: String) -> Option<(String, bool)> {
    if req.subagent.is_some() {
        Some((message, false))
    } else {
        None
    }
}

fn rm_ask(req: &TurnRequest, question: &str) -> Option<String> {
    let options = vec!["Yes".to_string(), "No".to_string()];
    request_question(&req.session_id, &req.workspace, question, &options)
}

fn rm_safe_error(message: &str) -> String {
    let lower = message.to_lowercase();
    let any = |needles: &[&str]| needles.iter().any(|n| lower.contains(n));
    if any(&["api key", "api-key", "apikey", "401", "403", "unauthorized", "unauthorised", "forbidden"]) {
        "Embedding provider authentication or authorization failed.".to_string()
    } else if any(&["embedding", "embed", "model", "dimension", "vector", "pipeline"]) {
        "Embedding model health check failed.".to_string()
    } else if any(&["database", "sqlite", "sql", "migration", "file", "index"]) {
        "Memory index initialization or migration failed.".to_string()
    } else {
        "RMemory initialization failed.".to_string()
    }
}

fn rm_derived_settings() -> (bool, String, String, i64) {
    let settings = load_model_config_json()
        .get("settings")
        .cloned()
        .unwrap_or(Value::Null);
    let enabled = match settings.get("enableRmemory") {
        Some(Value::Bool(b)) => *b,
        _ => true,
    };
    let provider_raw = settings
        .get("rmemoryEmbeddingProvider")
        .and_then(|v| v.as_str())
        .unwrap_or("local")
        .to_string();
    let mut model = settings
        .get("rmemoryEmbeddingModel")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let mut dims = settings
        .get("rmemoryEmbeddingDimensions")
        .and_then(|v| {
            v.as_i64()
                .or_else(|| v.as_f64().map(|f| f.trunc() as i64))
        });
    if provider_raw == "local" {
        let bad = match &model {
            None => true,
            Some(m) => m.starts_with("text-embedding-"),
        };
        if bad {
            model = Some("onnx-community/embeddinggemma-300m-ONNX".to_string());
            dims = Some(768);
        }
    } else if provider_raw == "openai" {
        let bad = match &model {
            None => true,
            Some(m) => m.contains("Xenova"),
        };
        if bad {
            model = Some("text-embedding-3-small".to_string());
            dims = Some(1536);
        }
    }
    let provider = if provider_raw == "openai" {
        "openai".to_string()
    } else {
        "local".to_string()
    };
    let model_name = model.unwrap_or_else(|| {
        if provider == "openai" {
            "text-embedding-3-small".to_string()
        } else {
            "onnx-community/embeddinggemma-300m-ONNX".to_string()
        }
    });
    let dimensions = dims.unwrap_or(768);
    (enabled, provider, model_name, dimensions)
}

fn rm_diagnostics(index_ready: bool, degraded: bool, migration: &str, error: Option<String>) -> Value {
    let (enabled, provider, model_name, dimensions) = rm_derived_settings();
    serde_json::json!({
        "enabled": enabled,
        "provider": provider,
        "modelName": model_name,
        "dimensions": dimensions,
        "indexReady": index_ready && !degraded,
        "initializationState": if degraded { "degraded" } else if index_ready { "ready" } else { "not_initialized" },
        "migrationStatus": migration,
        "degraded": degraded,
        "retryAvailable": degraded,
        "error": error,
    })
}

fn rm_status_value() -> Value {
    let existed_before = rmemory_db_path().exists();
    match open_rmemory_db() {
        Ok(_) => {
            let migration = if existed_before { "current" } else { "not_checked" };
            let mut diag = rm_diagnostics(true, false, migration, None);
            if let Value::Object(map) = &mut diag {
                map.insert("performance".to_string(), rm_perf_snapshot());
            }
            diag
        }
        Err(_) => serde_json::json!({
            "initializationState": "degraded",
            "degraded": true,
            "retryAvailable": true,
            "error": "RMemory diagnostics could not be read safely.",
        }),
    }
}

pub(crate) fn execute_rmemory_status() -> (String, bool) {
    (
        serde_json::to_string_pretty(&rm_status_value()).unwrap_or_else(|_| "{}".to_string()),
        false,
    )
}

pub(crate) fn execute_rmemory_retry(req: &TurnRequest) -> (String, bool) {
    if let Some(msg) = rm_primary_gate(
        req,
        "Error: rmemory_retry is restricted to the primary agent tier; subagents are read-only."
            .to_string(),
    ) {
        return msg;
    }
    let existed_before = rmemory_db_path().exists();
    match open_rmemory_db() {
        Ok(_) => {
            let migration = if existed_before { "current" } else { "not_checked" };
            let diag = rm_diagnostics(true, false, migration, None);
            (
                serde_json::to_string_pretty(&diag).unwrap_or_else(|_| "{}".to_string()),
                false,
            )
        }
        Err(e) => (format!("Memory retry failed: {e}."), false),
    }
}

fn rm_strip_prefix_re(content: &str) -> &str {
    rm_strip_scope_prefix(content)
}

pub(crate) fn execute_rmemory_save(req: &TurnRequest, args: &Value) -> (String, bool) {
    if req.subagent.is_some() {
        return (
            "Error: rmemory_save is restricted to the primary agent tier; subagents are read-only. Current tier: subagent. Return findings to the parent agent and let it decide what to persist."
                .to_string(),
            false,
        );
    }
    let id = rm_arg_string(args, "id");
    let raw_content = rm_arg_string(args, "content");
    let memory_type = {
        let t = rm_arg_string(args, "type");
        if t.is_empty() { None } else { Some(t) }
    };
    let scope = if rm_arg_string(args, "scope") == "global" {
        "global"
    } else {
        "project"
    };
    let project_id = rmemory_project_id(&req.workspace);
    let prefix = if scope == "global" {
        "[global] ".to_string()
    } else {
        format!("[project:{project_id}] ")
    };
    let stripped = rm_strip_prefix_re(&raw_content);
    let content = format!("{prefix}{stripped}");
    let now_ms = now_ms_i64();
    let now_iso = iso_from_ms(now_ms);
    let mut existing = serde_json::Map::new();
    if let Some(Value::String(ak)) = args.get("assertionKey") {
        let trimmed: String = ak.trim().chars().take(160).collect();
        if !trimmed.is_empty() {
            existing.insert("assertionKey".to_string(), Value::String(trimmed));
        }
    }
    if let Some(Value::String(rc)) = args.get("retentionClass") {
        existing.insert("retentionClass".to_string(), Value::String(rc.clone()));
    }
    if let Some(Value::String(ea)) = args.get("expiresAt") {
        existing.insert("expiresAt".to_string(), Value::String(ea.clone()));
    }
    let meta_input = RmMetaInput {
        memory_id: id.clone(),
        memory_type,
        scope: scope.to_string(),
        project_id: if scope == "project" {
            Some(project_id.clone())
        } else {
            None
        },
        session_id: Some(req.session_id.clone()),
        task_id: None,
        source: "rmemory_save".to_string(),
        agent_tier: Some("single".to_string()),
        created_at: None,
        validation_status: None,
        existing: Some(Value::Object(existing)),
    };
    let run = (|| -> Result<String, String> {
        let meta = rm_create_metadata(&meta_input, &now_iso)?;
        let content_final = rm_truncate8000(&content);
        let conn = open_rmemory_db()?;
        let storage_id = rm_storage_id(
            &id,
            scope,
            if scope == "project" {
                Some(project_id.as_str())
            } else {
                None
            },
        );
        rm_upsert_atomic(
            &conn,
            &storage_id,
            &id,
            scope,
            if scope == "project" {
                Some(project_id.as_str())
            } else {
                None
            },
            &content_final,
            &meta,
            now_ms,
        )?;
        Ok(now_iso.clone())
    })();
    match run {
        Ok(updated) => (
            format!("Memory saved successfully ({scope} scope). ID: {id}, updated at: {updated}"),
            false,
        ),
        Err(e) => (
            format!("Failed to save memory: {e}. Make sure RMemory is initialized."),
            false,
        ),
    }
}

fn rm_query_terms(query: &str) -> Vec<String> {
    query
        .to_lowercase()
        .split_whitespace()
        .map(|t| t.trim_matches(|c: char| !c.is_alphanumeric()).to_string())
        .filter(|t| !t.is_empty())
        .collect()
}

fn rm_score_row(row: &RmAtomic, terms: &[String]) -> i64 {
    if terms.is_empty() {
        return 0;
    }
    let haystack = format!("{} {}", row.logical_id, row.content).to_lowercase();
    terms.iter().filter(|t| haystack.contains(t.as_str())).count() as i64
}

pub(crate) fn execute_rmemory_search(req: &TurnRequest, args: &Value) -> (String, bool) {
    let query = rm_arg_string(args, "query");
    let limit_tool: i64 = match rm_arg_f64(args, "limit") {
        Some(f) if f > 0.0 => f.trunc() as i64,
        _ => 5,
    };
    let project_id = rmemory_project_id(&req.workspace);
    let started = now_ms_i64();
    let conn = match open_rmemory_db() {
        Ok(c) => c,
        Err(e) => {
            return (
                format!("Memory search failed: {e}. Make sure the RMemory system is initialized."),
                false,
            )
        }
    };
    let pool_cap = (limit_tool * 2).clamp(1, 50) as usize;
    let terms = rm_query_terms(&query);
    let mut scored: Vec<(i64, RmAtomic)> = rm_scoped_rows(&conn, &project_id)
        .into_iter()
        .map(|r| (rm_score_row(&r, &terms), r))
        .filter(|(s, _)| *s > 0)
        .collect();
    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.updated_ms.cmp(&a.1.updated_ms))
    });
    scored.truncate(pool_cap);
    let pool: Vec<RmAtomic> = scored.into_iter().map(|(_, r)| r).collect();
    if pool.is_empty() {
        rm_record_search(now_ms_i64() - started, 0, false);
        return ("No memories found matching the query.".to_string(), false);
    }
    let conflict_records: Vec<(String, String, Value)> = pool
        .iter()
        .map(|r| (r.logical_id.clone(), r.content.clone(), r.metadata.clone()))
        .collect();
    let conflicts = rm_detect_conflicts(&conflict_records);
    let conflicting_ids: Vec<String> = conflicts
        .iter()
        .flat_map(|(_, _, a, b)| vec![a.clone(), b.clone()])
        .collect();
    let now = now_ms_i64();
    let eligible: Vec<&RmAtomic> = pool
        .iter()
        .filter(|r| {
            !conflicting_ids.contains(&r.logical_id)
                && rm_assess_freshness(&r.metadata, now).0
        })
        .collect();
    let withheld = pool.len() - eligible.len();
    let items: Vec<&&RmAtomic> = eligible
        .iter()
        .take(limit_tool.max(0) as usize)
        .collect();
    rm_record_search(now_ms_i64() - started, items.len() as i64, false);
    if items.is_empty() {
        if withheld > 0 {
            return (
                format!(
                    "No eligible current memories matched the query; {} scoped record(s) were withheld, including {} explicit same-key conflict pair(s). Inspect the records and use rmemory_review before relying on either assertion.",
                    withheld,
                    conflicts.len()
                ),
                false,
            );
        }
        return (
            "No workspace memories found matching the query.".to_string(),
            false,
        );
    }
    let rendered: Vec<String> = items
        .iter()
        .map(|item| {
            let meta = &item.metadata;
            let loose = |k: &str| -> Option<String> {
                meta.get(k).and_then(|v| match v {
                    Value::String(s) => Some(s.clone()),
                    Value::Number(n) => Some(n.to_string()),
                    Value::Bool(b) => Some(b.to_string()),
                    _ => None,
                })
            };
            let provenance_source = meta
                .get("provenance")
                .and_then(|p| p.get("source"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let details = [
                loose("scope").map(|v| format!("scope={v}")),
                loose("projectId").map(|v| format!("projectId={v}")),
                loose("schemaVersion").map(|v| format!("schemaVersion={v}")),
                loose("validationStatus").map(|v| format!("validation={v}")),
                loose("updatedAt").map(|v| format!("updatedAt={v}")),
                provenance_source.map(|v| format!("source={v}")),
            ]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(", ");
            let typ = meta
                .get("memoryType")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("memory");
            if details.is_empty() {
                format!("- [{typ}] {}", item.content)
            } else {
                format!("- [{typ}] {} (metadata: {})", item.content, details)
            }
        })
        .collect();
    let body = rendered.join("\n");
    if withheld > 0 {
        (
            format!(
                "{}\n\n[Recall quality] {} scoped record(s) were withheld due to stale/expired/rejected/superseded/quarantined state or {} explicit same-key conflict pair(s).",
                body,
                withheld,
                conflicts.len()
            ),
            false,
        )
    } else {
        (body, false)
    }
}

pub(crate) fn execute_rmemory_inspect(req: &TurnRequest, args: &Value) -> (String, bool) {
    let id = rm_arg_string(args, "id");
    let id = id.trim().to_string();
    if id.is_empty() {
        return ("Error: memory id is required.".to_string(), false);
    }
    let scope = if rm_arg_string(args, "scope") == "global" {
        "global"
    } else {
        "project"
    };
    let project_id = rmemory_project_id(&req.workspace);
    let conn = match open_rmemory_db() {
        Ok(c) => c,
        Err(e) => return (format!("Memory inspection failed: {e}."), false),
    };
    match rm_find_atomic(&conn, &id, scope, &project_id) {
        None => (
            format!("No {}-scope memory found for ID: {}", scope, id),
            false,
        ),
        Some(row) => (
            serde_json::to_string_pretty(&serde_json::json!({
                "id": row.logical_id,
                "content": row.content,
                "scope": row.scope,
                "metadata": rm_safe_metadata(&row.metadata),
            }))
            .unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
    }
}

pub(crate) fn execute_rmemory_export(req: &TurnRequest, args: &Value) -> (String, bool) {
    if let Some(msg) = rm_primary_gate(
        req,
        "Error: rmemory_export is restricted to the primary agent tier; subagents are read-only."
            .to_string(),
    ) {
        return msg;
    }
    let project_id = rmemory_project_id(&req.workspace);
    let include_global = !matches!(args.get("includeGlobal"), Some(Value::Bool(false)));
    let limit_req = match rm_arg_f64(args, "limit") {
        Some(f) if f != 0.0 => f.trunc() as i64,
        _ => 100,
    };
    let limit_final = limit_req.clamp(1, 500) as usize;
    let conn = match open_rmemory_db() {
        Ok(c) => c,
        Err(e) => return (format!("Memory export failed: {e}."), false),
    };
    let mut rows: Vec<RmAtomic> = rm_scoped_rows(&conn, &project_id)
        .into_iter()
        .filter(|r| include_global || r.scope != "global")
        .collect();
    rows.sort_by(|a, b| {
        let ua = rm_row_sort_key(a);
        let ub = rm_row_sort_key(b);
        ub.cmp(&ua)
    });
    let total = rows.len();
    let items: Vec<Value> = rows
        .iter()
        .take(limit_final)
        .map(|r| {
            serde_json::json!({
                "id": r.logical_id,
                "content": r.content,
                "scope": r.scope,
                "metadata": rm_safe_metadata(&r.metadata),
            })
        })
        .collect();
    (
        serde_json::to_string_pretty(&serde_json::json!({
            "total": total,
            "truncated": total > limit_final,
            "items": items,
        }))
        .unwrap_or_else(|_| "{}".to_string()),
        false,
    )
}

fn rm_row_sort_key(row: &RmAtomic) -> i64 {
    row.metadata
        .get("updatedAt")
        .and_then(|v| v.as_str())
        .and_then(iso_parse_ms)
        .unwrap_or(row.created_ms)
}

pub(crate) fn execute_rmemory_delete(req: &TurnRequest, args: &Value) -> (String, bool) {
    let id = rm_arg_string(args, "id");
    let id = id.trim().to_string();
    if id.is_empty() {
        return ("Error: memory id is required.".to_string(), false);
    }
    if let Some(msg) = rm_primary_gate(
        req,
        "Error: rmemory_delete is restricted to the primary agent tier; subagents are read-only."
            .to_string(),
    ) {
        return msg;
    }
    let scope = if rm_arg_string(args, "scope") == "global" {
        "global"
    } else {
        "project"
    };
    let Some(answer) = rm_ask(
        req,
        &format!("Permanently delete {}-scope memory \"{}\"?", scope, id),
    ) else {
        return (
            "Error: deletion confirmation was unavailable; no record was changed.".to_string(),
            false,
        );
    };
    if answer != "Yes" {
        return (
            "Memory deletion cancelled; no record was changed.".to_string(),
            false,
        );
    }
    let project_id = rmemory_project_id(&req.workspace);
    let conn = match open_rmemory_db() {
        Ok(c) => c,
        Err(e) => return (format!("Memory deletion failed: {e}."), false),
    };
    match rm_find_atomic(&conn, &id, scope, &project_id) {
        None => (
            format!(
                "No {}-scope memory found for ID: {}; nothing was deleted.",
                scope, id
            ),
            false,
        ),
        Some(row) => {
            let _ = conn.execute(
                "DELETE FROM rmemory_atomic WHERE storage_id = ?1",
                rusqlite::params![row.storage_id],
            );
            (format!("Deleted {}-scope memory \"{}\".", scope, id), false)
        }
    }
}

pub(crate) fn execute_rmemory_conversation_add(req: &TurnRequest, args: &Value) -> (String, bool) {
    if req.subagent.is_some() {
        return (
            "Error: rmemory_conversation_add is restricted to the primary agent tier; subagents are read-only. Current tier: subagent."
                .to_string(),
            false,
        );
    }
    let session_id = rm_arg_string(args, "session_id");
    let role = rm_arg_string(args, "role");
    let raw = rm_arg_string(args, "content");
    let trimmed = raw.trim();
    let content_raw = if trimmed.is_empty() {
        "[empty message]".to_string()
    } else {
        trimmed.to_string()
    };
    let run = (|| -> Result<(Vec<String>, i64, i64, i64), String> {
        let conn = open_rmemory_db()?;
        let project_id = rmemory_project_id(&req.workspace);
        let now_ms = now_ms_i64();
        let timestamp_iso = iso_from_ms(now_ms);
        let text = rm_truncate8000(&content_raw);
        let identity = format!("{role}\u{0}{timestamp_iso}\u{0}{content_raw}");
        let id = format!(
            "conv_{}",
            sha256_hex(&format!(
                "{project_id}\u{0}{session_id}\u{0}{identity}"
            ))
        );
        let existing = conn
            .query_row(
                "SELECT session_id, role, content, project_id FROM rmemory_conversations WHERE id = ?1",
                rusqlite::params![id],
                |r| {
                    Ok((
                        r.get::<_, String>(0).unwrap_or_default(),
                        r.get::<_, String>(1).unwrap_or_default(),
                        r.get::<_, String>(2).unwrap_or_default(),
                        r.get::<_, Option<String>>(3).ok().flatten(),
                    ))
                },
            )
            .ok();
        let (inserted, duplicates) = if let Some((es, er, ec, ep)) = existing {
            if ec != text
                || es != session_id
                || ep.as_deref() != Some(project_id.as_str())
                || er != role
            {
                return Err(
                    "RMemory conversation ID collision or conflicting metadata; refusing overwrite."
                        .to_string(),
                );
            }
            (0i64, 1i64)
        } else {
            conn.execute(
                "INSERT INTO rmemory_conversations (id, project_id, session_id, role, content, timestamp_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                rusqlite::params![id, project_id, session_id, role, text, now_ms],
            )
            .map_err(|e| e.to_string())?;
            (1i64, 0i64)
        };
        let total: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM rmemory_conversations WHERE session_id = ?1",
                rusqlite::params![session_id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0);
        Ok((vec![id], total, inserted, duplicates))
    })();
    match run {
        Ok((ids, total, inserted, duplicates)) => {
            rm_record_ingestion(inserted, duplicates);
            (
                format!(
                    "Conversation message added. Accepted IDs: {}. Total messages in session: {}",
                    ids.join(", "),
                    total
                ),
                false,
            )
        }
        Err(e) => (
            format!("Failed to add conversation message: {e}. Make sure RMemory is initialized."),
            false,
        ),
    }
}

pub(crate) fn execute_rmemory_conversation_search(req: &TurnRequest, args: &Value) -> (String, bool) {
    if matches!(args.get("projectOnly"), Some(Value::Bool(false))) {
        return (
            "Cross-project conversation search is denied. Select an authorized workspace and search within that project."
                .to_string(),
            false,
        );
    }
    let query = rm_arg_string(args, "query");
    let limit_tool: i64 = match rm_arg_f64(args, "limit") {
        Some(f) if f > 0.0 => f.trunc() as i64,
        _ => 5,
    };
    let project_id = rmemory_project_id(&req.workspace);
    let conn = match open_rmemory_db() {
        Ok(c) => c,
        Err(e) => {
            return (
                format!(
                    "Conversation search failed: {e}. Make sure the RMemory system is initialized."
                ),
                false,
            )
        }
    };
    let pool_cap = (limit_tool * 2).clamp(1, 50) as usize;
    let terms = rm_query_terms(&query);
    let mut rows: Vec<(String, String, String, i64)> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT role, content, strftime('%Y-%m-%d %H:%M:%S', timestamp_ms / 1000.0, 'unixepoch'), timestamp_ms FROM rmemory_conversations WHERE project_id = ?1",
    ) {
        if let Ok(mut r) = stmt.query(rusqlite::params![project_id]) {
            while let Ok(Some(row)) = r.next() {
                rows.push((
                    row.get::<_, String>(0).unwrap_or_default(),
                    row.get::<_, String>(1).unwrap_or_default(),
                    row
                        .get::<_, Option<String>>(2)
                        .ok()
                        .flatten()
                        .unwrap_or_else(|| "unknown".to_string()),
                    row.get::<_, i64>(3).unwrap_or(0),
                ));
            }
        }
    }
    if rows.is_empty() {
        return ("No matching conversation history found.".to_string(), false);
    }
    let mut scored: Vec<(i64, usize)> = rows
        .iter()
        .enumerate()
        .map(|(idx, (_, content, _, _))| {
            let lower = content.to_lowercase();
            let score = terms
                .iter()
                .filter(|t| lower.contains(t.as_str()))
                .count() as i64;
            (score, idx)
        })
        .filter(|(s, _)| *s > 0)
        .collect();
    scored.sort_by(|a, b| {
        b.0.cmp(&a.0).then_with(|| {
            rows[b.1]
                .3
                .cmp(&rows[a.1].3)
        })
    });
    scored.truncate(pool_cap);
    let picked: Vec<&(String, String, String, i64)> =
        scored.iter().map(|(_, idx)| &rows[*idx]).collect();
    let taken: Vec<&&(String, String, String, i64)> =
        picked.iter().take(limit_tool.max(0) as usize).collect();
    if taken.is_empty() {
        return (
            "No matching workspace conversation history found.".to_string(),
            false,
        );
    }
    let sep = "-".repeat(70);
    let lines: Vec<String> = taken
        .iter()
        .map(|(role, content, date, _)| format!("[{}] {}: {}", date, role, content))
        .collect();
    (lines.join(&format!("\n{sep}\n")), false)
}

fn rm_meta_version(meta: &Value) -> String {
    meta.get("updatedAt")
        .and_then(|v| v.as_str())
        .and_then(iso_canonical)
        .unwrap_or_default()
}

fn rm_cas_matches(meta: &Value, expected_iso: &str) -> bool {
    let version = rm_meta_version(meta);
    if version.is_empty() {
        return false;
    }
    match iso_canonical(expected_iso) {
        Some(c) => c == version,
        None => false,
    }
}

struct RmPreview {
    current_content: String,
    proposed_content: String,
    expected_updated_at: String,
    revision_number: i64,
    metadata: Value,
}

fn rm_preview_revision(
    conn: &Connection,
    id: &str,
    scope: &str,
    project_id: &str,
    content_arg: &str,
) -> Result<Option<RmPreview>, String> {
    let Some(row) = rm_find_atomic(conn, id, scope, project_id) else {
        return Ok(None);
    };
    let meta_scope = row
        .metadata
        .get("scope")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let meta_pid = row
        .metadata
        .get("projectId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if meta_scope != scope || (scope == "project" && meta_pid != project_id) {
        return Err(
            "Legacy or ambiguous memory scope must be reviewed/migrated before a revision."
                .to_string(),
        );
    }
    let version = rm_meta_version(&row.metadata);
    if version.is_empty() {
        return Err(
            "Memory has no valid updatedAt version token; review/migrate before revising."
                .to_string(),
        );
    }
    let prefix = if scope == "global" {
        "[global] ".to_string()
    } else {
        format!("[project:{project_id}] ")
    };
    let stripped = rm_strip_scope_prefix(content_arg);
    let proposed: String = format!(
        "{}{}",
        prefix,
        stripped.chars().take(8000).collect::<String>()
    );
    let revision_number = row
        .metadata
        .get("revisionNumber")
        .and_then(|v| v.as_i64())
        .unwrap_or(1)
        .max(1);
    Ok(Some(RmPreview {
        current_content: row.content,
        proposed_content: proposed,
        expected_updated_at: version,
        revision_number,
        metadata: row.metadata,
    }))
}

struct RmRevisionRow {
    revision_id: String,
    logical_id: String,
    scope: String,
    revision_number: i64,
    content: String,
    metadata: Value,
    created_ms: i64,
}

fn rm_list_revisions(
    conn: &Connection,
    id: &str,
    scope: &str,
    project_id: &str,
    limit: i64,
) -> Vec<RmRevisionRow> {
    let capped = limit.clamp(1, 100) as usize;
    let mut out: Vec<RmRevisionRow> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT revision_storage_id, content, metadata_json, revision_number, created_ms FROM rmemory_revisions WHERE logical_id = ?1 AND scope = ?2 AND (project_id = ?3 OR ?2 = 'global')",
    ) {
        let pid_param: Option<&str> = if scope == "project" {
            Some(project_id)
        } else {
            None
        };
        if let Ok(mut rows) = stmt.query(rusqlite::params![id, scope, pid_param]) {
            while let Ok(Some(r)) = rows.next() {
                let meta: Value = serde_json::from_str(
                    &r.get::<_, String>(2).unwrap_or_default(),
                )
                .unwrap_or(Value::Null);
                out.push(RmRevisionRow {
                    revision_id: meta
                        .get("revisionId")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| r.get::<_, String>(0).unwrap_or_default()),
                    logical_id: id.to_string(),
                    scope: scope.to_string(),
                    revision_number: r.get::<_, i64>(3).unwrap_or(0),
                    content: r.get::<_, String>(1).unwrap_or_default(),
                    metadata: meta,
                    created_ms: r.get::<_, i64>(4).unwrap_or(0),
                });
            }
        }
    }
    out.sort_by(|a, b| {
        let ka = a
            .metadata
            .get("revisionCreatedAt")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let kb = b
            .metadata
            .get("revisionCreatedAt")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        kb.cmp(ka)
    });
    out.truncate(capped);
    out
}

fn rm_revise_atomic(
    conn: &Connection,
    id: &str,
    scope: &str,
    project_id: &str,
    content_arg: &str,
    expected_iso: &str,
    reason: &str,
) -> Result<Value, String> {
    let Some(row) = rm_find_atomic(conn, id, scope, project_id) else {
        return Ok(serde_json::json!({"status": "not_found", "id": id}));
    };
    let meta = row.metadata.clone();
    let meta_scope = meta.get("scope").and_then(|v| v.as_str()).unwrap_or("");
    let meta_pid = meta
        .get("projectId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if meta_scope != scope || (scope == "project" && meta_pid != project_id) {
        return Ok(serde_json::json!({"status": "needs_migration", "id": id}));
    }
    let version = rm_meta_version(&meta);
    if version.is_empty() {
        return Ok(serde_json::json!({"status": "needs_migration", "id": id}));
    }
    if !rm_cas_matches(&meta, expected_iso) {
        return Ok(serde_json::json!({
            "status": "conflict",
            "id": id,
            "currentUpdatedAt": version,
        }));
    }
    let prefix = if scope == "global" {
        "[global] ".to_string()
    } else {
        format!("[project:{project_id}] ")
    };
    let stripped = rm_strip_scope_prefix(content_arg);
    let content: String = format!(
        "{}{}",
        prefix,
        stripped.chars().take(8000).collect::<String>()
    );
    if content == row.content {
        return Ok(serde_json::json!({
            "status": "unchanged",
            "id": id,
            "currentUpdatedAt": version,
        }));
    }
    let now_ms = now_ms_i64();
    let now_iso = iso_from_ms(now_ms);
    let current_revision = meta
        .get("revisionNumber")
        .and_then(|v| v.as_i64())
        .unwrap_or(1)
        .max(1);
    let next_revision = current_revision + 1;
    let logical_revision_id = format!(
        "{}::revision:{}:{}",
        id,
        current_revision,
        &sha256_hex(&format!("{version}:{now_iso}"))[..10]
    );
    let revision_storage_id = rm_storage_id(
        &logical_revision_id,
        scope,
        if scope == "project" {
            Some(project_id)
        } else {
            None
        },
    );
    let mut revision_meta = meta.clone();
    if let Value::Object(map) = &mut revision_meta {
        map.insert("type".to_string(), Value::String("memory_revision".to_string()));
        map.insert(
            "originalMemoryId".to_string(),
            Value::String(id.to_string()),
        );
        map.insert(
            "revisionId".to_string(),
            Value::String(revision_storage_id.clone()),
        );
        map.insert(
            "revisionNumber".to_string(),
            Value::Number(current_revision.into()),
        );
        map.insert(
            "revisionCreatedAt".to_string(),
            Value::String(now_iso.clone()),
        );
        map.insert(
            "sourceUpdatedAt".to_string(),
            Value::String(version.clone()),
        );
        map.insert(
            "archivedReason".to_string(),
            Value::String(
                reason.chars().take(160).collect(),
            ),
        );
    }
    conn.execute(
        "INSERT INTO rmemory_revisions (revision_storage_id, logical_id, scope, project_id, revision_number, content, metadata_json, created_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT(revision_storage_id) DO UPDATE SET content = excluded.content, metadata_json = excluded.metadata_json",
        rusqlite::params![
            revision_storage_id,
            id,
            scope,
            if scope == "project" { Some(project_id) } else { None },
            current_revision,
            row.content,
            revision_meta.to_string(),
            now_ms,
        ],
    )
    .map_err(|e| e.to_string())?;
    // Verify snapshot before touching the active row.
    let snap_ok: bool = conn
        .query_row(
            "SELECT content FROM rmemory_revisions WHERE revision_storage_id = ?1",
            rusqlite::params![revision_storage_id.clone()],
            |r| r.get::<_, String>(0),
        )
        .map(|c| c == row.content)
        .unwrap_or(false);
    if !snap_ok {
        return Err(
            "Revision backup could not be verified; current memory was not changed.".to_string(),
        );
    }
    let mut existing_for_env = meta.clone();
    if let Value::Object(map) = &mut existing_for_env {
        map.insert("type".to_string(), Value::String("memory".to_string()));
        map.insert(
            "reviewState".to_string(),
            Value::String("unreviewed".to_string()),
        );
        map.insert(
            "lifecycleState".to_string(),
            Value::String("active".to_string()),
        );
        map.insert(
            "validationStatus".to_string(),
            Value::String("unverified".to_string()),
        );
        map.insert(
            "revisionNumber".to_string(),
            Value::Number(next_revision.into()),
        );
        map.insert(
            "supersedesMemoryId".to_string(),
            Value::String(revision_storage_id.clone()),
        );
        for drop_key in [
            "supersededByMemoryId",
            "supersededAt",
            "reviewedAt",
            "reviewedBy",
            "quarantineReason",
            "conflictWithMemoryIds",
        ] {
            map.remove(drop_key);
        }
    }
    let agent_tier = meta
        .pointer("/provenance/agentTier")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let active_meta = rm_create_metadata(
        &RmMetaInput {
            memory_id: id.to_string(),
            memory_type: meta
                .get("memoryType")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            scope: scope.to_string(),
            project_id: Some(project_id.to_string()),
            session_id: None,
            task_id: None,
            source: "rmemory_revise".to_string(),
            agent_tier,
            created_at: meta
                .get("createdAt")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            validation_status: Some("unverified".to_string()),
            existing: Some(existing_for_env),
        },
        &now_iso,
    )?;
    rm_upsert_atomic(
        conn,
        &row.storage_id,
        id,
        scope,
        if scope == "project" {
            Some(project_id)
        } else {
            None
        },
        &content,
        &active_meta,
        now_ms,
    )?;
    // Mark snapshot superseded (best-effort with warning, TS parity).
    let mut history_warning: Option<String> = None;
    {
        let mut hist_meta = revision_meta.clone();
        if let Value::Object(map) = &mut hist_meta {
            map.insert(
                "lifecycleState".to_string(),
                Value::String("superseded".to_string()),
            );
            map.insert(
                "supersededAt".to_string(),
                Value::String(now_iso.clone()),
            );
            map.insert(
                "supersededByMemoryId".to_string(),
                Value::String(id.to_string()),
            );
        }
        let upd = conn.execute(
            "UPDATE rmemory_revisions SET metadata_json = ?1 WHERE revision_storage_id = ?2",
            rusqlite::params![hist_meta.to_string(), revision_storage_id],
        );
        if upd.is_err() {
            history_warning = Some(
                "The new active version was verified, but its archived snapshot's supersession marker could not be verified. The preserved snapshot remains in revision history."
                    .to_string(),
            );
        }
    }
    let mut result = serde_json::Map::new();
    result.insert("status".to_string(), Value::String("revised".to_string()));
    result.insert("id".to_string(), Value::String(id.to_string()));
    result.insert(
        "currentUpdatedAt".to_string(),
        Value::String(version),
    );
    result.insert("updatedAt".to_string(), Value::String(now_iso));
    result.insert(
        "revisionId".to_string(),
        Value::String(revision_storage_id),
    );
    result.insert(
        "revisionNumber".to_string(),
        Value::Number(next_revision.into()),
    );
    if let Some(w) = history_warning {
        result.insert("historyWarning".to_string(), Value::String(w));
    }
    Ok(Value::Object(result))
}

pub(crate) fn execute_rmemory_revise(req: &TurnRequest, args: &Value) -> (String, bool) {
    if let Some(msg) = rm_primary_gate(
        req,
        "Error: memory revision is restricted to the primary agent tier; subagents are read-only."
            .to_string(),
    ) {
        return msg;
    }
    let id = rm_arg_string(args, "id");
    let id = id.trim().to_string();
    let action = {
        let a = rm_arg_string(args, "action");
        if a.is_empty() {
            "preview".to_string()
        } else {
            a
        }
    };
    let scope = if rm_arg_string(args, "scope") == "global" {
        "global"
    } else {
        "project"
    };
    if id.is_empty() {
        return ("Error: memory id is required.".to_string(), false);
    }
    let project_id = rmemory_project_id(&req.workspace);
    let run = (|| -> Result<String, String> {
        let conn = open_rmemory_db()?;
        if action == "history" {
            let limit = rm_arg_i64(args, "limit").unwrap_or(20);
            let items = rm_list_revisions(&conn, &id, scope, &project_id, limit);
            let revs: Vec<Value> = items
                .iter()
                .map(|r| {
                    let content_slice: String = r.content.chars().take(4000).collect();
                    serde_json::json!({
                        "revisionId": r.revision_id,
                        "revisionNumber": r.revision_number,
                        "revisionCreatedAt": r.metadata.get("revisionCreatedAt").cloned().unwrap_or(Value::Null),
                        "sourceUpdatedAt": r.metadata.get("sourceUpdatedAt").cloned().unwrap_or(Value::Null),
                        "content": content_slice,
                        "metadata": rm_safe_metadata(&r.metadata),
                    })
                })
                .collect();
            let count = revs.len();
            return Ok(serde_json::to_string_pretty(&serde_json::json!({
                "id": id,
                "scope": scope,
                "count": count,
                "revisions": revs,
            }))
            .unwrap_or_else(|_| "{}".to_string()));
        }
        if action == "preview" || action == "apply" {
            let content_arg = rm_arg_string(args, "content");
            if content_arg.trim().is_empty() {
                return Ok("Error: content is required for preview/apply.".to_string());
            }
            let Some(preview) =
                rm_preview_revision(&conn, &id, scope, &project_id, &content_arg)?
            else {
                return Ok(format!("No {}-scope memory found for ID: {}.", scope, id));
            };
            if action == "preview" {
                return Ok(serde_json::to_string_pretty(&serde_json::json!({
                    "mode": "preview_only",
                    "id": id,
                    "scope": scope,
                    "expectedUpdatedAt": preview.expected_updated_at,
                    "revisionNumber": preview.revision_number,
                    "before": preview.current_content,
                    "after": preview.proposed_content,
                    "metadata": rm_safe_metadata(&preview.metadata),
                }))
                .unwrap_or_else(|_| "{}".to_string()));
            }
            let expected = rm_arg_string(args, "expectedUpdatedAt");
            if expected.trim().is_empty() {
                return Ok(format!(
                    "Error: apply requires expectedUpdatedAt from preview. Current token: {}",
                    preview.expected_updated_at
                ));
            }
            if iso_canonical(&expected).as_deref() != Some(preview.expected_updated_at.as_str()) {
                return Ok(serde_json::to_string_pretty(&serde_json::json!({
                    "status": "conflict",
                    "currentUpdatedAt": preview.expected_updated_at,
                    "message": "Memory changed since preview; preview again before applying.",
                }))
                .unwrap_or_else(|_| "{}".to_string()));
            }
            let before_slice: String = preview.current_content.chars().take(800).collect();
            let after_slice: String = preview.proposed_content.chars().take(800).collect();
            let Some(answer) = rm_ask(
                req,
                &format!(
                    "Revise {}-scope memory \"{}\"?\n\nBefore: {}\n\nAfter: {}\n\nA recoverable snapshot will be stored.",
                    scope, id, before_slice, after_slice
                ),
            ) else {
                return Ok(
                    "Error: revision confirmation was unavailable; no memory was changed."
                        .to_string(),
                );
            };
            if answer != "Yes" {
                return Ok("Memory revision cancelled; no records were changed.".to_string());
            }
            let reason = {
                let r = rm_arg_string(args, "reason");
                if r.is_empty() {
                    "owner_confirmed_revision".to_string()
                } else {
                    r
                }
            };
            let result = rm_revise_atomic(
                &conn, &id, scope, &project_id, &content_arg, &expected, &reason,
            )?;
            return Ok(serde_json::to_string_pretty(&result).unwrap_or_else(|_| "{}".to_string()));
        }
        if action == "restore" {
            let revision_id = rm_arg_string(args, "revisionId");
            let revision_id = revision_id.trim().to_string();
            if revision_id.is_empty() {
                return Ok(
                    "Error: revisionId from rmemory_revise history is required.".to_string(),
                );
            }
            let expected = rm_arg_string(args, "expectedUpdatedAt");
            if expected.trim().is_empty() {
                return Ok(
                    "Error: restore requires expectedUpdatedAt from current memory inspect/preview."
                        .to_string(),
                );
            }
            let history = rm_list_revisions(&conn, &id, scope, &project_id, 100);
            let Some(revision) = history.iter().find(|r| r.revision_id == revision_id) else {
                return Ok(
                    "Error: revision was not found within this memory's exact scope; nothing was changed."
                        .to_string(),
                );
            };
            let restored_slice: String = revision.content.chars().take(1000).collect();
            let Some(answer) = rm_ask(
                req,
                &format!(
                    "Restore {}-scope memory \"{}\" to revision {}?\n\nRestored content: {}",
                    scope, id, revision.revision_number, restored_slice
                ),
            ) else {
                return Ok(
                    "Error: restore confirmation was unavailable; no memory was changed."
                        .to_string(),
                );
            };
            if answer != "Yes" {
                return Ok("Memory restore cancelled; no records were changed.".to_string());
            }
            let result = rm_revise_atomic(
                &conn,
                &id,
                scope,
                &project_id,
                &revision.content.clone(),
                &expected,
                &format!("restore:{revision_id}"),
            )?;
            return Ok(serde_json::to_string_pretty(&result).unwrap_or_else(|_| "{}".to_string()));
        }
        Ok("Error: action must be preview, apply, history, or restore.".to_string())
    })();
    match run {
        Ok(text) => (text, false),
        Err(e) => (
            format!(
                "Memory revision workflow failed: {e}. No automatic overwrite or deletion was performed."
            ),
            false,
        ),
    }
}

fn rm_review_single(
    conn: &Connection,
    id: &str,
    scope: &str,
    project_id: &str,
    expected_iso: &str,
    action: &str,
    reason: &str,
    reviewed_by: &str,
    conflict_with: &[String],
) -> Result<Value, String> {
    let Some(row) = rm_find_atomic(conn, id, scope, project_id) else {
        return Ok(serde_json::json!({"status": "not_found", "id": id}));
    };
    let meta = row.metadata.clone();
    let meta_scope = meta.get("scope").and_then(|v| v.as_str()).unwrap_or("");
    let meta_pid = meta
        .get("projectId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if meta_scope != scope || (scope == "project" && meta_pid != project_id) {
        return Ok(serde_json::json!({"status": "needs_migration", "id": id}));
    }
    let version = rm_meta_version(&meta);
    if version.is_empty() || !rm_cas_matches(&meta, expected_iso) {
        let mut result = serde_json::Map::new();
        result.insert("status".to_string(), Value::String("conflict".to_string()));
        result.insert("id".to_string(), Value::String(id.to_string()));
        if !version.is_empty() {
            result.insert("currentUpdatedAt".to_string(), Value::String(version));
        }
        return Ok(Value::Object(result));
    }
    let now_ms = now_ms_i64();
    let now_iso = iso_from_ms(now_ms);
    let mut next = meta.clone();
    let set = |map: &mut serde_json::Map<String, Value>, k: &str, v: Value| {
        map.insert(k.to_string(), v);
    };
    match action {
        "verify" => {
            let lifecycle = meta
                .get("lifecycleState")
                .and_then(|v| v.as_str())
                .unwrap_or("active");
            let review = meta
                .get("reviewState")
                .and_then(|v| v.as_str())
                .unwrap_or("unreviewed");
            if matches!(lifecycle, "conflicted" | "superseded" | "expired") || review == "quarantined" {
                return Ok(serde_json::json!({"status": "review_required", "id": id}));
            }
            if let Value::Object(map) = &mut next {
                set(map, "reviewState", Value::String("reviewed".to_string()));
                set(map, "validationStatus", Value::String("verified".to_string()));
                set(map, "lastVerifiedAt", Value::String(now_iso.clone()));
                map.remove("quarantineReason");
            }
        }
        "quarantine" => {
            if let Value::Object(map) = &mut next {
                set(map, "reviewState", Value::String("quarantined".to_string()));
                set(
                    map,
                    "quarantineReason",
                    Value::String(reason.chars().take(240).collect()),
                );
            }
        }
        "unquarantine" => {
            if meta.get("reviewState").and_then(|v| v.as_str()) != Some("quarantined") {
                return Ok(serde_json::json!({"status": "not_quarantined", "id": id}));
            }
            if let Value::Object(map) = &mut next {
                set(map, "reviewState", Value::String("unreviewed".to_string()));
                set(
                    map,
                    "validationStatus",
                    Value::String("unverified".to_string()),
                );
                map.remove("quarantineReason");
            }
        }
        "mark_conflicted" => {
            let mut ids: Vec<String> = Vec::new();
            for raw in conflict_with {
                let t: String = raw.trim().chars().take(160).collect();
                if !t.is_empty() && t != id && !ids.contains(&t) {
                    ids.push(t);
                }
            }
            ids.truncate(20);
            if ids.is_empty() {
                return Err("At least one other memory ID is required to mark a conflict.".to_string());
            }
            if let Value::Object(map) = &mut next {
                set(map, "lifecycleState", Value::String("conflicted".to_string()));
                set(map, "reviewState", Value::String("unreviewed".to_string()));
                set(map, "validationStatus", Value::String("candidate".to_string()));
                set(
                    map,
                    "conflictWithMemoryIds",
                    Value::Array(ids.into_iter().map(Value::String).collect()),
                );
            }
        }
        _ => {
            if meta.get("lifecycleState").and_then(|v| v.as_str()) != Some("conflicted") {
                return Ok(serde_json::json!({"status": "not_conflicted", "id": id}));
            }
            if let Value::Object(map) = &mut next {
                set(map, "lifecycleState", Value::String("active".to_string()));
                set(map, "reviewState", Value::String("reviewed".to_string()));
                set(
                    map,
                    "validationStatus",
                    Value::String("unverified".to_string()),
                );
                map.remove("conflictWithMemoryIds");
            }
        }
    }
    if let Value::Object(map) = &mut next {
        set(map, "updatedAt", Value::String(now_iso.clone()));
        set(map, "reviewedAt", Value::String(now_iso.clone()));
        set(
            map,
            "reviewedBy",
            Value::String(reviewed_by.chars().take(128).collect()),
        );
    }
    rm_upsert_atomic(
        conn,
        &row.storage_id,
        id,
        scope,
        if scope == "project" {
            Some(project_id)
        } else {
            None
        },
        &row.content,
        &next,
        now_ms,
    )?;
    Ok(serde_json::json!({
        "status": "updated",
        "id": id,
        "action": action,
        "updatedAt": now_iso,
    }))
}

fn rm_review_pair(
    conn: &Connection,
    first_id: &str,
    first_expected: &str,
    second_id: &str,
    second_expected: &str,
    scope: &str,
    project_id: &str,
    reviewed_by: &str,
    reason: &str,
    resolve: bool,
) -> Result<Value, String> {
    if first_id == second_id {
        return Err("Conflict pair requires two distinct memory IDs.".to_string());
    }
    let first = rm_find_atomic(conn, first_id, scope, project_id);
    let second = rm_find_atomic(conn, second_id, scope, project_id);
    if first.is_none() || second.is_none() {
        return Ok(serde_json::json!({
            "status": "not_found",
            "firstFound": first.is_some(),
            "secondFound": second.is_some(),
        }));
    }
    let first = first.unwrap();
    let second = second.unwrap();
    let valid_scope = |row: &RmAtomic| -> bool {
        let ms = row.metadata.get("scope").and_then(|v| v.as_str()).unwrap_or("");
        let mp = row
            .metadata
            .get("projectId")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        ms == scope && (if scope == "global" { mp.is_empty() } else { mp == project_id })
    };
    if !valid_scope(&first) || !valid_scope(&second) {
        return Ok(serde_json::json!({"status": "needs_migration"}));
    }
    let first_version = rm_meta_version(&first.metadata);
    let second_version = rm_meta_version(&second.metadata);
    if first_version.is_empty()
        || second_version.is_empty()
        || !rm_cas_matches(&first.metadata, first_expected)
        || !rm_cas_matches(&second.metadata, second_expected)
    {
        let mut result = serde_json::Map::new();
        result.insert("status".to_string(), Value::String("conflict".to_string()));
        if !first_version.is_empty() {
            result.insert(
                "firstUpdatedAt".to_string(),
                Value::String(first_version),
            );
        }
        if !second_version.is_empty() {
            result.insert(
                "secondUpdatedAt".to_string(),
                Value::String(second_version),
            );
        }
        return Ok(Value::Object(result));
    }
    let first_key = first
        .metadata
        .get("assertionKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let second_key = second
        .metadata
        .get("assertionKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let now_ms = now_ms_i64();
    let now_iso = iso_from_ms(now_ms);
    let actor: String = {
        let a = if reviewed_by.is_empty() {
            "owner".to_string()
        } else {
            reviewed_by.to_string()
        };
        a.chars().take(128).collect()
    };
    if resolve {
        let has_link = |row: &RmAtomic, other: &str| -> bool {
            row.metadata
                .get("conflictWithMemoryIds")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().any(|x| x.as_str() == Some(other)))
                .unwrap_or(false)
        };
        if first_key.is_empty()
            || first_key != second_key
            || first.metadata.get("lifecycleState").and_then(|v| v.as_str()) != Some("conflicted")
            || second.metadata.get("lifecycleState").and_then(|v| v.as_str()) != Some("conflicted")
            || !has_link(&first, second_id)
            || !has_link(&second, first_id)
        {
            return Ok(serde_json::json!({"status": "not_conflicted_pair"}));
        }
        let mut apply = |row: &RmAtomic| -> Value {
            let mut next = row.metadata.clone();
            if let Value::Object(map) = &mut next {
                map.insert("updatedAt".to_string(), Value::String(now_iso.clone()));
                map.insert(
                    "lifecycleState".to_string(),
                    Value::String("active".to_string()),
                );
                map.insert(
                    "reviewState".to_string(),
                    Value::String("reviewed".to_string()),
                );
                map.insert(
                    "validationStatus".to_string(),
                    Value::String("unverified".to_string()),
                );
                map.insert("reviewedAt".to_string(), Value::String(now_iso.clone()));
                map.insert("reviewedBy".to_string(), Value::String(actor.clone()));
                map.remove("conflictWithMemoryIds");
            }
            next
        };
        let first_meta = apply(&first);
        let second_meta = apply(&second);
        rm_upsert_atomic(
            conn,
            &first.storage_id,
            first_id,
            scope,
            if scope == "project" { Some(project_id) } else { None },
            &first.content,
            &first_meta,
            now_ms,
        )?;
        rm_upsert_atomic(
            conn,
            &second.storage_id,
            second_id,
            scope,
            if scope == "project" { Some(project_id) } else { None },
            &second.content,
            &second_meta,
            now_ms,
        )?;
        return Ok(serde_json::json!({
            "status": "resolved",
            "firstId": first_id,
            "secondId": second_id,
            "assertionKey": first_key,
            "updatedAt": now_iso,
            "validationStatus": "unverified",
        }));
    }
    if first_key.is_empty()
        || first_key != second_key
        || rm_normalized_assertion(&first.content) == rm_normalized_assertion(&second.content)
    {
        return Ok(serde_json::json!({"status": "not_conflicting"}));
    }
    let reason_slice: String = reason.chars().take(240).collect();
    let make_meta = |row: &RmAtomic, other: &str| -> Value {
        let mut next = row.metadata.clone();
        if let Value::Object(map) = &mut next {
            map.insert(
                "conflictDetectedAt".to_string(),
                Value::String(now_iso.clone()),
            );
            map.insert(
                "conflictDetectedBy".to_string(),
                Value::String(actor.clone()),
            );
            map.insert(
                "conflictReason".to_string(),
                Value::String(reason_slice.clone()),
            );
            map.insert("updatedAt".to_string(), Value::String(now_iso.clone()));
            map.insert(
                "lifecycleState".to_string(),
                Value::String("conflicted".to_string()),
            );
            map.insert(
                "reviewState".to_string(),
                Value::String("unreviewed".to_string()),
            );
            map.insert(
                "validationStatus".to_string(),
                Value::String("candidate".to_string()),
            );
            map.insert(
                "conflictWithMemoryIds".to_string(),
                Value::Array(vec![Value::String(other.to_string())]),
            );
        }
        next
    };
    let first_meta = make_meta(&first, second_id);
    let second_meta = make_meta(&second, first_id);
    rm_upsert_atomic(
        conn,
        &first.storage_id,
        first_id,
        scope,
        if scope == "project" { Some(project_id) } else { None },
        &first.content,
        &first_meta,
        now_ms,
    )?;
    rm_upsert_atomic(
        conn,
        &second.storage_id,
        second_id,
        scope,
        if scope == "project" { Some(project_id) } else { None },
        &second.content,
        &second_meta,
        now_ms,
    )?;
    Ok(serde_json::json!({
        "status": "marked_conflicted",
        "firstId": first_id,
        "secondId": second_id,
        "assertionKey": first_key,
        "updatedAt": now_iso,
    }))
}

pub(crate) fn execute_rmemory_review(req: &TurnRequest, args: &Value) -> (String, bool) {
    if let Some(msg) = rm_primary_gate(
        req,
        "Error: memory review mutations are restricted to the primary agent tier; subagents are read-only."
            .to_string(),
    ) {
        return msg;
    }
    let action = {
        let a = rm_arg_string(args, "action");
        if a.is_empty() {
            "conflicts".to_string()
        } else {
            a
        }
    };
    let project_id = rmemory_project_id(&req.workspace);
    let scope = if rm_arg_string(args, "scope") == "global" {
        "global"
    } else {
        "project"
    };
    let run = (|| -> Result<String, String> {
        let conn = open_rmemory_db()?;
        if action == "conflicts" {
            let mut rows: Vec<RmAtomic> = rm_scoped_rows(&conn, &project_id);
            rows.sort_by(|a, b| rm_row_sort_key(b).cmp(&rm_row_sort_key(a)));
            rows.truncate(500);
            let scanned = rows.len();
            let records: Vec<(String, String, Value)> = rows
                .iter()
                .map(|r| (r.logical_id.clone(), r.content.clone(), r.metadata.clone()))
                .collect();
            let mut conflicts = rm_detect_conflicts(&records);
            let limit = match rm_arg_f64(args, "limit") {
                Some(f) if f != 0.0 => f.trunc() as i64,
                _ => 50,
            }
            .clamp(1, 200) as usize;
            conflicts.truncate(limit);
            let rendered: Vec<Value> = conflicts
                .iter()
                .map(|(akey, skey, ida, idb)| {
                    let assertion_for = |mid: &str| -> Value {
                        let found = rows.iter().find(|r| {
                            r.logical_id == mid
                                && if skey == "global" {
                                    r.scope == "global"
                                } else {
                                    r.metadata
                                        .get("projectId")
                                        .and_then(|v| v.as_str())
                                        .map(|p| format!("project:{p}"))
                                        .as_deref()
                                        == Some(skey.as_str())
                                }
                        });
                        match found {
                            Some(r) => serde_json::json!({
                                "id": r.logical_id,
                                "content": r.content.chars().take(1000).collect::<String>(),
                                "updatedAt": r.metadata.get("updatedAt").cloned().unwrap_or(Value::Null),
                            }),
                            None => serde_json::json!({"id": mid, "missing": true}),
                        }
                    };
                    serde_json::json!({
                        "assertionKey": akey,
                        "scopeKey": skey,
                        "memoryIds": [ida, idb],
                        "assertions": [assertion_for(ida), assertion_for(idb)],
                    })
                })
                .collect();
            return Ok(serde_json::to_string_pretty(&serde_json::json!({
                "mode": "review_preview_only",
                "scanned": scanned,
                "conflicts": rendered,
            }))
            .unwrap_or_else(|_| "{}".to_string()));
        }
        if action == "preview_legacy_mapping" || action == "map_legacy" {
            return Ok(
                "Error: legacy mapping is only available against the TS native store; the slice store has no legacy rows. No records were changed."
                    .to_string(),
            );
        }
        let id = rm_arg_string(args, "id");
        let id = id.trim().to_string();
        if id.is_empty() {
            return Ok("Error: id is required for this review action.".to_string());
        }
        let Some(current) = rm_find_atomic(&conn, &id, scope, &project_id) else {
            return Ok(format!("No {}-scope memory found for ID: {}.", scope, id));
        };
        let expected = rm_arg_string(args, "expectedUpdatedAt");
        let expected = expected.trim().to_string();
        if expected.is_empty() {
            let token = current
                .metadata
                .get("updatedAt")
                .and_then(|v| v.as_str())
                .unwrap_or("missing");
            return Ok(format!(
                "Error: expectedUpdatedAt is required. Current token: {}",
                token
            ));
        }
        if !rm_cas_matches(&current.metadata, &expected) {
            return Ok(serde_json::to_string_pretty(&serde_json::json!({
                "status": "conflict",
                "currentUpdatedAt": current.metadata.get("updatedAt").cloned().unwrap_or(Value::Null),
                "message": "Memory changed; inspect again before review.",
            }))
            .unwrap_or_else(|_| "{}".to_string()));
        }
        // Peer handling for pair actions.
        let mut peer: Option<RmAtomic> = None;
        if action == "mark_conflicted" || action == "resolve_conflict" {
            let with_id = rm_arg_string(args, "withId");
            let with_id = with_id.trim().to_string();
            if with_id.is_empty() || with_id == id {
                return Ok("Error: withId must be a different memory ID.".to_string());
            }
            let Some(p) = rm_find_atomic(&conn, &with_id, scope, &project_id) else {
                return Ok(format!(
                    "No matching {}-scope memory found for conflict peer {}.",
                    scope, with_id
                ));
            };
            if action == "mark_conflicted" {
                let pair_records = vec![
                    (
                        current.logical_id.clone(),
                        current.content.clone(),
                        current.metadata.clone(),
                    ),
                    (p.logical_id.clone(), p.content.clone(), p.metadata.clone()),
                ];
                if rm_detect_conflicts(&pair_records).len() != 1 {
                    return Ok(
                        "Error: the pair does not prove a conflict. Both records must share the same explicit assertionKey and exact scope, with different normalized assertions."
                            .to_string(),
                    );
                }
            } else {
                let linked = |row: &RmAtomic, other: &str| -> bool {
                    row.metadata
                        .get("conflictWithMemoryIds")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().any(|x| x.as_str() == Some(other)))
                        .unwrap_or(false)
                };
                if current.metadata.get("lifecycleState").and_then(|v| v.as_str())
                    != Some("conflicted")
                    || p.metadata.get("lifecycleState").and_then(|v| v.as_str())
                        != Some("conflicted")
                    || !linked(&current, &p.logical_id)
                    || !linked(&p, &current.logical_id)
                {
                    return Ok(
                        "Error: resolve_conflict requires a currently symmetric conflict pair. No records were changed."
                            .to_string(),
                    );
                }
            }
            peer = Some(p);
        }
        let reason = rm_arg_string(args, "reason");
        let action_text: Option<String> = match action.as_str() {
            "mark_conflicted" => Some(format!(
                "Mark both \"{}\" and \"{}\" as conflicting so neither is injected into recall?",
                id,
                peer.as_ref().map(|p| p.logical_id.clone()).unwrap_or_default()
            )),
            "verify" => Some(format!(
                "Mark \"{}\" as reviewed and verified? This records an owner verification timestamp.",
                id
            )),
            "quarantine" => Some(format!(
                "Quarantine \"{}\" from default recall? Reason: {}",
                id,
                if reason.is_empty() {
                    "Owner requested quarantine".to_string()
                } else {
                    reason.clone()
                }
            )),
            "unquarantine" => Some(format!(
                "Remove quarantine from \"{}\"? It will return to unverified state and may be recalled again.",
                id
            )),
            "resolve_conflict" => Some(format!(
                "Resolve the conflict relationship between \"{}\" and \"{}\"? Both will return to reviewed but unverified state; neither assertion is chosen as truth.",
                id,
                peer.as_ref().map(|p| p.logical_id.clone()).unwrap_or_default()
            )),
            _ => None,
        };
        let Some(question) = action_text else {
            return Ok("Error: unknown review action.".to_string());
        };
        let Some(answer) = rm_ask(req, &question) else {
            return Ok(
                "Error: review confirmation was unavailable; no memory was changed.".to_string(),
            );
        };
        if answer != "Yes" {
            return Ok("Memory review cancelled; no records were changed.".to_string());
        }
        let reviewed_by = rm_tier_name(req).to_string();
        let result = if let Some(p) = &peer {
            if action == "mark_conflicted" {
                rm_review_pair(
                    &conn,
                    &id,
                    &expected,
                    &p.logical_id,
                    p.metadata
                        .get("updatedAt")
                        .and_then(|v| v.as_str())
                        .unwrap_or(""),
                    scope,
                    &project_id,
                    &reviewed_by,
                    &if reason.is_empty() {
                        "Owner confirmed conflicting assertions".to_string()
                    } else {
                        reason.clone()
                    },
                    false,
                )?
            } else {
                rm_review_pair(
                    &conn,
                    &id,
                    &expected,
                    &p.logical_id,
                    p.metadata
                        .get("updatedAt")
                        .and_then(|v| v.as_str())
                        .unwrap_or(""),
                    scope,
                    &project_id,
                    &reviewed_by,
                    "",
                    true,
                )?
            }
        } else {
            rm_review_single(
                &conn,
                &id,
                scope,
                &project_id,
                &expected,
                &action,
                &reason,
                &reviewed_by,
                &[],
            )?
        };
        Ok(serde_json::to_string_pretty(&result).unwrap_or_else(|_| "{}".to_string()))
    })();
    match run {
        Ok(text) => (text, false),
        Err(e) => (format!("Memory review failed: {e}."), false),
    }
}

pub(crate) fn rm_preview_retention(
    records: &[(String, String, String, Value)],
    now_ms: i64,
    limit: i64,
) -> Value {
    // records: (logical_id, scope, content, metadata)
    let lim = limit.clamp(1, 500) as usize;
    let mut items: Vec<Value> = Vec::new();
    let mut skipped_quarantined = 0i64;
    let mut by_global = 0i64;
    let mut by_project = 0i64;
    for (id, rec_scope, _content, meta) in records {
        if meta.get("reviewState").and_then(|v| v.as_str()) == Some("quarantined") {
            skipped_quarantined += 1;
            continue;
        }
        let lifecycle = meta
            .get("lifecycleState")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let validation = meta
            .get("validationStatus")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if validation == "stale"
            || matches!(lifecycle, "expired" | "superseded" | "conflicted")
        {
            continue;
        }
        let (should_inject, state, age_days) = rm_assess_freshness(meta, now_ms);
        let _ = should_inject;
        if state != "stale" && state != "expired" {
            continue;
        }
        if rm_infer_retention(meta) == Some("durable") {
            continue;
        }
        let scope_resolved = match meta.get("scope").and_then(|v| v.as_str()) {
            Some("global") => "global",
            Some("project") => "project",
            _ => rec_scope.as_str(),
        };
        if scope_resolved != "global" && scope_resolved != "project" {
            continue;
        }
        let pid = meta.get("projectId").and_then(|v| v.as_str());
        if scope_resolved == "project" && pid.is_none() {
            continue;
        }
        let has_retention_hint = meta.get("retentionClass").is_some()
            || rm_infer_retention(meta).is_some()
            || meta.get("expiresAt").is_some();
        if !has_retention_hint {
            continue;
        }
        let mut item = serde_json::Map::new();
        item.insert("id".to_string(), Value::String(id.clone()));
        item.insert("scope".to_string(), Value::String(scope_resolved.to_string()));
        if scope_resolved == "project" {
            if let Some(p) = pid {
                item.insert("projectId".to_string(), Value::String(p.to_string()));
            }
        }
        if let Some(ua) = meta.get("updatedAt").and_then(|v| v.as_str()) {
            item.insert(
                "expectedUpdatedAt".to_string(),
                Value::String(ua.to_string()),
            );
        }
        item.insert("state".to_string(), Value::String(state.to_string()));
        let reason = match state {
            "expired" => "explicit_expiry_reached".to_string(),
            _ => {
                let rc = rm_infer_retention(meta).unwrap_or("");
                match rc {
                    "temporary" => "type_specific_freshness_interval_exceeded_7_days".to_string(),
                    "environment" => {
                        "type_specific_freshness_interval_exceeded_30_days".to_string()
                    }
                    "decision" => {
                        "type_specific_freshness_interval_exceeded_180_days".to_string()
                    }
                    "task-summary" => {
                        "type_specific_freshness_interval_exceeded_30_days".to_string()
                    }
                    _ => "explicitly_marked_stale".to_string(),
                }
            }
        };
        item.insert("reason".to_string(), Value::String(reason));
        if let Some(age) = age_days {
            item.insert("ageDays".to_string(), Value::Number(age.into()));
        }
        if scope_resolved == "global" {
            by_global += 1;
        } else {
            by_project += 1;
        }
        items.push(Value::Object(item));
        if items.len() >= lim {
            break;
        }
    }
    serde_json::json!({
        "scanned": records.len(),
        "eligibleToMarkStale": items.len(),
        "skippedQuarantined": skipped_quarantined,
        "byScope": {"global": by_global, "project": by_project},
        "items": items,
    })
}

pub(crate) fn execute_rmemory_retention_review(req: &TurnRequest, args: &Value) -> (String, bool) {
    if let Some(msg) = rm_primary_gate(
        req,
        "Error: retention review is restricted to the primary agent tier; subagents are read-only."
            .to_string(),
    ) {
        return msg;
    }
    let action = {
        let a = rm_arg_string(args, "action");
        if a.is_empty() {
            "preview".to_string()
        } else {
            a
        }
    };
    let project_id = rmemory_project_id(&req.workspace);
    let run = (|| -> Result<String, String> {
        let conn = open_rmemory_db()?;
        if action == "preview" {
            let mut rows: Vec<RmAtomic> = rm_scoped_rows(&conn, &project_id);
            rows.sort_by(|a, b| rm_row_sort_key(b).cmp(&rm_row_sort_key(a)));
            let truncated = rows.len() > 500;
            rows.truncate(500);
            let records: Vec<(String, String, String, Value)> = rows
                .iter()
                .map(|r| {
                    (
                        r.logical_id.clone(),
                        r.scope.clone(),
                        r.content.clone(),
                        r.metadata.clone(),
                    )
                })
                .collect();
            let limit = match rm_arg_f64(args, "limit") {
                Some(f) if f != 0.0 => f.trunc() as i64,
                _ => 100,
            };
            let preview = rm_preview_retention(&records, now_ms_i64(), limit);
            let mut obj = match preview {
                Value::Object(m) => m,
                _ => serde_json::Map::new(),
            };
            obj.insert("mode".to_string(), Value::String("preview_only".to_string()));
            obj.insert("exportTruncated".to_string(), Value::Bool(truncated));
            obj.insert(
                "note".to_string(),
                Value::String(
                    "No records were changed or deleted. Review each candidate; mark_stale requires a fresh owner confirmation and matching updatedAt."
                        .to_string(),
                ),
            );
            // TS order: mode first, then preview fields, exportTruncated, note.
            let mut ordered = serde_json::Map::new();
            ordered.insert("mode".to_string(), Value::String("preview_only".to_string()));
            for (k, v) in obj.into_iter() {
                if k != "mode" {
                    ordered.insert(k, v);
                }
            }
            return Ok(
                serde_json::to_string_pretty(&Value::Object(ordered))
                    .unwrap_or_else(|_| "{}".to_string()),
            );
        }
        if action != "mark_stale" {
            return Ok("Error: action must be preview or mark_stale.".to_string());
        }
        let id = rm_arg_string(args, "id");
        let id = id.trim().to_string();
        if id.is_empty() {
            return Ok("Error: id is required for mark_stale.".to_string());
        }
        let scope = if rm_arg_string(args, "scope") == "global" {
            "global"
        } else {
            "project"
        };
        let Some(current) = rm_find_atomic(&conn, &id, scope, &project_id) else {
            return Ok(format!("No {}-scope memory found for ID: {}.", scope, id));
        };
        let expected = rm_arg_string(args, "expectedUpdatedAt");
        let expected = expected.trim().to_string();
        if expected.is_empty() {
            let token = current
                .metadata
                .get("updatedAt")
                .and_then(|v| v.as_str())
                .unwrap_or("missing");
            return Ok(format!(
                "Error: expectedUpdatedAt is required. Current token: {}",
                token
            ));
        }
        let single = vec![(
            current.logical_id.clone(),
            current.scope.clone(),
            current.content.clone(),
            current.metadata.clone(),
        )];
        let preview = rm_preview_retention(&single, now_ms_i64(), 1);
        let eligible = preview
            .get("items")
            .and_then(|v| v.as_array())
            .map(|items| {
                items.iter().any(|i| {
                    i.get("id").and_then(|v| v.as_str()) == Some(id.as_str())
                        && i.get("scope").and_then(|v| v.as_str()) == Some(scope)
                })
            })
            .unwrap_or(false);
        if !eligible {
            return Ok(
                "Error: this record is not an eligible type-aware retention candidate. No changes were made; use rmemory_review to inspect content or keep durable records."
                    .to_string(),
            );
        }
        let reason_arg = rm_arg_string(args, "reason");
        let reason_text = if reason_arg.is_empty() {
            "Retention review interval exceeded".to_string()
        } else {
            reason_arg.clone()
        };
        let Some(answer) = rm_ask(
            req,
            &format!(
                "Mark {}-scope memory \"{}\" stale? This only excludes it from default recall; it does not delete or rewrite content. Reason: {}",
                scope, id, reason_text
            ),
        ) else {
            return Ok(
                "Error: retention confirmation was unavailable; no memory was changed.".to_string(),
            );
        };
        if answer != "Yes" {
            return Ok("Retention update cancelled; no records were changed.".to_string());
        }
        // markAtomicStale port (CAS-guarded status object).
        let meta = current.metadata.clone();
        let meta_scope = meta.get("scope").and_then(|v| v.as_str()).unwrap_or("");
        let meta_pid = meta
            .get("projectId")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let result: Value = if meta_scope != scope
            || (scope == "project" && meta_pid != project_id.as_str())
        {
            serde_json::json!({"status": "needs_migration", "id": id})
        } else if !rm_cas_matches(&meta, &expected) {
            let version = rm_meta_version(&meta);
            let mut obj = serde_json::Map::new();
            obj.insert("status".to_string(), Value::String("conflict".to_string()));
            obj.insert("id".to_string(), Value::String(id.clone()));
            if !version.is_empty() {
                obj.insert("currentUpdatedAt".to_string(), Value::String(version));
            }
            Value::Object(obj)
        } else {
            let now_ms = now_ms_i64();
            let now_iso = iso_from_ms(now_ms);
            let reason_slice: String = {
                let r = if reason_arg.is_empty() {
                    "retention_review".to_string()
                } else {
                    reason_arg.clone()
                };
                r.chars().take(200).collect()
            };
            let mut next = meta.clone();
            if let Value::Object(map) = &mut next {
                map.insert(
                    "validationStatus".to_string(),
                    Value::String("stale".to_string()),
                );
                map.insert("staleReason".to_string(), Value::String(reason_slice));
                map.insert("updatedAt".to_string(), Value::String(now_iso.clone()));
            }
            rm_upsert_atomic(
                &conn,
                &current.storage_id,
                &id,
                scope,
                if scope == "project" {
                    Some(project_id.as_str())
                } else {
                    None
                },
                &current.content,
                &next,
                now_ms,
            )?;
            serde_json::json!({
                "status": "marked_stale",
                "id": id,
                "updatedAt": now_iso,
            })
        };
        Ok(serde_json::to_string_pretty(&result).unwrap_or_else(|_| "{}".to_string()))
    })();
    match run {
        Ok(text) => (text, false),
        Err(e) => (
            format!("Memory retention review failed: {e}. No records were deleted."),
            false,
        ),
    }
}

fn rm_suggest_candidates(text_in: &str, max_candidates: i64) -> Vec<Value> {
    let text_slice: String = text_in.chars().take(12000).collect();
    let cap = max_candidates.clamp(1, 30) as usize;
    let patterns: [(&str, &[&str]); 4] = [
        (
            "decision",
            &[
                "decided",
                "decision",
                "diputuskan",
                "keputusan",
                "gunakan",
                "we chose",
                "pilih",
                "tetapkan",
            ],
        ),
        (
            "preference",
            &[
                "prefer",
                "preference",
                "i prefer",
                "saya lebih suka",
                "saya ingin",
                "aku lebih suka",
                "aku ingin",
                "selalu gunakan",
            ],
        ),
        (
            "fact",
            &[
                "fact",
                "fakta",
                "requirement",
                "persyaratan",
                "constraint",
                "batasan",
            ],
        ),
        (
            "task-summary",
            &["completed", "selesai", "implemented", "diimplementasikan"],
        ),
    ];
    let line_matches = |line: &str, starter: &str| -> bool {
        let lower = line.to_lowercase();
        let Some(rest) = lower.strip_prefix(starter) else {
            return false;
        };
        // Starter must end at a word boundary (space, sep, or end).
        let mut tail = rest.trim_start();
        if let Some(stripped) = tail.strip_prefix([':', '：', '-']) {
            tail = stripped.trim_start();
        }
        !tail.is_empty()
    };
    let mut out: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for raw_line in text_slice.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let len = line.chars().count();
        if len < 12 || len > 800 {
            continue;
        }
        let lower = line.to_lowercase();
        let secret_line = ["password", "token", "secret", "apikey", "api-key", "api key"]
            .iter()
            .any(|k| {
                lower
                    .trim_start()
                    .strip_prefix(k)
                    .map(|rest| {
                        let r = rest.trim_start();
                        r.starts_with(':') || r.starts_with('=')
                    })
                    .unwrap_or(false)
            });
        if secret_line {
            continue;
        }
        let mut matched: Option<&str> = None;
        for (kind, starters) in &patterns {
            if starters.iter().any(|s| line_matches(line, s)) {
                matched = Some(kind);
                break;
            }
        }
        let Some(kind) = matched else {
            continue;
        };
        let content = redact_memory_secrets(line);
        if content.contains("[REDACTED") || content.chars().count() < 12 {
            continue;
        }
        let normalized: String = {
            let mut s = String::with_capacity(content.len());
            let mut last_ws = false;
            for ch in content.chars() {
                if ch.is_whitespace() {
                    if !last_ws {
                        s.push(' ');
                    }
                    last_ws = true;
                } else {
                    s.extend(ch.to_lowercase());
                    last_ws = false;
                }
            }
            s.trim().to_string()
        };
        if seen.contains(&normalized) {
            continue;
        }
        seen.push(normalized.clone());
        out.push(serde_json::json!({
            "id": format!("suggest-{}", &sha256_hex(&format!("{kind}:{normalized}"))[..20]),
            "type": kind,
            "content": content,
            "confidence": 0.6,
            "validationStatus": "candidate",
            "requiresReview": true,
        }));
        if out.len() >= cap {
            break;
        }
    }
    out
}

pub(crate) fn execute_rmemory_suggest(args: &Value) -> (String, bool) {
    let text = rm_arg_string(args, "text");
    let limit = match rm_arg_f64(args, "limit") {
        Some(f) if f != 0.0 => f.trunc() as i64,
        _ => 8,
    };
    let candidates = rm_suggest_candidates(&text, limit);
    (
        serde_json::to_string_pretty(&serde_json::json!({
            "mode": "preview_only",
            "requiresOwnerReview": true,
            "candidates": candidates,
        }))
        .unwrap_or_else(|_| "{}".to_string()),
        false,
    )
}

fn rm_find_by_storage(conn: &Connection, storage_id: &str) -> Option<RmAtomic> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {RM_ATOMIC_COLS} FROM rmemory_atomic WHERE storage_id = ?1"
        ))
        .ok()?;
    let mut rows = stmt.query(rusqlite::params![storage_id]).ok()?;
    match rows.next().ok()? {
        Some(r) => rm_atomic_from_row(r).ok(),
        None => None,
    }
}

fn rm_all_rows(conn: &Connection) -> Vec<RmAtomic> {
    let mut out: Vec<RmAtomic> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(&format!(
        "SELECT {RM_ATOMIC_COLS} FROM rmemory_atomic ORDER BY rowid ASC"
    )) {
        if let Ok(mut rows) = stmt.query([]) {
            while let Ok(Some(r)) = rows.next() {
                if let Ok(a) = rm_atomic_from_row(r) {
                    out.push(a);
                }
            }
        }
    }
    out
}

fn rm_is_canonical_record_metadata(metadata: &Value, memory_id: &str) -> bool {
    metadata.get("memoryId").and_then(|v| v.as_str()) == Some(memory_id)
        && metadata.get("type").and_then(|v| v.as_str()) == Some("memory")
}

fn rm_migrate_legacy_scan(
    conn: &Connection,
    project_id: &str,
    include_global: bool,
    limit: i64,
    dry_run: bool,
) -> Result<Value, String> {
    if project_id.trim().is_empty() {
        return Err("A canonical project ID is required for safe legacy migration.".to_string());
    }
    let records = rm_all_rows(conn);
    let scanned = records.len();
    struct MigCand {
        source_storage: String,
        id: String,
        content: String,
        scope: String,
        metadata: Value,
        created_at: Option<String>,
    }
    let mut candidates: Vec<MigCand> = Vec::new();
    let mut items: Vec<Value> = Vec::new();
    for record in &records {
        let metadata = record.metadata.clone();
        let meta_scope_present = metadata
            .get("scope")
            .map(|v| !v.is_null())
            .unwrap_or(false);
        let meta_type = metadata
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if meta_scope_present || (!meta_type.is_empty() && meta_type != "memory") {
            continue;
        }
        let (scope, content): (String, String) = if record.content.starts_with("[global]") {
            if !include_global {
                continue;
            }
            let rest = &record.content["[global]".len()..];
            if !rest.starts_with(|c: char| c.is_whitespace()) {
                continue;
            }
            ("global".to_string(), rest.trim().to_string())
        } else if record.content.starts_with("[project:") {
            let Some(close) = record.content.find(']') else {
                continue;
            };
            let pid_in = &record.content["[project:".len()..close];
            if pid_in != project_id {
                continue;
            }
            let rest = &record.content[close + 1..];
            if !rest.starts_with(|c: char| c.is_whitespace()) {
                continue;
            }
            ("project".to_string(), rest.trim().to_string())
        } else {
            continue;
        };
        let storage_prefix = format!("{}:", project_id);
        let inferred_id = if scope == "project" && record.storage_id.starts_with(&storage_prefix) {
            record.storage_id[storage_prefix.len()..].to_string()
        } else {
            record.storage_id.clone()
        };
        let id = metadata
            .get("logicalId")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or(inferred_id);
        if id.is_empty() || id.chars().count() > 160 || content.is_empty() {
            let shown: String = id.chars().take(160).collect();
            items.push(serde_json::json!({
                "id": if shown.is_empty() { "[invalid-id]".to_string() } else { shown },
                "scope": scope,
                "status": "skipped",
                "reason": "invalid_id_or_empty_content",
            }));
            continue;
        }
        let created_at = metadata.get("createdAt").and_then(|v| match v {
            Value::String(s) => iso_canonical(s),
            Value::Number(n) => n.as_f64().map(|f| ms_to_iso8601(f as i64)),
            _ => None,
        });
        candidates.push(MigCand {
            source_storage: record.storage_id.clone(),
            id,
            content,
            scope,
            metadata: metadata.clone(),
            created_at,
        });
        if candidates.len() as i64 >= limit {
            break;
        }
    }
    for cand in &candidates {
        let target_storage = rm_storage_id(
            &cand.id,
            &cand.scope,
            if cand.scope == "project" {
                Some(project_id)
            } else {
                None
            },
        );
        let target = rm_find_by_storage(conn, &target_storage);
        if let Some(t) = &target {
            if target_storage != cand.source_storage {
                let same_scope = if cand.scope == "global" {
                    t.scope == "global" && t.project_id.is_none()
                } else {
                    t.scope == "project" && t.project_id.as_deref() == Some(project_id)
                };
                let same_record = rm_is_canonical_record_metadata(&t.metadata, &cand.id)
                    && same_scope
                    && t.content == cand.content;
                if !same_record {
                    items.push(serde_json::json!({
                        "id": cand.id,
                        "scope": cand.scope,
                        "status": "conflict",
                        "reason": "canonical_record_already_exists_with_different_content",
                    }));
                    continue;
                }
                if dry_run {
                    items.push(serde_json::json!({
                        "id": cand.id,
                        "scope": cand.scope,
                        "status": "would_migrate",
                        "reason": "identical_canonical_record_exists",
                    }));
                    continue;
                }
                match conn.execute(
                    "DELETE FROM rmemory_atomic WHERE storage_id = ?1",
                    rusqlite::params![cand.source_storage],
                ) {
                    Ok(_) => items.push(serde_json::json!({
                        "id": cand.id,
                        "scope": cand.scope,
                        "status": "migrated",
                        "reason": "removed_duplicate_legacy_copy",
                    })),
                    Err(_) => items.push(serde_json::json!({
                        "id": cand.id,
                        "scope": cand.scope,
                        "status": "failed",
                        "reason": "could_not_remove_duplicate_legacy_copy",
                    })),
                }
                continue;
            }
        }
        if dry_run {
            items.push(serde_json::json!({
                "id": cand.id,
                "scope": cand.scope,
                "status": "would_migrate",
            }));
            continue;
        }
        let write_result = (|| -> Result<(), String> {
            let memory_type = cand
                .metadata
                .get("memoryType")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("fact")
                .to_string();
            let built = rm_create_metadata(
                &RmMetaInput {
                    memory_id: cand.id.clone(),
                    memory_type: Some(memory_type),
                    scope: cand.scope.clone(),
                    project_id: if cand.scope == "project" {
                        Some(project_id.to_string())
                    } else {
                        None
                    },
                    session_id: None,
                    task_id: None,
                    source: "legacy_prefix_migration".to_string(),
                    agent_tier: None,
                    created_at: cand.created_at.clone(),
                    validation_status: None,
                    existing: Some(cand.metadata.clone()),
                },
                &ms_to_iso8601(now_ms_i64()),
            )?;
            let mut merged = cand.metadata.as_object().cloned().unwrap_or_default();
            if let Value::Object(bm) = built {
                for (k, v) in bm {
                    merged.insert(k, v);
                }
            }
            merged.insert("type".to_string(), Value::String("memory".to_string()));
            merged.insert("scope".to_string(), Value::String(cand.scope.clone()));
            rm_upsert_atomic(
                conn,
                &target_storage,
                &cand.id,
                &cand.scope,
                if cand.scope == "project" {
                    Some(project_id)
                } else {
                    None
                },
                &cand.content,
                &Value::Object(merged),
                now_ms_i64(),
            )
        })();
        if write_result.is_err() {
            items.push(serde_json::json!({
                "id": cand.id,
                "scope": cand.scope,
                "status": "failed",
                "reason": "migration_write_failed; legacy_record_preserved",
            }));
            continue;
        }
        let migrated_row = rm_find_by_storage(conn, &target_storage);
        let valid = migrated_row
            .as_ref()
            .map(|r| {
                rm_is_canonical_record_metadata(&r.metadata, &cand.id)
                    && r.metadata.get("scope").and_then(|v| v.as_str())
                        == Some(cand.scope.as_str())
                    && (if cand.scope == "global" {
                        r.project_id.is_none()
                    } else {
                        r.project_id.as_deref() == Some(project_id)
                    })
                    && r.content == cand.content
            })
            .unwrap_or(false);
        if !valid {
            items.push(serde_json::json!({
                "id": cand.id,
                "scope": cand.scope,
                "status": "failed",
                "reason": "canonical_write_verification_failed; legacy_record_preserved",
            }));
            continue;
        }
        if target_storage != cand.source_storage {
            let _ = conn.execute(
                "DELETE FROM rmemory_atomic WHERE storage_id = ?1",
                rusqlite::params![cand.source_storage],
            );
        }
        items.push(serde_json::json!({
            "id": cand.id,
            "scope": cand.scope,
            "status": "migrated",
        }));
    }
    let migrated_n = items
        .iter()
        .filter(|i| i.get("status").and_then(|v| v.as_str()) == Some("migrated"))
        .count();
    let failed_n = items
        .iter()
        .filter(|i| i.get("status").and_then(|v| v.as_str()) == Some("failed"))
        .count();
    let skipped_n = items
        .iter()
        .filter(|i| {
            matches!(
                i.get("status").and_then(|v| v.as_str()),
                Some("conflict") | Some("skipped")
            )
        })
        .count();
    Ok(serde_json::json!({
        "dryRun": dry_run,
        "scanned": scanned,
        "candidates": candidates.len(),
        "migrated": migrated_n,
        "skipped": skipped_n,
        "failed": failed_n,
        "items": items,
    }))
}

pub(crate) fn execute_rmemory_migrate_legacy(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    if req.subagent.is_some() {
        return (
            "Error: legacy memory migration is restricted to the primary agent tier; subagents are read-only."
                .to_string(),
            false,
        );
    }
    let include_global = args.get("includeGlobal") != Some(&Value::Bool(false));
    let limit_raw = args.get("limit").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let limit: i64 = if limit_raw.is_finite() && limit_raw != 0.0 {
        (limit_raw.floor() as i64).clamp(1, 500)
    } else {
        100
    };
    let project_id = rmemory_project_id(&req.workspace);
    let dry_run = args.get("dryRun") != Some(&Value::Bool(false));
    let work = (|| -> Result<Value, String> {
        let conn = open_rmemory_db()?;
        let preview = rm_migrate_legacy_scan(&conn, &project_id, include_global, limit, true)?;
        let candidates = preview
            .get("candidates")
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        if dry_run {
            let mut out = Map::new();
            out.insert(
                "mode".to_string(),
                Value::String("preview_only".to_string()),
            );
            if let Value::Object(map) = preview {
                for (k, v) in map {
                    out.insert(k, v);
                }
            }
            return Ok(Value::Object(out));
        }
        if candidates == 0 {
            let mut out = Map::new();
            out.insert("mode".to_string(), Value::String("migration".to_string()));
            if let Value::Object(map) = preview {
                for (k, v) in map {
                    out.insert(k, v);
                }
            }
            out.insert(
                "message".to_string(),
                Value::String(
                    "No confidently scoped legacy records need migration.".to_string(),
                ),
            );
            return Ok(Value::Object(out));
        }
        if !(session_granted(&req.session_id)
            || yolo_mode() == "full"
            || yolo_mode() == "scoped"
            || ask_permission(req, tc, args, description, false))
        {
            return Ok(Value::String(
                "Legacy memory migration cancelled; no records were changed.".to_string(),
            ));
        }
        let result = rm_migrate_legacy_scan(&conn, &project_id, include_global, limit, false)?;
        let mut out = Map::new();
        out.insert("mode".to_string(), Value::String("migration".to_string()));
        if let Value::Object(map) = result {
            for (k, v) in map {
                out.insert(k, v);
            }
        }
        Ok(Value::Object(out))
    })();
    match work {
        Ok(Value::String(s)) => (s, false),
        Ok(v) => (
            serde_json::to_string_pretty(&v).unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
        Err(e) => (format!("Legacy memory migration failed: {}.", e), false),
    }
}

fn rm_ts_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::Array(arr)) => arr
            .iter()
            .map(|v| rm_ts_string(Some(v)))
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

fn rm_ts_number(value: Option<&Value>) -> Value {
    match value {
        Some(Value::Number(n)) => Value::Number(n.clone()),
        Some(Value::String(s)) => s
            .trim()
            .parse::<f64>()
            .ok()
            .and_then(serde_json::Number::from_f64)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

fn rm_valid_backup_name(name: &str) -> bool {
    match name.strip_prefix("backup-") {
        Some(rest) => {
            !rest.is_empty()
                && rest.len() <= 95
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        }
        None => false,
    }
}

fn rm_valid_canonical_project(pid: &str) -> bool {
    match pid.strip_prefix("p_") {
        Some(rest) => {
            (rest.len() == 16
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
                || (!rest.is_empty()
                    && rest.len() <= 80
                    && rest
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
        }
        None => false,
    }
}

fn rm_archive_backup_dir(data_dir: &str, name: &str) -> Result<PathBuf, String> {
    if !rm_valid_backup_name(name) {
        return Err("Invalid RMemory backup identifier.".to_string());
    }
    let root = Path::new(data_dir)
        .join(".index-backups")
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let target = root.join(name).canonicalize().map_err(|e| e.to_string())?;
    if target.parent() != Some(root.as_path()) {
        return Err("Backup path escapes allowed archive directory.".to_string());
    }
    Ok(target)
}

pub(crate) struct RmArchiveCandidate {
    id: String,
    content: String,
    metadata: Value,
}

pub(crate) struct RmArchiveScan {
    pub(crate) archive: String,
    pub(crate) model_name: Value,
    pub(crate) dimensions: Value,
    pub(crate) total: usize,
    pub(crate) eligible: usize,
    pub(crate) ambiguous: usize,
    pub(crate) fingerprint: String,
    pub(crate) candidates: Vec<RmArchiveCandidate>,
}

pub(crate) fn rm_scan_archive(
    data_dir: &str,
    name: &str,
    project_id: &str,
    max_records: usize,
) -> Result<RmArchiveScan, String> {
    if !rm_valid_canonical_project(project_id) {
        return Err("Archive recovery requires a canonical project identifier.".to_string());
    }
    let dirpath = rm_archive_backup_dir(data_dir, name)?;
    let meta_text =
        std::fs::read_to_string(dirpath.join("metadata.json")).map_err(|e| e.to_string())?;
    let meta: Value = serde_json::from_str(&meta_text).map_err(|e| e.to_string())?;
    let model_name_v = meta.get("modelName").cloned().unwrap_or(Value::Null);
    let dimensions_v = meta.get("dimensions").cloned().unwrap_or(Value::Null);
    let db_path = dirpath.join("vectors.db");
    let conn = Connection::open_with_flags(&db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    let rows_vec: Vec<(String, String, String)> = {
        let mut stmt = conn
            .prepare(
                "SELECT id, content, metadata FROM memories_memories ORDER BY rowid ASC LIMIT 20000",
            )
            .map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0).unwrap_or_default(),
                    r.get::<_, String>(1).unwrap_or_default(),
                    r.get::<_, String>(2).unwrap_or_default(),
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut acc = Vec::new();
        for row in mapped {
            if let Ok(t) = row {
                acc.push(t);
            }
        }
        acc
    };
    let total = rows_vec.len();
    let cap = max_records.clamp(1, 250);
    let mut candidates: Vec<RmArchiveCandidate> = Vec::new();
    let mut ambiguous: usize = 0;
    let mut eligible: usize = 0;
    for (row_id, row_content, row_meta) in &rows_vec {
        let parsed: Value = match serde_json::from_str(row_meta) {
            Ok(v) => v,
            Err(_) => {
                ambiguous += 1;
                continue;
            }
        };
        let Some(meta_obj) = parsed.as_object() else {
            continue;
        };
        if meta_obj.get("internalProbe").and_then(|v| v.as_bool()).unwrap_or(false)
            || meta_obj.get("type").and_then(|v| v.as_str()) != Some("memory")
            || meta_obj.get("lifecycleState").and_then(|v| v.as_str()) == Some("superseded")
        {
            continue;
        }
        let scope_raw = meta_obj
            .get("scope")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let mut matches = scope_raw == "global"
            || (scope_raw == "project"
                && meta_obj.get("projectId").and_then(|v| v.as_str()) == Some(project_id));
        if scope_raw.is_empty() {
            matches = row_content.starts_with("[global]")
                || row_content.starts_with(&format!("[project:{}]", project_id));
        }
        let invalid_scope = !scope_raw.is_empty() && scope_raw != "global" && scope_raw != "project";
        if !matches || invalid_scope {
            ambiguous += 1;
            continue;
        }
        eligible += 1;
        if candidates.len() < cap {
            let scope = if !scope_raw.is_empty() {
                scope_raw.clone()
            } else if row_content.starts_with("[global]") {
                "global".to_string()
            } else {
                "project".to_string()
            };
            let mut md = meta_obj.clone();
            md.insert("scope".to_string(), Value::String(scope.clone()));
            if scope == "project" {
                md.insert(
                    "projectId".to_string(),
                    Value::String(project_id.to_string()),
                );
            }
            candidates.push(RmArchiveCandidate {
                id: row_id.clone(),
                content: redact_memory_secrets(row_content),
                metadata: Value::Object(md),
            });
        }
    }
    let keys_json: Vec<Value> = candidates
        .iter()
        .map(|c| serde_json::json!([c.id, c.content]))
        .collect();
    let fp_payload = format!(
        "{{\"name\":{},\"modelName\":{},\"dimensions\":{},\"eligible\":{},\"ambiguous\":{},\"keys\":{}}}",
        serde_json::to_string(name).unwrap_or_else(|_| "\"\"".to_string()),
        serde_json::to_string(&model_name_v).unwrap_or_else(|_| "null".to_string()),
        serde_json::to_string(&dimensions_v).unwrap_or_else(|_| "null".to_string()),
        eligible,
        ambiguous,
        serde_json::to_string(&keys_json).unwrap_or_else(|_| "[]".to_string()),
    );
    let fingerprint = {
        use sha2::{Digest, Sha256};
        let d = Sha256::digest(fp_payload.as_bytes());
        d.iter().map(|b| format!("{:02x}", b)).collect::<String>()
    };
    Ok(RmArchiveScan {
        archive: name.to_string(),
        model_name: model_name_v,
        dimensions: dimensions_v,
        total,
        eligible,
        ambiguous,
        fingerprint,
        candidates,
    })
}

pub(crate) fn execute_rmemory_archive_recovery(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    if req.subagent.is_some() {
        return (
            "Error: archive recovery requires primary-agent privileges; subagents are read-only."
                .to_string(),
            false,
        );
    }
    let action = rm_arg_string(args, "action");
    let data_dir = format!(
        "{}/rmemory",
        current_config().config_dir.trim_end_matches('/')
    );
    let project_id = rmemory_project_id(&req.workspace);
    if action == "list" {
        let archives = (|| -> Vec<Value> {
            let base = format!("{}/.index-backups", data_dir);
            let Ok(rd) = std::fs::read_dir(&base) else {
                return Vec::new();
            };
            let mut names: Vec<String> = rd
                .filter_map(|e| e.ok())
                .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| rm_valid_backup_name(n))
                .collect();
            names.sort();
            let mut out = Vec::new();
            for name in names {
                if let Ok(dirpath) = rm_archive_backup_dir(&data_dir, &name) {
                    if !dirpath.join("vectors.db").is_file() {
                        continue;
                    }
                    if let Ok(text) = std::fs::read_to_string(dirpath.join("metadata.json")) {
                        if let Ok(m) = serde_json::from_str::<Value>(&text) {
                            out.push(serde_json::json!({
                                "name": name,
                                "modelName": rm_ts_string(m.get("modelName")),
                                "dimensions": rm_ts_number(m.get("dimensions")),
                            }));
                        }
                    }
                }
            }
            out
        })();
        return (
            serde_json::to_string_pretty(&serde_json::json!({
                "archives": archives,
                "mode": "read_only",
            }))
            .unwrap_or_else(|_| "{}".to_string()),
            false,
        );
    }
    let archive_name = rm_arg_string(args, "archive");
    if archive_name.is_empty() {
        return (
            "Error: select an archive from the list first.".to_string(),
            false,
        );
    }
    let limit_f = args.get("limit").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let limit: usize = if limit_f.is_finite() && limit_f != 0.0 {
        (limit_f.floor() as i64).clamp(1, 250) as usize
    } else {
        50
    };
    let scan = match rm_scan_archive(&data_dir, &archive_name, &project_id, limit) {
        Ok(s) => s,
        Err(e) => return (format!("Archive recovery failed safely: {}", e), false),
    };
    let summary = serde_json::json!({
        "archive": scan.archive,
        "modelName": rm_ts_string(Some(&scan.model_name)),
        "dimensions": rm_ts_number(Some(&scan.dimensions)),
        "total": scan.total,
        "eligible": scan.eligible,
        "ambiguous": scan.ambiguous,
        "inBatch": scan.candidates.len(),
        "fingerprint": scan.fingerprint,
        "items": scan.candidates.iter().map(|c| serde_json::json!({
            "id": c.id,
            "scope": c.metadata.get("scope").cloned().unwrap_or(Value::Null),
            "contentPreview": c.content.chars().take(180).collect::<String>(),
        })).collect::<Vec<_>>(),
    });
    if action != "apply" {
        let mut out = Map::new();
        out.insert(
            "mode".to_string(),
            Value::String("preview_only".to_string()),
        );
        if let Value::Object(map) = summary {
            for (k, v) in map {
                out.insert(k, v);
            }
        }
        return (
            serde_json::to_string_pretty(&Value::Object(out))
                .unwrap_or_else(|_| "{}".to_string()),
            false,
        );
    }
    if rm_arg_string(args, "fingerprint") != scan.fingerprint {
        return (
            "Error: preview fingerprint missing or changed. Re-run preview; nothing was written."
                .to_string(),
            false,
        );
    }
    if !(session_granted(&req.session_id)
        || yolo_mode() == "full"
        || yolo_mode() == "scoped"
        || ask_permission(req, tc, args, description, false))
    {
        return (
            "Archive recovery cancelled; no records changed.".to_string(),
            false,
        );
    }
    let conn = match open_rmemory_db() {
        Ok(c) => c,
        Err(e) => return (format!("Archive recovery failed safely: {}", e), false),
    };
    let mut inserted: i64 = 0;
    let mut existing: i64 = 0;
    let mut failed: i64 = 0;
    for item in &scan.candidates {
        let scope = item
            .metadata
            .get("scope")
            .and_then(|v| v.as_str())
            .unwrap_or("project")
            .to_string();
        let logical_id = item
            .metadata
            .get("logicalId")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                let prefix = format!("{}:", project_id);
                if scope == "project" && item.id.starts_with(&prefix) {
                    item.id[prefix.len()..].to_string()
                } else {
                    item.id.clone()
                }
            });
        let project_opt: Option<&str> = if scope == "project" {
            Some(project_id.as_str())
        } else {
            None
        };
        let storage_id = rm_storage_id(&logical_id, &scope, project_opt);
        if rm_find_by_storage(&conn, &storage_id).is_some() {
            existing += 1;
            continue;
        }
        let mut md = item.metadata.as_object().cloned().unwrap_or_default();
        md.insert(
            "recoverySource".to_string(),
            Value::String("archived-index".to_string()),
        );
        md.insert(
            "recoveryArchive".to_string(),
            Value::String(scan.archive.clone()),
        );
        match rm_upsert_atomic(
            &conn,
            &storage_id,
            &logical_id,
            &scope,
            project_opt,
            &item.content,
            &Value::Object(md),
            now_ms_i64(),
        ) {
            Ok(()) => inserted += 1,
            Err(_) => failed += 1,
        }
    }
    let remaining = scan
        .eligible
        .saturating_sub(scan.candidates.len());
    (
        serde_json::to_string_pretty(&serde_json::json!({
            "mode": "applied",
            "archive": scan.archive,
            "inserted": inserted,
            "existing": existing,
            "failed": failed,
            "backupPreserved": true,
            "remaining": remaining,
        }))
        .unwrap_or_else(|_| "{}".to_string()),
        false,
    )
}

pub(crate) fn execute_rmemory_task_summary(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    if req.subagent.is_some() {
        return (
            "Error: task summary memory is restricted to the primary agent tier; subagents are read-only."
                .to_string(),
            false,
        );
    }
    let task_id = rm_arg_string(args, "taskId").trim().to_string();
    let terminal_event_id = rm_arg_string(args, "terminalEventId").trim().to_string();
    let action_raw = rm_arg_string(args, "action");
    let action = if action_raw.is_empty() {
        "preview".to_string()
    } else {
        action_raw
    };
    if task_id.is_empty() || terminal_event_id.is_empty() {
        return (
            "Error: taskId and terminalEventId are required.".to_string(),
            false,
        );
    }
    if action != "preview" && action != "save" {
        return ("Error: action must be preview or save.".to_string(), false);
    }
    let work = (|| -> Result<Value, String> {
        let project_id = rmemory_project_id(&req.workspace);
        let enabled = selfdev_config().enabled;
        let not_found = "No matching persisted task_completed event was found for this task/workspace. Failed, incomplete, aborted, or mismatched tasks cannot produce a task summary.";
        let terminal = match selfdev_event_get(&req.workspace, &terminal_event_id, enabled) {
            Some(t) => t,
            None => return Ok(Value::String(not_found.to_string())),
        };
        let payload = terminal.get("payload").cloned().unwrap_or(Value::Null);
        if terminal.get("kind").and_then(|v| v.as_str()) != Some("task_completed")
            || payload.get("taskId").and_then(|v| v.as_str()) != Some(task_id.as_str())
            || payload.get("outcome").and_then(|v| v.as_str()) != Some("task_completed")
        {
            return Ok(Value::String(not_found.to_string()));
        }
        let mut missing: Vec<String> = Vec::new();
        let mut rejected: Vec<String> = Vec::new();
        let mut evidence_items: Vec<(String, String, bool)> = Vec::new();
        let refs: Vec<String> = terminal
            .get("evidence")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .take(50)
                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        for eid in &refs {
            match selfdev_event_get(&req.workspace, eid, enabled) {
                None => missing.push(eid.clone()),
                Some(rec) => {
                    let rp = rec.get("payload").cloned().unwrap_or(Value::Null);
                    let kind = rec
                        .get("kind")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let workspace_ok =
                        rec.get("workspace").and_then(|v| v.as_str()) == Some(req.workspace.as_str());
                    let task_ok =
                        rp.get("taskId").and_then(|v| v.as_str()) == Some(task_id.as_str());
                    if !workspace_ok
                        || !task_ok
                        || !matches!(kind.as_str(), "test_result" | "build_result" | "command_executed")
                    {
                        rejected.push(eid.clone());
                        continue;
                    }
                    let exit_code = rp.get("exitCode").and_then(|v| v.as_i64());
                    let verified = exit_code == Some(0)
                        && ((kind == "test_result"
                            && rp.get("passed").and_then(|v| v.as_bool()) == Some(true))
                            || (kind == "build_result"
                                && rp.get("success").and_then(|v| v.as_bool()) == Some(true)));
                    evidence_items.push((eid.clone(), kind, verified));
                }
            }
        }
        let mut evidence_ids: Vec<String> = Vec::new();
        for (eid, _, _) in &evidence_items {
            if !evidence_ids.contains(eid) {
                evidence_ids.push(eid.clone());
            }
        }
        evidence_ids.truncate(50);
        let verification_ok = evidence_items
            .iter()
            .any(|(_, kind, _)| kind == "test_result" || kind == "build_result");
        let validation_status = if !evidence_ids.is_empty()
            && verification_ok
            && evidence_items
                .iter()
                .filter(|(_, kind, _)| kind == "test_result" || kind == "build_result")
                .all(|(_, _, v)| *v)
        {
            "verified"
        } else {
            "unverified"
        };
        let summary_text: String = redact_memory_secrets(
            terminal
                .get("summary")
                .and_then(|v| v.as_str())
                .unwrap_or("Task completed"),
        )
        .chars()
        .take(300)
        .collect();
        let terminal_id_str = terminal
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or(terminal_event_id.as_str())
            .to_string();
        let mut proposed = Map::new();
        proposed.insert("taskId".to_string(), Value::String(task_id.clone()));
        proposed.insert(
            "projectId".to_string(),
            Value::String(project_id.clone()),
        );
        proposed.insert(
            "terminalEventId".to_string(),
            Value::String(terminal_id_str.clone()),
        );
        proposed.insert(
            "outcome".to_string(),
            Value::String("completed".to_string()),
        );
        proposed.insert("summary".to_string(), Value::String(summary_text.clone()));
        proposed.insert(
            "evidenceIds".to_string(),
            Value::Array(evidence_ids.iter().cloned().map(Value::String).collect()),
        );
        proposed.insert(
            "evidenceValidationStatus".to_string(),
            Value::String(validation_status.to_string()),
        );
        proposed.insert(
            "missingEvidenceIds".to_string(),
            Value::Array(missing.iter().cloned().map(Value::String).collect()),
        );
        proposed.insert(
            "rejectedEvidenceIds".to_string(),
            Value::Array(rejected.iter().cloned().map(Value::String).collect()),
        );
        proposed.insert("changedFiles".to_string(), Value::Array(Vec::new()));
        proposed.insert("blockers".to_string(), Value::Array(Vec::new()));
        proposed.insert(
            "memoryPolicy".to_string(),
            Value::String(
                "candidate/unverified; requires separate owner review before treating as a verified fact"
                    .to_string(),
            ),
        );
        if action == "preview" {
            let mut out = Map::new();
            out.insert(
                "mode".to_string(),
                Value::String("preview_only".to_string()),
            );
            for (k, v) in proposed {
                out.insert(k, v);
            }
            return Ok(Value::Object(out));
        }
        if !missing.is_empty() || !rejected.is_empty() {
            let mut out = Map::new();
            out.insert(
                "status".to_string(),
                Value::String("incomplete_evidence".to_string()),
            );
            for (k, v) in proposed {
                out.insert(k, v);
            }
            out.insert(
                "message".to_string(),
                Value::String(
                    "Evidence links are incomplete or invalid. Preview is available, but saving is blocked until the recorded references are complete."
                        .to_string(),
                ),
            );
            return Ok(Value::Object(out));
        }
        let id = {
            use sha2::{Digest, Sha256};
            let d = Sha256::digest(format!("{}:{}", project_id, task_id).as_bytes());
            let hex: String = d.iter().map(|b| format!("{:02x}", b)).collect();
            format!("task-summary-{}", &hex[..24])
        };
        let conn = open_rmemory_db()?;
        let storage_id = rm_storage_id(&id, "project", Some(&project_id));
        if let Some(existing) = rm_find_by_storage(&conn, &storage_id) {
            return Ok(serde_json::json!({
                "status": "already_exists",
                "id": id,
                "scope": "project",
                "updatedAt": ms_to_iso8601(existing.updated_ms),
                "message": "No overwrite was performed; inspect/revise the existing task summary explicitly.",
            }));
        }
        if !(session_granted(&req.session_id)
            || yolo_mode() == "full"
            || yolo_mode() == "scoped"
            || ask_permission(req, tc, args, description, false))
        {
            return Ok(Value::String(
                "Task summary save cancelled; no record was changed.".to_string(),
            ));
        }
        let now_iso = ms_to_iso8601(now_ms_i64());
        let content_full = format!(
            "[project:{}] Completed task summary: {} Evidence IDs: {}",
            project_id,
            summary_text,
            evidence_ids.join(", ")
        );
        let content: String = content_full.chars().take(7900).collect();
        let evidence_meta: Vec<Value> = evidence_items
            .iter()
            .take(20)
            .map(|(eid, kind, verified)| {
                let mapped_kind = if kind == "test_result" {
                    "test"
                } else if kind == "build_result" {
                    "build"
                } else {
                    "other"
                };
                serde_json::json!({
                    "id": eid,
                    "kind": mapped_kind,
                    "status": if *verified { "passed" } else { "unverified" },
                    "summary": format!("{} evidence for task {}", kind, task_id)
                        .chars()
                        .take(240)
                        .collect::<String>(),
                    "recordedAt": now_iso,
                })
            })
            .collect();
        let evidence_count = evidence_meta.len();
        let mut existing_meta = serde_json::json!({
            "retentionClass": "task-summary",
            "reviewState": "unreviewed",
            "lifecycleState": "active",
            "taskOutcome": "completed",
            "terminalEventId": terminal_event_id,
            "evidenceValidationStatus": validation_status,
        });
        if let Some(obj) = existing_meta.as_object_mut() {
            obj.insert("evidence".to_string(), Value::Array(evidence_meta));
        }
        let mut metadata = rm_create_metadata(
            &RmMetaInput {
                memory_id: id.clone(),
                memory_type: Some("task-summary".to_string()),
                scope: "project".to_string(),
                project_id: Some(project_id.clone()),
                session_id: None,
                task_id: Some(task_id.clone()),
                source: "rmemory_task_summary".to_string(),
                agent_tier: Some("single".to_string()),
                created_at: None,
                validation_status: Some("candidate".to_string()),
                existing: Some(existing_meta),
            },
            &now_iso,
        )?;
        if let Some(obj) = metadata.as_object_mut() {
            obj.insert(
                "terminalEventId".to_string(),
                Value::String(terminal_event_id.clone()),
            );
            obj.insert(
                "evidenceValidationStatus".to_string(),
                Value::String(validation_status.to_string()),
            );
            obj.insert(
                "taskOutcome".to_string(),
                Value::String("completed".to_string()),
            );
        }
        rm_upsert_atomic(
            &conn,
            &storage_id,
            &id,
            "project",
            Some(&project_id),
            &content,
            &metadata,
            now_ms_i64(),
        )?;
        let updated_at = rm_find_by_storage(&conn, &storage_id)
            .map(|r| ms_to_iso8601(r.updated_ms))
            .unwrap_or(now_iso);
        Ok(serde_json::json!({
            "status": "saved_candidate",
            "id": id,
            "scope": "project",
            "projectId": project_id,
            "validationStatus": "candidate",
            "updatedAt": updated_at,
            "evidenceCount": evidence_count,
            "message": "Saved as candidate/unverified. Use rmemory_review to verify it explicitly.",
        }))
    })();
    match work {
        Ok(Value::String(s)) => (s, false),
        Ok(v) => (
            serde_json::to_string_pretty(&v).unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
        Err(e) => (
            format!(
                "Task summary workflow failed: {}. No overwrite or automatic promotion was performed.",
                e
            ),
            false,
        ),
    }
}

const RMEMORY_NATIVE_MUTATING: &[&str] = &[
    "remember", "rememberMany", "update", "forget", "forgetAll", "forgetByTag", "forgetCold",
    "pin", "unpin", "setImportance", "supersede", "undoSupersede", "undoContradiction",
    "deprecate", "restore", "link", "consolidate", "prune", "agingCleanup", "lifecycleCycle",
    "dream", "recomputeImportance", "repair", "removeTombstone", "deleteTag", "renameTag",
    "createRoom", "updateRoom", "deleteRoom", "addToRoom", "removeFromRoom", "saveRoomSummaryDocument",
    "addDocument", "upsertDocument", "deleteDocument", "moveDocument", "indexSkillDirectory",
    "recordSkillUsage", "approveSkill", "capture", "extractQueueRun", "feedbackHelpful",
    "feedbackUnhelpful", "importAll", "importJSONL", "clear", "clearCache", "setSemanticCache",
];

pub(crate) fn execute_rmemory_native(req: &TurnRequest, args: &Value) -> (String, bool) {
    let method = rm_arg_string(args, "method");
    if method.is_empty() {
        return (
            "Error: rmemory_native requires a method name.".to_string(),
            false,
        );
    }
    if RMEMORY_NATIVE_MUTATING.contains(&method.as_str()) && req.subagent.is_some() {
        return (
            format!(
                "Error: rmemory_native method {} is restricted to the primary agent tier; subagents are read-only.",
                method
            ),
            false,
        );
    }
    match method.as_str() {
        "stats" | "doctor" | "count" => match open_rmemory_db() {
            Ok(conn) => {
                let count_atomic = |sql: &str| -> i64 {
                    conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap_or(0)
                };
                if method == "count" {
                    return (count_atomic("SELECT COUNT(*) FROM rmemory_atomic").to_string(), false);
                }
                if method == "doctor" {
                    let value = serde_json::json!({
                        "ok": true,
                        "store": "slice-memories.db",
                        "atomicMemories": count_atomic("SELECT COUNT(*) FROM rmemory_atomic"),
                        "conversationMessages": count_atomic("SELECT COUNT(*) FROM rmemory_conversations"),
                        "revisionSnapshots": count_atomic("SELECT COUNT(*) FROM rmemory_revisions"),
                        "indexReady": true,
                        "initializationState": "ready",
                        "degraded": false,
                    });
                    return (
                        serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".to_string()),
                        false,
                    );
                }
                let value = serde_json::json!({
                    "atomicMemories": count_atomic("SELECT COUNT(*) FROM rmemory_atomic"),
                    "conversationMessages": count_atomic("SELECT COUNT(*) FROM rmemory_conversations"),
                    "globalMemories": count_atomic("SELECT COUNT(*) FROM rmemory_atomic WHERE scope = 'global'"),
                    "projectMemories": count_atomic("SELECT COUNT(*) FROM rmemory_atomic WHERE scope = 'project'"),
                    "revisionSnapshots": count_atomic("SELECT COUNT(*) FROM rmemory_revisions"),
                });
                (
                    serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".to_string()),
                    false,
                )
            }
            Err(e) => (format!("Native RMemory call failed: {}.", e), false),
        },
        _ => (
            format!(
                "Native RMemory call failed: slice host does not support native method '{}'.",
                method
            ),
            false,
        ),
    }
}

pub(crate) fn execute_rmemory_consolidate(req: &TurnRequest) -> (String, bool) {
    if req.subagent.is_some() {
        return (
            "Error: rmemory_consolidate is restricted to the primary agent tier; subagents are read-only."
                .to_string(),
            false,
        );
    }
    (
        "RMemory consolidate failed: slice host does not support native consolidation (slice-local lexical store)."
            .to_string(),
        false,
    )
}

pub(crate) fn execute_rmemory_stats() -> (String, bool) {
    match open_rmemory_db() {
        Ok(conn) => {
            let count_atomic = |sql: &str| -> i64 {
                conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap_or(0)
            };
            let atomic = count_atomic("SELECT COUNT(*) FROM rmemory_atomic");
            let value = serde_json::json!({
                "stats": {
                    "atomicMemories": atomic,
                    "conversationMessages": count_atomic("SELECT COUNT(*) FROM rmemory_conversations"),
                    "globalMemories": count_atomic("SELECT COUNT(*) FROM rmemory_atomic WHERE scope = 'global'"),
                    "projectMemories": count_atomic("SELECT COUNT(*) FROM rmemory_atomic WHERE scope = 'project'"),
                    "revisionSnapshots": count_atomic("SELECT COUNT(*) FROM rmemory_revisions"),
                },
                "count": atomic,
            });
            (
                serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".to_string()),
                false,
            )
        }
        Err(e) => (format!("RMemory stats failed: {e}."), false),
    }
}

pub(crate) fn execute_rmemory_doctor() -> (String, bool) {
    match open_rmemory_db() {
        Ok(conn) => {
            let count = |sql: &str| -> i64 {
                conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap_or(0)
            };
            let value = serde_json::json!({
                "ok": true,
                "store": "slice-memories.db",
                "atomicMemories": count("SELECT COUNT(*) FROM rmemory_atomic"),
                "conversationMessages": count("SELECT COUNT(*) FROM rmemory_conversations"),
                "revisionSnapshots": count("SELECT COUNT(*) FROM rmemory_revisions"),
                "indexReady": true,
                "initializationState": "ready",
                "degraded": false,
            });
            (
                serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".to_string()),
                false,
            )
        }
        Err(e) => (format!("RMemory doctor failed: {e}."), false),
    }
}

pub(crate) fn execute_rmemory_read_cos(args: &Value) -> (String, bool) {
    let file_path = rm_arg_string(args, "path");
    let read_result: Option<String> = (|| {
        let requested = file_path.trim();
        if requested.is_empty() {
            return None;
        }
        let normalized = requested.replace('\\', "/");
        let is_abs = normalized.starts_with('/')
            || (normalized.len() >= 3
                && normalized.as_bytes()[1] == b':'
                && (normalized.as_bytes()[2] == b'/' || normalized.as_bytes()[2] == b'\\'));
        if is_abs {
            return None;
        }
        let parts: Vec<&str> = normalized.split('/').collect();
        if parts.len() != 2 || parts[0] != "scene_blocks" {
            return None;
        }
        let fname = parts[1];
        if fname.is_empty() || fname == "." || fname == ".." || !fname.to_lowercase().ends_with(".md") {
            return None;
        }
        let data_dir = Path::new(&current_config().config_dir).join("rmemory");
        let scene_root = data_dir.join("scene_blocks");
        let candidate = scene_root.join(fname);
        let canonical_scene = std::fs::canonicalize(&scene_root).ok();
        let canonical_candidate = std::fs::canonicalize(&candidate).ok();
        if let (Some(cs), Some(cc)) = (&canonical_scene, &canonical_candidate) {
            if !cc.starts_with(cs) {
                return None;
            }
        }
        let meta = std::fs::metadata(&candidate).ok()?;
        if !meta.is_file() {
            return None;
        }
        std::fs::read_to_string(&candidate).ok()
    })();
    match read_result {
        None => (
            format!("Failed to read scenario block file: File not found: {}", file_path),
            false,
        ),
        Some(content) => {
            let sep = "-".repeat(70);
            (
                format!(
                    "{sep}\nSCENARIO BLOCK FILE: {file_path}\n{sep}\n\n{content}\n{sep}"
                ),
                false,
            )
        }
    }
}



