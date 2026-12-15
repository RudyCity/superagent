//! Native daemon job store + CLI (slice 149, tranche 1).
//!
//! Ports the TS daemonScheduler job persistence (atomic JSON array in
//! `daemon-jobs.json` with `.bak` recovery), the cron parser
//! (`cronParser.ts`), and the job-management CLI surface
//! (`daemonCli.ts`: status/top/list/add/remove). Hydration filters
//! mirror TS exactly. Scheduler execution (start/run/runs ledger) is
//! the follow-up tranche; the TS CLI delegates only the subcommands
//! implemented here and falls back to TS for the rest.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use chrono::{Datelike, Duration, Local, Timelike, Utc};
use serde_json::{json, Map, Value};

use crate::rune_natives::{now_ms_i64, rand_bytes};

pub const DEFAULT_JOB_TIMEOUT_MS: i64 = 5 * 60 * 1000;
const MAX_JOB_TIMEOUT_MS: i64 = 24 * 60 * 60 * 1000;
const MAX_RETRY_DELAY_MS: i64 = 24 * 60 * 60 * 1000;
const MAX_RETRY_LIMIT: i64 = 10;
const MAX_QUEUE_AGE_MS: i64 = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// Cron (cronParser.ts port, bug-compatible)
// ---------------------------------------------------------------------------

fn month_name(s: &str) -> Option<i64> {
    Some(match s {
        "jan" => 1, "feb" => 2, "mar" => 3, "apr" => 4, "may" => 5, "jun" => 6,
        "jul" => 7, "aug" => 8, "sep" => 9, "oct" => 10, "nov" => 11, "dec" => 12,
        _ => return None,
    })
}

fn dow_name(s: &str) -> Option<i64> {
    Some(match s {
        "sun" => 0, "mon" => 1, "tue" => 2, "wed" => 3, "thu" => 4, "fri" => 5, "sat" => 6,
        _ => return None,
    })
}

/// JS `parseInt(s, 10)` prefix semantics.
fn parse_int_prefix(s: &str) -> Option<i64> {
    let mut rest = s.trim_start();
    let mut sign = 1i64;
    if let Some(r) = rest.strip_prefix('-') {
        sign = -1;
        rest = r;
    } else if let Some(r) = rest.strip_prefix('+') {
        rest = r;
    }
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<i64>().ok().map(|v| sign * v)
}

fn resolve_value(val: &str, min: i64, max: i64, names: Option<fn(&str) -> Option<i64>>) -> Result<i64, String> {
    if let Some(f) = names {
        if let Some(v) = f(val) {
            return Ok(v);
        }
    }
    match parse_int_prefix(val) {
        Some(v) if v >= min && v <= max => Ok(v),
        _ => Err(format!("Value \"{val}\" is out of bounds [{min}-{max}]")),
    }
}

fn parse_cron_field(
    field: &str,
    min: i64,
    max: i64,
    names: Option<fn(&str) -> Option<i64>>,
) -> Result<BTreeSet<i64>, String> {
    let mut allowed: BTreeSet<i64> = BTreeSet::new();
    let normalized = field.to_lowercase();
    for part in normalized.split(',') {
        if part == "*" {
            for i in min..=max {
                allowed.insert(i);
            }
            continue;
        }
        if let Some((range_part, step_str)) = part.split_once('/') {
            let step = parse_int_prefix(step_str)
                .filter(|s| *s > 0)
                .ok_or_else(|| format!("Invalid cron step \"{step_str}\" in \"{field}\""))?;
            let (mut start, mut end) = (min, max);
            if range_part != "*" {
                if let Some((rs, re)) = range_part.split_once('-') {
                    start = resolve_value(rs, min, max, names)?;
                    end = resolve_value(re, min, max, names)?;
                } else {
                    // TS bug-compatible: single value with step keeps end=max.
                    start = resolve_value(range_part, min, max, names)?;
                }
            }
            let mut i = start;
            while i <= end {
                allowed.insert(i);
                i += step;
            }
            continue;
        }
        if let Some((rs, re)) = part.split_once('-') {
            let start = resolve_value(rs, min, max, names)?;
            let end = resolve_value(re, min, max, names)?;
            if start > end {
                return Err(format!("Invalid range \"{part}\" in \"{field}\""));
            }
            for i in start..=end {
                allowed.insert(i);
            }
            continue;
        }
        allowed.insert(resolve_value(part, min, max, names)?);
    }
    if min == 0 && max == 7 && allowed.contains(&7) {
        allowed.insert(0);
        allowed.remove(&7);
    }
    Ok(allowed)
}

pub struct ParsedCron {
    pub minutes: BTreeSet<i64>,
    pub hours: BTreeSet<i64>,
    pub days_of_month: BTreeSet<i64>,
    pub months: BTreeSet<i64>,
    pub days_of_week: BTreeSet<i64>,
}

pub fn parse_cron(expression: &str) -> Result<ParsedCron, String> {
    let fields: Vec<&str> = expression.split_whitespace().collect();
    if fields.len() != 5 {
        return Err(format!(
            "Cron expression must have exactly 5 fields, got {}: \"{expression}\"",
            fields.len()
        ));
    }
    Ok(ParsedCron {
        minutes: parse_cron_field(fields[0], 0, 59, None)?,
        hours: parse_cron_field(fields[1], 0, 23, None)?,
        days_of_month: parse_cron_field(fields[2], 1, 31, None)?,
        months: parse_cron_field(fields[3], 1, 12, Some(month_name))?,
        days_of_week: parse_cron_field(fields[4], 0, 7, Some(dow_name))?,
    })
}

pub fn is_valid_cron(expression: &str) -> bool {
    parse_cron(expression).is_ok()
}

/// TS `matchesCron` against the current local time.
pub fn matches_cron_now(expression: &str) -> bool {
    let Ok(parsed) = parse_cron(expression) else { return false };
    let now = Local::now();
    let dow = now.weekday().num_days_from_sunday() as i64;
    parsed.minutes.contains(&(now.minute() as i64))
        && parsed.hours.contains(&(now.hour() as i64))
        && parsed.days_of_month.contains(&(now.day() as i64))
        && parsed.months.contains(&(now.month() as i64))
        && parsed.days_of_week.contains(&dow)
}

/// Next whole-minute match strictly after `from_ms` (local time, TS
/// `getNextCronTime` semantics). Returns epoch ms.
pub fn next_cron_time_ms(expression: &str, from_ms: i64) -> Result<i64, String> {
    let parsed = parse_cron(expression)?;
    let from = Local
        .timestamp_millis_opt(from_ms)
        .single()
        .ok_or("invalid from time")?;
    let mut current = from
        .with_second(0)
        .and_then(|t| t.with_nanosecond(0))
        .ok_or("invalid from time")?
        + Duration::minutes(1);
    let max_minutes = 5 * 365 * 24 * 60;
    for _ in 0..max_minutes {
        let dow = current.weekday().num_days_from_sunday() as i64;
        if parsed.months.contains(&(current.month() as i64))
            && parsed.days_of_month.contains(&(current.day() as i64))
            && parsed.days_of_week.contains(&dow)
            && parsed.hours.contains(&(current.hour() as i64))
            && parsed.minutes.contains(&(current.minute() as i64))
        {
            return Ok(current.timestamp_millis());
        }
        current += Duration::minutes(1);
    }
    Err(format!(
        "Unable to find next scheduled run for cron \"{expression}\" within search horizon."
    ))
}

pub fn describe_cron(expression: &str) -> String {
    let fields: Vec<&str> = expression.split_whitespace().collect();
    if fields.len() != 5 {
        return expression.to_string();
    }
    let (min, hour, dom, month, dow) = (fields[0], fields[1], fields[2], fields[3], fields[4]);
    if expression == "* * * * *" {
        return "Every minute".to_string();
    }
    if let Some(step) = min.strip_prefix("*/") {
        if hour == "*" && dom == "*" && month == "*" && dow == "*" {
            return format!("Every {step} minutes");
        }
    }
    if min == "0" {
        if let Some(step) = hour.strip_prefix("*/") {
            if dom == "*" && month == "*" && dow == "*" {
                return format!("Every {step} hours");
            }
        }
        if !hour.contains('*') && dom == "*" && month == "*" && dow == "*" {
            return format!("Daily at {:0>2}:00", hour);
        }
    }
    format!("Scheduled ({expression})")
}

use chrono::TimeZone;

pub fn format_countdown(target_ms: Option<i64>, now_ms: i64) -> String {
    let Some(target) = target_ms else { return "N/A".to_string() };
    let diff = target - now_ms;
    if diff <= 0 {
        return "due now".to_string();
    }
    let sec = diff / 1000;
    if sec < 60 {
        return format!("in {sec}s");
    }
    let min = sec / 60;
    if min < 60 {
        return format!("in {min}m {}s", sec % 60);
    }
    let hrs = min / 60;
    if hrs < 24 {
        return format!("in {hrs}h {}m", min % 60);
    }
    format!("in {}d {}h", hrs / 24, hrs % 24)
}

// ---------------------------------------------------------------------------
// Jobs store (daemon-jobs.json, TS load/save semantics)
// ---------------------------------------------------------------------------

pub struct JobStore {
    pub jobs_path: PathBuf,
    pub backup_path: PathBuf,
    pub log_path: PathBuf,
    pub jobs: Vec<Value>,
}

fn iso_now() -> String {
    Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn normalize_allowed_tools(value: Option<&Value>) -> Vec<Value> {
    let Some(Value::Array(items)) = value else { return Vec::new() };
    let mut out: Vec<Value> = Vec::new();
    for item in items {
        if let Value::String(s) = item {
            let t = s.trim().to_string();
            if !t.is_empty() && t.len() <= 128 && !out.contains(&Value::String(t.clone())) {
                out.push(Value::String(t));
            }
        }
        if out.len() >= 128 {
            break;
        }
    }
    out
}

fn valid_pinned_skill(v: &str) -> bool {
    // ^[a-z0-9]+(?:-[a-z0-9]+)*@[a-f0-9]{12}$
    let Some((name, hash)) = v.split_once('@') else { return false };
    if hash.len() != 12 || !hash.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()) {
        return false;
    }
    !name.is_empty()
        && name
            .split('-')
            .all(|seg| !seg.is_empty() && seg.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()))
}

fn is_valid_timeout(v: &Value) -> bool {
    v.as_i64().map(|n| (1..=MAX_JOB_TIMEOUT_MS).contains(&n) && v.as_f64().map(|f| f.fract() == 0.0).unwrap_or(false)).unwrap_or(false)
}

impl JobStore {
    pub fn new(config_dir: &Path) -> Self {
        let jobs_path = config_dir.join("daemon-jobs.json");
        let backup_path = PathBuf::from(format!("{}.bak", jobs_path.to_string_lossy()));
        JobStore {
            log_path: config_dir.join("daemon.log"),
            backup_path,
            jobs_path,
            jobs: Vec::new(),
        }
    }

    pub fn log(&self, message: &str) {
        if let Some(dir) = self.log_path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let line = format!("[{}] [DAEMON] {}\n", iso_now(), message);
        let _ = std::fs::OpenOptions::new().create(true).append(true).open(&self.log_path).map(|mut f| {
            use std::io::Write;
            let _ = f.write_all(line.as_bytes());
        });
    }

    fn read_jobs_file(&self, path: &Path) -> Result<Option<Vec<Value>>, String> {
        let raw = match std::fs::read_to_string(path) {
            Ok(r) => r,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        let parsed: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        match parsed {
            Value::Array(items) => Ok(Some(items)),
            _ => Err("Daemon jobs file must contain a JSON array.".to_string()),
        }
    }

    fn hydrate(&mut self, list: Vec<Value>) {
        self.jobs.clear();
        let now = now_ms_i64();
        for mut item in list {
            let Some(obj) = item.as_object().cloned() else { continue };
            let id = obj.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let prompt_ok = obj.get("prompt").map(|v| v.is_string()).unwrap_or(false);
            if id.is_empty() || !prompt_ok {
                continue;
            }
            let kind = obj.get("kind").and_then(|v| v.as_str());
            if let Some(k) = kind {
                if k != "agent" && k != "reminder" && k != "system-memory-retention-sweep" {
                    self.log(&format!("Skipping daemon job with unsupported kind: {id}"));
                    continue;
                }
            }
            if kind == Some("system-memory-retention-sweep") && obj.get("pinnedSkillVersion").is_some() {
                self.log(&format!("Skipping memory-maintenance job with a pinned model skill: {id}"));
                continue;
            }
            if kind == Some("reminder")
                && (obj.get("pinnedSkillVersion").is_some()
                    || !normalize_allowed_tools(obj.get("allowedTools")).is_empty()
                    || obj.get("retryLimit").and_then(|v| v.as_i64()).unwrap_or(0) > 0)
            {
                self.log(&format!("Skipping reminder with unsafe execution privileges: {id}"));
                continue;
            }
            if let Some(t) = obj.get("timeoutMs") {
                if !is_valid_timeout(t) {
                    self.log(&format!("Skipping daemon job with invalid timeout policy: {id}"));
                    continue;
                }
            }
            if let Some(p) = obj.get("pinnedSkillVersion").and_then(|v| v.as_str()) {
                if !valid_pinned_skill(p) {
                    continue;
                }
            }
            if let Some(r) = obj.get("retryLimit").and_then(|v| v.as_i64()) {
                if !(0..=MAX_RETRY_LIMIT).contains(&r) {
                    continue;
                }
            }
            if let Some(r) = obj.get("retryDelayMs").and_then(|v| v.as_i64()) {
                if !(1..=MAX_RETRY_DELAY_MS).contains(&r) {
                    continue;
                }
            }
            if obj.get("retryLimit").and_then(|v| v.as_i64()).unwrap_or(0) > 0
                && obj.get("idempotent").and_then(|v| v.as_bool()) != Some(true)
            {
                continue;
            }
            let mut map: Map<String, Value> = obj.clone();
            if let Some(q) = map.get("queuedAt").and_then(|v| v.as_i64()) {
                if now - q > MAX_QUEUE_AGE_MS {
                    map.remove("queuedAt");
                    if map.get("lastStatus").and_then(|v| v.as_str()) == Some("queued") {
                        map.insert("lastStatus".to_string(), Value::String("error".to_string()));
                        map.insert(
                            "lastError".to_string(),
                            Value::String("Queued execution expired after the 30-minute queue window.".to_string()),
                        );
                    }
                }
            }
            map.insert("mode".to_string(), Value::String("single".to_string()));
            let workspace = map
                .get("workspace")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| resolve_path(s))
                .unwrap_or_else(|| resolve_path("."));
            map.insert("workspace".to_string(), Value::String(workspace));
            let tools = normalize_allowed_tools(map.get("allowedTools"));
            map.insert("allowedTools".to_string(), Value::Array(tools));
            if !map.contains_key("timeoutMs") {
                map.insert("timeoutMs".to_string(), json!(DEFAULT_JOB_TIMEOUT_MS));
            }
            item = Value::Object(map);
            self.jobs.push(item);
        }
    }

    pub fn load(&mut self) {
        let mut primary_error: Option<String> = None;
        match self.read_jobs_file(&self.jobs_path.clone()) {
            Ok(Some(list)) => {
                self.hydrate(list);
                return;
            }
            Ok(None) => {
                // primary missing: try backup silently like TS (readJobsFile
                // returns null only for missing; backup check follows).
            }
            Err(e) => {
                primary_error = Some(e.clone());
                self.log(&format!("Primary daemon jobs file is invalid; checking backup: {e}"));
            }
        }
        match self.read_jobs_file(&self.backup_path.clone()) {
            Ok(Some(list)) => {
                self.hydrate(list);
                self.log(&format!(
                    "Recovered {} daemon job(s) from {}.",
                    self.jobs.len(),
                    self.backup_path.display()
                ));
                let _ = self.save();
            }
            Ok(None) => {}
            Err(e) => {
                self.log(&format!("Daemon jobs backup is unavailable or invalid: {e}"));
            }
        }
        if primary_error.is_some() {
            self.log("Daemon jobs were not loaded because both the primary file and backup are unusable.");
        }
    }

    fn write_atomically(path: &Path, content: &str) -> Result<(), String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let token = format!("{}.{}.{}", std::process::id(), now_ms_i64(), rand_hex(4));
        let tmp = PathBuf::from(format!("{}.{}.tmp", path.to_string_lossy(), token));
        std::fs::write(&tmp, content).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            e.to_string()
        })?;
        Ok(())
    }

    fn backup_current(&self) {
        let Ok(current) = std::fs::read_to_string(&self.jobs_path) else { return };
        match serde_json::from_str::<Value>(&current) {
            Ok(Value::Array(_)) => {
                let _ = Self::write_atomically(&self.backup_path, &current);
            }
            _ => {}
        }
    }

    pub fn save(&self) -> Result<(), String> {
        if let Some(dir) = self.jobs_path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let serialized = serde_json::to_string_pretty(&Value::Array(self.jobs.clone()))
            .map_err(|e| e.to_string())?;
        self.backup_current();
        Self::write_atomically(&self.jobs_path, &serialized)
    }

    pub fn get(&self, id: &str) -> Option<&Value> {
        self.jobs.iter().find(|j| j.get("id").and_then(|v| v.as_str()) == Some(id))
    }

    pub fn delete(&mut self, id: &str) -> bool {
        let before = self.jobs.len();
        self.jobs.retain(|j| j.get("id").and_then(|v| v.as_str()) != Some(id));
        if self.jobs.len() != before {
            if let Err(e) = self.save() {
                self.log(&format!("Failed to persist daemon jobs atomically: {e}"));
            }
            true
        } else {
            false
        }
    }
}

fn rand_hex(bytes: usize) -> String {
    rand_bytes(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn resolve_path(p: &str) -> String {
    let path = Path::new(p);
    if path.is_absolute() {
        path.to_string_lossy().replace('\\', "/")
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path).to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| p.replace('\\', "/"))
    }
}

fn rand_base36(len: usize) -> String {
    const ALPHABET: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    rand_bytes(len).iter().map(|b| ALPHABET[(*b % 36) as usize] as char).collect()
}

// ---------------------------------------------------------------------------
// addJob validation (daemonScheduler.addJob subset reachable from CLI)
// ---------------------------------------------------------------------------

pub struct NewJob {
    pub name: String,
    pub cron: String,
    pub prompt: String,
    pub workspace: String,
    pub notify_gateway: bool,
    pub max_runs: Option<i64>,
    pub tags: Option<Vec<String>>,
    pub timeout_ms: Option<i64>,
    pub retry_limit: Option<i64>,
    pub retry_delay_ms: Option<i64>,
    pub idempotent: bool,
    pub pinned_skill: Option<String>,
    pub kind: String,
}

pub fn add_job(store: &mut JobStore, params: &NewJob) -> Result<Value, String> {
    if params.name.trim().is_empty() || params.name.len() > 240 {
        return Err("Daemon job name must be a non-empty string of at most 240 characters.".to_string());
    }
    if params.prompt.trim().is_empty() || params.prompt.len() > 100_000 {
        return Err("Daemon job prompt must be non-empty and at most 100000 characters.".to_string());
    }
    if params.workspace.trim().is_empty() {
        return Err("Daemon job workspace must be a non-empty string.".to_string());
    }
    if let Some(m) = params.max_runs {
        if m < 1 {
            return Err("maxRuns must be a positive integer.".to_string());
        }
    }
    if let Some(tags) = &params.tags {
        if tags.len() > 30 || tags.iter().any(|t| t.len() > 120) {
            return Err("Daemon job tags must contain at most 30 short strings.".to_string());
        }
    }
    if let Some(t) = params.timeout_ms {
        if !(1..=MAX_JOB_TIMEOUT_MS).contains(&t) {
            return Err("timeoutMs must be a positive integer no greater than 24 hours.".to_string());
        }
    }
    if let Some(r) = params.retry_limit {
        if !(0..=MAX_RETRY_LIMIT).contains(&r) {
            return Err("retryLimit must be an integer from 0 to 10.".to_string());
        }
    }
    if let Some(r) = params.retry_delay_ms {
        if !(1..=MAX_RETRY_DELAY_MS).contains(&r) {
            return Err("retryDelayMs must be a positive integer no greater than 24 hours.".to_string());
        }
    }
    if params.retry_limit.unwrap_or(0) > 0 && !params.idempotent {
        return Err("Automatic retries require idempotent: true.".to_string());
    }
    if params.kind != "agent" && params.kind != "reminder" && params.kind != "system-memory-retention-sweep" {
        return Err("Unsupported daemon job kind.".to_string());
    }
    if params.kind == "system-memory-retention-sweep" && params.pinned_skill.is_some() {
        return Err("System memory maintenance jobs cannot pin a model skill.".to_string());
    }
    if params.kind == "reminder" && params.pinned_skill.is_some() {
        return Err("Reminder jobs cannot request tools, skills, or retries.".to_string());
    }
    if let Some(p) = &params.pinned_skill {
        if !valid_pinned_skill(p.trim()) {
            return Err("pinnedSkillVersion must use the format skill-name@12-char-hash.".to_string());
        }
    }
    if !is_valid_cron(&params.cron) {
        return Err(format!("Invalid cron expression: \"{}\"", params.cron));
    }
    let id = format!("job_{}_{}", now_ms_i64(), rand_base36(5));
    let next_run = next_cron_time_ms(&params.cron, now_ms_i64()).ok();
    let mut job = Map::new();
    job.insert("kind".to_string(), Value::String(params.kind.clone()));
    job.insert("id".to_string(), Value::String(id));
    job.insert("name".to_string(), Value::String(params.name.clone()));
    job.insert("cronExpression".to_string(), Value::String(params.cron.clone()));
    job.insert("prompt".to_string(), Value::String(params.prompt.clone()));
    job.insert("workspace".to_string(), Value::String(resolve_path(&params.workspace)));
    job.insert("mode".to_string(), Value::String("single".to_string()));
    job.insert("enabled".to_string(), Value::Bool(true));
    job.insert("createdAt".to_string(), json!(now_ms_i64()));
    if let Some(nr) = next_run {
        job.insert("nextRun".to_string(), json!(nr));
    }
    job.insert("runCount".to_string(), json!(0));
    if let Some(m) = params.max_runs {
        job.insert("maxRuns".to_string(), json!(m));
    }
    if params.notify_gateway {
        job.insert("notifyGateway".to_string(), Value::Bool(true));
    }
    if let Some(tags) = &params.tags {
        job.insert(
            "tags".to_string(),
            Value::Array(tags.iter().map(|t| Value::String(t.clone())).collect()),
        );
    }
    job.insert("allowedTools".to_string(), Value::Array(vec![]));
    job.insert("timeoutMs".to_string(), json!(params.timeout_ms.unwrap_or(DEFAULT_JOB_TIMEOUT_MS)));
    job.insert("retryLimit".to_string(), json!(params.retry_limit.unwrap_or(0)));
    job.insert("retryDelayMs".to_string(), json!(params.retry_delay_ms.unwrap_or(1000)));
    job.insert("idempotent".to_string(), Value::Bool(params.idempotent));
    if let Some(p) = &params.pinned_skill {
        job.insert("pinnedSkillVersion".to_string(), Value::String(p.trim().to_string()));
    }
    job.insert("retryCount".to_string(), json!(0));
    let value = Value::Object(job);
    store.jobs.push(value.clone());
    store.save()?;
    store.log(&format!(
        "Job added: {} ({}) [Cron: {}]",
        params.name,
        value.get("id").and_then(|v| v.as_str()).unwrap_or(""),
        params.cron
    ));
    Ok(value)
}

// ---------------------------------------------------------------------------
// CLI (daemonCli.ts subset: status/top/list/add/remove)
// ---------------------------------------------------------------------------

fn fmt_local(ms: i64) -> String {
    match Local.timestamp_millis_opt(ms).single() {
        Some(t) => t.format("%-m/%-d/%Y, %H:%M:%S").to_string(),
        None => "Unknown".to_string(),
    }
}

fn flag_value(args: &[String], name: &str) -> Option<String> {
    args.windows(2).find_map(|w| if w[0] == name { Some(w[1].clone()) } else { None })
}

pub const NATIVE_SUBCOMMANDS: &[&str] = &["status", "top", "dashboard", "dash", "list", "add", "remove", "delete"];

pub fn run_daemon_cli(args: &[String], config_dir: &Path) -> i32 {
    let subcommand = args.first().map(|s| s.to_lowercase()).unwrap_or_else(|| "status".to_string());
    let mut store = JobStore::new(config_dir);
    store.load();
    let pid = std::process::id();
    match subcommand.as_str() {
        "status" => {
            println!("Superagent Daemon Status:");
            println!("- Running: No");
            println!("- PID: {pid}");
            println!("- Uptime: 0s");
            println!("- Active Running Jobs: 0");
            println!("- Total Scheduled Jobs: {}", store.jobs.len());
            0
        }
        "top" | "dashboard" | "dash" => {
            println!("{}", render_dashboard(&store.jobs, pid));
            0
        }
        "list" => {
            if store.jobs.is_empty() {
                println!("No scheduled daemon jobs found.");
                println!("Use 'superagent daemon add' to create a scheduled job.");
                return 0;
            }
            println!("Scheduled Jobs ({}):", store.jobs.len());
            for job in &store.jobs {
                let get = |k: &str| job.get(k);
                let next_str = get("nextRun")
                    .and_then(|v| v.as_i64())
                    .map(fmt_local)
                    .unwrap_or_else(|| "None".to_string());
                let prompt = get("prompt").and_then(|v| v.as_str()).unwrap_or("");
                let truncated: String = prompt.chars().take(80).collect();
                println!("- ID: {}", get("id").and_then(|v| v.as_str()).unwrap_or(""));
                println!("  Name: {}", get("name").and_then(|v| v.as_str()).unwrap_or(""));
                println!(
                    "  Schedule: {} ({})",
                    get("cronExpression").and_then(|v| v.as_str()).unwrap_or(""),
                    describe_cron(get("cronExpression").and_then(|v| v.as_str()).unwrap_or(""))
                );
                println!(
                    "  Enabled: {}",
                    if get("enabled").and_then(|v| v.as_bool()) == Some(true) { "Yes" } else { "No" }
                );
                println!("  Next Run: {next_str}");
                println!("  Run Count: {}", get("runCount").and_then(|v| v.as_i64()).unwrap_or(0));
                println!(
                    "  Last Status: {}",
                    get("lastStatus").and_then(|v| v.as_str()).unwrap_or("Never run")
                );
                println!(
                    "  Prompt: {}{}",
                    truncated,
                    if prompt.chars().count() > 80 { "..." } else { "" }
                );
            }
            0
        }
        "add" => {
            let system_task = flag_value(args, "--system-task").map(|s| s.to_lowercase());
            let is_memory_sweep = system_task.as_deref() == Some("system-memory-retention-sweep");
            let is_reminder = args.iter().any(|a| a == "--reminder");
            if is_reminder && system_task.is_some() {
                println!("Error: --reminder cannot be combined with --system-task.");
                return 1;
            }
            if let Some(t) = &system_task {
                if t != "system-memory-retention-sweep" {
                    println!("Error: Unsupported system task. Available: system-memory-retention-sweep");
                    return 1;
                }
            }
            let name = flag_value(args, "--name")
                .unwrap_or_else(|| if is_memory_sweep { "System Memory Retention Sweep".to_string() } else { String::new() });
            let cron = flag_value(args, "--cron").unwrap_or_default();
            let prompt = flag_value(args, "--prompt").unwrap_or_else(|| {
                if is_memory_sweep {
                    "Built-in non-destructive memory retention sweep; mark only eligible stale/expired records and never delete content.".to_string()
                } else {
                    String::new()
                }
            });
            let workspace = flag_value(args, "--workspace")
                .unwrap_or_else(|| std::env::current_dir().map(|p| p.to_string_lossy().to_string()).unwrap_or_default());
            if name.is_empty() || cron.is_empty() || prompt.is_empty() {
                println!("Error: Missing required arguments for 'daemon add'.");
                println!("Usage: superagent daemon add --name <job_name> --cron <cron_expression> --prompt <task_prompt> [--reminder | --system-task system-memory-retention-sweep]");
                println!("         [--workspace <path>] [--notify-gateway] [--max-runs <n>] [--tags <t1,t2>]");
                println!("         [--timeout-ms <ms>] [--skill <name@12-char-hash>] [--idempotent --retry-limit <n> --retry-delay-ms <ms>]");
                return 1;
            }
            if !is_valid_cron(&cron) {
                println!("Error: Invalid cron expression \"{cron}\". Expected 5 fields: minute hour day month day-of-week");
                return 1;
            }
            let params = NewJob {
                name,
                cron,
                prompt,
                workspace,
                notify_gateway: args.iter().any(|a| a == "--notify-gateway"),
                max_runs: flag_value(args, "--max-runs").and_then(|v| v.parse::<f64>().ok()).filter(|f| f.is_finite()).map(|f| f as i64),
                tags: flag_value(args, "--tags").map(|v| v.split(',').map(|t| t.trim().to_string()).collect()),
                timeout_ms: flag_value(args, "--timeout-ms").and_then(|v| parse_int_prefix(&v)),
                retry_limit: flag_value(args, "--retry-limit").and_then(|v| parse_int_prefix(&v)),
                retry_delay_ms: flag_value(args, "--retry-delay-ms").and_then(|v| parse_int_prefix(&v)),
                idempotent: args.iter().any(|a| a == "--idempotent"),
                pinned_skill: flag_value(args, "--skill"),
                kind: if is_memory_sweep {
                    "system-memory-retention-sweep".to_string()
                } else if is_reminder {
                    "reminder".to_string()
                } else {
                    "agent".to_string()
                },
            };
            match add_job(&mut store, &params) {
                Ok(job) => {
                    println!("Successfully added scheduled daemon job:");
                    println!("- ID: {}", job.get("id").and_then(|v| v.as_str()).unwrap_or(""));
                    println!("- Name: {}", job.get("name").and_then(|v| v.as_str()).unwrap_or(""));
                    println!(
                        "- Schedule: {} ({})",
                        job.get("cronExpression").and_then(|v| v.as_str()).unwrap_or(""),
                        describe_cron(job.get("cronExpression").and_then(|v| v.as_str()).unwrap_or(""))
                    );
                    println!("- Mode: {}", job.get("mode").and_then(|v| v.as_str()).unwrap_or("single"));
                    println!(
                        "- Pinned Skill: {}",
                        job.get("pinnedSkillVersion").and_then(|v| v.as_str()).unwrap_or("None")
                    );
                    println!(
                        "- Notify Gateway: {}",
                        if job.get("notifyGateway").and_then(|v| v.as_bool()) == Some(true) { "Yes" } else { "No" }
                    );
                    println!(
                        "- Max Runs: {}",
                        job.get("maxRuns").and_then(|v| v.as_i64()).map(|n| n.to_string()).unwrap_or_else(|| "Unlimited".to_string())
                    );
                    println!(
                        "- Next Run: {}",
                        job.get("nextRun").and_then(|v| v.as_i64()).map(fmt_local).unwrap_or_else(|| "Unknown".to_string())
                    );
                    0
                }
                Err(e) => {
                    println!("Failed to add daemon job: {e}");
                    1
                }
            }
        }
        "remove" | "delete" => {
            let Some(id) = args.get(1) else {
                println!("Error: Missing job ID.");
                println!("Usage: superagent daemon remove <job_id>");
                return 1;
            };
            if store.delete(id) {
                println!("Successfully deleted job {id}.");
                0
            } else {
                println!("Error: Job not found: {id}");
                1
            }
        }
        other => {
            println!("Unknown daemon command: {other}");
            println!("Available daemon commands:");
            println!("- superagent daemon status");
            println!("- superagent daemon top");
            println!("- superagent daemon start");
            println!("- superagent daemon stop");
            println!("- superagent daemon list");
            println!("- superagent daemon add --name <n> --cron <c> --prompt <p> [--workspace <w>]");
            println!("- superagent daemon remove <id>");
            println!("- superagent daemon run <id>");
            println!("- superagent daemon runs [--job <id>] [--status <s>] [--project <id>] [--limit <1-500>]");
            println!("- superagent daemon inspect-run <run-id>");
            1
        }
    }
}

fn pad(s: &str, width: usize) -> String {
    let mut out = s.to_string();
    while out.chars().count() < width {
        out.push(' ');
    }
    out
}

fn render_dashboard(jobs: &[Value], pid: u32) -> String {
    let mut lines: Vec<String> = vec![
        "Superagent Autonomous Daemon - Live Top / Dashboard".to_string(),
        "-".repeat(80),
        format!("Daemon State : STOPPED | PID: {pid} | Uptime: 0s"),
        format!("Active Exec  : 0 executing | Total Scheduled: {} jobs", jobs.len()),
        "-".repeat(80),
    ];
    if jobs.is_empty() {
        lines.push("No scheduled jobs found. Use 'superagent daemon add' or '/daemon add' to schedule tasks.".to_string());
        return lines.join("\n");
    }
    lines.push(format!(
        "{}{}{}{}{}NEXT RUN / COUNTDOWN",
        pad("ID", 16), pad("NAME", 18), pad("STATUS", 12), pad("SCHEDULE", 16), pad("RUNS", 8)
    ));
    lines.push("-".repeat(80));
    let now = now_ms_i64();
    for job in jobs {
        let enabled = job.get("enabled").and_then(|v| v.as_bool()) == Some(true);
        let st = if enabled { "ACTIVE" } else { "PAUSED" };
        let next_str = if !enabled {
            "paused".to_string()
        } else {
            format_countdown(job.get("nextRun").and_then(|v| v.as_i64()), now)
        };
        let runs = job.get("runCount").and_then(|v| v.as_i64()).unwrap_or(0);
        let runs_str = match job.get("maxRuns").and_then(|v| v.as_i64()) {
            Some(m) => format!("{runs}/{m}"),
            None => runs.to_string(),
        };
        let id: String = job.get("id").and_then(|v| v.as_str()).unwrap_or("").chars().take(15).collect();
        let name: String = job.get("name").and_then(|v| v.as_str()).unwrap_or("").chars().take(16).collect();
        let cron: String = job.get("cronExpression").and_then(|v| v.as_str()).unwrap_or("").chars().take(14).collect();
        lines.push(format!(
            "{}{}{}{}{}{}",
            pad(&id, 16), pad(&name, 18), pad(st, 12), pad(&cron, 16), pad(&runs_str, 8), next_str
        ));
    }
    lines.push("-".repeat(80));
    lines.join("\n")
}
