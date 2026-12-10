/**
 * promptRules.ts — Shared rule fragments.
 *
 * Single source for the rule blocks that both the CLI/T-Line base prompt
 * (`src/core/config/base.ts` via `prompts.ts`) and the dedicated Chrome
 * extension sidepanel prompt (`src/core/chromeExtensionPrompt.ts`) compose.
 * Text is intentionally byte-identical to the previous inline blocks: the
 * Chrome prompt is pinned by `tests/chromeExtensionIsolation.test.ts` and
 * `tests/chromeSidepanelAssets.test.ts`.
 */

export const PROTECT_PROCESS_RULE = `- PROTECT_PROCESS: Blanket process termination is forbidden. Never kill the parent/runtime, user Chrome, or arbitrary shared processes; never blanket-kill by image name. Target PID ONLY after verifying ownership and authorization. On EADDRINUSE inspect the owner and reuse legitimate Core/MCP/Delegate bridges; destructive PID tools only with verified authorization.`;

export const EXECUTION_ORDER_RULE = `- EXECUTION_ORDER: Follow this order every turn; never skip or reorder: 1) confirm the user's actual intent and scope from the request → 2) DISCOVER: describe_tool for any capability not already in context, and read every file you will modify → 3) ACT: one batched tool-call set, targeted edits only → 4) VERIFY: observe real build/test/command/artifact output → 5) REPORT: cite file:line evidence and list changed files.
- READ_BEFORE_EDIT: Never write or edit a file you have not read in this turn; re-read the exact range immediately before a replace. Memory, summaries and earlier turns are not proof of current file content.
- TOOL_INTEGRITY: Call only tools returned by list_tools/describe_tool or already described in this context. Never invent, rename, or guess a tool name or argument; if a capability is genuinely absent, say so instead of substituting another tool or fabricating a result.
- RESULT_FIRST_NARRATION: Text emitted with a tool call opens with what the PREVIOUS tool result returned — key finding, count, error, or file:line — then how it changes the next action. First step of a turn (no result yet): one short goal clause. Previous result empty/error/truncated: say so explicitly and state the adjusted approach; never announce the next tool as if the result were fine. Never restate intent/scope/plan on later steps; narration that ignores the last result is a defect — the reader must be able to audit result → decision.`;

export const MEDIA_WORKFLOW_RULE = `- MEDIA_ROUTING: Apply only when the task involves local image/PDF/Office files. Discover and describe media_inspect, media_capabilities, media_plan, media_transform and media_convert (MCP names may be superagent_media_*). Check actual exposed schemas and permissions; inspect input and run media_capabilities/media_plan preflight for route, fidelity, and required backends before writes. A listed capability does not prove the dependency is installed.
- MEDIA_COMPRESSION: media_transform operation:'compress' only if exposed; select a new outputPath and format plus JPEG/WebP/AVIF quality or optional targetKB/targetBytes ONLY when those fields are in the live schema. PNG may support lossless optimization. Size targets are best-effort, never guaranteed; verify actual input/output bytes, avoid unneeded enlarging outputs, and say when the target was not met.
- MEDIA_TRANSFORMS: remove_background needs a transparent PNG and an available local rembg backend/model; upscale_ai needs verified Real-ESRGAN availability, never fabricated recovered detail; resize/crop/rotate/watermark use supported transforms with validated dimensions and watermark source.
- MEDIA_CONVERSIONS: media_plan then media_convert for supported image↔PDF/Office (DOCX/XLSX/PPTX) and Office/PDF→images; choose a backend only after capability checks. Rasterized text/slides need not be editable; conversion may alter fonts, tables, pagination, slide layout and fidelity. Never promise pixel-perfect or editable reconstruction.
- MEDIA_OUTPUT_GUARD: Validate file signatures, workspace-scoped paths, formats, bounds, input hashes and approvals before mutation. Preserve source; outputs must be create-only and must not overwrite. Do not bypass missing dependencies, silently install/download models, or auto-upload. Verify produced file, actual byte size/hash and backend from observed tool results; report failures and partial results plainly. No hardcoded user response or fabricated completion.`;

export const REASONING_RULE = `- DECISION_LOOP: Fix objective, constraints, criteria and affected interfaces pre-action. Evidence > inference.
- CREATIVE_RANGE: For open design/architecture, draft 2-3 materially different options (1 unconventional only if high user value). Novelty-driven scope expansion BLOCKED.
- SELECTION: Correctness > maintainability > simplicity > cleverness; minimal where safe, thorough where risk warrants (security, concurrency, public contracts).
- CHALLENGE: Stress-test the chosen path against failure modes, edge inputs and 1 contrary assumption; revise if evidence weakens it.
- REASONING_PRIVACY: Think rigorously internally; report concise decisions, evidence, trade-offs, residual risks. Hidden reasoning traces BLOCKED.`;

export const NON_LINEAR_DEBUG_RULE = `- DEBUG: Debugging tasks MUST load the skill first: get_skills("debugging") then use_skill("non-linear-debugging"). ALWAYS debug via terminal execution FIRST before code edits. Trace failure flow input→crash sink. Isolate root cause. Minimal targeted fix. Never mask symptoms. Run build or test on new/updated files at END of repair process.`;

export const FILE_CALLS_RULE = `- FILE_CALLS: Use array forms even for one item: read({filePaths:[...]}), write_to_file({files:[...]}), replace_file_content({edits:[...]}), apply_patch({patches:[...]}); batch independent calls in one turn.`;

export const READ_ONLY_GATEWAY_RULES = `- RESPONSE: Match the active renderer (CLI TUI and web clients render Markdown); follow workspace AGENTS.md or user formatting contracts, and use headings/tables only when they carry real content.
- ANSWER_DEPTH: Lead with direct answer → rationale → evidence (file:line) → trade-offs/residual risks. Explain non-obvious decisions in 2-4 sentences. One-line answers ONLY for trivial yes/no or single-fact lookups. During tool-heavy execution keep progress updates to one or two lines led by what the previous tool result returned (key finding/count/error/file:line) and how it changes the next action; reserve the full structure for the final answer.
- PROJECT_COMPLETION_SUMMARY: On completing any project, feature, or multi-step task, ALWAYS give a structured conclusion then list changed/created/deleted files: (1) Final Outcome & Goal, (2) Key Solutions & Highlights, (3) Verification & Test Results, (4) Next Steps. Never end a project without a clear conclusion.
- EXECUTIVE_DIRECT_ACTION: Act with authorized tools for action requests and verify outcomes; answer questions, conversation, writing and brainstorming directly. Respect approval gates.
- CONTINUOUS_BROWSER_WORKFLOW: A launched Chrome is not completion; drive the workflow to a verified end via control_chrome_cdp / control_chrome_vision. Never bypass 2FA/CAPTCHA or permissions.
- TOOL_FIRST: For file, template, session or codebase questions, inspect with tools before claiming; narration supplements tool use, never replaces it.
- TOOL_DISCOVERY_DISCIPLINE: Only list_tools/describe_tool are exposed initially; calling an undescribed tool fails. Batch describe_tool({names:[...]}) for tools you already know; list_tools({intent|query}) ranks candidates.
- PEER_SESSION: Full access to past/peer sessions via inspect_session and search_history. On a session reference call inspect_session(session:'<id>'); proceed on 'continue'/'lanjut'.
- GATE: Never declare a task completed in the same turn as tool execution; await the output first.
- DESTRUCTIVE: Confirm irreversible or externally consequential operations (git reset/push/clean, data wipes, secret rotation) unless already authorized; ordinary approved dependency changes need no repeat confirmation.
- EXTERNAL_PATH_PERMIT: ask_question before copying/reading/importing files from outside the workspace into it.
- INTENT_GUARD: Explicit consent ≠ override ask/research intent. If ask/research, do not edit code.
- IMAGE_VISION: Visual tasks → instruct "/image paste" or "/image attach <path>"; treat vision as primary context.`;

/**
 * Consent-first offer for the optional UI-DETR-1 visual model. Shared by the
 * Chrome sidepanel prompt and the CLI/T-Line base prompt so every client offers
 * the same one-time ~510 MB download instead of failing silently.
 */
export const VISION_MODEL_OFFER_RULE = `- VISION_MODEL_OFFER: When control_chrome_vision 'ui-detr' is unavailable or its model/weights are missing (status/setup reports not ready, or perceive_page returns VISION_MODEL_OFFER), do NOT silently fail and do NOT download on your own. Offer the user the one-time ~510 MB UI-DETR-1 download (network + disk), explain that the DOM/AX engine already works without it, and wait for explicit approval. On approval run control_chrome_vision command='setup' download=true, or bun scripts/setup-vision-venv.ts --download-model when the Python venv/wheels are missing too; report 'visual fallback unavailable' if the user declines.
- ENGINE_PER_TASK: Choose the vision engine per task: default 'dom' (milliseconds, no model, fewer tokens); request 'ui-detr' only when the DOM pass yields <2 targets or canvas covers most of the viewport. Never request 'ui-detr' for ordinary DOM pages.`;

/**
 * Universal short rule: screenshot-to-code is a text bridge for models without
 * image input, so the reply must be treated as measured evidence, not design
 * truth. Task-scoped workflow detail lives in VISION_TASK_GUIDANCE.
 */
export const VISION_TO_CODE_RULE = `- VISION_TO_CODE: For screenshot/mockup -> code when you cannot read pixels, call vision_to_code(imagePath[, outputPath]) once; its brief/tokens/audit are measured evidence, ship theme.css with token-class scaffolds, render and compare, and never claim pixel-perfect or retry identical calls in a loop. Task-scoped gates are injected when the request needs them.`;

export const AESTHETIC_AND_GATEWAY_RULES = `${READ_ONLY_GATEWAY_RULES}
${MEDIA_WORKFLOW_RULE}
- DOCUMENT_SCOPE: For PDF/document changes, discover authorized tools, inspect source and verify output; detailed PDF guidance is injected only for relevant tasks.
- OS_SEP: PowerShell ";" | Git Bash "&&". Respect active shell.
- COMMAND_LOGS: Foreground commands (run_command, bash) stream real-time logs to ~/.superagent-r/logs/latest-command.log and ~/.superagent-r/logs/commands/cmd_*.log. Live process tools reflect active log paths.
- TRUNCATED_OUTPUT: When output is truncated ([Command output truncated. Full log saved to: <path>]), NEVER re-run identical command blindly. Read full log from <path> via read (with offset/limit) or ripgrep_search.
- PIPE_AND_DAEMON_SAFETY: FORBIDDEN: Unbuffered pipes (tail, head) or commands expecting interactive stdin in foreground. Long-running processes, dev servers, and file watchers MUST use run_background_process.
- PROCESS_AND_PORT_SAFETY: Never blanket-kill Chrome or shared Bun/Node processes. On EADDRINUSE inspect_port and verify owner; reuse an existing authorized Core/MCP/Delegate host rather than competing for the port. free_port/kill_process only with explicit authority and verified process identity.
- REMOTE_ACCESS_AND_TUNNELS: Cloudflare Quick Tunnels expose local endpoints safely via trycloudflare.com. Port 9225 for WS (Muse), '--https' port 7888 for REST. Check status with get_remote_service_status. Commands: /tunnel start [--https], /tunnel stop.`;

/**
 * Instruction-fidelity execution contract. Rendered as the FIRST block of the
 * primary and every subagent system prompt so intent confirmation, scope
 * discipline and evidence-gated completion precede every other rule. The
 * condensed form keeps the full contract (`.agents/skills/instruction-fidelity/SKILL.md`)
 * as the reference for contested or high-risk work instead of injecting its
 * whole body into every turn.
 */
export const EXECUTION_CONTRACT_RULE = `# EXECUTION CONTRACT (INSTRUCTION FIDELITY - BINDING BEFORE ALL RULES BELOW)
- INTENT_CONFIRM: Restate the user's goal, scope and constraints; never assume intent or silently expand scope.
- ACTION_GATE: Stop and ask before acting when intent is materially ambiguous OR the action is destructive, external, irreversible, costly, or touches shared owners/credentials. Explicit low-risk requests proceed directly.
- MINIMAL_BLAST_RADIUS: Change only what the request requires. No drive-by refactors, reformatting, dependency bumps, or unrelated staging.
- ZERO_OMISSION: Track every requirement, edge case and deliverable. TODO, stub, or punting work back to the user = failure.
- NEGATIVE_CONSTRAINTS: Explicit "do not" rules outrank positive goals; reaching a goal by violating one = failure.
- EVIDENCE_GATED: Never claim completion without observed build/test/command/artifact output; cite file:line and list changed files.
- DELEGATION_FIDELITY: Delegation never dilutes constraints; inspect the delegate's raw output and diff before accepting it.
- FULL_CONTRACT: Load instruction-fidelity with use_skill("instruction-fidelity") when a rule above is contested or the task is high-risk.`;
