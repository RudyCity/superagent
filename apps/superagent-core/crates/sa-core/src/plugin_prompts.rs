//! Plugin prompt slots (design note P5): render prompt-slot fragments into the
//! system prompt for the current turn. A plugin-free workspace returns an empty
//! block, so the base prompt stays byte-identical.

use std::path::Path;
use serde_json::Value;

use crate::plugin_host::PluginPromptEntry;

/// Hard cap on a prompt file (same as the TS host).
const PROMPT_FILE_CAP: u64 = 200_000;

fn when_matches(prompt: &Value, user_text: &str) -> bool {
    let when = prompt;
    let always = when.get("always").and_then(|v| v.as_bool()).unwrap_or(false);
    let regex = when.get("regex").and_then(|v| v.as_str()).unwrap_or("");
    if always {
        return true;
    }
    if regex.is_empty() {
        return false;
    }
    match regex::RegexBuilder::new(regex)
        .case_insensitive(true)
        .build()
    {
        Ok(re) => re.is_match(user_text),
        Err(_) => false,
    }
}

fn truncate_to_budget(content: &str, budget_tokens: f64) -> String {
    let limit = (budget_tokens.max(1.0) * 4.0) as usize;
    if content.chars().count() <= limit {
        return content.to_string();
    }
    let clipped: String = content.chars().take(limit).collect();
    format!("{clipped}\n[truncated to {} tokens]", budget_tokens as i64)
}

/// Rendered prompt-slot block for the current turn. `tier` is `"single"` for a
/// primary turn or `"subagent"` plus the role name for delegated ones.
pub(crate) fn prompt_block(workspace: &str, user_text: &str) -> String {
    prompt_block_for(workspace, user_text, None, None)
}

pub(crate) fn prompt_block_for(
    workspace: &str,
    user_text: &str,
    tier: Option<&str>,
    subagent_type: Option<&str>,
) -> String {
    let entries: Vec<PluginPromptEntry> = crate::plugin_host::loaded(workspace).prompts;
    let mut sections: Vec<String> = Vec::new();
    for entry in entries {
        let slot = entry.prompt.slot.as_str();
        if !matches!(
            slot,
            "core.rules" | "task.guidance" | "domain.scope" | "tools.hints" | "response.format"
        ) {
            continue;
        }
        if !when_matches(&entry.prompt.when, user_text) {
            continue;
        }
        // `subagent` slot fragments are only for subagent tiers of that role.
        if let Some(target) = tier {
            let wanted = match entry.prompt.when.get("tier").and_then(|v| v.as_str()) {
                Some(w) => w,
                None => target,
            };
            if wanted != target {
                continue;
            }
            if slot.starts_with("subagent.") {
                if subagent_type.is_none() {
                    continue;
                }
            }
        }
        let path = Path::new(&entry.dir).join(&entry.prompt.path);
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() || meta.len() > PROMPT_FILE_CAP {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(&path) else {
            continue;
        };
        sections.push(format!(
            "[plugin:{}/{}]\n{}",
            entry.plugin_id,
            entry.prompt.id,
            truncate_to_budget(content.trim(), entry.prompt.budget_tokens)
        ));
    }
    if sections.is_empty() {
        return String::new();
    }
    format!("# PLUGIN GUIDANCE\n{}", sections.join("\n\n"))
}
