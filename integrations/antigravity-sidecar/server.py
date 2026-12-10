#!/usr/bin/env python3
"""Antigravity SDK sidecar: OpenAI-compatible HTTP shim for SuperAgent.

Spike (Option C): exposes the Google Antigravity Python SDK
(``google-antigravity`` on PyPI) behind the OpenAI-compatible endpoints
that SuperAgent's plugin-provider path already speaks:

    GET  /v1/models            -> model list (OpenAI shape)
    POST /v1/chat/completions  -> chat completion (streaming SSE or JSON)
    GET  /health               -> liveness + mode info

Modes
-----
mock (default)
    No SDK, no credentials, no network. Echoes a canned reply so the
    SuperAgent provider wiring can be smoke-tested end to end.
real
    Imports ``google.antigravity`` and drives a real ``Agent`` per
    request. Requires the SDK installed plus either ``GEMINI_API_KEY``
    (Gemini API) or Vertex AI ADC (``GOOGLE_CLOUD_PROJECT`` +
    ``gcloud auth application-default login``). See README.md.

Honest limitation of this spike: SuperAgent sends its own tool
definitions in the request, but the Antigravity agent runs its own
built-in tool loop internally. Tool calls requested by SuperAgent are
NOT forwarded into the SDK agent; the sidecar only translates the
conversation text in/out. Treat this as a text-in/text-out bridge,
not a tool-faithful provider.

Stdlib only (http.server) so it runs anywhere Python 3.11+ does.
Binds to 127.0.0.1 by default; set ANTIGRAVITY_SIDECAR_HOST to change.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = os.environ.get("ANTIGRAVITY_SIDECAR_HOST", "127.0.0.1")
PORT = int(os.environ.get("ANTIGRAVITY_SIDECAR_PORT", "8765"))
MODE = os.environ.get("ANTIGRAVITY_SIDECAR_MODE", "mock").lower()
WORKSPACE = os.environ.get("ANTIGRAVITY_SIDECAR_WORKSPACE", os.getcwd())
MODEL_ID = os.environ.get("ANTIGRAVITY_SIDECAR_MODEL", "antigravity")

# ---------------------------------------------------------------------------
# Real-mode agent (lazy import so mock mode never needs the SDK installed)
# ---------------------------------------------------------------------------


def _run_real_agent(prompt: str) -> str:
    """Drive one Antigravity SDK agent turn and return its text reply."""
    from google.antigravity import Agent, LocalAgentConfig  # type: ignore
    from google.antigravity.types import GeminiModel  # type: ignore

    async def _main() -> str:
        config = LocalAgentConfig(
            workspaces=[WORKSPACE],
            model=GeminiModel.GEMINI_3_1_PRO,  # enum verified against SDK 0.1.x docs
        )
        async with Agent(config) as agent:
            response = await agent.chat(prompt)
            return str(response)

    return asyncio.run(_main())


def _sdk_available() -> bool:
    try:
        import google.antigravity  # noqa: F401

        return True
    except Exception:
        return False


# ---------------------------------------------------------------------------
# Request translation helpers
# ---------------------------------------------------------------------------


def _flatten_messages(messages: list) -> str:
    """Flatten OpenAI-style messages into a single prompt for the agent."""
    parts: list[str] = []
    for msg in messages or []:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role", "user"))
        content = msg.get("content", "")
        if isinstance(content, list):
            text = "".join(
                str(p.get("text", "")) for p in content if isinstance(p, dict)
            )
        else:
            text = str(content)
        if role == "system":
            parts.append(f"[system]\n{text}")
        elif role == "assistant":
            parts.append(f"[assistant]\n{text}")
        else:
            parts.append(text)
    return "\n\n".join(p for p in parts if p.strip())


def _completion_text(prompt: str) -> str:
    if MODE == "real":
        return _run_real_agent(prompt)
    return (
        "[antigravity-sidecar mock] "
        f"mode={MODE} sdk_available={_sdk_available()} "
        f"workspace={WORKSPACE} prompt_chars={len(prompt)}. "
        "Set ANTIGRAVITY_SIDECAR_MODE=real (with google-antigravity "
        "installed and GEMINI_API_KEY or Vertex ADC configured) for "
        "live agent replies."
    )


# ---------------------------------------------------------------------------
# HTTP handler
# ---------------------------------------------------------------------------


class Handler(BaseHTTPRequestHandler):
    server_version = "AntigravitySidecar/0.1"
    # HTTP/1.1 + manual chunked encoding for SSE: without a terminating
    # chunk (or Content-Length) clients hang waiting for more body.
    protocol_version = "HTTP/1.1"

    # Silence default stderr access log noise; keep errors visible.
    def log_message(self, fmt: str, *args) -> None:  # noqa: A003
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        if self.path in ("/health", "/v1/health"):
            self._send_json(
                200,
                {
                    "ok": True,
                    "mode": MODE,
                    "sdk_available": _sdk_available(),
                    "model": MODEL_ID,
                    "workspace": WORKSPACE,
                },
            )
            return
        if self.path in ("/v1/models", "/models"):
            self._send_json(
                200,
                {
                    "object": "list",
                    "data": [
                        {
                            "id": MODEL_ID,
                            "object": "model",
                            "created": int(time.time()),
                            "owned_by": "antigravity-sidecar",
                        }
                    ],
                },
            )
            return
        self._send_json(404, {"error": {"message": f"not found: {self.path}"}})

    def do_POST(self) -> None:  # noqa: N802
        if self.path not in ("/v1/chat/completions", "/chat/completions"):
            self._send_json(404, {"error": {"message": f"not found: {self.path}"}})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            req = json.loads(raw.decode("utf-8") or "{}")
        except Exception as exc:  # malformed JSON body
            self._send_json(400, {"error": {"message": f"invalid JSON body: {exc}"}})
            return

        prompt = _flatten_messages(req.get("messages") or [])
        model = str(req.get("model") or MODEL_ID)
        stream = bool(req.get("stream"))
        completion_id = f"chatcmpl-{uuid.uuid4().hex[:24]}"
        created = int(time.time())

        try:
            text = _completion_text(prompt)
        except Exception as exc:
            self._send_json(
                502,
                {"error": {"message": f"antigravity agent failed: {exc}", "type": "upstream_error"}},
            )
            return

        if not stream:
            self._send_json(
                200,
                {
                    "id": completion_id,
                    "object": "chat.completion",
                    "created": created,
                    "model": model,
                    "choices": [
                        {
                            "index": 0,
                            "message": {"role": "assistant", "content": text},
                            "finish_reason": "stop",
                        }
                    ],
                    "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
                },
            )
            return

        # Streaming: SSE chunks in OpenAI shape, then [DONE].
        # Manual chunked transfer-encoding: each write is one chunk and
        # the terminating 0-length chunk ends the body cleanly.
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()

        def _write_chunked(data: bytes) -> None:
            self.wfile.write(f"{len(data):X}\r\n".encode("ascii"))
            self.wfile.write(data)
            self.wfile.write(b"\r\n")
            self.wfile.flush()

        def _chunk(delta: dict, finish=None) -> bytes:
            payload = {
                "id": completion_id,
                "object": "chat.completion.chunk",
                "created": created,
                "model": model,
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
            }
            return f"data: {json.dumps(payload)}\n\n".encode("utf-8")

        try:
            _write_chunked(_chunk({"role": "assistant"}))
            # Word-ish chunking so clients exercise their streaming path.
            words = text.split(" ")
            buf: list[str] = []
            for i, word in enumerate(words):
                buf.append(word)
                if len(buf) >= 8 or i == len(words) - 1:
                    _write_chunked(_chunk({"content": " ".join(buf) + (" " if i < len(words) - 1 else "")}))
                    buf = []
            _write_chunked(_chunk({}, finish="stop"))
            _write_chunked(b"data: [DONE]\n\n")
            _write_chunked(b"")  # terminating chunk
        except (BrokenPipeError, ConnectionResetError):
            pass  # client went away; nothing to do


def main() -> None:
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(
        f"antigravity-sidecar listening on http://{HOST}:{PORT} "
        f"mode={MODE} sdk_available={_sdk_available()} workspace={WORKSPACE}",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
