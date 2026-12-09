# Conversation Kernel Master Plan â CLI, T-Line, Chrome, MCP

Date: 2026-12-09
Status: plan only (no runtime code changed by this document)
Scope audit: read-only static inspection of SuperAgent Core and T-Line, four parallel audits, file:line evidence below.

---

## 1. Audit summary

### 1.1 What already exists (and is good)

The Core is **not** missing a kernel. It already has:

| Piece | Evidence |
|---|---|
| Durable turn ledger with idempotent accept | `src/core/utils/chatRuntimeLedger.ts:76-152` |
| Per-session worker queue (one agent loop per session) | `src/core/utils/chatRuntimeProcessor.ts:25-107` |
| Turn state machine `accepted â queued â running â completed/failed/cancelled/interrupted` with crash recovery | `chatRuntimeLedger.ts:4,133-152` |
| Turn status events | `chatRuntimeProcessor.ts:16-21,54-75` |
| SSE event stream with journal replay and session scoping | `serverRoutes.ts:799-865`; `core/utils/sessionEventScope.ts:15-33` |
| Approval/question resolution keyed by id and session owner | `serverRoutes.ts:5007-5061` |
| Session binding: one session id â¡ one workspace + one client mode | `serverRoutes.ts:4556`; `sessionBinding.ts:84-121` |
| Resume receipts and freshness gate | `serverRoutes.ts:4636-4670`; `coreAgentSessionCheckpoint.ts:121-148` |
| MCP transport with credential-bound sessions and OAuth scopes | `mcpHttpTransport.ts:608-654,689-743` |

So the target is **consolidation and adapter cleanup**, not a rewrite.

### 1.2 How each surface works today

| Surface | Transport | Turn execution | Approval | History |
|---|---|---|---|---|
| **T-Line** | renderer WS â T-Line backend â `POST /api/chat` + SSE `/api/events` | Core turn ledger + worker | Core `/api/approve`, T-Line adds its own registry/timeline | Core history + T-Line transcript writeback |
| **Chrome sidepanel** | `POST /api/init`, `POST /api/chat`, SSE | Core turn ledger + worker | Core `/api/approve` | Core `/api/history` |
| **CLI (TTY)** | in-process agent, registered into embedded Core as a *tline* session | own agent loop | Ink promise wizard | local `HistoryManager` |
| **CLI (piped)** | in-process one-shot agent | own loop | auto/limited | none |
| **MCP** | JSON-RPC tool calls | `superagent_cli_bridge` spawns external CLI; detached tasks/daemons are separate runtimes | no interactive channel; OAuth scope + project grant | task ledger; no chat history |

### 1.3 Verified defects and drift

| # | Finding | Evidence | Impact |
|---|---|---|---|
| D1 | Abort sets `cancelled` before the worker transition, so `chat_turn_status:cancelled` is never emitted; route also broadcasts a synthetic `done` | `serverRoutes.ts:5298-5334`; `chatRuntimeProcessor.ts:60-76`; `chatRuntimeLedger.ts:123` | UIs cannot distinguish cancel from completion; T-Line fabricates `done` too (`superAgentBridge.ts:620-621`) |
| D2 | Core has **no** `/api/plan/approve` route and never emits `plan_approval_required` | Core grep: 0 hits; only sender is `t-line/backend/src/superAgentBridge.ts:608-611`; T-Line UI expects it (`SuperAgentConsoleUtils.ts:482-485`) | Plan approval is a dead round-trip: the UI can submit into a 404 |
| D3 | Approval/question TTL only exists for T-Line approvals; Chrome approvals and all questions have no expiry and no disconnect sweep | `server.ts:677-686`; `serverRoutes.ts:828-838`; `pendingQuestions` | Stale cards can be answered against a dead turn |
| D4 | Chrome appends the dedicated system prompt **and** the generic guideline block | `server.ts:127-134`; `ContextBuilder.ts:41-46,448-465` | Two rule authorities can contradict |
| D5 | Chrome has two independent `/api/answer` submission paths | `chrome-extension/sidepanel.js:801`; `sidepanel-ui.js:731` | Divergent multi-question handling |
| D6 | T-Line mints the session id client-side, writes transcripts back to Core, polls approvals, and cleans titles twice | `useSuperAgentSessions.ts:822,646-707`; `useApprovalActions.ts:60-89`; `sessionManager.ts:41,226-262` | Duplicate sources of truth |
| D7 | T-Line-specific approval registry, timeline and abort restrictions live inside Core routes | `serverRoutes.ts:5024-5039,5257-5266`; `server.ts:673-686` | Core depends on one client |
| D8 | Transcript rows have no `turnId`; `initialPrompt` bypasses the ledger | `historyDb.ts:164-175`; `serverRoutes.ts:4728-4748` | Turns cannot be joined to messages; some turns are invisible to the ledger |
| D9 | CLI TTY runs its own loop and registers as a `tline` session; piped mode is a third path | `app.tsx:2619-2632`; `server.ts:294-307`; `cliMain.tsx:771-775` | CLI bypasses the turn ledger and shares the T-Line identity |
| D10 | MCP has no chat sessions/progress/elicitation; work runs through the external CLI bridge; error objects are flattened to text | MCP audit; `superagentMcpServer.ts:1143-1152`; `mcpHttpTransport.ts:764-766` | No in-band approval or progress for MCP work |
| D11 | A latent auto-approve agent path still exists (`handleRunTask`, `async () => true`), currently unreachable | `executionTools.ts:56-58,81-96`; `mcpToolPolicy.ts:128-141` | Must be deleted, not left dormant |
| D12 | MCP CLI bridge accepts `permissionMode:"full-auto"` from the caller | `cliBridgeTool.ts:977-978` | Caller-controlled YOLO beyond the Core chat YOLO policy |
| D13 | Two `permission_required` shapes; phantom `text_delta` event with no producer | `AgentEvents.ts:29` vs `server.ts:687-694`; `server.ts:475` | Client implementations drift |
| D14 | Stateless MCP calls share credential-keyed workspace state | `mcpHttpTransport.ts:829-831,902-904` | One call's workspace switch leaks into later calls |

Corrections to earlier assumptions made in this session:
- MCP does **not** run its own live chat loop. `superagent_run_task` is disabled and `handleRunTask` has no importers; real MCP work goes through `superagent_cli_bridge` or separate detached/daemon runtimes.
- Core chat is **SSE**, not WebSocket. T-Line wraps it in its own WS protocol.

---

## 2. Target architecture

```
             ââââââââââââââââââ Conversation Kernel ââââââââââââââââââ
Hosts â      â session binding Â· turn ledger Â· worker Â· approval     â
(adapters)   â broker Â· event stream Â· history projection           â
             ââââââââââââââââââââââââââââââââââââââââââââââââââââââââ
                  â²                â²                 â²
        CLI adapter      T-Line adapter      Chrome adapter
        (in-process)     (HTTP+SSE proxy)    (HTTP+SSE)

MCP = tool gateway (no chat). Optional headless chat must call the kernel
with an explicit approval policy; never a second agent loop.
```

### 2.1 Kernel contract (v1, additive to existing endpoints)

- `POST /api/init` â server mints `sessionId` when absent; responds with binding + capabilities.
- `POST /api/chat` â unchanged shape; returns `{turnId, state}`; all turns (including `initialPrompt`) go through the ledger.
- `GET /api/events` â one event envelope: `agent_event`, `chat_turn_status` (always terminal, including `cancelled`), `approval.required`, `question.required`, `plan.required`, `session_lifecycle`.
- `POST /api/approve`, `/api/answer`, `/api/plan/respond` â one broker, one TTL policy, disconnect sweep.
- `GET /api/history` â transcript includes `turnId` and projected `blocks`.
- Surface profile (`src/core/surfaces/`): toolset, prompt policy, capability advert, delivery mode â one source of truth.

### 2.2 Non-goals

- No renderer in Core.
- No identical UI or transport for all hosts.
- No chat semantics inside MCP; tools only.
- No second agent loop for headless work.

---

## 3. Workstreams

### P0 â Stabilise the current kernel (highest value, lowest risk)

| Task | Files | Acceptance |
|---|---|---|
| Fix terminal turn state on abort; emit `cancelled` exactly once; stop synthesising `done` | `serverRoutes.ts`, `chatRuntimeProcessor.ts`, `chatRuntimeLedger.ts`, T-Line `superAgentBridge.ts` | Test: abort during running emits one `chat_turn_status:cancelled`, no success `done` |
| Resolve plan approval: either implement `/api/plan/respond` + `plan.required` events, or remove the dead T-Line round-trip | `serverRoutes.ts`, `AgentEvents.ts`, T-Line bridge/UI | Test: plan decision reaches the agent, or feature is removed consistently |
| One approval/question broker with TTL + disconnect sweep for every client mode | `serverRoutes.ts`, `server.ts` | Test: no pending prompt survives disconnect/timeout; answer after expiry fails closed |
| Remove Chrome duplicate answer path; single owner | `chrome-extension/sidepanel*.js` | One test per question mode |
| Chrome: one prompt authority (no guideline append when a dedicated prompt exists) | `ContextBuilder.ts`, `server.ts` | Prompt snapshot test |
| Delete the dormant MCP auto-approve path; block `full-auto` from MCP callers unless an operator policy enabled it | `executionTools.ts`, `cliBridgeTool.ts`, `mcpToolPolicy.ts` | Unit test: path absent; full-auto rejected by default |
| Add `turnId` to transcript rows; route `initialPrompt` through the ledger | `historyDb.ts`, `serverRoutes.ts`, `conversation.ts` | Migration-safe read test |

### P1 â Extract the kernel from HTTP routes

- New `src/core/conversation/` module: turn store, worker, approval broker, event emitter, session service. `serverRoutes.ts` becomes thin transport validation.
- Move T-Line approval registry/timeline calls behind a generic `approvalObserver` hook; Core must not import client-specific logic.
- Emit the complete envelope (`queued`, `cancelled`, `session_lifecycle`) and delete phantom `text_delta` / duplicate `permission_required` shapes.
- Acceptance: existing chat/turn/approval/abort/resume suites pass unchanged; one contract suite runs against kernel via a fake transport.

### P2 â Thin the host adapters

| Host | Work |
|---|---|
| T-Line | Stop client-side session id minting; stop transcript writeback; approval state from events + ack, not polling; delete duplicate title cleaning; bridge keeps only WSâHTTP/SSE translation |
| Chrome | Consume the surface profile for prompt/toolset; drop the second answer path; rely on `chat_turn_status` |
| CLI | TTY registers a kernel session as `clientMode:"cli"` and submits turns through the ledger (or the in-process exception is documented and tested); piped mode uses the same submit path; history via Core |
| MCP | Document tools-only model; add `notifications/progress` for long tools; bind workspace state to the request identity; if headless chat is ever enabled, it calls the kernel with a fixed approval policy (no `async () => true`) |

### P3 â Contract suite and capabilities

- One integration matrix: init â submit â stream â approve â answer â abort â resume, executed for CLI, T-Line, Chrome, MCP (mock transport where needed).
- Visual content fixtures already exist (`tests/fixtures/visual-content-v1/conformance.json`); add session/turn fixtures alongside.
- Capability advert: T-Line endpoint, Chrome `init` response, MCP `initialize` server capabilities â same descriptor, one source.

---

## 4. Sequencing and risk

1. P0 items are independent and can ship as small fixes; start with D1, D2, D3, D6, D11/D12.
2. P1 is the only broad refactor; require green contract suite before and after.
3. P2 is per-host and can run in parallel after P1 lands.
4. Cross-repo: P1/P2 touch T-Line backend and frontend, so coordinate one change at a time; MCP `full-auto` rejection is decided and must be covered by a test.

Key risks: session-binding regressions during kernel extraction; T-Line proxy assumptions; release-parity manifests when bumping; concurrent agents in either worktree.

## 5. Decisions (2026-12-09)

| # | Question | Decision |
|---|---|---|
| 1 | Plan approvals | **Implement in Core**: `POST /api/plan/respond` + `plan.required` event; T-Line stops assuming a dead round-trip |
| 2 | CLI TTY | **Migrate to the kernel**: submit turns through the ledger as `clientMode:"cli"`; piped mode uses the same submit path |
| 3 | MCP headless chat | **Decided: stays disabled.** MCP remains a tool gateway; chat belongs to CLI/T-Line/Chrome. Any future headless chat must first ship an in-band approval channel (MCP elicitation or equivalent) plus an explicit operator policy |
| 4 | T-Line transcript writeback | **Remove**; Core history is the single source of truth; T-Line keeps only a read-through cache, never writes |
| 5 | `full-auto` over MCP | **Decided: forbidden.** `permissionMode:"full-auto"` is rejected from MCP callers; no caller-chosen YOLO. The dormant auto-approve agent path is deleted. If an operator ever needs it, it must be a separate Connection-Controls grant, never a request parameter |
| 6 | Session id ownership | **Server-minted only**; clients may request resume by id but never invent one |

### Impact on the phases

- P0 gains: implement the plan route/event; remove the dead T-Line call once Core answers; block `full-auto` passthrough and delete the dormant auto-approve path.
- MCP acceptance: a caller passing `permissionMode:"full-auto"` fails before dispatch, and the repository contains no importable agent path with a blanket-approve permission handler.
- P1 kernel extraction keeps the same endpoints; `initialPrompt` moves onto the ledger.
- P2 T-Line work shrinks to read-only history and event-driven approvals; session id minting is deleted client-side.
- P3 contract suite covers plan approval and the `full-auto` denial.


---

## 6. Execution status

### P0 — completed (2026-12-09)

| Item | Commit |
|---|---|
| Abort emits one `chat_turn_status: cancelled`, no synthetic `done` (Core + T-Line) | `4983c62a`, `fbe7934` |
| TTL + expiry events for permission/question prompts on every surface | `4983c62a` |
| MCP: caller `full-auto` rejected, dormant auto-approve agent path deleted | `4983c62a` |
| Plan approval gate: `present_plan`, `/api/plan/respond`, `plan_required`/`plan_decided`, TTL, abort resolution, T-Line wiring | `77e0d5e6`, `8c2dae0` |
| `initialPrompt` accepted by the turn ledger instead of bypassing it | `5917c686` |
| `turnId` persisted on transcript rows (+ migration) and projected in history | `9d0c9953` |
| Chrome shares one `/api/answer` request implementation | `9d0c9953` |
| Prompt precedence stated once for surfaces with a dedicated prompt | `adc6e34f` |

### P1 — completed (2026-12-09)

| Item | Evidence |
|---|---|
| `src/core/conversation/` now holds the prompt broker, registry, observer seam, event envelope and session service | `promptRegistry.ts`, `observers.ts`, `events.ts`, `sessionService.ts`, `index.ts` |
| Routes/server no longer own prompt maps or TTL timers | `server.ts` (registry + service instance, no `PendingPrompt` maps), `serverRoutes.ts` (approve/answer/plan/abort/release/harvest read the kernel) |
| T-Line approval registry/timeline calls moved behind a generic observer; Core routes import no channel module | `src/core/channels/tlineConversationObserver.ts`, `src/core/channels/index.ts` |
| Complete envelope: `queued`, `cancelled`, `session_lifecycle`; phantom `text_delta` deleted; duplicate prompt shapes unified | `events.ts`, `/api/chat`, `/api/init`, `/api/session/release` |
| Contract suite over a fake transport covers init → submit → stream → approve → answer → plan → abort → expire → resume | `tests/conversationKernelContract.test.ts` |

### P2 — partial (2026-12-09)

| Host | Done | Remaining |
|---|---|---|
| Chrome | Consumes the surface profile for prompt/toolset/surface; `/api/init` advertises `capabilities`; one `/api/answer` transport (P0) | — |
| MCP | `notifications/progress` heartbeat (`withToolProgress`); workspace bound per transport/request instead of per credential (D14) | — |
| T-Line | Frontend consumes `permission_expired`/`question_expired` (cards clear instead of going stale); approval polling replaced by one delayed lost-ack reconcile + ack/expiry authority; bridge keeps translation only (P0 `fbe7934`, `8c2dae0`) | Server-minted session id adoption (3 layers: lifecycle `markInitAck`, bridge fresh-chat socket, renderer draft), transcript writeback removal, duplicate title cleaning. Detailed plan in the 2026-12-09 P2 audit; not shipped because rename persistence depends on one headless title path. |
| CLI | — | Register a `clientMode:"cli"` kernel session and submit TTY/piped prompts through the ledger; requires Ink queue rework, drain-before-exit for one-shot mode, and abort wiring (see P2 audit A7). |

### P3 — completed (2026-12-09)

- One capability descriptor (`src/core/surfaces/capabilities.ts`) is advertised identically by `/api/init`, `GET /api/tline/capabilities` and MCP `initialize` (`capabilities.experimental.superagentConversation`); pinned by `tests/conversationSurfaces.test.ts`, `tests/server.test.ts` and `tests/mcpHttpTransport.test.ts`.
- The integration matrix runs against the real route layer (`server.test.ts` 70/70, `mcpHttpTransport.test.ts` 24/24) and against the kernel over a fake transport (`conversationKernelContract.test.ts`).
- Turn/prompt fixture coverage lives in the contract suite: accepted/queued/cancelled/interrupted states, single-resolution decisions, fail-closed expiry, abort settlement and per-session journal scoping.
