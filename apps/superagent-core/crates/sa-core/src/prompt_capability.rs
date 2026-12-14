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
const WRITE_TOOL_NAMES: [&str; 6] = [
    "write_file",
    "write_to_file",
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

/// TS parity: ContextBuilder derives Shell/Write/Network/Subagents from the
/// authorized tool definitions (hasShell/hasWrite/hasNetwork/hasSubagents).
#[rune::function(keep)]
fn sa_prompt_capabilities(agent_profile: &str) -> String {
    serde_json::json!({
        "shell": profile_has_tool(agent_profile, &SHELL_TOOL_NAMES),
        "write": profile_has_tool(agent_profile, &WRITE_TOOL_NAMES),
        "network": profile_has_tool(agent_profile, &NETWORK_TOOL_NAMES),
        "subagents": profile_has_tool(agent_profile, &SUBAGENT_TOOL_NAMES),
    })
    .to_string()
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

pub(crate) fn register(m: &mut Module) -> Result<(), rune::ContextError> {
    m.function_meta(sa_prompt_capabilities__meta)?;
    Ok(())
}
