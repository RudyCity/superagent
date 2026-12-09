# Visual Content Contract v1

Status: implemented in Core (`src/core/content/`), consumed by T-Line, the Chrome sidepanel, the CLI policy and MCP prompts. Additive and versioned; no client is forced to render it.

## Why

The Core serves four rendering surfaces with different capabilities: terminal (plain text), Chrome sidepanel (DOM), T-Line (rich React renderer) and MCP hosts (unknown UI). Rendering therefore stays in each client; the Core owns **one portable payload** and a **surface policy** that allows or forbids emitting it.

## Wire format

Agent output stays normal markdown. A visual block is a fenced code block whose language is one of:

| Fence | Body | Purpose |
|---|---|---|
| ` ```chart ` | JSON object | bar, line, area, sparkline, donut, kpi |
| ` ```card ` | JSON object | stat, progress, comparison, timeline, facts |
| ` ```mermaid ` / ` ```flowchart ` / ` ```sequence ` | diagram source | flowchart or sequence subset |
| ` ```svg ` | static SVG markup | inline diagram |

Every JSON body may carry `"v":1`; absent means v1. A body with a newer version is **rejected**, not guessed.

```json
{"v":1,"type":"line","title":"Latency","unit":"ms",
 "labels":["mon","tue"],"series":[{"name":"p50","values":[10,12]},{"name":"p95","values":[40,55]}]}
```

```json
{"v":1,"type":"stat","title":"MRR","value":"12,400","unit":"USD","delta":"+18%","trend":[6,7,8]}
```

## Limits (enforced in Core, mirrored by clients)

| Limit | Value |
|---|---|
| points per series / data series | 40 |
| series per chart | 6 |
| card items | 24 |
| SVG block | 200,000 bytes |
| spec characters | 60,000 |

Series shorter than `labels` are trimmed to the shortest length; labels are padded with ordinal placeholders so clients never render misaligned data.

## Validation and fallback

`extractVisualBlocks(markdown)` returns `{ blocks, warnings }`. It never mutates the markdown. An invalid, over-limit, unsafe or future-version body produces a warning and the original fence stays in the text, so every client degrades to a code block instead of losing information.

Warning codes: `malformed-fence`, `invalid-spec`, `unsupported-version`, `over-limit`, `unsafe-svg`.

## Security

- The Core never renders and never returns HTML for chart/card blocks; specs are inert JSON.
- ` ```svg ` is rejected when it exceeds the byte cap, contains `<script`, or carries inline `on*=` handlers. Clients **must still sanitize** (T-Line uses DOMPurify's SVG profile) before inserting markup into the DOM.
- Unknown keys are dropped during normalisation, so an agent cannot smuggle markup into a chart spec.

## Surface policy

`buildVisualContentPolicy(resolveVisualSurface(clientMode))` is appended to the system prompt by `ContextBuilder` whenever the host sets `agent.visualContentSurface`:

| Surface | Set by | Policy |
|---|---|---|
| `tline` | server chat agent, T-Line task runtime | rich fences allowed |
| `chrome` | chrome-extension chat agent | rich fences allowed |
| `cli` | `cliMain.tsx` agent, fast-path workspace context | fences forbidden; plain numbers |
| `mcp` | MCP execution agent | fences optional, numbers repeated in prose |
| unknown | anything else | neutral (optional fences, prose keeps the number) |

## Capability advert

`GET /api/tline/capabilities` now includes an additive object; `schemaVersion` stays `1` because an older desktop ignores unknown fields:

```json
{"render":{"visualContent":1,"kinds":["chart","card","diagram","svg"],
  "chartTypes":["bar","line","area","sparkline","donut","kpi"],
  "cardTypes":["stat","progress","comparison","timeline","facts"],
  "diagramFormats":["flowchart","sequence"],
  "limits":{"points":40,"series":6,"items":24,"svgBytes":200000,"specChars":60000}}}
```

Clients that do not see this object keep their existing behaviour (T-Line already parses fences; the Chrome sidepanel shows unknown fences as code).

## Shared conformance fixtures

`tests/fixtures/visual-content-v1/conformance.json` is the cross-client contract test: valid/invalid chart, card, diagram and SVG cases with expected results. T-Line and the Chrome sidepanel must reuse the same file when they add renderers, so the three implementations cannot drift.

## Implementation map

| Piece | File |
|---|---|
| parser, validation, limits, capability descriptor | `src/core/content/visualBlocks.ts` |
| per-surface prompt policy | `src/core/content/visualContentPolicy.ts` |
| prompt injection | `src/core/agent/ContextBuilder.ts`, `src/core/agent/GuidelineLoader.ts` |
| capability advert | `src/core/channels/tlineCapabilities.ts` |
| contract tests | `tests/visualBlocks.test.ts` |

## History transport (P1)

`GET /api/history` now attaches `blocks: VisualBlock[]` to assistant/user rows that contain visual fences, leaving `content` byte-identical. Clients that do not read `blocks` keep rendering the markdown, and no database migration is required because the projection is computed at read time (`attachVisualBlocks`). The same helper is available for any future transport.

## Chrome sidepanel renderer (P1)

`chrome-extension/sidepanel-markdown.js` renders the portable subset directly:

| Fence | Rendered | Fallback |
|---|---|---|
| `chart` | bar, line, sparkline, kpi | code block |
| `card` | stat, progress, facts | code block |
| `mermaid` / `svg` | not yet | code block |

All model text is escaped before markup is built, `v>1` degrades to the raw fence, and the styles live in `sidepanel.src.css` (rebuild with `bun run ext:css`).

## MCP bridge (P2)

`superagent_visual_blocks` (safe, read-only) parses markdown and returns `{visualContent, capabilities, blocks, warnings, truncated, totalBlocks}` as inert JSON. Hosts that cannot render simply show the original text; hosts that can render use the same contract instead of re-parsing fences.

## Not covered yet

CLI ASCII rendering is intentionally absent: the CLI surface policy forbids visual fences and prints plain text. MCP hosts still decide their own rendering. Neither blocks the Core contract.
