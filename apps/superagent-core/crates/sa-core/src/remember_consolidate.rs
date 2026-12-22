//! LLM-assisted consolidation for the existing `remember_consolidate` tool.
//!
//! Uses the active model preset's optional `rememberLLMConsolidationModel`
//! override when configured, otherwise the active Superagent provider/model
//! from the current turn, never remember's environment-based LLM path. The
//! active model preset can opt out with `rememberLLMConsolidation: false`;
//! missing dedicated provider profiles, LLM failures, or parse failures fall
//! back to remember's extractive consolidation in `remember_tools`.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Map, Value};

use crate::host::{sha256_hex, TurnRequest};
use crate::remember_tools::mcp_call;

const MAX_CANDIDATES: usize = 24;
const MAX_ENTRY_CHARS: usize = 700;
const MAX_FACT_CHARS: usize = 1200;

const CONSOLIDATION_SYSTEM_PROMPT: &str = "You are a careful long-term memory consolidator. You receive memory entries with ids. Merge only entries that clearly describe the same durable fact, decision, preference, or closely related event chain. Never invent facts. Return only a JSON object with shape {\"clusters\":[{\"source_ids\":[\"id\",...],\"fact\":\"one concise sentence\"}]}. If no safe merge exists, return {\"clusters\":[]}.";

fn active_preset_from_config(config: &Value) -> Option<&Value> {
    let active_id = config
        .pointer("/activePresetId/single")
        .and_then(Value::as_str)
        .or_else(|| config.get("activePresetId").and_then(Value::as_str))
        .unwrap_or("");
    let active_id_lower = active_id.to_lowercase();
    config
        .get("presets")
        .and_then(|presets| presets.get("single"))
        .and_then(Value::as_array)
        .and_then(|presets| {
            presets.iter().find(|preset| {
                preset
                    .get("id")
                    .and_then(Value::as_str)
                    .map(|id| id == active_id)
                    .unwrap_or(false)
                    || preset
                        .get("name")
                        .and_then(Value::as_str)
                        .map(|name| name.to_lowercase() == active_id_lower)
                        .unwrap_or(false)
            })
        })
}

fn active_preset_bool_from_config(config: &Value, key: &str, default: bool) -> bool {
    active_preset_from_config(config)
        .and_then(|preset| preset.get(key))
        .and_then(Value::as_bool)
        .unwrap_or(default)
}

fn resolve_consolidation_request(req: &TurnRequest, config: &Value) -> Option<TurnRequest> {
    if !active_preset_bool_from_config(config, "rememberLLMConsolidation", true) {
        return None;
    }
    let Some(override_cfg) = active_preset_from_config(config)
        .and_then(|preset| preset.get("rememberLLMConsolidationModel"))
        .and_then(Value::as_object)
    else {
        return Some(req.clone());
    };
    let model = override_cfg
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if model.is_empty() {
        return Some(req.clone());
    }
    let profile_id = override_cfg
        .get("providerProfileId")
        .or_else(|| override_cfg.get("providerId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if profile_id.is_empty() {
        let mut cloned = req.clone();
        cloned.provider_model = model.to_string();
        return Some(cloned);
    }

    let profile = config
        .get("providers")
        .and_then(Value::as_array)
        .and_then(|providers| {
            providers.iter().find(|p| {
                p.get("id")
                    .and_then(Value::as_str)
                    .map(|id| id == profile_id)
                    .unwrap_or(false)
                    || p.get("name")
                        .and_then(Value::as_str)
                        .map(|name| name == profile_id)
                        .unwrap_or(false)
            })
        });

    let plugin_raw = crate::rune_natives::sa_plugin_provider(profile_id);
    let plugin_recipe: Option<Value> = if plugin_raw.is_empty() {
        None
    } else {
        serde_json::from_str(&plugin_raw).ok()
    };

    let (base_url, api_key, ptype, headers) = if let Some(profile) = profile {
        let mut base_url = profile
            .get("baseUrl")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let mut headers = Vec::new();
        let mut recipe_key = String::new();
        if let Some(recipe) = plugin_recipe.as_ref() {
            if base_url.is_empty() {
                base_url = recipe
                    .get("baseUrl")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
            }
            if let Some(lines) = recipe.get("headerLines").and_then(Value::as_array) {
                headers = lines
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect();
            }
            recipe_key = recipe
                .get("apiKey")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
        }
        let mut api_key = crate::rune_natives::sa_decrypt_secret(
            profile
                .get("apiKey")
                .and_then(Value::as_str)
                .unwrap_or(""),
        );
        if api_key.is_empty() {
            api_key = recipe_key;
        }
        let ptype = profile
            .get("provider")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("custom")
            .to_string();
        (base_url, api_key, ptype, headers)
    } else if let Some(recipe) = plugin_recipe.as_ref() {
        let base_url = recipe
            .get("baseUrl")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if base_url.is_empty() {
            return None;
        }
        let headers = recipe
            .get("headerLines")
            .and_then(Value::as_array)
            .map(|lines| {
                lines
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let api_key = recipe
            .get("apiKey")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        (base_url, api_key, "custom".to_string(), headers)
    } else {
        return None;
    };

    if base_url.is_empty() {
        return None;
    }
    let mut cloned = req.clone();
    cloned.provider_base_url = base_url;
    cloned.provider_api_key = api_key;
    cloned.provider_model = model.to_string();
    cloned.provider_type = ptype;
    cloned.provider_headers = headers;
    Some(cloned)
}

fn compact_text(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let mut out = String::new();
    for _ in 0..max_chars {
        match chars.next() {
            Some(ch) => out.push(if ch == '\n' || ch == '\r' || ch == '\t' {
                ' '
            } else {
                ch
            }),
            None => break,
        }
    }
    if chars.next().is_some() {
        out.push_str("...");
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn session_tags(entry: &Value) -> HashSet<String> {
    entry
        .get("tags")
        .and_then(Value::as_array)
        .map(|tags| {
            tags.iter()
                .filter_map(Value::as_str)
                .filter(|tag| tag.starts_with("session:"))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn build_consolidation_prompt(
    entries: &[Value],
    threshold: f64,
    max_clusters: usize,
    session_scoped: bool,
) -> String {
    let merge_guidance = if threshold >= 0.8 {
        "Very conservative: only merge entries that state essentially the same durable fact."
    } else if threshold >= 0.5 {
        "Conservative: merge entries that clearly describe the same durable fact, decision, preference, or closely related event chain."
    } else {
        "Moderately aggressive: group entries about the same topic even when wording differs, but never merge unrelated topics."
    };
    let session_rule = if session_scoped {
        "Every source id in one cluster must share at least one session:<id> tag. Entries without a session tag may not be clustered."
    } else {
        "Entries from different sessions may be merged when they state the same durable fact."
    };
    let mut lines: Vec<String> = vec![
        "Consolidate related memory entries into durable semantic facts.".to_string(),
        String::new(),
        "Rules:".to_string(),
        "- Use only the memory entries supplied below; never invent facts.".to_string(),
        "- Each cluster needs at least 2 distinct, valid source ids.".to_string(),
        "- Never merge unrelated topics; when unsure, leave entries unmerged.".to_string(),
        "- The fact must be one concise sentence in the same language as the source entries, with no list, preamble, or markdown.".to_string(),
        format!("- Merge guidance (input threshold {threshold:.2}): {merge_guidance}"),
        format!("- {session_rule}"),
        format!("- Return at most {max_clusters} clusters."),
        "- Return ONLY valid JSON matching {\"clusters\":[{\"source_ids\":[\"id\",...],\"fact\":\"...\"}]}. Use an empty clusters array if nothing should be merged.".to_string(),
        String::new(),
        "Entries:".to_string(),
    ];
    for entry in entries {
        let id = entry.get("id").and_then(Value::as_str).unwrap_or("");
        let kind = entry
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("memory");
        let tags = entry
            .get("tags")
            .and_then(Value::as_array)
            .map(|tags| {
                tags.iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .unwrap_or_default();
        let content = compact_text(
            entry.get("content").and_then(Value::as_str).unwrap_or(""),
            MAX_ENTRY_CHARS,
        );
        lines.push(format!(
            "- id: {id} | kind: {kind} | tags: [{tags}] | content: {content}"
        ));
    }
    lines.join("\n")
}

fn candidate_entries(tenant: &str) -> Option<Vec<Value>> {
    let response = mcp_call("remember_list", json!({"tenant": tenant, "limit": 200})).ok()?;
    let value: Value = serde_json::from_str(&response).ok()?;
    let entries = value.get("entries")?.as_array()?;
    let mut candidates = Vec::new();
    for entry in entries {
        let kind = entry.get("kind").and_then(Value::as_str).unwrap_or("");
        if kind != "episodic" && kind != "working" {
            continue;
        }
        if entry
            .get("superseded_by")
            .map(|value| !value.is_null())
            .unwrap_or(false)
        {
            continue;
        }
        if entry
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .is_empty()
        {
            continue;
        }
        candidates.push(entry.clone());
        if candidates.len() >= MAX_CANDIDATES {
            break;
        }
    }
    Some(candidates)
}

fn parse_clusters(raw: &str) -> Option<Vec<Value>> {
    let trimmed = raw.trim();
    let mut candidates: Vec<&str> = vec![trimmed];
    if let Some(start) = trimmed.find('{') {
        if let Some(end) = trimmed.rfind('}') {
            if end > start {
                candidates.push(&trimmed[start..=end]);
            }
        }
    }
    if let Some(start) = trimmed.find('[') {
        if let Some(end) = trimmed.rfind(']') {
            if end > start {
                candidates.push(&trimmed[start..=end]);
            }
        }
    }
    for candidate in candidates {
        let Ok(value) = serde_json::from_str::<Value>(candidate) else {
            continue;
        };
        if let Some(array) = value.as_array() {
            return Some(array.clone());
        }
        if let Some(array) = value.get("clusters").and_then(Value::as_array) {
            return Some(array.clone());
        }
    }
    None
}

fn validate_clusters(
    raw_clusters: &[Value],
    entries: &[Value],
    max_clusters: usize,
    session_scoped: bool,
) -> Vec<(Vec<String>, String)> {
    let known: HashSet<&str> = entries
        .iter()
        .filter_map(|entry| entry.get("id").and_then(Value::as_str))
        .collect();
    let tags_by_id: HashMap<&str, HashSet<String>> = entries
        .iter()
        .filter_map(|entry| {
            entry
                .get("id")
                .and_then(Value::as_str)
                .map(|id| (id, session_tags(entry)))
        })
        .collect();
    let mut claimed: HashSet<String> = HashSet::new();
    let mut out: Vec<(Vec<String>, String)> = Vec::new();
    for raw in raw_clusters {
        if out.len() >= max_clusters {
            break;
        }
        let Some(values) = raw.get("source_ids").and_then(Value::as_array) else {
            continue;
        };
        let mut ids: Vec<String> = Vec::new();
        let mut all_valid = true;
        for value in values {
            let Some(id) = value.as_str() else {
                all_valid = false;
                break;
            };
            if !known.contains(id) || claimed.contains(id) {
                all_valid = false;
                break;
            }
            if !ids.iter().any(|existing| existing == id) {
                ids.push(id.to_string());
            }
        }
        if !all_valid || ids.len() < 2 {
            continue;
        }
        if session_scoped {
            let mut common: Option<HashSet<String>> = None;
            for id in &ids {
                let tags = tags_by_id.get(id.as_str()).cloned().unwrap_or_default();
                common = Some(match common {
                    None => tags,
                    Some(existing) => existing.intersection(&tags).cloned().collect(),
                });
            }
            if common.map(|set| set.is_empty()).unwrap_or(true) {
                continue;
            }
        }
        let Some(fact) = raw
            .get("fact")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|fact| !fact.is_empty())
        else {
            continue;
        };
        if fact.chars().count() > MAX_FACT_CHARS {
            continue;
        }
        for id in &ids {
            claimed.insert(id.clone());
        }
        out.push((ids, fact.to_string()));
    }
    out
}

fn consolidated_id(tenant: &str, source_ids: &[String], fact: &str) -> String {
    let mut ids = source_ids.to_vec();
    ids.sort();
    let seed = format!("{tenant}|{}|{}", ids.join(","), fact);
    format!("llm-consolidated-{}", &sha256_hex(&seed)[..16])
}

fn get_memory(tenant: &str, id: &str) -> Result<Option<Value>, String> {
    match mcp_call("remember_get", json!({"id": id, "tenant": tenant})) {
        Ok(text) => serde_json::from_str(&text)
            .map(Some)
            .map_err(|error| format!("remember_get returned invalid JSON: {error}")),
        Err(error) if error.to_lowercase().contains("no memory with id") => Ok(None),
        Err(error) => Err(error),
    }
}

fn apply_clusters(
    req: &TurnRequest,
    tenant: &str,
    clusters: &[(Vec<String>, String)],
    threshold: f64,
) -> (Vec<Value>, Vec<Value>) {
    let mut results: Vec<Value> = Vec::new();
    let mut errors: Vec<Value> = Vec::new();
    for (source_ids, fact) in clusters {
        let new_id = consolidated_id(tenant, source_ids, fact);
        let existing = match get_memory(tenant, &new_id) {
            Ok(existing) => existing,
            Err(error) => {
                errors.push(json!({"stage": "get", "new_id": new_id, "error": error}));
                continue;
            }
        };
        if existing.is_none() {
            let metadata = json!({
                "consolidation": "llm",
                "source_ids": source_ids,
                "model": req.provider_model,
                "threshold": threshold,
                "created_by": "superagent-core"
            });
            let add_args = json!({
                "content": fact,
                "kind": "semantic",
                "tags": ["llm-consolidated", "consolidated"],
                "importance": 0.8,
                "id": new_id,
                "metadata": metadata,
                "agent": "superagent-consolidator",
                "tenant": tenant
            });
            if let Err(error) = mcp_call("remember_add", add_args) {
                if get_memory(tenant, &new_id).ok().flatten().is_none() {
                    errors.push(json!({"stage": "add", "new_id": new_id, "error": error}));
                    continue;
                }
            }
        }
        let mut superseded: Vec<String> = Vec::new();
        for old_id in source_ids {
            match mcp_call(
                "remember_supersede",
                json!({"old_id": old_id, "new_id": new_id, "tenant": tenant}),
            ) {
                Ok(_) => superseded.push(old_id.clone()),
                Err(error) => errors.push(json!({
                    "stage": "supersede",
                    "old_id": old_id,
                    "new_id": new_id,
                    "error": error
                })),
            }
        }
        results.push(json!({
            "fact": fact,
            "new_entry_id": new_id,
            "source_ids": source_ids,
            "superseded": superseded
        }));
    }
    (results, errors)
}

struct LlmConsolidation {
    results: Vec<Value>,
    errors: Vec<Value>,
    model: String,
}

fn llm_consolidate(req: &TurnRequest, args: &Map<String, Value>) -> Option<LlmConsolidation> {
    let config = crate::misc_tools::load_model_config_json();
    let effective_req = resolve_consolidation_request(req, &config)?;
    if effective_req.provider_base_url.trim().is_empty()
        || effective_req.provider_model.trim().is_empty()
    {
        return None;
    }
    let tenant = args
        .get("tenant")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if tenant.is_empty() {
        return None;
    }
    let threshold = args
        .get("threshold")
        .and_then(Value::as_f64)
        .unwrap_or(0.62)
        .clamp(0.0, 1.0);
    let max_clusters = args
        .get("max_clusters")
        .and_then(Value::as_u64)
        .unwrap_or(10)
        .clamp(1, 100) as usize;
    let session_scoped = args
        .get("session_scoped")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let entries = candidate_entries(&tenant)?;
    if entries.len() < 2 {
        return None;
    }
    let prompt = build_consolidation_prompt(&entries, threshold, max_clusters, session_scoped);
    let body = json!({
        "model": effective_req.provider_model,
        "stream": false,
        "messages": [
            {"role": "system", "content": CONSOLIDATION_SYSTEM_PROMPT},
            {"role": "user", "content": prompt}
        ]
    })
    .to_string();
    let outcome =
        crate::provider::provider_http(&effective_req, &body, false, &mut |_, _| {}).ok()?;
    if outcome.text.trim().is_empty() {
        return None;
    }
    let raw_clusters = parse_clusters(&outcome.text)?;
    let valid = validate_clusters(&raw_clusters, &entries, max_clusters, session_scoped);
    if valid.is_empty() && !raw_clusters.is_empty() {
        return None;
    }
    let (results, errors) = apply_clusters(&effective_req, &tenant, &valid, threshold);
    Some(LlmConsolidation {
        results,
        errors,
        model: effective_req.provider_model,
    })
}

pub(crate) fn try_llm_consolidate(
    req: &TurnRequest,
    args: &Map<String, Value>,
) -> Option<(String, bool)> {
    let outcome = llm_consolidate(req, args)?;
    let LlmConsolidation {
        results,
        errors,
        model,
    } = outcome;
    if results.is_empty() && !errors.is_empty() {
        return Some((
            json!({
                "engine": "llm",
                "error": "LLM consolidation produced no writable clusters",
                "errors": errors
            })
            .to_string(),
            true,
        ));
    }
    Some((
        json!({
            "consolidated": results,
            "engine": "llm",
            "model": model,
            "errors": errors
        })
        .to_string(),
        false,
    ))
}

/// `remember_reflect` with LLM distillation: consolidate clusters through the
/// active preset's consolidation model (or Superagent model), then run remember's
/// maintenance pass for pruning only. The extractive pass is disabled by forcing
/// a cosine threshold of 1.0 so a second, lower-quality consolidation cannot
/// rewrite the same entries.
pub(crate) fn try_llm_reflect(
    req: &TurnRequest,
    args: &Map<String, Value>,
) -> Option<(String, bool)> {
    if args
        .get("dry_run")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return None;
    }
    let outcome = llm_consolidate(req, args)?;
    let LlmConsolidation {
        results,
        errors,
        model,
    } = outcome;
    let mut reflect_args = Map::new();
    reflect_args.insert("threshold".to_string(), json!(1.0));
    if let Some(tenant) = args.get("tenant") {
        reflect_args.insert("tenant".to_string(), tenant.clone());
    }
    if let Some(prune) = args.get("prune_after_days") {
        reflect_args.insert("prune_after_days".to_string(), prune.clone());
    }
    let maintenance = match mcp_call("remember_reflect", Value::Object(reflect_args)) {
        Ok(text) => serde_json::from_str::<Value>(&text).unwrap_or(Value::Null),
        Err(error) => {
            return Some((
                json!({
                    "engine": "llm",
                    "consolidated": results,
                    "errors": errors,
                    "maintenance": Value::Null,
                    "maintenance_error": error
                })
                .to_string(),
                true,
            ));
        }
    };
    Some((
        json!({
            "consolidated": results,
            "engine": "llm",
            "model": model,
            "errors": errors,
            "pruned_count": maintenance.get("pruned_count").cloned().unwrap_or(json!(0)),
            "prunable_later": maintenance.get("prunable_later").cloned().unwrap_or(Value::Null)
        })
        .to_string(),
        false,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preset_setting_defaults_true_and_respects_false() {
        let absent = json!({});
        assert!(active_preset_bool_from_config(
            &absent,
            "rememberLLMConsolidation",
            true
        ));

        let disabled = json!({
            "activePresetId": {"single": "work"},
            "presets": {"single": [
                {"id": "work", "name": "Work", "rememberLLMConsolidation": false},
                {"id": "other", "name": "Other", "rememberLLMConsolidation": true}
            ]}
        });
        assert!(!active_preset_bool_from_config(
            &disabled,
            "rememberLLMConsolidation",
            true
        ));

        let enabled = json!({
            "activePresetId": {"single": "other"},
            "presets": {"single": [
                {"id": "work", "name": "Work", "rememberLLMConsolidation": false},
                {"id": "other", "name": "Other", "rememberLLMConsolidation": true}
            ]}
        });
        assert!(active_preset_bool_from_config(
            &enabled,
            "rememberLLMConsolidation",
            true
        ));

        let non_boolean = json!({
            "activePresetId": {"single": "work"},
            "presets": {"single": [
                {"id": "work", "name": "Work", "rememberLLMConsolidation": "false"}
            ]}
        });
        assert!(active_preset_bool_from_config(
            &non_boolean,
            "rememberLLMConsolidation",
            true
        ));
    }

    fn base_turn_request() -> TurnRequest {
        TurnRequest {
            session_id: "s1".to_string(),
            workspace: "/tmp".to_string(),
            client_mode: "tline".to_string(),
            agent_profile: "default".to_string(),
            provider_base_url: "https://active.example/v1".to_string(),
            provider_api_key: "active-key".to_string(),
            provider_model: "active-model".to_string(),
            provider_type: "openai".to_string(),
            provider_error: String::new(),
            provider_headers: Vec::new(),
            system_prompt: String::new(),
            model_limit: 0,
            working_limit: 0,
            subagent: None,
        }
    }

    #[test]
    fn resolve_consolidation_request_supports_default_dedicated_and_fallback() {
        let req = base_turn_request();

        // No override: keeps active Superagent request.
        let default_cfg = json!({
            "activePresetId": {"single": "work"},
            "presets": {"single": [{"id": "work", "name": "Work"}]}
        });
        let resolved = resolve_consolidation_request(&req, &default_cfg).unwrap();
        assert_eq!(resolved.provider_base_url, "https://active.example/v1");
        assert_eq!(resolved.provider_model, "active-model");

        // Disabled overrides any dedicated model.
        let disabled_cfg = json!({
            "activePresetId": {"single": "work"},
            "providers": [{"id": "mini", "name": "Mini", "provider": "openai", "apiKey": "k-mini", "baseUrl": "https://mini.example/v1"}],
            "presets": {"single": [{
                "id": "work",
                "name": "Work",
                "rememberLLMConsolidation": false,
                "rememberLLMConsolidationModel": {"providerProfileId": "mini", "model": "gpt-4o-mini"}
            }]}
        });
        assert!(resolve_consolidation_request(&req, &disabled_cfg).is_none());

        // Dedicated profile + model overrides URL, key, model, and provider type.
        let dedicated_cfg = json!({
            "activePresetId": {"single": "work"},
            "providers": [{"id": "mini", "name": "Mini", "provider": "anthropic", "apiKey": "k-mini", "baseUrl": "https://mini.example/v1"}],
            "presets": {"single": [{
                "id": "work",
                "name": "Work",
                "rememberLLMConsolidation": true,
                "rememberLLMConsolidationModel": {"providerProfileId": "mini", "model": "claude-haiku"}
            }]}
        });
        let dedicated = resolve_consolidation_request(&req, &dedicated_cfg).unwrap();
        assert_eq!(dedicated.provider_base_url, "https://mini.example/v1");
        assert_eq!(dedicated.provider_api_key, "k-mini");
        assert_eq!(dedicated.provider_model, "claude-haiku");
        assert_eq!(dedicated.provider_type, "anthropic");

        // Model override without providerProfileId keeps active provider credentials.
        let model_only_cfg = json!({
            "activePresetId": {"single": "work"},
            "presets": {"single": [{
                "id": "work",
                "name": "Work",
                "rememberLLMConsolidationModel": {"providerProfileId": "", "model": "small-model"}
            }]}
        });
        let model_only = resolve_consolidation_request(&req, &model_only_cfg).unwrap();
        assert_eq!(model_only.provider_base_url, "https://active.example/v1");
        assert_eq!(model_only.provider_api_key, "active-key");
        assert_eq!(model_only.provider_model, "small-model");

        // Missing dedicated profile falls back cleanly to None (extractive).
        let missing_cfg = json!({
            "activePresetId": {"single": "work"},
            "providers": [],
            "presets": {"single": [{
                "id": "work",
                "name": "Work",
                "rememberLLMConsolidationModel": {"providerProfileId": "gone", "model": "gpt-4o-mini"}
            }]}
        });
        assert!(resolve_consolidation_request(&req, &missing_cfg).is_none());
    }

    #[test]
    fn parse_clusters_accepts_plain_object_fence_and_array() {
        let object = r#"{"clusters":[{"source_ids":["a","b"],"fact":"Fact A."}]}"#;
        assert_eq!(parse_clusters(object).unwrap().len(), 1);
        let fenced = format!("```json\n{object}\n```");
        assert_eq!(parse_clusters(&fenced).unwrap().len(), 1);
        let array = r#"[{"source_ids":["a","b"],"fact":"Fact A."}]"#;
        assert_eq!(parse_clusters(array).unwrap().len(), 1);
        assert!(parse_clusters("I cannot determine clusters.").is_none());
    }

    #[test]
    fn validate_clusters_rejects_unknown_ids_duplicates_and_overflow() {
        let entries = vec![
            json!({"id": "a", "kind": "episodic", "tags": ["session:s1"], "content": "A"}),
            json!({"id": "b", "kind": "episodic", "tags": ["session:s1"], "content": "B"}),
            json!({"id": "c", "kind": "episodic", "tags": ["session:s2"], "content": "C"}),
            json!({"id": "d", "kind": "episodic", "tags": ["session:s2"], "content": "D"}),
        ];
        let raw = vec![
            json!({"source_ids": ["a", "b"], "fact": "Fact AB."}),
            json!({"source_ids": ["a", "c"], "fact": "Fact AC."}),
            json!({"source_ids": ["a", "missing"], "fact": "Bad."}),
            json!({"source_ids": ["c", "d"], "fact": "Fact CD."}),
            json!({"source_ids": ["b", "c"], "fact": "Fact BC."}),
        ];
        let valid = validate_clusters(&raw, &entries, 2, false);
        assert_eq!(valid.len(), 2);
        assert_eq!(valid[0].0, vec!["a".to_string(), "b".to_string()]);
        assert_eq!(valid[1].0, vec!["c".to_string(), "d".to_string()]);
        assert_eq!(validate_clusters(&raw, &entries, 1, false).len(), 1);

        let cross_session_first = vec![
            json!({"source_ids": ["b", "c"], "fact": "Cross-session BC."}),
            json!({"source_ids": ["a", "b"], "fact": "Fact AB."}),
            json!({"source_ids": ["c", "d"], "fact": "Fact CD."}),
        ];
        let session_scoped = validate_clusters(&cross_session_first, &entries, 5, true);
        assert_eq!(session_scoped.len(), 2);
        assert_eq!(session_scoped[0].0, vec!["a".to_string(), "b".to_string()]);
        assert_eq!(session_scoped[1].0, vec!["c".to_string(), "d".to_string()]);
    }

    #[test]
    fn consolidated_id_is_stable_and_order_independent() {
        let first = consolidated_id("p_test", &["b".to_string(), "a".to_string()], "Fact AB.");
        let second = consolidated_id("p_test", &["a".to_string(), "b".to_string()], "Fact AB.");
        assert_eq!(first, second);
        assert!(first.starts_with("llm-consolidated-"));
        assert_ne!(
            first,
            consolidated_id("p_test", &["a".to_string(), "b".to_string()], "Other.")
        );
    }

    #[test]
    fn prompt_includes_entries_limits_and_session_rule() {
        let entries = vec![json!({
            "id": "a",
            "kind": "episodic",
            "tags": ["session:s1"],
            "content": "Line one\nLine two"
        })];
        let prompt = build_consolidation_prompt(&entries, 0.62, 4, true);
        assert!(prompt.contains("at most 4 clusters"));
        assert!(prompt.contains("session:<id>"));
        assert!(prompt.contains("id: a | kind: episodic"));
        assert!(prompt.contains("Line one Line two"));
    }

    #[test]
    #[ignore = "live probe; requires SUPERAGENT_REMEMBER_LIVE_TEST=1 and REMEMBER_BIN"]
    fn live_llm_consolidation_uses_turn_provider_and_respects_preset_setting() {
        use crate::host::{configure, CoreConfig};
        use crate::remember_tools::{
            execute_remember_tool, remember_add_entry, remember_project_id,
        };
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;
        use std::time::Duration;

        if std::env::var("SUPERAGENT_REMEMBER_LIVE_TEST")
            .ok()
            .as_deref()
            != Some("1")
            || std::env::var("REMEMBER_BIN").is_err()
        {
            return;
        }
        let root =
            std::env::temp_dir().join(format!("sa-remember-consolidate-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let workspace = root.join("workspace");
        let config_dir = root.join("config");
        std::fs::create_dir_all(&workspace).expect("workspace");
        std::fs::create_dir_all(&config_dir).expect("config dir");
        configure(
            CoreConfig {
                config_dir: config_dir.to_string_lossy().to_string(),
                db_path: root.join("history.db").to_string_lossy().to_string(),
                port: 0,
                version: "test".to_string(),
                default_client_mode: "tline".to_string(),
                supervised: false,
            },
            vec![],
        );
        let workspace_text = workspace.to_string_lossy().replace('\\', "/");
        let config_path = config_dir.join("model-config.json");
        let write_config = |enabled: bool| {
            let config = json!({
                "providers": [],
                "presets": {"single": [{
                    "id": "test-preset",
                    "name": "Test Preset",
                    "description": "LLM consolidation live test",
                    "rememberLLMConsolidation": enabled,
                    "models": {
                        "superagent": {"providerProfileId": "", "model": "mock-model"},
                        "subagentDefault": {"providerProfileId": "", "model": "mock-model"},
                        "subagentDetails": {}
                    }
                }]},
                "activePresetId": {"single": "test-preset"}
            });
            std::fs::write(
                &config_path,
                serde_json::to_string(&config).expect("serialize config"),
            )
            .expect("write config");
        };

        let llm_content = json!({
            "clusters": [{
                "source_ids": ["llm-consol-1", "llm-consol-2"],
                "fact": "Billing service uses PostgreSQL for durable structured records."
            }]
        })
        .to_string();
        let mock_response = json!({
            "id": "mock",
            "object": "chat.completion",
            "choices": [{
                "index": 0,
                "finish_reason": "stop",
                "message": {"role": "assistant", "content": llm_content}
            }],
            "usage": {"prompt_tokens": 10, "completion_tokens": 10, "total_tokens": 20}
        })
        .to_string();
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock LLM");
        let addr = listener.local_addr().expect("mock LLM address");
        listener
            .set_nonblocking(true)
            .expect("nonblocking listener");
        let stop = Arc::new(AtomicBool::new(false));
        let calls = Arc::new(AtomicUsize::new(0));
        let stop_thread = stop.clone();
        let calls_thread = calls.clone();
        let mock_thread = std::thread::spawn(move || {
            while !stop_thread.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                        let mut buffer = [0u8; 8192];
                        let _ = stream.read(&mut buffer);
                        calls_thread.fetch_add(1, Ordering::SeqCst);
                        let response = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            mock_response.len(),
                            mock_response
                        );
                        let _ = stream.write_all(response.as_bytes());
                        let _ = stream.flush();
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            write_config(true);
            remember_add_entry(
                &workspace_text,
                "llm-consol-1",
                "Session 1: Alice migrated the billing service to PostgreSQL after the Monday planning meeting.",
                "episodic",
                &["session:s1"],
                json!({}),
                Some("test"),
                Some(0.5),
            )
            .expect("add first episodic memory");
            remember_add_entry(
                &workspace_text,
                "llm-consol-2",
                "Session 2: Alice confirmed that the billing service now persists its structured records in PostgreSQL.",
                "episodic",
                &["session:s1"],
                json!({}),
                Some("test"),
                Some(0.5),
            )
            .expect("add second episodic memory");

            let req = TurnRequest {
                session_id: "llm-consolidation-test".to_string(),
                workspace: workspace_text.clone(),
                client_mode: "tline".to_string(),
                agent_profile: String::new(),
                provider_base_url: format!("http://{addr}/v1"),
                provider_api_key: "test-key".to_string(),
                provider_model: "mock-model".to_string(),
                provider_type: "openai".to_string(),
                provider_error: String::new(),
                provider_headers: Vec::new(),
                system_prompt: String::new(),
                model_limit: 200_000,
                working_limit: 100_000,
                subagent: None,
            };
            let tenant = remember_project_id(&workspace_text);
            let args = json!({
                "threshold": 0.5,
                "max_clusters": 5,
                "tenant": tenant
            });
            let (text, is_error) = execute_remember_tool(&req, "remember_consolidate", &args);
            assert!(!is_error, "LLM consolidation failed: {text}");
            let value: Value = serde_json::from_str(&text).expect("consolidation JSON");
            assert_eq!(value.get("engine").and_then(Value::as_str), Some("llm"));
            assert_eq!(calls.load(Ordering::SeqCst), 1, "expected one LLM call");
            let results = value
                .get("consolidated")
                .and_then(Value::as_array)
                .expect("consolidated array");
            assert_eq!(results.len(), 1);
            let new_id = results[0]
                .get("new_entry_id")
                .and_then(Value::as_str)
                .expect("new entry id")
                .to_string();
            for old_id in ["llm-consol-1", "llm-consol-2"] {
                let entry = get_memory(&tenant, old_id)
                    .expect("get old memory")
                    .expect("old memory exists");
                assert_eq!(
                    entry.get("superseded_by").and_then(Value::as_str),
                    Some(new_id.as_str()),
                    "{old_id} should be superseded by {new_id}"
                );
            }
            let new_entry = get_memory(&tenant, &new_id)
                .expect("get new memory")
                .expect("new memory exists");
            assert!(new_entry
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .contains("Billing service uses PostgreSQL"));
            assert!(new_entry
                .get("tags")
                .and_then(Value::as_array)
                .map(|tags| tags
                    .iter()
                    .any(|tag| tag.as_str() == Some("llm-consolidated")))
                .unwrap_or(false));

            write_config(false);
            remember_add_entry(
                &workspace_text,
                "llm-consol-3",
                "Session 3: Alice reviewed the billing service PostgreSQL migration plan.",
                "episodic",
                &["session:s2"],
                json!({}),
                Some("test"),
                Some(0.5),
            )
            .expect("add third episodic memory");
            remember_add_entry(
                &workspace_text,
                "llm-consol-4",
                "Session 4: Alice confirmed the billing service PostgreSQL migration is complete.",
                "episodic",
                &["session:s2"],
                json!({}),
                Some("test"),
                Some(0.5),
            )
            .expect("add fourth episodic memory");
            let (fallback_text, fallback_error) = execute_remember_tool(
                &req,
                "remember_consolidate",
                &json!({"threshold": 0.1, "max_clusters": 5, "tenant": tenant}),
            );
            assert!(
                !fallback_error,
                "extractive fallback failed: {fallback_text}"
            );
            assert!(
                !fallback_text.contains("\"engine\":\"llm\""),
                "preset false must skip the LLM path: {fallback_text}"
            );
            assert_eq!(
                calls.load(Ordering::SeqCst),
                1,
                "LLM must not be called when the active preset disables it"
            );
        }));

        stop.store(true, Ordering::SeqCst);
        let _ = mock_thread.join();
        crate::remember_tools::shutdown_remember_runtime();
        let _ = std::fs::remove_dir_all(&root);
        if let Err(payload) = outcome {
            std::panic::resume_unwind(payload);
        }
    }

    struct MockLlm {
        addr: std::net::SocketAddr,
        stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
        calls: std::sync::Arc<std::sync::atomic::AtomicUsize>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl Drop for MockLlm {
        fn drop(&mut self) {
            self.stop.store(true, std::sync::atomic::Ordering::SeqCst);
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    fn start_mock_llm(content: &str) -> MockLlm {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;
        use std::time::Duration;

        let response = json!({
            "id": "mock",
            "object": "chat.completion",
            "choices": [{
                "index": 0,
                "finish_reason": "stop",
                "message": {"role": "assistant", "content": content}
            }],
            "usage": {"prompt_tokens": 10, "completion_tokens": 10, "total_tokens": 20}
        })
        .to_string();
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock LLM");
        let addr = listener.local_addr().expect("mock LLM address");
        listener
            .set_nonblocking(true)
            .expect("nonblocking listener");
        let stop = Arc::new(AtomicBool::new(false));
        let calls = Arc::new(AtomicUsize::new(0));
        let stop_thread = stop.clone();
        let calls_thread = calls.clone();
        let handle = std::thread::spawn(move || {
            while !stop_thread.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                        let mut buffer = [0u8; 8192];
                        let _ = stream.read(&mut buffer);
                        calls_thread.fetch_add(1, Ordering::SeqCst);
                        let payload = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            response.len(),
                            response
                        );
                        let _ = stream.write_all(payload.as_bytes());
                        let _ = stream.flush();
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });
        MockLlm {
            addr,
            stop,
            calls,
            handle: Some(handle),
        }
    }

    #[test]
    #[ignore = "live probe; requires SUPERAGENT_REMEMBER_LIVE_TEST=1 and REMEMBER_BIN"]
    fn live_llm_reflect_consolidates_then_prunes_and_skips_dry_run() {
        use crate::host::{configure, CoreConfig};
        use crate::remember_tools::{remember_add_entry, remember_project_id};
        use std::sync::atomic::Ordering;

        if std::env::var("SUPERAGENT_REMEMBER_LIVE_TEST")
            .ok()
            .as_deref()
            != Some("1")
            || std::env::var("REMEMBER_BIN").is_err()
        {
            return;
        }
        let root = std::env::temp_dir().join(format!("sa-remember-reflect-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let workspace = root.join("workspace");
        let config_dir = root.join("config");
        std::fs::create_dir_all(&workspace).expect("workspace");
        std::fs::create_dir_all(&config_dir).expect("config dir");
        configure(
            CoreConfig {
                config_dir: config_dir.to_string_lossy().to_string(),
                db_path: root.join("history.db").to_string_lossy().to_string(),
                port: 0,
                version: "test".to_string(),
                default_client_mode: "tline".to_string(),
                supervised: false,
            },
            vec![],
        );
        let workspace_text = workspace.to_string_lossy().replace('\\', "/");
        let config_path = config_dir.join("model-config.json");
        let write_config = |enabled: bool| {
            std::fs::write(
                &config_path,
                serde_json::to_string(&json!({
                    "providers": [],
                    "presets": {"single": [{
                        "id": "test-preset",
                        "name": "Test Preset",
                        "description": "LLM reflect live test",
                        "rememberLLMConsolidation": enabled,
                        "models": {
                            "superagent": {"providerProfileId": "", "model": "mock-model"},
                            "subagentDefault": {"providerProfileId": "", "model": "mock-model"},
                            "subagentDetails": {}
                        }
                    }]},
                    "activePresetId": {"single": "test-preset"}
                }))
                .expect("serialize config"),
            )
            .expect("write config");
        };

        let mock = start_mock_llm(
            &json!({
                "clusters": [{
                    "source_ids": ["reflect-1", "reflect-2"],
                    "fact": "The billing service stores durable records in PostgreSQL."
                }]
            })
            .to_string(),
        );

        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            write_config(true);
            for (id, content) in [
                (
                    "reflect-1",
                    "Session 1: Alice migrated the billing service to PostgreSQL.",
                ),
                (
                    "reflect-2",
                    "Session 2: Alice confirmed billing records live in PostgreSQL.",
                ),
            ] {
                remember_add_entry(
                    &workspace_text,
                    id,
                    content,
                    "episodic",
                    &["session:s9"],
                    json!({}),
                    Some("test"),
                    Some(0.5),
                )
                .expect("add episodic");
            }
            let req = TurnRequest {
                session_id: "llm-reflect-test".to_string(),
                workspace: workspace_text.clone(),
                client_mode: "tline".to_string(),
                agent_profile: String::new(),
                provider_base_url: format!("http://{}/v1", mock.addr),
                provider_api_key: "test-key".to_string(),
                provider_model: "mock-model".to_string(),
                provider_type: "openai".to_string(),
                provider_error: String::new(),
                provider_headers: Vec::new(),
                system_prompt: String::new(),
                model_limit: 200_000,
                working_limit: 100_000,
                subagent: None,
            };
            let tenant = remember_project_id(&workspace_text);
            let (text, is_error) = try_llm_reflect(
                &req,
                &json!({"threshold": 0.5, "tenant": tenant})
                    .as_object()
                    .cloned()
                    .expect("object args"),
            )
            .expect("reflect handled by the LLM path");
            assert!(!is_error, "LLM reflect failed: {text}");
            let value: Value = serde_json::from_str(&text).expect("reflect JSON");
            assert_eq!(value.get("engine").and_then(Value::as_str), Some("llm"));
            assert_eq!(mock.calls.load(Ordering::SeqCst), 1);
            let results = value
                .get("consolidated")
                .and_then(Value::as_array)
                .expect("consolidated array");
            assert_eq!(results.len(), 1);
            assert!(value.get("pruned_count").is_some());

            // dry_run must stay extractive and never touch the provider.
            let dry = try_llm_reflect(
                &req,
                &json!({"tenant": tenant, "dry_run": true})
                    .as_object()
                    .cloned()
                    .expect("object args"),
            );
            assert!(
                dry.is_none(),
                "dry_run must fall back to extractive reflect"
            );
            assert_eq!(mock.calls.load(Ordering::SeqCst), 1);

            // A preset that disables LLM consolidation must not call the model.
            write_config(false);
            let disabled = try_llm_reflect(
                &req,
                &json!({"tenant": tenant})
                    .as_object()
                    .cloned()
                    .expect("object args"),
            );
            assert!(disabled.is_none());
            assert_eq!(mock.calls.load(Ordering::SeqCst), 1);
        }));

        drop(mock);
        crate::remember_tools::shutdown_remember_runtime();
        let _ = std::fs::remove_dir_all(&root);
        if let Err(payload) = outcome {
            std::panic::resume_unwind(payload);
        }
    }
}
