// Per-step time context (TS parity: src/core/context/timeContext.ts).
use rune::Module;

#[derive(Clone)]
pub(crate) struct TimeSnapshot {
    at_ms: i64,
    turn: i64,
    step: i64,
}

const TIME_CONTEXT_SYNTHETIC_PREFIXES: [&str; 1] = [
    "[System Conversation Summary]:",
];
const MAX_CLIENT_TIME_ZONE_LENGTH: usize = 64;

/// TS parity: normalizeClientTimeZone (timeContext.ts) — untrusted client value,
/// dropped unless it is a real IANA zone of bounded length.
fn normalize_client_time_zone(value: &str) -> Option<String> {
    let candidate = value.trim();
    if candidate.is_empty() || candidate.chars().count() > MAX_CLIENT_TIME_ZONE_LENGTH {
        return None;
    }
    if candidate.parse::<chrono_tz::Tz>().is_ok() {
        Some(candidate.to_string())
    } else {
        None
    }
}

/// TS parity: isTimeContextEnabled — only an explicit boolean false disables.
fn time_context_enabled() -> bool {
    crate::host::time_context_enabled_setting()
}

fn host_time_zone_name() -> String {
    iana_time_zone::get_timezone()
        .ok()
        .filter(|zone| zone.parse::<chrono_tz::Tz>().is_ok())
        .unwrap_or_else(|| "UTC".to_string())
}

fn format_time_offset(offset_seconds: i64) -> String {
    let minutes = offset_seconds / 60;
    let sign = if minutes < 0 { "-" } else { "+" };
    let absolute = minutes.abs();
    format!("{}{:02}:{:02}", sign, absolute / 60, absolute % 60)
}

/// TS parity: formatElapsed — under 1s / 45s / 11m 1s / 2h 5m / 3d 4h.
fn format_time_context_elapsed(elapsed_ms: i64) -> String {
    if elapsed_ms < 0 {
        return "unavailable".to_string();
    }
    if elapsed_ms < 1_000 {
        return "under 1s".to_string();
    }
    let total_seconds = ((elapsed_ms as f64) / 1_000.0).round() as i64;
    let days = total_seconds / 86_400;
    let hours = (total_seconds % 86_400) / 3_600;
    let minutes = (total_seconds % 3_600) / 60;
    let seconds = total_seconds % 60;
    if days > 0 {
        return format!("{days}d {hours}h");
    }
    if hours > 0 {
        return if minutes > 0 {
            format!("{hours}h {minutes}m")
        } else {
            format!("{hours}h")
        };
    }
    if minutes > 0 {
        return if seconds > 0 {
            format!("{minutes}m {seconds}s")
        } else {
            format!("{minutes}m")
        };
    }
    format!("{seconds}s")
}

/// TS parity: formatZonedTimestamp — `2026-12-08T17:39:30+07:00[Asia/Jakarta]`.
fn format_zoned_time(
    now: chrono::DateTime<chrono::Utc>,
    tz: &chrono_tz::Tz,
    label: &str,
) -> String {
    use chrono::{Datelike as _, Offset as _, Timelike as _};
    let local = now.with_timezone(tz);
    let offset = format_time_offset(local.offset().fix().local_minus_utc() as i64);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}{}[{}]",
        local.year(),
        local.month(),
        local.day(),
        local.hour(),
        local.minute(),
        local.second(),
        offset,
        label
    )
}

/// TS parity: countUserTurns — runtime bookkeeping user rows are not requests.
/// The current turn's user row is persisted by the host turn thread only after
/// the prompt is built, so it is counted explicitly.
fn count_user_turns(session_id: &str) -> i64 {
    let rows = crate::host::session_user_messages(session_id);
    let mut turns = 0i64;
    for content in rows {
        if TIME_CONTEXT_SYNTHETIC_PREFIXES
            .iter()
            .any(|prefix| content.starts_with(prefix))
        {
            continue;
        }
        turns += 1;
    }
    turns + 1
}

#[rune::function(keep)]
fn sa_set_session_time_zone(session_id: &str, zone: &str) -> bool {
    let Some(normalized) = normalize_client_time_zone(zone) else {
        return false;
    };
    crate::host::set_session_time_zone_value(session_id, normalized);
    true
}

#[rune::function(keep)]
pub(crate) fn sa_time_context(session_id: &str) -> String {
    sa_time_context_at_step(session_id, 0)
}

pub(crate) fn sa_time_context_at_step(session_id: &str, step: i64) -> String {
    sa_time_context_impl(session_id, step, false)
}

pub(crate) fn sa_time_context_in_turn(session_id: &str, step: i64) -> String {
    sa_time_context_impl(session_id, step, true)
}

fn sa_time_context_impl(session_id: &str, step: i64, current_persisted: bool) -> String {
    if !time_context_enabled() {
        return String::new();
    }
    let raw_turn = count_user_turns(session_id);
    let turn = if current_persisted {
        raw_turn.saturating_sub(1).max(1)
    } else {
        raw_turn
    };
    let now = chrono::Utc::now();
    let now_ms = now.timestamp_millis();
    let (zone_name, browser_zone) = match crate::host::time_zone_for_session(session_id) {
        Some(zone) => (zone, true),
        None => (String::new(), false),
    };
    let zone_name = if zone_name.is_empty() {
        host_time_zone_name()
    } else {
        zone_name
    };
    let parsed_zone = zone_name.parse::<chrono_tz::Tz>().ok();
    let zone_label = if parsed_zone.is_some() {
        zone_name.clone()
    } else {
        "UTC".to_string()
    };
    let tz = parsed_zone.unwrap_or(chrono_tz::Tz::UTC);
    let previous = crate::host::time_snapshot_for_session(session_id);
    let same_step = previous
        .as_ref()
        .map(|p| p.turn == turn && p.step == step)
        .unwrap_or(false);
    let elapsed = if same_step {
        "unavailable".to_string()
    } else {
        previous
            .as_ref()
            .map(|p| format_time_context_elapsed(now_ms - p.at_ms))
            .unwrap_or_else(|| "unavailable".to_string())
    };
    let position = if turn > 0 && step > 0 {
        format!("turn {turn}, step {step}")
    } else if turn > 0 {
        format!("turn {turn}")
    } else if step > 0 {
        format!("step {step}")
    } else {
        "this step".to_string()
    };
    let zone_line = if browser_zone {
        format!("Browser time zone for this request: {zone_label}. Interpret otherwise-unqualified dates and times in this zone.")
    } else {
        format!("Time zone in use: {zone_label}. Interpret otherwise-unqualified dates and times in this zone.")
    };
    let body = format!(
        "time-context\nSupersedes earlier snapshots\n\ntime-context\nTime sampled while preparing {position}: {}\n{zone_line}\nElapsed since the preceding step context: {elapsed}.",
        format_zoned_time(now, &tz, &zone_label)
    );
    let advance = previous
        .as_ref()
        .map(|p| turn > p.turn || step > p.step)
        .unwrap_or(true);
    if advance {
        crate::host::store_time_snapshot(
            session_id,
            TimeSnapshot {
                at_ms: now_ms,
                turn,
                step,
            },
        );
    }
    body
}



pub(crate) fn register(m: &mut Module) -> Result<(), rune::ContextError> {
    m.function_meta(sa_set_session_time_zone__meta)?;
    m.function_meta(sa_time_context__meta)?;
    Ok(())
}

#[cfg(test)]
mod step_refresh_tests {
    use super::sa_time_context_at_step;

    #[test]
    fn time_context_reports_turn_and_step_on_refresh() {
        let sid = format!("sess_tc_step_{}", std::process::id());
        let step0 = sa_time_context_at_step(&sid, 0);
        let step1 = sa_time_context_at_step(&sid, 1);
        assert!(step0.contains("time-context"), "{step0}");
        assert!(step1.contains("step 1"), "{step1}");
    }
}
