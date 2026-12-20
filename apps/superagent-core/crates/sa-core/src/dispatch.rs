// Dispatch hub: the single execute_tool entry point that routes
// every tool call to its family executor (aliases, gates and
// unknown-tool errors included).
use serde_json::Value;

use crate::host::{state, TurnRequest};
use crate::git_tools::{execute_git_action, execute_git_worktree};
use crate::web_tools::{execute_fetch_url, execute_search_journal, execute_web_search};
use crate::studio_tools::{
    execute_motion_generate, execute_motion_revise, execute_motion_status,
    execute_motion_upscale, execute_studio_clip_edit, execute_studio_desktop_focus,
    execute_studio_edit_project, execute_studio_inspect_project, execute_studio_list_projects,
};
use crate::selfdev_tools::{execute_selfdev_review, execute_synthesize_skill};
use crate::cli_bridge_tools::execute_cli_bridge;
use crate::browser_tools::{
    execute_capture_tab_fullpage_pdf, execute_chrome_extension_status, execute_close_chrome_profile,
    execute_close_chrome_window, execute_control_browser_macro_run, execute_control_browser_macro_save,
    execute_control_browser_tab, execute_control_chrome_vision, execute_extract_page_content_markdown,
    execute_get_active_browser_tabs, execute_get_browser_console_logs, execute_get_browser_network_logs,
    execute_launch_chrome_profile, execute_list_chrome_extensions, execute_list_chrome_profiles,
    execute_list_running_chrome, execute_manage_browser_cookies_storage, execute_manage_chrome_bookmarks,
    execute_manage_chrome_downloads, execute_manage_chrome_history, execute_playwright_screenshot,
    execute_screenshot, execute_set_browser_emulation, execute_set_network_conditions,
    execute_stop_browser_runtime, execute_vision_to_code,
};
use crate::skill_tools::{execute_get_skills, execute_switch_mode, execute_use_skill};
use crate::lifecycle_tools::{execute_control_superagent_tray, execute_manage_core};
pub(crate) use crate::provider::ToolCallAccum;
pub use crate::turn_journal::{broadcast_event_json, replay_frames, subscribe_events, unsubscribe_events};
pub(crate) use crate::rune_natives::*;
pub(crate) use crate::misc_tools::{
    execute_get_muse_direct_chat_readiness, execute_get_remote_service_status,
    execute_no_browser_control,
};
pub(crate) use crate::proc_helpers::execute_free_port;
pub(crate) use crate::http_schedule::execute_schedule;
use crate::history_tools::{
    execute_inspect_session, execute_load_pinned_session, execute_search_history,
    execute_search_pinned_knowledge,
};
use crate::subagent_tools::{
    execute_define_subagent, execute_invoke_subagent, execute_manage_subagents, execute_send_message,
};
use crate::lan_tools::{
    execute_android_cli, execute_lan_support, execute_request_parent_approval, execute_transfer_ssh_file,
};
use crate::mcp_tools::{execute_call_mcp_tool, execute_list_mcp_tools, execute_manage_mcp};
use crate::bg_tools::{
    execute_inspect_background_log, execute_kill_background_process,
    execute_kill_process, execute_manage_background, execute_read_tool_archive, execute_run_background, execute_view_background_processes,
};
use crate::shared_tools::{
    execute_generate_lock_report, execute_get_lock_stats, execute_present_plan,
    execute_read_shared_memory, execute_resolve_lock_conflict, execute_save_shared_memory,
    execute_unlock_file,
};
use crate::plugin_tools::{
    execute_plugin_diff, execute_plugin_enable, execute_plugin_scaffold, execute_plugin_test,
    execute_plugin_validate,
};
use crate::tool_schemas::{
    describe_tools_text, tool_discovery_text,
};
use crate::file_tools::{
    execute_apply_patch, execute_glob, execute_grep, execute_list_directory, execute_multi_replace_file_content,
    execute_read_file, execute_replace_file_content, execute_ripgrep_search, execute_run_command,
    execute_write_file,
};
use crate::browser_tools::{
    execute_browser_runtime_status, execute_control_chrome_cdp, execute_request_human_takeover,
    execute_return_to_agent, execute_takeover_status,
};
use crate::pdf_tools::{
    execute_pdf_edit, execute_pdf_edit_vector_exact, execute_pdf_extract, execute_pdf_inspect,
    execute_pdf_ocr, execute_pdf_ocr_searchable, execute_pdf_redact_raster, execute_pdf_render,
    execute_pdf_sign, execute_pdf_split, execute_pdf_verify, execute_pdf_verify_signature,
};
use crate::remember_tools::execute_remember_tool;
pub(crate) use crate::team_tools::team_coordination_enabled;
use crate::team_tools::{
    execute_team_close, execute_team_create, execute_team_goal, execute_team_inbox,
    execute_team_leave, execute_team_message, execute_team_pause, execute_team_resume,
    execute_team_status, execute_team_task,
};
use crate::service_tools::execute_manage_services;
use crate::desktop_tools::execute_desktop_ui;
use crate::media_tools::{
    execute_media_batch, execute_media_capabilities, execute_media_convert,
    execute_media_inspect, execute_media_plan, execute_media_transform,
};
use crate::document_tools::{
    execute_office_cli, execute_read_document,
};
use crate::process_tools::{
    execute_find_process, execute_inspect_port,
};
use crate::prompt_capability::STUDIO_TOOLSET_NAMES;

/// Plugin event hooks wrap the executor: `pre_tool` may deny or patch, and
/// `post_tool` observes the outcome. Neither can break the turn.
pub(crate) fn execute_tool(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let mut effective = args.clone();
    let context = serde_json::json!({
        "toolName": tc.name,
        "args": args,
        "cwd": req.workspace,
    });
    if let Some(decision) = crate::plugin_host::run_event_decision(&req.workspace, "pre_tool", &context) {
        if decision.denied {
            return (
                format!(
                    "Error: Tool \"{}\" was blocked by plugin \"{}\": {}",
                    tc.name,
                    decision.plugin_id.clone().unwrap_or_else(|| "unknown".to_string()),
                    decision.reason.clone().unwrap_or_else(|| "denied".to_string())
                ),
                true,
            );
        }
        if let Some(patch) = decision.patch {
            if let (Some(target), Some(patch_obj)) = (effective.as_object_mut(), patch.as_object()) {
                for (key, value) in patch_obj {
                    target.insert(key.clone(), value.clone());
                }
            }
        }
    }
    let (result, is_error) = execute_tool_inner(req, tc, &effective, description);
    crate::plugin_host::run_event(
        &req.workspace,
        "post_tool",
        &serde_json::json!({
            "toolName": tc.name,
            "args": args,
            "result": result,
            "cwd": req.workspace,
        }),
    );
    (result, is_error)
}

fn execute_tool_inner(req: &TurnRequest, tc: &ToolCallAccum, args: &Value, description: &str) -> (String, bool) {
    // Short-name aliases registered by TS systemTools/fileEditTools/
    // shellTools delegate to the canonical slice tools.
    let effective_name: &str = match tc.name.as_str() {
        "read" => "read_file",
        "write" | "write_to_file" => "write_file",
        "edit" => "replace_file_content",
        "bash" => "run_command",
        other => other,
    };
    let mut args_owned: Value = args.clone();
    if tc.name == "write_to_file" {
        let files_present = args
            .get("files")
            .and_then(|v| v.as_array())
            .map(|a| !a.is_empty())
            .unwrap_or(false);
        let singular = args.get("filePath").and_then(|v| v.as_str()).is_some()
            && args.get("content").and_then(|v| v.as_str()).is_some();
        if !files_present && !singular {
            return (
                "Error: Single-file write is disabled in both single and multi modes. Always pass files as an array, including for one file: { files: [{ filePath, content, overwrite? }] }."
                    .to_string(),
                true,
            );
        }
        if let Some(files) = args.get("files").and_then(|v| v.as_array()) {
            if files.len() > 50 {
                return (
                    "Error: write_to_file accepts at most 50 files per batch.".to_string(),
                    true,
                );
            }
        }
    }
    if tc.name == "edit" {
        fn rename_edit_keys(obj: &mut serde_json::Map<String, Value>) {
            if let Some(v) = obj.remove("oldString") {
                obj.entry("targetContent".to_string()).or_insert(v);
            }
            if let Some(v) = obj.remove("newString") {
                obj.entry("replacementContent".to_string()).or_insert(v);
            }
        }
        if let Some(obj) = args_owned.as_object_mut() {
            rename_edit_keys(obj);
        }
        if let Some(edits) = args_owned.get_mut("edits").and_then(|v| v.as_array_mut()) {
            for item in edits.iter_mut() {
                if let Some(obj) = item.as_object_mut() {
                    rename_edit_keys(obj);
                }
            }
        }
    }
    let args = &args_owned;
    let get_str = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    if let Some(sub) = &req.subagent {
        if !sub
            .allowed_tools
            .iter()
            .any(|t| t == &tc.name || t == effective_name)
        {
            return (
                format!(
                    "Error: Tool '{}' is not available to subagent role '{}'",
                    tc.name, sub.role
                ),
                true,
            );
        }
    }
    if req.agent_profile == "studio" {
        if !STUDIO_TOOLSET_NAMES.contains(&effective_name)
            && !STUDIO_TOOLSET_NAMES.contains(&tc.name.as_str())
        {
            return (
                format!(
                    "Error: Tool '{}' is not available to the Studio agent profile",
                    tc.name
                ),
                true,
            );
        }
    }
    // TS enforceModeToolPolicy (permissions.ts): only 'ask' restricts, and
    // only the READ_ONLY_MODE_TOOLS set may run. Slice equivalents:
    // read_file == TS read; git_action read-only subactions; switch_mode
    // stays callable so the model can leave ask mode (switchNotice).
    {
        let ask_mode = state()
            .lock()
            .map(|g| {
                g.session_modes
                    .iter()
                    .find(|(sid, _)| sid == &req.session_id)
                    .map(|(_, m)| m.clone())
            })
            .unwrap_or(None)
            == Some("ask".to_string());
        if ask_mode && req.agent_profile != "studio" {
            const READ_ONLY_MODE_TOOLS: &[&str] = &[
                "read",
                "ripgrep_search",
                "glob",
                "grep",
                "list_tools",
                "describe_tool",
                "get_skills",
                "use_skill",
                "ask_question",
                "inspect_port",
                "find_process",
                "inspect_session",
                "search_history",
                "search_pinned_knowledge",
                "load_pinned_session",
                "remember_recall",
                "remember_recall_multi_hop",
                "remember_list",
                "remember_get",
                "remember_stats",
                "remember_audit",
                "remember_doctor",
                "git_status",
                "git_diff",
                "git_log",
                "git_show",
                "git_worktree",
            ];
            let git_readonly = effective_name == "git_action"
                && ["status", "diff", "log", "show"].contains(
                    &args.get("action").and_then(|v| v.as_str()).unwrap_or(""),
                );
            let allowed = READ_ONLY_MODE_TOOLS.contains(&tc.name.as_str())
                || effective_name == "read_file"
                || tc.name == "switch_mode"
                || git_readonly;
            if !allowed {
                return (
                    format!(
                        "Error: Tool \"{}\" is blocked because the agent is in 'ask' mode (read-only). Switch mode first with switch_mode, or ask the user to approve the change.",
                        tc.name
                    ),
                    true,
                );
            }
        }
    }
    if let Some(blocked_root) = crate::policy::blocked_yolo_tool_call(args, &req.workspace) {
        return (
            format!("Access denied by YOLO blocklist: {blocked_root}"),
            true,
        );
    }
    match effective_name {
        "run_command" => execute_run_command(req, tc, args, description),
        "read_file" => execute_read_file(req, tc, args, description),
        "write_file" => execute_write_file(req, tc, args, description),
        "ripgrep_search" => execute_ripgrep_search(req, tc, args, description),
        "grep" => execute_grep(req, tc, args, description),
        "list_directory" => execute_list_directory(req, tc, args, description),
        "git_action" => execute_git_action(req, tc, args, description),
        "git_worktree" => execute_git_worktree(req, tc, args, description),
        "schedule" => execute_schedule(req, args),
        "replace_file_content" => execute_replace_file_content(req, tc, args, description),
        "multi_replace_file_content" => execute_multi_replace_file_content(req, tc, args, description),
        "apply_patch" => execute_apply_patch(req, tc, args, description),
        "list_tools" => {
            let mut query = get_str("query");
            for alias in ["q", "filter", "keyword"] {
                if query.is_empty() {
                    query = get_str(alias);
                }
            }
            let intent = get_str("intent");
            let limit = args.get("limit").and_then(|v| v.as_f64());
            let mut text =
                tool_discovery_text(&query, &intent, limit, team_coordination_enabled());
            let plugin_tools: Vec<String> = crate::plugin_host::tool_schemas(&req.workspace, req.subagent.is_some())
                .iter()
                .filter_map(|s| {
                    s.pointer("/function/name")
                        .and_then(|v| v.as_str())
                        .map(|n| n.to_string())
                })
                .collect();
            if !plugin_tools.is_empty() {
                text.push_str(&format!(
                    "\n\nPlugin-contributed tools (workspace plugins): {}",
                    plugin_tools.join(", ")
                ));
            }
            (text, false)
        }
        "describe_tool" => {
            let mut names: Vec<String> = Vec::new();
            for key in ["names", "tools"] {
                match args.get(key) {
                    Some(Value::Array(items)) => {
                        for item in items {
                            if let Some(name) = item.as_str() {
                                names.push(name.to_string());
                            }
                        }
                    }
                    Some(Value::String(name)) => names.push(name.clone()),
                    _ => {}
                }
            }
            if names.is_empty() {
                for key in ["tool", "name"] {
                    if let Some(name) = args.get(key).and_then(|v| v.as_str()) {
                        names.push(name.to_string());
                    }
                }
            }
            if names.is_empty() {
                return ("Error: describe_tool requires names:[...]".to_string(), true);
            }
            let mut text = describe_tools_text(&names, team_coordination_enabled());
            for name in &names {
                if let Some(entry) = crate::plugin_host::find_tool(&req.workspace, name) {
                    text.push_str(&format!(
                        "\n\n{}\n{}",
                        serde_json::json!({"type": "function", "function": {
                            "name": entry.tool.name,
                            "description": entry.tool.description,
                            "parameters": entry.tool.parameters,
                        }}),
                        format!("[plugin:{}] runtime={}", entry.plugin_id, if entry.tool.run.exec.is_some() { "exec" } else { "import" })
                    ));
                }
            }
            (text, false)
        }
        "glob" => execute_glob(req, tc, args, description),
        "define_subagent" => execute_define_subagent(args),
        "invoke_subagent" => execute_invoke_subagent(req, args),
        "manage_subagents" => execute_manage_subagents(req, args),
        "send_message" => execute_send_message(req, args),
                "inspect_session" => execute_inspect_session(req, args),
        "list_mcp_tools" => execute_list_mcp_tools(args),
        "call_mcp_tool" => execute_call_mcp_tool(req, tc, args, description),
        "search_history" => execute_search_history(req, args),
        "search_pinned_knowledge" => execute_search_pinned_knowledge(req, args),
        "load_pinned_session" => execute_load_pinned_session(args),
        "get_skills" => execute_get_skills(req, args),
        "use_skill" => execute_use_skill(req, args),
        "switch_mode" => execute_switch_mode(req, args),
        "web_search" => execute_web_search(args),
                "search_journal" => execute_search_journal(req, args),
        "manage_mcp" => execute_manage_mcp(req, args),
        "control_superagent_tray" => execute_control_superagent_tray(args),
        "playwright_screenshot" => execute_playwright_screenshot(req, tc, args, description),
        "list_running_chrome" => execute_list_running_chrome(),
        "close_chrome_profile" => execute_close_chrome_profile(req, tc, args, description),
        "close_chrome_window" => execute_close_chrome_window(args),
        "list_chrome_profiles" => execute_list_chrome_profiles(args),
        "launch_chrome_profile" => execute_launch_chrome_profile(req, tc, args, description),
        "fetch_url" => execute_fetch_url(args),
        "run_background_process" => execute_run_background(req, tc, args, description),
        "inspect_background_log" => execute_inspect_background_log(req, args),
        "kill_process" => execute_kill_process(req, tc, args, description),
        "inspect_port" => execute_inspect_port(args),
        "free_port" => execute_free_port(req, tc, args, description),
        "find_process" => execute_find_process(args),
        "manage_background_process" => execute_manage_background(req, args),
        "read_tool_archive" => execute_read_tool_archive(req, args),
        "present_plan" => execute_present_plan(req, args),
        "save_shared_memory" => execute_save_shared_memory(req, args),
        "read_shared_memory" => execute_read_shared_memory(req, args),
        "unlock_file" => execute_unlock_file(req, args),
        "get_lock_stats" => execute_get_lock_stats(req),
        "resolve_lock_conflict" => execute_resolve_lock_conflict(req, args),
        "generate_lock_report" => execute_generate_lock_report(req, args),
        "team_create" => execute_team_create(req, args),
        "team_goal" => execute_team_goal(req, args),
        "team_task" => execute_team_task(req, args),
        "team_status" => execute_team_status(req, args),
        "team_message" => execute_team_message(req, args),
        "team_inbox" => execute_team_inbox(req, args),
        "team_leave" => execute_team_leave(req, args),
        "team_close" => execute_team_close(req, args),
        "team_pause" => execute_team_pause(req, args),
        "team_resume" => execute_team_resume(req, args),
        "team_start" => execute_team_resume(req, args),
        name if name.starts_with("remember_") => execute_remember_tool(req, name, args),
        "kill_background_process" => execute_kill_background_process(args),
        "view_background_processes" => execute_view_background_processes(args),
        "get_remote_service_status" => execute_get_remote_service_status(args),
        "get_muse_direct_chat_readiness" => execute_get_muse_direct_chat_readiness(args),
        "plugin_scaffold" => execute_plugin_scaffold(req, tc, args, description),
        "plugin_validate" => execute_plugin_validate(req, args),
        "plugin_test" => execute_plugin_test(req, tc, args, description),
        "plugin_diff" => execute_plugin_diff(req, args),
        "plugin_enable" => execute_plugin_enable(req, tc, args, description),
        "plugin_status" => (
            crate::plugin_tools::pl_pretty_json(&crate::plugin_host::status_text(&req.workspace)),
            false,
        ),
        "request_human_takeover" => execute_request_human_takeover(args),
        "takeover_status" => execute_takeover_status(args),
        "return_to_agent" => execute_return_to_agent(args),
        "list_chrome_extensions" => execute_list_chrome_extensions(args),
        "manage_chrome_downloads" => execute_manage_chrome_downloads(),
        "manage_chrome_history" => execute_manage_chrome_history(args),
        "run_headless_browser" => execute_no_browser_control(),
        "simulate_virtual_cursor" => execute_no_browser_control(),
        "control_isolated_cdp" => execute_no_browser_control(),
        "control_browser_tab" => execute_control_browser_tab(),
        "control_browser_macro_save" => execute_control_browser_macro_save(args),
        "control_browser_macro_run" => execute_control_browser_macro_run(args),
        "lan_support" => execute_lan_support(args),
        "request_parent_approval" => execute_request_parent_approval(),
        "transfer_ssh_file" => execute_transfer_ssh_file(req, args),
        "manage_core" => execute_manage_core(args),
        "android_cli" => execute_android_cli(req, args),
        "manage_services" => execute_manage_services(args),
        "control_chrome_vision" => execute_control_chrome_vision(args),
        "vision_to_code" => execute_vision_to_code(req, args),
        "screenshot" => execute_screenshot(req),
        "motion_generate" => execute_motion_generate(req, args),
        "studio_generate" => execute_motion_generate(req, args),
        "motion_revise" => execute_motion_revise(req, args),
        "studio_revise" => execute_motion_revise(req, args),
        "motion_status" => execute_motion_status(req, args, false),
        "studio_status" => execute_motion_status(req, args, true),
        "motion_upscale" => execute_motion_upscale(req, args, false),
        "studio_upscale" => execute_motion_upscale(req, args, true),
        "studio_list_projects" => execute_studio_list_projects(req),
        "studio_inspect_project" => execute_studio_inspect_project(req, args),
        "studio_edit_project" => execute_studio_edit_project(req, args),
        "studio_clip_edit" => execute_studio_clip_edit(req, args),
        "studio_desktop_focus" => execute_studio_desktop_focus(req, args),
        "cli_bridge" => execute_cli_bridge(req, args),
        "desktop_ui" => execute_desktop_ui(req, args),
        "browser_runtime_status" => execute_browser_runtime_status(args),
        "control_chrome_cdp" => execute_control_chrome_cdp(req, tc, args, description),
        "read_document" => execute_read_document(req, tc, args, description),
        "office_cli" => execute_office_cli(req, tc, args, description),
        "pdf_inspect" => execute_pdf_inspect(req, args),
        "pdf_extract" => execute_pdf_extract(req, args),
        "pdf_verify" => execute_pdf_verify(req, args),
        "pdf_render" => execute_pdf_render(req, tc, args, description),
        "pdf_ocr" => execute_pdf_ocr(req, tc, args, description),
        "pdf_redact_raster" => execute_pdf_redact_raster(req, tc, args, description),
        "pdf_sign" => execute_pdf_sign(req, tc, args, description),
        "pdf_verify_signature" => execute_pdf_verify_signature(req, args),
        "pdf_edit_vector_exact" => execute_pdf_edit_vector_exact(req, tc, args, description),
        "pdf_ocr_searchable" => execute_pdf_ocr_searchable(req, tc, args, description),
        "get_active_browser_tabs" => execute_get_active_browser_tabs(),
        "chrome_extension_status" => execute_chrome_extension_status(),
        "manage_chrome_bookmarks" => execute_manage_chrome_bookmarks(args),
        "stop_browser_runtime" => execute_stop_browser_runtime(req, tc, args, description),
        "extract_page_content_markdown" => execute_extract_page_content_markdown(),
        "capture_tab_fullpage_pdf" => execute_capture_tab_fullpage_pdf(),
        "manage_browser_cookies_storage" => execute_manage_browser_cookies_storage(),
        "set_browser_emulation" => execute_set_browser_emulation(),
        "set_network_conditions" => execute_set_network_conditions(),
        "get_browser_console_logs" => execute_get_browser_console_logs(),
        "get_browser_network_logs" => execute_get_browser_network_logs(),
        "pdf_edit" => execute_pdf_edit(req, tc, args, description),
        "pdf_split" => execute_pdf_split(req, tc, args, description),
        "media_inspect" => execute_media_inspect(req, args),
        "media_capabilities" => execute_media_capabilities(),
        "media_plan" => execute_media_plan(req, args),
        "media_transform" => execute_media_transform(req, tc, args, description),
        "media_convert" => execute_media_convert(req, tc, args, description),
        "media_batch" => execute_media_batch(req, tc, args, description),
        "selfdev_review" => execute_selfdev_review(req, args),
        "synthesize_skill" => execute_synthesize_skill(req, args),
        "ask_question" => {
            let question = get_str("question");
            let options: Vec<String> = args
                .get("options")
                .and_then(|v| v.as_array())
                .map(|items| {
                    items
                        .iter()
                        .map(|v| match v {
                            Value::String(s) => s.clone(),
                            Value::Object(obj) => ["label", "name", "command", "title", "value"]
                                .iter()
                                .find_map(|key| obj.get(*key).and_then(|x| x.as_str()))
                                .map(|s| s.to_string())
                                .unwrap_or_else(|| v.to_string()),
                            other => other.to_string(),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let is_multi_select = args
                .get("isMultiSelect")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let input_type = args.get("type").and_then(|v| v.as_str());
            match request_question(
                &req.session_id,
                &req.workspace,
                &question,
                &options,
                is_multi_select,
                input_type,
            ) {
                Some(answer) => (answer, false),
                None => ("Question expired or was dismissed".to_string(), true),
            }
        }
        other => match crate::plugin_host::execute_tool(req, other, args) {
            Some(outcome) => outcome,
            None => (format!("Unknown tool '{other}' in Rune slice"), true),
        },
    }
}
