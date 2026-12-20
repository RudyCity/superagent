//! ModeRouter port (TS `src/core/agent/ModeRouter.ts`, U185).
//! Determines initial operational mode (`ask`/`assist`/`research`/`implement`/
//! `debug`/`review`/`plan`), `preferParallel` + deterministic reason, and
//! formats `# ACTIVE MODE:` guidance matching `SystemPromptPolicy.ts:15-40`.
use regex::Regex;
use rune::Module;
use serde_json::Value;
use std::sync::OnceLock;

const AGENT_MODES: [&str; 7] = [
    "ask",
    "assist",
    "research",
    "implement",
    "debug",
    "review",
    "plan",
];

fn parse_mode_word(text: &str) -> Option<&'static str> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)\b(ask|assist|research|implement|debug|review|plan)\b").unwrap()
    });
    let m = re.captures(text)?.get(1)?.as_str().to_lowercase();
    AGENT_MODES.iter().copied().find(|&mode| mode == m)
}

/// Parses a structured JSON mode response `{"mode":"debug","preferParallel":true,"reason":"..."}`
/// (optionally fenced) or falls back to the first valid mode word.
pub(crate) fn parse_mode_decision(text: &str) -> Option<(&'static str, String, bool, bool)> {
    static FENCE_RE: OnceLock<Regex> = OnceLock::new();
    static OBJ_RE: OnceLock<Regex> = OnceLock::new();
    let fence_re = FENCE_RE.get_or_init(|| Regex::new(r"(?i)```(?:json)?").unwrap());
    let obj_re = OBJ_RE.get_or_init(|| Regex::new(r"\{[\s\S]*?\}").unwrap());
    let cleaned = fence_re.replace_all(text, "");
    if let Some(m) = obj_re.find(cleaned.trim()) {
        if let Ok(parsed) = serde_json::from_str::<Value>(m.as_str()) {
            let raw_mode = parsed
                .get("mode")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_lowercase();
            if let Some(&mode) = AGENT_MODES.iter().find(|&&k| k == raw_mode) {
                let reason: String = parsed
                    .get("reason")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .chars()
                    .take(200)
                    .collect();
                let explicit = parsed.get("preferParallel").is_some();
                let parallel = parsed.get("preferParallel") == Some(&Value::Bool(true));
                return Some((mode, reason, parallel, explicit));
            }
        }
    }
    parse_mode_word(text).map(|mode| (mode, String::new(), false, false))
}

pub(crate) fn has_user_negated_parallel(text: &str) -> bool {
    static NEG_RE: OnceLock<Regex> = OnceLock::new();
    static SOLO_RE: OnceLock<Regex> = OnceLock::new();
    let neg_re = NEG_RE.get_or_init(|| {
        Regex::new(
            r"(?i)\b(?:jangan|tidak|tak|bukan|no|not|never|without|tanpa|don't|dont|do\s+not|doesn't|does\s+not|cannot|can\s+not)\b(?:\s+(?:pakai|memakai|gunakan|menggunakan|dengan|use|using|any|the|a|an|to|for|usah|perlu|need|needs|please|tolong|pernah|just|bantuan|help|assistance))*\s+(?:sub-?agents?(?:nya)?|sub\s+agen(?:nya)?|delegasi(?:nya)?|delegasikan|delegation|delegates?|delegating|multi-agents?|parallel\s+teams?|tim\s+paralel|tim\s+kerja|teamwork|parallel|paralel|tim(?:nya)?|teams?)\b",
        )
        .unwrap()
    });
    let solo_re = SOLO_RE.get_or_init(|| {
        Regex::new(
            r"(?i)\b(?:do\s+it\s+yourself|by\s+yourself|on\s+your\s+own|handle\s+it\s+yourself|do\s+it\s+alone|just\s+solo|work\s+solo|go\s+solo|sendirian|solo\s+(?:saja|aja|please)|sendiri\s+(?:saja|aja))\b|\b(?:kerjakan|selesaikan|erjakan|tangani|work|do|handle)\s+(?:sendiri|solo|alone)\b",
        )
        .unwrap()
    });
    neg_re.is_match(text) || solo_re.is_match(text)
}

fn has_broad_scope(text: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(
            r"(?i)\b(?:audit\s+semua|cek\s+semua|cek\s+seluruh|audit\s+seluruh|review\s+seluruh|review\s+semua|periksa\s+seluruh|seluruh\s+(?:proyek|project|codebase|modul|module|files?|aplikasi|repo|repository)|semua\s+(?:modul|module|files?|proyek|project|codebase)|across\s+(?:all\s+)?(?:modules?|files?|areas?|the\s+codebase|the\s+project)|whole\s+(?:codebase|project|repo|repository)|end-to-end\s+(?:audit|review|check|pemeriksaan))\b",
        )
        .unwrap()
    });
    re.is_match(text)
}

fn has_debug_broad_scope(text: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(
            r"(?i)\b(?:multiple|several|banyak|beberapa|berbagai)\s+(?:errors?|bugs?|issues?|failures?|kesalahan|masalah|kegagalan)\b|\b(?:errors?|bugs?|issues?|failures?)\s+(?:di|in|across)\s+(?:banyak|beberapa|multiple|several|semua|all|berbagai)\b|\bacross\s+(?:modules?|areas?|files?|services?|the\s+codebase|multiple|several|banyak|beberapa|semua|all)\b|\b(?:flaky|intermittent)\b[^.]{0,40}\b(?:across|multiple|several|banyak|beberapa|semua|berbagai|modules?|areas?|services?)\b|\bsemua\s+(?:modul|module|files?|areas?|bagian)\b",
        )
        .unwrap()
    });
    re.is_match(text) || has_broad_scope(text)
}

pub(crate) fn infer_prefer_parallel(text: &str, category: &str, mode: &str) -> (bool, &'static str) {
    if has_user_negated_parallel(text) {
        return (false, "user-negated");
    }
    if mode == "ask" || mode == "assist" {
        return (false, "none");
    }
    static EXPLICIT_RE: OnceLock<Regex> = OnceLock::new();
    let explicit_re = EXPLICIT_RE.get_or_init(|| {
        Regex::new(r"(?i)\b(parallel|paralel|subagent|multi-agent|teamwork|concurrent|simultaneously|serentak|bersama-sama)\b").unwrap()
    });
    if explicit_re.is_match(text) {
        return (true, "explicit-request");
    }
    static TIM_RE: OnceLock<Regex> = OnceLock::new();
    static ACT_RE: OnceLock<Regex> = OnceLock::new();
    let tim_re = TIM_RE.get_or_init(|| Regex::new(r"(?i)\b(tim|team)\b").unwrap());
    let act_re = ACT_RE.get_or_init(|| {
        Regex::new(r"(?i)\b(kerja|work|kerjakan|bangun|build|implement|buat|review|audit|riset|research)\b").unwrap()
    });
    if tim_re.is_match(text) && act_re.is_match(text) {
        return (true, "explicit-request");
    }
    if category == "complex_task" {
        return (true, "complex-task");
    }
    if matches!(mode, "research" | "review" | "implement") && has_broad_scope(text) {
        return (true, "complex-keyword");
    }
    let word_count = text.split_whitespace().count();
    static KW_RE: OnceLock<Regex> = OnceLock::new();
    let kw_re = KW_RE.get_or_init(|| {
        Regex::new(r"(?i)refactor|rewrite|redesign|architecture|arsitektur|design|desain|feature|fitur|migration|migrasi|oauth|database|schema|skema|multi-file|multi file|end-to-end|full-stack|seluruh codebase|across the codebase").unwrap()
    });
    static RESEARCH_SCOPE_RE: OnceLock<Regex> = OnceLock::new();
    let res_re = RESEARCH_SCOPE_RE
        .get_or_init(|| Regex::new(r"(?i)seluruh|across|banyak|multi").unwrap());
    let debug_broad = mode == "debug" && has_debug_broad_scope(text);
    if kw_re.is_match(text) {
        if matches!(mode, "implement" | "plan") {
            return (true, "complex-keyword");
        }
        if mode == "debug" && debug_broad {
            return (true, "complex-keyword");
        }
        if mode == "research" && res_re.is_match(text) {
            return (true, "complex-keyword");
        }
    }
    if mode == "debug" && debug_broad {
        return (true, "complex-keyword");
    }
    if word_count > 25 && matches!(mode, "implement" | "research" | "review" | "plan") {
        return (true, "long-multi-step");
    }
    if word_count > 25 && mode == "debug" && debug_broad {
        return (true, "long-multi-step");
    }
    (false, "none")
}

pub(crate) fn heuristic_category(text: &str) -> &'static str {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return "conversation";
    }
    if crate::policy::is_simple_conversation(trimmed) {
        return "conversation";
    }
    static DEBUG_RE: OnceLock<Regex> = OnceLock::new();
    static RESEARCH_RE: OnceLock<Regex> = OnceLock::new();
    static QUESTION_RE: OnceLock<Regex> = OnceLock::new();
    let debug_re = DEBUG_RE.get_or_init(|| {
        Regex::new(r"(?i)\b(bug|error|exception|panic|crash|traceback|fix|debug|gagal|rusak|broken|failing)\b").unwrap()
    });
    let research_re = RESEARCH_RE.get_or_init(|| {
        Regex::new(r"(?i)\b(research|riset|explore|survey|compare|bandingkan|investigate|trace|find where)\b").unwrap()
    });
    let question_re = QUESTION_RE.get_or_init(|| {
        Regex::new(r"(?i)(^\s*(what|why|how|when|where|who|apa|kenapa|bagaimana|kapan|dimana|siapa)\b|\?\s*$)").unwrap()
    });
    if debug_re.is_match(trimmed) {
        "debug"
    } else if research_re.is_match(trimmed) {
        "research"
    } else if question_re.is_match(trimmed) && trimmed.split_whitespace().count() <= 20 {
        "question"
    } else {
        "implement"
    }
}

pub(crate) fn heuristic_mode(text: &str, category: &str, domain: &str) -> &'static str {
    let mut mode = if matches!(domain, "writing" | "creative" | "productivity") {
        "assist"
    } else if category == "conversation" || category == "question" {
        "ask"
    } else if category == "research" {
        "research"
    } else if category == "debug" {
        "debug"
    } else if category == "complex_task" {
        static PLAN_RE: OnceLock<Regex> = OnceLock::new();
        let re = PLAN_RE.get_or_init(|| Regex::new(r"(?i)plan|design|architecture").unwrap());
        if re.is_match(text) {
            "plan"
        } else {
            "implement"
        }
    } else {
        "implement"
    };
    static REV_RE: OnceLock<Regex> = OnceLock::new();
    let rev_re = REV_RE.get_or_init(|| Regex::new(r"(?i)review|audit|diff\b").unwrap());
    if rev_re.is_match(text) {
        mode = "review";
    }
    mode
}

pub(crate) fn decide_mode(
    active_override: &str,
    studio_mode: bool,
    text: &str,
    domain: &str,
) -> Value {
    let category = heuristic_category(text);
    let (mode, source, reason) = if studio_mode {
        ("implement", "override", "Studio editor surface override 'implement'".to_string())
    } else if !active_override.trim().is_empty() {
        let norm = active_override.trim().to_lowercase();
        let m = AGENT_MODES
            .iter()
            .copied()
            .find(|&k| k == norm)
            .unwrap_or("implement");
        (m, "override", format!("Manual mode override '{m}'"))
    } else {
        let m = heuristic_mode(text, category, domain);
        (
            m,
            "heuristic",
            format!("Heuristic fallback selected mode '{m}' (category={category})"),
        )
    };
    let (prefer_parallel, parallel_reason) = infer_prefer_parallel(text, category, mode);
    serde_json::json!({
        "mode": mode,
        "source": source,
        "reason": reason,
        "category": category,
        "preferParallel": prefer_parallel,
        "preferParallelReason": parallel_reason,
        "domain": domain,
    })
}

const MODE_PROMPT: &str = "# ROLE\n\
You are the main agent about to handle a user request. Choose the single operational mode that best fits this request.\n\n\
# MODES\n\
- ask: answer a question or conversation directly; inspect/search only when evidence is needed; no edits or mutating commands.\n\
- assist: general writing, creative, productivity, or documentation task (not software engineering).\n\
- research: explore/read/search the codebase or web, cite evidence, no mutations.\n\
- implement: make authorized code or file changes and validate them.\n\
- debug: investigate a bug/error, find the root cause, apply the smallest safe fix.\n\
- review: review code/changes with severity and file:line evidence; edit only if asked.\n\
- plan: produce a concrete plan first (goal, constraints, affected files/interfaces, steps, verification); do not modify files yet.\n\n\
# PARALLEL WORK\n\
Set \"preferParallel\":true when the request can be split into independent subtasks that subagents can run concurrently (broad research + implementation + review/test, multiple files/modules, or multi-step work); set false for trivial single-file or single-step tasks and for ask/assist.\n\n\
# OUTPUT REQUIREMENT\n\
Reply with ONLY a JSON object: {\"mode\":\"<mode>\",\"preferParallel\":<true|false>,\"reason\":\"<short reason, max 120 chars>\"}.";

/// Merge a parsed LLM mode decision with deterministic parallel-work floors (TS `ModeRouter.ts:340-369`).
pub(crate) fn apply_llm_mode_decision(text: &str, category: &str, llm_reply: &str) -> Option<(&'static str, String, bool, &'static str)> {
    let (mode, reason, llm_parallel, explicit) = parse_mode_decision(llm_reply)?;
    let (floor_parallel, floor_reason) = infer_prefer_parallel(text, category, mode);
    let (prefer_parallel, parallel_reason) = if floor_reason == "user-negated" {
        (false, "user-negated")
    } else if explicit && !llm_parallel && floor_reason == "long-multi-step" {
        (false, "model-decision")
    } else if floor_parallel {
        (true, floor_reason)
    } else if llm_parallel {
        (true, "model-decision")
    } else {
        (false, floor_reason)
    };
    let formatted_reason = if reason.is_empty() {
        format!("Main agent selected mode '{mode}'")
    } else {
        format!("Main agent selected mode '{mode}': {reason}")
    };
    Some((mode, formatted_reason, prefer_parallel, parallel_reason))
}

/// Optional per-turn LLM mode-routing call (`ModeRouter.ts:320-375`).
/// Falls back cleanly to `None` when disabled, unconfigured, or unparseable.
pub(crate) fn decide_mode_with_llm(req: &crate::host::TurnRequest, user_text: &str) -> Option<(&'static str, String, bool, &'static str)> {
    if req.provider_base_url.trim().is_empty() || req.provider_model.trim().is_empty() {
        return None;
    }
    let category = heuristic_category(user_text);
    if category == "conversation" || category == "question" {
        return None;
    }
    let body = serde_json::json!({
        "model": req.provider_model,
        "stream": false,
        "max_tokens": 64,
        "messages": [{
            "role": "user",
            "content": format!("{MODE_PROMPT}\n\n# USER REQUEST\n\"{user_text}\"")
        }],
    })
    .to_string();
    let mut noop = |_k: &str, _c: &str| {};
    let outcome = crate::provider::provider_http(req, &body, false, &mut noop).ok()?;
    apply_llm_mode_decision(user_text, category, &outcome.text)
}

/// Replace the `# ACTIVE MODE: <m> (source: heuristic)` header line with a model-routed decision.
pub(crate) fn rewrite_active_mode_header(
    system_prompt: &str,
    mode: &str,
    reason: &str,
    prefer_parallel: bool,
    parallel_reason: &str,
) -> String {
    let Some(idx) = system_prompt.find("# ACTIVE MODE: ") else {
        return system_prompt.to_string();
    };
    let rest = &system_prompt[idx..];
    let Some(end_rel) = rest.find("\n- If the selected mode blocks") else {
        return system_prompt.to_string();
    };
    if !rest[..end_rel].contains("(source: heuristic)") {
        return system_prompt.to_string();
    }
    let desc = match mode {
        "ask" => "Answer directly. Inspect files/search only when evidence is needed. Do not edit or execute mutating commands.",
        "assist" => "Complete the requested general-purpose task with appropriate skills and authorized tools. Do not start a software engineering workflow unless code is explicitly involved.",
        "research" => "Explore with read/search tools, cite evidence, and avoid mutations.",
        "debug" => "Investigate root cause, apply the smallest safe fix, test impacted paths, and report findings.",
        "review" => "Review with severity and file:line evidence; edit only if the user requests changes.",
        "plan" => "Produce a concrete plan before editing: state the goal, constraints, affected files and interfaces, ordered steps, and verification. Do not modify files until the plan is confirmed or the user asks to proceed.",
        _ => "Implement authorized changes; validate affected code and report evidence and remaining issues.",
    };
    let after_marker = &rest[end_rel..];
    let tail_start = after_marker
        .find("\n\n")
        .map(|off| idx + end_rel + off)
        .unwrap_or(system_prompt.len());
    let parallel_line = if prefer_parallel {
        let r = if !parallel_reason.is_empty() && parallel_reason != "none" {
            format!(" (reason: {parallel_reason})")
        } else {
            String::new()
        };
        format!("\nParallel team execution preferred for this turn: split decomposable work into parallel subagents with disjoint fileScope before solo sequential work.{r}")
    } else {
        String::new()
    };
    format!(
        "{}# ACTIVE MODE: {mode} (source: model)\nMode reason: {reason}\n{desc}\n- If the selected mode blocks a user-requested action, use switch_mode; permissions still apply.{parallel_line}{}",
        &system_prompt[..idx],
        &system_prompt[tail_start..]
    )
}

#[rune::function(keep)]
fn sa_mode_router_decide(
    active_override: &str,
    studio_mode: bool,
    text: &str,
    domain: &str,
) -> String {
    decide_mode(active_override, studio_mode, text, domain).to_string()
}

pub(crate) fn register(m: &mut Module) -> Result<(), rune::ContextError> {
    m.function_meta(sa_mode_router_decide__meta)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{decide_mode, has_user_negated_parallel, infer_prefer_parallel, parse_mode_decision};

    #[test]
    fn parses_structured_json_and_fenced_mode_decisions() {
        let parsed = parse_mode_decision(
            "```json\n{\"mode\":\"debug\",\"preferParallel\":true,\"reason\":\"crash trace\"}\n```",
        )
        .unwrap();
        assert_eq!(parsed.0, "debug");
        assert_eq!(parsed.1, "crash trace");
        assert!(parsed.2);
        assert!(parsed.3);

        let fallback = parse_mode_decision("I recommend review mode.").unwrap();
        assert_eq!(fallback.0, "review");
        assert!(!fallback.3);
    }

    #[test]
    fn respects_user_negation_and_broad_scope_parallel_floor() {
        assert!(has_user_negated_parallel("kerjakan sendiri tanpa subagent"));
        assert!(!has_user_negated_parallel("jangan lupa pakai subagent"));

        let neg = infer_prefer_parallel("audit semua modul tanpa subagent", "complex_task", "review");
        assert_eq!(neg, (false, "user-negated"));

        let broad = infer_prefer_parallel("audit seluruh codebase", "implement", "review");
        assert_eq!(broad, (true, "complex-keyword"));

        let ask = infer_prefer_parallel("refactor whole codebase", "implement", "ask");
        assert_eq!(ask, (false, "none"));
    }

    #[test]
    fn override_wins_and_heuristic_routes_modes() {
        let ov = decide_mode("plan", false, "fix this bug", "engineering");
        assert_eq!(ov["mode"], "plan");
        assert_eq!(ov["source"], "override");

        let dbg = decide_mode("", false, "fix crash error in parser", "engineering");
        assert_eq!(dbg["mode"], "debug");
        assert_eq!(dbg["source"], "heuristic");

        let assist = decide_mode("", false, "draft a blog post", "writing");
        assert_eq!(assist["mode"], "assist");
    }

    #[test]
    fn llm_mode_decision_respects_floors_and_rewrites_heuristic_header() {
        let neg = super::apply_llm_mode_decision(
            "audit seluruh codebase tanpa subagent",
            "complex_task",
            r#"{"mode":"review","preferParallel":true,"reason":"full audit"}"#,
        )
        .unwrap();
        assert_eq!(neg.0, "review");
        assert!(!neg.2);
        assert_eq!(neg.3, "user-negated");

        let prompt = "# ACTIVE MODE: implement (source: heuristic)\nMode reason: Heuristic fallback\nImplement authorized changes.\n- If the selected mode blocks a user-requested action, use switch_mode; permissions still apply.\n\n# NEXT";
        let updated = super::rewrite_active_mode_header(prompt, "debug", "Main agent selected mode 'debug': stack trace", true, "model-decision");
        assert!(updated.contains("# ACTIVE MODE: debug (source: model)"), "{updated}");
        assert!(updated.contains("Parallel team execution preferred"), "{updated}");
        assert!(updated.ends_with("\n\n# NEXT"), "{updated}");
    }
}
