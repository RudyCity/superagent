# Vision Perception Engines (Chrome)

`control_chrome_vision` runs two engines. The default needs **no Python and no model**.

| Engine | Command | Needs | Speed | Use when |
| --- | --- | --- | --- | --- |
| `dom` (default) | `perceive_page` (engine omitted or `dom`) | Chrome CDP only | ~5 ms + screenshot | Normal web apps: forms, tables, nav, dialogs, shadow-DOM-free pages |
| `ui-detr` | `engine: "ui-detr"` | Python 3.10–3.13 venv + wheels + 535 MB weights + daemon on `127.0.0.1:8095` | 1–3 s on CPU | Canvas/WebGL pages, closed shadow DOM, visual-only UIs |
| `auto` | `engine: "auto"` (schema default is `auto`) | DOM path always; UI-DETR only when ready | fast, falls back | Leave this on: it prefers DOM and only calls UI-DETR when the page has `<2` DOM targets or canvas covers ≥60% of the viewport |

## DOM engine (always available)

- Reads the live page through `Runtime.evaluate` + CDP; keeps only visible, non-`aria-hidden`
  interactive elements (`a`, `button`, `input`, `select`, `textarea`, `summary`, ARIA roles,
  `contenteditable`), capped at 200.
- Every element keeps its real selector (`#pay`, `input[name="email"]`, nth-of-type path),
  label (`aria-label`/`alt`/`title`/`<label>`/text/placeholder), viewport box and center.
- Set-of-Mark badges are drawn with `@napi-rs/canvas` and returned as a data URL.
- `click_id` / `type_id` resolve through the same cached perception; the existing
  selector-revalidation path guarantees the page did not change under the click.
- Measured on this machine: `collectDomSom` 4 ms, overlay + screenshot ~200 ms, 7/7 visible
  elements on a fixture, offscreen hidden elements skipped, canvas-only page → `canvasRatio 1.0`
  → `shouldFallbackToUiDetr = true`.
- Measured UI-DETR-1 on the same machine (CPU, 1600px): first call **20–23 s** (includes model
  load), warm calls **~16 s** per image. That is why `auto` only calls it for canvas/visual-only
  pages; the DOM path answers in milliseconds.

## UI-DETR-1 fallback (optional)

```bash
# 1. Build an isolated Python 3.11 venv (auto-detected by the runtime)
bun scripts/setup-vision-venv.ts

# 2. Optional: pre-download the ~535 MB weights
bun scripts/setup-vision-venv.ts --download-model

# 3. Verify, then restart Core
bun scripts/setup-vision-venv.ts --check
control_chrome_vision command="status"
```

- The venv lives at `<repo>/.superagent-vision-venv`; `visionPythonRuntime.ts` only selects it
  when `torch`, `rfdetr`, `transformers`, `PIL` and `numpy` are all importable (a half-built venv
  never shadows a working interpreter).
- `SUPERAGENT_VISION_PYTHON` overrides discovery explicitly and is never silently replaced.
- Core spawns the daemon with the resolved interpreter: `python scripts/vision_server.py 8095`.
- Status output reports engines, daemon state, model and the resolved Python runtime.

## Cache and git hygiene

- Weights live in `<repo>/.hf-cache` by default (a spawned Python child can be confined to the
  workspace, so `~/.cache/huggingface` is not always writable). Override with `HF_HOME`.
- `.superagent-vision-venv/` and `.hf-cache/` are git-ignored; neither ships in releases.

## Download offer (all clients: Chrome sidepanel, T-Line, CLI)

The visual fallback is optional, so it is never downloaded silently. When `ui-detr` is needed but
the venv/wheels/weights are missing:

1. `perceive_page` (engine `auto`/`ui-detr`) returns a `VISION_MODEL_OFFER` block instead of a bare
   error: size (~510 MB), both entry points, and the DOM-only alternative.
2. `control_chrome_vision command="setup"` reports readiness and repeats the offer. It only downloads
   when called with `download=true`.
3. The shared prompt rule `VISION_MODEL_OFFER` is part of both the Chrome prompt and the CLI/T-Line
   base prompt, so every client asks the user for approval before downloading (and reports
   "visual fallback unavailable" if declined).
4. The Chrome sidepanel Vision tab also shows a **model status row + “Download model (N MB)” button**
   backed by `GET /api/browser/vision-model/status` and `POST /api/browser/vision-model/download`.
   The button is the explicit consent (no auto-download), polling stops when weights are ready, and
   a toast reports success/failure. The same endpoints work for CLI/T-Line operators.
5. Per-task engine choice is part of the shared prompt: default `dom` (fast, no model, fewer tokens);
   `ui-detr` only when the DOM pass is blind (canvas/visual-only pages).

```bash
# agent path after user approval (weights only; venv/wheels must exist)
control_chrome_vision command="setup" download=true

# operator path (venv + wheels + weights, uses uv when available)
bun scripts/setup-vision-venv.ts --download-model

# operator path with an out-of-repo cache (e.g. %LOCALAPPDATA%)
bun scripts/setup-vision-venv.ts --download-model --cache-dir "$env:LOCALAPPDATA\superagent-vision\hf-cache"
```

## Tests

```bash
bunx vitest run tests/visionDomEngine.test.ts tests/chromeVisionDualTransport.test.ts \
  tests/managedVisionControl.test.ts tests/visionServer.test.ts
```

`visionServer.test.ts` self-skips when Python ML wheels are absent; it activates automatically
once the venv from the setup script is complete.
