//! `sa-core`: SuperAgent Core library (Rune script host + tool families).

#![recursion_limit = "1024"]

pub mod action_errors;
pub mod background_logs;
pub mod bg_tools;
pub mod browser_tools;
pub mod chrome_surface_prompt;
pub mod cli_bridge_tools;
pub mod compaction;
pub mod desktop_tools;
pub mod dispatch;
pub mod document_tools;
pub mod exec_helpers;
pub mod file_tools;
pub mod git_tools;
pub mod history_tools;
pub mod http_schedule;
pub mod host;
pub mod lan_tools;
pub mod lifecycle_tools;
pub mod media_tools;
pub mod mcp_tools;
pub mod misc_tools;
pub mod pdf_tools;
pub mod plugin_tools;
pub mod policy;
pub mod proc_helpers;
pub mod process_tools;
pub mod prompt_capability;
pub mod provider;
pub mod prompt_domain;
pub mod rmemory_tools;
pub mod rune_natives;
pub mod selfdev_tools;
pub mod service_tools;
pub mod shared_tools;
mod skill_tools;
pub mod studio_surface_prompt;
pub mod studio_tools;
pub mod subagent_tools;
pub mod subagent_prompts;
pub mod team_tools;
pub mod time_context;
pub mod tool_schemas;
pub mod turn_journal;
pub mod web_tools;
