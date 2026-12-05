# Chrome SidePanel Extension — From-Scratch Rewrite (2026-12-02)

Status: complete. Owner: lead agent. Verified 2026-12-02 20:18 (Asia/Jakarta).

## Verification evidence

| Gate | Command | Result |
| --- | --- | --- |
| Syntax gate | `bun scripts/verify-extension-js.mjs` | `Verified 24 extension JavaScript files` |
| CSS build | `bun scripts/build-extension-css.ts` | `BUN_EXTENSION_CSS_OK 74314 candidates 77684 bytes` |
| Asset/contract tests | `vitest run` 7 extension suites | 45/45 passed |
| Packaging | `node scripts/release-sidepanel.mjs` | `superagent-sidepanel-2.0.0.zip`, 26 files, `integrity: PASS` |
| Runtime boot (stubbed DOM + fake Core) | `tmp/smoke-panel.mjs` | 0 load errors, boot chain `token -> status -> init -> config -> SSE`, all 14 event types dispatched without error |
| DOM binding audit | `tmp/check-dom-ids.mjs` | every referenced id declared (one injected-page id allowlisted) |
| Global scope audit | `tmp/check-global-collisions.mjs` | 42 unique top-level bindings, 0 collisions |

Modularity: `sidepanel.js` (shell) is 999 lines; DOM wiring lives in `sidepanel-wiring.js`.

## Tool-call transcript grouping (2026-12-03)

Assistant turns now render as chronological blocks inside one bubble:

`text block → tool group (collapsible) → text block → tool group → …`

- One `details.tool-group` per consecutive batch of tool calls (`sidepanel-toolcards.js`).
- While a call runs the group is expanded and the summary shows running counts.
- When the last call of the batch settles the group auto-collapses after 600ms to a
  single line: `Tools · run_command, grep_search` + `2 calls · 1 failed · 1.4s`, still
  expandable; `finishStream` folds any remaining open group immediately.
- Text arriving after a batch starts a new `.msg-text-block` below the group, so prose
  is never buried inside tool output.
- History replay rebuilds finished batches already collapsed.

Regression lock: `tests/chromeSidepanelIntegration.test.ts` ("groups each tool batch…")
plus `tmp/smoke-panel.mjs`, which boots the panel and asserts 2 collapsed groups, 3 text
blocks and the exact block order `text, reasoning, group, text, group, text, note`.

## Unified tool row (2026-12-03)

Inside each batch, every tool call is a single `<details class="tool-row">`:

- Collapsed summary: `name` + parameter preview (`cmd: ls`, `pattern: boot`) + status
  (`Running` / `Done` / `Failed`) + Copy.
- Expanding shows both the full **Arguments** and the **Result** (or **Error output**) as
  labeled sections in the same body — the old separate args/result collapsibles are gone.
- Rows start collapsed; an error result auto-expands that row so failures stay visible.
- The parameter preview is derived from primitive argument fields only, capped at ~62 chars.
- Row building/rendering lives in `sidepanel-toolcards.js` (`summarizeArgs`, `buildRow`,
  `applyResult`); `sidepanel-ui.js` keeps thin wrappers, holding 948 lines.




## Objective

Replace `chrome-extension/` with a clean from-scratch MV3 side panel implementation that keeps
wire compatibility with the local Core server, and keep the extension asset contract tests green.

Backup of the previous implementation (including the uncommitted `sidepanel.js` auth fix):
`artifacts/backup/chrome-extension-20261202-183731/`.

## Hard contract (do not break)

### Storage / transport

- Default base URL `http://localhost:7888`, overridable and persisted in `chrome.storage.local`.
- Every Core request carries `X-Client-Mode: chrome-extension`, plus `Authorization: Bearer <token>`
  when a token is known, `X-Session-Id` when a session exists, `X-Workspace-Path` when a workspace
  is selected.
- Credential headers are never forwarded to a foreign origin.
- SSE uses header-authenticated `fetch` streaming (`createAuthorizedEventStream`), never a token in
  the query string.

### Auth bootstrap

- `POST /api/auth/extension-token` with `X-Client-Mode: chrome-extension` from a loopback
  `chrome-extension://` origin returns `{ token }`.
- Legacy Core generations only accept `GET`; fall back to `GET` on 404/405.
- Discovery runs on every 401/403, not only when no token is stored (a new core generation rotates
  the token).
- The manual token strip is opt-in: never shown automatically on 401.

### Core HTTP surface used

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/status` | connection + session liveness |
| POST | `/api/init` | bind workspace/session (409 on rebind) |
| POST | `/api/chat` | send a turn (requires explicit `sessionId`) |
| GET | `/api/events` | SSE agent events |
| POST | `/api/abort` | stop the running turn |
| POST | `/api/approve` | permission decision |
| POST | `/api/answer` | answer an `ask_question` |
| POST | `/api/plan/approve` | approve/reject a plan |
| GET | `/api/history`, `/api/history/sessions` | transcripts |
| GET/POST | `/api/config`, `/api/config/active-preset`, `/api/config/preset`, `/api/config/provider-models` | model config |
| GET/POST | `/api/history/compaction`, `/api/history/compaction/compact` | context compaction |
| GET | `/api/workspace/files`, `/api/workspace/file/read`, `/api/git/changes` | explorer |
| GET | `/api/legacy-documents`, `/api/legacy-tasks`, `/api/instances`, `/api/background-tasks`, `/api/advisor/status` | panels |
| POST | `/api/shutdown`, `/api/switch-workspace`, `/api/browse`, `/api/workspace/file/open` | actions |
| POST | `/api/browser/result`, `/api/browser/detect-ui`, `/api/browser/update-instance`, `/api/browser/macros` | browser control |

### SSE frame types

`status`, `agent_event`, `error`, `permission_required`, `question_required`,
`legacy-plan-approval_required`, `browser_control_required`, `subagents_update`, `tool_progress`,
`chat_turn_status`, `chat_replay_gap`.

`agent_event.event.type` values: `text` (`content`), `reasoning` (`content`), `tool_start`
(`toolCall.name`, `toolCall.args`, `description`), `tool_end` (`toolResult.name`, `toolResult.isError`,
`toolResult.result`), `token_usage` (`promptTokens`, `completionTokens`), `done`, `error`,
`system`, `ask_question`.

## Test-enforced asset contract

`tests/chromeSidepanelAssets.test.ts`, `tests/chromeExtensionHardening.test.ts`,
`tests/releaseExtensions.test.ts` pin file names, DOM ids, function names and CSS markers.
The rewrite must satisfy them verbatim; they are the definition of done.

- Manifest: MV3, `permissions` includes `sidePanel`, `side_panel.default_path = "sidepanel.html"`,
  `background.service_worker = "background.js"`, semver version.
- HTML: `> 8` `<script src>` entries, all existing; includes `sidepanel-context.js` and
  `sidepanel-config.js`; stylesheet order `sidepanel.css` then `ui-refresh.css`; `app-header` starts
  hidden; no `INITIALIZE ENGINE`, `LAUNCH SESSION`, `Orchestration Mode`; required ids:
  `connection-hint`, `btn-retry-connect`, `app-header`, `btn-toggle-token`, `context-meter`,
  `btn-context-compact`, `btn-refresh-compaction`, `compaction-history-list`,
  `model-provider-select`, `model-catalog-select`, `model-catalog-status`, `btn-refresh-models`,
  `btn-apply-preset`, `new-preset-name`, `btn-create-preset`; seven `<select id="…" data-rui-select>`:
  `quick-preset-select`, `quick-workspace-select`, `input-preset-select`, `model-preset`,
  `setting-concurrency`, `model-provider-select`, `model-catalog-select`.
- `sidepanel.js` markers: `async function bootSidepanel(`, `async function connectWithToken(`,
  `void bootSidepanel();`, `function startStatusMonitor(`, `STATUS_CHECK_CONNECTED_MS = 20000`,
  `STATUS_CHECK_DISCONNECTED_MS = 5000`, `document.addEventListener("visibilitychange"`,
  `function setConnectionStatus(`, `handleAuthFailure`, `data.type === "error"`,
  `function setHeaderVisible(`, `setHeaderVisible(false)`, `setHeaderVisible(true)`,
  `async function diagnoseLocalAuth()`, `console.warn("[auth] extension-token bootstrap ->"`,
  `async function fetchLocalCoreToken()`, `/api/auth/extension-token`,
  `requestExtensionToken("POST")`, `async function refreshLocalToken()`,
  `if (!probe || probe.unauthorized) {`, `if (await refreshLocalToken()) probe = await probeCoreStatus();`,
  `if (await refreshLocalToken()) void bootSidepanel(true);`, `tool-copy-btn`,
  `data.initialCheckedIndices`, `createAuthorizedEventStream(sseUrl)`,
  `targetUrl.origin !== new URL(BASE_URL).origin`; must not contain `launchWelcomeSession`,
  `params.set("token", apiToken)`, `setInterval(checkServerStatus`, `setup screen`.
- `sidepanel.src.css` must not contain `.mode-card`.
- `ui-refresh.css`: no hardcoded hex colours, must contain `--ui-accent-rgb`, `:focus-visible`,
  `.rui-select-trigger`, `.rui-toast`.
- Module markers: monitor (`monitorEscape`, `${monitorEscape(t.command)}`, `if (document.hidden) return;`),
  vision (`visionEscape`, `${visionEscape(el.label)}`, `VISION_FIELD_LABELS`),
  markdown (`const mdEscape =`, `${mdEscape(command)}`),
  browser (`LOCAL_CONTROL_ID`, `isLocalBrowserControl(`, `if (isLocalBrowserControl(controlId)) return;`),
  ui (`copyToClipboard(`, `msg-copy-btn`, `inputType === "password"`, `initialCheckedIndices`),
  select (`role`, `aria-expanded`, `listbox`, `"ArrowDown"`, `new Event("change"`),
  toast (`aria-live`, `role`, `Tab`, `overlay.dataset.dismissable`),
  context (compaction endpoints, `contextWindowLimit`), config (three config endpoints).

## Module layout

`sidepanel.js` owns the shell: constants, fetch wrapper, auth, boot, status monitor, SSE dispatch,
chat send/abort, overlays plumbing. Leaf modules are additive and defensive: they read `window.SA`
helpers and never require the network at load time.

Shared globals (`window.SA`): `baseUrl`, `apiFetch(path, init)`, `getToken()`, `setToken()`,
`getSessionId()`, `state`, `on(event, handler)`, `emit(event, detail)`, `escapeHtml(value)`,
`formatTime(ms)`, `toast(message, kind)`, `panels`.

## Verification

1. `bun scripts/verify-extension-js.mjs` — syntax gate for every extension script.
2. `bun scripts/build-extension-css.ts` — regenerate `sidepanel.css`, must print `BUN_EXTENSION_CSS_OK`.
3. `bunx vitest run tests/chromeSidepanelAssets.test.ts tests/chromeExtensionHardening.test.ts tests/releaseExtensions.test.ts tests/extensionLoopbackAuth.test.ts`
4. `bun scripts/release-sidepanel.mjs` — packaging integrity.
