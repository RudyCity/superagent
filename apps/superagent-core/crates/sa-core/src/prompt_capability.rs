// Prompt capability derivation + nested-prompt capability replacement.
use rune::Module;

pub(crate) const STUDIO_TOOLSET_NAMES: [&str; 9] = [
    "studio_generate",
    "studio_revise",
    "studio_status",
    "studio_upscale",
    "studio_list_projects",
    "studio_inspect_project",
    "studio_edit_project",
    "studio_clip_edit",
    "studio_desktop_focus",
];

const SHELL_TOOL_NAMES: [&str; 3] = ["run_command", "bash", "run_background_process"];
const WRITE_TOOL_NAMES: [&str; 7] = [
    "write_file",
    "write_to_file",
    "write",
    "edit",
    "replace_file_content",
    "multi_replace_file_content",
    "apply_patch",
];
const NETWORK_TOOL_NAMES: [&str; 2] = ["web_search", "fetch_url"];
const SUBAGENT_TOOL_NAMES: [&str; 1] = ["invoke_subagent"];

fn profile_toolset(profile: &str) -> Option<&'static [&'static str]> {
    if profile == "studio" {
        Some(&STUDIO_TOOLSET_NAMES)
    } else {
        None
    }
}

fn profile_has_tool(profile: &str, names: &[&str]) -> bool {
    match profile_toolset(profile) {
        None => true,
        Some(set) => names.iter().any(|name| set.contains(name)),
    }
}

fn verification_status(shell: bool, write: bool) -> &'static str {
    if shell {
        "runtime"
    } else if write {
        "static-only"
    } else {
        "blocked"
    }
}

pub(crate) fn capabilities_for_tools(tools: &[String]) -> serde_json::Value {
    let has = |names: &[&str]| names.iter().any(|name| tools.iter().any(|tool| tool == name));
    let shell = has(&SHELL_TOOL_NAMES);
    let write = has(&WRITE_TOOL_NAMES);
    let network = has(&NETWORK_TOOL_NAMES);
    let subagents = has(&SUBAGENT_TOOL_NAMES);
    let has_describe_tool = tools.iter().any(|t| t == "describe_tool");
    let has_list_tools = tools.iter().any(|t| t == "list_tools");
    serde_json::json!({
        "shell": shell,
        "write": write,
        "network": network,
        "subagents": subagents,
        "verification": verification_status(shell, write),
        "hasDescribeTool": has_describe_tool,
        "hasListTools": has_list_tools,
    })
}

/// TS parity: ContextBuilder derives Shell/Write/Network/Subagents from the
/// authorized tool definitions (hasShell/hasWrite/hasNetwork/hasSubagents).
#[rune::function(keep)]
fn sa_prompt_capabilities(agent_profile: &str) -> String {
    let shell = profile_has_tool(agent_profile, &SHELL_TOOL_NAMES);
    let write = profile_has_tool(agent_profile, &WRITE_TOOL_NAMES);
    let network = profile_has_tool(agent_profile, &NETWORK_TOOL_NAMES);
    let subagents = profile_has_tool(agent_profile, &SUBAGENT_TOOL_NAMES);
    serde_json::json!({
        "shell": shell,
        "write": write,
        "network": network,
        "subagents": subagents,
        "verification": verification_status(shell, write),
    })
    .to_string()
}

/// Derives capabilities & verification status from the actual filtered
/// authorized tool catalog for the turn (U198).
#[rune::function(keep)]
fn sa_prompt_capabilities_ctx(workspace: &str, agent_profile: &str, simple_turn: bool) -> String {
    let mut req = crate::host::TurnRequest {
        session_id: String::new(),
        workspace: workspace.to_string(),
        client_mode: String::new(),
        agent_profile: agent_profile.to_string(),
        provider_base_url: String::new(),
        provider_api_key: String::new(),
        provider_model: String::new(),
        provider_type: String::new(),
        provider_error: String::new(),
        provider_headers: Vec::new(),
        system_prompt: String::new(),
        model_limit: 0,
        working_limit: 0,
        subagent: None,
    };
    if simple_turn && agent_profile != "studio" {
        req.agent_profile = agent_profile.to_string();
    }
    let filtered = crate::policy::tool_schemas_filtered(&req, simple_turn);
    let tools: Vec<String> = filtered
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.pointer("/function/name").and_then(|s| s.as_str()))
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default();
    capabilities_for_tools(&tools).to_string()
}

fn capability_enabled(flag: bool) -> &'static str {
    if flag {
        "enabled"
    } else {
        "disabled"
    }
}

pub(crate) fn capability_line_for_tools(tools: &[String]) -> String {
    let has = |names: &[&str]| names.iter().any(|name| tools.iter().any(|tool| tool == name));
    format!(
        "- Shell: {} | Write: {} | Network: {} | Subagents: {}",
        capability_enabled(has(&SHELL_TOOL_NAMES)),
        capability_enabled(has(&WRITE_TOOL_NAMES)),
        capability_enabled(has(&NETWORK_TOOL_NAMES)),
        capability_enabled(has(&SUBAGENT_TOOL_NAMES))
    )
}

/// TS rebuilds the ContextBuilder RUNTIME block per agent; nested subagent
/// prompts inherit the parent system prompt, so the capability line must be
/// replaced with one derived from the role toolset.
pub(crate) fn replace_capability_line(text: &str, line: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut replaced = false;
    for segment in text.split_inclusive('\n') {
        if !replaced && segment.trim_start().starts_with("- Shell: ") {
            out.push_str(line);
            if segment.ends_with('\n') {
                out.push('\n');
            }
            replaced = true;
        } else {
            out.push_str(segment);
        }
    }
    if replaced {
        out
    } else {
        text.to_string()
    }
}

/// U200: For nested subagents, rewrite `- Shell:` AND `- Verification:` from
/// the role's actual allowed toolset, and strip parent `# TOOL USAGE GUIDELINES`
/// / `# TOOL DISCOVERY` / `# TOOL ACCESS` sections (TS `getToolDiscoveryGuidance`
/// returns `""` when `tier !== "single"`).
pub(crate) fn rewrite_subagent_runtime_and_discovery(text: &str, tools: &[String]) -> String {
    let has = |names: &[&str]| names.iter().any(|name| tools.iter().any(|tool| tool == name));
    let shell = has(&SHELL_TOOL_NAMES);
    let write = has(&WRITE_TOOL_NAMES);
    let status = verification_status(shell, write);
    let cap_line = capability_line_for_tools(tools);
    let with_caps = replace_capability_line(text, &cap_line);

    let mut out = String::with_capacity(with_caps.len());
    let mut skipping_discovery = false;
    for segment in with_caps.split_inclusive('\n') {
        let trimmed = segment.trim_start();
        if skipping_discovery {
            if trimmed.starts_with("# ") {
                skipping_discovery = false;
            } else {
                continue;
            }
        }
        if trimmed.starts_with("# TOOL USAGE GUIDELINES")
            || trimmed.starts_with("# TOOL DISCOVERY")
            || trimmed.starts_with("# TOOL ACCESS")
        {
            skipping_discovery = true;
            continue;
        }
        if trimmed.starts_with("- Verification: ") {
            if let Some(rest_idx) = segment.find(" | ") {
                out.push_str(&format!("- Verification: {status}{}", &segment[rest_idx..]));
            } else if segment.ends_with('\n') {
                out.push_str(&format!("- Verification: {status}\n"));
            } else {
                out.push_str(&format!("- Verification: {status}"));
            }
            continue;
        }
        out.push_str(segment);
    }
    out
}

pub(crate) fn register(m: &mut Module) -> Result<(), rune::ContextError> {
    m.function_meta(sa_prompt_capabilities__meta)?;
    m.function_meta(sa_prompt_capabilities_ctx__meta)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{capabilities_for_tools, rewrite_subagent_runtime_and_discovery};

    #[test]
    fn primary_capabilities_and_verification_match_authorized_tools() {
        let studio: Vec<String> = super::STUDIO_TOOLSET_NAMES
            .iter()
            .map(|s| s.to_string())
            .collect();
        let studio_caps = capabilities_for_tools(&studio);
        assert_eq!(studio_caps["shell"], false);
        assert_eq!(studio_caps["write"], false);
        assert_eq!(studio_caps["verification"], "blocked");

        let write_only = vec!["write_file".to_string()];
        assert_eq!(capabilities_for_tools(&write_only)["verification"], "static-only");

        let with_shell = vec!["run_command".to_string(), "describe_tool".to_string()];
        let sh_caps = capabilities_for_tools(&with_shell);
        assert_eq!(sh_caps["verification"], "runtime");
        assert_eq!(sh_caps["hasDescribeTool"], true);
        assert_eq!(sh_caps["hasListTools"], false);

        let conv: Vec<String> = vec!["switch_mode".to_string()];
        let conv_caps = capabilities_for_tools(&conv);
        assert_eq!(conv_caps["shell"], false);
        assert_eq!(conv_caps["write"], false);
        assert_eq!(conv_caps["network"], false);
        assert_eq!(conv_caps["subagents"], false);
        assert_eq!(conv_caps["verification"], "blocked");
    }

    #[test]
    fn nested_prompt_rewrites_verification_and_strips_parent_discovery() {
        let parent = "# RUNTIME\n- Workspace: /w\n- Shell: enabled | Write: enabled | Network: enabled | Subagents: enabled\n- Verification: runtime | Platform: powershell | Separator: ;\n\n# TOOL DISCOVERY\n- Call describe_tool\n- run_command\n\n# SKILL DISCOVERY\n- keep me\n";
        let researcher = vec!["read_file".to_string(), "web_search".to_string()];
        let rewritten = rewrite_subagent_runtime_and_discovery(parent, &researcher);
        assert!(rewritten.contains("Shell: disabled | Write: disabled | Network: enabled | Subagents: disabled"), "{rewritten}");
        assert!(rewritten.contains("- Verification: blocked | Platform: powershell | Separator: ;"), "{rewritten}");
        assert!(!rewritten.contains("# TOOL DISCOVERY"), "{rewritten}");
        assert!(!rewritten.contains("run_command"), "{rewritten}");
        assert!(rewritten.contains("# SKILL DISCOVERY"), "{rewritten}");
    }
}
