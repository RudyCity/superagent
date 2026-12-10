# Antigravity SDK sidecar (spike — Option C)

Exposes the **Google Antigravity Python SDK** (`google-antigravity` on PyPI)
behind the OpenAI-compatible HTTP API that SuperAgent's plugin-provider
path already speaks, so Antigravity can be selected as a model provider
(`antigravity@antigravity`) without touching the agent loop.

## How it fits

```
SuperAgent agent loop (streamText)
  -> plugin provider "antigravity"  (plugins/antigravity/plugin.json)
  -> createOpenAI({ baseURL: http://127.0.0.1:8765/v1 }).chat(model)
  -> this sidecar (server.py, stdlib http.server)
  -> google.antigravity Agent (real mode) / canned reply (mock mode)
```

SuperAgent side, verified in code:

- `src/core/plugins/manifest.ts` — `PluginProviderContribution`
  (`id`, `label`, `description`, `baseUrl`, `envKeys`, `headers`).
- `src/core/config/models.ts` — `resolvePluginProviderConfig()` +
  `createPluginProviderModel()` build an OpenAI-compatible model from
  the plugin contribution; `getModel()` routes `antigravity/<model>`
  and provider `antigravity` there.
- Credentials come from `model-config.json` profiles, never env
  (project rule). The sidecar ignores the bearer token; auth to Google
  happens inside the SDK process.

## Run it

Mock mode (default — no SDK, no credentials, no network):

```bash
python integrations/antigravity-sidecar/server.py
# antigravity-sidecar listening on http://127.0.0.1:8765 mode=mock ...
```

Smoke test:

```bash
curl http://127.0.0.1:8765/health
curl http://127.0.0.1:8765/v1/models
curl -X POST http://127.0.0.1:8765/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"antigravity","messages":[{"role":"user","content":"hello"}],"stream":true}'
```

Real mode (needs the SDK + Google credentials):

```bash
python -m venv integrations/antigravity-sidecar/.venv
integrations/antigravity-sidecar/.venv\Scripts\activate   # Windows
pip install -r integrations/antigravity-sidecar/requirements.txt
set ANTIGRAVITY_SIDECAR_MODE=real
set GEMINI_API_KEY=...            # or Vertex AI ADC, see below
python integrations/antigravity-sidecar/server.py
```

Auth options for the SDK (per official docs):

- **Gemini API:** set `GEMINI_API_KEY`.
- **Vertex AI:** `gcloud auth application-default login`, then set
  `GOOGLE_CLOUD_PROJECT` (and optionally `GOOGLE_CLOUD_LOCATION`,
  default `us-central1`).

## Use from SuperAgent

1. Start the sidecar (above).
2. Make sure the plugin is discovered (bundled `plugins/` folder).
3. Select the model as `antigravity@antigravity` (provider@model), or
   add a profile in `model-config.json`:

```json
{ "id": "antigravity", "provider": "antigravity", "model": "antigravity", "apiKey": "unused" }
```

## Honest limitations (spike scope)

- **Text bridge only.** SuperAgent sends its own tool definitions, but
  the Antigravity agent runs its own internal tool loop. Tool calls
  requested by SuperAgent are not forwarded into the SDK agent, and
  tool results coming back are flattened into the prompt text.
- **Two agent loops.** SuperAgent's loop drives; Antigravity's loop
  also drives internally. Expect latency and behavior surprises.
- **One agent per request** in real mode (no session reuse yet).
- **Mock by default.** Real mode fails loudly (502) if the SDK or
  credentials are missing — it never silently falls back to mock.

## Env knobs

| Variable | Default | Meaning |
|---|---|---|
| `ANTIGRAVITY_SIDECAR_HOST` | `127.0.0.1` | Bind address |
| `ANTIGRAVITY_SIDECAR_PORT` | `8765` | Bind port |
| `ANTIGRAVITY_SIDECAR_MODE` | `mock` | `mock` or `real` |
| `ANTIGRAVITY_SIDECAR_WORKSPACE` | cwd | Workspace given to the SDK agent |
| `ANTIGRAVITY_SIDECAR_MODEL` | `antigravity` | Model id advertised on `/v1/models` |
