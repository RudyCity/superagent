---
name: Superagent MCP Instance Tracking
description: Guide for inspecting, reading, and managing Superagent instances, feature worktrees, live execution logs, and completion reports via Model Context Protocol (MCP).
when_to_use: when interacting with Superagent via MCP tools or resources to inspect running instances, view live logs, read arbitrary files in an instance worktree, or manage worktrees.
version: 1.1.0
---

# Superagent MCP Instance Tracking

## Overview

Superagent provides a complete 3-pillar (Tools, Resources, Prompts) Model Context Protocol (MCP) server that enables external clients (such as Antigravity, Claude Code, t-line desktop client, or custom automation scripts) to inspect, monitor, and interact with the 3-tier multi-agent hierarchy (Master Agent -> Superagent -> Subagent).

Each feature-level Superagent operates within an isolated Git feature worktree (located under .worktrees/<branch> or registered in ~/.superagent-r/worktree-registry.json).

This skill outlines how MCP clients can discover instances, resolve worktrees, view live execution logs, read files inside a worktree, and monitor completion reports.

---

## 1. Instance Discovery

Before inspecting an instance's worktree, logs, or reports, an MCP client can discover active instances and their worktree locations using either tools or resources.

### MCP Tools for Discovery

1. superagent_list_active
   - Lists all currently running Superagents, Subagents, and background processes.
   - Output includes: instance ID, agent role, git branch, current status, and assigned task prompt.
   - Example call:
     ```json
     {
       "includeCompleted": true
     }
     ```

2. superagent_manage_worktrees
   - Action "list" returns all registered Git feature worktrees.
   - Output includes: instance ID, role, branch name, status, and absolute worktreePath on disk.
   - Example call:
     ```json
     {
       "action": "list"
     }
     ```

### MCP Resources for Discovery

1. superagent://status/live
   - Returns a real-time JSON payload containing:
     - masterAgent: running state and token analytics
     - superagents: active instances array (ID, role, branch, status, task)
     - subagents: ephemeral child agents
     - backgroundTasks: running processes and PIDs

2. superagent://workspace/info
   - Returns a JSON payload containing the root workspace path, active Git branch, and list of registered feature worktrees with paths.

---

## 2. Reading Status, Execution Logs, and Reports

### Tool: superagent_get_status
Retrieves detailed instance progress, status, prompt, and completion report:
```json
{
  "superagentIds": ["abc1234"]
}
```

### Tool: superagent_get_logs
Streams or retrieves recent execution logs (including thinking logs and command output) for a given instance ID:
```json
{
  "id": "abc1234",
  "limit": 100
}
```

### Tool: superagent_manage
Provides lifecycle management actions:
- action: "status": Summarizes instance states.
- action: "logs": Retrieves all recorded logs for specified superagentIds.
- action: "report": Fetches the final completion summary and deliverables.
- action: "violations": Checks if the instance violated worktree isolation or tier constraints.
- action: "kill": Terminates a running instance.
- action: "retry_failed": Restarts a failed Superagent from its existing worktree.

---

## 3. Reading Arbitrary Files inside Instance Worktrees

### Tool: superagent_read_file
To inspect files inside an instance's isolated worktree (such as generated code, diffs, or custom artifacts), pass the worktree path in the cwd parameter:
```json
{
  "filePath": "src/services/auth.ts",
  "cwd": "D:/projects/my-app/.worktrees/feature-auth",
  "startLine": 1,
  "endLine": 100
}
```

---

## 4. End-to-End Client Workflow Recipes

### Recipe 1: Monitoring a Spawned Superagent
1. Spawn the Superagent using superagent_invoke:
   ```json
   {
     "role": "auth-developer",
     "task": "Implement OAuth2 login with Google and GitHub",
     "branch": "feature-oauth"
   }
   ```
2. Note the returned superagentId or inspect active instances via superagent_list_active.
3. Periodically inspect progress by calling superagent_get_status:
   ```json
   {
     "superagentIds": ["<id>"]
   }
   ```
4. Check real-time command output or thinking by calling superagent_get_logs:
   ```json
   {
     "id": "<id>",
     "limit": 50
   }
   ```
5. Once completed, inspect the final report with superagent_manage (action: "report"), and merge changes into the main workspace via superagent_merge.

### Recipe 2: Intervening or Sending Feedback to a Superagent
If a running or paused Superagent requires updated guidance:
1. Call superagent_send_message:
   ```json
   {
     "superagentId": "<id>",
     "message": "Please also add unit tests for the token refresh logic.",
     "wait": true
   }
   ```
2. If the Superagent was paused, call superagent_resume:
   ```json
   {
     "superagentId": "<id>",
     "message": "Resume work and verify with bun test."
   }
   ```
