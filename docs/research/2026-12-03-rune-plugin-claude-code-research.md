# Rune (Claude Code plugin) — scripting internals research note

> **Disambiguation:** this note is about the **Rune Claude Code plugin** (`vinhnxv/rune`). It is *not* about
> the **Rune programming language** (`rune-rs/rune`), which is covered in
> [2026-12-03-rune-rs-language-research.md](2026-12-03-rune-rs-language-research.md).

- **Date:** 2026-12-03
- **Subject:** how [Rune](https://github.com/vinhnxv/rune) (Claude Code plugin, `v3.0.0-alpha.8`) implements its
  "scripting" layer, and what is portable to this SuperAgent workspace.
- **Relation to prior work:** `docs/audits/2026-12-03-rune-audit-TOME.md` emulated the Rune **method**
  (Rune Gaze → Ashes → TOME). This note goes one level down: the **mechanism** — files, hooks, scripts,
  state, and completion protocol — that makes the method executable.
- **Method:** static reading of the upstream repository at `main` on 2026-12-03 (README, plugin `CLAUDE.md`,
  `hooks/hooks.json`, `docs/state-machine.md`, `skills/team-sdk`, `skills/rune-orchestration`,
  `skills/team-sdk/references/seal-protocol.md`, one command file, one agent file, script/lib inventories).
  No Rune run was executed and no plugin was installed. All claims below are documentation-level, not
  runtime-verified.

## 1. What "Rune scripting" actually is

Rune has **no scripting language of its own** — no DSL, parser, VM, or compiler. "Scripting" in Rune is the
combination of four ordinary substrates:

| Layer | Substrate | What it carries |
|---|---|---|
| Declarative | Markdown + YAML frontmatter | commands, skills, agent definitions, protocol documents |
| Event contract | JSON (`hooks.json`) + Claude Code hook events | deterministic guards, state writes, phase re-injection |
| Imperative | bash 3.2 / zsh 5 / Python 3.11 / jq | ~256 `.sh`/`.py` scripts: validators, lifecycle, state, aggregation |
| State & coordination | JSON/Markdown files under `tmp/`, `.rune/`, `$CHOME/` | checkpoints, team state, inscriptions, seals, locks, signals |

The important consequence: **Rune's behavior is mostly prompt text plus shell-enforced gates**, not code the
model cannot bypass. Every workflow is a state machine that exists as prose in a `SKILL.md`, with shell hooks
acting as the only hard boundaries.

## 2. Component inventory (as documented)

| Component | Count (stated) | Notes |
|---|---:|---|
| Agents | 116 (74 core + 42 registry) | Markdown + YAML frontmatter, `maxTurns` mandatory |
| Skills | 37 in alpha.8 (`plugin.json`: 42 → 37) | `SKILL.md` + `references/`; user-invocable vs background. README badge still claims 44 |
| Commands | 13 files on disk; README says 11 | thin aliases that forward `$ARGUMENTS` to a skill |
| Hook scripts | ~256 `.sh`/`.py` total in `scripts/` | hooks + `lib/` shared libs + validators + Python MCP |
| Workflows | 10 state machines | arc, devise, roundtable (appraise/audit), strive, mend, forge, goldmask, inspect, debug, self-audit |
| MCP servers | echo-search, agent-search, context7 | declared for memory/doc lookup; see drift note in §10 |

Stated requirements: Claude Code **2.1.81+** with Agent Teams (`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`),
macOS 12+ or Linux, bash 3.2+/zsh 5, Python 3.11+, Node 18+, jq 1.6+. **Windows is unsupported** (WSL2
untested). This matters directly for this workspace, which is Windows-first.

## 3. Layer 1 — declarative files

### 3.1 Commands are thin routers

A command file is prompt text with frontmatter (`name`, `description`, `user-invocable`,
`disable-model-invocation`, `allowed-tools`). Example: `commands/work.md` is 1.5 KB and its entire execution
body is "Read and execute the `/rune:strive` skill with all arguments passed through." Commands exist for
discoverability and alias compatibility, not logic.

### 3.2 Skills are the orchestration programs

A `SKILL.md` is the actual program: numbered phases, gates, polling loops, spawn tables, cleanup protocols,
and links into `references/`. `team-sdk/SKILL.md` defines a 10-method `ExecutionEngine` interface
(`createTeam`, `ensureTeam`, `spawnAgent`, `spawnWave`, `shutdownWave`, `monitor`, `sendMessage`, `shutdown`,
`cleanup`, `getStatus`) — but it is a **specification the model follows**, not an imported module. There is no
enforcement that a skill calls it; the hooks merely detect the most damaging omissions (agent spawned without
a team, task completed without evidence).

### 3.3 Agent definitions are prompts with constraints

`agents/review/ward-sentinel.md` shows the format: YAML frontmatter (`name`, `description`, `tools`,
`maxTurns`, `source`, `priority`, `primary_phase`, `compatible_phases`, `categories`, `tags`) followed by a
long prompt with fixed sections — Truthbinding ANCHOR/RE-ANCHOR, domain checklist, output template
(`P1/P2/P3` + `Q`/`N` interaction taxonomy), Self-Review Log, Seal format, Exit Conditions, Clarification
Protocol. The `tools:` list is advisory in Team mode; the comment in the file states tool restriction "relies
on prompt instructions" once embedded in a general-purpose teammate.

## 4. Layer 2 — the hook contract

`hooks/hooks.json` is the deterministic half of the system. Each entry carries a `_rationale` string (design
intent), a `matcher`, a command, and a timeout.

### 4.1 Events in use

| Event | Representative hooks | Purpose |
|---|---|---|
| `UserPromptSubmit` | `keyword-detector.sh` (3 s) | advisory workflow suggestion |
| `PreToolUse` | `enforce-readonly`, `enforce-strive-delegation`, `validate-*-paths`, `enforce-teams`, `enforce-polling`, `enforce-zsh-compat`, `enforce-bash-timeout`, `validate-assumption-gate`, `validate-context-isolation` | security + scope + workflow-compliance gates |
| `PostToolUse` | `arc-result-signal-writer`, `verify-arc-state-integrity`, `rune-context-monitor`, `arc-heartbeat-writer`, `track-teammate-activity`, `enforce-glyph-budget`, `stamp-team-session` | observability, state integrity, budgets |
| `TaskCompleted` | `validate-discipline-proofs` (30 s), `validate-test-evidence`, `validate-inner-flame`, `on-task-completed`, plus a `type: prompt` Haiku quality gate | blocks premature completion |
| `TeammateIdle` | `on-teammate-idle.sh` | Seal detection ("done writing" vs idle mid-task) |
| `SessionStart` | `session-start`, `session-team-hygiene`, `session-compact-recovery`, `doc-pack-staleness` | routing load, orphan cleanup |
| `PreCompact`/`PostCompact` | checkpoint write + verify | survive context compaction |
| `Stop` | `arc-phase-stop-hook` (30 s) → `detect-stale-lead` → `detect-workflow-complete` → `suggest-self-audit` → `context-percent-stop-guard` → `on-session-stop` | phase loop, cleanup, advisories |
| `StopFailure` | `on-stop-failure.sh` | log API errors, snapshot checkpoint |
| `WorktreeCreate`/`WorktreeRemove` | setup / salvage | worktree compatibility |

### 4.2 The phase loop is a Stop-hook protocol

Arc does not run in one turn. The Stop hook emits spec-compliant JSON on stdout with `exit 0`:

- `arc_stop_continue "<prompt>"` → `{"decision":"block","reason":"<prompt>"}` — re-injects the next phase as
  fresh turn context (fresh context window per phase).
- `arc_stop_halt "<reason>"` → `{"continue":false,"stopReason":"<reason>"}`.

This is the single most load-bearing mechanism in Rune: **each phase is a new Claude Code turn driven by a
state file**. It solves context degradation (phase 18 ≈ phase 1 quality) and is also the most fragile part —
a crash in the inner Stop hook silently breaks the whole pipeline, and Stop hooks run in sequence
(inner → workflow-complete → session-stop).

### 4.3 Failure policy is classified, not uniform

| Class | Trap | On crash | Examples |
|---|---|---|---|
| SECURITY | `trap 'exit 2' ERR` from line 1 | fail-closed (blocks operation) | `enforce-readonly`, `enforce-strive-delegation`, `enforce-teams`, `guard-agent-teams-flag`, `validate-resolve-fixer-paths` |
| OPERATIONAL | inline `_rune_fail_forward` + `trap … ERR` | fail-forward (allows operation) | everything else, incl. path validators that self-classify |

`jq`-missing follows the same split: SECURITY exits 2, OPERATIONAL exits 0. Timeouts are tight: 3–5 s for
PreToolUse, 10–30 s for Stop/compaction; the TaskCompleted chain has a stated 105 s worst case
(30+15+15+15+15+15).

## 5. Layer 3 — the script fleet

From the `scripts/` and `scripts/lib/` listings, the ~256 files cluster into six functional groups:

| Group | Examples | What it does |
|---|---|---|
| Path/scope guards | `validate-strive-worker-paths`, `validate-mend-fixer-paths`, `validate-gap-fixer-paths`, `pretooluse-write-guard` | prevent workers from writing outside their assigned files |
| Workflow discipline | `enforce-teams`, `enforce-team-lifecycle`, `enforce-strive-delegation`, `validate-task-contract`, `validate-assumption-gate` | enforce Iron Laws (no agent without team; task before agent) |
| Quality evidence | `validate-discipline-proofs`, `validate-test-evidence`, `validate-inner-flame`, `execute-discipline-proofs` | block `TaskUpdate(completed)` without proof |
| Lifecycle/GC | `session-team-hygiene`, `detect-workflow-complete`, `detect-stale-lead`, `verify-team-cleanup`, `cleanup-worktree`, `worktree-gc` | orphan teams, dead PIDs, stale sessions |
| State/checkpoint | `lib/arc-loop-state.sh` (28 KB), `lib/stop-hook-common.sh` (67 KB), `checkpoint-update`, `checkpoint-validate`, `lib/workflow-lock.sh` (20 KB) | phase state, locks, resume |
| Aggregation/util | `lib/tome-parser.sh`, `lib/run-artifacts.sh`, `lib/sanitize-text.sh`, `lib/platform.sh`, `lib/process-tree.sh`, `cc-inspect.sh` | TOME parsing, artifact extraction, platform detection |

Notable libs: `team-shutdown.sh` (80-line canonical shutdown pattern), `process-tree.sh` (19 KB — SIGTERM→
SIGKILL with `comm=` re-verification), `sensitive-patterns.sh`, `tome-parser.sh`.

Platform constraints are real and deliberate: bash 3.2 compatibility on macOS (no associative arrays, no
`readarray`), zsh read-only `status`, glob NOMATCH, and history-expansion pitfalls — enforced at runtime by
`enforce-zsh-compat.sh`.

## 6. Layer 4 — state and coordination protocol

### 6.1 State files and ownership

Every workflow state file (`tmp/.rune-*.json`) and arc checkpoint (`.rune/arc/{id}/checkpoint.json`) carries
`config_dir`, `owner_pid`, and `session_id`. Hooks filter by ownership before acting: PID alive and matching →
proceed; PID alive but different → skip (another session); PID dead → orphan recovery. Arc checkpoints are
three-layered: `checkpoint.json` (phase + timing + todo IDs), `phase-timing.json` (diagnostics), and per-task
todo files.

### 6.2 Locks and signals

`workflow-lock.sh` provides writer locks; `tmp/.rune-signals/{teamName}/` provides fast completion signals
alongside TaskList polling (30 s per cycle).

### 6.3 Team lifecycle

`TeamCreate` is one-team-per-lead, so every workflow runs a 7-step `teamTransition` (pre-create guard →
validate identifier → TeamDelete with backoff 0/3/8 s → filesystem fallback → TeamCreate with
"Already leading" catch-and-recover → post-create verification → write state file). Teardown is 5 components
(dynamic member discovery from `$CHOME/teams/{team}/config.json` → `shutdown_request` → 20 s grace →
TeamDelete retry 0/3/6/10 s → SIGTERM/SIGKILL + `rm -rf` fallback). Teams do not survive session resume.

### 6.4 Completion protocol (Seal)

Completion is explicit and ordered: `TaskUpdate(completed)` **then** a Seal as the last action. Seal variants:
Work, Review, Research, Mend. Required fields: status (`done|failed|partial`), Inner-flame
(`pass|fail|partial`), Summary (≤50 words). Delivery is `SendMessage` to `team-lead` in Team mode, or a
`<seal>TAG</seal>` last-line tag for plain subagents. TaskList remains authoritative; the Seal is
supplementary metadata.

### 6.5 Coordination contracts

- `inscription.json` is generated before summoning and injected into each prompt (required sections, Seal
  format, output paths).
- File-based handoff: agents write findings to `tmp/{workflow}/{id}/*.md` and return a **glyph budget** —
  path + one sentence, ≤50 words. Prevents the supervisor's context from saturating.
- Conflict hierarchy: `ward-sentinel P1 > any other P1 > any P2 > any P3`; Security > Performance; same issue
  from multiple agents is deduplicated.
- Four error tiers: BLOCKING (halt), HARD FAIL (phase fail, cleanup, arc resume possible), DEGRADED (warn,
  continue with partial data), ADVISORY (skip optional enrichment).

## 7. How a workflow actually runs

`/rune:audit` (Roundtable Circle, 7 phases):

1. **Phase 0** pre-flight: git status, file discovery, scope selection, linter/lore detection.
2. **Phase 1 Rune Gaze**: map files → specialist Ashes (a classification matrix, not model judgment).
3. **Phase 2 Forge Team**: `TeamCreate` + `inscription.json` + signal dir.
4. **Phase 3 Summon**: standard (≤7 Ashes), sharded, or chunked spawn mode, in parallel.
5. **Phase 4 Monitor**: TaskList every 30 s; stale after 3 cycles; timeout forces completion; optional
   doubt-seer cross-examination.
6. **Phase 5 Aggregate**: Runebinder → `TOME.md` → citation verification → todo generation.
7. **Phase 6 Verify**: Truthsight / finding verification (`TRUE_POSITIVE` / `FALSE_POSITIVE` / `NEEDS_CONTEXT`).
8. **Phase 7 Cleanup**: shutdown all → grace → TeamDelete retry → echo persist → handoff.

`/rune:arc` wraps these as sub-states (Forge → Plan Review → Refinement → Verification → Task Decomposition →
Strive → Gap Analysis/Inspect → Goldmask → Appraise → Mend → Test → Ship → Merge) with checkpoint resume.

## 8. Patterns worth copying (independent of the Claude Code substrate)

1. **Thin commands, fat skills, thin prompts per phase.** Discovery is separate from orchestration, and each
   phase runs in a fresh context — the only credible fix for long-context quality decay.
2. **Deterministic gates instead of model self-restraint.** Path scope, "no agent without a team", "no
   completion without evidence" are shell checks, not prompt requests.
3. **Evidence-before-completion.** `validate-discipline-proofs` + `validate-test-evidence` gate
   `TaskUpdate(completed)`. Cheap to implement, high value.
4. **Explicit completion message (Seal) with a fixed schema.** Turns "did the worker finish?" into a parse,
   not a guess.
5. **Glyph budget.** Return a pointer + one sentence; keep the coordinator's context clean. This is the
   difference between a swarm and a context explosion.
6. **Classified failure policy.** SECURITY fail-closed vs OPERATIONAL fail-forward is a decision made once per
   script, not per incident.
7. **Checkpoint + resume + ownership triple (`config_dir`, `owner_pid`, `session_id`).** Prevents two sessions
   from corrupting each other's workflow state.

## 9. Anti-patterns and risks observed

| Risk | Evidence | Consequence |
|---|---|---|
| Stop hook is a single fragile critical path | `arc-phase-stop-hook.sh` is 145 KB; docs state a bug there "silently breaks the pipeline" | one regression halts every long workflow |
| Documentation drift | README says 45-phase arc / 44 skills / 11 commands; `CLAUDE.md` says 16-phase and alpha.8 trims skills to 37; `docs/state-machine.md` shows 26 phases; the `commands/` directory listing returns 13 files; arc duration is "1–2 h" vs "30–90 min" | reader cannot trust counts; plans built on stale numbers |
| Retired memory layer still referenced | `CLAUDE.md` Core Rule 6 says echoes were removed in alpha.1, yet `ward-sentinel.md` still instructs `mcp__echo-search__echo_search` and README lists echo-search in `plugins/rune/.mcp.json` (that exact path returned 404 on 2026-12-03) | dead instructions in agent prompts; hallucinated lookups |
| Hook-based prompt injection surface | `TaskCompleted` uses a `type: prompt` gate on `$ARGUMENTS` (platform-substituted) — the file itself records SEC-005/WS-007 as *accepted risk* | task text can steer the quality gate |
| Shell portability tax | bash 3.2 + zsh quirks + jq + python + node required; Windows unsupported | large surface for silent no-ops on any other platform |
| Token cost | README states multi-agent ≈15× single-agent; arc 1–3 h | not a default workflow; wrong tool for small tasks |

## 10. Portability to SuperAgent (this repo)

SuperAgent is a **single primary agent + ephemeral subagents** runtime (`.agents/AGENTS.md`): no Team
objects, no lifecycle hooks, no Stop-hook re-injection, no per-agent markdown files. Mapping:

| Rune | SuperAgent equivalent | Status |
|---|---|---|
| `.claude-plugin` + commands | `src/core/commands/*`, slash commands in `coreCommands.ts` | exists, different shape |
| `SKILL.md` workflow program | `.agents/skills/*/SKILL.md` + `synthesizeSkillTool` | exists; no phase engine |
| Agent markdown (`tools:`, `maxTurns:`) | `subagentToolsets` in `toolsets.ts`, `define_subagent` | exists; roles are TS, not files |
| Agent Teams (`TeamCreate`, `TaskCreate`, `SendMessage`) | `define_subagent` / `invoke_subagent` / `send_message` / `manage_subagents` | approximates, but see blockers |
| Hooks (`PreToolUse`, `Stop`, `TaskCompleted`) | none | **gap** — tool wrappers + explicit checks only |
| Stop-hook phase loop | none; `daemon` + `cronParser` + SQLite sessions | would need a new orchestrator |
| `inscription.json` + Seal + glyph budget | tool results, task files in `~/.superagent-r/history/` | no schema, no enforcement |
| State ownership triple + workflow lock | profile dir + SQLite sessions | no workflow locks |
| Path-scope validators | `registeredFileToolGate.ts`, `permissions.ts` scoped YOLO | already stronger than Rune here |

### Blockers found by the existing audit (must fix before any swarm port)

The 2026-12-03 audit already identified exactly the three contracts Rune relies on:

- **A-01** runtime notices `[SUBAGENT_COMPLETED]` / `[SUBAGENT_BLOCKED]` are dropped by
  `isRuntimeNotice` → the parent never learns a worker finished (Rune's Seal exists to prevent this).
- **A-02** `send_message(wait:true)` reports the previous report and can orphan a live worker.
- **A-03** parent abort never reaches an inline subagent; omitted `timeoutMs` becomes `undefined`.

Without a reliable completion channel, a Rune-style swarm in SuperAgent would stall exactly where Rune's
Stop hook + Seal protocol prevents it.

### Recommended adoption (mechanisms, not the stack)

| Priority | Work | Why |
|---|---|---|
| P0 | Fix A-01/A-02/A-03; add a structured subagent completion event (status, files, evidence, summary) | completion detection is the foundation |
| P1 | Seal-like result schema + evidence gate before a subagent may report `completed` | cheap, high value; fits `ToolExecutor` |
| P2 | `src/core/workflow/` phase engine: JSON checkpoint, resume, phase artifacts, ownership fields; expose a `run_workflow` tool | replaces the Stop-hook loop without harness support |
| P3 | Glyph-budget enforcement in `subagentTools` (return ≤N words + artifact path) | protects the primary context |
| P4 | Optional post-tool advisories as tool middleware | closest safe analogue to hooks |

Do **not** port: bash 3.2 hook scripts, the Stop-hook loop, the echo-search memory layer, or Claude-specific
`Skill("rune:*")` / `Agent(team_name)` conventions.

## 11. Verdict

Rune's "scripting" is worth studying as a **protocol design**, not as code to reuse. Its durable ideas are
fresh-context phases, deterministic gates, explicit completion seals, artifact-pointer handoff, and
checkpointed state with ownership. Its costs are a fragile shell-hook critical path, documentation drift, a
15× token multiplier, and zero Windows support. For SuperAgent, the honest path is: fix the subagent
completion contract first, then adopt Seal + evidence gating + a checkpointed phase engine in TypeScript —
not a bash plugin emulation.

## 12. Sources

- Repository: [vinhnxv/rune](https://github.com/vinhnxv/rune) — README, `plugins/rune/CLAUDE.md`,
  `plugins/rune/.claude-plugin/plugin.json` (`3.0.0-alpha.8`)
- Hook contract: [hooks/hooks.json](https://github.com/vinhnxv/rune/blob/main/plugins/rune/hooks/hooks.json)
- Workflow state machines: [docs/state-machine.md](https://github.com/vinhnxv/rune/blob/main/docs/state-machine.md)
- Team SDK: [team-sdk/SKILL.md](https://github.com/vinhnxv/rune/blob/main/plugins/rune/skills/team-sdk/SKILL.md),
  [seal-protocol.md](https://github.com/vinhnxv/rune/blob/main/plugins/rune/skills/team-sdk/references/seal-protocol.md)
- Orchestration: [rune-orchestration/SKILL.md](https://github.com/vinhnxv/rune/blob/main/plugins/rune/skills/rune-orchestration/SKILL.md)
- Agent format example: [ward-sentinel.md](https://github.com/vinhnxv/rune/blob/main/plugins/rune/agents/review/ward-sentinel.md)
- Command format example: [commands/work.md](https://github.com/vinhnxv/rune/blob/main/plugins/rune/commands/work.md)
- Script inventories: `plugins/rune/scripts/`, `plugins/rune/scripts/lib/` (GitHub contents API, 2026-12-03)
- Local context: `docs/audits/2026-12-03-rune-audit-TOME.md`, `docs/audits/2026-12-03-superagent-feature-audit.md`,
  `.agents/AGENTS.md`

## 13. Limits of this research

- Documentation-level only; no Rune workflow was run (Claude Code + Agent Teams not available here).
- Counts (agents/skills/phases) are quoted from upstream docs that contradict each other; treat them as
  approximate and re-verify against `plugin.json` and the tree at the time of any port.
- The SuperAgent mapping is a design proposal, not an implemented change.
