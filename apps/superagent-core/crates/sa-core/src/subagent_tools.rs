// Subagent management family: define/invoke/manage/send_message with
// nested prompt assembly and live-record broadcasts.
use std::sync::{mpsc, Arc, Mutex};
use serde_json::Value;

use crate::host::{
    broadcast_event_json, now_ms_i64, rand_hex, run_provider_turn_inner, session_team_binding,
    state,
    SubContext, SubRecord, SubTypeDef, TurnRequest,
};
use crate::prompt_capability::{capability_line_for_tools, replace_capability_line};
use crate::team_tools::{open_team_db, team_build_snapshot, team_get_swept};
use crate::tool_schemas::{normalize_sub_role, resolve_sub_role, role_allowed_tools};

pub(crate) fn broadcast_subagents_for(parent_session: &str, workspace: &str) {
    let list: Vec<Value> = {
        let guard = state().lock().unwrap();
        guard
            .sub_records
            .iter()
            .filter(|r| r.parent_session == parent_session)
            .map(|r| {
                serde_json::json!({
                    "id": r.id,
                    "name": r.type_name,
                    "role": r.role,
                    "status": r.status,
                })
            })
            .collect()
    };
    broadcast_event_json(
        &serde_json::json!({
            "type": "subagents_update",
            "subagents": list,
            "sessionId": parent_session,
            "workspace": workspace,
        })
        .to_string(),
    );
}

pub(crate) fn finish_sub_record(parent_session: &str, workspace: &str, id: &str, status: &str, result: Option<String>) {
    {
        let mut guard = state().lock().unwrap();
        if let Some(rec) = guard
            .sub_records
            .iter_mut()
            .find(|r| r.id == id && r.parent_session == parent_session)
        {
            rec.status = status.to_string();
            rec.result = result;
        }
    }
    broadcast_subagents_for(parent_session, workspace);
}

pub(crate) fn execute_define_subagent(args: &Value) -> (String, bool) {
    let get = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let name = get("name");
    let description = get("description");
    let system_prompt = get("systemPrompt");
    if name.is_empty() || description.is_empty() || system_prompt.is_empty() {
        return (
            "Error: define_subagent requires name, description, and systemPrompt".to_string(),
            true,
        );
    }
    let role = resolve_sub_role(
        &name,
        &get("toolset"),
        &get("baseType"),
        args.get("enableWriteTools").and_then(|v| v.as_bool()).unwrap_or(false),
    );
    let def = SubTypeDef {
        name: name.clone(),
        description,
        system_prompt,
        role,
    };
    let mut guard = state().lock().unwrap();
    if let Some(existing) = guard.sub_types.iter_mut().find(|d| d.name == name) {
        *existing = def;
    } else {
        guard.sub_types.push(def);
    }
    (format!("Subagent type \"{name}\" defined successfully."), false)
}

const SUBAGENT_DECISION_RIGHTS_RULE: &str = "# DECISION RIGHTS\n- SUBAGENT: Execute only the assigned atomic objective and file scope. Return evidence, risks, and proposed follow-up work to the parent.\n- SUBAGENT: Do not redefine the plan, reprioritize work, make cross-worktree decisions, or recursively delegate. Escalate scope gaps instead.";

const TEAM_CONTRACT_RULE: &str = "# TEAM CONTRACT\n- GOAL_AUTHORITY: Team goal is READ-ONLY for workers. Only the lead amends it. If the goal is ambiguous or contradicted by evidence, report a blocker; never reinterpret it.\n- TASK_SCOPE: Work ONLY the task assigned to you or one you explicitly claimed. Files outside that task's fileScope are BLOCKED. Report needed edits outside scope to the lead.\n- CLAIM_DISCIPLINE: claim -> renew lease on every progress update -> release on finish or abandon. An expired lease returns the task to pending; a double claim is a lost race, re-read the board instead of retrying blindly.\n- DEPENDENCY_GATE: Never start a task whose dependsOn entries are not done. If a dependency looks wrong, block and escalate.\n- REPORTING: Progress via team_task(update) with file:line evidence. Blockers via team_message(kind:\"blocker\"). Silent stalling is a violation.\n- HANDOFF: Before exit, write status, evidence, next step, and release claims. Ephemeral workers MUST team_leave.\n- NO_TIER_INFLATION: You cannot create teams, add members, reassign tasks, redefine goals, merge other members' work, or spawn peers.";

const PARENT_APPROVAL_RULE: &str = "# PARENT APPROVAL (request_parent_approval)\n- BLOCKED_BY_SCOPE_OR_TOOLSET:\n  if call denied by delegated fileScope OR needed tool missing from your toolset:\n    CALL request_parent_approval() ONCE per distinct need. Do not retry the blocked call blindly first.\n- ARGS: reason (why; audit) + requestedPaths (exact paths/patterns) + requestedTools (exact names, e.g. \"run_command\") + requestedShellPatterns (exact command prefixes, e.g. \"nvidia-smi --query-gpu\", \"git ls-files\") + riskTier (\"read\"|\"shell\"|\"write\") — declare HONESTLY.\n- NEVER_REQUEST: paths outside workspace | .env/secret files | model-config files | root-recursive \"**\" wildcards | shell metacharacters ($(), backticks, \";\", \"|\", \">\", -enc).\n- LIMIT: MAX 3 requests per subagent. Identical repeats deduped. decision \"denied\"/\"timeout\" = NOT granted: report the block in final report. No spam. No gate workaround.\n- AFTER_APPROVED: grants cover ONLY listed grantedPaths/grantedTools/grantedShellPatterns, this session only. Retry YOUR original call yourself — approval never auto-retries it.";

const SUBAGENT_REPORT_BASE: &str = "# REPORT\nSUBAGENT REPORT\n- Goal: [goal]\n- Team: [team id + task id, or \"none\"]\n- Conclusion: [concise completion summary: goal achieved, key results, next steps]\n- Actions: [actions]\n- Evidence: cite file:line for every finding or claim.\n- Blockers: [open blockers, or \"none\"]\n- Handoff: [what the next agent must know, or \"none\"]\n- Confidence: [High/Medium/Low]\n- Status: [Completed/Blocked/Next]\n- Memory candidates: end the report with exactly one final line: MEMORY_CANDIDATES [{\"content\":\"<durable fact>\",\"scope\":\"project\",\"confidence\":0.0-1.0,\"evidence\":\"<file:line | tool output>\"}] — or MEMORY_CANDIDATES [] when nothing qualifies.\n- MEMORY_CANDIDATES rules: propose ONLY durable facts worth long-term memory (conventions, invariants, decisions, user preferences); never task progress or ephemeral state. evidence is REQUIRED per item (file:line or receipt); confidence must be honest (propose only >=0.7). Scope is one of \"global\" | \"project\" | \"team\". You are read-only for long-term memory: NEVER claim you saved memory — the parent validates evidence and persists accepted candidates.";

pub(crate) fn execute_invoke_subagent(
    req: &TurnRequest,
    args: &Value,
) -> (String, bool) {
    let get = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let mut type_name = get("typeName");
    if type_name.is_empty() {
        type_name = get("name");
    }
    let prompt = get("prompt");
    if type_name.is_empty() || prompt.trim().is_empty() {
        return (
            "Error: invoke_subagent requires typeName and prompt".to_string(),
            true,
        );
    }
    // TS getSubagentSystemPrompt: the built-in map wins for a known type name,
    // even if define_subagent registered a custom prompt under that name.
    let builtin_prompt = crate::subagent_prompts::prompt_for(&type_name);
    let is_builtin = builtin_prompt.is_some();
    let def: SubTypeDef = {
        let guard = state().lock().unwrap();
        match guard.sub_types.iter().find(|d| d.name == type_name).cloned() {
            Some(d) => d,
            None => {
                if let Some(prompt) = builtin_prompt {
                    SubTypeDef {
                        name: type_name.clone(),
                        description: String::new(),
                        system_prompt: prompt.to_string(),
                        role: normalize_sub_role(&type_name),
                    }
                } else {
                    let known = ["full"];
                    if known.contains(&type_name.as_str()) {
                        SubTypeDef {
                            name: type_name.clone(),
                            description: String::new(),
                            system_prompt: String::new(),
                            role: normalize_sub_role(&type_name),
                        }
                    } else {
                        return (
                            format!(
                                "Unknown subagent type '{type_name}'. Define it first with define_subagent."
                            ),
                            true,
                        );
                    }
                }
            }
        }
    };
    let role_prompt: String = match builtin_prompt {
        Some(prompt) => prompt.to_string(),
        None => def.system_prompt.clone(),
    };
    let role = def.role.clone();
    let mut allowed = role_allowed_tools(&role);
    // Plugin tools declared for the subagent tier reach delegated roles too.
    for schema in crate::plugin_host::tool_schemas(&req.workspace, true) {
        if let Some(name) = schema.pointer("/function/name").and_then(|v| v.as_str()) {
            if !allowed.iter().any(|a| a == name) {
                allowed.push(name.to_string());
            }
        }
    }
    let file_scope: Vec<String> = args
        .get("fileScope")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let running = {
        let guard = state().lock().unwrap();
        guard
            .sub_records
            .iter()
            .filter(|r| r.parent_session == req.session_id && r.status == "running")
            .count()
    };
    if running >= 4 {
        return ("Error: too many concurrent subagents (max 4)".to_string(), true);
    }
    let sub_id = format!("sub_{}", rand_hex(12));
    {
        let mut guard = state().lock().unwrap();
        guard.sub_records.push(SubRecord {
            id: sub_id.clone(),
            parent_session: req.session_id.clone(),
            type_name: type_name.clone(),
            role: role.clone(),
            status: "running".to_string(),
            result: None,
            inbox: Vec::new(),
            file_scope: file_scope.clone(),
        });
    }
    broadcast_subagents_for(&req.session_id, &req.workspace);

    let mut nested_system = req.system_prompt.clone();
    // Slice 88: per-role capability line instead of the inherited parent line.
    nested_system = replace_capability_line(
        &nested_system,
        &capability_line_for_tools(&allowed),
    );
    nested_system.push_str(&format!("\n\n# SUBAGENT ROLE: {role} ({type_name})"));
    if !role_prompt.is_empty() {
        nested_system.push_str(&format!("\n\n{}", role_prompt));
    }
    let has_shell_tools = allowed
        .iter()
        .any(|t| t == "run_command" || t == "bash" || t == "run_background_process");
    if !has_shell_tools {
        nested_system.push_str("\n\n⚠️ Terminal/shell execution DISABLED for this request. Do NOT use run_command or similar tools.");
    }
    if args.get("inheritContext").and_then(|v| v.as_bool()).unwrap_or(false) {
        nested_system.push_str(&format!(
            "\n\nPARENT CONTEXT SNAPSHOT:\nParent workspace: {}\nParent session: {}",
            req.workspace, req.session_id
        ));
    }
    if let Some(ctx) = args.get("context").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        nested_system.push_str(&format!("\n\n## Context\n{ctx}"));
    }
    if let Some(items) = args.get("acceptance").and_then(|v| v.as_array()) {
        if !items.is_empty() {
            nested_system.push_str("\n\n## Acceptance");
            for item in items {
                if let Some(s) = item.as_str() {
                    nested_system.push_str(&format!("\n- {s}"));
                }
            }
        }
    }
    if !file_scope.is_empty() {
        nested_system.push_str(&format!(
            "\n\nFILE SCOPE: You may only touch these paths: {}",
            file_scope.join(", ")
        ));
    }

    let parent_team = session_team_binding(&req.session_id);
    if is_builtin {
        // Built-in bodies already carry DECISION RIGHTS and the SUBAGENT
        // REPORT template; only the team contract and approval rule are added,
        // matching TS assembly.
        if parent_team.is_some() {
            nested_system.push_str("\n\n");
            nested_system.push_str(TEAM_CONTRACT_RULE);
        }
        nested_system.push_str("\n\n");
        nested_system.push_str(PARENT_APPROVAL_RULE);
    } else {
        if parent_team.is_some() {
            nested_system.push_str("\n\n");
            nested_system.push_str(TEAM_CONTRACT_RULE);
        } else {
            nested_system.push_str("\n\n");
            nested_system.push_str(SUBAGENT_DECISION_RIGHTS_RULE);
        }
        nested_system.push_str("\n\n");
        nested_system.push_str(PARENT_APPROVAL_RULE);
        nested_system.push_str("\n\n");
        nested_system.push_str(SUBAGENT_REPORT_BASE);
    }
    if let Some(tid) = &parent_team {
        if let Ok(conn) = open_team_db() {
            if let Some(state) = team_get_swept(&conn, tid, now_ms_i64()) {
                nested_system.push_str("\n\n");
                nested_system.push_str(&team_build_snapshot(&state, Some(&sub_id), None));
            }
        }
    }
    let nested_req = TurnRequest {
        session_id: req.session_id.clone(),
        workspace: req.workspace.clone(),
        client_mode: req.client_mode.clone(),
        agent_profile: String::new(),
        provider_base_url: req.provider_base_url.clone(),
        provider_api_key: req.provider_api_key.clone(),
        provider_model: req.provider_model.clone(),
        provider_type: req.provider_type.clone(),
        provider_error: req.provider_error.clone(),
        provider_headers: req.provider_headers.clone(),
        system_prompt: nested_system,
        model_limit: req.model_limit,
        working_limit: req.working_limit,
        subagent: Some(SubContext {
            name: type_name.clone(),
            role: role.clone(),
            allowed_tools: allowed,
            file_scope,
            instance_id: sub_id.clone(),
            team_id: parent_team.clone(),
        }),
    };
    let progress = Arc::new(Mutex::new(String::new()));
    let (tx, rx) = mpsc::channel::<Result<(String, String, String), String>>();
    {
        let progress2 = progress.clone();
        std::thread::spawn(move || {
            let mut on_event = |kind: &str, chunk: &str| {
                if kind == "text" {
                    progress2.lock().unwrap().push_str(chunk);
                }
            };
            let initial = vec![serde_json::json!({"role": "user", "content": prompt})];
            let res = run_provider_turn_inner(&nested_req, initial, Vec::new(), false, &mut on_event);
            let _ = tx.send(res);
        });
    }

    let wait = args.get("wait").and_then(|v| v.as_bool()).unwrap_or(false)
        || args.get("mode").and_then(|v| v.as_str()) == Some("inline");
    if !wait {
        let parent_session = req.session_id.clone();
        let parent_ws = req.workspace.clone();
        let rec_id = sub_id.clone();
        std::thread::spawn(move || match rx.recv() {
            Ok(Ok((text, _, _))) => {
                finish_sub_record(&parent_session, &parent_ws, &rec_id, "completed", Some(text))
            }
            Ok(Err(e)) => finish_sub_record(&parent_session, &parent_ws, &rec_id, "failed", Some(e)),
            Err(_) => finish_sub_record(&parent_session, &parent_ws, &rec_id, "failed", None),
        });
        return (format!("Subagent \"{type_name}\" spawned as {sub_id}."), false);
    }
    let timeout_ms: Option<u64> = args
        .get("timeoutMs")
        .and_then(|v| v.as_i64())
        .map(|v| v.clamp(30_000, 86_400_000) as u64);
    let recv_result = match timeout_ms {
        Some(ms) => rx.recv_timeout(std::time::Duration::from_millis(ms)),
        None => rx.recv().map_err(|_| mpsc::RecvTimeoutError::Disconnected),
    };
    match recv_result {
        Ok(Ok((text, _, _))) => {
            finish_sub_record(&req.session_id, &req.workspace, &sub_id, "completed", Some(text.clone()));
            if text.is_empty() {
                ("(subagent produced no output)".to_string(), true)
            } else {
                (text, false)
            }
        }
        Ok(Err(e)) => {
            finish_sub_record(&req.session_id, &req.workspace, &sub_id, "failed", Some(e.clone()));
            (format!("Subagent failed: {e}"), true)
        }
        Err(mpsc::RecvTimeoutError::Timeout) => {
            let partial = progress.lock().unwrap().clone();
            finish_sub_record(
                &req.session_id,
                &req.workspace,
                &sub_id,
                "failed",
                Some(partial.clone()),
            );
            (format!("Subagent timed out. Partial output:\n{partial}"), true)
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            finish_sub_record(&req.session_id, &req.workspace, &sub_id, "failed", None);
            ("Subagent thread disconnected".to_string(), true)
        }
    }
}

pub(crate) fn execute_manage_subagents(req: &TurnRequest, args: &Value) -> (String, bool) {
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let guard = state().lock().unwrap();
    let records: Vec<&SubRecord> = guard
        .sub_records
        .iter()
        .filter(|r| r.parent_session == req.session_id)
        .collect();
    match action.as_str() {
        "list" => {
            if records.is_empty() {
                ("(no subagents)".to_string(), false)
            } else {
                let lines: Vec<String> = records
                    .iter()
                    .map(|r| format!("- {} {} ({}) — {}", r.id, r.type_name, r.role, r.status))
                    .collect();
                (lines.join("\n"), false)
            }
        }
        "report" => {
            if records.is_empty() {
                ("(no subagents)".to_string(), false)
            } else {
                let lines: Vec<String> = records
                    .iter()
                    .map(|r| {
                        let snippet: String = r
                            .result
                            .clone()
                            .unwrap_or_default()
                            .chars()
                            .take(300)
                            .collect();
                        format!("- {} [{}]: {}", r.type_name, r.status, snippet)
                    })
                    .collect();
                (lines.join("\n"), false)
            }
        }
        _ => (format!("Error: unknown manage_subagents action '{action}'"), true),
    }
}

pub(crate) fn execute_send_message(req: &TurnRequest, args: &Value) -> (String, bool) {
    let get = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let mut target = get("subagentId");
    if target.is_empty() {
        target = get("name");
    }
    if target.is_empty() {
        target = get("typeName");
    }
    let message = get("message");
    if message.is_empty() {
        return ("Error: send_message requires a message".to_string(), true);
    }
    let mut guard = state().lock().unwrap();
    if let Some(rec) = guard
        .sub_records
        .iter_mut()
        .find(|r| r.parent_session == req.session_id && (r.id == target || r.type_name == target))
    {
        rec.inbox.push(message);
        let name = rec.type_name.clone();
        return (format!("Message queued for {name}."), false);
    }
    (format!("Error: subagent '{target}' not found"), true)
}
