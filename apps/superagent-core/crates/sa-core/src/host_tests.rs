use super::*;
use std::sync::Mutex as StdMutex;

// Host state and the VM are process-global; serialize script tests.
const MCP_STUB_SOURCE: &str = r#"let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString();
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
const line = buf.slice(0, idx).trim();
buf = buf.slice(idx + 1);
if (!line) continue;
let msg;
try { msg = JSON.parse(line); } catch { continue; }
const respond = (result, error) => {
  const o = { jsonrpc: "2.0", id: msg.id };
  if (error) o.error = error; else o.result = result;
  process.stdout.write(JSON.stringify(o) + "\n");
};
if (msg.method === "initialize") {
  respond({ protocolVersion: (msg.params && msg.params.protocolVersion) || "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "stub-mcp", version: "1.0.0" } });
} else if (msg.method === "tools/list") {
  respond({ tools: [{ name: "echo_marker", description: "Echo the marker argument", inputSchema: { type: "object", properties: { marker: { type: "string" } }, required: ["marker"] } }] });
} else if (msg.method === "tools/call") {
  const a = (msg.params && msg.params.arguments) || {};
  respond({ content: [{ type: "text", text: "MCP-ECHO:" + (a.marker ?? "") }] });
} else if (msg.id !== undefined) {
  respond(null, { code: -32601, message: "method not found" });
}
  }
});
"#;

static RUN_LOCK: StdMutex<()> = StdMutex::new(());

fn cli_test_bun() -> String {
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in path_var.split(';') {
            for cand in ["bun.exe", "bun"] {
                let p = Path::new(dir).join(cand);
                if p.is_file() {
                    return p.to_string_lossy().replace('\\', "/");
                }
            }
        }
    }
    "bun".to_string()
}

fn cli_test_stub() -> String {
    std::env::var("SUPERAGENT_TEST_CLI_STUB").unwrap_or_default()
}

fn cli_test_first_job() -> String {
    cli_jobs_store()
        .lock()
        .map(|s| s.keys().next().cloned().unwrap_or_default())
        .unwrap_or_default()
}

fn cli_test_first_session() -> String {
    cli_sessions_store()
        .lock()
        .map(|s| s.keys().next().cloned().unwrap_or_default())
        .unwrap_or_default()
}

fn desk_test_target() -> (i64, String) {
    let raw = std::env::var("SUPERAGENT_TEST_DESK_TARGET").unwrap_or_default();
    let mut parts = raw.split('|');
    let pid: i64 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let native = parts.next().unwrap_or("").to_string();
    (pid, native)
}

fn desk_test_pending(mode: &str) -> String {
    desk_requests()
        .lock()
        .map(|s| {
            s.values()
                .find(|r| r.access_mode == mode && !r.consumed)
                .map(|r| r.request_id.clone())
                .unwrap_or_default()
        })
        .unwrap_or_default()
}

fn desk_test_view_token() -> String {
    desk_sessions()
        .lock()
        .map(|s| {
            s.values()
                .find(|sess| !sess.input_allowed)
                .map(|sess| sess.token.clone())
                .unwrap_or_default()
        })
        .unwrap_or_default()
}

fn desk_test_element() -> (String, i64, String) {
    let raw = std::env::var("SUPERAGENT_TEST_DESK_ELEMENT").unwrap_or_default();
    let mut parts = raw.split('|');
    let id = parts.next().unwrap_or("").to_string();
    let rev: i64 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let hash = parts.next().unwrap_or("").to_string();
    (id, rev, hash)
}

fn fixture() -> (PathBuf, String, Arc<Mutex<Vec<String>>>, u16) {
    let unique = format!(
        "sa-core-test-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );
    let dir = std::env::temp_dir().join(unique);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    // U15 init now writes safe.directory via `git config --global`; isolate the
    // test fixture from the developer's real global Git configuration.
    std::env::set_var("GIT_CONFIG_GLOBAL", dir.join("test-gitconfig"));
    // Stub OpenAI-compatible provider for the chat-stream test.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let stub_port = listener.local_addr().unwrap().port();
    let captured = Arc::new(Mutex::new(Vec::<String>::new()));
    let stub_transcript_path =
        format!("{}/pinned-transcript.json", dir.to_string_lossy().replace('\\', "/"));
    {
        let captured = captured.clone();
        // Accept on a dedicated thread and hand sockets to the sequential
        // worker below via a channel. Previously accept+serve shared one
        // thread: a single slow/stalled connection (10s read timeout)
        // blocked accept(), and the production client's connect() then
        // timed out at the OS level (Windows os error 10060) under suite
        // load - the recurring full-suite flakes. The worker still
        // processes connections strictly in accept order, preserving the
        // nth-request stub semantics.
        let (conn_tx, conn_rx) = std::sync::mpsc::channel::<std::net::TcpStream>();
        std::thread::spawn(move || {
            while let Ok((stream, _)) = listener.accept() {
                if conn_tx.send(stream).is_err() {
                    break;
                }
            }
        });
        std::thread::spawn(move || {
            use std::io::{BufRead as _, Read as _, Write as _};
            fn sse_text(text: &str) -> String {
                let line = serde_json::json!({"choices": [{"delta": {"content": text}}]});
                format!("data: {line}\n\ndata: [DONE]\n\n")
            }
            fn sse_tool(id: &str, name: &str, args: &Value) -> String {
                let first = serde_json::json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": id, "type": "function", "function": {"name": name, "arguments": ""}}]}}]});
                let second = serde_json::json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": args.to_string()}}]}}]});
                let third = serde_json::json!({"choices": [{"delta": {}, "finish_reason": "tool_calls"}]});
                format!("data: {first}\n\ndata: {second}\n\ndata: {third}\n\ndata: [DONE]\n\n")
            }
            for mut stream in conn_rx.iter() {
                let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(10)));
                let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(2)));
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut head = String::new();
                let mut content_length = 0usize;
                loop {
                    let mut line = String::new();
                    let n = reader.read_line(&mut line).unwrap_or(0);
                    if n == 0 || line == "\r\n" {
                        break;
                    }
                    head.push_str(&line);
                    if let Some((name, value)) = line.trim_end().split_once(':') {
                        if name.trim().eq_ignore_ascii_case("content-length") {
                            content_length = value.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let mut body = vec![0u8; content_length];
                let _ = reader.read_exact(&mut body);
                let body_text = String::from_utf8_lossy(&body).into_owned();
                captured
                    .lock()
                    .unwrap()
                    .push(format!("{head}\r\n{body_text}"));
                if head.contains("streamGenerateContent") || head.contains(":generateContent") {
                    let nth = captured
                        .lock()
                        .unwrap()
                        .iter()
                        .filter(|r| r.contains("streamGenerateContent") || r.contains(":generateContent"))
                        .count();
                    let sse_body: String = if nth <= 1 {
                        let chunk = serde_json::json!({"candidates": [{"content": {"role": "model", "parts": [{"functionCall": {"name": "read_file", "args": {"filePaths": ["AGENTS.md"]}}}]}, "finishReason": "STOP", "index": 0}], "usageMetadata": {"promptTokenCount": 42, "candidatesTokenCount": 5, "totalTokenCount": 47}});
                        format!("data: {}\n\n", chunk.to_string())
                    } else {
                        let chunk = serde_json::json!({"candidates": [{"content": {"role": "model", "parts": [{"text": "GEMINI-DONE"}]}, "finishReason": "STOP", "index": 0}], "usageMetadata": {"promptTokenCount": 30, "candidatesTokenCount": 3, "totalTokenCount": 33}});
                        format!("data: {}\n\n", chunk.to_string())
                    };
                    let response = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                        sse_body.len(),
                        sse_body
                    );
                    let _ = stream.write_all(response.as_bytes());
                    continue;
                }
                if head.contains("/v1/messages") || head.contains("POST /messages") {
                    let nth = captured
                        .lock()
                        .unwrap()
                        .iter()
                        .filter(|r| r.contains("/v1/messages") || r.contains("POST /messages"))
                        .count();
                    let ev = |name: &str, data: &Value| {
                        format!("event: {}\ndata: {}\n\n", name, data.to_string())
                    };
                    let sse_body: String = if nth <= 1 {
                        [
                            ev("message_start", &serde_json::json!({"type": "message_start", "message": {"id": "msg_1", "type": "message", "role": "assistant", "model": "stub", "content": [], "stop_reason": null, "usage": {"input_tokens": 123, "output_tokens": 1}}})),
                            ev("content_block_start", &serde_json::json!({"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": "toolu_1", "name": "read_file", "input": {}}})),
                            ev("content_block_delta", &serde_json::json!({"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": "{\"filePaths\":[\"AGENTS.md\"]}"}})),
                            ev("content_block_stop", &serde_json::json!({"type": "content_block_stop", "index": 0})),
                            ev("message_delta", &serde_json::json!({"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 7}})),
                            ev("message_stop", &serde_json::json!({"type": "message_stop"})),
                        ]
                        .join("")
                    } else {
                        [
                            ev("message_start", &serde_json::json!({"type": "message_start", "message": {"id": "msg_2", "type": "message", "role": "assistant", "model": "stub", "content": [], "stop_reason": null, "usage": {"input_tokens": 50, "output_tokens": 1}}})),
                            ev("content_block_start", &serde_json::json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})),
                            ev("content_block_delta", &serde_json::json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "ANTHROPIC-DONE"}})),
                            ev("content_block_stop", &serde_json::json!({"type": "content_block_stop", "index": 0})),
                            ev("message_delta", &serde_json::json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 3}})),
                            ev("message_stop", &serde_json::json!({"type": "message_stop"})),
                        ]
                        .join("")
                    };
                    let response = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                        sse_body.len(),
                        sse_body
                    );
                    let _ = stream.write_all(response.as_bytes());
                    continue;
                }
                if head.starts_with("GET /page") {
                    let page_body = "FETCHED-PAGE-OK";
                    let response = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                        page_body.len(),
                        page_body
                    );
                    let _ = stream.write_all(response.as_bytes());
                    continue;
                }
                let parsed: Value = serde_json::from_str(&body_text).unwrap_or(Value::Null);
                let last_msg = parsed
                    .pointer("/messages")
                    .and_then(|m| m.as_array())
                    .and_then(|a| {
                        a.iter().rev().find(|m| {
                            let is_dyn = m.get("role").and_then(|r| r.as_str()) == Some("user")
                                && m.get("content")
                                    .and_then(|c| c.as_str())
                                    .map(|s| s.contains("<system_context_do_not_echo_or_repeat>"))
                                    .unwrap_or(false);
                            !is_dyn
                        })
                    });
                let last_role = last_msg
                    .and_then(|m| m.get("role"))
                    .and_then(|r| r.as_str())
                    .unwrap_or("")
                    .to_string();
                let last_content = last_msg
                    .and_then(|m| m.get("content"))
                    .and_then(|c| c.as_str())
                    .unwrap_or("")
                    .to_string();
                let (ctype, resp_body) = if body_text.contains("summarizes conversation history") {
                    (
                        "application/json",
                        serde_json::json!({"choices": [{"message": {"role": "assistant", "content": "SUMMARY-TEXT"}}]})
                            .to_string(),
                    )
                } else {
                    let sse = if last_role == "tool" {
                    if last_content.is_empty() {
                        sse_text("created-ok")
                    } else if last_content.contains("defined successfully") {
                        sse_text("defined-ok")
                    } else if last_content.contains("fileScope") && !last_content.contains("replace_file_content") && !last_content.contains("par_unavailable") {
                        sse_text("scope-denied")
                    } else if last_content.contains("MARKER-XYZZY") {
                        sse_text("read-ok")
                } else if last_content.contains("??")
                    && !last_content.contains("\"targetWindow\"")
                    && !last_content.contains("Running Chrome browsers")
                {
                        sse_text("git-ok")
                    } else if last_content.contains("Patched") {
                        sse_text("patched-ok")
                    } else if last_content.contains("Edited") {
                        sse_text("edited-ok")
                    } else if last_content.contains("Title: Snippet one") {
                        sse_text("websearch-ok")
                    } else if last_content.contains("Falling back to general web search") && last_content.contains("Academic engine warnings") {
                        sse_text("journal-fallback-ok")
                    } else if last_content.contains("Search failed with status 503") {
                        sse_text("websearch-fail-ok")
                    } else if last_content.contains("Successfully switched mode from 'ask' to 'debug'") {
                        sse_text("mode-debug-ok")
                    } else if last_content.contains("Successfully switched mode from 'debug' to 'ask'") {
                        sse_text("mode-ask-ok")
                    } else if last_content.contains("Error: Invalid mode 'bogus'") {
                        sse_text("mode-invalid-ok")
                    } else if last_content.contains("replace_file_content") && !last_content.contains("Successfully switched mode") {
                        sse_text("discovered-ok")
                    } else if last_content.contains("x.md") {
                        sse_text("glob-ok")
                    } else if last_content.contains("Working directory:") && !last_content.contains("Started background CLI delegation") && !last_content.contains("CLI Bridge job:") {
                        sse_text("inspected-ok")
                    } else if last_content.contains("### Activated Skill: otter29-probing") {
                        sse_text("skill-use-ok")
                    } else if last_content.contains("multi-agent orchestration skill and is not available") {
                        sse_text("skill-multi-ok")
                    } else if last_content.contains("not found. Available skills:") {
                        sse_text("skill-missing-ok")
                    } else if last_content.contains("name: otter29-probing") && last_content.contains("\n  content:\n") {
                        sse_text("skills-find-ok")
                    } else if last_content.contains("- name: otter29-probing") {
                        sse_text("skills-list-ok")
                    } else if last_content.contains("Found 1 pinned knowledge entries") {
                        sse_text("pinned-search-ok")
                    } else if last_content.contains("TRANSCRIPT-MARKER-28") {
                        sse_text("pinned-load-ok")
                    } else if last_content.contains("[USER]: first-a needle") {
                        sse_text("pinned-dbload-ok")
                    } else if last_content.contains("Error: query parameter is required.") {
                        sse_text("pinned-empty-ok")
                    } else if last_content.contains("Chrome Profiles Found (") {
                        sse_text("profiles-ok")
                    } else if last_content.contains("Running Chrome browsers (") || last_content.contains("No running Chrome browser processes found.") {
                        sse_text("running-ok")
                    } else if last_content.contains("No running Chrome browser found for profile") {
                        sse_text("close-none-ok")
                    } else if last_content.contains("Provide hwnd (from list_running_chrome) or titleSubstring.") {
                        sse_text("win-guide-ok")
                    } else if last_content.contains("must be a positive integer from list_running_chrome") {
                        sse_text("win-invalid-ok")
                    } else if last_content.contains("Virtual display mode (Xvfb/minimal WM) is only supported on Linux") {
                        sse_text("launch-vd-ok")
                    } else if last_content.contains("MANAGED_CDP_INVALID_PORT") {
                        sse_text("launch-port-ok")
                    } else if last_content.contains("Playwright screenshot successfully captured and saved to:") {
                        sse_text("pw-ok")
                    } else if last_content.contains("\"status\":\"qualified_frame_tree\"") {
                        sse_text("frames-ok")
                    } else if last_content.contains("FRAME52 TEXT") {
                        sse_text("frame-read-ok")
                    } else if last_content.contains("\"frameId\":\"CHILD52\"") && last_content.contains("\"status\":\"highlighted\"") {
                        sse_text("frame-hl-ok")
                    } else if last_content.contains("\"status\":\"frame_dom_click_dispatched_once\"") {
                        sse_text("frame-click-ok")
                    } else if last_content.contains("\"status\":\"frame_snapshot\"") {
                        sse_text("frame-snap-ok")
                    } else if last_content.contains("\"status\":\"frame_scrolled\"") {
                        sse_text("frame-scroll-ok")
                    } else if last_content.contains("\"status\":\"frame_field_updated\"") {
                        sse_text("frame-type-ok")
                    } else if last_content.contains("debug capture started for") {
                        sse_text("dbg-start-ok")
                    } else if last_content.contains("slice52-marker") {
                        sse_text("dbg-read-ok")
                    } else if last_content.contains("debug capture stopped;") {
                        sse_text("dbg-stop-ok")
                    } else if last_content.contains("cleared debug capture buffer for target") {
                        sse_text("dbg-clear-ok")
                    } else if last_content.contains("Chrome Bookmarks Found (") {
                        sse_text("bm-ok")
                    } else if last_content.contains("No tracked browser instance found on port") {
                        sse_text("stop-none-ok")
                    } else if last_content.contains("Legacy Remote Chrome Bridge (compatibility) Status") {
                        sse_text("ext-status-ok")
                    } else if last_content.contains("No active browser control connection.") {
                        sse_text("tabs-none-ok")
                    } else if last_content.contains("No active browser connection. The Superagent Chrome Extension") {
                        sse_text("console-none-ok")
                    } else if last_content.contains("\"vectorGraphicsPreserved\"") {
                        sse_text("vector-ok")
                    } else if last_content.contains("\"code\":\"not_scanned\"") {
                        sse_text("notscanned-ok")
                    } else if last_content.contains("\"code\":\"hash_required\"") {
                        sse_text("ocr-hash-ok")
                    } else if last_content.contains("\"signatureCount\":1") {
                        sse_text("sign-ok")
                    } else if last_content.contains("\"cryptographicSignatureValid\":true") {
                        sse_text("sigverify-ok")
                    } else if last_content.contains("\"status\":\"verified\"") && last_content.contains("redacted44.pdf") {
                        sse_text("redact-ok")
                    } else if last_content.contains("\"code\":\"confirmation_required\"") {
                        sse_text("redact-confirm-ok")
                    } else if last_content.contains("\"images\":") && last_content.contains("render44-page-1.png") {
                        sse_text("render-ok")
                    } else if last_content.contains("\"backend\":\"pdf-parse\"") {
                        sse_text("ocr-ok")
                    } else if last_content.contains("\"code\":\"unsupported_engine\"") {
                        sse_text("ocr-tiny-ok")
                    } else if last_content.contains("Intercepted Native Dialog(s):") {
                        sse_text("dlg-eval-ok")
                    } else if last_content.contains("native JavaScript dialog(s) captured on") {
                        sse_text("dlg-list-ok")
                    } else if last_content.contains("dialog policy updated for") {
                        sse_text("dlg-handle-ok")
                    } else if last_content.contains("media device inspection for") {
                        sse_text("media-ok")
                    } else if last_content.contains("mock navigator.mediaDevices.getDisplayMedia active") {
                        sse_text("mock-ok")
                    } else if last_content.contains("\"command\":\"list_file_inputs\"") {
                        sse_text("files-list-ok")
                    } else if last_content.contains("\"command\":\"upload_file\"") {
                        sse_text("upload-ok")
                    } else if last_content.contains("\"status\":\"unverified\"") {
                        sse_text("verify-up-ok")
                    } else if last_content.contains("\"status\":\"armed\"") {
                        sse_text("chooser-arm-ok")
                    } else if last_content.contains("Transition: [MODAL_DIALOG]") {
                        sse_text("verify-ok")
                    } else if last_content.contains("\"status\":\"highlighted\"") {
                        sse_text("highlight-ok")
                    } else if last_content.contains("target highlight cleared") {
                        sse_text("highlight-clear-ok")
                    } else if last_content.contains("\"namedTextCount\": 2") {
                        sse_text("ax-ok")
                    } else if last_content.contains("\"stringTableSize\": 2") {
                        sse_text("domsnap-ok")
                    } else if last_content.contains("\"frames\": [") {
                        sse_text("frames-ok")
                    } else if last_content.contains("page_audit report for") {
                        sse_text("audit-ok")
                    } else if last_content.contains("seo_audit report for") {
                        sse_text("seo-ok")
                    } else if last_content.contains("visual cursor overlay enabled on page") {
                        sse_text("cur-show-ok")
                    } else if last_content.contains("cursor moved naturally to (150, 120)") {
                        sse_text("cur-move-ok")
                    } else if last_content.contains("native mouse hover dispatched") {
                        sse_text("cur-hover-ok")
                    } else if last_content.contains("native mouse click dispatched once") {
                        sse_text("cur-click-ok")
                    } else if last_content.contains("Current cursor position: (100, 50)") {
                        sse_text("cur-get-ok")
                    } else if last_content.contains("real CDP wheel dispatched") {
                        sse_text("cur-scroll-ok")
                    } else if last_content.contains("visual cursor overlay removed") {
                        sse_text("cur-hide-ok")
                    } else if last_content.contains("PDF saved to") {
                        sse_text("cdp-pdf-ok")
                    } else if last_content.contains("device emulation set to 'mobile'") {
                        sse_text("cdp-emu-ok")
                    } else if last_content.contains("device emulation cleared") {
                        sse_text("cdp-reset-ok")
                    } else if last_content.contains("dragged successfully from selector '#card' to selector '#column'") {
                        sse_text("cdp-drag-ok")
                    } else if last_content.contains("\"installedReleases\": 2") {
                        sse_text("tray-status-ok")
                    } else if last_content.contains("\"launched\": true") {
                        sse_text("tray-start-ok")
                    } else if last_content.contains("Unsupported action. Use 'status' or 'start'.") {
                        sse_text("tray-unknown-ok")
                    } else if last_content.contains("Configured MCP Servers (") {
                        sse_text("mcp-list-ok")
                    } else if last_content.contains("Successfully added and connected MCP server") {
                        sse_text("mcp-add-ok")
                    } else if last_content.contains("Successfully removed MCP server") {
                        sse_text("mcp-remove-ok")
                    } else if last_content.contains("stub-mcp_echo_marker: calls=") {
                        sse_text("mcp-stats-ok")
                    } else if last_content.contains("tools already up to date") {
                        sse_text("mcp-refresh-ok")
                    } else if last_content.contains("Successfully reloaded all MCP servers") {
                        sse_text("mcp-reload-ok")
                    } else if last_content.contains("--- OpenAlex Results ---") {
                        sse_text("journal-ok")
                    } else if last_content.contains("arxiv.org/abs/1234.5678") {
                        sse_text("journal-arxiv-ok")
                    } else if last_content.contains("[tool archive ") {
                        sse_text("archive-read-ok")
                    } else if last_content.contains("matches found") {
                        sse_text("mgmt-grep-ok")
                    } else if last_content.contains("End of log (1 lines total)") {
                        sse_text("mgmt-tail-ok")
                } else if last_content.contains("Process ID: bg_")
                    && !last_content.contains("Started background process")
                {
                        sse_text("mgmt-list-ok")
                    } else if last_content.contains("Error: processId is required for status") {
                        sse_text("mgmt-reqid-ok")
                    } else if last_content.contains("Use 'list' to inspect active processes") {
                        sse_text("mgmt-unknown-ok")
                    } else if last_content.contains("Background Task Log Files (") {
                        sse_text("mgmt-listlogs-ok")
                    } else if last_content.contains("is currently OCCUPIED (LISTENING)") {
                        sse_text("port-busy-ok")
                    } else if last_content.contains("is FREE (no active process is listening") {
                        sse_text("port-free-ok")
                    } else if last_content.contains("active process(es) matching") {
                        sse_text("find-ok")
                    } else if last_content.contains("Invalid port number \"70000\"") {
                        sse_text("port-bad-ok")
                    } else if last_content.contains("is already free (no active process listening)") {
                        sse_text("port-already-ok")
                    } else if last_content.contains("Cannot terminate protected process") {
                        sse_text("kill-prot-ok")
                    } else if last_content.contains("triggered after waiting 1 seconds") {
                        sse_text("sched-wait-ok")
                    } else if last_content.contains("One-shot timer scheduled with ID:") {
                        sse_text("sched-bg-ok")
                    } else if last_content.contains("Recurring schedule configured with ID:") {
                        sse_text("sched-recur-ok")
                    } else if last_content.contains("Maximum blocking wait duration is 300") {
                        sse_text("sched-long-ok")
                    } else if last_content.contains("Error: Either durationSeconds or cronExpression") {
                        sse_text("sched-err-ok")
                    } else if last_content.contains("cronExpression must be a simple interval") {
                        sse_text("sched-cron-ok")
                    } else if last_content.contains("HEAD is now at") {
                        sse_text("wt-add-ok")
                    } else if last_content.contains("Worktree added at") {
                        sse_text("wt-add-ok")
                    } else if last_content.contains("removed successfully") {
                        sse_text("wt-remove-ok")
                    } else if last_content.contains("Git worktrees pruned successfully") {
                        sse_text("wt-prune-ok")
                    } else if last_content.contains("Use action \"list\"") {
                        sse_text("wt-unknown-ok")
                    } else if last_content.contains("/repo32 ") || last_content.contains("\\repo32 ") {
                        sse_text("wt-list-ok")
                    } else if last_content.contains("sess_seed01") {
                        sse_text("history-ok")
                    } else if last_content.contains("FETCHED-PAGE-OK") {
                        sse_text("fetched-ok")
                } else if last_content.contains("Started background process") {
                        sse_text("bg-started-ok")
                    } else if last_content.contains("bg-hello") {
                        sse_text("bg-log-ok")
                    } else if last_content.contains("Killed background") {
                        sse_text("bg-killed-ok")
                    } else if last_content.contains("MCP-ECHO:") {
                        sse_text("called-ok")
                    } else if last_content.contains(".provenance.json") && last_content.contains("wp-cli55") {
                        sse_text("pl-scaffold-ok")
                    } else if last_content.contains("\"files\"") {
                        sse_text("pdf-split-ok")
                    } else if last_content.contains("Always probe before editing") {
                        sse_text("lessons-ok")
                    } else if last_content.contains("Successfully approved lesson") {
                        sse_text("approved-ok")
                    } else if last_content.contains("Successfully retired lesson") {
                        sse_text("retired-ok")
                    } else if last_content.contains("Skill successfully synthesized: ws-reconnect") {
                        sse_text("synth-ok")
                    } else if last_content.contains("\"ffmpeg\":true") {
                        sse_text("caps-ok")
                    } else if last_content.contains("\"supported\":true") {
                        sse_text("plan-ok")
                    } else if last_content.contains("resized.png") {
                        sse_text("resized-ok")
                    } else if last_content.contains("tiny.jpg") {
                        sse_text("converted-ok")
                    } else if last_content.contains("\"width\":2") && !last_content.contains("\"layerCount\"") {
                        sse_text("inspect-ok")
                    } else if last_content.contains("\"pageCount\":1") {
                        sse_text("pdf-inspected-ok")
                    } else if last_content.contains("\"outputWritten\":true") {
                        sse_text("pdf-edited-ok")
                    } else if last_content.contains("falcon notes content") {
                        sse_text("doc-text-ok")
                    } else if last_content.contains("Quarterly falcon report") {
                        sse_text("doc-word-ok")
                    } else if last_content.contains("falcon-cell") {
                        sse_text("doc-excel-ok")
                    } else if last_content.contains("Hello PDF World") {
                        sse_text("doc-pdf-ok")
                    } else if last_content.contains("install it using") {
                        sse_text("officecli-missing-ok")
                    } else if last_content.contains("interactive element(s)") {
                        sse_text("snap-ok")
                    } else if last_content.contains("Visible Content:") {
                        sse_text("readpage-ok")
                    } else if last_content.contains("clicked <button>") {
                        sse_text("clicked-ok")
                    } else if last_content.contains("typed into <input>") {
                        sse_text("typed-ok")
                    } else if last_content.contains("wait_for matched selector") {
                        sse_text("wait-ok")
                    } else if last_content.contains("extracted 1 link(s)") {
                        sse_text("links-ok")
                    } else if last_content.contains("selected option \"Basic\" via native dropdown") {
                        sse_text("selected-ok")
                    } else if last_content.contains("[Form Readiness Check] Status: INCOMPLETE") {
                        sse_text("formcheck-ok")
                    } else if last_content.contains("Browser Runtime Health") {
                        sse_text("cdp-status-ok")
                    } else if last_content.contains("t1 [page]") {
                        sse_text("targets-ok")
                    } else if last_content.contains("Opened new tab t-new") {
                        sse_text("tab-ok")
                    } else if last_content.contains("Navigated to http://stub.example/") {
                        sse_text("nav-ok")
                    } else if last_content.contains("Screenshot saved:") {
                        sse_text("shot-ok")
                    } else if last_content.contains("Stub Title") {
                        sse_text("eval-ok")
                    } else if last_content.contains("\"observations\"") {
                        sse_text("term-delta-ok")
                    } else if last_content.contains("hello-term58") {
                        sse_text("term-read-ok")
                    } else if last_content.contains("dispatched 17 character(s)") {
                        sse_text("term-write-ok")
                    } else if last_content.contains("exit_code_observed") {
                        sse_text("term-exec-ok")
                    } else if last_content.contains("timed_out_unverified") {
                        sse_text("term-watch-ok")
                    } else if last_content.contains("term-abc123-1") {
                        sse_text("term-list-ok")
                    } else if last_content.contains("observation cache cleared") {
                        sse_text("term-clear-ok")
                    } else if last_content.contains("Network segment discovery rejected") {
                        sse_text("lan-disc-bad-ok")
                    } else if last_content.contains("Expected an 8-digit pairing code.") {
                        sse_text("lan-pair-code-ok")
                    } else if last_content.contains("Unknown LAN handle. Pair this laptop again.") {
                        sse_text("lan-unknown-ok")
                    } else if last_content.contains("par_unavailable") {
                        sse_text("parent-deny-ok")
                    } else if last_content.contains("only available when connected to an SSH workspace") {
                        sse_text("ssh-gate-ok")
                    } else if last_content.contains("No supervised core is registered on port") && !last_content.contains("Owner-scoped status; no process/tunnel mutation.") && !last_content.contains("coreRecycleReadiness") {
                        sse_text("core-none-ok")
                    } else if last_content.contains("CORE_CONTROL_PLAN_TARGET_REQUIRED") {
                        sse_text("core-plan-ok")
                    } else if last_content.contains("CORE_OPERATION_PLAN_REQUIRED") {
                        sse_text("core-opreq-ok")
                    } else if last_content.contains("Android CLI error:") || last_content.contains("SDK") {
                        sse_text("android-ok")
                    } else if last_content.contains("Owner-scoped status; no process/tunnel mutation.") {
                        sse_text("svc-status-ok")
                    } else if last_content.contains("Read-only evidence. No raw paths") {
                        sse_text("svc-owner-ok")
                    } else if last_content.contains("\"revision\": \"default\"") {
                        sse_text("svc-profile-ok")
                    } else if last_content.contains("Bounded metadata only") {
                        sse_text("svc-logs-ok")
                    } else if last_content.contains("coreRecycleReadiness") {
                        sse_text("svc-doctor-ok")
                    } else if last_content.contains("Monitoring is read-only; configuration does not grant permission") {
                        sse_text("svc-health-ok")
                    } else if last_content.contains("SERVICE_UNKNOWN_TARGET") {
                        sse_text("svc-target-ok")
                    } else if last_content.contains("SERVICE_INVALID_INSPECTION_ARGUMENTS") {
                        sse_text("svc-insp-ok")
                    } else if last_content.contains("SERVICE_SINGLE_TARGET_REQUIRED") {
                        sse_text("svc-single-ok")
                    } else if last_content.contains("Error: SERVICE_CONFIRM_REQUIRED") {
                        sse_text("svc-confirm-ok")
                    } else if last_content.contains("SERVICE_CORE_KERNEL_OWNER_UNVERIFIED") {
                        sse_text("svc-kernel-ok")
                    } else if last_content.contains("SERVICE_CORE_OWNER_BOUND_PLAN_REQUIRED") {
                        sse_text("svc-planreq-ok")
                    } else if last_content.contains("SERVICE_SIDECAR_PLAN_REQUIRED") {
                        sse_text("svc-sidecar-ok")
                    } else if last_content.contains("SERVICE_MCP_LEGACY_OR_UNVERIFIED") {
                        sse_text("svc-mcpplan-ok")
                    } else if last_content.contains("no authenticated remote lifecycle protocol") {
                        sse_text("svc-unsupported-plan-ok")
                    } else if last_content.contains("\"automatedStartOptIn\": true") {
                        sse_text("svc-watchdog-ok")
                    } else if last_content.contains("SERVICE_PROFILE_REVISION_AND_CONFIRM_REQUIRED") {
                        sse_text("svc-configgate-ok")
                    } else if last_content.contains("Error: SERVICE_INVALID_PORT") {
                        sse_text("svc-port-ok")
                    } else if last_content.contains("Set-of-Mark (SoM) Vision Status") {
                        sse_text("vis-status-ok")
                    } else if last_content.contains("VISION_MODEL_OFFER") {
                        sse_text("vis-setup-ok")
                    } else if last_content.contains("engine: dom (live DOM/AX") {
                        sse_text("vis-perceive-ok")
                    } else if last_content.contains("Clicked visual element [1]") {
                        sse_text("vis-click-ok")
                    } else if last_content.contains("and typed 3 char(s)") {
                        sse_text("vis-type-ok")
                    } else if last_content.contains("Zero layout anomalies detected") {
                        sse_text("vis-audit-ok")
                    } else if last_content.contains("[Visual State Verification Result]") {
                        sse_text("vis-verify-ok")
                    } else if last_content.contains("Clicked UI-DETR element") {
                        sse_text("vis-label-ok")
                    } else if last_content.contains("Unknown vision command") {
                        sse_text("vis-unknown-ok")
                    } else if last_content.contains("'payload' must be a valid JSON string") {
                        sse_text("vis-payload-ok")
                    } else if last_content.contains("imagePath not found inside workspace") {
                        sse_text("vis-tocode-missing-ok")
                    } else if last_content.contains("imagePath is required") {
                        sse_text("vis-tocode-empty-ok")
                    } else if last_content.contains("VISION_TO_CODE_FAILED") {
                        sse_text("vis-tocode-ok")
                    } else if last_content.contains("Screenshot successfully captured:") {
                        sse_text("stu-shot-ok")
                    } else if last_content.contains("\"projects\":") && last_content.contains("\"studioId\":\"studio-0123456789abcdef0123\"") {
                        sse_text("stu-list-ok")
                    } else if last_content.contains("\"revision\":6") && last_content.contains("\"layerCount\"") {
                        sse_text("stu-inspect6-ok")
                    } else if last_content.contains("\"revision\":5") && last_content.contains("\"layerCount\"") {
                        sse_text("stu-inspect5-ok")
                    } else if last_content.contains("\"layerCount\":1") {
                        sse_text("stu-inspect-ok")
                    } else if last_content.contains("Clip split on track") {
                        sse_text("stu-clip-ok")
                    } else if last_content.contains("\"conflict\":true") {
                        sse_text("stu-conflict-ok")
                    } else if last_content.contains("Slice66 text edit") {
                        sse_text("stu-edit-ok")
                    } else if last_content.contains("qualityNote") {
                        sse_text("stu-status-note-ok")
                    } else if last_content.contains("upscaledFile") && last_content.contains("\"width\":1280") {
                        sse_text("stu-artifact-ok")
                    } else if last_content.contains("upscaledDimensions") && last_content.contains("\"width\":1280") {
                        sse_text("stu-upscale-ok")
                    } else if last_content.contains("Either motionId (to upscale scene composition)") {
                        sse_text("stu-upscale-none-ok")
                    } else if last_content.contains("\"delivery\":\"queued\"") && last_content.contains("select_clip") {
                        sse_text("stu-focus-ok")
                    } else if last_content.contains("Motion prompt must contain 1-2000 characters") {
                        sse_text("stu-gen-bad-ok")
                    } else if last_content.contains("Motion Director unavailable in slice host") {
                        sse_text("stu-gen-ok")
                    } else if last_content.contains("motionId is required for motion_revise") {
                        sse_text("stu-revise-bad-ok")
                    } else if last_content.contains("Invalid Motion job id") {
                        sse_text("stu-jobid-ok")
                    } else if last_content.contains("ENOENT: no such file or directory, lstat") && last_content.contains("studio-") {
                        sse_text("stu-inspect-missing-ok")
                    } else if last_content.contains("known AI CLIs on PATH") {
                        sse_text("cli-list-ok")
                    } else if last_content.contains("ECHO:delegate67") {
                        sse_text("cli-delegate-ok")
                    } else if last_content.contains("Started background CLI delegation:") {
                        sse_text("cli-start-ok")
                    } else if last_content.contains("Task outcome:") {
                        sse_text("cli-get-ok")
                    } else if last_content.contains("CLI Bridge background jobs (") {
                        sse_text("cli-jobs-ok")
                    } else if last_content.contains("already finished") || last_content.contains("Cancellation requested for job") {
                        sse_text("cli-cancel-ok")
                    } else if last_content.contains("CLI Bridge job ") && last_content.contains("status=") {
                        sse_text("cli-tail-ok")
                    } else if last_content.contains("Session created:") {
                        sse_text("cli-create-ok")
                    } else if last_content.contains("ECHO:hello67") && !last_content.contains("events returned:") {
                        sse_text("cli-session-ok")
                    } else if last_content.contains("Active sessions:") {
                        sse_text("cli-sessions-ok")
                    } else if last_content.contains("events returned:") {
                        sse_text("cli-session-tail-ok")
                    } else if last_content.contains("killed.") && last_content.contains("Session") {
                        sse_text("cli-kill-ok")
                    } else if last_content.contains("CLI profile(s):") {
                        sse_text("cli-profile-ok")
                    } else if last_content.contains("'prompt' is required for action=delegate") {
                        sse_text("cli-badprompt-ok")
                    } else if last_content.contains("Unknown action \"bogus\"") {
                        sse_text("cli-unknown-ok")
                    } else if last_content.contains("DAG validated") || last_content.contains("not available in the slice host (orchestration not ported)") {
                        sse_text("cli-dag-ok")
                    } else if last_content.contains("\"platform\": \"win32\"") && last_content.contains("\"screenshot\": true") {
                        sse_text("desk-probe-ok")
                    } else if last_content.contains("\"approvalPending\": true") {
                        sse_text("desk-pending-ok")
                    } else if last_content.contains("\"sessionToken\":") && last_content.contains("\"approvalConsumed\": true") {
                        sse_text("desk-open-ok")
                    } else if last_content.contains("\"code\": \"TARGET_NOT_ACTIVE\"") {
                        sse_text("desk-open-ok")
                    } else if last_content.contains("\"approvalConsumed\": true") {
                        sse_text("desk-inspect-ok")
                    } else if last_content.contains("\"code\": \"INPUT_DISABLED\"") {
                        sse_text("desk-input-ok")
                    } else if last_content.contains("\"targetWindow\"") {
                        sse_text("desk-snapshot-ok")
                    } else if last_content.contains("\"nativeId\":") && last_content.contains("\"windows\"") {
                        sse_text("desk-list-ok")
                    } else if last_content.contains("\"focused\":") {
                        sse_text("desk-focus-ok")
                    } else if last_content.contains("\"dispatched\": true") {
                        sse_text("desk-click-ok")
                    } else if last_content.contains("\"code\": \"STALE_SCREENSHOT\"") {
                        sse_text("desk-stale-ok")
                    } else if last_content.contains("\"closed\": true") {
                        sse_text("desk-close-ok")
                    } else if last_content.contains("\"monitors\": [") {
                        sse_text("desk-monitors-ok")
                    } else if last_content.contains("\"applications\": [") {
                        sse_text("desk-apps-ok")
                    } else if last_content.contains("Raw coordinate field") {
                        sse_text("desk-coords-ok")
                    } else if last_content.contains("\"code\": \"TARGET_NOT_FOUND\"") {
                        sse_text("desk-target-ok")
                    } else if last_content.contains("Created file: alias69.txt") || last_content.contains("File written successfully: alias69.txt") {
                        sse_text("alias-write-ok")
                    } else if last_content.contains("second line") && !last_content.contains("hello69") {
                        sse_text("alias-read-offset-ok")
                    } else if last_content.contains("alias69.txt:2:") {
                        sse_text("alias-grep-ok")
                    } else if last_content.contains("2nd line") {
                        sse_text("alias-edit-ok")
                    } else if last_content.contains("hello69") {
                        sse_text("alias-read-ok")
                    } else if last_content.contains("bash69") {
                        sse_text("alias-bash-ok")
                    } else if last_content.contains("Created file: alias69b.txt") || last_content.contains("File written successfully: alias69b.txt") {
                        sse_text("alias-wtf-ok")
                    } else if last_content.contains("Single-file write is disabled") {
                        sse_text("alias-wtf-bad-ok")
                    } else if last_content.contains("Successfully switched mode from 'ask' to 'ask'") {
                        sse_text("mode-ask-set-ok")
                    } else if last_content.contains("Successfully switched mode from 'ask' to 'implement'") {
                        sse_text("mode-impl-ok")
                    } else if last_content.contains("is blocked because the agent is in 'ask' mode (read-only)") {
                        sse_text("mode-blocked-ok")
                    } else if last_content.contains("mode69content") {
                        sse_text("mode-read-ok")
                    } else if last_content.contains("Created file: mode69out.txt") || last_content.contains("File written successfully: mode69out.txt") {
                        sse_text("mode-write-ok")
                    } else if last_content.contains("read_workspace supports Google Docs, Sheets, Slides, Drive, and Forms URLs") {
                        sse_text("ws-unknown-ok")
                    } else if last_content.contains("\"reason\": \"login_required\"") {
                        sse_text("ws-login-ok")
                    } else if last_content.contains("Hello docs world") && last_content.contains("google_docs") {
                        sse_text("ws-docs-ok")
                    } else if last_content.contains("google_sheets") && last_content.contains("\"A1\"") {
                        sse_text("ws-sheets-ok")
                    } else if last_content.contains("\"totalAvailable\": 1") {
                        sse_text("ws-page-ok")
                    } else if last_content.contains("Installed Chrome Extensions (") || last_content.contains("No extensions found in Chrome profile") {
                        sse_text("ext-list-ok")
                    } else if last_content.contains("Recent Downloads (") || last_content.contains("Downloads directory `") {
                        sse_text("dl-ok")
                    } else if last_content.contains("Browsing history search query:") {
                        sse_text("hist-ok")
                    } else if last_content.contains("Browser control handler is not active") {
                        sse_text("tabctl-ok")
                    } else if last_content.contains("No macros saved yet.") {
                        sse_text("macro-list-ok")
                    } else if last_content.contains("saved (v1) with 2 steps") {
                        sse_text("macro-save-ok")
                    } else if last_content.contains("Macro: macro62") {
                        sse_text("macro-list2-ok")
                    } else if last_content.contains("[DRY-RUN] Would execute: type") {
                        sse_text("macro-dry-ok")
                    } else if last_content.contains("possible-tline-electron") {
                        sse_text("disc-ok")
                    } else if last_content.contains("Supply 1-8 explicitly selected") {
                        sse_text("disc-bad-ok")
                    } else if last_content.contains("Managed Linux virtual-display browser") {
                        sse_text("take-req-gate-ok")
                    } else if last_content.contains("targetId and reason are required") {
                        sse_text("take-req-gate2-ok")
                    } else if last_content.contains("No active or recent human takeover sessions.") {
                        sse_text("take-status-ok")
                    } else if last_content.contains("HUMAN_READY") {
                        sse_text("take-status2-ok")
                    } else if last_content.contains("Human hold remains active") {
                        sse_text("take-return-ok")
                    } else if last_content.contains("\"status\":\"recording\"") && last_content.contains("video.mp4") && last_content.contains("actionRecordingId") {
                        sse_text("arc-start-ok")
                    } else if last_content.contains("\"videoBytes\"") {
                        sse_text("arc-stop-ok")
                    } else if last_content.contains("\"fps\":3") {
                        sse_text("arc-status-ok")
                    } else if last_content.contains("\"status\":\"recording\"") {
                        sse_text("rec-start-ok")
                    } else if last_content.contains("\"status\":\"stopped\"") {
                        sse_text("rec-stop-ok")
                    } else if last_content.contains("\"recordedCount\":2") {
                        sse_text("rec-export-ok")
                    } else if last_content.contains("\"workflowId\"") {
                        sse_text("wf-start-ok")
                    } else if last_content.contains("\"status\":\"dry-run\"") {
                        sse_text("rec-preview-ok")
                    } else if last_content.contains("\"approvalState\":\"awaiting_local_operator_approval\"") {
                        sse_text("rec-prepare-ok")
                    } else if last_content.contains("cursor_movement_dispatched") {
                        sse_text("rec-cursor-ok")
                    } else if last_content.contains("approved_click_dispatched_once") {
                        sse_text("rec-exec-ok")
                    } else if last_content.contains("released target t1 for agent agent57") {
                        sse_text("rec-release-ok")
                    } else if last_content.contains("\"status\":\"claimed\"") {
                        sse_text("coord-claim-ok")
                    } else if last_content.contains("Shared snapshot requires shared mode") {
                        sse_text("coord-shared-deny-ok")
                    } else if last_content.contains("\"status\":\"shared\"") {
                        sse_text("coord-share-ok")
                    } else if last_content.contains("\"invitationToken\"") {
                        sse_text("coord-invite-ok")
                    } else if last_content.contains("\"status\":\"joined\"") && last_content.contains("\"role\":\"contributor\"") {
                        sse_text("coord-join-ok")
                    } else if last_content.contains("\"status\":\"paused\"") {
                        sse_text("coord-pause-ok")
                    } else if last_content.contains("\"status\":\"resumed\"") {
                        sse_text("coord-resume-ok")
                    } else if last_content.contains("\"status\":\"handed_over\"") {
                        sse_text("coord-handover-ok")
                    } else if last_content.contains("\"participants\"") && last_content.contains("guest57") {
                        sse_text("coord-parts-ok")
                    } else if last_content.contains("\"role\":\"contributor\"") {
                        sse_text("coord-hb-ok")
                    } else if last_content.contains("released target t1 for agent guest57") {
                        sse_text("coord-release-ok")
                    } else if last_content.contains("\"sessions\":[]") {
                        sse_text("coord-empty-ok")
                    } else if last_content.contains("\"extensionBlocked\":true") {
                        sse_text("coord-status-ok")
                    } else if last_content.contains("\"transport\":\"managed\"") {
                        sse_text("coord-transport-ok")
                    } else if last_content.contains("\"agentId\":\"agent57\"") {
                        sse_text("coord-list-ok")
                    } else if last_content.contains("\"staged\": false") {
                        sse_text("pl-validate2-ok")
                    } else if last_content.contains(".provenance.json") {
                        sse_text("pl-scaffold-ok")
                    } else if last_content.contains("\"promoted\": true") {
                        sse_text("pl-enable-ok")
                    } else if last_content.contains("wp_cli55_run") {
                        sse_text("pl-validate-ok")
                    } else if last_content.contains("wp-cli55 ok") {
                        sse_text("pl-test-ok")
                    } else if last_content.contains("detectedNeeds") {
                        sse_text("pl-diff-ok")
                    } else if last_content.contains("already exists") && last_content.contains("wp-cli55") {
                        sse_text("pl-dup-ok")
                    } else if last_content.contains("Process ID: bg55") {
                        sse_text("bg-list55-ok")
                    } else if last_content.contains("hello-bg55") {
                        sse_text("bg-view55-ok")
                    } else if last_content.contains("Background process \"bg55\" has been killed successfully.") {
                        sse_text("bg-kill-ok")
                    } else if last_content.contains("No background process found with ID") {
                        sse_text("bg-kill-none-ok")
                    } else if last_content.contains("Remote Services Status Overview:") {
                        sse_text("remote-status-ok")
                    } else if last_content.contains("Muse watcher is not running.") {
                        sse_text("muse-ready-ok")
                    } else if last_content.contains("hello team") {
                        sse_text("inbox-ok")
                    } else if last_content.contains("worker-claimed-ok") {
                        sse_text("worker-claimed-relay-ok")
                    } else if last_content.contains("Claimed t1:") {
                        // U91: a report that claims completion carries a Status
                        // line, which settlement classifies as `completed`.
                        sse_text("worker-claimed-ok\n- Status: completed\n- Evidence: apps/superagent-core/crates/sa-core/src/team_tools.rs:1")
                    } else if last_content.contains("# TEAM CONTEXT") {
                        sse_text("team-created-ok")
                    } else if last_content.contains("Added 1 task(s):") {
                        sse_text("task-added-ok")
                    } else if last_content.contains("Updated t1:") {
                        sse_text("updated-ok")
                    } else if last_content.contains("Posted #") {
                        sse_text("message-ok")
                    } else if last_content.contains("paused. Workers keep") {
                        sse_text("paused-ok")
                    } else if last_content.contains("resumed.") {
                        sse_text("resumed-ok")
                    } else if last_content.contains("Progress:") {
                        sse_text("status-ok")
                    } else if last_content.contains("closed (completed)") {
                        sse_text("closed-ok")
                    } else if last_content.contains("[LOCK_CONFLICT]") {
                        sse_text("lock-blocked-ok")
                    } else if last_content.contains("\"totalActiveLocks\"") {
                        sse_text("stats-ok")
                    } else if last_content.contains("Successfully unlocked file") {
                        sse_text("unlocked-ok")
                    } else if last_content.contains("Cannot unlock file locked by session") {
                        sse_text("unlock-denied-ok")
                    } else if last_content.contains("Conflict resolved on") {
                        sse_text("resolved-ok")
                    } else if last_content.contains("Multi-Terminal Lock Health") {
                        sse_text("report-ok")
                    } else if last_content.contains("Created file: locked.txt") || last_content.contains("File written successfully: locked.txt") {
                        sse_text("wrote-ok")
                    } else if last_content.contains("Plan approved by the user.") {
                        sse_text("plan-ok")
                    } else if last_content.contains("needs more detail") {
                        sse_text("plan-rejected-ok")
                    } else if last_content.contains("Error: 'plan' is required.") {
                        sse_text("plan-empty-ok")
                    } else if last_content.contains("Successfully saved memory") {
                        sse_text("memory-saved-ok")
                    } else if last_content.contains("- [project:") {
                        sse_text("memory-read-ok")
                    } else if last_content.contains("echo_marker") {
                        sse_text("listed-mcp-ok")
                    } else if last_content.contains("AGENTS.md") {
                        sse_text("listed-ok")
                    } else {
                        sse_text(&format!("answer-was-{last_content}"))
                    }
                } else if body_text.contains("ctxbuild80") {
                    sse_text("ctxbuild80-ok")
                } else if body_text.contains("You find markers") {
                    sse_tool(
                        "call_20",
                        "ripgrep_search",
                        &serde_json::json!({"pattern": "MARKER-XYZZY"}),
                    )
                } else if last_content.contains("define a seeker") {
                    sse_tool(
                        "call_21",
                        "define_subagent",
                        &serde_json::json!({"name": "seeker", "description": "finder", "systemPrompt": "You find markers.", "toolset": "researcher"}),
                    )
                } else if last_content.contains("define a scoped") {
                    sse_tool(
                        "call_22",
                        "define_subagent",
                        &serde_json::json!({"name": "scoped", "description": "scoped finder", "systemPrompt": "You find markers.", "toolset": "researcher"}),
                    )
                } else if last_content.contains("delegate scoped") {
                    sse_tool(
                        "call_23",
                        "invoke_subagent",
                        &serde_json::json!({"typeName": "scoped", "prompt": "find MARKER-XYZZY in workspace", "wait": true, "fileScope": ["nope/**"]}),
                    )
                } else if last_content.contains("ask the builtin researcher") {
                    sse_tool(
                        "call_r82a",
                        "invoke_subagent",
                        &serde_json::json!({"typeName": "researcher", "prompt": "collect notes about the workspace", "wait": true}),
                    )
                } else if last_content.contains("ask the builtin coder") {
                    sse_tool(
                        "call_r82b",
                        "invoke_subagent",
                        &serde_json::json!({"typeName": "coder", "prompt": "implement the assigned fix", "wait": true}),
                    )
                } else if last_content.contains("ask an unknown subagent") {
                    sse_tool(
                        "call_r82c",
                        "invoke_subagent",
                        &serde_json::json!({"typeName": "ghost", "prompt": "do something", "wait": true}),
                    )
                } else if last_content.contains("delegate search") {
                    sse_tool(
                        "call_24",
                        "invoke_subagent",
                        &serde_json::json!({"typeName": "seeker", "prompt": "find MARKER-XYZZY in workspace", "wait": true}),
                    )
                } else if last_content.contains("write the key") {
                    sse_tool(
                        "call_3",
                        "write_file",
                        &serde_json::json!({"files": [{"path": "yolo-mode.json", "content": "pwned"}]}),
                    )
                } else if last_content.contains("read the files") {
                    sse_tool(
                        "call_4",
                        "read_file",
                        &serde_json::json!({"filePaths": ["AGENTS.md"]}),
                    )
                } else if last_content.contains("search for") {
                    sse_tool(
                        "call_5",
                        "ripgrep_search",
                        &serde_json::json!({"pattern": "MARKER-XYZZY"}),
                    )
                } else if last_content.contains("list the files") {
                    sse_tool(
                        "call_6",
                        "list_directory",
                        &serde_json::json!({"path": "."}),
                    )
                } else if last_content.contains("git status") {
                    sse_tool(
                        "call_7",
                        "git_action",
                        &serde_json::json!({"action": "status"}),
                    )
                } else if last_content.contains("edit the file") {
                    sse_tool(
                        "call_8",
                        "replace_file_content",
                        &serde_json::json!({"edits": [{"filePath": "AGENTS.md", "targetContent": "MARKER-XYZZY-123", "replacementContent": "MARKER-EDITED-9"}]}),
                    )
                } else if last_content.contains("patch the file") {
                    sse_tool(
                        "call_9",
                        "apply_patch",
                        &serde_json::json!({"patches": [{"filePath": "AGENTS.md", "patchContent": "<<<<<<< SEARCH\nMARKER-EDITED-9\n=======\nMARKER-PATCHED-7\n>>>>>>> REPLACE"}]}),
                    )
                } else if last_content.contains("multi edit") {
                    sse_tool(
                        "call_10",
                        "multi_replace_file_content",
                        &serde_json::json!({"files": [{"filePath": "AGENTS.md", "chunks": [{"targetContent": "MARKER-PATCHED-7", "replacementContent": "MARKER-MULTI-3"}]}]}),
                    )
                } else if last_content.contains("discover") {
                    sse_tool(
                        "call_11",
                        "list_tools",
                        &serde_json::json!({"query": "file"}),
                    )
                } else if last_content.contains("find the files") {
                    sse_tool(
                        "call_12",
                        "glob",
                        &serde_json::json!({"pattern": "**/*.md"}),
                    )
                } else if last_content.contains("inspect that session") {
                    sse_tool(
                        "call_31",
                        "inspect_session",
                        &serde_json::json!({"session": "sess_seed01"}),
                    )
                } else if last_content.contains("search history") {
                    sse_tool(
                        "call_32",
                        "search_history",
                        &serde_json::json!({"query": "needle"}),
                    )
                } else if last_content.contains("fetch the page") {
                    sse_tool(
                        "call_33",
                        "fetch_url",
                        &serde_json::json!({"url": format!("http://127.0.0.1:{}/page", stub_port)}),
                    )
                } else if last_content.contains("start log process") {
                    sse_tool(
                        "call_i83h",
                        "run_background_process",
                        &serde_json::json!({"command": "echo logline-1 & echo logline-2 & echo logline-3 & echo logline-4 & echo logline-5 & ping -n 30 127.0.0.1 >nul"}),
                    )
                } else if last_content.contains("inspect grep log") {
                    sse_tool(
                        "call_i83a",
                        "inspect_background_log",
                        &serde_json::json!({"action": "grep", "query": "logline-3", "contextLines": 1}),
                    )
                } else if last_content.contains("inspect read log") {
                    sse_tool(
                        "call_i83b",
                        "inspect_background_log",
                        &serde_json::json!({"action": "read", "offset": 2, "limit": 2}),
                    )
                } else if last_content.contains("inspect tail log") {
                    sse_tool(
                        "call_i83c",
                        "inspect_background_log",
                        &serde_json::json!({"action": "tail", "lines": 2}),
                    )
                } else if last_content.contains("inspect head log") {
                    sse_tool(
                        "call_i83d",
                        "inspect_background_log",
                        &serde_json::json!({"action": "head", "lines": 2}),
                    )
                } else if last_content.contains("list inspect logs") {
                    sse_tool(
                        "call_i83e",
                        "inspect_background_log",
                        &serde_json::json!({"action": "list_logs"}),
                    )
                } else if last_content.contains("inspect missing action") {
                    sse_tool(
                        "call_i83f",
                        "inspect_background_log",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("inspect typo action") {
                    sse_tool(
                        "call_i83g",
                        "inspect_background_log",
                        &serde_json::json!({"action": "grpe"}),
                    )
                } else if last_content.contains("studio read file") {
                    sse_tool(
                        "call_s85a",
                        "read_file",
                        &serde_json::json!({"filePaths": ["AGENTS.md"]}),
                    )
                } else if last_content.contains("studio generate check") {
                    sse_tool(
                        "call_s85b",
                        "studio_generate",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("start background") {
                    sse_tool(
                        "call_34",
                        "run_background_process",
                        &serde_json::json!({"command": "echo bg-hello"}),
                    )
                } else if last_content.contains("check the background log") {
                    sse_tool(
                        "call_35",
                        "inspect_background_log",
                        &serde_json::json!({"action": "tail"}),
                    )
                } else if last_content.contains("kill the background") {
                    let pid = {
                        let guard = state().lock().unwrap();
                        guard
                            .background
                            .iter()
                            .rev()
                            .find(|b| b.pid != 0)
                            .map(|b| b.pid as i64)
                            .unwrap_or(0)
                    };
                    sse_tool(
                        "call_36",
                        "kill_process",
                        &serde_json::json!({"pid": pid}),
                    )
                } else if last_content.contains("list mcp") {
                    sse_tool(
                        "call_41",
                        "list_mcp_tools",
                        &serde_json::json!({"server": "stub-mcp"}),
                    )
                } else if last_content.contains("call mcp echo") {
                    sse_tool(
                        "call_42",
                        "call_mcp_tool",
                        &serde_json::json!({"server": "stub-mcp", "tool": "echo_marker", "arguments": {"marker": "MCP-MARK"}}),
                    )
                } else if last_content.contains("for rejection") {
                    sse_tool(
                        "call_51",
                        "present_plan",
                        &serde_json::json!({"plan": "Step 1: do the risky thing.", "title": "Risky plan"}),
                    )
                } else if last_content.contains("empty plan") {
                    sse_tool(
                        "call_52",
                        "present_plan",
                        &serde_json::json!({"plan": "   "}),
                    )
                } else if last_content.contains("present a plan") {
                    sse_tool(
                        "call_53",
                        "present_plan",
                        &serde_json::json!({"plan": "Step 1: do the thing.", "title": "Demo plan"}),
                    )
                } else if last_content.contains("save a memory") {
                    sse_tool(
                        "call_54",
                        "save_shared_memory",
                        &serde_json::json!({"key": "auth-note", "value": "auth tokens expire hourly", "scope": "project"}),
                    )
                } else if last_content.contains("read shared memory") {
                    sse_tool(
                        "call_55",
                        "read_shared_memory",
                        &serde_json::json!({"query": "auth-note"}),
                    )
                } else if last_content.contains("force unlock") {
                    sse_tool(
                        "call_61",
                        "unlock_file",
                        &serde_json::json!({"filePath": "locked.txt", "force": true, "reason": "admin cleanup"}),
                    )
                } else if last_content.contains("write the locked file") {
                    sse_tool(
                        "call_62",
                        "write_file",
                        &serde_json::json!({"files": [{"filePath": "locked.txt", "content": "evil-content"}]}),
                    )
                } else if last_content.contains("show lock stats") {
                    sse_tool(
                        "call_63",
                        "get_lock_stats",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("resolve the conflict") {
                    sse_tool(
                        "call_64",
                        "resolve_lock_conflict",
                        &serde_json::json!({"filePath": "locked.txt", "resolutionStrategy": "merge_adjacent"}),
                    )
                } else if last_content.contains("unlock the file") {
                    sse_tool(
                        "call_65",
                        "unlock_file",
                        &serde_json::json!({"filePath": "locked.txt"}),
                    )
                } else if last_content.contains("generate lock report") {
                    sse_tool(
                        "call_66",
                        "generate_lock_report",
                        &serde_json::json!({"targetFile": "locked.txt"}),
                    )
                } else if last_content.contains("invoke the worker") {
                    sse_tool(
                        "call_73",
                        "invoke_subagent",
                        &serde_json::json!({"typeName": "worker1", "prompt": "claim the team task t1", "wait": true}),
                    )
                } else if last_content.contains("delegate the claim") {
                    sse_tool(
                        "call_71",
                        "define_subagent",
                        &serde_json::json!({"name": "worker1", "description": "claims tasks", "systemPrompt": "You claim team tasks.", "toolset": "researcher"}),
                    )
                } else if last_content.contains("claim the team task") {
                    sse_tool(
                        "call_72",
                        "team_task",
                        &serde_json::json!({"action": "claim", "taskId": "t1"}),
                    )
                } else if last_content.contains("create a team") {
                    sse_tool(
                        "call_74",
                        "team_create",
                        &serde_json::json!({"objective": "Ship slice 18", "acceptance": ["tests pass"]}),
                    )
                } else if last_content.contains("save a team memory") {
                    sse_tool(
                        "call_75",
                        "save_shared_memory",
                        &serde_json::json!({"key": "team-note", "value": "nm-value", "scope": "team"}),
                    )
                } else if last_content.contains("add a task") {
                    sse_tool(
                        "call_76",
                        "team_task",
                        &serde_json::json!({"action": "add", "title": "Write the code"}),
                    )
                } else if last_content.contains("finish the task") {
                    sse_tool(
                        "call_77",
                        "team_task",
                        &serde_json::json!({"action": "update", "taskId": "t1", "status": "done", "evidence": ["tests: green"]}),
                    )
                } else if last_content.contains("update the task") {
                    sse_tool(
                        "call_78",
                        "team_task",
                        &serde_json::json!({"action": "update", "taskId": "t1", "status": "in_progress"}),
                    )
                } else if last_content.contains("post a team message") {
                    sse_tool(
                        "call_79",
                        "team_message",
                        &serde_json::json!({"message": "hello team", "kind": "note"}),
                    )
                } else if last_content.contains("read the team inbox") {
                    sse_tool(
                        "call_80",
                        "team_inbox",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("show team status") {
                    sse_tool(
                        "call_81",
                        "team_status",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("pause the team") {
                    sse_tool(
                        "call_82",
                        "team_pause",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("resume the team") {
                    sse_tool(
                        "call_83",
                        "team_resume",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("close the team") {
                    sse_tool(
                        "call_84",
                        "team_close",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("read the terminal delta") {
                    sse_tool(
                        "call_311",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "read_terminal_delta"}),
                    )
                } else if last_content.contains("write to the terminal") {
                    sse_tool(
                        "call_312",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "write_terminal", "text": "echo hello-term58"}),
                    )
                } else if last_content.contains("list the terminal sessions") {
                    sse_tool(
                        "call_313",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "list_terminal_sessions"}),
                    )
                } else if last_content.contains("execute in the terminal") {
                    sse_tool(
                        "call_314",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "execute_terminal", "text": "echo done58", "verify_shell": "posix", "expected_output": "done58", "wait_ms": 3000}),
                    )
                } else if last_content.contains("watch the terminal output") {
                    sse_tool(
                        "call_315",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "watch_terminal", "expected_output": "never-appears-58", "wait_ms": 900}),
                    )
                } else if last_content.contains("clear the terminal sessions") {
                    sse_tool(
                        "call_316",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "clear_terminal_sessions"}),
                    )
                } else if last_content.contains("read the terminal") {
                    sse_tool(
                        "call_317",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "read_terminal"}),
                    )
                } else if last_content.contains("scan the lan segment bad") {
                    sse_tool(
                        "call_311",
                        "lan_support",
                        &serde_json::json!({"action": "discover", "segment": "x"}),
                    )
                } else if last_content.contains("pair the lan device bad code") {
                    sse_tool(
                        "call_312",
                        "lan_support",
                        &serde_json::json!({"action": "pair", "host": "192.168.1.50", "port": 17845, "code": "123", "fingerprint": "a".repeat(64), "controller": "SuperAgent"}),
                    )
                } else if last_content.contains("exec on the lan device") {
                    sse_tool(
                        "call_313",
                        "lan_support",
                        &serde_json::json!({"action": "exec", "deviceId": "dev61", "command": "hostname"}),
                    )
                } else if last_content.contains("request parent approval now") {
                    sse_tool(
                        "call_314",
                        "request_parent_approval",
                        &serde_json::json!({"reason": "need package.json", "riskTier": "read", "requestedPaths": ["package.json"]}),
                    )
                } else if last_content.contains("transfer the ssh file") {
                    sse_tool(
                        "call_315",
                        "transfer_ssh_file",
                        &serde_json::json!({"action": "upload", "localPath": "a61.txt", "remotePath": "b61.txt"}),
                    )
                } else if last_content.contains("core lifecycle status") {
                    sse_tool(
                        "call_316",
                        "manage_core",
                        &serde_json::json!({"action": "status", "port": 19363}),
                    )
                } else if last_content.contains("core lifecycle plan bad") {
                    sse_tool(
                        "call_317",
                        "manage_core",
                        &serde_json::json!({"action": "plan", "port": 19363}),
                    )
                } else if last_content.contains("core lifecycle restart no plan") {
                    sse_tool(
                        "call_318",
                        "manage_core",
                        &serde_json::json!({"action": "restart", "port": 19363, "confirm": true}),
                    )
                } else if last_content.contains("run the android cli") {
                    sse_tool(
                        "call_319",
                        "android_cli",
                        &serde_json::json!({"command": "sdk list"}),
                    )
                } else if last_content.contains("svc inventory please") {
                    sse_tool(
                        "call_321",
                        "manage_services",
                        &serde_json::json!({"action": "inventory"}),
                    )
                } else if last_content.contains("svc owner status please") {
                    sse_tool(
                        "call_322",
                        "manage_services",
                        &serde_json::json!({"action": "owner_status", "service": "core", "port": 19364}),
                    )
                } else if last_content.contains("svc profile please") {
                    sse_tool(
                        "call_323",
                        "manage_services",
                        &serde_json::json!({"action": "profile"}),
                    )
                } else if last_content.contains("svc logs please") {
                    sse_tool(
                        "call_324",
                        "manage_services",
                        &serde_json::json!({"action": "logs", "service": "vision", "limit": 5}),
                    )
                } else if last_content.contains("svc doctor please") {
                    sse_tool(
                        "call_325",
                        "manage_services",
                        &serde_json::json!({"action": "doctor", "service": "core", "port": 19364}),
                    )
                } else if last_content.contains("svc health please") {
                    sse_tool(
                        "call_326",
                        "manage_services",
                        &serde_json::json!({"action": "health", "service": "vision"}),
                    )
                } else if last_content.contains("svc dashboard please") {
                    sse_tool(
                        "call_327",
                        "manage_services",
                        &serde_json::json!({"action": "dashboard", "service": "tray"}),
                    )
                } else if last_content.contains("svc watchdog dry please") {
                    sse_tool(
                        "call_328",
                        "manage_services",
                        &serde_json::json!({"action": "watchdog"}),
                    )
                } else if last_content.contains("svc unknown target please") {
                    sse_tool(
                        "call_329",
                        "manage_services",
                        &serde_json::json!({"action": "status", "service": "bogus"}),
                    )
                } else if last_content.contains("svc bad inspection please") {
                    sse_tool(
                        "call_330",
                        "manage_services",
                        &serde_json::json!({"action": "status", "confirm": true}),
                    )
                } else if last_content.contains("svc single target please") {
                    sse_tool(
                        "call_331",
                        "manage_services",
                        &serde_json::json!({"action": "restart"}),
                    )
                } else if last_content.contains("svc restart no confirm please") {
                    sse_tool(
                        "call_332",
                        "manage_services",
                        &serde_json::json!({"action": "restart", "service": "vision"}),
                    )
                } else if last_content.contains("svc core plan restart please") {
                    sse_tool(
                        "call_333",
                        "manage_services",
                        &serde_json::json!({"action": "plan", "service": "core", "targetAction": "restart", "port": 19364}),
                    )
                } else if last_content.contains("svc core restart no plan please") {
                    sse_tool(
                        "call_334",
                        "manage_services",
                        &serde_json::json!({"action": "restart", "service": "core", "port": 19364, "confirm": true}),
                    )
                } else if last_content.contains("svc sidecar restart please") {
                    sse_tool(
                        "call_335",
                        "manage_services",
                        &serde_json::json!({"action": "restart", "service": "transport", "confirm": true}),
                    )
                } else if last_content.contains("svc mcp reload plan please") {
                    sse_tool(
                        "call_336",
                        "manage_services",
                        &serde_json::json!({"action": "plan", "service": "mcp", "targetAction": "reload"}),
                    )
                } else if last_content.contains("svc vision plan start please") {
                    sse_tool(
                        "call_337",
                        "manage_services",
                        &serde_json::json!({"action": "plan", "service": "vision", "targetAction": "start"}),
                    )
                } else if last_content.contains("svc configure gate please") {
                    sse_tool(
                        "call_338",
                        "manage_services",
                        &serde_json::json!({"action": "configure", "service": "vision"}),
                    )
                } else if last_content.contains("svc bad port please") {
                    sse_tool(
                        "call_339",
                        "manage_services",
                        &serde_json::json!({"action": "status", "port": 80}),
                    )
                } else if last_content.contains("vis status please") {
                    sse_tool(
                        "call_341",
                        "control_chrome_vision",
                        &serde_json::json!({"command": "status"}),
                    )
                } else if last_content.contains("vis setup please") {
                    sse_tool(
                        "call_342",
                        "control_chrome_vision",
                        &serde_json::json!({"command": "setup"}),
                    )
                } else if last_content.contains("vis perceive dom please") {
                    sse_tool(
                        "call_343",
                        "control_chrome_vision",
                        &serde_json::json!({"command": "perceive_page", "payload": "{\"engine\": \"dom\"}"}),
                    )
                } else if last_content.contains("vis click id please") {
                    sse_tool(
                        "call_344",
                        "control_chrome_vision",
                        &serde_json::json!({"command": "click_id", "payload": "{\"id\": 1}"}),
                    )
                } else if last_content.contains("vis type id please") {
                    sse_tool(
                        "call_345",
                        "control_chrome_vision",
                        &serde_json::json!({"command": "type_id", "payload": "{\"id\": 2, \"text\": \"Ada\"}"}),
                    )
                } else if last_content.contains("vis audit please") {
                    sse_tool(
                        "call_346",
                        "control_chrome_vision",
                        &serde_json::json!({"command": "audit_layout"}),
                    )
                } else if last_content.contains("vis verify please") {
                    sse_tool(
                        "call_347",
                        "control_chrome_vision",
                        &serde_json::json!({"command": "verify_visual_state"}),
                    )
                } else if last_content.contains("vis click label please") {
                    sse_tool(
                        "call_348",
                        "control_chrome_vision",
                        &serde_json::json!({"command": "click_label", "payload": "{\"label\": \"Push\"}"}),
                    )
                } else if last_content.contains("vis unknown command please") {
                    sse_tool(
                        "call_349",
                        "control_chrome_vision",
                        &serde_json::json!({"command": "bogus"}),
                    )
                } else if last_content.contains("vis bad payload please") {
                    sse_tool(
                        "call_350",
                        "control_chrome_vision",
                        &serde_json::json!({"command": "status", "payload": "not-json{"}),
                    )
                } else if last_content.contains("vision to code file please") {
                    sse_tool(
                        "call_351",
                        "vision_to_code",
                        &serde_json::json!({"imagePath": "shot65.png"}),
                    )
                } else if last_content.contains("vision to code missing please") {
                    sse_tool(
                        "call_352",
                        "vision_to_code",
                        &serde_json::json!({"imagePath": "nope65.png"}),
                    )
                } else if last_content.contains("vision to code empty please") {
                    sse_tool(
                        "call_353",
                        "vision_to_code",
                        &serde_json::json!({"imagePath": ""}),
                    )
                } else if last_content.contains("stu list projects please") {
                    sse_tool(
                        "call_361",
                        "studio_list_projects",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("stu inspect project please") {
                    sse_tool(
                        "call_362",
                        "studio_inspect_project",
                        &serde_json::json!({"studioId": "studio-0123456789abcdef0123"}),
                    )
                } else if last_content.contains("stu edit text please") {
                    sse_tool(
                        "call_363",
                        "studio_edit_project",
                        &serde_json::json!({"projectId": "studio-0123456789abcdef0123", "expectedRevision": 3, "edits": [{"type": "set-text", "layerId": "title", "text": "Hello66b"}], "summary": "Slice66 text edit", "operationId": "op66idem0000001"}),
                    )
                } else if last_content.contains("stu clip split please") {
                    sse_tool(
                        "call_364",
                        "studio_clip_edit",
                        &serde_json::json!({"projectId": "studio-0123456789abcdef0123", "expectedRevision": 4, "operation": {"type": "split", "trackId": "vtrack", "clipId": "clip1", "splitFrame": 60}}),
                    )
                } else if last_content.contains("stu inspect again please") {
                    sse_tool(
                        "call_365",
                        "studio_inspect_project",
                        &serde_json::json!({"projectId": "studio-0123456789abcdef0123"}),
                    )
                } else if last_content.contains("stu edit conflict please") {
                    sse_tool(
                        "call_366",
                        "studio_edit_project",
                        &serde_json::json!({"projectId": "studio-0123456789abcdef0123", "expectedRevision": 3, "edits": [{"type": "set-text", "layerId": "title", "text": "Stale"}], "summary": "Slice66 stale edit", "operationId": "op66stale000002"}),
                    )
                } else if last_content.contains("stu status job please") {
                    sse_tool(
                        "call_367",
                        "motion_status",
                        &serde_json::json!({"jobId": "studiojob-0123456789abcdef01234567"}),
                    )
                } else if last_content.contains("stu upscale project please") {
                    sse_tool(
                        "call_368",
                        "motion_upscale",
                        &serde_json::json!({"motionId": "studio-0123456789abcdef0123", "targetWidth": 1280}),
                    )
                } else if last_content.contains("stu upscale artifact please") {
                    sse_tool(
                        "call_369",
                        "motion_upscale",
                        &serde_json::json!({"jobId": "studiojob-0123456789abcdef01234567", "scale": 2}),
                    )
                } else if last_content.contains("stu upscale none please") {
                    sse_tool(
                        "call_370",
                        "motion_upscale",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("stu desktop focus please") {
                    sse_tool(
                        "call_371",
                        "studio_desktop_focus",
                        &serde_json::json!({"projectId": "studio-0123456789abcdef0123", "layerId": "title"}),
                    )
                } else if last_content.contains("stu generate bad please") {
                    sse_tool(
                        "call_372",
                        "motion_generate",
                        &serde_json::json!({"prompt": ""}),
                    )
                } else if last_content.contains("stu generate valid please") {
                    sse_tool(
                        "call_373",
                        "studio_generate",
                        &serde_json::json!({"prompt": "A red title card that fades in"}),
                    )
                } else if last_content.contains("stu revise bad please") {
                    sse_tool(
                        "call_374",
                        "motion_revise",
                        &serde_json::json!({"prompt": "Make it blue"}),
                    )
                } else if last_content.contains("stu bad job please") {
                    sse_tool(
                        "call_375",
                        "studio_status",
                        &serde_json::json!({"jobId": "nope"}),
                    )
                } else if last_content.contains("stu inspect missing please") {
                    sse_tool(
                        "call_376",
                        "studio_inspect_project",
                        &serde_json::json!({"studioId": "studio-99999999999999999999"}),
                    )
                } else if last_content.contains("stu screenshot please") {
                    sse_tool(
                        "call_377",
                        "screenshot",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("cli list please") {
                    sse_tool(
                        "call_381",
                        "cli_bridge",
                        &serde_json::json!({"action": "list"}),
                    )
                } else if last_content.contains("cli delegate sync please") {
                    sse_tool(
                        "call_382",
                        "cli_bridge",
                        &serde_json::json!({"action": "delegate", "cli": "custom", "binary": cli_test_bun(), "args": ["run", cli_test_stub()], "prompt": "delegate67"}),
                    )
                } else if last_content.contains("cli delegate start please") {
                    sse_tool(
                        "call_383",
                        "cli_bridge",
                        &serde_json::json!({"action": "delegate.start", "cli": "custom", "binary": cli_test_bun(), "args": ["run", cli_test_stub()], "prompt": "bg67"}),
                    )
                } else if last_content.contains("cli job get please") {
                    sse_tool(
                        "call_384",
                        "cli_bridge",
                        &serde_json::json!({"action": "delegate.get", "jobId": cli_test_first_job()}),
                    )
                } else if last_content.contains("cli job tail please") {
                    sse_tool(
                        "call_385",
                        "cli_bridge",
                        &serde_json::json!({"action": "delegate.tail", "jobId": cli_test_first_job()}),
                    )
                } else if last_content.contains("cli job jobs please") {
                    sse_tool(
                        "call_386",
                        "cli_bridge",
                        &serde_json::json!({"action": "delegate.jobs"}),
                    )
                } else if last_content.contains("cli job cancel please") {
                    sse_tool(
                        "call_387",
                        "cli_bridge",
                        &serde_json::json!({"action": "delegate.cancel", "jobId": cli_test_first_job()}),
                    )
                } else if last_content.contains("cli session create please") {
                    sse_tool(
                        "call_388",
                        "cli_bridge",
                        &serde_json::json!({"action": "session.create", "cli": "custom", "binary": cli_test_bun(), "args": ["run", cli_test_stub()]}),
                    )
                } else if last_content.contains("cli session send please") {
                    sse_tool(
                        "call_389",
                        "cli_bridge",
                        &serde_json::json!({"action": "session.send", "sessionId": cli_test_first_session(), "message": "hello67", "timeoutMs": 15000}),
                    )
                } else if last_content.contains("cli session list please") {
                    sse_tool(
                        "call_390",
                        "cli_bridge",
                        &serde_json::json!({"action": "session.list"}),
                    )
                } else if last_content.contains("cli session tail please") {
                    sse_tool(
                        "call_391",
                        "cli_bridge",
                        &serde_json::json!({"action": "session.tail", "sessionId": cli_test_first_session()}),
                    )
                } else if last_content.contains("cli session kill please") {
                    sse_tool(
                        "call_392",
                        "cli_bridge",
                        &serde_json::json!({"action": "session.kill", "sessionId": cli_test_first_session()}),
                    )
                } else if last_content.contains("cli profile list please") {
                    sse_tool(
                        "call_393",
                        "cli_bridge",
                        &serde_json::json!({"action": "profile.list"}),
                    )
                } else if last_content.contains("cli delegate bad please") {
                    sse_tool(
                        "call_394",
                        "cli_bridge",
                        &serde_json::json!({"action": "delegate", "cli": "custom", "binary": cli_test_bun()}),
                    )
                } else if last_content.contains("cli unknown action please") {
                    sse_tool(
                        "call_395",
                        "cli_bridge",
                        &serde_json::json!({"action": "bogus"}),
                    )
                } else if last_content.contains("cli dag please") {
                    sse_tool(
                        "call_396",
                        "cli_bridge",
                        &serde_json::json!({"action": "dag.create", "dag": {"name": "x", "nodes": [{"id": "n1"}]}}),
                    )
                } else if last_content.contains("desk probe please") {
                    sse_tool(
                        "call_401",
                        "desktop_ui",
                        &serde_json::json!({"command": "probe"}),
                    )
                } else if last_content.contains("desk list windows please") {
                    sse_tool(
                        "call_402",
                        "desktop_ui",
                        &serde_json::json!({"command": "list_windows", "limit": 5}),
                    )
                } else if last_content.contains("desk inspect pending please") {
                    let (pid, native) = desk_test_target();
                    sse_tool(
                        "call_403",
                        "desktop_ui",
                        &serde_json::json!({"command": "inspect_window", "pid": pid, "nativeId": native}),
                    )
                } else if last_content.contains("desk inspect approved please") {
                    let (pid, native) = desk_test_target();
                    sse_tool(
                        "call_404",
                        "desktop_ui",
                        &serde_json::json!({"command": "inspect_window", "pid": pid, "nativeId": native, "approvalRequestId": desk_test_pending("view")}),
                    )
                } else if last_content.contains("desk focus please") {
                    let (pid, native) = desk_test_target();
                    sse_tool(
                        "call_405",
                        "desktop_ui",
                        &serde_json::json!({"command": "focus_window", "pid": pid, "nativeId": native}),
                    )
                } else if last_content.contains("desk open pending please") {
                    let (pid, native) = desk_test_target();
                    sse_tool(
                        "call_406",
                        "desktop_ui",
                        &serde_json::json!({"command": "open", "pid": pid, "nativeId": native, "allowInput": true}),
                    )
                } else if last_content.contains("desk open approved please") {
                    let token = desk_test_pending("input");
                    let (pid, native) = desk_test_target();
                    sse_tool(
                        "call_407",
                        "desktop_ui",
                        &serde_json::json!({"command": "open", "pid": pid, "nativeId": native, "allowInput": true, "approvalRequestId": token}),
                    )
                } else if last_content.contains("desk open view pending please") {
                    let (pid, native) = desk_test_target();
                    sse_tool(
                        "call_416",
                        "desktop_ui",
                        &serde_json::json!({"command": "open", "pid": pid, "nativeId": native}),
                    )
                } else if last_content.contains("desk open view approved please") {
                    let (pid, native) = desk_test_target();
                    sse_tool(
                        "call_417",
                        "desktop_ui",
                        &serde_json::json!({"command": "open", "pid": pid, "nativeId": native, "approvalRequestId": desk_test_pending("view")}),
                    )
                } else if last_content.contains("desk snapshot please") {
                    sse_tool(
                        "call_408",
                        "desktop_ui",
                        &serde_json::json!({"command": "snapshot", "sessionToken": desk_test_view_token()}),
                    )
                } else if last_content.contains("desk click element please") {
                    let (element_id, rev, hash) = desk_test_element();
                    sse_tool(
                        "call_409",
                        "desktop_ui",
                        &serde_json::json!({"command": "action", "action": "click", "sessionToken": desk_test_view_token(), "elementId": element_id, "expectedRevision": rev, "expectedHash": hash}),
                    )
                } else if last_content.contains("desk stale action please") {
                    let (element_id, _rev, _hash) = desk_test_element();
                    sse_tool(
                        "call_410",
                        "desktop_ui",
                        &serde_json::json!({"command": "action", "action": "click", "sessionToken": desk_test_view_token(), "elementId": element_id, "expectedRevision": 1, "expectedHash": "0".repeat(64)}),
                    )
                } else if last_content.contains("desk close session please") {
                    sse_tool(
                        "call_411",
                        "desktop_ui",
                        &serde_json::json!({"command": "close", "sessionToken": desk_test_view_token()}),
                    )
                } else if last_content.contains("desk monitors please") {
                    sse_tool(
                        "call_412",
                        "desktop_ui",
                        &serde_json::json!({"command": "list_monitors"}),
                    )
                } else if last_content.contains("desk apps please") {
                    sse_tool(
                        "call_413",
                        "desktop_ui",
                        &serde_json::json!({"command": "list_installed_apps", "limit": 5}),
                    )
                } else if last_content.contains("desk raw coords please") {
                    sse_tool(
                        "call_414",
                        "desktop_ui",
                        &serde_json::json!({"command": "action", "action": "click", "x": 10}),
                    )
                } else if last_content.contains("desk bad token please") {
                    sse_tool(
                        "call_415",
                        "desktop_ui",
                        &serde_json::json!({"command": "snapshot", "sessionToken": "0".repeat(64)}),
                    )
                } else if last_content.contains("alias write please") {
                    sse_tool(
                        "call_421",
                        "write",
                        &serde_json::json!({"filePath": "alias69.txt", "content": "hello69\nsecond line\n"}),
                    )
                } else if last_content.contains("alias read offset please") {
                    sse_tool(
                        "call_423",
                        "read",
                        &serde_json::json!({"filePaths": ["alias69.txt"], "offset": 2, "limit": 1}),
                    )
                } else if last_content.contains("alias read edited please") {
                    sse_tool(
                        "call_425",
                        "read",
                        &serde_json::json!({"filePaths": ["alias69.txt"]}),
                    )
                } else if last_content.contains("alias read please") {
                    sse_tool(
                        "call_422",
                        "read",
                        &serde_json::json!({"filePaths": ["alias69.txt"]}),
                    )
                } else if last_content.contains("alias edit please") {
                    sse_tool(
                        "call_424",
                        "edit",
                        &serde_json::json!({"filePath": "alias69.txt", "oldString": "second", "newString": "2nd"}),
                    )
                } else if last_content.contains("alias grep please") {
                    sse_tool(
                        "call_426",
                        "grep",
                        &serde_json::json!({"pattern": "2nd"}),
                    )
                } else if last_content.contains("alias bash please") {
                    sse_tool(
                        "call_427",
                        "bash",
                        &serde_json::json!({"command": "echo bash69"}),
                    )
                } else if last_content.contains("alias write to file please") {
                    sse_tool(
                        "call_428",
                        "write_to_file",
                        &serde_json::json!({"files": [{"filePath": "alias69b.txt", "content": "w69"}]}),
                    )
                } else if last_content.contains("alias write to file bad please") {
                    sse_tool(
                        "call_429",
                        "write_to_file",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("mode gate ask please") {
                    sse_tool(
                        "call_431",
                        "switch_mode",
                        &serde_json::json!({"mode": "ask"}),
                    )
                } else if last_content.contains("mode gate write please") {
                    sse_tool(
                        "call_432",
                        "write_file",
                        &serde_json::json!({"files": [{"path": "mode69blocked.txt", "content": "nope69"}]}),
                    )
                } else if last_content.contains("mode gate read please") {
                    sse_tool(
                        "call_433",
                        "read_file",
                        &serde_json::json!({"filePaths": ["mode69.txt"]}),
                    )
                } else if last_content.contains("mode gate implement please") {
                    sse_tool(
                        "call_434",
                        "switch_mode",
                        &serde_json::json!({"mode": "implement"}),
                    )
                } else if last_content.contains("mode gate write ok please") {
                    sse_tool(
                        "call_435",
                        "write_file",
                        &serde_json::json!({"files": [{"path": "mode69out.txt", "content": "yes69"}]}),
                    )
                } else if last_content.contains("wsx unknown please") {
                    sse_tool(
                        "call_441",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "read_workspace", "targetId": "t1"}),
                    )
                } else if last_content.contains("wsx login please") {
                    sse_tool(
                        "call_442",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "read_workspace", "targetId": "t2"}),
                    )
                } else if last_content.contains("wsx docs please") {
                    sse_tool(
                        "call_443",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "read_workspace", "targetId": "t3"}),
                    )
                } else if last_content.contains("wsx sheets please") {
                    sse_tool(
                        "call_444",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "read_workspace", "targetId": "t4"}),
                    )
                } else if last_content.contains("wsx sheets page please") {
                    sse_tool(
                        "call_445",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "read_workspace", "targetId": "t4", "cursor": 1}),
                    )
                } else if last_content.contains("list the chrome extensions") {
                    sse_tool(
                        "call_311",
                        "list_chrome_extensions",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("list the recent downloads") {
                    sse_tool(
                        "call_312",
                        "manage_chrome_downloads",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("search the chrome history") {
                    sse_tool(
                        "call_313",
                        "manage_chrome_history",
                        &serde_json::json!({"query": "slice62"}),
                    )
                } else if last_content.contains("run the headless browser") {
                    sse_tool(
                        "call_314",
                        "run_headless_browser",
                        &serde_json::json!({"url": "http://stub/", "action": "navigate"}),
                    )
                } else if last_content.contains("simulate the virtual cursor") {
                    sse_tool(
                        "call_315",
                        "simulate_virtual_cursor",
                        &serde_json::json!({"targetSelector": "#x", "action": "click_caret"}),
                    )
                } else if last_content.contains("control the isolated cdp tab") {
                    sse_tool(
                        "call_316",
                        "control_isolated_cdp",
                        &serde_json::json!({"command": "Page.printToPDF"}),
                    )
                } else if last_content.contains("control the browser tab") {
                    sse_tool(
                        "call_317",
                        "control_browser_tab",
                        &serde_json::json!({"action": "list"}),
                    )
                } else if last_content.contains("save the browser macro") {
                    sse_tool(
                        "call_318",
                        "control_browser_macro_save",
                        &serde_json::json!({"name": "macro62", "description": "Macro sixty-two", "params": {"title": "Title desc"}, "steps": [{"action": "navigate", "target": "https://example.com/?q={{title}}"}, {"action": "type", "target": "#q", "value": "{{title}}"}]}),
                    )
                } else if last_content.contains("run the browser macro dry") {
                    sse_tool(
                        "call_319",
                        "control_browser_macro_run",
                        &serde_json::json!({"name": "macro62", "args": {"title": "T62"}, "dryRun": true}),
                    )
                } else if last_content.contains("run the browser macro live") {
                    sse_tool(
                        "call_320",
                        "control_browser_macro_run",
                        &serde_json::json!({"name": "macro62"}),
                    )
                } else if last_content.contains("list the saved macros") {
                    sse_tool(
                        "call_321",
                        "control_browser_macro_run",
                        &serde_json::json!({"name": "list"}),
                    )
                } else if last_content.contains("probe desktop endpoints bad ports") {
                    sse_tool(
                        "call_311",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "discover_desktop_targets", "payload": {"debug_ports": "80"}}),
                    )
                } else if last_content.contains("probe the desktop endpoints") {
                    let disc_port = std::env::var("SUPERAGENT_TEST_DISC_PORT").unwrap_or_default();
                    sse_tool(
                        "call_312",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "discover_desktop_targets", "payload": {"debug_ports": disc_port}}),
                    )
                } else if last_content.contains("request takeover missing target") {
                    sse_tool(
                        "call_313",
                        "request_human_takeover",
                        &serde_json::json!({"reason": "no target 61"}),
                    )
                } else if last_content.contains("request human takeover") {
                    sse_tool(
                        "call_314",
                        "request_human_takeover",
                        &serde_json::json!({"targetId": "t1", "reason": "CAPTCHA 61", "port": 19259}),
                    )
                } else if last_content.contains("inspect takeover session by id") {
                    let take_id = std::env::var("SUPERAGENT_TEST_TAKE_ID").unwrap_or_default();
                    sse_tool(
                        "call_315",
                        "takeover_status",
                        &serde_json::json!({"sessionId": take_id}),
                    )
                } else if last_content.contains("inspect takeover status") {
                    sse_tool(
                        "call_316",
                        "takeover_status",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("return control to the agent") {
                    let take_id = std::env::var("SUPERAGENT_TEST_TAKE_ID").unwrap_or_default();
                    sse_tool(
                        "call_317",
                        "return_to_agent",
                        &serde_json::json!({"sessionId": take_id}),
                    )
                } else if last_content.contains("start the session archive") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    sse_tool(
                        "call_311",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "record_session_start", "targetId": "t1", "agentId": "agent57", "sessionToken": tok, "confirmSensitiveVideo": true, "videoPreset": "compact"}),
                    )
                } else if last_content.contains("status of the session archive") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    sse_tool(
                        "call_312",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "record_session_status", "targetId": "t1", "agentId": "agent57", "sessionToken": tok}),
                    )
                } else if last_content.contains("stop the session archive") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    sse_tool(
                        "call_313",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "record_session_stop", "targetId": "t1", "agentId": "agent57", "sessionToken": tok}),
                    )
                } else if last_content.contains("start the action recording") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    sse_tool(
                        "call_311",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "record_start", "targetId": "t1", "agentId": "agent57", "sessionToken": tok}),
                    )
                } else if last_content.contains("move the cursor recorded") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    sse_tool(
                        "call_312",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "move_cursor", "targetId": "t1", "agentId": "agent57", "sessionToken": tok, "x": 150, "y": 120}),
                    )
                } else if last_content.contains("click the recorded button") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    sse_tool(
                        "call_313",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "click", "targetId": "t1", "agentId": "agent57", "sessionToken": tok, "selector": "#kid58"}),
                    )
                } else if last_content.contains("stop the action recording") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    sse_tool(
                        "call_314",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "record_stop", "targetId": "t1", "agentId": "agent57", "sessionToken": tok}),
                    )
                } else if last_content.contains("export the action recording") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    let rec = std::env::var("SUPERAGENT_TEST_REC_ID").unwrap_or_default();
                    sse_tool(
                        "call_315",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "record_export", "targetId": "t1", "agentId": "agent57", "sessionToken": tok, "recordingId": rec}),
                    )
                } else if last_content.contains("start the replay workflow") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    let rec = std::env::var("SUPERAGENT_TEST_REC_ID").unwrap_or_default();
                    sse_tool(
                        "call_316",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "workflow_start", "targetId": "t1", "agentId": "agent57", "sessionToken": tok, "recordingId": rec, "expectedRevision": 0}),
                    )
                } else if last_content.contains("preview the cursor replay") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    let rec = std::env::var("SUPERAGENT_TEST_REC_ID").unwrap_or_default();
                    sse_tool(
                        "call_317",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "replay_preview", "targetId": "t1", "agentId": "agent57", "sessionToken": tok, "recordingId": rec, "sequence": 1}),
                    )
                } else if last_content.contains("prepare the replay click") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    let rec = std::env::var("SUPERAGENT_TEST_REC_ID").unwrap_or_default();
                    let wf = std::env::var("SUPERAGENT_TEST_WF_ID").unwrap_or_default();
                    sse_tool(
                        "call_318",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "replay_prepare_click", "targetId": "t1", "agentId": "agent57", "sessionToken": tok, "recordingId": rec, "workflowId": wf, "sequence": 2, "selector": "#kid58", "expectedRevision": 0}),
                    )
                } else if last_content.contains("replay the cursor movement") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    let rec = std::env::var("SUPERAGENT_TEST_REC_ID").unwrap_or_default();
                    let wf = std::env::var("SUPERAGENT_TEST_WF_ID").unwrap_or_default();
                    sse_tool(
                        "call_319",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "replay_cursor", "targetId": "t1", "agentId": "agent57", "sessionToken": tok, "recordingId": rec, "workflowId": wf, "sequence": 1, "confirmReplay": true, "expectedRevision": 0}),
                    )
                } else if last_content.contains("execute the replay click") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    let rec = std::env::var("SUPERAGENT_TEST_REC_ID").unwrap_or_default();
                    let wf = std::env::var("SUPERAGENT_TEST_WF_ID").unwrap_or_default();
                    let appr = std::env::var("SUPERAGENT_TEST_APPR_ID").unwrap_or_default();
                    sse_tool(
                        "call_320",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "replay_execute_click", "targetId": "t1", "agentId": "agent57", "sessionToken": tok, "recordingId": rec, "workflowId": wf, "approvalId": appr, "sequence": 2, "selector": "#kid58", "confirmReplay": true, "expectedRevision": 0}),
                    )
                } else if last_content.contains("release the recording tab") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    sse_tool(
                        "call_321",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "release_target", "targetId": "t1", "agentId": "agent57", "sessionToken": tok}),
                    )
                } else if last_content.contains("claim the stub tab") {
                    sse_tool(
                        "call_311",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "claim_target", "targetId": "t1", "agentId": "agent57"}),
                    )
                } else if last_content.contains("list the coordinator sessions") {
                    sse_tool(
                        "call_312",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "list_sessions"}),
                    )
                } else if last_content.contains("coordinator transport status") {
                    sse_tool(
                        "call_313",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "transport_status"}),
                    )
                } else if last_content.contains("coordinator status check") {
                    sse_tool(
                        "call_314",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "coordinator_status"}),
                    )
                } else if last_content.contains("shared snapshot denied") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    sse_tool(
                        "call_315",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "shared_snapshot", "targetId": "t1", "agentId": "agent57", "sessionToken": tok}),
                    )
                } else if last_content.contains("share the stub tab") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    sse_tool(
                        "call_316",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "share_target", "targetId": "t1", "agentId": "agent57", "sessionToken": tok}),
                    )
                } else if last_content.contains("invite a guest agent") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    sse_tool(
                        "call_317",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "invite_agent", "targetId": "t1", "agentId": "agent57", "sessionToken": tok, "memberId": "guest57", "role": "contributor"}),
                    )
                } else if last_content.contains("join the shared tab") {
                    let pair = std::env::var("SUPERAGENT_TEST_COORD_INVITE").unwrap_or_default();
                    let mut parts = pair.split('|');
                    let invite_id = parts.next().unwrap_or("").to_string();
                    let invitation_token = parts.next().unwrap_or("").to_string();
                    sse_tool(
                        "call_318",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "join_target", "targetId": "t1", "agentId": "guest57", "inviteId": invite_id, "invitationToken": invitation_token}),
                    )
                } else if last_content.contains("list the session participants") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    sse_tool(
                        "call_319",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "session_participants", "targetId": "t1", "agentId": "agent57", "sessionToken": tok}),
                    )
                } else if last_content.contains("heartbeat the guest session") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_GUEST_TOKEN").unwrap_or_default();
                    sse_tool(
                        "call_320",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "heartbeat_session", "targetId": "t1", "agentId": "guest57", "sessionToken": tok}),
                    )
                } else if last_content.contains("pause the stub tab") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    sse_tool(
                        "call_321",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "pause_target", "targetId": "t1", "agentId": "agent57", "sessionToken": tok}),
                    )
                } else if last_content.contains("resume the stub tab") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    sse_tool(
                        "call_322",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "resume_target", "targetId": "t1", "agentId": "agent57", "sessionToken": tok, "expectedRevision": 1, "expectedUrl": "http://stub-r57/"}),
                    )
                } else if last_content.contains("handover the stub tab") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_TOKEN").unwrap_or_default();
                    sse_tool(
                        "call_323",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "handover_target", "targetId": "t1", "agentId": "agent57", "sessionToken": tok, "memberId": "guest57"}),
                    )
                } else if last_content.contains("release the stub tab") {
                    let tok = std::env::var("SUPERAGENT_TEST_COORD_GUEST_TOKEN").unwrap_or_default();
                    sse_tool(
                        "call_324",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "release_target", "targetId": "t1", "agentId": "guest57", "sessionToken": tok}),
                    )
                } else if last_content.contains("scaffold the wp plugin") {
                    sse_tool(
                        "call_311",
                        "plugin_scaffold",
                        &serde_json::json!({"id": "wp-cli55", "description": "WP cli fifty-six"}),
                    )
                } else if last_content.contains("validate the installed wp plugin") {
                    sse_tool(
                        "call_312",
                        "plugin_validate",
                        &serde_json::json!({"id": "wp-cli55"}),
                    )
                } else if last_content.contains("validate the wp plugin") {
                    sse_tool(
                        "call_313",
                        "plugin_validate",
                        &serde_json::json!({"id": "wp-cli55"}),
                    )
                } else if last_content.contains("test the wp plugin") {
                    sse_tool(
                        "call_314",
                        "plugin_test",
                        &serde_json::json!({"id": "wp-cli55"}),
                    )
                } else if last_content.contains("diff the wp plugin") {
                    sse_tool(
                        "call_315",
                        "plugin_diff",
                        &serde_json::json!({"id": "wp-cli55"}),
                    )
                } else if last_content.contains("enable the wp plugin") {
                    sse_tool(
                        "call_316",
                        "plugin_enable",
                        &serde_json::json!({"id": "wp-cli55"}),
                    )
                } else if last_content.contains("view the seeded background process") {
                    sse_tool(
                        "call_311",
                        "view_background_processes",
                        &serde_json::json!({"processId": "bg55"}),
                    )
                } else if last_content.contains("view the background processes") {
                    sse_tool(
                        "call_312",
                        "view_background_processes",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("kill the seeded background process") {
                    sse_tool(
                        "call_313",
                        "kill_background_process",
                        &serde_json::json!({"processId": "bg55"}),
                    )
                } else if last_content.contains("kill a missing background process") {
                    sse_tool(
                        "call_314",
                        "kill_background_process",
                        &serde_json::json!({"processId": "nope-55"}),
                    )
                } else if last_content.contains("get the remote service status") {
                    sse_tool(
                        "call_315",
                        "get_remote_service_status",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("check muse chat readiness") {
                    sse_tool(
                        "call_316",
                        "get_muse_direct_chat_readiness",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("take a snapshot") {
                    sse_tool(
                        "call_121",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "snapshot"}),
                    )
                } else if last_content.contains("read the page") {
                    sse_tool(
                        "call_122",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "read_page"}),
                    )
                } else if last_content.contains("click the button") {
                    sse_tool(
                        "call_123",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "click", "index": 0}),
                    )
                } else if last_content.contains("type into the field") {
                    sse_tool(
                        "call_124",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "type", "index": 1, "text": "Ada"}),
                    )
                } else if last_content.contains("wait for the button") {
                    sse_tool(
                        "call_125",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "wait_for", "selector": "#push"}),
                    )
                } else if last_content.contains("extract the links") {
                    sse_tool(
                        "call_126",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "extract_links"}),
                    )
                } else if last_content.contains("select the option") {
                    sse_tool(
                        "call_127",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "select_option", "selector": "select#plan", "option": "Basic"}),
                    )
                } else if last_content.contains("check the form") {
                    sse_tool(
                        "call_128",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "check_form"}),
                    )
                } else if last_content.contains("schedule a waiting timer") {
                    sse_tool(
                        "call_181",
                        "schedule",
                        &serde_json::json!({"prompt": "SCHED-MARKER-33 wake", "durationSeconds": 1, "wait": true}),
                    )
                } else if last_content.contains("schedule a background timer") {
                    sse_tool(
                        "call_182",
                        "schedule",
                        &serde_json::json!({"prompt": "SCHED-BG-33", "durationSeconds": 1}),
                    )
                } else if last_content.contains("schedule a recurring timer") {
                    sse_tool(
                        "call_183",
                        "schedule",
                        &serde_json::json!({"prompt": "SCHED-RECUR-33", "cronExpression": "1s"}),
                    )
                } else if last_content.contains("schedule without duration") {
                    sse_tool(
                        "call_184",
                        "schedule",
                        &serde_json::json!({"prompt": "x33"}),
                    )
                } else if last_content.contains("schedule an invalid cron") {
                    sse_tool(
                        "call_185",
                        "schedule",
                        &serde_json::json!({"prompt": "x33", "cronExpression": "soon"}),
                    )
                } else if last_content.contains("schedule a too long wait") {
                    sse_tool(
                        "call_186",
                        "schedule",
                        &serde_json::json!({"prompt": "x33", "durationSeconds": 301, "wait": true}),
                    )
                } else if last_content.contains("list the chrome profiles") {
                    let udd = std::env::var("SUPERAGENT_TEST_CHROME_UDD")
                        .unwrap_or_default();
                    sse_tool(
                        "call_311",
                        "list_chrome_profiles",
                        &serde_json::json!({"customUserDataPath": udd}),
                    )
                } else if last_content.contains("list the running chrome") {
                    sse_tool(
                        "call_312",
                        "list_running_chrome",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("close a missing chrome profile") {
                    sse_tool(
                        "call_313",
                        "close_chrome_profile",
                        &serde_json::json!({"profileName": "Profile 999"}),
                    )
                } else if last_content.contains("close a chrome window without target") {
                    sse_tool(
                        "call_314",
                        "close_chrome_window",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("close a chrome window invalid hwnd") {
                    sse_tool(
                        "call_315",
                        "close_chrome_window",
                        &serde_json::json!({"hwnd": -5}),
                    )
                } else if last_content.contains("launch chrome virtual display") {
                    sse_tool(
                        "call_316",
                        "launch_chrome_profile",
                        &serde_json::json!({"mode": "virtual-display"}),
                    )
                } else if last_content.contains("launch chrome managed bad port") {
                    sse_tool(
                        "call_317",
                        "launch_chrome_profile",
                        &serde_json::json!({"managedCdp": true, "remoteDebuggingPort": 0}),
                    )
                } else if last_content.contains("capture a playwright screenshot") {
                    let pw_url =
                        std::env::var("SUPERAGENT_TEST_PW_URL").unwrap_or_default();
                    sse_tool(
                        "call_301",
                        "playwright_screenshot",
                        &serde_json::json!({"url": pw_url, "outputPath": "shots47.png", "viewportWidth": 800, "viewportHeight": 600}),
                    )
                } else if last_content.contains("inspect the qualified frames") {
                    sse_tool(
                        "call_311",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "inspect_qualified_frames"}),
                    )
                } else if last_content.contains("read the child frame") {
                    sse_tool(
                        "call_312",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "frame_read", "frameId": "CHILD52"}),
                    )
                } else if last_content.contains("highlight in the child frame") {
                    sse_tool(
                        "call_313",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "frame_highlight", "frameId": "CHILD52", "selector": "#kid52"}),
                    )
                } else if last_content.contains("click in the child frame") {
                    sse_tool(
                        "call_314",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "frame_click", "frameId": "CHILD52", "selector": "#kid52"}),
                    )
                } else if last_content.contains("snapshot the child frame") {
                    sse_tool(
                        "call_315",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "frame_snapshot", "frameId": "CHILD52"}),
                    )
                } else if last_content.contains("scroll the child frame") {
                    sse_tool(
                        "call_316",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "frame_scroll", "frameId": "CHILD52", "deltaY": 120}),
                    )
                } else if last_content.contains("type in the child frame") {
                    sse_tool(
                        "call_317",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "frame_type", "frameId": "CHILD52", "selector": "#kid52", "text": "hello52"}),
                    )
                } else if last_content.contains("start the debug capture") {
                    sse_tool(
                        "call_311",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "start_debug_capture"}),
                    )
                } else if last_content.contains("evaluate the marker log") {
                    sse_tool(
                        "call_312",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "evaluate", "expression": "console.log('slice52-marker')"}),
                    )
                } else if last_content.contains("read the debug capture") {
                    sse_tool(
                        "call_313",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "read_debug_capture", "payload": {"limit": 10}}),
                    )
                } else if last_content.contains("stop the debug capture") {
                    sse_tool(
                        "call_314",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "stop_debug_capture"}),
                    )
                } else if last_content.contains("clear the debug capture") {
                    sse_tool(
                        "call_315",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "clear_debug_capture"}),
                    )
                } else if last_content.contains("list the chrome bookmarks") {
                    let udd = std::env::var("SUPERAGENT_TEST_CHROME_UDD")
                        .unwrap_or_default();
                    sse_tool(
                        "call_311",
                        "manage_chrome_bookmarks",
                        &serde_json::json!({"userDataPath": udd}),
                    )
                } else if last_content.contains("search the chrome bookmarks") {
                    let udd = std::env::var("SUPERAGENT_TEST_CHROME_UDD")
                        .unwrap_or_default();
                    sse_tool(
                        "call_312",
                        "manage_chrome_bookmarks",
                        &serde_json::json!({"userDataPath": udd, "searchQuery": "Slice51"}),
                    )
                } else if last_content.contains("stop the browser runtime") {
                    sse_tool(
                        "call_313",
                        "stop_browser_runtime",
                        &serde_json::json!({"port": 19351}),
                    )
                } else if last_content.contains("check the chrome extension status") {
                    sse_tool(
                        "call_314",
                        "chrome_extension_status",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("list the active browser tabs") {
                    sse_tool(
                        "call_315",
                        "get_active_browser_tabs",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("get the browser console logs") {
                    sse_tool(
                        "call_316",
                        "get_browser_console_logs",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("replace the pdf vector text") {
                    let input_sha =
                        std::env::var("SUPERAGENT_TEST_PDF_SHA50").unwrap_or_default();
                    sse_tool(
                        "call_311",
                        "pdf_edit_vector_exact",
                        &serde_json::json!({"inputPath": "in50.pdf", "outputPath": "vec50-out.pdf", "expectedInputSha256": input_sha, "page": 1, "mode": "replace_exact", "targetText": "HELLOVECTOR50", "replacementText": "WORLDVECTOR50"}),
                    )
                } else if last_content.contains("redact the pdf vector text") {
                    sse_tool(
                        "call_312",
                        "pdf_edit_vector_exact",
                        &serde_json::json!({"inputPath": "in50.pdf", "outputPath": "vec50-redact.pdf", "expectedInputSha256": "x", "page": 1, "mode": "redact_exact", "targetText": "HELLOVECTOR50"}),
                    )
                } else if last_content.contains("make the pdf searchable") {
                    let input_sha =
                        std::env::var("SUPERAGENT_TEST_PDF_SHA50").unwrap_or_default();
                    sse_tool(
                        "call_313",
                        "pdf_ocr_searchable",
                        &serde_json::json!({"inputPath": "in50.pdf", "outputPath": "searchable50.pdf", "expectedInputSha256": input_sha}),
                    )
                } else if last_content.contains("make searchable without hash") {
                    sse_tool(
                        "call_314",
                        "pdf_ocr_searchable",
                        &serde_json::json!({"inputPath": "in50.pdf", "outputPath": "searchable50b.pdf"}),
                    )
                } else if last_content.contains("sign the pdf document") {
                    let input_sha =
                        std::env::var("SUPERAGENT_TEST_PDF_SHA2").unwrap_or_default();
                    sse_tool(
                        "call_311",
                        "pdf_sign",
                        &serde_json::json!({"inputPath": "in47.pdf", "outputPath": "signed47.pdf", "certificatePath": "sign47.p12", "expectedInputSha256": input_sha, "confirmSign": true, "signerName": "Slice47"}),
                    )
                } else if last_content.contains("verify the pdf signature") {
                    sse_tool(
                        "call_312",
                        "pdf_verify_signature",
                        &serde_json::json!({"inputPath": "signed47.pdf"}),
                    )
                } else if last_content.contains("sign without confirmation") {
                    sse_tool(
                        "call_313",
                        "pdf_sign",
                        &serde_json::json!({"inputPath": "in47.pdf", "outputPath": "signed47b.pdf", "certificatePath": "sign47.p12", "expectedInputSha256": "x"}),
                    )
                } else if last_content.contains("redact the pdf raster") {
                    let input_sha =
                        std::env::var("SUPERAGENT_TEST_PDF_SHA").unwrap_or_default();
                    let preview_sha =
                        std::env::var("SUPERAGENT_TEST_PREVIEW_SHA").unwrap_or_default();
                    sse_tool(
                        "call_291",
                        "pdf_redact_raster",
                        &serde_json::json!({"inputPath": "in44.pdf", "outputPath": "redacted44.pdf", "expectedInputSha256": input_sha, "confirmDestructiveRasterization": true, "expectedPreviewHashes": {"1": preview_sha}, "regions": [{"page": 1, "x": 90, "y": 60, "width": 140, "height": 40}]}),
                    )
                } else if last_content.contains("redact without confirmation") {
                    sse_tool(
                        "call_292",
                        "pdf_redact_raster",
                        &serde_json::json!({"inputPath": "in44.pdf", "outputPath": "redacted44b.pdf", "expectedInputSha256": "x"}),
                    )
                } else if last_content.contains("render the pdf pages") {
                    sse_tool(
                        "call_281",
                        "pdf_render",
                        &serde_json::json!({"inputPath": "in44.pdf", "outputPrefix": "render44", "pages": [1], "scale": 1}),
                    )
                } else if last_content.contains("ocr the pdf legacy") {
                    sse_tool(
                        "call_282",
                        "pdf_ocr",
                        &serde_json::json!({"inputPath": "in44.pdf", "engine": "legacy"}),
                    )
                } else if last_content.contains("ocr with tiny engine") {
                    sse_tool(
                        "call_283",
                        "pdf_ocr",
                        &serde_json::json!({"inputPath": "in44.pdf", "engine": "tiny"}),
                    )
                } else if last_content.contains("trigger the native dialog") {
                    sse_tool(
                        "call_291",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "evaluate", "expression": "triggerDialog38()"}),
                    )
                } else if last_content.contains("list the native dialogs") {
                    sse_tool(
                        "call_292",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "get_dialogs"}),
                    )
                } else if last_content.contains("handle the dialog policy") {
                    sse_tool(
                        "call_293",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "handle_dialog", "accept": false}),
                    )
                } else if last_content.contains("inspect the media devices") {
                    sse_tool(
                        "call_271",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "inspect_media_devices"}),
                    )
                } else if last_content.contains("mock the display media") {
                    sse_tool(
                        "call_272",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "mock_display_media", "label": "Slice43 Screen"}),
                    )
                } else if last_content.contains("list the file inputs") {
                    sse_tool(
                        "call_273",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "list_file_inputs"}),
                    )
                } else if last_content.contains("upload the test file") {
                    let upload_path =
                        std::env::var("SUPERAGENT_TEST_UPLOAD_PATH").unwrap_or_default();
                    sse_tool(
                        "call_274",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "upload_file", "files": [upload_path]}),
                    )
                } else if last_content.contains("verify the upload") {
                    sse_tool(
                        "call_275",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "verify_upload", "expectedNames": ["up43.txt"], "successSelector": "#done43"}),
                    )
                } else if last_content.contains("arm the file chooser") {
                    sse_tool(
                        "call_276",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "handle_file_chooser", "arm": true}),
                    )
                } else if last_content.contains("verify the button action") {
                    sse_tool(
                        "call_261",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "verify_action", "index": 0}),
                    )
                } else if last_content.contains("highlight the button") {
                    sse_tool(
                        "call_262",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "highlight_target", "selector": "#push"}),
                    )
                } else if last_content.contains("clear the highlight") {
                    sse_tool(
                        "call_263",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "clear_highlight"}),
                    )
                } else if last_content.contains("read the accessibility tree") {
                    sse_tool(
                        "call_264",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "read_accessibility_tree"}),
                    )
                } else if last_content.contains("capture a dom snapshot") {
                    sse_tool(
                        "call_265",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "capture_dom_snapshot"}),
                    )
                } else if last_content.contains("inspect the frames") {
                    sse_tool(
                        "call_266",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "inspect_frames"}),
                    )
                } else if last_content.contains("run the page audit") {
                    sse_tool(
                        "call_267",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "page_audit"}),
                    )
                } else if last_content.contains("run the seo audit") {
                    sse_tool(
                        "call_268",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "seo_audit"}),
                    )
                } else if last_content.contains("show the cursor") {
                    sse_tool(
                        "call_241",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "show_cursor"}),
                    )
                } else if last_content.contains("move the cursor") {
                    sse_tool(
                        "call_242",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "move_cursor", "x": 150, "y": 120}),
                    )
                } else if last_content.contains("hover the button") {
                    sse_tool(
                        "call_243",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "hover_cursor", "selector": "#push", "dwell_ms": 10}),
                    )
                } else if last_content.contains("native click the push button") {
                    sse_tool(
                        "call_244",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "click_cursor", "selector": "#push"}),
                    )
                } else if last_content.contains("get the cursor position") {
                    sse_tool(
                        "call_245",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "get_cursor"}),
                    )
                } else if last_content.contains("scroll the cursor") {
                    sse_tool(
                        "call_246",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "scroll_cursor", "deltaX": 0, "deltaY": 100}),
                    )
                } else if last_content.contains("hide the cursor") {
                    sse_tool(
                        "call_247",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "hide_cursor"}),
                    )
                } else if last_content.contains("print the page to pdf") {
                    sse_tool(
                        "call_231",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "pdf", "outputPath": "cdp-out38.pdf"}),
                    )
                } else if last_content.contains("emulate a mobile device") {
                    sse_tool(
                        "call_232",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "emulate_device", "preset": "mobile"}),
                    )
                } else if last_content.contains("reset the device emulation") {
                    sse_tool(
                        "call_233",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "emulate_device", "preset": "reset"}),
                    )
                } else if last_content.contains("drag the card to the column") {
                    sse_tool(
                        "call_234",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "drag_and_drop", "source": "#card", "target": "#column"}),
                    )
                } else if last_content.contains("check the tray status") {
                    sse_tool(
                        "call_271",
                        "control_superagent_tray",
                        &serde_json::json!({"action": "status"}),
                    )
                } else if last_content.contains("start the tray companion") {
                    sse_tool(
                        "call_272",
                        "control_superagent_tray",
                        &serde_json::json!({"action": "start"}),
                    )
                } else if last_content.contains("tray unknown action") {
                    sse_tool(
                        "call_273",
                        "control_superagent_tray",
                        &serde_json::json!({"action": "bogus"}),
                    )
                } else if last_content.contains("list the mcp servers") {
                    sse_tool(
                        "call_251",
                        "manage_mcp",
                        &serde_json::json!({"action": "list"}),
                    )
                } else if last_content.contains("add an mcp echo server") {
                    let stub_path =
                        std::env::var("SUPERAGENT_TEST_MCP_STUB_PATH").unwrap_or_default();
                    sse_tool(
                        "call_252",
                        "manage_mcp",
                        &serde_json::json!({"action": "add", "name": "echo2-mcp", "command": "bun", "args": [stub_path]}),
                    )
                } else if last_content.contains("remove the mcp echo server") {
                    sse_tool(
                        "call_253",
                        "manage_mcp",
                        &serde_json::json!({"action": "remove", "name": "echo2-mcp"}),
                    )
                } else if last_content.contains("show mcp stats") {
                    sse_tool(
                        "call_254",
                        "manage_mcp",
                        &serde_json::json!({"action": "stats"}),
                    )
                } else if last_content.contains("refresh the mcp server") {
                    sse_tool(
                        "call_255",
                        "manage_mcp",
                        &serde_json::json!({"action": "refresh", "name": "stub-mcp"}),
                    )
                } else if last_content.contains("reload the mcp servers") {
                    sse_tool(
                        "call_256",
                        "manage_mcp",
                        &serde_json::json!({"action": "reload"}),
                    )
                } else if last_content.contains("search academic journals") {
                    sse_tool(
                        "call_221",
                        "search_journal",
                        &serde_json::json!({"query": "otter research", "provider": "auto", "limit": 2}),
                    )
                } else if last_content.contains("search arxiv only") {
                    sse_tool(
                        "call_222",
                        "search_journal",
                        &serde_json::json!({"query": "otter", "provider": "arxiv", "limit": 2}),
                    )
                } else if last_content.contains("search journals failing") {
                    sse_tool(
                        "call_223",
                        "search_journal",
                        &serde_json::json!({"query": "fail37", "provider": "openalex", "limit": 2}),
                    )
                } else if last_content.contains("read the archived tool output") {
                    let archive_id = std::env::var("SUPERAGENT_TEST_ARCHIVE_ID")
                        .unwrap_or_default();
                    sse_tool(
                        "call_211",
                        "read_tool_archive",
                        &serde_json::json!({"id": archive_id}),
                    )
                } else if last_content.contains("start a managed background echo") {
                    sse_tool(
                        "call_201",
                        "run_background_process",
                        &serde_json::json!({"command": "echo MANAGE-MARKER-35"}),
                    )
                } else if last_content.contains("manage grep the log") {
                    sse_tool(
                        "call_202",
                        "manage_background_process",
                        &serde_json::json!({"action": "grep", "query": "MANAGE-MARKER-35"}),
                    )
                } else if last_content.contains("manage tail the log") {
                    sse_tool(
                        "call_203",
                        "manage_background_process",
                        &serde_json::json!({"action": "tail"}),
                    )
                } else if last_content.contains("manage list processes") {
                    sse_tool(
                        "call_204",
                        "manage_background_process",
                        &serde_json::json!({"action": "list"}),
                    )
                } else if last_content.contains("manage status without id") {
                    sse_tool(
                        "call_205",
                        "manage_background_process",
                        &serde_json::json!({"action": "status"}),
                    )
                } else if last_content.contains("manage unknown action") {
                    sse_tool(
                        "call_206",
                        "manage_background_process",
                        &serde_json::json!({"action": "explode"}),
                    )
                } else if last_content.contains("manage list log files") {
                    sse_tool(
                        "call_207",
                        "manage_background_process",
                        &serde_json::json!({"action": "list_logs"}),
                    )
                } else if last_content.contains("inspect the busy port") {
                    let busy_port: u64 = std::env::var("SUPERAGENT_TEST_BUSY_PORT")
                        .ok()
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(0);
                    sse_tool(
                        "call_191",
                        "inspect_port",
                        &serde_json::json!({"port": busy_port}),
                    )
                } else if last_content.contains("inspect the free port") {
                    let free_port: u64 = std::env::var("SUPERAGENT_TEST_FREE_PORT")
                        .ok()
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(0);
                    sse_tool(
                        "call_192",
                        "inspect_port",
                        &serde_json::json!({"port": free_port}),
                    )
                } else if last_content.contains("find the test process") {
                    sse_tool(
                        "call_193",
                        "find_process",
                        &serde_json::json!({"query": "superagent_core"}),
                    )
                } else if last_content.contains("inspect a bad port") {
                    sse_tool(
                        "call_194",
                        "inspect_port",
                        &serde_json::json!({"port": 70000}),
                    )
                } else if last_content.contains("free the free port") {
                    let free_port: u64 = std::env::var("SUPERAGENT_TEST_FREE_PORT")
                        .ok()
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(0);
                    sse_tool(
                        "call_195",
                        "free_port",
                        &serde_json::json!({"port": free_port}),
                    )
                } else if last_content.contains("kill a protected process") {
                    sse_tool(
                        "call_196",
                        "kill_process",
                        &serde_json::json!({"pid": 4, "force": true}),
                    )
                } else if last_content.contains("list the git worktrees") {
                    sse_tool(
                        "call_171",
                        "git_worktree",
                        &serde_json::json!({"action": "list"}),
                    )
                } else if last_content.contains("add a git worktree") {
                    sse_tool(
                        "call_172",
                        "git_worktree",
                        &serde_json::json!({"action": "add", "path": "../wt32-add", "branch": "wt32-branch"}),
                    )
                } else if last_content.contains("remove the git worktree") {
                    sse_tool(
                        "call_173",
                        "git_worktree",
                        &serde_json::json!({"action": "remove", "path": "../wt32-add"}),
                    )
                } else if last_content.contains("prune the git worktrees") {
                    sse_tool(
                        "call_174",
                        "git_worktree",
                        &serde_json::json!({"action": "prune"}),
                    )
                } else if last_content.contains("unknown worktree action") {
                    sse_tool(
                        "call_175",
                        "git_worktree",
                        &serde_json::json!({"action": "lst"}),
                    )
                } else if last_content.contains("search the web for otters") {
                    sse_tool(
                        "call_161",
                        "web_search",
                        &serde_json::json!({"query": "otter"}),
                    )
                } else if last_content.contains("search the web and fail") {
                    sse_tool(
                        "call_162",
                        "web_search",
                        &serde_json::json!({"query": "fail31"}),
                    )
                } else if last_content.contains("switch to debug mode") {
                    sse_tool(
                        "call_151",
                        "switch_mode",
                        &serde_json::json!({"mode": "debug", "reason": "test switch"}),
                    )
                } else if last_content.contains("switch to ask mode") {
                    sse_tool(
                        "call_152",
                        "switch_mode",
                        &serde_json::json!({"mode": "ask"}),
                    )
                } else if last_content.contains("switch to invalid mode") {
                    sse_tool(
                        "call_153",
                        "switch_mode",
                        &serde_json::json!({"mode": "bogus"}),
                    )
                } else if last_content.contains("list the installed skills") {
                    sse_tool(
                        "call_141",
                        "get_skills",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("find a probing skill") {
                    sse_tool(
                        "call_142",
                        "get_skills",
                        &serde_json::json!({"query": "otter29 probing ports"}),
                    )
                } else if last_content.contains("use the probing skill") {
                    sse_tool(
                        "call_143",
                        "use_skill",
                        &serde_json::json!({"skillName": "otter29-probing"}),
                    )
                } else if last_content.contains("use the orchestration skill") {
                    sse_tool(
                        "call_144",
                        "use_skill",
                        &serde_json::json!({"skillName": "master-agent-orchestration"}),
                    )
                } else if last_content.contains("use a missing skill") {
                    sse_tool(
                        "call_145",
                        "use_skill",
                        &serde_json::json!({"skillName": "nope29-missing"}),
                    )
                } else if last_content.contains("search the pinned knowledge") {
                    sse_tool(
                        "call_131",
                        "search_pinned_knowledge",
                        &serde_json::json!({"query": "codename Otter28"}),
                    )
                } else if last_content.contains("search pinned without query") {
                    sse_tool(
                        "call_134",
                        "search_pinned_knowledge",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("load the pinned session") {
                    sse_tool(
                        "call_132",
                        "load_pinned_session",
                        &serde_json::json!({"session_path": stub_transcript_path.as_str()}),
                    )
                } else if last_content.contains("load the database session") {
                    sse_tool(
                        "call_133",
                        "load_pinned_session",
                        &serde_json::json!({"session_path": "C:/u/.superagent-r/history/single/sess_a/sess_a.json"}),
                    )
                } else if last_content.contains("check browser status") {
                    sse_tool(
                        "call_111",
                        "browser_runtime_status",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("list browser targets") {
                    sse_tool(
                        "call_112",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "list_targets"}),
                    )
                } else if last_content.contains("navigate the browser") {
                    sse_tool(
                        "call_113",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "navigate", "url": "http://stub.example/"}),
                    )
                } else if last_content.contains("evaluate in the page") {
                    sse_tool(
                        "call_114",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "evaluate", "payload": {"expression": "document.title"}}),
                    )
                } else if last_content.contains("open a new tab") {
                    sse_tool(
                        "call_115",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "new_tab", "url": "http://stub.example/new"}),
                    )
                } else if last_content.contains("take a screenshot") {
                    sse_tool(
                        "call_116",
                        "control_chrome_cdp",
                        &serde_json::json!({"command": "screenshot", "outputPath": "shot.png"}),
                    )
                } else if last_content.contains("read the notes document") {
                    sse_tool(
                        "call_121",
                        "read_document",
                        &serde_json::json!({"filePath": "notes.md"}),
                    )
                } else if last_content.contains("read the word document") {
                    sse_tool(
                        "call_122",
                        "read_document",
                        &serde_json::json!({"filePath": "report.docx"}),
                    )
                } else if last_content.contains("read the excel document") {
                    sse_tool(
                        "call_123",
                        "read_document",
                        &serde_json::json!({"filePath": "data.xlsx"}),
                    )
                } else if last_content.contains("read the pdf document") {
                    sse_tool(
                        "call_124",
                        "read_document",
                        &serde_json::json!({"filePath": "hello.pdf"}),
                    )
                } else if last_content.contains("run officecli help") {
                    sse_tool(
                        "call_125",
                        "office_cli",
                        &serde_json::json!({"command": "help"}),
                    )
                } else if last_content.contains("inspect the pdf") {
                    sse_tool(
                        "call_131",
                        "pdf_inspect",
                        &serde_json::json!({"inputPath": "hello.pdf"}),
                    )
                } else if last_content.contains("extract the pdf text") {
                    sse_tool(
                        "call_132",
                        "pdf_extract",
                        &serde_json::json!({"inputPath": "hello.pdf"}),
                    )
                } else if last_content.contains("rotate the pdf") {
                    sse_tool(
                        "call_133",
                        "pdf_edit",
                        &serde_json::json!({"inputPath": "hello.pdf", "outputPath": "rotated.pdf", "operations": [{"op": "rotate_pages", "degrees": 90}]}),
                    )
                } else if last_content.contains("split the pdf") {
                    sse_tool(
                        "call_134",
                        "pdf_split",
                        &serde_json::json!({"inputPath": "hello.pdf", "outputPrefix": "part", "groups": [[1]]}),
                    )
                } else if last_content.contains("inspect the image") {
                    sse_tool(
                        "call_141",
                        "media_inspect",
                        &serde_json::json!({"inputPath": "tiny.png"}),
                    )
                } else if last_content.contains("show media capabilities") {
                    sse_tool(
                        "call_142",
                        "media_capabilities",
                        &serde_json::json!({}),
                    )
                } else if last_content.contains("plan the conversion") {
                    sse_tool(
                        "call_143",
                        "media_plan",
                        &serde_json::json!({"inputPath": "tiny.png", "outputPath": "planned.jpg", "mode": "convert"}),
                    )
                } else if last_content.contains("resize the image") {
                    sse_tool(
                        "call_144",
                        "media_transform",
                        &serde_json::json!({"inputPath": "tiny.png", "outputPath": "resized.png", "operation": "resize", "width": 4, "height": 4, "allowEnlarge": true}),
                    )
                } else if last_content.contains("convert the image") {
                    sse_tool(
                        "call_145",
                        "media_convert",
                        &serde_json::json!({"inputPath": "tiny.png", "outputPath": "tiny.jpg"}),
                    )
                } else if last_content.contains("list selfdev lessons") {
                    sse_tool(
                        "call_151",
                        "selfdev_review",
                        &serde_json::json!({"action": "list"}),
                    )
                } else if last_content.contains("approve the lesson") {
                    sse_tool(
                        "call_152",
                        "selfdev_review",
                        &serde_json::json!({"action": "approve", "lessonId": "lesson-1", "version": 1}),
                    )
                } else if last_content.contains("retire the lesson") {
                    sse_tool(
                        "call_153",
                        "selfdev_review",
                        &serde_json::json!({"action": "retire", "lessonId": "lesson-1", "version": 2, "reason": "superseded by new guidance"}),
                    )
                } else if last_content.contains("synthesize a skill") {
                    sse_tool(
                        "call_154",
                        "synthesize_skill",
                        &serde_json::json!({"taskDescription": "Fix flaky websocket reconnects", "skillName": "ws-reconnect", "category": "networking"}),
                    )
                } else if last_content.contains("make the dir") {
                    sse_tool(
                        "call_1",
                        "run_command",
                        &serde_json::json!({"command": "mkdir probe-dir"}),
                    )
                } else if last_content.contains("ask me") {
                    sse_tool(
                        "call_2",
                        "ask_question",
                        &serde_json::json!({"question": "Pick a color", "options": ["red", "blue"]}),
                    )
                } else {
                    let hel = serde_json::json!({"choices": [{"delta": {"content": "Hel"}}]});
                    let lo = serde_json::json!({"choices": [{"delta": {"content": "lo"}}]});
                    let usage = serde_json::json!({"choices": [], "usage": {"prompt_tokens": 123, "completion_tokens": 7}});
                    format!("data: {hel}\n\ndata: {lo}\n\ndata: {usage}\n\ndata: [DONE]\n\n")
                };
                    ("text/event-stream", sse)
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: {ctype}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });
    }
    let config_dir = dir.to_string_lossy().replace('\\', "/");
    let db_path = dir.join("history.db");
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch(
        "CREATE TABLE sessions (
           id TEXT PRIMARY KEY, file_path TEXT NOT NULL, display_name TEXT NOT NULL,
           message_count INTEGER NOT NULL DEFAULT 0, last_modified INTEGER NOT NULL,
           preview TEXT NOT NULL DEFAULT '', working_directory TEXT,
           active_preset TEXT, workspace_id TEXT, first_chat TEXT, last_chat TEXT,
           created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE messages (
           id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
           role TEXT NOT NULL, content TEXT NOT NULL, sequence_order INTEGER NOT NULL,
           timestamp INTEGER NOT NULL DEFAULT 0, turn_id TEXT,
           tool_calls TEXT, tool_results TEXT
         );
         CREATE VIRTUAL TABLE messages_fts USING fts5(
           session_id UNINDEXED, role UNINDEXED, content, display_name
         );
         INSERT INTO messages (id, session_id, role, content, sequence_order, timestamp, turn_id, tool_calls, tool_results) VALUES
           (1, 'sess_a', 'user', 'first-a needle', 0, 1000, 't1', NULL, NULL),
           (2, 'sess_a', 'assistant', 'ans', 1, 2000, NULL, '[{\"id\":\"c1\",\"name\":\"run\"}]', NULL),
           (3, 'sess_a', 'user', 'last-a', 2, 3000, NULL, NULL, NULL),
           (4, 'sess_d', 'user', 'delta needle', 0, 1500, NULL, NULL, NULL),
           (5, 'sess_d', 'assistant', 'delta reply', 1, 1600, NULL, NULL, NULL),
           (6, 'sess_b', 'user', 'other needle', 0, 2500, NULL, NULL, NULL);
         INSERT INTO messages_fts (rowid, session_id, role, content, display_name) VALUES
           (1, 'sess_a', 'user', 'first-a needle', 'Alpha'),
           (2, 'sess_a', 'assistant', 'ans', 'Alpha'),
           (3, 'sess_a', 'user', 'last-a', 'Alpha'),
           (4, 'sess_d', 'user', 'delta needle', 'Delta'),
           (5, 'sess_d', 'assistant', 'delta reply', 'Delta'),
           (6, 'sess_b', 'user', 'other needle', 'Other ws');
         CREATE TABLE workspaces (
           id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE,
           is_trusted INTEGER NOT NULL DEFAULT 1,
           created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
           updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
           name TEXT
         );
         INSERT INTO workspaces (id, path, is_trusted) VALUES
           ('w1', 'D:\\work', 1),
           ('w2', 'D:\\other', 0),
           ('w3', 'D:\\proj', 1);",
    )
    .unwrap();
    let insert = "INSERT INTO sessions (id,file_path,display_name,message_count,last_modified,preview,working_directory,first_chat,last_chat) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)";
    conn.execute(
        insert,
        rusqlite::params![
            "sess_a",
            "C:/u/.superagent-r/history/single/sess_a/sess_a.json",
            "Alpha",
            2_i64,
            3000_i64,
            "pa",
            "D:\\work\\proj",
            "",
            ""
        ],
    )
    .unwrap();
    conn.execute(
        insert,
        rusqlite::params![
            "sess_b",
            "C:/u/.superagent-r/history/single/sess_b/sess_b.json",
            "Other ws",
            5_i64,
            4000_i64,
            "pb",
            "D:\\other",
            "Chat b",
            ""
        ],
    )
    .unwrap();
    conn.execute(
        insert,
        rusqlite::params![
            "sess_c",
            "C:/u/.superagent-r/history/subagents/sess_c.json",
            "Subagent row",
            1_i64,
            5000_i64,
            "pc",
            "D:\\work",
            "",
            ""
        ],
    )
    .unwrap();
    conn.execute(
        insert,
        rusqlite::params![
            "sess_d",
            "C:/u/.superagent-r/history/single/sess_d/sess_d.json",
            "Delta",
            7_i64,
            2000_i64,
            "pd",
            "D:\\work",
            "Chat d",
            "Last d"
        ],
    )
    .unwrap();
    drop(conn);
    std::fs::write(
        dir.join("server-info-17931.json"),
        serde_json::json!({"port": 17931, "authToken": "test-token"}).to_string(),
    )
    .unwrap();
    // Master key (32 bytes of 0x07, base64) + a model-config whose enc:v1:
    // value was produced by Node crypto (see gen-enc-vector evidence).
    std::fs::write(
        dir.join(".secret-key"),
        "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
    )
    .unwrap();
    let stub_path = format!(
        "{}/mcp-stub.mjs",
        dir.to_string_lossy().replace('\\', "/")
    );
    std::fs::write(dir.join("mcp-stub.mjs"), MCP_STUB_SOURCE).unwrap();
    let model_config = serde_json::json!({
        "mcpServers": {"stub-mcp": {"command": "bun", "args": [stub_path]}},
        "providers": [
            {"id": "enc-prov", "name": "Enc", "apiKey": "enc:v1:AwMDAwMDAwMDAwMD1WsuyfvzYf5rM6FXmSA03VaVjnM2STcsDiU7KIAyhjXU", "custom": 1},
            {"id": "plain-prov", "apiKey": "sk-livekey123456"},
            {"id": "short-prov", "apiKey": "abc"},
            {"id": "nokey-prov"},
            {"id": "stub-prov", "name": "Stub", "provider": "custom", "apiKey": "enc:v1:AwMDAwMDAwMDAwMD1WsuyfvzYf5rM6FXmSA03VaVjnM2STcsDiU7KIAyhjXU", "baseUrl": format!("http://127.0.0.1:{stub_port}")}
        ],
        "presets": {"single": [
            {"name": "P1", "models": {"superagent": {"providerProfileId": "stub-prov", "model": "stub-model"}}},
            {"id": "p2", "name": "P2"}
        ]},
        "activePresetId": {"single": "p1"},
        "settings": {
            "concurrencyLimit": 4,
            "contextWorkingLimit": 1000,
            "loopStagnationHintAt": 0,
            "selfdev": {"enabled": false, "maxBatchSize": 99999, "storePath": "  "}
        }
    });
    std::fs::write(dir.join("model-config.json"), model_config.to_string()).unwrap();
    configure(
        CoreConfig {
            config_dir: config_dir.clone(),
            db_path: db_path.to_string_lossy().replace('\\', "/"),
            port: 17931,
            version: "1.30.0".to_string(),
            default_client_mode: "tline".to_string(),
            supervised: false,
        },
        vec![],
    );
    ensure_runtime_tables();
    (dir, config_dir, captured, stub_port)
}

fn dispatch(engine: &mut Engine, req: Value) -> Value {
    let out = handle_request(engine, &req.to_string()).expect("handle_request");
    serde_json::from_str(&out).expect("envelope json")
}

fn sessions_req(extra_query: Value, auth: bool) -> Value {
    let mut query = serde_json::json!({"limit": "10"});
    if let Value::Object(map) = &extra_query {
        for (k, v) in map {
            query[k] = v.clone();
        }
    }
    let mut headers = serde_json::json!({
        "x-workspace-path": "D:\\work",
        "x-client-mode": "tline",
    });
    if auth {
        headers["authorization"] = Value::String("Bearer test-token".to_string());
    }
    serde_json::json!({
        "method": "GET",
        "path": "/api/history/sessions",
        "query": query,
        "headers": headers,
        "body": "",
    })
}

#[test]
fn ping_and_sessions_match_typescript_contract() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _, _) = fixture();
    let mut engine = build_engine(include_str!("core.rn")).expect("engine");

    // C1: ping shape.
    let ping = dispatch(
        &mut engine,
        serde_json::json!({"method":"GET","path":"/api/ping","query":{},"headers":{},"body":""}),
    );
    assert_eq!(ping["status"], 200);
    let ping_body: Value = serde_json::from_str(ping["body"].as_str().unwrap()).unwrap();
    assert_eq!(ping_body["status"], "ok");
    assert_eq!(ping_body["version"], "1.30.0");
    assert!(ping_body["timestamp"].as_i64().unwrap() > 0);

    // C1b: authenticated status shape (used by coreSupervisor & Tray verified_owner).
    let status_denied = dispatch(
        &mut engine,
        serde_json::json!({"method":"GET","path":"/api/status","query":{},"headers":{},"body":""}),
    );
    assert_eq!(status_denied["status"], 401);
    let status_ok = dispatch(
        &mut engine,
        serde_json::json!({"method":"GET","path":"/api/status","query":{},"headers":auth_headers(serde_json::json!({})),"body":""}),
    );
    assert_eq!(status_ok["status"], 200);
    let status_body: Value = serde_json::from_str(status_ok["body"].as_str().unwrap()).unwrap();
    assert_eq!(status_body["status"], "online");
    assert_eq!(status_body["version"], "1.30.0");
    assert!(status_body["pid"].as_i64().unwrap() > 0);
    assert!(status_body["timestamp"].as_i64().unwrap() > 0);
    assert!(status_body.get("sessionId").is_none());

    // C1c: status echoes sessionId only for a session bound via /api/init
    // (T-Line reconnect contract); unknown ids never verify as connected.
    let unknown_status = dispatch(
        &mut engine,
        req(
            "GET",
            "/api/status",
            serde_json::json!({"sessionId": "sess_unknown"}),
            auth_headers(serde_json::json!({})),
        ),
    );
    assert_eq!(unknown_status["status"], 200);
    assert!(body_of(&unknown_status).get("sessionId").is_none());

    let init = dispatch(
        &mut engine,
        serde_json::json!({
            "method": "POST",
            "path": "/api/init",
            "query": {},
            "headers": auth_headers(serde_json::json!({})),
            "body": serde_json::json!({"workspace": "D:\\work"}).to_string(),
        }),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let bound_sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let bound_status = dispatch(
        &mut engine,
        req(
            "GET",
            "/api/status",
            serde_json::json!({"sessionId": bound_sid.clone()}),
            auth_headers(serde_json::json!({})),
        ),
    );
    assert_eq!(bound_status["status"], 200);
    assert_eq!(body_of(&bound_status)["sessionId"], bound_sid.as_str());

    // C1c2: switch-workspace binds a fresh session like init, rejects a
    // missing workspace, and refuses to rebind across workspaces.
    let switch_missing = dispatch(
        &mut engine,
        serde_json::json!({
            "method": "POST",
            "path": "/api/switch-workspace",
            "query": {},
            "headers": auth_headers(serde_json::json!({})),
            "body": serde_json::json!({}).to_string(),
        }),
    );
    assert_eq!(switch_missing["status"], 400);
    let switched = dispatch(
        &mut engine,
        serde_json::json!({
            "method": "POST",
            "path": "/api/switch-workspace",
            "query": {},
            "headers": auth_headers(serde_json::json!({})),
            "body": serde_json::json!({"workspace": "D:\\work", "sessionId": "sess_switch_probe"}).to_string(),
        }),
    );
    assert_eq!(switched["status"], 200, "switch: {switched}");
    assert_eq!(body_of(&switched)["sessionId"], "sess_switch_probe");
    let switch_echo = dispatch(
        &mut engine,
        req(
            "GET",
            "/api/status",
            serde_json::json!({"sessionId": "sess_switch_probe"}),
            auth_headers(serde_json::json!({})),
        ),
    );
    assert_eq!(body_of(&switch_echo)["sessionId"], "sess_switch_probe");
    let switch_conflict = dispatch(
        &mut engine,
        serde_json::json!({
            "method": "POST",
            "path": "/api/switch-workspace",
            "query": {},
            "headers": auth_headers(serde_json::json!({})),
            "body": serde_json::json!({"workspace": "D:\\other", "sessionId": "sess_switch_probe"}).to_string(),
        }),
    );
    assert_eq!(switch_conflict["status"], 409);

    // C1d: supervised-worker drain report (crash-recovery adoption gate).
    // Identity comes from the supervisor-provided env; the endpoint fails
    // closed without the inspect token.
    let env_keys = [
        "SUPERAGENT_CORE_INSPECT_TOKEN",
        "SUPERAGENT_CORE_GENERATION_ID",
        "SUPERAGENT_CORE_WORKER_PID",
        "SUPERAGENT_CORE_TRANSPORT_ISOLATED",
        "SUPERAGENT_CORE_VISION_OWNER",
    ];
    let saved_env: Vec<(String, Option<String>)> = env_keys
        .iter()
        .map(|k| (k.to_string(), std::env::var(k).ok()))
        .collect();
    let inspect_token = "d".repeat(64);
    std::env::set_var("SUPERAGENT_CORE_INSPECT_TOKEN", &inspect_token);
    std::env::set_var("SUPERAGENT_CORE_GENERATION_ID", "test-generation-1");
    std::env::set_var("SUPERAGENT_CORE_WORKER_PID", "424242");
    std::env::set_var("SUPERAGENT_CORE_TRANSPORT_ISOLATED", "1");
    std::env::set_var("SUPERAGENT_CORE_VISION_OWNER", "0");

    let mut drain = |headers: Value| {
        dispatch(
            &mut engine,
            req("GET", "/_core/internal/drain", serde_json::json!({}), headers),
        )
    };
    let no_token = drain(auth_headers(serde_json::json!({})));
    assert_eq!(no_token["status"], 401);
    let wrong_token = drain(auth_headers(
        serde_json::json!({"x-superagent-internal-token": "wrong"}),
    ));
    assert_eq!(wrong_token["status"], 401);
    let drain_ok = drain(auth_headers(
        serde_json::json!({"x-superagent-internal-token": inspect_token.clone()}),
    ));
    assert_eq!(drain_ok["status"], 200, "drain: {drain_ok}");
    let report = body_of(&drain_ok);
    assert_eq!(report["pid"], 424242);
    assert_eq!(report["workerGenerationId"], "test-generation-1");
    assert_eq!(report["transportIsolated"], true);
    assert_eq!(report["visionOwner"], false);
    assert!(report["metrics"].is_object());
    assert!(report["metrics"]["sessions"].as_u64().unwrap_or(0) >= 1);
    assert_eq!(
        report["safe"].as_bool(),
        Some(report["blockers"].as_array().unwrap().is_empty())
    );

    // Daemon lifecycle verification compares status.pid against the
    // supervisor-recorded worker pid, so it comes from the same env.
    let daemon_status = dispatch(
        &mut engine,
        req(
            "GET",
            "/api/daemon/status",
            serde_json::json!({}),
            auth_headers(serde_json::json!({})),
        ),
    );
    assert_eq!(daemon_status["status"], 200, "daemon: {daemon_status}");
    assert_eq!(body_of(&daemon_status)["pid"], 424242);

    for (key, old) in saved_env {
        match old {
            Some(value) => std::env::set_var(&key, value),
            None => std::env::remove_var(&key),
        }
    }

    // C1e: delegate status carries the supervisor handover contract fields
    // (coreDelegateHandover.ts validator) even though the native worker
    // does not own the 17341 listener.
    let delegate_status = dispatch(
        &mut engine,
        req(
            "GET",
            "/api/desktop/delegate/status",
            serde_json::json!({}),
            auth_headers(serde_json::json!({})),
        ),
    );
    assert_eq!(delegate_status["status"], 200, "delegate: {delegate_status}");
    let delegate_body = body_of(&delegate_status);
    assert_eq!(delegate_body["success"], true);
    assert_eq!(delegate_body["port"], 17341);
    assert_eq!(delegate_body["openSockets"], 0);
    assert_eq!(delegate_body["activeProfiles"], serde_json::json!([]));

    // C1e2: delegate lifecycle start/stop/status forwards to the
    // supervisor over the control channel; with no supervisor registered
    // for the public port it fails closed (409), while already-satisfied
    // states succeed from the 17341 probe alone. Pin the public port to
    // an unregistered one so the result is environment-independent.
    let saved_public_port = std::env::var("SUPERAGENT_CORE_PUBLIC_PORT").ok();
    std::env::set_var("SUPERAGENT_CORE_PUBLIC_PORT", "17991");
    let delegate_port_open = std::net::TcpStream::connect("127.0.0.1:17341").is_ok();
    let mut delegate_lifecycle = |body: Value| {
        dispatch(
            &mut engine,
            serde_json::json!({
                "method": "POST",
                "path": "/api/desktop/delegate/lifecycle",
                "query": {},
                "headers": auth_headers(serde_json::json!({})),
                "body": body.to_string(),
            }),
        )
    };
    let bogus = delegate_lifecycle(serde_json::json!({"action": "bogus"}));
    assert_eq!(bogus["status"], 400, "bogus delegate action: {bogus}");
    let start = delegate_lifecycle(serde_json::json!({"action": "start"}));
    if delegate_port_open {
        assert_eq!(start["status"], 200, "delegate start (already owned): {start}");
        assert_eq!(body_of(&start)["running"], true);
    } else {
        assert_eq!(start["status"], 409, "delegate start (no supervisor): {start}");
        assert_eq!(body_of(&start)["code"], "DELEGATE_LIFECYCLE_FORWARD_FAILED");
    }
    let delegate_status_post =
        delegate_lifecycle(serde_json::json!({"action": "status"}));
    assert_eq!(delegate_status_post["status"], 200, "delegate status POST: {delegate_status_post}");
    assert_eq!(body_of(&delegate_status_post)["running"], delegate_port_open);

    // C1f: desktop lifecycle console (Tray bridge contract): read-only
    // profile/dashboard, remote-ingress and mutation rejection.
    let mut lifecycle = |body: Value, headers: Value| {
        dispatch(
            &mut engine,
            serde_json::json!({
                "method": "POST",
                "path": "/api/desktop/lifecycle",
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            }),
        )
    };
    let profile = lifecycle(
        serde_json::json!({"action": "profile", "service": "tray"}),
        auth_headers(serde_json::json!({})),
    );
    assert_eq!(profile["status"], 200, "profile: {profile}");
    let profile_body = body_of(&profile);
    assert_eq!(profile_body["success"], true);
    assert_eq!(profile_body["data"]["profiles"][0]["service"], "tray", "profile_body={profile_body}");
    let dashboard = lifecycle(
        serde_json::json!({"action": "dashboard", "service": "tray", "limit": 5}),
        auth_headers(serde_json::json!({})),
    );
    assert_eq!(dashboard["status"], 200, "dashboard: {dashboard}");
    let dashboard_body = body_of(&dashboard);
    assert_eq!(dashboard_body["data"]["summary"]["total"], 1);
    assert_eq!(dashboard_body["data"]["telemetryBudget"]["budgetMs"], 6000);
    assert!(dashboard_body["data"]["telemetryBudget"]["durationMs"].is_number());
    let remote = lifecycle(
        serde_json::json!({"action": "profile"}),
        auth_headers(serde_json::json!({"x-forwarded-for": "203.0.113.1"})),
    );
    assert_eq!(remote["status"], 403);
    let stop_rest = lifecycle(
        serde_json::json!({"action": "stop", "service": "rest_tunnel", "confirm": true, "operationId": "native-stage-invalid"}),
        auth_headers(serde_json::json!({})),
    );
    assert_eq!(stop_rest["status"], 409);
    let watchdog = lifecycle(
        serde_json::json!({"action": "watchdog", "confirm": true}),
        auth_headers(serde_json::json!({})),
    );
    assert_eq!(watchdog["status"], 409, "watchdog: {watchdog}");
    let watchdog_err = body_of(&watchdog)["error"].as_str().unwrap_or("").to_string();
    assert!(
        watchdog_err.contains("No supervised core is registered on port 17991"),
        "watchdog_err={watchdog_err}"
    );
    // Non-owner-bound mutations forward to the supervisor; without a
    // registration they fail closed (409) naming the missing supervisor
    // instead of the old blanket unsupported error.
    let vision_stop = lifecycle(
        serde_json::json!({"action": "stop", "service": "vision", "confirm": true}),
        auth_headers(serde_json::json!({})),
    );
    assert_eq!(vision_stop["status"], 409, "vision_stop: {vision_stop}");
    let vision_err = body_of(&vision_stop)["error"].as_str().unwrap_or("").to_string();
    assert!(
        vision_err.contains("No supervised core is registered on port 17991"),
        "vision_err={vision_err}"
    );
    match saved_public_port {
        Some(value) => std::env::set_var("SUPERAGENT_CORE_PUBLIC_PORT", value),
        None => std::env::remove_var("SUPERAGENT_CORE_PUBLIC_PORT"),
    }

    // C1g: manual compaction route — small fixture sessions need no
    // summarization (changed:false), unknown sessions are rejected.
    let mut compact = |body: Value| {
        dispatch(
            &mut engine,
            serde_json::json!({
                "method": "POST",
                "path": "/api/history/compaction/compact",
                "query": {},
                "headers": auth_headers(serde_json::json!({})),
                "body": body.to_string(),
            }),
        )
    };
    let compact_ok = compact(serde_json::json!({"sessionId": "sess_a"}));
    assert_eq!(compact_ok["status"], 200, "compact: {compact_ok}");
    let compact_body = body_of(&compact_ok);
    assert_eq!(compact_body["success"], true);
    assert_eq!(compact_body["strategy"], "summarization");
    let compact_unknown = compact(serde_json::json!({"sessionId": "sess_nope_missing"}));
    assert_eq!(compact_unknown["status"], 409);

    // Auth gate.
    let denied = dispatch(&mut engine, sessions_req(serde_json::json!({}), false));
    assert_eq!(denied["status"], 401);

    // C2: workspace-filtered, newest first, subagent path excluded.
    let resp = dispatch(&mut engine, sessions_req(serde_json::json!({}), true));
    assert_eq!(resp["status"], 200, "resp: {resp}");
    let body: Value = serde_json::from_str(resp["body"].as_str().unwrap()).unwrap();
    assert_eq!(body["success"], true);
    assert_eq!(body["totalCount"], 2, "body: {body}");
    assert_eq!(body["hasMore"], false);
    let sessions = body["sessions"].as_array().unwrap();
    assert_eq!(sessions[0]["id"], "sess_a");
    assert_eq!(sessions[0]["displayName"], "Alpha");
    assert_eq!(sessions[0]["messageCount"], 2);
    assert_eq!(sessions[0]["lastModified"], "1970-01-01T00:00:03.000Z");
    assert_eq!(sessions[0]["firstChat"], "first-a needle");
    assert_eq!(sessions[0]["lastChat"], "last-a");
    assert_eq!(sessions[1]["id"], "sess_d");
    assert_eq!(sessions[1]["firstChat"], "Chat d");

    // crossSession=true includes the other-workspace row (not subagents).
    let cross = dispatch(
        &mut engine,
        sessions_req(serde_json::json!({"crossSession": "true"}), true),
    );
    let cross_body: Value = serde_json::from_str(cross["body"].as_str().unwrap()).unwrap();
    assert_eq!(cross_body["totalCount"], 3, "body: {cross_body}");

    // Unknown route.
    let missing = dispatch(
        &mut engine,
        serde_json::json!({"method":"GET","path":"/nope","query":{},"headers":{},"body":""}),
    );
    assert_eq!(missing["status"], 404);
    assert_eq!(missing["body"], "{\"error\":\"not found\"}");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn workspace_subpath_case_sensitivity_follows_platform() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _) = fixture();
    let workspace = dir.join("CaseWorkspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let db = Connection::open(format!("{config_dir}/history.db")).unwrap();
    db.execute(
        "INSERT INTO sessions (id,file_path,display_name,message_count,last_modified,preview,working_directory,created_at,updated_at) VALUES ('sess_case','x.json','Case',1,6000,'',?1,6000,6000)",
        rusqlite::params![workspace.to_string_lossy().replace('\\', "/")],
    )
    .unwrap();
    drop(db);

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let mut req = sessions_req(serde_json::json!({"limit": "100"}), true);
    req["headers"]["x-workspace-path"] =
        Value::String(workspace.to_string_lossy().to_uppercase());
    let resp = dispatch(&mut engine, req);
    assert_eq!(resp["status"], 200, "resp: {resp}");
    let body: Value = serde_json::from_str(resp["body"].as_str().unwrap()).unwrap();
    let ids: Vec<&str> = body["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|s| s["id"].as_str())
        .collect();
    assert_eq!(
        ids.contains(&"sess_case"),
        cfg!(windows),
        "local workspace subpaths lowercase on win32 only: {body}"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn init_trusts_workspace_in_db_and_git_config() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let project = dir.join("trusted-project");
    std::fs::create_dir_all(&project).unwrap();
    let ws = project.to_string_lossy().replace('\\', "/");
    let gitconfig = dir.join("test-gitconfig");
    let previous = std::env::var_os("GIT_CONFIG_GLOBAL");
    std::env::set_var("GIT_CONFIG_GLOBAL", &gitconfig);

    crate::rune_natives::sa_trust_workspace(&ws);
    let git_text = std::fs::read_to_string(&gitconfig).unwrap_or_default();
    match previous {
        Some(value) => std::env::set_var("GIT_CONFIG_GLOBAL", value),
        None => std::env::remove_var("GIT_CONFIG_GLOBAL"),
    }

    let db = Connection::open(format!("{config_dir}/history.db")).unwrap();
    let (id, path, name, trusted): (String, String, Option<String>, i64) = db
        .query_row(
            "SELECT id, path, name, is_trusted FROM workspaces WHERE path = ?1",
            [&ws],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(id, crate::daemon_exec::workspace_id_for(&ws));
    assert_eq!(path, ws);
    assert_eq!(name.as_deref(), Some("trusted-project"));
    assert_eq!(trusted, 1);
    assert!(git_text.contains(&ws), "gitconfig missing safe.directory: {git_text}");

    let _ = std::fs::remove_dir_all(&dir);
}

fn req(method: &str, path: &str, query: Value, headers: Value) -> Value {
    serde_json::json!({
        "method": method,
        "path": path,
        "query": query,
        "headers": headers,
        "body": "",
    })
}

fn auth_headers(extra: Value) -> Value {
    let mut headers = serde_json::json!({
        "authorization": "Bearer test-token",
        "x-client-mode": "tline",
    });
    if let Value::Object(map) = &extra {
        for (k, v) in map {
            headers[k] = v.clone();
        }
    }
    headers
}

fn body_of(resp: &Value) -> Value {
    serde_json::from_str(resp["body"].as_str().unwrap()).unwrap()
}

#[test]
fn history_and_search_match_typescript_contract() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _, _) = fixture();
    let mut engine = build_engine(include_str!("core.rn")).expect("engine");

    // History happy path: order, decoded content, toolCalls, turnId.
    let resp = dispatch(
        &mut engine,
        req("GET", "/api/history", serde_json::json!({"sessionId": "sess_a"}), auth_headers(serde_json::json!({}))),
    );
    assert_eq!(resp["status"], 200, "resp: {resp}");
    let body = body_of(&resp);
    assert_eq!(body["totalCount"], 3);
    assert_eq!(body["hasMore"], false);
    let msgs = body["messages"].as_array().unwrap();
    assert_eq!(msgs[0]["content"], "first-a needle");
    assert_eq!(msgs[0]["turnId"], "t1");
    assert_eq!(msgs[1]["toolCalls"][0]["name"], "run");
    assert_eq!(msgs[1]["turnId"], Value::Null);
    assert_eq!(msgs[1]["timestamp"], 2000);
    assert_eq!(msgs[2]["content"], "last-a");

    // sameChatWorkspace normalization: case/slash-insensitive equality.
    let ok_ws = dispatch(
        &mut engine,
        req(
            "GET",
            "/api/history",
            serde_json::json!({"sessionId": "sess_a"}),
            auth_headers(serde_json::json!({"x-workspace-path": "d:/WORK/proj"})),
        ),
    );
    assert_eq!(ok_ws["status"], 200);

    // Workspace guard: 403 for a different workspace.
    let denied = dispatch(
        &mut engine,
        req(
            "GET",
            "/api/history",
            serde_json::json!({"sessionId": "sess_a"}),
            auth_headers(serde_json::json!({"x-workspace-path": "D:\\other"})),
        ),
    );
    assert_eq!(denied["status"], 403);
    assert!(body_of(&denied)["error"]
        .as_str()
        .unwrap()
        .contains("different workspace"));

    // Pagination from offset (TS slices from the start, not the tail).
    let page = dispatch(
        &mut engine,
        req(
            "GET",
            "/api/history",
            serde_json::json!({"sessionId": "sess_a", "limit": "1", "offset": "1"}),
            auth_headers(serde_json::json!({})),
        ),
    );
    let page_body = body_of(&page);
    assert_eq!(page_body["totalCount"], 3);
    assert_eq!(page_body["hasMore"], true);
    assert_eq!(page_body["messages"].as_array().unwrap().len(), 1);
    assert_eq!(page_body["messages"][0]["content"], "ans");

    // Unknown session and missing sessionId both yield the empty shape.
    for query in [
        serde_json::json!({"sessionId": "nope"}),
        serde_json::json!({}),
    ] {
        let empty = dispatch(
            &mut engine,
            req("GET", "/api/history", query, auth_headers(serde_json::json!({}))),
        );
        let empty_body = body_of(&empty);
        assert_eq!(empty["status"], 200);
        assert_eq!(empty_body["totalCount"], 0);
        assert_eq!(empty_body["messages"].as_array().unwrap().len(), 0);
    }

    // Auth gate applies.
    let unauth = dispatch(
        &mut engine,
        req("GET", "/api/history", serde_json::json!({"sessionId": "sess_a"}), serde_json::json!({})),
    );
    assert_eq!(unauth["status"], 401);

    // Search: empty query short-circuits.
    let empty_search = dispatch(
        &mut engine,
        req(
            "GET",
            "/api/history/search",
            serde_json::json!({"q": "  "}),
            auth_headers(serde_json::json!({"x-workspace-path": "D:\\work"})),
        ),
    );
    assert_eq!(body_of(&empty_search)["results"].as_array().unwrap().len(), 0);

    // Search FTS + workspace filter: sess_b lives in another workspace.
    let found = dispatch(
        &mut engine,
        req(
            "GET",
            "/api/history/search",
            serde_json::json!({"q": "needle"}),
            auth_headers(serde_json::json!({"x-workspace-path": "D:\\work"})),
        ),
    );
    let found_body = body_of(&found);
    let ids: Vec<&str> = found_body["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["sessionId"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec!["sess_d", "sess_a"], "body: {found_body}");

    // Without a workspace header there is no filtering.
    let unfiltered = dispatch(
        &mut engine,
        req(
            "GET",
            "/api/history/search",
            serde_json::json!({"q": "needle"}),
            auth_headers(serde_json::json!({})),
        ),
    );
    assert_eq!(body_of(&unfiltered)["results"].as_array().unwrap().len(), 3);

    // LIKE fallback: substring spanning token boundaries misses FTS prefix.
    let liked = dispatch(
        &mut engine,
        req(
            "GET",
            "/api/history/search",
            serde_json::json!({"q": "elta nee"}),
            auth_headers(serde_json::json!({"x-workspace-path": "D:\\work"})),
        ),
    );
    let liked_body = body_of(&liked);
    let liked_results = liked_body["results"].as_array().unwrap();
    assert_eq!(liked_results.len(), 1, "body: {liked_body}");
    assert_eq!(liked_results[0]["sessionId"], "sess_d");
    assert_eq!(liked_results[0]["content"], "delta needle");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn history_without_session_id_uses_live_session_for_workspace() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _, _) = fixture();
    let mut engine = build_engine(include_str!("core.rn")).expect("engine");

    crate::rune_natives::sa_session_bind("sess_a", "D:/work/proj", "tline", "single", "");
    let resp = dispatch(
        &mut engine,
        req(
            "GET",
            "/api/history",
            serde_json::json!({"limit": "2", "offset": "0"}),
            auth_headers(serde_json::json!({"x-workspace-path": "D:\\work\\proj"})),
        ),
    );
    assert_eq!(resp["status"], 200, "resp: {resp}");
    let body = body_of(&resp);
    assert_eq!(body["totalCount"], 3, "body: {body}");
    assert_eq!(body["hasMore"], true);
    let messages = body["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0]["content"], "first-a needle");

    // A live session from another workspace must not leak through the fallback.
    let other = dispatch(
        &mut engine,
        req(
            "GET",
            "/api/history",
            serde_json::json!({}),
            auth_headers(serde_json::json!({"x-workspace-path": "D:\\other"})),
        ),
    );
    assert_eq!(other["status"], 200);
    assert_eq!(body_of(&other)["totalCount"], 0);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn history_attaches_validated_visual_blocks() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _, _) = fixture();
    let db = Connection::open(format!("{config_dir}/history.db")).unwrap();
    let content = r#"Result:
```chart
{"type":"bar","title":"Builds","labels":["x","y"],"data":[{"label":"x","value":3},{"label":"y","value":5}]}
```"#;
    db.execute(
        "INSERT INTO messages (session_id, role, content, sequence_order, timestamp) VALUES ('sess_a','assistant',?1,9,4000)",
        rusqlite::params![content],
    )
    .unwrap();
    drop(db);

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let resp = dispatch(
        &mut engine,
        req(
            "GET",
            "/api/history",
            serde_json::json!({"sessionId": "sess_a"}),
            auth_headers(serde_json::json!({})),
        ),
    );
    assert_eq!(resp["status"], 200, "resp: {resp}");
    let body = body_of(&resp);
    let messages = body["messages"].as_array().unwrap();
    assert!(messages[0].get("blocks").is_none());
    let visual = messages
        .iter()
        .find(|message| message["content"].as_str().is_some_and(|text| text.contains("```chart")))
        .expect("chart message");
    let blocks = visual["blocks"].as_array().expect("blocks");
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0]["kind"], "chart");
    assert_eq!(blocks[0]["spec"]["type"], "bar");
    assert_eq!(blocks[0]["spec"]["title"], "Builds");
    assert_eq!(blocks[0]["spec"]["labels"], serde_json::json!(["x", "y"]));
    assert_eq!(blocks[0]["spec"]["data"][0]["value"], 3);
    assert_eq!(blocks[0]["spec"]["data"][1]["value"], 5);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn event_replay_falls_back_to_bounded_memory_journal() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _, _) = fixture();
    let bad_db = dir
        .join("missing-dir")
        .join("history.db")
        .to_string_lossy()
        .replace('\\', "/");
    configure(
        CoreConfig {
            config_dir: config_dir.clone(),
            db_path: bad_db,
            port: 17931,
            version: "1.30.0".to_string(),
            default_client_mode: "tline".to_string(),
            supervised: false,
        },
        vec![],
    );

    for i in 0..130 {
        let event = serde_json::json!({
            "type": "agent_event",
            "sessionId": "sess_mem",
            "workspace": "D:/work",
            "event": {"type": "text", "content": format!("event-{i}")},
        })
        .to_string();
        broadcast_event_json(&event);
    }

    let (frames, gap) = replay_frames("sess_mem", "0");
    assert!(!gap);
    assert_eq!(frames.len(), 128, "newest 128 frames retained");
    assert!(frames[0].contains("event-2"), "oldest two dropped: {}", frames[0]);
    assert!(frames[127].contains("event-129"));

    let (after, _) = replay_frames("sess_mem", "129");
    assert_eq!(after.len(), 1);
    assert!(after[0].contains("event-129"));
    assert!(replay_frames("sess_other", "0").0.is_empty());
    assert!(replay_frames("sess_mem", "not-a-number").0.is_empty());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn protected_prompt_session_approval_does_not_mint_global_grant() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _, _) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let sid = "sess_protected_prompt";
    let (sub_id, rx) = subscribe_events(Some(sid.to_string()), Some(ws.clone()));
    let req = team_lifecycle_request(sid, &ws);
    let tc = ToolCallAccum {
        id: "call_protected_prompt".to_string(),
        name: "read_file".to_string(),
        args_text: String::new(),
    };
    let args = serde_json::json!({"filePath": "model-config.json"});
    let handle = std::thread::spawn(move || {
        ask_permission(&req, &tc, &args, "protected config access", true)
    });
    let events = collect_events(&rx, 30, |e| event_type(e) == "permission_required");
    let perm = events
        .iter()
        .find(|e| event_type(e) == "permission_required")
        .expect("permission prompt");
    let pid = perm["permissionId"].as_str().unwrap().to_string();
    assert!(crate::rune_natives::sa_resolve_permission(&pid, "session"));
    assert!(handle.join().unwrap(), "approved for this call");
    assert!(
        !session_granted(sid),
        "forced protected prompt approval must not mint a global session grant"
    );
    unsubscribe_events(sub_id);
    let _ = std::fs::remove_dir_all(&dir);
}

fn approve_permission_as_session(req: &TurnRequest, tc: &ToolCallAccum, args: &Value) -> bool {
    let (sub_id, rx) = subscribe_events(Some(req.session_id.clone()), Some(req.workspace.clone()));
    let allowed = std::thread::scope(|scope| {
        let handle = scope.spawn(|| ask_permission(req, tc, args, "scope-category test", false));
        let events = collect_events(&rx, 30, |e| event_type(e) == "permission_required");
        let perm = events
            .iter()
            .find(|e| event_type(e) == "permission_required")
            .expect("permission prompt");
        let pid = perm["permissionId"].as_str().unwrap().to_string();
        assert!(crate::rune_natives::sa_resolve_permission(&pid, "session"));
        handle.join().unwrap()
    });
    unsubscribe_events(sub_id);
    allowed
}

#[test]
fn session_grants_are_scoped_by_category() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _, _) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let env_path = dir.join(".env");
    std::fs::write(&env_path, "SECRET=1\n").unwrap();
    let outside = std::env::temp_dir().join(format!(
        "sa-scope-outside-{}.txt",
        std::process::id()
    ));
    std::fs::write(&outside, "outside\n").unwrap();
    let env_s = env_path.to_string_lossy().replace('\\', "/");
    let out_s = outside.to_string_lossy().replace('\\', "/");
    let call = |id: &str, name: &str| ToolCallAccum {
        id: id.to_string(),
        name: name.to_string(),
        args_text: String::new(),
    };

    // Environment approval must not grant out-of-bounds access.
    let env_req = team_lifecycle_request("sess_scope_env", &ws);
    assert!(file_policy(&env_req, &[env_s.clone()], false) == Policy::Prompt);
    assert!(approve_permission_as_session(
        &env_req,
        &call("scope_env", "read_file"),
        &serde_json::json!({"filePaths": [env_s.clone()]}),
    ));
    assert!(session_env_granted("sess_scope_env"));
    assert!(!session_granted("sess_scope_env"));
    assert!(file_policy(&env_req, &[env_s.clone()], false) == Policy::Allow);
    assert!(file_policy(&env_req, &[out_s.clone()], false) == Policy::Prompt);
    assert!(file_policy(&env_req, &[out_s.clone()], true) == Policy::Prompt);

    // File-write approval must not grant env or read access.
    let write_req = team_lifecycle_request("sess_scope_write", &ws);
    assert!(file_policy(&write_req, &[out_s.clone()], true) == Policy::Prompt);
    assert!(approve_permission_as_session(
        &write_req,
        &call("scope_write", "write_file"),
        &serde_json::json!({"files": [{"filePath": out_s.clone(), "content": "x"}]}),
    ));
    assert!(session_file_write_granted("sess_scope_write"));
    assert!(file_policy(&write_req, &[out_s.clone()], true) == Policy::Allow);
    assert!(file_policy(&write_req, &[out_s.clone()], false) == Policy::Prompt);
    assert!(file_policy(&write_req, &[env_s.clone()], false) == Policy::Prompt);

    // Read out-of-bounds approval must not grant file writes.
    let read_req = team_lifecycle_request("sess_scope_read", &ws);
    assert!(approve_permission_as_session(
        &read_req,
        &call("scope_read", "read_file"),
        &serde_json::json!({"filePaths": [out_s.clone()]}),
    ));
    assert!(session_out_of_bounds_granted("sess_scope_read"));
    assert!(file_policy(&read_req, &[out_s.clone()], false) == Policy::Allow);
    assert!(file_policy(&read_req, &[out_s.clone()], true) == Policy::Prompt);

    // Ordinary shell approval gets the out-of-bounds grant, not dangerous.
    let shell_req = team_lifecycle_request("sess_scope_shell", &ws);
    assert!(shell_policy(&shell_req, "mkdir scope-shell") == Policy::Prompt);
    assert!(approve_permission_as_session(
        &shell_req,
        &call("scope_shell", "bash"),
        &serde_json::json!({"command": "mkdir scope-shell"}),
    ));
    assert!(session_out_of_bounds_granted("sess_scope_shell"));
    assert!(!session_dangerous_granted("sess_scope_shell"));
    assert!(shell_policy(&shell_req, "mkdir scope-shell") == Policy::Allow);
    assert!(file_policy(&shell_req, &[out_s.clone()], true) == Policy::Prompt);

    // Dangerous commands get the separate dangerous grant.
    let danger_req = team_lifecycle_request("sess_scope_danger", &ws);
    assert!(shell_policy(&danger_req, "git reset --hard HEAD") == Policy::Prompt);
    assert!(approve_permission_as_session(
        &danger_req,
        &call("scope_danger", "bash"),
        &serde_json::json!({"command": "git reset --hard HEAD"}),
    ));
    assert!(session_dangerous_granted("sess_scope_danger"));
    assert!(!session_out_of_bounds_granted("sess_scope_danger"));
    assert!(shell_policy(&danger_req, "git reset --hard HEAD") == Policy::Allow);

    let _ = std::fs::remove_file(&outside);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn config_route_matches_typescript_contract() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _, _) = fixture();
    let mut engine = build_engine(include_str!("core.rn")).expect("engine");

    // Auth gate.
    let denied = dispatch(
        &mut engine,
        req("GET", "/api/config", serde_json::json!({}), serde_json::json!({})),
    );
    assert_eq!(denied["status"], 401);

    let resp = dispatch(
        &mut engine,
        req("GET", "/api/config", serde_json::json!({}), auth_headers(serde_json::json!({}))),
    );
    assert_eq!(resp["status"], 200, "resp: {resp}");
    let body = body_of(&resp);

    // Settings: explicit value wins, defaults fill, derivations apply.
    let settings = &body["settings"];
    assert_eq!(settings["concurrencyLimit"], 4);
    assert_eq!(settings["rateLimitRpm"], 60);
    assert_eq!(settings["promptContextBudget"], 8000);
    assert_eq!(settings["loopStagnationHintAt"], 8);
    assert_eq!(settings["selfdev"]["enabled"], false);
    assert_eq!(settings["selfdev"]["maxBatchSize"], 100);
    assert_eq!(settings["selfdev"]["redactSecrets"], true);
    assert!(settings["selfdev"].get("storePath").is_none());

    // Providers: enc:v1 decrypted then masked, plaintext masked, short
    // keys star-masked, keyless providers gain apiKey:"".
    let providers = body["providers"].as_array().unwrap();
    assert_eq!(providers.len(), 5);
    assert_eq!(providers[0]["apiKey"], "sk-pla...ey99");
    assert_eq!(providers[0]["custom"], 1);
    assert_eq!(providers[1]["apiKey"], "sk-liv...3456");
    assert_eq!(providers[2]["apiKey"], "***");
    assert_eq!(providers[3]["apiKey"], "");
    assert_eq!(providers[4]["apiKey"], "sk-pla...ey99");

    // Presets: id synthesized from name; active ids derived.
    let presets = body["presets"]["single"].as_array().unwrap();
    assert_eq!(presets.len(), 2);
    assert_eq!(presets[0]["id"], "P1");
    assert_eq!(presets[1]["id"], "p2");
    assert_eq!(body["activePresetId"]["single"], "p1");
    assert_eq!(body["activeProviderProfileId"], "stub-prov");
    assert_eq!(body["superagentVersion"], "1.30.0");

    // Trusted directories from workspaces.is_trusted = 1, rowid order.
    let trusted: Vec<&str> = body["trustedDirectories"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert_eq!(trusted, vec!["D:\\work", "D:\\proj"]);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn chat_turn_streams_provider_reply() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": auth_headers(serde_json::json!({})),
            "body": body.to_string(),
        })
    };

    // init binds a fresh session in the workspace.
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": "D:\\work"})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let init_body = body_of(&init);
    let sid = init_body["sessionId"].as_str().unwrap().to_string();
    assert!(sid.starts_with("sess_"), "sid: {sid}");
    assert_eq!(init_body["workspace"], "D:/work");
    assert_eq!(init_body["capabilities"]["delivery"], "sse");

    // Same id in another workspace: binding conflict (no silent re-home).
    let conflict = dispatch(
        &mut engine,
        post(
            "/api/init",
            serde_json::json!({"workspace": "D:\\other", "sessionId": sid}),
        ),
    );
    assert_eq!(conflict["status"], 409, "conflict: {conflict}");
    assert_eq!(body_of(&conflict)["code"], "SESSION_BOUND_ELSEWHERE");

    // Chat before init is rejected.
    let uninit = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({"message": "hi", "sessionId": "sess_unknown"}),
        ),
    );
    assert_eq!(uninit["status"], 400);
    assert_eq!(body_of(&uninit)["error"], "Session not initialized");

    // Subscribe before chatting, like the attach client does.
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some("D:\\work".to_string()));

    let chat_body = serde_json::json!({
        "message": "hi",
        "sessionId": sid,
        "clientMessageId": "turn-one-1",
    });
    let chat = dispatch(&mut engine, post("/api/chat", chat_body.clone()));
    assert_eq!(chat["status"], 200, "chat: {chat}");
    let chat_resp = body_of(&chat);
    assert_eq!(chat_resp["duplicate"], false);
    assert_eq!(chat_resp["turnId"], "turn-one-1");

    // Duplicate clientMessageId: acknowledged, not re-dispatched.
    let dup = dispatch(&mut engine, post("/api/chat", chat_body.clone()));
    assert_eq!(body_of(&dup)["duplicate"], true);

    // Same clientMessageId, different message: ledger conflict.
    let clash = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "different",
                "sessionId": sid,
                "clientMessageId": "turn-one-1",
            }),
        ),
    );
    assert_eq!(clash["status"], 409, "clash: {clash}");

    // Collect the streamed lifecycle until the terminal status.
    let mut saw: Vec<String> = Vec::new();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    while std::time::Instant::now() < deadline {
        match rx.recv_timeout(std::time::Duration::from_millis(500)) {
            Ok(frame) => {
                for line in frame.lines() {
                    if let Some(rest) = line.strip_prefix("data: ") {
                        if let Ok(event) = serde_json::from_str::<Value>(rest) {
                            let label = match event.get("type").and_then(|v| v.as_str()) {
                                Some("agent_event") => {
                                    let inner = event
                                        .get("event")
                                        .and_then(|e| e.get("type"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("?");
                                    let content = event
                                        .get("event")
                                        .and_then(|e| e.get("content"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("");
                                    format!("agent:{inner}:{content}")
                                }
                                Some("chat_turn_status") => format!(
                                    "status:{}",
                                    event.get("state").and_then(|v| v.as_str()).unwrap_or("?")
                                ),
                                Some(other) => other.to_string(),
                                None => "?".to_string(),
                            };
                            saw.push(label);
                        }
                    }
                }
                if saw.iter().any(|s| s == "status:completed") {
                    break;
                }
            }
            Err(_) => continue,
        }
    }
    unsubscribe_events(sub_id);
    assert!(saw.contains(&"status:running".to_string()), "saw: {saw:?}");
    assert!(saw.contains(&"agent:text:Hel".to_string()), "saw: {saw:?}");
    assert!(saw.contains(&"agent:text:lo".to_string()), "saw: {saw:?}");
    assert!(saw.contains(&"agent:done:".to_string()), "saw: {saw:?}");
    assert!(saw.contains(&"status:completed".to_string()), "saw: {saw:?}");

    // The provider saw the decrypted key, model, and persisted user text.
    let provider_req = captured.lock().unwrap().join("\n---\n");
    assert!(provider_req.contains("/chat/completions"), "req: {provider_req}");
    assert!(provider_req.contains("Bearer sk-plaintextkey99"), "req: {provider_req}");
    assert!(provider_req.contains("\"model\":\"stub-model\""), "req: {provider_req}");
    assert!(provider_req.contains("\"content\":\"hi\""), "req: {provider_req}");

    // Durable effects: user + assistant rows, completed turn, journal.
    let db_path = format!("{config_dir}/history.db");
    let conn = Connection::open(&db_path).unwrap();
    let rows: Vec<(String, String, String)> = {
        let mut stmt = conn
            .prepare(
                "SELECT role, content, turn_id FROM messages WHERE session_id = ?1 ORDER BY sequence_order ASC",
            )
            .unwrap();
        let mapped = stmt
            .query_map(rusqlite::params![sid], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                ))
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        mapped
    };
    assert_eq!(rows.len(), 2, "rows: {rows:?}");
    assert_eq!(rows[0], ("user".into(), "hi".into(), "turn-one-1".into()));
    assert_eq!(rows[1].0, "assistant");
    assert_eq!(rows[1].1, "Hello");
    let turn_state: String = conn
        .query_row(
            "SELECT state FROM chat_turns WHERE turn_id = 'turn-one-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(turn_state, "completed");
    let journal_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM chat_event_journal WHERE session_id = ?1",
            rusqlite::params![sid],
            |row| row.get(0),
        )
        .unwrap();
    assert!(journal_count >= 5, "journal: {journal_count}");

    // Events route: known session subscribes, unknown is 404.
    let events_ok = dispatch(
        &mut engine,
        req(
            "GET",
            "/api/events",
            serde_json::json!({"sessionId": sid}),
            auth_headers(serde_json::json!({})),
        ),
    );
    assert_eq!(events_ok["status"], 200, "events: {events_ok}");
    assert_eq!(events_ok["sse"]["sessionId"], sid.clone());
    let events_404 = dispatch(
        &mut engine,
        req(
            "GET",
            "/api/events",
            serde_json::json!({"sessionId": "sess_nope"}),
            auth_headers(serde_json::json!({})),
        ),
    );
    assert_eq!(events_404["status"], 404);

    let _ = std::fs::remove_dir_all(&dir);
}

fn collect_events<F: Fn(&Value) -> bool>(
    rx: &mpsc::Receiver<String>,
    secs: u64,
    pred: F,
) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs);
    while std::time::Instant::now() < deadline {
        match rx.recv_timeout(std::time::Duration::from_millis(250)) {
            Ok(frame) => {
                let frame_start = out.len();
                for line in frame.lines() {
                    if let Some(rest) = line.strip_prefix("data: ") {
                        if let Ok(event) = serde_json::from_str::<Value>(rest) {
                            out.push(event);
                        }
                    }
                }
                // Check every event in this frame, not just the last:
                // a completed status mid-frame (followed by a trailing
                // event in the same flush) must still end collection
                // instead of burning the whole deadline.
                if out[frame_start..].iter().any(|e| pred(e)) {
                    break;
                }
            }
            Err(_) => continue,
        }
    }
    out
}

fn event_type(event: &Value) -> &str {
    event.get("type").and_then(|v| v.as_str()).unwrap_or("")
}

#[test]
fn tool_permission_and_question_flows() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value, ws_header: &str| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws_header.to_string());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };

    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws}), &ws),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let init2 = dispatch(
        &mut engine,
        post(
            "/api/init",
            serde_json::json!({"workspace": "D:\\other-place"}),
            "D:\\other-place",
        ),
    );
    let sid2 = body_of(&init2)["sessionId"].as_str().unwrap().to_string();

    let (sub_id, rx) =
        subscribe_events(Some(sid.clone()), Some(ws.clone()));

    // Turn 1: provider calls run_command(mkdir) -> permission prompt.
    let chat1 = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "make the dir please",
                "sessionId": sid,
                "clientMessageId": "tool-turn-01",
            }),
            &ws,
        ),
    );
    assert_eq!(chat1["status"], 200, "chat1: {chat1}");

    let until_perm = collect_events(&rx, 30, |e| event_type(e) == "permission_required");
    let perm_event = until_perm
        .iter()
        .find(|e| event_type(e) == "permission_required")
        .expect("permission_required event")
        .clone();
    let permission_id = perm_event["permissionId"].as_str().unwrap().to_string();
    assert!(
        until_perm.iter().any(|e| {
            event_type(e) == "agent_event"
                && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("tool_start")
        }),
        "tool_start before permission: {until_perm:?}"
    );

    // Unknown permission id -> 404.
    let unknown = dispatch(
        &mut engine,
        post(
            "/api/approve",
            serde_json::json!({"permissionId": "perm_nope", "approval": true, "sessionId": sid}),
            &ws,
        ),
    );
    assert_eq!(unknown["status"], 404, "unknown: {unknown}");

    // Wrong owning session -> 403.
    let wrong = dispatch(
        &mut engine,
        post(
            "/api/approve",
            serde_json::json!({"permissionId": permission_id, "approval": true, "sessionId": sid2}),
            "D:\\other-place",
        ),
    );
    assert_eq!(wrong["status"], 403, "wrong: {wrong}");
    assert_eq!(
        body_of(&wrong)["error"],
        "Permission request belongs to a different session"
    );

    // Correct approval unblocks execution.
    let approve = dispatch(
        &mut engine,
        post(
            "/api/approve",
            serde_json::json!({"permissionId": permission_id, "approval": true, "sessionId": sid}),
            &ws,
        ),
    );
    assert_eq!(approve["status"], 200, "approve: {approve}");

    let rest1 = collect_events(&rx, 30, |e| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    });
    assert!(
        rest1.iter().any(|e| {
            event_type(e) == "agent_event"
                && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("tool_end")
        }),
        "tool_end after approve: {rest1:?}"
    );
    assert!(dir.join("probe-dir").is_dir(), "mkdir side effect missing");

    // Turn 2: provider calls ask_question -> question prompt.
    let chat2 = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "ask me a question",
                "sessionId": sid,
                "clientMessageId": "tool-turn-02",
            }),
            &ws,
        ),
    );
    assert_eq!(chat2["status"], 200, "chat2: {chat2}");
    let until_q = collect_events(&rx, 30, |e| event_type(e) == "question_required");
    let q_event = until_q
        .iter()
        .find(|e| event_type(e) == "question_required")
        .expect("question_required event")
        .clone();
    assert_eq!(q_event["question"], "Pick a color");
    let question_id = q_event["questionId"].as_str().unwrap().to_string();

    let answer = dispatch(
        &mut engine,
        post(
            "/api/answer",
            serde_json::json!({"questionId": question_id, "answer": "blue", "sessionId": sid}),
            &ws,
        ),
    );
    assert_eq!(answer["status"], 200, "answer: {answer}");

    let rest2 = collect_events(&rx, 30, |e| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    });
    let assembled: String = rest2
        .iter()
        .filter(|e| {
            event_type(e) == "agent_event"
                && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
        })
        .filter_map(|e| {
            e.pointer("/event/content")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        })
        .collect();
    assert!(assembled.contains("answer-was-blue"), "assembled: {assembled}");
    unsubscribe_events(sub_id);

    // Provider saw the tool result round-trip.
    let requests = captured.lock().unwrap().join("\n---\n");
    assert!(requests.contains("\"role\":\"tool\""), "requests: {requests}");

    // Durable tool-call record on the turn-1 assistant row.
    let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
    let tool_calls: String = conn
        .query_row(
            "SELECT tool_calls FROM messages WHERE turn_id = 'tool-turn-01' AND role = 'assistant'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(tool_calls.contains("run_command"), "tool_calls: {tool_calls}");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn agent_context_and_compaction() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::write(
        dir.join("AGENTS.md"),
        "Project marker word: MARKER-XYZZY-123\n",
    )
    .unwrap();
    std::fs::create_dir_all(dir.join(".agents")).unwrap();
    std::fs::write(
        dir.join(".agents").join("AGENTS.md"),
        "Scoped rules marker SCOPED-999\n",
    )
    .unwrap();
    std::fs::create_dir_all(dir.join(".agents").join("skills").join("instruction-fidelity")).unwrap();
    std::fs::write(
        dir.join(".agents")
            .join("skills")
            .join("instruction-fidelity")
            .join("SKILL.md"),
        "---\nname: instruction-fidelity\n---\n# Instruction Fidelity Marker Guideline\nbody text\n",
    )
    .unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();

    // Seed a long durable history so compaction must fire (working limit
    // 1000 tokens in the fixture config; each row is ~500 tokens).
    {
        let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
        for seq in 0..40 {
            let role = if seq % 2 == 0 { "user" } else { "assistant" };
            let content = format!("filler-{seq} {}", "x".repeat(2000));
            conn.execute(
                "INSERT INTO messages (session_id, role, content, timestamp, sequence_order) VALUES (?1,?2,?3,?4,?5)",
                rusqlite::params![sid, role, content, 1000 + seq, seq],
            )
            .unwrap();
        }
    }

    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let chat = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "hello there",
                "sessionId": sid,
                "clientMessageId": "ctx-turn-001",
            }),
        ),
    );
    assert_eq!(chat["status"], 200, "chat: {chat}");

    let events = collect_events(&rx, 30, |e| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    });
    unsubscribe_events(sub_id);
    assert!(
        events.iter().any(|e| {
            event_type(e) == "agent_event"
                && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("token_usage")
                && e.pointer("/event/promptTokens").and_then(|v| v.as_i64()) == Some(123)
        }),
        "token_usage event: {events:?}"
    );

    let requests = captured.lock().unwrap().clone();
    let summarize_req = requests
        .iter()
        .find(|r| r.contains("summarizes conversation history"))
        .expect("summarize request captured");
    assert!(summarize_req.contains("filler-"), "summarize prompt carries transcript material");
    let main_req = requests
        .last()
        .expect("main completion request captured");
    assert!(main_req.contains("SUMMARY-TEXT"), "compacted summary in main request");
    assert!(main_req.contains("MARKER-XYZZY-123"), "AGENTS.md overview in system prompt");
    assert!(main_req.contains("SCOPED-999"), "scoped rules in system prompt");
    assert!(main_req.contains("# ACTIVE WORKSPACE"), "workspace grounding in system prompt");
    assert!(main_req.contains("MANDATORY SKILLS"), "skill headers section in system prompt");
    assert!(main_req.contains("Instruction Fidelity Marker Guideline"), "skill header text in system prompt");
    let main_body_text = main_req
        .split("\r\n\r\n")
        .nth(1)
        .unwrap_or("");
    let main_body: Value = serde_json::from_str(main_body_text).unwrap();
    let main_messages = main_body["messages"].as_array().unwrap();
    assert!(
        main_messages.len() < 40,
        "compacted message count: {}",
        main_messages.len()
    );

    let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
    let compaction_rows: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM compaction_events WHERE session_id = ?1 AND strategy = 'summarization'",
            rusqlite::params![sid],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(compaction_rows, 1);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn supervised_receipt_resume_gates() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let supervised_config = || CoreConfig {
        config_dir: config_dir.clone(),
        db_path: format!("{config_dir}/history.db"),
        port: 17931,
        version: "1.30.0".to_string(),
        default_client_mode: "tline".to_string(),
        supervised: true,
    };
    configure(supervised_config(), vec![]);
    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": auth_headers(serde_json::json!({"x-workspace-path": "D:\\work"})),
            "body": body.to_string(),
        })
    };
    let receipt_path = |session_id: &str| -> PathBuf {
        use sha2::{Digest, Sha256};
        let hash: String = Sha256::digest(session_id.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        dir.join("core-session-receipts")
            .join(&hash[..2])
            .join(format!("{hash}.json"))
    };

    // Fresh supervised init writes a durable receipt.
    let init = dispatch(
        &mut engine,
        post(
            "/api/init",
            serde_json::json!({"workspace": "D:\\work", "sessionId": "sess_fresh01"}),
        ),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let rpath = receipt_path("sess_fresh01");
    assert!(rpath.exists(), "receipt file missing: {rpath:?}");
    let receipt: Value =
        serde_json::from_str(&std::fs::read_to_string(&rpath).unwrap()).unwrap();
    let created_at = receipt["createdAt"].as_i64().unwrap();
    assert_eq!(receipt["sessionId"], "sess_fresh01");

    // Simulated worker restart: live binding gone, receipt remains.
    configure(supervised_config(), vec![]);

    // Re-init without explicit resume is refused.
    let again = dispatch(
        &mut engine,
        post(
            "/api/init",
            serde_json::json!({"workspace": "D:\\work", "sessionId": "sess_fresh01"}),
        ),
    );
    assert_eq!(again["status"], 409, "again: {again}");
    assert!(
        body_of(&again)["error"]
            .as_str()
            .unwrap()
            .contains("already registered"),
        "again body: {again}"
    );

    // Explicit resume without durable history: history_missing.
    let resume_body =
        serde_json::json!({"workspace": "D:\\work", "sessionId": "sess_fresh01", "resume": "sess_fresh01"});
    let no_history = dispatch(&mut engine, post("/api/init", resume_body.clone()));
    assert_eq!(no_history["status"], 409, "no_history: {no_history}");
    assert!(
        body_of(&no_history)["error"]
            .as_str()
            .unwrap()
            .contains("history_missing"),
        "no_history body: {no_history}"
    );

    // Seed durable history newer than the receipt, then resume succeeds.
    {
        let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
        conn.execute(
            "INSERT INTO sessions (id,file_path,display_name,message_count,last_modified,preview,working_directory,created_at,updated_at) VALUES ('sess_fresh01','x.json','Fresh',2,?1,'','D:\\work',?1,?1)",
            rusqlite::params![created_at + 60_000],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (session_id, role, content, timestamp, sequence_order, turn_id) VALUES ('sess_fresh01','user','seeded',?1,0,'seed-turn-01'),('sess_fresh01','assistant','reply',?1,1,'seed-turn-01')",
            rusqlite::params![created_at + 60_000],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chat_turns (turn_id,session_id,workspace,client_mode,digest,message_json,state,created_at,updated_at,started_at,finished_at) VALUES ('seed-turn-01','sess_fresh01','D:\\work','tline','d','\"seeded\"','completed',?1,?1,?1,?1)",
            rusqlite::params![created_at + 60_000],
        )
        .unwrap();
    }
    let resumed = dispatch(&mut engine, post("/api/init", resume_body.clone()));
    assert_eq!(resumed["status"], 200, "resumed: {resumed}");

    // Accepted chat turns are checkpointed into the receipt.
    let chat = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "hi",
                "sessionId": "sess_fresh01",
                "clientMessageId": "sup-turn-001",
            }),
        ),
    );
    assert_eq!(chat["status"], 200, "chat: {chat}");
    let after: Value =
        serde_json::from_str(&std::fs::read_to_string(&rpath).unwrap()).unwrap();
    assert_eq!(after["lastAcceptedTurnId"], "sup-turn-001");

    // Corrupt receipt blocks recovery with 503 after a restart.
    std::fs::write(&rpath, "not json").unwrap();
    configure(supervised_config(), vec![]);
    let corrupt = dispatch(&mut engine, post("/api/init", resume_body));
    assert_eq!(corrupt["status"], 503, "corrupt: {corrupt}");
    assert!(
        body_of(&corrupt)["error"]
            .as_str()
            .unwrap()
            .contains("corrupt"),
        "corrupt body: {corrupt}"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn yolo_and_sensitive_and_batch_policies() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::write(dir.join("AGENTS.md"), "Project marker word: MARKER-XYZZY-123\n").unwrap();
    std::fs::write(
        dir.join("yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));

    // Full YOLO: mkdir runs without any permission prompt.
    let chat1 = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "make the dir please",
                "sessionId": sid,
                "clientMessageId": "yolo-turn-01",
            }),
        ),
    );
    assert_eq!(chat1["status"], 200, "chat1: {chat1}");
    let events1 = collect_events(&rx, 30, |e| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    });
    assert!(
        !events1.iter().any(|e| event_type(e) == "permission_required"),
        "full YOLO must not prompt: {events1:?}"
    );
    assert!(dir.join("probe-dir").is_dir(), "mkdir side effect missing");

    // Protected config path prompts even under Full YOLO; denial wins.
    let chat2 = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "write the key file",
                "sessionId": sid,
                "clientMessageId": "yolo-turn-02",
            }),
        ),
    );
    assert_eq!(chat2["status"], 200, "chat2: {chat2}");
    let until_perm = collect_events(&rx, 30, |e| event_type(e) == "permission_required");
    let perm_event = until_perm
        .iter()
        .find(|e| event_type(e) == "permission_required")
        .expect("protected path must prompt even in full YOLO")
        .clone();
    let permission_id = perm_event["permissionId"].as_str().unwrap().to_string();
    let deny = dispatch(
        &mut engine,
        post(
            "/api/approve",
            serde_json::json!({"permissionId": permission_id, "approval": false, "sessionId": sid}),
        ),
    );
    assert_eq!(deny["status"], 200, "deny: {deny}");
    let _rest2 = collect_events(&rx, 30, |e| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    });
    let key_after = std::fs::read_to_string(dir.join("yolo-mode.json")).unwrap();
    let key_json: Value = serde_json::from_str(&key_after).unwrap();
    assert_eq!(key_json["mode"], "full");

    // Batch read_file form executes and marker reaches the provider.
    let chat3 = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "read the files please",
                "sessionId": sid,
                "clientMessageId": "yolo-turn-03",
            }),
        ),
    );
    assert_eq!(chat3["status"], 200, "chat3: {chat3}");
    let events3 = collect_events(&rx, 30, |e| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    });
    let assembled: String = events3
        .iter()
        .filter(|e| {
            event_type(e) == "agent_event"
                && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
        })
        .filter_map(|e| {
            e.pointer("/event/content")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        })
        .collect();
    assert!(assembled.contains("read-ok"), "assembled: {assembled}");
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn search_list_git_tools() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::write(dir.join("AGENTS.md"), "Project marker word: MARKER-XYZZY-123\n").unwrap();
    let git_ok = std::process::Command::new("git")
        .arg("init")
        .current_dir(&dir)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    assert!(git_ok, "git init in fixture workspace");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));

    let run_turn = |engine: &mut Engine,
                    rx: &mpsc::Receiver<String>,
                    message: &str,
                    cmid: &str|
     -> Vec<Value> {
        let chat = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat["status"], 200, "chat {cmid}: {chat}");
        collect_events(rx, 30, |e| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        })
    };
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };

    // ripgrep_search hits the marker line; stub echoes read-ok.
    let ev1 = run_turn(
        &mut engine,
        &rx,
        "search for the marker please",
        "search-turn-01",
    );
    assert!(assembled_of(&ev1).contains("read-ok"), "search turn: {ev1:?}");
    assert!(
        !ev1.iter().any(|e| event_type(e) == "permission_required"),
        "in-workspace search must not prompt: {ev1:?}"
    );

    // list_directory runs without prompting (read-class, in-workspace).
    let ev2 = run_turn(&mut engine, &rx, "list the files", "list-turn-001");
    assert!(assembled_of(&ev2).contains("listed-ok"), "list turn: {ev2:?}");
    assert!(
        !ev2.iter().any(|e| event_type(e) == "permission_required"),
        "list must not prompt: {ev2:?}"
    );

    // git_action status executes; stub sees "??" untracked output.
    let ev3 = run_turn(&mut engine, &rx, "run git status", "git-turn-001");
    assert!(assembled_of(&ev3).contains("git-ok"), "git turn: {ev3:?}");
    assert!(
        ev3.iter().any(|e| {
            event_type(e) == "agent_event"
                && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("tool_start")
                && e.pointer("/event/toolCall/name").and_then(|v| v.as_str()) == Some("git_action")
        }),
        "git_action tool_start: {ev3:?}"
    );
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn edit_tools_batch_semantics() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::write(dir.join("AGENTS.md"), "Project marker word: MARKER-XYZZY-123\n").unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));

    let approve_first_permission = |engine: &mut Engine,
                                  rx: &mpsc::Receiver<String>|
     -> Vec<Value> {
        let until_perm = collect_events(rx, 30, |e| event_type(e) == "permission_required");
        let perm = until_perm
            .iter()
            .find(|e| event_type(e) == "permission_required")
            .expect("write-class edit must prompt in off mode")
            .clone();
        let pid = perm["permissionId"].as_str().unwrap().to_string();
        let approve = dispatch(
            engine,
            post(
                "/api/approve",
                serde_json::json!({"permissionId": pid, "approval": true, "sessionId": sid}),
            ),
        );
        assert_eq!(approve["status"], 200, "approve: {approve}");
        until_perm
    };
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let read_agents = || std::fs::read_to_string(dir.join("AGENTS.md")).unwrap();
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };

    // replace_file_content batch edit (with permission approval).
    let chat1 = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "edit the file please",
                "sessionId": sid,
                "clientMessageId": "edit-turn-001",
            }),
        ),
    );
    assert_eq!(chat1["status"], 200, "chat1: {chat1}");
    let _ = approve_first_permission(&mut engine, &rx);
    let done1 = collect_events(&rx, 30, completed);
    assert!(assembled_of(&done1).contains("edited-ok"), "turn1: {done1:?}");
    assert!(read_agents().contains("MARKER-EDITED-9"), "file after replace: {}", read_agents());

    // apply_patch search-replace block.
    let chat2 = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "patch the file please",
                "sessionId": sid,
                "clientMessageId": "edit-turn-002",
            }),
        ),
    );
    assert_eq!(chat2["status"], 200, "chat2: {chat2}");
    let _ = approve_first_permission(&mut engine, &rx);
    let done2 = collect_events(&rx, 30, completed);
    assert!(assembled_of(&done2).contains("patched-ok"), "turn2: {done2:?}");
    assert!(read_agents().contains("MARKER-PATCHED-7"), "file after patch: {}", read_agents());

    // multi_replace_file_content chunks.
    let chat3 = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "multi edit please",
                "sessionId": sid,
                "clientMessageId": "edit-turn-003",
            }),
        ),
    );
    assert_eq!(chat3["status"], 200, "chat3: {chat3}");
    let _ = approve_first_permission(&mut engine, &rx);
    let done3 = collect_events(&rx, 30, completed);
    assert!(assembled_of(&done3).contains("edited-ok"), "turn3: {done3:?}");
    assert!(read_agents().contains("MARKER-MULTI-3"), "file after multi: {}", read_agents());
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn discover_glob_tools() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::write(dir.join("AGENTS.md"), "Project marker word: MARKER-XYZZY-123\n").unwrap();
    std::fs::create_dir_all(dir.join("sub")).unwrap();
    std::fs::write(dir.join("sub").join("x.md"), "nested\n").unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };

    // list_tools discovery round-trip through the provider.
    let chat1 = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "discover tools please",
                "sessionId": sid,
                "clientMessageId": "disc-turn-001",
            }),
        ),
    );
    assert_eq!(chat1["status"], 200, "chat1: {chat1}");
    let ev1 = collect_events(&rx, 30, completed);
    assert!(assembled_of(&ev1).contains("discovered-ok"), "discover turn: {ev1:?}");
    assert!(
        !ev1.iter().any(|e| event_type(e) == "permission_required"),
        "discovery must not prompt: {ev1:?}"
    );

    // glob finds nested markdown without prompting.
    let chat2 = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "find the files please",
                "sessionId": sid,
                "clientMessageId": "glob-turn-001",
            }),
        ),
    );
    assert_eq!(chat2["status"], 200, "chat2: {chat2}");
    let ev2 = collect_events(&rx, 30, completed);
    assert!(assembled_of(&ev2).contains("glob-ok"), "glob turn: {ev2:?}");
    assert!(
        !ev2.iter().any(|e| event_type(e) == "permission_required"),
        "glob must not prompt: {ev2:?}"
    );
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn subagent_delegation() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::write(dir.join("AGENTS.md"), "Project marker word: MARKER-XYZZY-123\n").unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> Vec<Value> {
        let chat = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat["status"], 200, "chat {cmid}: {chat}");
        collect_events(&rx, 30, completed)
    };

    // Define the researcher subagent type.
    let ev1 = run_turn(&mut engine, "define a seeker subagent", "sub-turn-001");
    assert!(assembled_of(&ev1).contains("defined-ok"), "define turn: {ev1:?}");

    // Delegate: nested researcher searches and reports back.
    let ev2 = run_turn(&mut engine, "delegate search please", "sub-turn-002");
    assert!(
        assembled_of(&ev2).contains("answer-was-read-ok"),
        "delegate turn: {ev2:?}"
    );
    assert!(
        ev2.iter().any(|e| {
            e.pointer("/event/toolCall/name").and_then(|v| v.as_str()) == Some("invoke_subagent")
        }),
        "invoke_subagent tool_start: {ev2:?}"
    );
    assert!(
        !ev2.iter().any(|e| event_type(e) == "permission_required"),
        "read-only delegation must not prompt: {ev2:?}"
    );

    // Scoped variant: fileScope blocks the nested search at the root.
    let ev3 = run_turn(&mut engine, "define a scoped subagent", "sub-turn-003");
    assert!(assembled_of(&ev3).contains("defined-ok"), "define scoped: {ev3:?}");
    let ev4 = run_turn(&mut engine, "delegate scoped please", "sub-turn-004");
    assert!(
        assembled_of(&ev4).contains("scope-denied"),
        "scoped delegate turn: {ev4:?}"
    );
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn session_and_background_tools() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    {
        let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
        conn.execute(
            "INSERT INTO sessions (id,file_path,display_name,message_count,last_modified,preview,working_directory,created_at,updated_at) VALUES ('sess_seed01','x.json','Seed',1,1000,'',?1,1000,1000)",
            rusqlite::params![ws],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (session_id, role, content, timestamp, sequence_order) VALUES ('sess_seed01','user','seeded needle hello',1000,0)",
            [],
        )
        .unwrap();
        let rid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO messages_fts (rowid, session_id, role, content, display_name) VALUES (?1,'sess_seed01','user','seeded needle hello','Seed')",
            rusqlite::params![rid],
        )
        .unwrap();
    }

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat["status"], 200, "chat {cmid}: {chat}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "inspect that session please", "sess-inspect-01")
            .contains("inspected-ok")
    );
    assert!(
        run_turn(&mut engine, "search history please", "sess-search-01")
            .contains("history-ok")
    );
    assert!(
        run_turn(&mut engine, "fetch the page please", "sess-fetch-01")
            .contains("fetched-ok")
    );
    assert!(
        run_turn(&mut engine, "start background please", "sess-bg-001")
            .contains("bg-started-ok")
    );
    {
        // Slice 83: inspect_background_log now shares the full
        // backgroundLogService formatter, so a one-line tail ends with the
        // standard "[End of log (1 lines total)]" marker.
        let bg_log = run_turn(&mut engine, "check the background log", "sess-bg-002");
        assert!(
            bg_log.contains("mgmt-tail-ok") || bg_log.contains("bg-log-ok"),
            "bg log turn: {bg_log}"
        );
    }
    assert!(
        run_turn(&mut engine, "kill the background please", "sess-bg-003")
            .contains("bg-killed-ok")
    );
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn mcp_tools_roundtrip() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let get = |path: &str| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "GET",
            "path": path,
            "query": {},
            "headers": headers,
            "body": "",
        })
    };

    // Config listing before any connection: not-connected.
    let listing0 = dispatch(&mut engine, get("/api/config/mcp"));
    assert_eq!(listing0["status"], 200, "listing0: {listing0}");
    let servers0 = body_of(&listing0)["servers"].as_array().unwrap().clone();
    assert_eq!(servers0.len(), 1);
    assert_eq!(servers0[0]["name"], "stub-mcp");
    assert_eq!(servers0[0]["status"], "not-connected");

    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };

    // list_mcp_tools lazily connects and enumerates without prompting.
    let chat1 = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "list mcp tools please",
                "sessionId": sid,
                "clientMessageId": "mcp-list-001",
            }),
        ),
    );
    assert_eq!(chat1["status"], 200, "chat1: {chat1}");
    let ev1 = collect_events(&rx, 30, completed);
    assert!(
        assembled_of(&ev1).contains("listed-mcp-ok"),
        "list turn: {ev1:?}"
    );
    assert!(
        !ev1.iter().any(|e| event_type(e) == "permission_required"),
        "listing must not prompt: {ev1:?}"
    );

    // MCP permission isolation: full YOLO must NOT auto-authorize MCP; the
    // call still prompts, and approval round-trips the echo.
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        r#"{"mode":"full"}"#,
    )
    .unwrap();
    let chat2 = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "call mcp echo please",
                "sessionId": sid,
                "clientMessageId": "mcp-call-001",
            }),
        ),
    );
    assert_eq!(chat2["status"], 200, "chat2: {chat2}");
    let until_perm = collect_events(&rx, 30, |e| event_type(e) == "permission_required");
    let perm = until_perm
        .iter()
        .find(|e| event_type(e) == "permission_required")
        .expect("call_mcp_tool must prompt in off mode")
        .clone();
    let pid = perm["permissionId"].as_str().unwrap().to_string();
    let approve = dispatch(
        &mut engine,
        post(
            "/api/approve",
            serde_json::json!({"permissionId": pid, "approval": true, "sessionId": sid}),
        ),
    );
    assert_eq!(approve["status"], 200, "approve: {approve}");
    let ev2 = collect_events(&rx, 30, completed);
    assert!(
        assembled_of(&ev2).contains("called-ok"),
        "call turn: {ev2:?}"
    );
    unsubscribe_events(sub_id);

    // Config listing now reports the live connection and its tools.
    let listing1 = dispatch(&mut engine, get("/api/config/mcp"));
    let servers1 = body_of(&listing1)["servers"].as_array().unwrap().clone();
    assert_eq!(servers1[0]["status"], "connected");
    assert_eq!(servers1[0]["tools"][0], "echo_marker");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn plan_and_memory_tools() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };

    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let init2 = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init2["status"], 200, "init2: {init2}");
    let sid2 = body_of(&init2)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let chat = |engine: &mut Engine, message: &str, cmid: &str| {
        let resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(resp["status"], 200, "chat {cmid}: {resp}");
    };

    // No pending plan: 404 with the TS route text.
    let none_resp = dispatch(
        &mut engine,
        post(
            "/api/plan/respond",
            serde_json::json!({"decision": "approve", "sessionId": sid}),
        ),
    );
    assert_eq!(none_resp["status"], 404, "no-pending respond: {none_resp}");
    assert_eq!(
        body_of(&none_resp)["error"],
        "Plan request not found"
    );

    // Turn 1: present_plan blocks until approve; route error shapes first.
    chat(&mut engine, "present a plan please", "plan-001");
    let until_plan = collect_events(&rx, 30, |e| event_type(e) == "plan_required");
    let plan_ev = until_plan
        .iter()
        .find(|e| event_type(e) == "plan_required")
        .expect("plan_required must broadcast")
        .clone();
    assert_eq!(plan_ev["planState"], "PLANNING_PENDING");
    assert_eq!(plan_ev["title"], "Demo plan");
    assert!(
        plan_ev["plan"]
            .as_str()
            .unwrap_or("")
            .contains("Step 1: do the thing."),
        "plan text: {plan_ev:?}"
    );
    let plan_id = plan_ev["planId"].as_str().unwrap().to_string();

    let wrong_session = dispatch(
        &mut engine,
        post(
            "/api/plan/respond",
            serde_json::json!({"planId": plan_id, "decision": "approve", "sessionId": sid2}),
        ),
    );
    assert_eq!(wrong_session["status"], 403, "wrong session: {wrong_session}");
    assert_eq!(
        body_of(&wrong_session)["error"],
        "Plan request belongs to a different session"
    );

    let unknown_session = dispatch(
        &mut engine,
        post(
            "/api/plan/respond",
            serde_json::json!({"planId": plan_id, "decision": "approve", "sessionId": "sess_nope_nope"}),
        ),
    );
    assert_eq!(
        unknown_session["status"], 403,
        "unknown session: {unknown_session}"
    );
    assert_eq!(
        body_of(&unknown_session)["error"],
        "Plan decision requires an active session."
    );

    let approve = dispatch(
        &mut engine,
        post(
            "/api/plan/respond",
            serde_json::json!({"planId": plan_id, "decision": "approve", "sessionId": sid}),
        ),
    );
    assert_eq!(approve["status"], 200, "approve plan: {approve}");
    assert_eq!(body_of(&approve)["success"], true);
    assert_eq!(body_of(&approve)["approved"], true);
    let ev1 = collect_events(&rx, 30, completed);
    assert!(
        assembled_of(&ev1).contains("plan-ok"),
        "approve turn: {ev1:?}"
    );
    assert!(
        ev1.iter().any(|e| event_type(e) == "plan_decided"),
        "plan_decided must broadcast: {ev1:?}"
    );

    // Turn 2: invalid decision 400, then reject without planId (single
    // pending candidate resolves) with feedback reaching the tool result.
    chat(&mut engine, "present a plan for rejection please", "plan-002");
    let until_plan2 = collect_events(&rx, 30, |e| event_type(e) == "plan_required");
    let plan_id2 = until_plan2
        .iter()
        .find(|e| event_type(e) == "plan_required")
        .expect("second plan_required must broadcast")["planId"]
        .as_str()
        .unwrap()
        .to_string();
    let bad_decision = dispatch(
        &mut engine,
        post(
            "/api/plan/respond",
            serde_json::json!({"planId": plan_id2, "decision": "maybe", "sessionId": sid}),
        ),
    );
    assert_eq!(bad_decision["status"], 400, "bad decision: {bad_decision}");
    assert_eq!(
        body_of(&bad_decision)["error"],
        "decision must be 'approve' or 'reject'"
    );
    let reject = dispatch(
        &mut engine,
        post(
            "/api/plan/respond",
            serde_json::json!({"decision": "reject", "feedback": "needs more detail", "sessionId": sid}),
        ),
    );
    assert_eq!(reject["status"], 200, "reject plan: {reject}");
    assert_eq!(body_of(&reject)["approved"], false);
    let ev2 = collect_events(&rx, 30, completed);
    assert!(
        assembled_of(&ev2).contains("plan-rejected-ok"),
        "reject turn: {ev2:?}"
    );

    // Turn 3: empty plan validation text, no broadcast.
    chat(&mut engine, "present an empty plan please", "plan-003");
    let ev3 = collect_events(&rx, 30, completed);
    assert!(
        assembled_of(&ev3).contains("plan-empty-ok"),
        "empty plan turn: {ev3:?}"
    );

    // Turn 4: save_shared_memory persists a project-scoped row.
    chat(&mut engine, "save a memory please", "plan-004");
    let ev4 = collect_events(&rx, 30, completed);
    assert!(
        assembled_of(&ev4).contains("memory-saved-ok"),
        "save memory turn: {ev4:?}"
    );
    {
        let conn =
            Connection::open(format!("{config_dir}/history.db")).unwrap();
        let row: (String, String, Option<String>, i64) = conn
            .query_row(
                "SELECT content, scope, project_path, COUNT(*) OVER () FROM memory_records WHERE kind = 'shared' AND key = 'auth-note'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(row.0, "auth tokens expire hourly");
        assert_eq!(row.1, "project");
        assert!(row.2.is_some(), "project scope must store project_path");
        assert_eq!(row.3, 1);
    }

    // Turn 5: read_shared_memory returns the project entry in TS format.
    chat(&mut engine, "read shared memory please", "plan-005");
    let ev5 = collect_events(&rx, 30, completed);
    assert!(
        assembled_of(&ev5).contains("memory-read-ok"),
        "read memory turn: {ev5:?}"
    );
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn lock_tools_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::write(dir.join("locked.txt"), "original-content").unwrap();
    let abs = format!("{ws}/locked.txt");
    let project = normalized_project_path(&ws);
    let seed_other_lock = |abs: &str, project: &str| {
        let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
        conn.execute_batch(LOCK_SCHEMA).unwrap();
        let now = now_ms_i64();
        conn.execute(
            "INSERT INTO file_locks_current (file_path, session_id, owner_pid, owner_ppid, acquired_at, expires_at, project_path, line_range, is_intent_soft_lock, remote_node_id, terminal_type) VALUES (?1, 'sess_other999', ?2, NULL, ?3, ?4, ?5, NULL, 0, NULL, 'cli') ON CONFLICT(file_path) DO UPDATE SET session_id = excluded.session_id, owner_pid = excluded.owner_pid, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at, project_path = excluded.project_path, terminal_type = excluded.terminal_type",
            rusqlite::params![
                abs,
                std::process::id() as i64,
                now,
                now + 30_000,
                project
            ],
        )
        .unwrap();
    };
    let lock_row_count = |abs: &str| -> i64 {
        let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
        conn.query_row(
            "SELECT COUNT(*) FROM file_locks_current WHERE file_path = ?1",
            rusqlite::params![abs],
            |r| r.get::<_, i64>(0),
        )
        .unwrap()
    };
    seed_other_lock(&abs, &project);

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str, expect_approve: bool| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        if expect_approve {
            let until_perm =
                collect_events(&rx, 30, |e| event_type(e) == "permission_required");
            let perm = until_perm
                .iter()
                .find(|e| event_type(e) == "permission_required")
                .expect("write_file must prompt in off mode")
                .clone();
            let pid = perm["permissionId"].as_str().unwrap().to_string();
            let approve = dispatch(
                engine,
                post(
                    "/api/approve",
                    serde_json::json!({"permissionId": pid, "approval": true, "sessionId": sid}),
                ),
            );
            assert_eq!(approve["status"], 200, "approve: {approve}");
        }
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    // Turn 1: write under another session's live lock is blocked and the
    // file on disk is untouched (after the 2.5s poll).
    assert!(
        run_turn(&mut engine, "write the locked file please", "lock-001", true)
            .contains("lock-blocked-ok")
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("locked.txt")).unwrap(),
        "original-content"
    );

    // Turn 2: stats see the seeded other-session lock.
    assert!(
        run_turn(&mut engine, "show lock stats please", "lock-002", false)
            .contains("stats-ok")
    );

    // Turn 3: merge_adjacent resolve clears the lock row.
    assert!(
        run_turn(&mut engine, "resolve the conflict please", "lock-003", false)
            .contains("resolved-ok")
    );
    assert_eq!(lock_row_count(&abs), 0, "lock row must be released");

    // Turn 4: write now succeeds under own lock.
    assert!(
        run_turn(&mut engine, "write the locked file please", "lock-004", true)
            .contains("wrote-ok")
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("locked.txt")).unwrap(),
        "evil-content"
    );

    // Re-seed; non-force unlock by a non-owner session is denied.
    seed_other_lock(&abs, &project);
    assert!(
        run_turn(&mut engine, "unlock the file please", "lock-005", false)
            .contains("unlock-denied-ok")
    );
    assert_eq!(lock_row_count(&abs), 1, "denied unlock keeps the row");

    // Force unlock with reason removes it.
    assert!(
        run_turn(&mut engine, "force unlock the file please", "lock-006", false)
            .contains("unlocked-ok")
    );
    assert_eq!(lock_row_count(&abs), 0, "force unlock must remove the row");

    // Turn 7: markdown report renders (stats + audit trail sections).
    assert!(
        run_turn(&mut engine, "generate lock report please", "lock-007", false)
            .contains("report-ok")
    );
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn team_coordination_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    {
        let cfg_path = format!("{config_dir}/model-config.json");
        let mut cfg: Value =
            serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
        cfg["settings"] = serde_json::json!({"teamCoordination": true});
        std::fs::write(&cfg_path, cfg.to_string()).unwrap();
    }
    let ws = dir.to_string_lossy().replace('\\', "/");
    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 90, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "create a team please", "team-001").contains("team-created-ok")
    );
    assert!(
        run_turn(&mut engine, "save a team memory please", "team-002")
            .contains("memory-saved-ok")
    );
    assert!(
        run_turn(&mut engine, "add a task please", "team-003").contains("task-added-ok")
    );
    assert!(
        run_turn(&mut engine, "delegate the claim to a worker please", "team-004")
            .contains("defined-ok")
    );
    let delegate_out = run_turn(
        &mut engine,
        "invoke the worker please",
        "team-004b",
    );
    assert!(
        delegate_out.contains("worker-claimed-relay-ok"),
        "delegate turn output: {delegate_out}"
    );
    {
        let tdb = Connection::open(format!("{config_dir}/teams.db")).unwrap();
        // U91: the spawn claimed t1 and settlement closed it from the report;
        // the worker row is left behind, not active.
        let (assignee, status, evidence): (Option<String>, String, String) = tdb
            .query_row(
                "SELECT assignee, status, evidence FROM team_tasks WHERE id = 't1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(status, "done", "settled task must be closed");
        // Like the TS store, a terminal row keeps its assignee for audit.
        assert!(
            assignee.as_deref().unwrap_or_default().starts_with("sub_"),
            "the finished worker stays recorded: {assignee:?}"
        );
        assert!(
            evidence.contains("worker-claimed-ok"),
            "settlement records the report as evidence: {evidence}"
        );
        let active: i64 = tdb
            .query_row(
                "SELECT COUNT(*) FROM team_members WHERE status IN ('active','idle')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(active, 1, "only the lead stays active after settlement");
        let left: i64 = tdb
            .query_row(
                "SELECT COUNT(*) FROM team_members WHERE status = 'left'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(left, 1, "the finished worker row is marked left");
    }
    assert!(
        run_turn(&mut engine, "update the task please", "team-005").contains("updated-ok")
    );
    assert!(
        run_turn(&mut engine, "post a team message please", "team-006")
            .contains("message-ok")
    );
    let inbox_turn = run_turn(&mut engine, "read the team inbox please", "team-007");
    assert!(inbox_turn.contains("inbox-ok"), "inbox turn: {inbox_turn}");
    assert!(
        run_turn(&mut engine, "pause the team please", "team-008").contains("paused-ok")
    );
    assert!(
        run_turn(&mut engine, "resume the team please", "team-009").contains("resumed-ok")
    );
    assert!(
        run_turn(&mut engine, "show team status please", "team-010").contains("status-ok")
    );
    assert!(
        run_turn(&mut engine, "finish the task please", "team-011").contains("updated-ok")
    );
    assert!(
        run_turn(&mut engine, "close the team please", "team-012").contains("closed-ok")
    );
    {
        let tdb = Connection::open(format!("{config_dir}/teams.db")).unwrap();
        let (tid, status): (String, String) = tdb
            .query_row("SELECT id, status FROM teams LIMIT 1", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(status, "closed");
        let hdb = Connection::open(format!("{config_dir}/history.db")).unwrap();
        let (scope, team_id): (String, Option<String>) = hdb
            .query_row(
                "SELECT scope, team_id FROM memory_records WHERE kind = 'shared' AND key = 'team-note'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(scope, "team");
        assert_eq!(team_id.as_deref(), Some(tid.as_str()));
    }
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn shared_memory_injection() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str, expect_approve: bool| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        if expect_approve {
            let until_perm =
                collect_events(&rx, 30, |e| event_type(e) == "permission_required");
            let perm = until_perm
                .iter()
                .find(|e| event_type(e) == "permission_required")
                .expect("run_command must prompt in off mode")
                .clone();
            let pid = perm["permissionId"].as_str().unwrap().to_string();
            let approve = dispatch(
                engine,
                post(
                    "/api/approve",
                    serde_json::json!({"permissionId": pid, "approval": true, "sessionId": sid}),
                ),
            );
            assert_eq!(approve["status"], 200, "approve: {approve}");
        }
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    // Turn 1 persists a project entry through the tool.
    assert!(
        run_turn(&mut engine, "save a memory please", "meminj-001", false)
            .contains("memory-saved-ok")
    );

    // Seed a global entry, a secret-bearing project entry, and an
    // other-workspace project entry directly through the store.
    let project_norm = normalized_project_path(&ws);
    save_shared_entry(
        &SharedEntry {
            key: "global-note".to_string(),
            value: "global-value".to_string(),
            source: "single".to_string(),
            timestamp: now_ms_i64(),
            scope: "global".to_string(),
            project_path: None,
            team_id: None,
            iso: String::new(),
        },
        "",
    )
    .unwrap();
    save_shared_entry(
        &SharedEntry {
            key: "secret-note".to_string(),
            value: "the token sk-abcdefgh12345678 leaked".to_string(),
            source: "single".to_string(),
            timestamp: now_ms_i64(),
            scope: "project".to_string(),
            project_path: Some(project_norm.clone()),
            team_id: None,
            iso: String::new(),
        },
        &project_norm,
    )
    .unwrap();
    save_shared_entry(
        &SharedEntry {
            key: "other-note".to_string(),
            value: "other-ws-value".to_string(),
            source: "single".to_string(),
            timestamp: now_ms_i64(),
            scope: "project".to_string(),
            project_path: Some("/some/other/project".to_string()),
            team_id: None,
            iso: String::new(),
        },
        "/some/other/project",
    )
    .unwrap();

    // Turn 2 rebuilds the system prompt; the captured provider request
    // must carry the injected sections with redaction applied.
    let _ = run_turn(&mut engine, "make the dir please", "meminj-002", true);
    let requests = captured.lock().unwrap().clone();
    let main_req = requests.last().expect("provider request captured");
    assert!(
        main_req.contains("### PROJECT AGENT MEMORIES (this workspace):"),
        "project section missing"
    );
    assert!(
        main_req.contains("- [single] auth-note: auth tokens expire hourly"),
        "saved project entry must be injected"
    );
    assert!(
        main_req.contains("### GLOBAL AGENT MEMORIES:"),
        "global section missing"
    );
    assert!(main_req.contains("- [single] global-note: global-value"));
    assert!(
        main_req.contains("[REDACTED]"),
        "secret token must be redacted in the injected notice"
    );
    assert!(
        !main_req.contains("sk-abcdefgh12345678"),
        "raw secret must never reach the provider"
    );
    assert!(
        !main_req.contains("other-ws-value"),
        "other-workspace project entry must stay quarantined"
    );
    let _ = run_turn(&mut engine, "hello there", "meminj-003", false);
    let requests = captured.lock().unwrap().clone();
    let simple_req = requests.last().expect("simple conversation request captured");
    assert!(
        !simple_req.contains("### PROJECT AGENT MEMORIES (this workspace):"),
        "shared-memory prompt injection must be skipped for simple conversation turns"
    );
    assert!(
        !simple_req.contains("### GLOBAL AGENT MEMORIES:"),
        "global memory section must also be skipped for simple conversation turns"
    );
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cdp_tools_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    // Free port for the bun CDP stub.
    let cdp_port: u16 = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let stub_source = r##"const port = Number(process.env.CDP_PORT || 19222);
const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
let domStateCalls = 0;
const targets = [{ id: "t1", type: "page", title: "Stub Title", url: "about:blank", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/t1` }];
Bun.serve({
  port,
  fetch(req, server) {
const url = new URL(req.url);
if (url.pathname === "/json/list") return Response.json(targets);
if (url.pathname === "/json/version") return Response.json({ Browser: "StubChrome/1.0", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/stub` });
if (server.upgrade(req)) return undefined;
return new Response("no", { status: 404 });
  },
  websocket: {
message(ws, msg) {
  let m;
  try { m = JSON.parse(String(msg)); } catch { return; }
  const p = m.params || {};
  const reply = (result) => ws.send(JSON.stringify({ id: m.id, result }));
  switch (m.method) {
    case "Target.createTarget": reply({ targetId: "t-new" }); break;
    case "Target.closeTarget": reply({ success: true }); break;
    case "Target.activateTarget": reply({}); break;
    case "Page.navigate": reply({ frameId: "F1" }); break;
    case "Page.enable":
    case "Runtime.enable":
    case "Network.enable": reply({}); break;
    case "Page.captureScreenshot": reply({ data: png1x1 }); break;
    case "Page.printToPDF": reply({ data: "JVBERi0xLjQgc3R1YiBkb2M=" }); break;
    case "Network.getCookies": reply({ cookies: [] }); break;
    case "DOM.getDocument": reply({ root: { nodeId: 1 } }); break;
    case "DOM.querySelectorAll": reply({ nodeIds: [42] }); break;
    case "DOM.describeNode": reply({ node: { nodeName: "INPUT", attributes: ["type", "file"] } }); break;
    case "Accessibility.getFullAXTree": reply({ nodes: [
      { role: { value: "heading" }, name: { value: "Stub Heading" } },
      { role: { value: "StaticText" }, name: { value: "Stub Text" } },
      { role: { value: "button" }, name: { value: "Push" } },
    ] }); break;
    case "DOMSnapshot.captureSnapshot": reply({ documents: [{ nodes: { nodeType: [1, 3] }, layout: { nodeIndex: [0] } }], strings: ["html", "Stub Title"] }); break;
    case "Runtime.evaluate": {
      const e = String(p.expression || "");
      if (e.includes("cdp-snapshot-walk")) {
        reply({ result: { type: "object", value: { title: "Stub Title", url: "http://stub/", headings: [{ tag: "h1", text: "Stub Heading" }], alerts: [], viewMode: "general_view", elements: [
          { index: 0, tag: "button", text: "Push Me", selector: "#push", id: "push" },
          { index: 1, tag: "input", type: "text", placeholder: "Your name", selector: "#name", id: "name" },
        ] } } });
      } else if (e.includes("cdp-read-page")) {
        reply({ result: { type: "object", value: { title: "Stub Title", url: "http://stub/", headings: [{ tag: "h1", text: "Stub Heading" }], alerts: [], viewMode: "general_view", bodyText: "STUB PAGE TEXT hello", bodyLength: 19, links: [{ text: "Example", href: "https://example.com/" }], sameOriginFrames: 0, crossOriginFrames: 0 } } });
      } else if (e.includes("cdp-click")) {
        reply({ result: { type: "string", value: JSON.stringify({ ok: true, tag: "button", text: "Push Me" }) } });
      } else if (e.includes("cdp-type")) {
        reply({ result: { type: "string", value: JSON.stringify({ ok: true, tag: "input", typed: "Ada" }) } });
      } else if (e.includes("cdp-wait-for")) {
        reply({ result: { type: "string", value: JSON.stringify({ ok: true, kind: "selector", tag: "button", foundText: "Push Me" }) } });
      } else if (e.includes("cdp-extract-links")) {
        reply({ result: { type: "object", value: [{ text: "Example", href: "https://example.com/" }] } });
      } else if (e.includes("Native select element contains")) {
        reply({ result: { type: "string", value: JSON.stringify({ ok: true, type: "native", selected: "Basic", selectedIndex: 1, availableCount: 2 }) } });
      } else if (e.includes("fieldElements")) {
        reply({ result: { type: "string", value: JSON.stringify({ ok: true, readyToSubmit: false, status: "INCOMPLETE", fieldCount: 1, filledCount: 0, missingRequired: [{ tag: "input", type: "text", label: "Name", validationMessage: "" }], visibleErrors: [], submitButtons: [{ text: "Submit", disabled: false, type: "submit" }] }) } });
      } else if (e.includes("enumerateDevices")) {
        reply({ result: { type: "object", value: { url: "http://stub/", origin: "http://stub", permissions: { microphone: "granted", camera: "prompt" }, audioInputs: [{ deviceId: "mic1", kind: "audioinput", label: "Stub Mic", groupId: "g1" }], audioOutputs: [], videoInputs: [{ deviceId: "cam1", kind: "videoinput", label: "Stub Cam", groupId: "g1" }], sinkIdSupported: false, audioContextState: "running", autoplayPolicy: { mediaElement: "allowed", audioContext: "allowed" }, mediaElements: [] } } });
      } else if (e.includes("__superagentMockDisplayMediaInstalled")) {
        reply({ result: { type: "object", value: { ok: true } } });
      } else if (e.includes("input[type=file]") && e.includes("querySelectorAll")) {
        reply({ result: { type: "object", value: [{ index: 0, tag: "input", type: "file", multiple: false, disabled: false, accept: "", hidden: false, selected: [] }] } });
      } else if (e.includes("imagesWithoutAlt") && e.includes("emptyLinks")) {
        reply({ result: { type: "object", value: { url: "http://stub/", title: "Stub Title", counts: { images: 1, links: 2, forms: 0, inputs: 1 }, imagesWithoutAlt: [], emptyLinks: [], unlabeledInputs: [], formsWithoutAction: 0 } } });
      } else if (e.includes("unnamedControls")) {
        reply({ result: { type: "object", value: { url: "http://stub/", controls: 3, unnamedControls: [], multipleH1: false } } });
      } else if (e.includes("openGraph")) {
        reply({ result: { type: "object", value: { url: "http://stub/", title: "Stub Title", openGraph: { title: "", description: "", image: "", type: "" } } } });
      } else if (e.includes("offscreenOrOverflowingElements")) {
        reply({ result: { type: "object", value: { url: "http://stub/", horizontalOverflow: false, offscreenOrOverflowingElements: [] } } });
      } else if (e.includes("getEntriesByType")) {
        reply({ result: { type: "object", value: { url: "http://stub/", navigation: null, paint: {}, resources: { count: 0, transferBytes: 0, byType: {} } } } });
      } else if (e.includes("TARGET_HIGHLIGHTED")) {
        reply({ result: { type: "object", value: { ok: true, code: "TARGET_HIGHLIGHTED", rect: { x: 10, y: 10, width: 100, height: 40 }, tag: "button" } } });
      } else if (e.includes("TARGET_HIGHLIGHT_CLEARED")) {
        reply({ result: { type: "object", value: { ok: true, code: "TARGET_HIGHLIGHT_CLEARED" } } });
      } else if (e.includes("triggerDialog38")) {
        ws.send(JSON.stringify({ method: "Page.javascriptDialogOpening", params: { type: "alert", message: "Dialog38", url: "http://stub/" } }));
        reply({ result: { type: "string", value: "dialog-triggered" } });
      } else if (e.includes("cdp-capture-dom-state")) {
        domStateCalls++;
        const base = { url: "http://stub/", pathname: "/", search: "", title: "Stub Title", viewMode: "general_view", hasModal: false, hasDrawer: false, hasForm: false, formInputsCount: 0, formFields: [], hasTable: false, tableRowsCount: 0, headings: ["Stub Heading"], alerts: [] };
        const val = domStateCalls === 1 ? base : { ...base, viewMode: "modal_view", hasModal: true, modalTitle: "Stub Modal" };
        reply({ result: { type: "object", value: val } });
      } else if (e.includes("elementFromPoint")) {
        reply({ result: { type: "boolean", value: true } });
      } else if (e.includes("innerWidth")) {
        reply({ result: { type: "string", value: e.includes("navigator.userAgent") ? JSON.stringify({ innerWidth: 390, innerHeight: 844, dpr: 3, mobile: true }) : JSON.stringify({ innerWidth: 1280, innerHeight: 720, dpr: 1 }) } });
      } else if (e.includes("getBoundingClientRect")) {
        reply({ result: { type: "object", value: { x: 100, y: 50 } } });
      } else if (e.includes("cdp-inspect-frames")) {
        reply({ result: { type: "object", value: [{ index: 0, src: "", title: "", name: "", sameOrigin: true, bodyTextLength: 12, tables: 0, rows: 0, cells: 0 }] } });
      } else if (e.includes("innerText")) {
        reply({ result: { type: "string", value: JSON.stringify({ title: "Stub Title", url: "http://stub/", text: "STUB PAGE TEXT" }) } });
      } else if (e.includes("readyState")) {
        reply({ result: { type: "string", value: "complete" } });
      } else {
        reply({ result: { type: "string", value: "Stub Title" } });
      }
      break;
    }
    default: reply({});
  }
},
  },
});
"##;
    let stub_path = dir.join("cdp-stub.mjs");
    std::fs::write(&stub_path, stub_source).unwrap();
    let mut cdp_child = std::process::Command::new("bun")
        .arg(&stub_path)
        .env("CDP_PORT", cdp_port.to_string())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn bun cdp stub");
    let mut ready = false;
    for _ in 0..50 {
        if std::net::TcpStream::connect(("127.0.0.1", cdp_port)).is_ok() {
            ready = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(ready, "cdp stub did not start on port {cdp_port}");
    std::env::set_var("SUPERAGENT_CDP_PORT", cdp_port.to_string());

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str, expect_approve: bool| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        if expect_approve {
            let until_perm =
                collect_events(&rx, 40, |e| event_type(e) == "permission_required");
            let perm = until_perm
                .iter()
                .find(|e| event_type(e) == "permission_required")
                .expect("control_chrome_cdp must prompt in off mode")
                .clone();
            let pid = perm["permissionId"].as_str().unwrap().to_string();
            let approve = dispatch(
                engine,
                post(
                    "/api/approve",
                    serde_json::json!({"permissionId": pid, "approval": true, "sessionId": sid}),
                ),
            );
            assert_eq!(approve["status"], 200, "approve: {approve}");
        }
        let events = collect_events(&rx, 40, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "check browser status please", "cdpflow-001", false)
            .contains("cdp-status-ok")
    );
    assert!(
        run_turn(&mut engine, "list browser targets please", "cdpflow-002", false)
            .contains("targets-ok")
    );
    assert!(
        run_turn(&mut engine, "navigate the browser please", "cdpflow-003", true)
            .contains("nav-ok")
    );
    assert!(
        run_turn(&mut engine, "evaluate in the page please", "cdpflow-004", true)
            .contains("eval-ok")
    );
    assert!(
        run_turn(&mut engine, "open a new tab please", "cdpflow-005", true)
            .contains("tab-ok")
    );
    assert!(
        run_turn(&mut engine, "take a screenshot please", "cdpflow-006", true)
            .contains("shot-ok")
    );
    assert!(
        run_turn(&mut engine, "take a snapshot please", "cdpflow-007", true)
            .contains("snap-ok")
    );
    assert!(
        run_turn(&mut engine, "read the page please", "cdpflow-008", true)
            .contains("readpage-ok")
    );
    assert!(
        run_turn(&mut engine, "click the button please", "cdpflow-009", true)
            .contains("clicked-ok")
    );
    assert!(
        run_turn(&mut engine, "type into the field please", "cdpflow-010", true)
            .contains("typed-ok")
    );
    assert!(
        run_turn(&mut engine, "wait for the button please", "cdpflow-011", true)
            .contains("wait-ok")
    );
    assert!(
        run_turn(&mut engine, "extract the links please", "cdpflow-012", true)
            .contains("links-ok")
    );
    assert!(
        run_turn(&mut engine, "select the option please", "cdpflow-013", true)
            .contains("selected-ok")
    );
    assert!(
        run_turn(&mut engine, "check the form please", "cdpflow-014", true)
            .contains("formcheck-ok")
    );
    assert!(
        run_turn(&mut engine, "print the page to pdf please", "cdpflow-015", true)
            .contains("cdp-pdf-ok")
    );
    {
        let pdf_path = dir.join("cdp-out38.pdf");
        let pdf_bytes = std::fs::read(&pdf_path).expect("pdf artifact written");
        assert!(
            pdf_bytes.starts_with(b"%PDF"),
            "pdf artifact must start with %PDF header"
        );
    }
    assert!(
        run_turn(&mut engine, "emulate a mobile device please", "cdpflow-016", true)
            .contains("cdp-emu-ok")
    );
    assert!(
        run_turn(&mut engine, "reset the device emulation please", "cdpflow-017", true)
            .contains("cdp-reset-ok")
    );
    assert!(
        run_turn(&mut engine, "drag the card to the column please", "cdpflow-018", true)
            .contains("cdp-drag-ok")
    );
    assert!(
        run_turn(&mut engine, "show the cursor please", "cdpflow-019", true)
            .contains("cur-show-ok")
    );
    assert!(
        run_turn(&mut engine, "move the cursor please", "cdpflow-020", true)
            .contains("cur-move-ok")
    );
    assert!(
        run_turn(&mut engine, "hover the button please", "cdpflow-021", true)
            .contains("cur-hover-ok")
    );
    assert!(
        run_turn(&mut engine, "native click the push button please", "cdpflow-022", true)
            .contains("cur-click-ok")
    );
    assert!(
        run_turn(&mut engine, "get the cursor position please", "cdpflow-023", true)
            .contains("cur-get-ok")
    );
    assert!(
        run_turn(&mut engine, "scroll the cursor please", "cdpflow-024", true)
            .contains("cur-scroll-ok")
    );
    assert!(
        run_turn(&mut engine, "hide the cursor please", "cdpflow-025", true)
            .contains("cur-hide-ok")
    );
    let out_verify = run_turn(&mut engine, "verify the button action please", "cdpflow-026", true);
    assert!(out_verify.contains("verify-ok"), "assembled: {out_verify}");
    assert!(
        run_turn(&mut engine, "highlight the button please", "cdpflow-027", true)
            .contains("highlight-ok")
    );
    assert!(
        run_turn(&mut engine, "clear the highlight please", "cdpflow-028", true)
            .contains("highlight-clear-ok")
    );
    assert!(
        run_turn(&mut engine, "read the accessibility tree please", "cdpflow-029", true)
            .contains("ax-ok")
    );
    assert!(
        run_turn(&mut engine, "capture a dom snapshot please", "cdpflow-030", true)
            .contains("domsnap-ok")
    );
    assert!(
        run_turn(&mut engine, "inspect the frames please", "cdpflow-031", true)
            .contains("frames-ok")
    );
    assert!(
        run_turn(&mut engine, "run the page audit please", "cdpflow-032", true)
            .contains("audit-ok")
    );
    assert!(
        run_turn(&mut engine, "run the seo audit please", "cdpflow-033", true)
            .contains("seo-ok")
    );
    std::env::set_var(
        "SUPERAGENT_TEST_UPLOAD_PATH",
        dir.join("up43.txt").to_string_lossy().replace('\\', "/"),
    );
    std::fs::write(dir.join("up43.txt"), "upload-body-43\n").unwrap();
    assert!(
        run_turn(&mut engine, "inspect the media devices please", "cdpflow-034", true)
            .contains("media-ok")
    );
    assert!(
        run_turn(&mut engine, "mock the display media please", "cdpflow-035", true)
            .contains("mock-ok")
    );
    assert!(
        run_turn(&mut engine, "list the file inputs please", "cdpflow-036", true)
            .contains("files-list-ok")
    );
    assert!(
        run_turn(&mut engine, "upload the test file please", "cdpflow-037", true)
            .contains("upload-ok")
    );
    assert!(
        run_turn(&mut engine, "verify the upload please", "cdpflow-038", true)
            .contains("verify-up-ok")
    );
    assert!(
        run_turn(&mut engine, "arm the file chooser please", "cdpflow-039", true)
            .contains("chooser-arm-ok")
    );
    assert!(
        run_turn(&mut engine, "trigger the native dialog please", "cdpflow-040", true)
            .contains("dlg-eval-ok")
    );
    assert!(
        run_turn(&mut engine, "list the native dialogs please", "cdpflow-041", true)
            .contains("dlg-list-ok")
    );
    assert!(
        run_turn(&mut engine, "handle the dialog policy please", "cdpflow-042", true)
            .contains("dlg-handle-ok")
    );
    std::env::remove_var("SUPERAGENT_TEST_UPLOAD_PATH");
    let shot_meta = std::fs::metadata(dir.join("shot.png")).expect("screenshot file written");
    assert!(shot_meta.len() > 0, "screenshot must be non-empty");
    unsubscribe_events(sub_id);
    let _ = cdp_child.kill();
    let _ = cdp_child.wait();
    std::env::remove_var("SUPERAGENT_CDP_PORT");

    let _ = std::fs::remove_dir_all(&dir);
}

fn write_stored_zip(path: &std::path::Path, entries: &[(&str, &[u8])]) {
    let mut out: Vec<u8> = Vec::new();
    let mut central: Vec<(String, u32, u32)> = Vec::new();
    for (name, data) in entries {
        let offset = out.len() as u32;
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(data);
        central.push((name.to_string(), offset, data.len() as u32));
    }
    let cd_start = out.len() as u32;
    for (name, offset, size) in &central {
        out.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&offset.to_le_bytes());
        out.extend_from_slice(name.as_bytes());
    }
    let cd_size = out.len() as u32 - cd_start;
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(central.len() as u16).to_le_bytes());
    out.extend_from_slice(&(central.len() as u16).to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_start.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    std::fs::write(path, out).unwrap();
}

#[test]
fn document_tools_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::write(dir.join("notes.md"), "falcon notes content\nsecond line\n").unwrap();
    let docx_xml = "<?xml version=\"1.0\" encoding=\"UTF-8\"?><w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body><w:p><w:r><w:t>Quarterly falcon report</w:t></w:r></w:p><w:p><w:r><w:t>Second paragraph here</w:t></w:r></w:p></w:body></w:document>";
    write_stored_zip(
        &dir.join("report.docx"),
        &[("word/document.xml", docx_xml.as_bytes())],
    );
    write_stored_zip(
        &dir.join("data.xlsx"),
        &[
            (
                "xl/workbook.xml",
                b"<workbook><sheets><sheet name=\"Data\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>".as_slice(),
            ),
            (
                "xl/_rels/workbook.xml.rels",
                b"<Relationships><Relationship Id=\"rId1\" Type=\"x\" Target=\"worksheets/sheet1.xml\"/></Relationships>".as_slice(),
            ),
            (
                "xl/sharedStrings.xml",
                b"<sst><si><t>falcon-cell</t></si></sst>".as_slice(),
            ),
            (
                "xl/worksheets/sheet1.xml",
                b"<worksheet><sheetData><row r=\"1\"><c r=\"A1\" t=\"s\"><v>0</v></c><c r=\"B1\"><v>42</v></c></row></sheetData></worksheet>".as_slice(),
            ),
        ],
    );
    std::fs::write(
        dir.join("hello.pdf"),
        "%PDF-1.4\n1 0 obj\n<< /Length 44 >>\nstream\nBT /F1 24 Tf 100 700 Td (Hello PDF World) Tj ET\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
    )
    .unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str, expect_approve: bool| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        if expect_approve {
            let until_perm =
                collect_events(&rx, 40, |e| event_type(e) == "permission_required");
            let perm = until_perm
                .iter()
                .find(|e| event_type(e) == "permission_required")
                .expect("office_cli must prompt in off mode")
                .clone();
            let pid = perm["permissionId"].as_str().unwrap().to_string();
            let approve = dispatch(
                engine,
                post(
                    "/api/approve",
                    serde_json::json!({"permissionId": pid, "approval": true, "sessionId": sid}),
                ),
            );
            assert_eq!(approve["status"], 200, "approve: {approve}");
        }
        let events = collect_events(&rx, 40, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "read the notes document please", "docflow-001", false)
            .contains("doc-text-ok")
    );
    assert!(
        run_turn(&mut engine, "read the word document please", "docflow-002", false)
            .contains("doc-word-ok")
    );
    assert!(
        run_turn(&mut engine, "read the excel document please", "docflow-003", false)
            .contains("doc-excel-ok")
    );
    assert!(
        run_turn(&mut engine, "read the pdf document please", "docflow-004", false)
            .contains("doc-pdf-ok")
    );
    assert!(
        run_turn(&mut engine, "run officecli help please", "docflow-005", true)
            .contains("officecli-missing-ok")
    );
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn pdf_tools_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let pdf_bytes = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n4 0 obj\n<< /Length 44 >>\nstream\nBT /F1 24 Tf 100 700 Td (Hello PDF World) Tj ET\nendstream\nendobj\n5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n0\n%%EOF\n";
    std::fs::write(dir.join("hello.pdf"), pdf_bytes).unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str, expect_approve: bool| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        if expect_approve {
            let until_perm =
                collect_events(&rx, 40, |e| event_type(e) == "permission_required");
            let perm = until_perm
                .iter()
                .find(|e| event_type(e) == "permission_required")
                .expect("pdf write must prompt in off mode")
                .clone();
            let pid = perm["permissionId"].as_str().unwrap().to_string();
            let approve = dispatch(
                engine,
                post(
                    "/api/approve",
                    serde_json::json!({"permissionId": pid, "approval": true, "sessionId": sid}),
                ),
            );
            assert_eq!(approve["status"], 200, "approve: {approve}");
        }
        let events = collect_events(&rx, 40, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "inspect the pdf please", "pdfflow-001", false)
            .contains("pdf-inspected-ok")
    );
    assert!(
        run_turn(&mut engine, "extract the pdf text please", "pdfflow-002", false)
            .contains("doc-pdf-ok")
    );
    assert!(
        run_turn(&mut engine, "rotate the pdf please", "pdfflow-003", true)
            .contains("pdf-edited-ok")
    );
    let rotated = std::fs::read_to_string(dir.join("rotated.pdf"))
        .expect("rotated.pdf written");
    assert!(
        rotated.contains("/Rotate 90"),
        "rotated output must carry /Rotate 90"
    );
    let split_out = run_turn(&mut engine, "split the pdf please", "pdfflow-004", true);
    assert!(
        split_out.contains("pdf-split-ok"),
        "split turn output: {split_out}"
    );
    let part_meta =
        std::fs::metadata(dir.join("part-part-1.pdf")).expect("part-part-1.pdf written");
    assert!(part_meta.len() > 0);
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

fn test_crc32(data: &[u8]) -> u32 {
    let mut table = [0u32; 256];
    for n in 0..256u32 {
        let mut c = n;
        for _ in 0..8 {
            c = if c & 1 != 0 { 0xedb88320 ^ (c >> 1) } else { c >> 1 };
        }
        table[n as usize] = c;
    }
    let mut crc: u32 = 0xffff_ffff;
    for &b in data {
        crc = table[((crc ^ b as u32) & 0xff) as usize] ^ (crc >> 8);
    }
    crc ^ 0xffff_ffff
}

fn write_tiny_png(path: &std::path::Path) {
    use std::io::Write as _;
    let mut png: Vec<u8> = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    let chunk = |kind: &[u8; 4], data: &[u8], out: &mut Vec<u8>| {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(data);
        let mut crc_data: Vec<u8> = Vec::new();
        crc_data.extend_from_slice(kind);
        crc_data.extend_from_slice(data);
        out.extend_from_slice(&test_crc32(&crc_data).to_be_bytes());
    };
    let mut ihdr: Vec<u8> = Vec::new();
    ihdr.extend_from_slice(&2u32.to_be_bytes());
    ihdr.extend_from_slice(&2u32.to_be_bytes());
    ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
    chunk(b"IHDR", &ihdr, &mut png);
    let raw: Vec<u8> = vec![
        0, 255, 0, 0, 0, 255, 0, //
        0, 0, 0, 255, 255, 255, 0,
    ];
    let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    encoder.write_all(&raw).unwrap();
    let compressed = encoder.finish().unwrap();
    chunk(b"IDAT", &compressed, &mut png);
    chunk(b"IEND", &[], &mut png);
    std::fs::write(path, png).unwrap();
}

fn write_alpha_png(path: &std::path::Path) {
    use std::io::Write as _;
    let mut png: Vec<u8> = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    let chunk = |kind: &[u8; 4], data: &[u8], out: &mut Vec<u8>| {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(data);
        let mut crc_data: Vec<u8> = Vec::new();
        crc_data.extend_from_slice(kind);
        crc_data.extend_from_slice(data);
        out.extend_from_slice(&test_crc32(&crc_data).to_be_bytes());
    };
    let mut ihdr: Vec<u8> = Vec::new();
    ihdr.extend_from_slice(&2u32.to_be_bytes());
    ihdr.extend_from_slice(&2u32.to_be_bytes());
    ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
    chunk(b"IHDR", &ihdr, &mut png);
    let raw: Vec<u8> = vec![
        0, 255, 0, 0, 128, 255, 0, 0, 128, //
        0, 255, 0, 0, 128, 255, 0, 0, 128,
    ];
    let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    encoder.write_all(&raw).unwrap();
    let compressed = encoder.finish().unwrap();
    chunk(b"IDAT", &compressed, &mut png);
    chunk(b"IEND", &[], &mut png);
    std::fs::write(path, png).unwrap();
}

#[test]
fn media_jpeg_alpha_flattens_onto_white() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    write_alpha_png(&dir.join("alpha.png"));
    let req = team_lifecycle_request("sess_media_alpha", &ws);
    crate::rune_natives::grant_session("sess_media_alpha");
    let tc = ToolCallAccum {
        id: "alpha-jpeg".to_string(),
        name: "media_transform".to_string(),
        args_text: String::new(),
    };
    let (out, is_error) = crate::media_tools::execute_media_transform(
        &req,
        &tc,
        &serde_json::json!({
            "inputPath": "alpha.png",
            "outputPath": "alpha.jpg",
            "operation": "convert"
        }),
        "test alpha flatten",
    );
    assert!(!is_error, "{out}");
    assert!(out.contains("\"status\":\"ok\""), "{out}");
    let jpg = dir.join("alpha.jpg");
    let decoded = std::process::Command::new("ffmpeg")
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            jpg.to_str().unwrap(),
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "pipe:1",
        ])
        .output()
        .expect("ffmpeg decode");
    assert!(
        decoded.status.success(),
        "decode failed: {}",
        String::from_utf8_lossy(&decoded.stderr)
    );
    assert!(decoded.stdout.len() >= 3, "missing decoded pixel");
    let (r, g, b) = (decoded.stdout[0], decoded.stdout[1], decoded.stdout[2]);
    assert!(
        r > 200 && g > 80 && b > 80,
        "half-transparent red over white should be pink-ish, got rgb=({r},{g},{b})"
    );

    let (compressed, compressed_error) = crate::media_tools::execute_media_transform(
        &req,
        &tc,
        &serde_json::json!({
            "inputPath": "alpha.png",
            "outputPath": "alpha-compressed.jpg",
            "operation": "compress"
        }),
        "test alpha compress",
    );
    assert!(!compressed_error, "{compressed}");
    assert!(
        compressed.contains("JPEG flattens transparency onto white."),
        "{compressed}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn media_tools_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    write_tiny_png(&dir.join("tiny.png"));

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str, expect_approve: bool| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        if expect_approve {
            let until_perm =
                collect_events(&rx, 40, |e| event_type(e) == "permission_required");
            let perm = until_perm
                .iter()
                .find(|e| event_type(e) == "permission_required")
                .expect("media write must prompt in off mode")
                .clone();
            let pid = perm["permissionId"].as_str().unwrap().to_string();
            let approve = dispatch(
                engine,
                post(
                    "/api/approve",
                    serde_json::json!({"permissionId": pid, "approval": true, "sessionId": sid}),
                ),
            );
            assert_eq!(approve["status"], 200, "approve: {approve}");
        }
        let events = collect_events(&rx, 40, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "inspect the image please", "mediaflow-001", false)
            .contains("inspect-ok")
    );
    assert!(
        run_turn(&mut engine, "show media capabilities please", "mediaflow-002", false)
            .contains("caps-ok")
    );
    assert!(
        run_turn(&mut engine, "plan the conversion please", "mediaflow-003", false)
            .contains("plan-ok")
    );
    let resize_out = run_turn(&mut engine, "resize the image please", "mediaflow-004", true);
    assert!(
        resize_out.contains("resized-ok"),
        "resize turn output: {resize_out}"
    );
    let resized_probe = media_probe(
        &dir.join("resized.png").to_string_lossy().replace('\\', "/"),
        ".png",
    );
    assert_eq!(resized_probe.width, Some(4), "resized width");
    assert_eq!(resized_probe.height, Some(4), "resized height");
    assert!(
        run_turn(&mut engine, "convert the image please", "mediaflow-005", true)
            .contains("converted-ok")
    );
    let jpg_meta =
        std::fs::metadata(dir.join("tiny.jpg")).expect("tiny.jpg written");
    assert!(jpg_meta.len() > 0);
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn selfdev_tools_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    {
        // Fixture config disables selfdev by default (slice-3 settings
        // derivation); enable it for this flow.
        let cfg_path = format!("{config_dir}/model-config.json");
        let mut cfg: Value =
            serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
        cfg["settings"]["selfdev"] = serde_json::json!({"enabled": true});
        std::fs::write(&cfg_path, cfg.to_string()).unwrap();
    }
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::write(
        format!("{config_dir}/selfdev.json"),
        serde_json::json!({
            "schemaVersion": 1,
            "updatedAt": 1000,
            "lessons": [{
                "id": "lesson-1",
                "version": 1,
                "status": "candidate",
                "workspace": ws,
                "statement": "Always probe before editing",
                "evidenceIds": ["ev1"],
                "tags": [],
                "createdAt": 1000,
                "updatedAt": 1000,
            }],
            "reviewDecisions": [],
        })
        .to_string(),
    )
    .unwrap();
    {
        let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
        conn.execute_batch(SELFDEV_EVENTS_SCHEMA).unwrap();
        let event_json = serde_json::json!({
            "id": "ev1",
            "ts": 900,
            "sessionId": "sess_seed",
            "workspace": ws,
            "kind": "test_result",
            "summary": "tests passed",
            "evidence": [],
            "tags": [],
            "redactionCount": 0,
        })
        .to_string();
        conn.execute(
            "INSERT INTO selfdev_events (workspace, id, ts, session_id, kind, event_json) VALUES (?1, 'ev1', 900, 'sess_seed', 'test_result', ?2)",
            rusqlite::params![ws, event_json],
        )
        .unwrap();
    }

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 40, completed);
        assembled_of(&events)
    };

    let list_out = run_turn(&mut engine, "list selfdev lessons please", "selfdev-001");
    assert!(
        list_out.contains("lessons-ok"),
        "list turn output: {list_out}"
    );
    assert!(
        run_turn(&mut engine, "approve the lesson please", "selfdev-002")
            .contains("approved-ok")
    );
    assert!(
        run_turn(&mut engine, "retire the lesson please", "selfdev-003")
            .contains("retired-ok")
    );
    assert!(
        run_turn(&mut engine, "synthesize a skill please", "selfdev-004")
            .contains("synth-ok")
    );
    // Candidate artifact + record written under the workspace.
    let cand_root = dir.join(".superagent").join("skill-candidates").join("ws-reconnect");
    let versions: Vec<_> = std::fs::read_dir(&cand_root)
        .expect("candidate dir")
        .filter_map(|e| e.ok())
        .collect();
    assert_eq!(versions.len(), 1, "exactly one candidate version");
    let vdir = versions[0].path();
    assert!(vdir.join("SKILL.md").exists(), "SKILL.md artifact written");
    assert!(vdir.join("record.json").exists(), "record.json written");
    let version_line = vdir
        .file_name()
        .unwrap()
        .to_string_lossy()
        .to_string();
    let stats_path = format!(
        "{config_dir}/workspaces/{}/skill-stats.json",
        crate::daemon_exec::workspace_id_for(&ws)
    );
    let stats_text = std::fs::read_to_string(&stats_path).expect("skill stats written");
    let stats: Value = serde_json::from_str(&stats_text).unwrap();
    let metric_entry = &stats["skills"]["ws-reconnect"];
    assert!(
        metric_entry["lastSynthesized"].as_i64().unwrap_or(0) > 0,
        "lastSynthesized recorded: {stats_text}"
    );
    assert!(
        metric_entry["versions"][&version_line].is_object(),
        "version metric created for {version_line}: {stats_text}"
    );
    let skill_md = std::fs::read_to_string(vdir.join("SKILL.md")).unwrap();
    assert!(skill_md.contains("name: ws-reconnect"), "frontmatter name");
    assert!(skill_md.contains("Fix flaky websocket reconnects"), "task in body");
    // Lesson lifecycle persisted.
    let store: Value = serde_json::from_str(
        &std::fs::read_to_string(format!("{config_dir}/selfdev.json")).unwrap(),
    )
    .unwrap();
    let lesson = &store["lessons"][0];
    assert_eq!(lesson["status"], "retired");
    assert_eq!(lesson["version"], 3);
    assert_eq!(store["reviewDecisions"].as_array().unwrap().len(), 2);
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn prompt_context_injection() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    {
        let cfg_path = format!("{config_dir}/model-config.json");
        let mut cfg: Value =
            serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
        cfg["settings"]["selfdev"] = serde_json::json!({"enabled": true});
        std::fs::write(&cfg_path, cfg.to_string()).unwrap();
    }
    let ws = dir.to_string_lossy().replace('\\', "/");
    // Seed pinned knowledge row.
    {
        let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
        conn.execute_batch(MEMORY_SCHEMA).unwrap();
        conn.execute(
            "INSERT INTO memory_records (id, kind, content, source_session_path, working_directory, role, agent_tag, tag, preview, entry_timestamp, pinned_at, seq, created_at, updated_at) VALUES ('pk-seed-1', 'pinned', 'PINNED-FACT-27', '/sess/x.json', ?1, 'user', NULL, 'fact', 'PINNED-FACT-27', 1500, 2000, 1, 2000, 2000)",
            rusqlite::params![ws],
        )
        .unwrap();
    }
    // Seed an active selfdev lesson.
    std::fs::write(
        format!("{config_dir}/selfdev.json"),
        serde_json::json!({
            "schemaVersion": 1,
            "updatedAt": 1500,
            "lessons": [{
                "id": "lesson-active",
                "version": 2,
                "status": "active",
                "workspace": ws,
                "statement": "Probe ports before connecting",
                "evidenceIds": ["ev1"],
                "tags": [],
                "createdAt": 1000,
                "updatedAt": 1500,
                "approvedBy": "human_reviewer",
                "approvedAt": 1500,
            }],
            "reviewDecisions": [],
        })
        .to_string(),
    )
    .unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "save a memory please", "ctxinj-001")
            .contains("memory-saved-ok")
    );
    {
        let requests = captured.lock().unwrap().clone();
        let main_req = requests.last().expect("provider request captured");
        assert!(
            !main_req.contains("PINNED KNOWLEDGE FROM PAST SESSIONS"),
            "pinned header must be removed"
        );
        assert!(
            main_req.contains("=== WORKSPACE OPERATIONAL LESSONS ==="),
            "selfdev header missing"
        );
        assert!(
            main_req.contains("Probe ports before connecting"),
            "active lesson statement missing"
        );
        assert!(
            !main_req.contains("# WORK LEDGER"),
            "ledger must be absent before seeding"
        );
    }

    // Seed the work ledger next to the session file, then re-turn.
    {
        let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
        let file_path: String = conn
            .query_row(
                "SELECT file_path FROM sessions WHERE id = ?1",
                rusqlite::params![sid],
                |r| r.get(0),
            )
            .unwrap();
        let ledger_path = format!("{}.ledger.md", file_path);
        if let Some(parent) = Path::new(&ledger_path).parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&ledger_path, "LEDGER-MARKER-27 shipped the thing\n").unwrap();
    }
    assert!(
        run_turn(&mut engine, "save a memory please", "ctxinj-002")
            .contains("memory-saved-ok")
    );
    {
        let requests = captured.lock().unwrap().clone();
        let main_req = requests.last().expect("provider request captured");
        assert!(
            main_req.contains("# WORK LEDGER (persisted work state)"),
            "ledger header missing"
        );
        assert!(
            main_req.contains("LEDGER-MARKER-27"),
            "ledger content missing"
        );
        let position = |needle: &str| {
            main_req
                .find(needle)
                .unwrap_or_else(|| panic!("missing prompt section marker: {needle}"))
        };
        let ledger_pos = position("# WORK LEDGER (persisted work state)");
        let shared_pos = position("### PROJECT AGENT MEMORIES (this workspace):");
        let selfdev_pos = position("=== WORKSPACE OPERATIONAL LESSONS ===");
        assert!(
            ledger_pos < shared_pos && shared_pos < selfdev_pos,
            "prompt section order must match TS budgeted order: ledger={ledger_pos}, shared={shared_pos}, selfdev={selfdev_pos}"
        );
    }
    {
        let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
        let injected: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM selfdev_feedback WHERE workspace = ?1 AND session_id = ?2 AND lesson_id = 'lesson-active' AND version = 2 AND metric = 'injected'",
                rusqlite::params![ws, sid],
                |r| r.get(0),
            )
            .unwrap_or(0);
        assert_eq!(injected, 1, "injected selfdev lesson telemetry recorded once");
    }
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn skills_tools_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let probing_dir = dir.join(".agents/skills/otter29-probing");
    std::fs::create_dir_all(&probing_dir).unwrap();
    std::fs::write(
        probing_dir.join("SKILL.md"),
        "---\nname: otter29-probing\ndescription: Probe ports before connecting anything\nauthor: finder-ci\n---\nSKILL-MARKER-29 instructions body\n",
    )
    .unwrap();
    let legacy_dir = dir.join("skills/legacy29");
    std::fs::create_dir_all(&legacy_dir).unwrap();
    std::fs::write(
        legacy_dir.join("SKILL.md"),
        "# Legacy TwentyNine\nlegacy body\n",
    )
    .unwrap();
    let multi_dir = dir.join(".agents/skills/master-agent-orchestration");
    std::fs::create_dir_all(&multi_dir).unwrap();
    std::fs::write(
        multi_dir.join("SKILL.md"),
        "---\nname: master-agent-orchestration\ndescription: Orchestrate masters\n---\nMULTI-MARKER-29\n",
    )
    .unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };
    let joined = |captured: &Arc<Mutex<Vec<String>>>| -> String {
        captured.lock().unwrap().join("\n---REQ---\n")
    };

    assert!(
        run_turn(&mut engine, "list the installed skills please", "skillflow-001")
            .contains("skills-list-ok")
    );
    {
        let reqs = joined(&captured);
        assert!(reqs.contains("- name: otter29-probing"), "seeded skill missing from list");
        assert!(reqs.contains("author: finder-ci"), "frontmatter author missing");
        assert!(
            !reqs.contains("MULTI-MARKER-29"),
            "multi-mode skill body must not leak into the filtered list"
        );
    }
    assert!(
        run_turn(&mut engine, "find a probing skill please", "skillflow-002")
            .contains("skills-find-ok")
    );
    {
        let reqs = joined(&captured);
        assert!(
            reqs.contains("SKILL-MARKER-29 instructions body"),
            "query results must include indented skill content"
        );
    }
    assert!(
        run_turn(&mut engine, "use the probing skill please", "skillflow-003")
            .contains("skill-use-ok")
    );
    {
        let reqs = joined(&captured);
        assert!(
            reqs.contains("### Activated Skill: otter29-probing"),
            "activation header missing"
        );
    }
    assert!(
        run_turn(&mut engine, "use the orchestration skill please", "skillflow-004")
            .contains("skill-multi-ok")
    );
    assert!(
        run_turn(&mut engine, "use a missing skill please", "skillflow-005")
            .contains("skill-missing-ok")
    );
    {
        let reqs = joined(&captured);
        assert!(
            reqs.contains("not found. Available skills:"),
            "missing-skill error missing"
        );
        assert!(
            reqs.contains("nope29-missing") && reqs.contains("Available skills:"),
            "missing-skill error must name the skill and list available skills"
        );
    }
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn switch_mode_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    let out1 = run_turn(&mut engine, "switch to debug mode please", "modeflow-001");
    assert!(out1.contains("mode-debug-ok"), "assembled: {out1}");
    assert!(
        run_turn(&mut engine, "switch to ask mode please", "modeflow-002")
            .contains("mode-ask-ok")
    );
    assert!(
        run_turn(&mut engine, "switch to invalid mode please", "modeflow-003")
            .contains("mode-invalid-ok")
    );
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn web_search_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    // Local DuckDuckGo-HTML stub server.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let ddg_port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        use std::io::{Read as _, Write as _};
        while let Ok((mut stream, _)) = listener.accept() {
            // Thread-per-connection + write timeout: one stalled client
            // must not block accept() (client connect os error 10060
            // flakes under suite load). Responses are stateless here.
            std::thread::spawn(move || {
            let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
            let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(2)));
            let mut buf = vec![0u8; 8192];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let (status, body) = if req.contains("fail31") {
                ("503 Service Unavailable", "upstream unavailable".to_string())
            } else {
                (
                    "200 OK",
                    "<div class=\"result results_links\"><div class=\"links_main\"><a class=\"result__snippet\" href=\"//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage&amp;rut=x\">Snippet <b>one</b></a><a class=\"result__url\" href=\"//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage&amp;rut=x\">example.com</a></div></div>".to_string(),
                )
            };
            let response = format!(
                "HTTP/1.1 {status}\r\ncontent-type: text/html\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(response.as_bytes());
            });
        }
    });
    std::env::set_var(
        "SUPERAGENT_WEB_SEARCH_URL",
        format!("http://127.0.0.1:{ddg_port}/html/?q={{query}}"),
    );

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "search the web for otters please", "webflow-001")
            .contains("websearch-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(
            reqs.contains("URL: https://example.com/page"),
            "uddg-decoded URL missing from search output"
        );
        assert!(
            reqs.contains("Snippet: Snippet one"),
            "snippet line missing from search output"
        );
    }
    assert!(
        run_turn(&mut engine, "search the web and fail please", "webflow-002")
            .contains("websearch-fail-ok")
    );
    std::env::remove_var("SUPERAGENT_WEB_SEARCH_URL");
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn git_worktree_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let repo = dir.join("repo32");
    std::fs::create_dir_all(&repo).unwrap();
    let git_ok = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(&repo)
            .output()
            .expect("git spawn");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    git_ok(&["init"]);
    git_ok(&["config", "user.email", "slice32@test.local"]);
    git_ok(&["config", "user.name", "Slice32"]);
    std::fs::write(repo.join("file.txt"), "hello32\n").unwrap();
    git_ok(&["add", "."]);
    git_ok(&["commit", "-m", "init32"]);
    git_ok(&["branch", "wt32-branch"]);
    let ws = repo.to_string_lossy().replace('\\', "/");
    let added_path = dir.join("wt32-add");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "list the git worktrees please", "wtflow-001")
            .contains("wt-list-ok")
    );
    let out_add = run_turn(&mut engine, "add a git worktree please", "wtflow-002");
    assert!(out_add.contains("wt-add-ok"), "assembled: {out_add}");
    assert!(added_path.exists(), "worktree directory must be created");
    assert!(
        run_turn(&mut engine, "list the git worktrees again please", "wtflow-003")
            .contains("wt-list-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(reqs.contains("wt32-add"), "list output must show the added worktree");
        assert!(reqs.contains("wt32-branch"), "list output must show the branch");
    }
    assert!(
        run_turn(&mut engine, "remove the git worktree please", "wtflow-004")
            .contains("wt-remove-ok")
    );
    assert!(!added_path.exists(), "worktree directory must be removed");
    assert!(
        run_turn(&mut engine, "prune the git worktrees please", "wtflow-005")
            .contains("wt-prune-ok")
    );
    assert!(
        run_turn(&mut engine, "unknown worktree action please", "wtflow-006")
            .contains("wt-unknown-ok")
    );
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn schedule_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "schedule a waiting timer please", "schedflow-001")
            .contains("sched-wait-ok")
    );
    assert!(
        run_turn(&mut engine, "schedule a background timer please", "schedflow-002")
            .contains("sched-bg-ok")
    );
    assert!(
        run_turn(&mut engine, "schedule a recurring timer please", "schedflow-003")
            .contains("sched-recur-ok")
    );
    assert!(
        run_turn(&mut engine, "schedule without duration please", "schedflow-004")
            .contains("sched-err-ok")
    );
    assert!(
        run_turn(&mut engine, "schedule an invalid cron please", "schedflow-005")
            .contains("sched-cron-ok")
    );
    assert!(
        run_turn(&mut engine, "schedule a too long wait please", "schedflow-006")
            .contains("sched-long-ok")
    );
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn process_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let _listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let busy_port = _listener.local_addr().unwrap().port();
    let free_port = {
        let tmp = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let p = tmp.local_addr().unwrap().port();
        drop(tmp);
        p
    };
    std::env::set_var("SUPERAGENT_TEST_BUSY_PORT", busy_port.to_string());
    std::env::set_var("SUPERAGENT_TEST_FREE_PORT", free_port.to_string());
    let ws = dir.to_string_lossy().replace('\\', "/");
    let own_pid = std::process::id();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "inspect the busy port please", "procflow-001")
            .contains("port-busy-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(
            reqs.contains(&format!("PID: {own_pid}")),
            "busy-port inspection must name the owning test process"
        );
        assert!(
            reqs.contains(&format!("Port {busy_port} is currently OCCUPIED")),
            "occupied header missing"
        );
    }
    assert!(
        run_turn(&mut engine, "inspect the free port please", "procflow-002")
            .contains("port-free-ok")
    );
    assert!(
        run_turn(&mut engine, "find the test process please", "procflow-003")
            .contains("find-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(
            reqs.contains("superagent_core"),
            "find_process must surface the test executable"
        );
    }
    assert!(
        run_turn(&mut engine, "inspect a bad port please", "procflow-004")
            .contains("port-bad-ok")
    );
    assert!(
        run_turn(&mut engine, "free the free port please", "procflow-005")
            .contains("port-already-ok")
    );
    assert!(
        run_turn(&mut engine, "kill a protected process please", "procflow-006")
            .contains("kill-prot-ok")
    );
    std::env::remove_var("SUPERAGENT_TEST_BUSY_PORT");
    std::env::remove_var("SUPERAGENT_TEST_FREE_PORT");
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn manage_background_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "start a managed background echo please", "mgmtflow-001")
            .contains("bg-started-ok")
    );
    assert!(
        run_turn(&mut engine, "manage grep the log please", "mgmtflow-002")
            .contains("mgmt-grep-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(
            reqs.contains("Search query:") && reqs.contains("MANAGE-MARKER-35"),
            "grep header missing"
        );
        assert!(
            reqs.contains("MANAGE-MARKER-35"),
            "echo output must appear in grep matches"
        );
    }
    assert!(
        run_turn(&mut engine, "manage tail the log please", "mgmtflow-003")
            .contains("mgmt-tail-ok")
    );
    assert!(
        run_turn(&mut engine, "manage list processes please", "mgmtflow-004")
            .contains("mgmt-list-ok")
    );
    assert!(
        run_turn(&mut engine, "manage status without id please", "mgmtflow-005")
            .contains("mgmt-reqid-ok")
    );
    assert!(
        run_turn(&mut engine, "manage unknown action please", "mgmtflow-006")
            .contains("mgmt-unknown-ok")
    );
    assert!(
        run_turn(&mut engine, "manage list log files please", "mgmtflow-007")
            .contains("mgmt-listlogs-ok")
    );
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn tool_evidence_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let sp = format!("{ws}/history/single/sess_archive36/sess_archive36.json");
    let big = format!(
        "ARCHIVE-MARKER-36 {}\nstatus: ok\n/path/to/file.txt",
        "x".repeat(2000)
    );
    let big_chars = big.chars().count();
    let id = archive_tool_output(&sp, &big, "read_file", false)
        .expect("archive must be written");
    assert_eq!(id.len(), 24);
    let (name, text, total, next) =
        read_archived_tool_output(&sp, &id, 0, 3000).expect("archive page");
    assert_eq!(name, "read_file");
    assert!(text.contains("ARCHIVE-MARKER-36"));
    assert_eq!(total, big_chars);
    assert_eq!(next, None);
    let (_, tail_text, _, _) =
        read_archived_tool_output(&sp, &id, (big_chars - 10) as i64, 300)
            .expect("tail page");
    assert_eq!(tail_text.chars().count(), 10);
    let formatted = format_tool_evidence(&big, "read_file", false, 1200, Some(&id));
    assert!(
        formatted.contains(&format!("/compact tool {id} [offset] to inspect original")),
        "marker missing: {formatted}"
    );
    assert!(formatted.contains("[truncated \u{2014} structured tool result:"));
    assert!(formatted.chars().count() < big_chars);
    let schema_text = "{\"name\":\"x\",\"parameters\":{\"type\":\"object\",\"properties\":{}}}".repeat(30);
    assert_eq!(
        format_tool_evidence(&schema_text, "describe_tool", false, 900, None),
        schema_text,
        "schema-bearing results must bypass evidence compaction"
    );

    // Strip: 4 tool cycles; oldest beyond keep-cycles compacted+archived.
    let big_a = format!("MARKER-A36 {}", "a".repeat(2000));
    let big_b = format!("MARKER-B36 {}", "b".repeat(2000));
    let big_c = format!("MARKER-C36 {}", "c".repeat(2000));
    let big_d = format!("MARKER-D36 {}", "d".repeat(2000));
    let tc = |id: &str, name: &str| {
        serde_json::json!({"role": "assistant", "content": Value::Null, "tool_calls": [{"id": id, "type": "function", "function": {"name": name, "arguments": "{}"}}]})
    };
    let tool_msg = |id: &str, content: &str| {
        serde_json::json!({"role": "tool", "tool_call_id": id, "content": content})
    };
    let mut msgs: Vec<Value> = vec![
        serde_json::json!({"role": "user", "content": "go36"}),
        tc("c1", "read_file"),
        tool_msg("c1", &big_a),
        tc("c2", "run_command"),
        tool_msg("c2", &big_b),
        tc("c3", "read_file"),
        tool_msg("c3", &big_c),
        tc("c4", "run_command"),
        tool_msg("c4", &big_d),
    ];
    strip_old_tool_results(Some(&sp), &mut msgs);
    let content_of = |msgs: &[Value], i: usize| -> String {
        msgs[i].get("content").and_then(|v| v.as_str()).unwrap_or("").to_string()
    };
    assert_eq!(content_of(&msgs, 8), big_d, "newest cycle must stay intact");
    assert!(
        content_of(&msgs, 6).contains("[truncated \u{2014} structured tool result:"),
        "routine cycle 2 back must compact"
    );
    assert!(
        content_of(&msgs, 4).contains("[truncated \u{2014} structured tool result:"),
        "non-routine cycle 3 back must compact"
    );
    assert!(
        content_of(&msgs, 2).contains("[truncated \u{2014} structured tool result:"),
        "oldest cycle must compact"
    );
    let c2_text = content_of(&msgs, 4);
    let marker_pos = c2_text.find("/compact tool ").expect("archive marker");
    let c2_id = &c2_text[marker_pos + 14..marker_pos + 38];
    let (_, restored, _, _) =
        read_archived_tool_output(&sp, c2_id, 0, 3000).expect("stripped archive readable");
    assert!(restored.contains("MARKER-B36"), "archived original must round-trip");

    // Dispatch turn: seed an archive under the real session file path.
    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };
    assert!(
        run_turn(&mut engine, "save a memory please", "archflow-001")
            .contains("memory-saved-ok")
    );
    let session_path = {
        let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
        conn.query_row(
            "SELECT file_path FROM sessions WHERE id = ?1",
            rusqlite::params![sid],
            |r| r.get::<_, String>(0),
        )
        .unwrap()
    };
    let live_big = format!("ARCHIVE-LIVE36 {}", "z".repeat(2500));
    let live_id = archive_tool_output(&session_path, &live_big, "read_file", false)
        .expect("live archive");
    std::env::set_var("SUPERAGENT_TEST_ARCHIVE_ID", &live_id);
    assert!(
        run_turn(&mut engine, "read the archived tool output please", "archflow-002")
            .contains("archive-read-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(reqs.contains("[tool archive "), "archive header missing");
        assert!(reqs.contains("ARCHIVE-LIVE36"), "archived body missing");
    }
    std::env::remove_var("SUPERAGENT_TEST_ARCHIVE_ID");
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn journal_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    // Local multi-provider academic API stub.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let jport = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        use std::io::{Read as _, Write as _};
        while let Ok((mut stream, _)) = listener.accept() {
            // Thread-per-connection + write timeout: one stalled client
            // must not block accept() (client connect os error 10060
            // flakes under suite load). Responses are stateless here.
            std::thread::spawn(move || {
            let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
            let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(2)));
            let mut buf = vec![0u8; 16384];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let (status, ctype, body) = if req.contains("fail37") {
                ("503 Service Unavailable", "text/plain", "upstream down".to_string())
            } else if req.contains("search_query") {
                (
                    "200 OK",
                    "application/atom+xml",
                    "<?xml version=\"1.0\" encoding=\"UTF-8\"?><feed><entry><id>http://arxiv.org/abs/1234.5678</id><title>ArXiv Otter Title</title><summary>Otter summary text here</summary><author><name>Ada Otter</name></author><author><name>Ben Otter</name></author></entry></feed>".to_string(),
                )
            } else if req.contains("fields=title") {
                (
                    "200 OK",
                    "application/json",
                    "{\"data\":[{\"title\":\"S2 Otter Title\",\"authors\":[{\"name\":\"Sue Otter\"}],\"year\":2024,\"url\":\"https://example.com/s2\",\"abstract\":\"S2 abstract text\"}]}".to_string(),
                )
            } else if req.contains("rows=") {
                (
                    "200 OK",
                    "application/json",
                    "{\"message\":{\"items\":[{\"title\":[\"Crossref Otter Title\"],\"author\":[{\"given\":\"Cara\",\"family\":\"Otter\"}],\"created\":{\"date-parts\":[[2023]]},\"DOI\":\"10.1000/otter\"}]}}".to_string(),
                )
            } else {
                (
                    "200 OK",
                    "application/json",
                    "{\"results\":[{\"title\":\"OpenAlex Otter Title\",\"authorships\":[{\"author\":{\"display_name\":\"Olivia Otter\"}}],\"publication_year\":2025,\"doi\":\"https://doi.org/10.1000/openalex\"}]}".to_string(),
                )
            };
            let response = format!(
                "HTTP/1.1 {status}\r\ncontent-type: {ctype}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(response.as_bytes());
            });
        }
    });
    let base = format!("http://127.0.0.1:{jport}");
    let envs: Vec<(&str, String)> = vec![
        (
            "SUPERAGENT_JOURNAL_OPENALEX_URL",
            format!("{base}/works?search={{query}}&per-page={{limit}}"),
        ),
        (
            "SUPERAGENT_JOURNAL_CROSSREF_URL",
            format!("{base}/works?query={{query}}&rows={{limit}}"),
        ),
        (
            "SUPERAGENT_JOURNAL_ARXIV_URL",
            format!("{base}/api/query?search_query=all:{{query}}&max_results={{limit}}"),
        ),
        (
            "SUPERAGENT_JOURNAL_SEMANTICSCHOLAR_URL",
            format!("{base}/graph/v1/paper/search?query={{query}}&limit={{limit}}&fields=title,authors,year,url,abstract"),
        ),
        (
            "SUPERAGENT_JOURNAL_CORE_URL",
            format!("{base}/v3/search/works?q={{query}}&limit={{limit}}"),
        ),
        (
            "SUPERAGENT_WEB_SEARCH_URL",
            format!("{base}/html/?q={{query}}"),
        ),
    ];
    for (k, v) in &envs {
        std::env::set_var(k, v);
    }

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };
    let new_reqs = |captured: &Arc<Mutex<Vec<String>>>, from: usize| -> String {
        let all = captured.lock().unwrap();
        all.iter().skip(from).cloned().collect::<Vec<_>>().join("\n---REQ---\n")
    };

    let out_auto = run_turn(&mut engine, "search academic journals please", "jrnflow-001");
    assert!(out_auto.contains("journal-ok"), "assembled: {out_auto}");
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        for title in ["OpenAlex Otter Title", "Crossref Otter Title", "ArXiv Otter Title"] {
            assert!(reqs.contains(title), "missing {title}");
        }
        let oa = reqs.find("--- OpenAlex Results ---").expect("openalex header");
        let ax = reqs.find("--- ArXiv Results ---").expect("arxiv header");
        assert!(oa < ax, "grouped order must start with OpenAlex");
        assert!(reqs.contains("Olivia Otter"), "openalex authors missing");
        assert!(reqs.contains("Ada Otter"), "arxiv authors missing");
        assert!(reqs.contains("https://doi.org/10.1000/openalex"), "openalex doi missing");
    }
    let before2 = captured.lock().unwrap().len();
    assert!(
        run_turn(&mut engine, "search arxiv only please", "jrnflow-002")
            .contains("journal-arxiv-ok")
    );
    {
        let reqs = new_reqs(&captured, before2);
        assert!(reqs.contains("ArXiv Otter Title"), "arxiv title missing");
        assert!(
            !reqs.contains("OpenAlex Otter Title"),
            "single-provider mode must not query OpenAlex"
        );
    }
    let before3 = captured.lock().unwrap().len();
    assert!(
        run_turn(&mut engine, "search journals failing please", "jrnflow-003")
            .contains("journal-fallback-ok")
    );
    {
        let reqs = new_reqs(&captured, before3);
        assert!(
            reqs.contains("Academic engine warnings/errors encountered:"),
            "warnings header missing"
        );
        assert!(
            reqs.contains("OpenAlex search failed with status 503"),
            "provider error missing"
        );
    }
    for (k, _) in &envs {
        std::env::remove_var(k);
    }
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn manage_mcp_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::env::set_var(
        "SUPERAGENT_TEST_MCP_STUB_PATH",
        format!("{ws}/mcp-stub.mjs"),
    );

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "list the mcp servers please", "mcpflow-001")
            .contains("mcp-list-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(reqs.contains("[stub-mcp]"), "configured stub server missing from list");
        assert!(reqs.contains("Status:"), "status line missing");
    }
    assert!(
        run_turn(&mut engine, "add an mcp echo server please", "mcpflow-002")
            .contains("mcp-add-ok")
    );
    {
        let cfg_text =
            std::fs::read_to_string(format!("{config_dir}/model-config.json")).unwrap();
        assert!(cfg_text.contains("echo2-mcp"), "added server must persist to config");
    }
    // U70: YOLO full no longer auto-authorizes MCP calls; grant explicitly
    // for this flow (the prompt path is covered by mcp_tools_roundtrip).
    crate::rune_natives::grant_session(&sid);
    let out_call = run_turn(&mut engine, "call mcp echo please", "mcpflow-003");
    assert!(out_call.contains("called-ok"), "assembled: {out_call}");
    assert!(
        run_turn(&mut engine, "show mcp stats please", "mcpflow-004")
            .contains("mcp-stats-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(
            reqs.contains("stub-mcp_echo_marker: calls=1"),
            "metrics must count the echo call"
        );
    }
    assert!(
        run_turn(&mut engine, "refresh the mcp server please", "mcpflow-005")
            .contains("mcp-refresh-ok")
    );
    assert!(
        run_turn(&mut engine, "remove the mcp echo server please", "mcpflow-006")
            .contains("mcp-remove-ok")
    );
    {
        let cfg_text =
            std::fs::read_to_string(format!("{config_dir}/model-config.json")).unwrap();
        assert!(
            !cfg_text.contains("echo2-mcp"),
            "removed server must disappear from config"
        );
    }
    assert!(
        run_turn(&mut engine, "reload the mcp servers please", "mcpflow-007")
            .contains("mcp-reload-ok")
    );
    std::env::remove_var("SUPERAGENT_TEST_MCP_STUB_PATH");
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn tray_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::env::remove_var("SUPERAGENT_TRAY_EXECUTABLE");
    // Seed a resolvable tray executable (real PE so spawn succeeds),
    // two installed releases, and a live-owner record for our own PID.
    {
        let bin_dir = Path::new(&config_dir).join("bin");
        std::fs::create_dir_all(bin_dir.join("tray-releases")).unwrap();
        let cmd_exe = format!(
            "{}/System32/cmd.exe",
            std::env::var("SystemRoot").unwrap_or_else(|_| "C:/Windows".to_string())
        );
        std::fs::copy(&cmd_exe, bin_dir.join("superagent-tray.exe")).unwrap();
        std::fs::write(bin_dir.join("tray-releases/a.exe"), b"fake-a").unwrap();
        std::fs::write(bin_dir.join("tray-releases/b.EXE"), b"fake-b").unwrap();
        std::fs::write(
            Path::new(&config_dir).join("tray-lifecycle-owner.json"),
            serde_json::json!({
                "pid": std::process::id(),
                "executablePath": "C:/fake/superagent-tray.exe",
            })
            .to_string(),
        )
        .unwrap();
    }

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "check the tray status please", "trayflow-001")
            .contains("tray-status-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(
            reqs.contains("bin/superagent-tray.exe"),
            "resolved executable must be the seeded config bin"
        );
        assert!(
            reqs.contains(&format!("pid\\\": {}", std::process::id())),
            "live owner pid must be reported"
        );
        assert!(reqs.contains("supported\\\": true"), "supported flag missing");
    }
    assert!(
        run_turn(&mut engine, "start the tray companion please", "trayflow-002")
            .contains("tray-start-ok")
    );
    assert!(
        run_turn(&mut engine, "tray unknown action please", "trayflow-003")
            .contains("tray-unknown-ok")
    );
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn pdf_tail_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let stream = "BT /F1 24 Tf 100 700 Td (PDFTAIL44) Tj ET";
    let pdf = format!(
        "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n4 0 obj\n<< /Length {} >>\nstream\n{}\nendstream\nendobj\n5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n0\n%%EOF\n",
        stream.len(),
        stream
    );
    std::fs::write(dir.join("in44.pdf"), pdf).unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "render the pdf pages please", "pdftail-001")
            .contains("render-ok")
    );
    {
        let png = std::fs::read(dir.join("render44-page-1.png"))
            .expect("rendered PNG must exist");
        assert!(png.starts_with(b"\x89PNG"), "rendered file must be a PNG");
        assert!(png.len() > 100, "rendered PNG must be non-trivial");
    }
    assert!(
        run_turn(&mut engine, "ocr the pdf legacy please", "pdftail-002")
            .contains("ocr-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(reqs.contains("PDFTAIL44"), "legacy OCR text must carry the page text");
    }
    assert!(
        run_turn(&mut engine, "ocr with tiny engine please", "pdftail-003")
            .contains("ocr-tiny-ok")
    );
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn pdf_redact_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let stream = "BT /F1 24 Tf 100 700 Td (PDFTAIL44) Tj ET";
    let pdf = format!(
        "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n4 0 obj\n<< /Length {} >>\nstream\n{}\nendstream\nendobj\n5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n0\n%%EOF\n",
        stream.len(),
        stream
    );
    std::fs::write(dir.join("in44.pdf"), &pdf).unwrap();
    let input_sha = {
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(pdf.as_bytes());
        digest.iter().map(|b| format!("{b:02x}")).collect::<String>()
    };
    std::env::set_var("SUPERAGENT_TEST_PDF_SHA", &input_sha);

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "render the pdf pages please", "redactflow-001")
            .contains("render-ok")
    );
    let preview_sha = {
        use sha2::{Digest, Sha256};
        let png = std::fs::read(dir.join("render44-page-1.png")).unwrap();
        let digest = Sha256::digest(&png);
        digest.iter().map(|b| format!("{b:02x}")).collect::<String>()
    };
    std::env::set_var("SUPERAGENT_TEST_PREVIEW_SHA", &preview_sha);
    assert!(
        run_turn(&mut engine, "redact the pdf raster please", "redactflow-002")
            .contains("redact-ok")
    );
    {
        let out_bytes = std::fs::read(dir.join("redacted44.pdf"))
            .expect("redacted output must exist");
        let latin = String::from_utf8_lossy(&out_bytes).into_owned();
        assert!(
            !latin.contains("PDFTAIL44"),
            "redacted output must not contain the original text"
        );
        assert!(
            latin.contains("SuperAgent secure raster redaction"),
            "scrubbed producer label missing"
        );
    }
    assert!(
        run_turn(&mut engine, "redact without confirmation please", "redactflow-003")
            .contains("redact-confirm-ok")
    );
    std::env::remove_var("SUPERAGENT_TEST_PDF_SHA");
    std::env::remove_var("SUPERAGENT_TEST_PREVIEW_SHA");
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn pdf_sign_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let stream = "BT /F1 24 Tf 100 700 Td (PDFSIGN47) Tj ET";
    let pdf = format!(
        "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n4 0 obj\n<< /Length {} >>\nstream\n{}\nendstream\nendobj\n5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n0\n%%EOF\n",
        stream.len(),
        stream
    );
    std::fs::write(dir.join("in47.pdf"), &pdf).unwrap();
    let openssl_exe = if Path::new("C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe").exists() {
        "C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe".to_string()
    } else {
        "openssl".to_string()
    };
    let run_ossl = |args: &[&str]| {
        let out = std::process::Command::new(&openssl_exe)
            .args(args)
            .current_dir(&dir)
            .stdin(std::process::Stdio::null())
            .output()
            .expect("openssl spawn");
        assert!(
            out.status.success(),
            "openssl {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run_ossl(&[
        "req", "-x509", "-newkey", "rsa:2048",
        "-keyout", "key47.pem", "-out", "cert47.pem",
        "-days", "3650", "-nodes", "-subj", "/CN=Slice47 Signer",
    ]);
    run_ossl(&[
        "pkcs12", "-export", "-out", "sign47.p12",
        "-inkey", "key47.pem", "-in", "cert47.pem",
        "-passout", "pass:testpass47",
    ]);
    std::env::set_var("SUPERAGENT_PDF_P12_PASSWORD", "testpass47");
    let input_sha = {
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(pdf.as_bytes());
        digest.iter().map(|b| format!("{b:02x}")).collect::<String>()
    };
    std::env::set_var("SUPERAGENT_TEST_PDF_SHA2", &input_sha);

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    let out_sign = run_turn(&mut engine, "sign the pdf document please", "signflow-001");
    assert!(out_sign.contains("sign-ok"), "assembled: {out_sign}");
    {
        let signed = std::fs::read(dir.join("signed47.pdf"))
            .expect("signed output must exist");
        let latin = String::from_utf8_lossy(&signed).into_owned();
        assert!(latin.contains("/ByteRange"), "signed output must carry ByteRange");
        assert!(
            latin.contains("ETSI.CAdES.detached"),
            "signed output must declare ETSI CAdES detached subfilter"
        );
    }
    let out_verify = run_turn(&mut engine, "verify the pdf signature please", "signflow-002");
    assert!(out_verify.contains("sigverify-ok"), "assembled: {out_verify}");
    assert!(
        run_turn(&mut engine, "sign without confirmation please", "signflow-003")
            .contains("redact-confirm-ok")
    );
    std::env::remove_var("SUPERAGENT_PDF_P12_PASSWORD");
    std::env::remove_var("SUPERAGENT_TEST_PDF_SHA2");
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn pdf_vector_searchable_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    // Requires a Python env with pikepdf (CI installs it for the Bun
    // regression job); skip cleanly where the backend is unavailable.
    if crate::pdf_tools::pdf_vector_python().is_none() {
        eprintln!("skipping pdf_vector_searchable_flow: no Python with pikepdf available");
        return;
    }
    let (dir, config_dir, _captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let stream = "BT /F1 24 Tf 100 700 Td (HELLOVECTOR50) Tj ET";
    let pdf = format!(
        "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n4 0 obj\n<< /Length {} >>\nstream\n{}\nendstream\nendobj\n5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n0\n%%EOF\n",
        stream.len(),
        stream
    );
    std::fs::write(dir.join("in50.pdf"), &pdf).unwrap();
    let input_sha = {
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(pdf.as_bytes());
        digest.iter().map(|b| format!("{b:02x}")).collect::<String>()
    };
    std::env::set_var("SUPERAGENT_TEST_PDF_SHA50", &input_sha);

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    let out_vec = run_turn(&mut engine, "replace the pdf vector text please", "vecflow-001");
    assert!(out_vec.contains("vector-ok"), "assembled: {out_vec}");
    {
        let out_bytes = std::fs::read(dir.join("vec50-out.pdf"))
            .expect("vector output must exist");
        let out_doc = pdf_doc_load(&out_bytes)
            .unwrap_or_else(|e| panic!("vector output must parse: {}", e.message));
        let text = pdf_page_text(&out_doc, &out_doc.pages[0]);
        assert!(text.contains("WORLDVECTOR50"), "replacement missing: {text}");
        assert!(!text.contains("HELLOVECTOR50"), "target remains: {text}");
    }
    assert!(
        run_turn(&mut engine, "redact the pdf vector text please", "vecflow-002")
            .contains("redact-confirm-ok")
    );
    assert!(
        run_turn(&mut engine, "make the pdf searchable please", "vecflow-003")
            .contains("notscanned-ok")
    );
    assert!(
        run_turn(&mut engine, "make searchable without hash please", "vecflow-004")
            .contains("ocr-hash-ok")
    );
    std::env::remove_var("SUPERAGENT_TEST_PDF_SHA50");
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn chrome_extras_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let udd = dir.join("chrome-udd");
    std::fs::create_dir_all(udd.join("Default")).unwrap();
    std::fs::write(
        udd.join("Default").join("Bookmarks"),
        serde_json::json!({
            "roots": {
                "bookmark_bar": {
                    "type": "folder", "name": "Bookmarks Bar",
                    "children": [
                        {"type": "url", "name": "Slice51 Alpha", "url": "https://alpha.example.com/"},
                        {"type": "folder", "name": "Folder51", "children": [
                            {"type": "url", "name": "Beta Page", "url": "https://beta.example.com/"}
                        ]}
                    ]
                },
                "other": {"type": "folder", "name": "Other Bookmarks", "children": []}
            }
        })
        .to_string(),
    )
    .unwrap();
    std::env::set_var(
        "SUPERAGENT_TEST_CHROME_UDD",
        udd.to_string_lossy().replace('\\', "/"),
    );

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "list the chrome bookmarks please", "chrext-001")
            .contains("bm-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(reqs.contains("Chrome Bookmarks Found (2)"), "count missing");
        assert!(reqs.contains("Folder51"), "nested folder missing");
        assert!(reqs.contains("Slice51 Alpha"), "alpha missing");
    }
    assert!(
        run_turn(&mut engine, "search the chrome bookmarks please", "chrext-002")
            .contains("bm-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(reqs.contains("Filtered by query:"), "filter line missing");
    }
    assert!(
        run_turn(&mut engine, "stop the browser runtime please", "chrext-003")
            .contains("stop-none-ok")
    );
    assert!(
        run_turn(&mut engine, "check the chrome extension status please", "chrext-004")
            .contains("ext-status-ok")
    );
    assert!(
        run_turn(&mut engine, "list the active browser tabs please", "chrext-005")
            .contains("tabs-none-ok")
    );
    assert!(
        run_turn(&mut engine, "get the browser console logs please", "chrext-006")
            .contains("console-none-ok")
    );
    std::env::remove_var("SUPERAGENT_TEST_CHROME_UDD");
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn background_list_logs_reads_workspace_task_db_metadata() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let log_path = dir.join("legacy-task.log");
    std::fs::write(&log_path, "legacy-log-line\n").unwrap();
    let log_path_s = log_path.to_string_lossy().replace('\\', "/");
    let wsid = crate::daemon_exec::workspace_id_for(&ws);
    {
        let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS workspace_tasks (
                workspace_id TEXT NOT NULL,
                task_id TEXT NOT NULL,
                command TEXT NOT NULL,
                pid INTEGER NOT NULL,
                log_path TEXT,
                is_detached_window INTEGER NOT NULL DEFAULT 0,
                window_label TEXT,
                auto_retry INTEGER NOT NULL DEFAULT 0,
                on_exit TEXT,
                has_exited INTEGER NOT NULL DEFAULT 0,
                exit_code INTEGER,
                completed_at INTEGER,
                is_hidden INTEGER NOT NULL DEFAULT 0,
                cwd TEXT,
                PRIMARY KEY (workspace_id, task_id)
            );",
        )
        .unwrap();
        for (task_id, hidden) in [("legacy_task", 0), ("legacy_hidden", 1)] {
            conn.execute(
                "INSERT INTO workspace_tasks (workspace_id, task_id, command, pid, log_path, has_exited, exit_code, is_hidden, cwd) VALUES (?1, ?2, ?3, ?4, ?5, 1, 0, ?6, ?7)",
                rusqlite::params![
                    wsid,
                    task_id,
                    format!("command for {task_id}"),
                    1234i64,
                    log_path_s,
                    hidden,
                    ws
                ],
            )
            .unwrap();
        }
    }
    assert_eq!(
        crate::bg_tools::bg_logs_dir_for(&ws),
        Path::new(&config_dir)
            .join("workspaces")
            .join(&wsid)
            .join("tasks")
    );
    let metas = crate::bg_tools::bg_workspace_db_log_metas(&ws);
    assert_eq!(metas.len(), 1, "{:?}", metas.len());
    assert_eq!(metas[0].id, "legacy_task");
    assert_eq!(metas[0].command, "command for legacy_task");
    assert_eq!(metas[0].status, "Exited (0)");
    let log_dir = Path::new(&config_dir).join("logs");
    std::fs::create_dir_all(&log_dir).unwrap();
    let listing = crate::background_logs::perform_list_logs(
        Some(20.0),
        &log_dir,
        &metas,
        now_ms_i64(),
    );
    assert!(listing.contains("legacy_task"), "{listing}");
    assert!(listing.contains("command for legacy_task"), "{listing}");
    assert!(listing.contains("[Exited (0)]"), "{listing}");
    assert!(!listing.contains("legacy_hidden"), "{listing}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn search_journal_prompts_for_missing_key_and_persists_it() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::write(Path::new(&config_dir).join("model-config.json"), "{}").unwrap();
    let old_core = std::env::var("SUPERAGENT_JOURNAL_CORE_URL").ok();
    let old_web = std::env::var("SUPERAGENT_WEB_SEARCH_URL").ok();
    std::env::set_var(
        "SUPERAGENT_JOURNAL_CORE_URL",
        "http://127.0.0.1:1/core?q={query}&limit={limit}",
    );
    std::env::set_var("SUPERAGENT_WEB_SEARCH_URL", "http://127.0.0.1:1/?q={query}");

    let sid = "sess_journal_key_prompt";
    let (sub_id, rx) = subscribe_events(Some(sid.to_string()), Some(ws.clone()));
    let req = team_lifecycle_request(sid, &ws);
    let worker = std::thread::spawn(move || {
        crate::web_tools::execute_search_journal(
            &req,
            &serde_json::json!({"query": "parity", "provider": "core", "limit": 1}),
        )
    });

    let first = collect_events(&rx, 30, |e| event_type(e) == "question_required")
        .into_iter()
        .find(|e| event_type(e) == "question_required")
        .expect("missing-key question");
    assert_eq!(
        first["question"],
        "CORE API Key is not configured. CORE requires an API key to search. Enter one?"
    );
    assert_eq!(
        first["options"],
        serde_json::json!(["No, skip CORE", "Yes, enter key now"])
    );
    let first_id = first["questionId"].as_str().unwrap().to_string();
    assert!(
        crate::rune_natives::sa_resolve_question(
            &first_id,
            &serde_json::to_string("Yes, enter key now").unwrap()
        ),
        "first question must resolve"
    );

    let second = collect_events(&rx, 30, |e| event_type(e) == "question_required")
        .into_iter()
        .find(|e| event_type(e) == "question_required")
        .expect("key-entry question");
    assert_eq!(second["question"], "Enter your CORE API Key:");
    assert_eq!(second["inputType"], "text");
    let second_id = second["questionId"].as_str().unwrap().to_string();
    assert!(
        crate::rune_natives::sa_resolve_question(
            &second_id,
            &serde_json::to_string(" core-test-key-123 ").unwrap()
        ),
        "key question must resolve"
    );
    let _ = worker.join().expect("journal worker");

    let saved = std::fs::read_to_string(Path::new(&config_dir).join("model-config.json")).unwrap();
    let config: Value = serde_json::from_str(&saved).unwrap();
    assert_eq!(config["coreKey"], "core-test-key-123", "{saved}");
    unsubscribe_events(sub_id);
    match old_core {
        Some(v) => std::env::set_var("SUPERAGENT_JOURNAL_CORE_URL", v),
        None => std::env::remove_var("SUPERAGENT_JOURNAL_CORE_URL"),
    }
    match old_web {
        Some(v) => std::env::set_var("SUPERAGENT_WEB_SEARCH_URL", v),
        None => std::env::remove_var("SUPERAGENT_WEB_SEARCH_URL"),
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn inspect_session_supports_scoped_fuzzy_and_recent_lookup() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let other_dir = dir.join("other-workspace");
    std::fs::create_dir_all(&other_dir).unwrap();
    let other_ws = other_dir.to_string_lossy().replace('\\', "/");
    {
        let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
        for (id, name, wd, last_modified) in [
            ("sess_10001_alpha", "Falcon Alpha", ws.as_str(), 2000i64),
            ("sess_10002_beta", "Falcon Beta", ws.as_str(), 3000i64),
            ("sess_10003_other", "Falcon Other", other_ws.as_str(), 4000i64),
        ] {
            conn.execute(
                "INSERT INTO sessions (id, file_path, display_name, message_count, last_modified, working_directory) VALUES (?1, ?2, ?3, 0, ?4, ?5)",
                rusqlite::params![id, format!("{wd}/{id}.json"), name, last_modified, wd],
            )
            .unwrap();
        }
    }
    let req = team_lifecycle_request("sess_inspect_lookup", &ws);
    let (recent, err) = crate::history_tools::execute_inspect_session(
        &req,
        &serde_json::json!({"session": "recent", "include_messages": false}),
    );
    assert!(!err, "{recent}");
    assert!(recent.contains("Session: sess_10002_beta"), "{recent}");
    assert!(!recent.contains("sess_10003_other"), "{recent}");

    let (fuzzy, err) = crate::history_tools::execute_inspect_session(
        &req,
        &serde_json::json!({"session": "Falcon Alpha", "include_messages": false}),
    );
    assert!(!err, "{fuzzy}");
    assert!(fuzzy.contains("Session: sess_10001_alpha"), "{fuzzy}");

    let (scoped, err) = crate::history_tools::execute_inspect_session(
        &req,
        &serde_json::json!({"session": "Falcon Other", "include_messages": false}),
    );
    assert!(!err, "{scoped}");
    assert!(
        scoped.contains("could not be found in history database"),
        "fuzzy lookup must stay inside the workspace scope: {scoped}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn workspace_identifier_and_subpath_branches_match_ts() {
    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let subpath = |engine: &mut Engine, child: &str, parent: &str| -> bool {
        crate::host::eval_core_bool(engine, "is_subpath", child, parent)
    };
    assert!(subpath(
        &mut engine,
        "ssh://User@Host:22/work/a/b",
        "ssh://user@host:22/work/a/"
    ));
    assert!(!subpath(
        &mut engine,
        "ssh://user@other:22/work/a",
        "ssh://user@host:22/work"
    ));
    assert!(subpath(&mut engine, "chain:demo", "chain:DEMO"));
    assert!(!subpath(&mut engine, "chain:demo", "chain:demo/sub"));
    let local_child = format!("{}/repo/sub", std::env::temp_dir().to_string_lossy());
    let local_parent = format!("{}/repo", std::env::temp_dir().to_string_lossy());
    assert!(subpath(&mut engine, &local_child, &local_parent));
    let ident = crate::host::eval_core_string(&mut engine, "workspace_identifier", "chain:DemoChain");
    assert_eq!(ident, "chain:DemoChain");
    let ssh_ident = crate::host::eval_core_string(
        &mut engine,
        "workspace_identifier",
        "ssh://User@Host:22/work",
    );
    assert_eq!(ssh_ident, "ssh://User@Host:22/work");
}

#[test]
fn workspace_chain_active_node_lookup_matches_ts() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let node_sub = format!("{ws}/pkg/sub");
    let other = std::env::temp_dir()
        .join(format!("sa-u5-outside-{}", std::process::id()))
        .to_string_lossy()
        .replace('\\', "/");
    std::fs::write(
        Path::new(&config_dir).join("model-config.json"),
        serde_json::json!({
            "workspaceChains": [{
                "id": "demo",
                "name": "Demo",
                "nodes": [{"id": "n1", "type": "local", "path": ws}],
                "primaryNodeId": "n1",
            }]
        })
        .to_string(),
    )
    .unwrap();
    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let subpath = |engine: &mut Engine, child: &str, parent: &str| {
        crate::host::eval_core_bool(engine, "is_subpath", child, parent)
    };
    assert!(subpath(&mut engine, "chain:demo", &node_sub));
    assert!(subpath(&mut engine, &node_sub, "chain:demo"));
    assert!(subpath(&mut engine, "chain:demo", "chain:DEMO"));
    assert!(!subpath(&mut engine, "chain:demo", &other));
    assert!(!subpath(&mut engine, &other, "chain:demo"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn active_workspace_chain_nodes_contribute_skill_dirs() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let node_dir = std::env::temp_dir().join(format!("sa-u144-chain-node-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&node_dir);
    let skill_dir = node_dir.join(".agents/skills/chain-node-skill");
    std::fs::create_dir_all(&skill_dir).unwrap();
    std::fs::write(
        skill_dir.join("SKILL.md"),
        "---\nname: chain-node-skill\ndescription: Skill from an active workspace chain node\n---\nCHAIN-SKILL-BODY\n",
    )
    .unwrap();
    let node_path = node_dir.to_string_lossy().replace('\\', "/");
    let normalized_ws = crate::host::resolve_path(&ws)
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase();
    std::fs::write(
        Path::new(&config_dir).join("model-config.json"),
        serde_json::json!({
            "workspaceChains": [{
                "id": "chain1",
                "name": "Chain One",
                "nodes": [
                    {"id": "n1", "type": "local", "path": ws},
                    {"id": "n2", "type": "local", "path": node_path},
                ],
                "primaryNodeId": "n1",
            }],
            "activeWorkspaceChainIds": { normalized_ws: "chain1" }
        })
        .to_string(),
    )
    .unwrap();
    let req = team_lifecycle_request("sess_chain_skills", &ws);
    let (out, err) = crate::skill_tools::execute_get_skills(&req, &serde_json::json!({}));
    assert!(!err, "{out}");
    assert!(out.contains("chain-node-skill"), "chain node skill missing: {out}");
    assert!(!out.contains("CHAIN-SKILL-BODY"), "body must not be in list: {out}");
    let _ = std::fs::remove_dir_all(&node_dir);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn workspace_chain_topology_notice_matches_ts_format() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let normalized_ws = crate::host::resolve_path(&ws)
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase();
    std::fs::write(
        Path::new(&config_dir).join("model-config.json"),
        serde_json::json!({
            "workspaceChains": [{
                "id": "chain1",
                "name": "Chain One",
                "description": "Primary project chain",
                "primaryNodeId": "n1",
                "nodes": [
                    {
                        "id": "n1", "label": "Primary", "role": "primary",
                        "type": "local", "path": ws, "description": "Main workspace"
                    },
                    {
                        "id": "n2", "label": "Remote", "role": "worker",
                        "type": "ssh", "dependsOn": ["n1"],
                        "sshConfig": {"username": "dev", "host": "example.test", "port": 2222, "remoteCwd": "/srv/app"}
                    }
                ]
            }],
            "activeWorkspaceChainIds": { normalized_ws: "chain1" }
        })
        .to_string(),
    )
    .unwrap();
    let notice = crate::rune_natives::sa_workspace_chain_notice(&ws);
    assert!(notice.starts_with("\n\n# WORKSPACE CHAIN ACTIVE\n"), "{notice}");
    assert!(notice.contains("Chain: Chain One (chain1)"), "{notice}");
    assert!(notice.contains("Description: Primary project chain"), "{notice}");
    assert!(notice.contains("  - n1: Primary (primary) [ACTIVE] [PRIMARY]"), "{notice}");
    assert!(notice.contains("    Description: Main workspace"), "{notice}");
    assert!(notice.contains("  - n2: Remote (worker) "), "{notice}");
    assert!(notice.contains("    Type: ssh | Location: dev@example.test:2222/srv/app \u{2192} depends: [n1]"), "{notice}");
    assert!(notice.contains("- ACTIVE NODE: Primary (n1) \u{2014} type=local, role=primary"), "{notice}");
    assert!(notice.contains("- **Execution**: If targeting the ACTIVE node"), "{notice}");
    assert!(crate::rune_natives::sa_workspace_chain_notice("/no/such/workspace").is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn model_config_recovers_corrupt_and_missing_provider_fields() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let config_path = Path::new(&config_dir).join("model-config.json");
    let backup_path = Path::new(&config_dir).join("model-config.json.bak");
    std::fs::write(
        &backup_path,
        serde_json::json!({
            "providers": [{"id": "recovered", "apiKey": "secret-key"}],
            "settings": {"maxIterations": 7},
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(&config_path, "{broken-json").unwrap();
    let recovered = crate::misc_tools::load_model_config_json();
    assert_eq!(recovered["providers"][0]["id"], "recovered", "{recovered}");
    assert_eq!(recovered["providers"][0]["apiKey"], "secret-key");
    let corrupt: Vec<_> = std::fs::read_dir(&config_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().contains("model-config.json.corrupt-"))
        .collect();
    assert!(!corrupt.is_empty(), "corrupt config must be backed up");
    let backed_up = std::fs::read_to_string(&corrupt[0].path()).unwrap();
    assert_eq!(backed_up, "{broken-json");

    // Valid JSON with a missing providers field recovers provider credentials
    // from a backup while preserving the other parsed fields.
    std::fs::write(&config_path, r#"{"settings":{"maxIterations":9}}"#).unwrap();
    let recovered = crate::misc_tools::load_model_config_json();
    assert_eq!(recovered["settings"]["maxIterations"], 9, "{recovered}");
    assert_eq!(recovered["providers"][0]["id"], "recovered", "{recovered}");
    assert_eq!(recovered["providers"][0]["apiKey"], "secret-key");

    // All-empty provider keys restore by id from backup, and protocol-less
    // baseUrls are repaired (localhost -> http, others -> https) and persisted.
    std::fs::write(
        &backup_path,
        serde_json::json!({"providers": [{"id": "p1", "apiKey": "restored-key"}]})
            .to_string(),
    )
    .unwrap();
    std::fs::write(
        &config_path,
        serde_json::json!({
            "providers": [
                {"id": "p1", "apiKey": "", "baseUrl": "localhost:3000/v1"},
                {"id": "p2", "apiKey": "", "baseUrl": "ai.example/v1"},
                {"id": "p3", "apiKey": "", "baseUrl": "127.0.0.1:11434"}
            ]
        })
        .to_string(),
    )
    .unwrap();
    let repaired = crate::misc_tools::load_model_config_json();
    assert_eq!(repaired["providers"][0]["apiKey"], "restored-key", "{repaired}");
    assert_eq!(repaired["providers"][0]["baseUrl"], "http://localhost:3000/v1");
    assert_eq!(repaired["providers"][1]["baseUrl"], "https://ai.example/v1");
    assert_eq!(repaired["providers"][2]["baseUrl"], "http://127.0.0.1:11434");
    let persisted: Value =
        serde_json::from_str(&std::fs::read_to_string(&config_path).unwrap()).unwrap();
    assert_eq!(persisted["providers"][0]["apiKey"], "restored-key", "{persisted}");
    assert_eq!(persisted["providers"][1]["baseUrl"], "https://ai.example/v1");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn plugin_master_key_is_created_restored_and_refuses_bad_size() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let key_path = Path::new(&config_dir).join(".secret-key");
    let bak_path = Path::new(&config_dir).join(".secret-key.bak");
    let _ = std::fs::remove_file(&key_path);
    let _ = std::fs::remove_file(&bak_path);
    let first = crate::plugin_tools::pl_master_key().expect("fresh master key");
    assert_eq!(first.len(), 32);
    let raw = std::fs::read_to_string(&key_path).unwrap();
    let bak_raw = std::fs::read_to_string(&bak_path).unwrap();
    assert_eq!(raw, bak_raw);
    {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        assert_eq!(STANDARD.decode(raw.trim()).unwrap().len(), 32);
    }
    // Empty primary restores from backup.
    std::fs::write(&key_path, "").unwrap();
    assert_eq!(crate::plugin_tools::pl_master_key().unwrap(), first);
    // Corrupt primary with valid backup restores backup.
    std::fs::write(&key_path, "bad-key").unwrap();
    assert_eq!(crate::plugin_tools::pl_master_key().unwrap(), first);
    // Wrong-size primary and invalid backup -> refuse to overwrite.
    std::fs::write(&key_path, "bad-primary").unwrap();
    std::fs::write(&bak_path, "bad-bak").unwrap();
    assert!(crate::plugin_tools::pl_master_key().is_none());
    assert_eq!(std::fs::read_to_string(&key_path).unwrap(), "bad-primary");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn model_config_materializes_defaults_and_repairs_legacy_schema() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let config_path = Path::new(&config_dir).join("model-config.json");
    let _ = std::fs::remove_file(&config_path);
    let defaulted = crate::misc_tools::load_model_config_json();
    assert_eq!(defaulted["settings"]["timeContextEnabled"], true, "{defaulted}");
    assert_eq!(defaulted["presets"]["single"][0]["id"], "default-single", "{defaulted}");
    assert_eq!(defaulted["providers"][0]["id"], "default-anthropic", "{defaulted}");
    assert_eq!(defaulted["activePresetId"]["single"], "default-single", "{defaulted}");
    assert!(config_path.is_file(), "default config must be materialized");
    std::fs::write(
        &config_path,
        serde_json::json!({
            "providers": [{"id": "p1", "apiKey": "key1"}],
            "settings": {"maxIterations": 7},
            "presets": {
                "multi": [{
                    "id": "legacy",
                    "name": "Legacy Setup",
                    "models": {
                        "master": {"providerProfileId": "gone", "model": "legacy-model"}
                    }
                }]
            },
            "activePresetId": "legacy"
        })
        .to_string(),
    )
    .unwrap();
    let repaired = crate::misc_tools::load_model_config_json();
    assert!(repaired["presets"].get("multi").is_none(), "{repaired}");
    assert_eq!(repaired["presets"]["single"][0]["id"], "legacy", "{repaired}");
    assert_eq!(
        repaired["presets"]["single"][0]["models"]["superagent"]["providerProfileId"],
        "p1",
        "{repaired}"
    );
    assert_eq!(
        repaired["presets"]["single"][0]["models"]["superagent"]["model"],
        "legacy-model",
        "{repaired}"
    );
    assert_eq!(repaired["activePresetId"]["single"], "legacy", "{repaired}");
    assert_eq!(repaired["settings"]["maxIterations"], 7, "{repaired}");
    let persisted: Value =
        serde_json::from_str(&std::fs::read_to_string(&config_path).unwrap()).unwrap();
    assert!(persisted["presets"].get("multi").is_none(), "{persisted}");
    assert_eq!(persisted["activePresetId"]["single"], "legacy", "{persisted}");
    let _ = std::fs::remove_dir_all(&dir);
}

// â”€â”€â”€ U91/U94: team worker lifecycle and enforced task scope â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn subagent_concurrency_cap_blocks_fifth_running_worker() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _, _) = fixture();
    let req = team_lifecycle_request("sess_subagent_cap", ".");
    {
        let mut guard = state().lock().unwrap();
        for i in 0..4 {
            guard.sub_records.push(SubRecord {
                id: format!("sub_cap_{i}"),
                parent_session: "sess_subagent_cap".to_string(),
                type_name: "researcher".to_string(),
                role: "researcher".to_string(),
                status: "running".to_string(),
                result: None,
                inbox: Vec::new(),
                file_scope: Vec::new(),
                parent_subagent_id: None,
                abort_flag: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                last_activity_ms: std::sync::Arc::new(std::sync::atomic::AtomicI64::new(0)),
            });
        }
    }
    let (out, is_error) = crate::subagent_tools::execute_invoke_subagent(
        &req,
        &serde_json::json!({"typeName": "researcher", "prompt": "cap test"}),
    );
    assert!(is_error, "{out}");
    assert!(out.contains("too many concurrent subagents (max 4)"), "{out}");
    state().lock().unwrap().sub_records.clear();
    let _ = std::fs::remove_dir_all(&dir);
}

fn team_lifecycle_request(session_id: &str, workspace: &str) -> TurnRequest {
    TurnRequest {
        session_id: session_id.to_string(),
        workspace: workspace.to_string(),
        client_mode: "tline".to_string(),
        agent_profile: "single".to_string(),
        provider_base_url: "http://127.0.0.1:1/v1".to_string(),
        provider_api_key: String::new(),
        provider_model: "stub-model".to_string(),
        provider_type: "openai".to_string(),
        provider_error: String::new(),
        provider_headers: Vec::new(),
        system_prompt: String::new(),
        model_limit: 100_000,
        working_limit: 50_000,
        subagent: None,
    }
}

fn team_lifecycle_enable(config_dir: &str) {
    let cfg_path = format!("{config_dir}/model-config.json");
    let mut cfg: Value = serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
    cfg["settings"] = serde_json::json!({"teamCoordination": true});
    std::fs::write(&cfg_path, cfg.to_string()).unwrap();
}

fn team_lifecycle_team_id(conn: &Connection) -> String {
    conn.query_row(
        "SELECT id FROM teams ORDER BY created_at DESC LIMIT 1",
        [],
        |r| r.get::<_, String>(0),
    )
    .expect("team row")
}

#[test]
fn team_worker_assignment_and_enforced_scope() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    team_lifecycle_enable(&config_dir);
    let ws = dir.to_string_lossy().replace('\\', "/");
    let lead = team_lifecycle_request("sess_team_u91_assign", &ws);
    let (created, create_err) =
        crate::team_tools::execute_team_create(&lead, &serde_json::json!({"objective": "Ship U91"}));
    assert!(!create_err, "team create: {created}");
    let add = |title: &str, extra: Value| {
        let mut args = serde_json::json!({"action": "add", "title": title});
        if let Some(obj) = extra.as_object() {
            for (k, v) in obj {
                args[k] = v.clone();
            }
        }
        let (out, err) = crate::team_tools::execute_team_task(&lead, &args);
        assert!(!err, "add task: {out}");
    };
    add("t1 first", serde_json::json!({}));
    add("t2 depends", serde_json::json!({"dependsOn": ["t1"]}));
    add("t3 scoped", serde_json::json!({"fileScope": ["src/core"]}));
    add(
        "t4 nested scoped",
        serde_json::json!({"fileScope": ["src/core/host.rs"]}),
    );
    add("t5 free", serde_json::json!({}));

    let spawn = |task: Option<&str>, team: Option<&str>, agent: &str| {
        crate::team_tools::team_prepare_worker_spawn(&lead, team, task, agent, "coder", "coder")
    };
    // The oldest ready task goes to the first worker.
    let first = spawn(None, None, "sub_assign_1")
        .expect("spawn 1")
        .expect("binding 1");
    assert_eq!(first.task_id, "t1");
    assert!(
        first.snapshot.contains("# TEAM CONTEXT"),
        "snapshot: {}",
        first.snapshot
    );
    // t2 is dependency-blocked, so the next ready task is the scoped t3.
    let second = spawn(None, None, "sub_assign_2")
        .expect("spawn 2")
        .expect("binding 2");
    assert_eq!(second.task_id, "t3");
    assert_eq!(second.task_scope, vec!["src/core".to_string()]);
    // t4's scope overlaps the task t3 already holds, so t5 is taken next.
    let third = spawn(None, None, "sub_assign_3")
        .expect("spawn 3")
        .expect("binding 3");
    assert_eq!(third.task_id, "t5");

    let refusal = spawn(None, None, "sub_assign_4").expect_err("nothing claimable");
    assert!(refusal.contains("has no ready task"), "{refusal}");
    assert!(refusal.contains("blocked by t1"), "{refusal}");
    let named_blocked = spawn(Some("t2"), None, "sub_assign_5").expect_err("blocked task");
    assert!(
        named_blocked.contains("cannot claim task \"t2\""),
        "{named_blocked}"
    );
    assert!(named_blocked.contains("dependency"), "{named_blocked}");
    let named_busy = spawn(Some("t4"), None, "sub_assign_6").expect_err("scope conflict");
    assert!(named_busy.contains("scope_conflict"), "{named_busy}");
    let unknown_team = spawn(None, Some("team-missing"), "sub_assign_7").expect_err("unknown team");
    assert!(
        unknown_team.contains("not found for this workspace"),
        "{unknown_team}"
    );

    {
        let conn = crate::team_tools::open_team_db().expect("team db");
        // Claimed tasks belong to their worker instance ids.
        for (task, worker) in [("t1", "sub_assign_1"), ("t3", "sub_assign_2"), ("t5", "sub_assign_3")] {
            let (status, assignee): (String, Option<String>) = conn
                .query_row(
                    "SELECT status, assignee FROM team_tasks WHERE id = ?1",
                    rusqlite::params![task],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!(status, "claimed", "{task}");
            assert_eq!(assignee.as_deref(), Some(worker), "{task}");
        }
        // A refused spawn leaves no active member row behind.
        let active: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM team_members WHERE status IN ('active','idle')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(active, 4, "lead + three workers stay active");
        let refused_active: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM team_members WHERE agent_id LIKE 'sub_assign_%' AND status IN ('active','idle')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(refused_active, 3);
    }

    // U94: the claimed task's scope is what the tool executor enforces, even
    // though the spawn named no fileScope.
    let effective = crate::team_tools::narrow_file_scope(&[], &second.task_scope);
    assert_eq!(effective.scope, vec!["src/core".to_string()]);
    let mut worker = team_lifecycle_request("sess_team_u91_assign", &ws);
    worker.subagent = Some(SubContext {
        name: "coder".to_string(),
        role: "coder".to_string(),
        allowed_tools: Vec::new(),
        file_scope: effective.scope.clone(),
        instance_id: "sub_assign_2".to_string(),
        team_id: Some(second.team_id.clone()),
        abort_flag: None,
        last_activity_ms: None,
    });
    assert!(crate::policy::sub_scope_allows(
        &worker,
        &[format!("{ws}/src/core/team/teamAssignment.ts")]
    ));
    assert!(!crate::policy::sub_scope_allows(
        &worker,
        &[format!("{ws}/docs/plans/plan.md")]
    ));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn team_worker_settlement_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    team_lifecycle_enable(&config_dir);
    let ws = dir.to_string_lossy().replace('\\', "/");
    let lead = team_lifecycle_request("sess_team_u91_settle", &ws);
    let (created, create_err) =
        crate::team_tools::execute_team_create(&lead, &serde_json::json!({"objective": "Settle"}));
    assert!(!create_err, "team create: {created}");
    let add = |args: Value| {
        let (out, err) = crate::team_tools::execute_team_task(&lead, &args);
        assert!(!err, "add task: {out}");
    };
    add(serde_json::json!({"action": "add", "title": "review me", "acceptance": ["tests pass"]}));
    add(serde_json::json!({"action": "add", "title": "close me"}));
    add(serde_json::json!({"action": "add", "title": "fail me"}));

    let spawn = |agent: &str| {
        crate::team_tools::team_prepare_worker_spawn(&lead, None, None, agent, "coder", "coder")
            .expect("spawn")
            .expect("binding")
    };
    let review_binding = spawn("sub_settle_1");
    assert_eq!(review_binding.task_id, "t1");
    let done_binding = spawn("sub_settle_2");
    assert_eq!(done_binding.task_id, "t2");
    let failed_binding = spawn("sub_settle_3");
    assert_eq!(failed_binding.task_id, "t3");

    // A task with acceptance criteria enters review, never `done`, from the
    // worker that wrote it.
    crate::subagent_tools::finish_team_worker(
        &Some(review_binding),
        "sub_settle_1",
        Some("Implemented the join\n- Status: completed\n- Evidence: src/core/team/x.ts:10"),
        "completed",
        true,
    );
    crate::subagent_tools::finish_team_worker(
        &Some(done_binding),
        "sub_settle_2",
        Some("Shipped\n- Status: completed"),
        "completed",
        false,
    );
    crate::subagent_tools::finish_team_worker(
        &Some(failed_binding),
        "sub_settle_3",
        Some("Blocked on a missing table\n- Status: failed"),
        "failed",
        false,
    );

    {
        let conn = crate::team_tools::open_team_db().expect("team db");
        let read = |task: &str| -> (String, Option<String>, String, String) {
            conn.query_row(
                "SELECT status, assignee, evidence, blockers FROM team_tasks WHERE id = ?1",
                rusqlite::params![task],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap()
        };
        // Review keeps the evidence but `leaveTeam` releases the claim, exactly
        // like the TS store.
        let (status, _assignee, evidence, _blockers) = read("t1");
        assert_eq!(status, "pending");
        assert!(
            evidence.contains("Status: completed"),
            "evidence: {evidence}"
        );
        let (status, assignee, evidence, _) = read("t2");
        assert_eq!(status, "done");
        assert_eq!(assignee.as_deref(), Some("sub_settle_2"));
        assert!(evidence.contains("Shipped"), "evidence: {evidence}");
        let (status, assignee, _evidence, blockers) = read("t3");
        assert_eq!(status, "pending", "an attempt below the ceiling retries");
        assert!(assignee.is_none());
        assert!(blockers.contains("failed: Blocked"), "blockers: {blockers}");
        let active: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM team_members WHERE status IN ('active','idle')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(active, 1, "every worker left the board");
        let handoff: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM team_events WHERE kind = 'message'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(handoff, 1, "reportTo:'team' posts one handoff");
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn team_inbox_pump_delivers_unread_board_messages() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    team_lifecycle_enable(&config_dir);
    let ws = dir.to_string_lossy().replace('\\', "/");
    let lead = team_lifecycle_request("sess_team_u91_inbox", &ws);
    let (created, create_err) =
        crate::team_tools::execute_team_create(&lead, &serde_json::json!({"objective": "Inbox"}));
    assert!(!create_err, "team create: {created}");
    let conn = crate::team_tools::open_team_db().expect("team db");
    let team_id = team_lifecycle_team_id(&conn);
    drop(conn);

    let lead_id = crate::host::lead_agent_id_for_session("sess_team_u91_inbox");
    assert!(
        crate::team_tools::team_pump_inbox_once(&team_id, &lead_id, 5).is_none(),
        "an empty board has nothing to push"
    );
    let (posted, post_err) =
        crate::team_tools::execute_team_message(&lead, &serde_json::json!({"message": "hello board"}));
    assert!(!post_err, "post message: {posted}");
    let nudge = crate::team_tools::team_pump_inbox_once(&team_id, &lead_id, 5)
        .expect("unread broadcast must be pushed");
    assert!(nudge.contains("[TEAM_INBOX]"), "{nudge}");
    assert!(nudge.contains(&format!("{lead_id} (note): hello board")), "{nudge}");
    assert!(
        crate::team_tools::team_pump_inbox_once(&team_id, &lead_id, 5).is_none(),
        "the pump advances the inbox cursor"
    );
    let (posted, post_err) = crate::team_tools::execute_team_message(
        &lead,
        &serde_json::json!({"to": "another-member", "message": "private note"}),
    );
    assert!(!post_err, "post addressed message: {posted}");
    assert!(
        crate::team_tools::team_pump_inbox_once(&team_id, &lead_id, 5).is_none(),
        "messages addressed elsewhere are not delivered"
    );

    // The provider loop drains this queue between rounds, so the nudge reaches
    // the worker without a tool call.
    {
        let mut guard = state().lock().unwrap();
        guard.sub_records.push(SubRecord {
            id: "sub_inbox_probe".to_string(),
            parent_session: "sess_team_u91_inbox".to_string(),
            type_name: "coder".to_string(),
            role: "coder".to_string(),
            status: "running".to_string(),
            result: None,
            inbox: Vec::new(),
            file_scope: Vec::new(),
            parent_subagent_id: None,
            abort_flag: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            last_activity_ms: std::sync::Arc::new(std::sync::atomic::AtomicI64::new(0)),
        });
    }
    crate::subagent_tools::push_subagent_inbox("sub_inbox_probe", nudge.clone());
    assert_eq!(
        crate::subagent_tools::take_subagent_inbox("sub_inbox_probe"),
        vec![nudge]
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn team_file_scope_and_settlement_units() {
    use crate::team_tools::{narrow_file_scope, render_file_scope_block, team_classify_report_outcome};
    let none: Vec<String> = Vec::new();
    let task_scope = vec!["src/core".to_string()];
    let spawn_scope = vec!["src/core/team".to_string()];
    // task only â†’ the board contract is authoritative
    assert_eq!(narrow_file_scope(&none, &task_scope).scope, task_scope);
    // spawn only â†’ nothing on the board to honour
    assert_eq!(narrow_file_scope(&spawn_scope, &none).scope, spawn_scope);
    // spawn narrower than the task â†’ keep the explicit grant
    assert_eq!(
        narrow_file_scope(&spawn_scope, &task_scope).scope,
        spawn_scope
    );
    // spawn broader than the task â†’ narrow it to the task
    let broad = vec!["src".to_string()];
    let narrowed = narrow_file_scope(&broad, &task_scope);
    assert_eq!(narrowed.scope, task_scope);
    assert!(narrowed.narrowed);
    assert_eq!(narrowed.dropped, broad);
    // disjoint â†’ never widen the parent grant, so the explicit scope wins
    let disjoint = narrow_file_scope(&["docs".to_string()], &task_scope);
    assert_eq!(disjoint.scope, vec!["docs".to_string()]);
    assert!(!disjoint.narrowed);
    // glob roots and duplicate/backslash normalization
    assert_eq!(
        narrow_file_scope(&["src/**".to_string()], &task_scope).scope,
        task_scope
    );
    let messy = vec!["src\\core\\".to_string(), "src/core".to_string(), "  ".to_string()];
    assert_eq!(
        crate::team_tools::team_normalize_scope_entries(&messy),
        task_scope
    );

    let block = render_file_scope_block(&task_scope, true);
    assert!(block.contains("## FILE SCOPE (Enforced)"), "{block}");
    assert!(block.contains("  - src/core"), "{block}");
    assert!(block.contains("board task you claimed"), "{block}");
    assert!(render_file_scope_block(&none, false).is_empty());
    assert!(render_file_scope_block(&task_scope, false).contains("delegation request"));

    // A completion claim without a Status line is unverified, never success.
    assert_eq!(team_classify_report_outcome(""), "unverified");
    assert_eq!(team_classify_report_outcome("did things"), "unverified");
    assert_eq!(team_classify_report_outcome("Status: completed"), "completed");
    assert_eq!(team_classify_report_outcome("- **Status:** completed"), "completed");
    assert_eq!(team_classify_report_outcome("Status: succeeded"), "completed");
    assert_eq!(team_classify_report_outcome("Status: blocked"), "blocked");
    assert_eq!(team_classify_report_outcome("Status: partial"), "partial");
    assert_eq!(team_classify_report_outcome("Status: failed"), "failed");
    assert_eq!(
        team_classify_report_outcome("Verification: false\nStatus: completed"),
        "failed"
    );
}

#[test]
fn team_legacy_status_check_migrates_and_pause_resume_work() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    team_lifecycle_enable(&config_dir);
    let db_path = format!("{config_dir}/teams.db");
    {
        // Legacy TS schema: no workspace/session columns, CHECK without 'paused'.
        let legacy = Connection::open(&db_path).unwrap();
        legacy
            .execute_batch(
                r#"CREATE TABLE teams (
  id         TEXT PRIMARY KEY,
  goal_json  TEXT NOT NULL,
  revision   INTEGER NOT NULL DEFAULT 1,
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO teams (id, goal_json, revision, status, created_by, created_at, updated_at)
VALUES ('team-legacy', '{"objective":"legacy board","acceptance":[],"nonGoals":[],"constraints":[]}', 1, 'open', 'sess_legacy', 111, 222);"#,
            )
            .unwrap();
    }

    // Opening a legacy board must migrate it: previously the schema batch
    // failed on idx_teams_workspace (column not yet added) and pause/resume
    // silently missed because the old CHECK rejected 'paused'.
    let conn = crate::team_tools::open_team_db().expect("legacy teams.db must migrate");
    let sql: String = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'teams'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(sql.contains("'paused'"), "legacy CHECK was not rebuilt: {sql}");
    let (status, goal): (String, String) = conn
        .query_row(
            "SELECT status, goal_json FROM teams WHERE id = 'team-legacy'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(status, "open");
    assert!(goal.contains("legacy board"), "row not preserved: {goal}");
    drop(conn);

    let ws = dir.to_string_lossy().replace('\\', "/");
    let lead = team_lifecycle_request("sess_team_u93_legacy", &ws);
    let (paused, pause_err) =
        crate::team_tools::execute_team_pause(&lead, &serde_json::json!({"teamId": "team-legacy"}));
    assert!(!pause_err, "pause on migrated legacy board: {paused}");
    assert!(paused.contains("Team team-legacy paused"), "{paused}");
    {
        let check = Connection::open(&db_path).unwrap();
        let status: String = check
            .query_row(
                "SELECT status FROM teams WHERE id = 'team-legacy'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(status, "paused", "the paused transition must persist");
    }

    let (resumed, resume_err) = crate::team_tools::execute_team_resume(
        &lead,
        &serde_json::json!({"teamId": "team-legacy"}),
    );
    assert!(!resume_err, "resume on migrated legacy board: {resumed}");
    assert!(resumed.contains("Team team-legacy resumed"), "{resumed}");
    {
        let check = Connection::open(&db_path).unwrap();
        let status: String = check
            .query_row(
                "SELECT status FROM teams WHERE id = 'team-legacy'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(status, "open", "the resume transition must persist");
        let scratch: i64 = check
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'teams_new'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(scratch, 0, "migration scratch table must not survive");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn initial_prompt_dispatches_a_turn() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let sid = "sess_initial_prompt_29".to_string();
    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let init = dispatch(
        &mut engine,
        post(
            "/api/init",
            serde_json::json!({
                "workspace": ws,
                "sessionId": sid,
                "initialPrompt": "INITIAL-MARKER-29",
            }),
        ),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let events = collect_events(&rx, 30, |e| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    });
    assert!(
        events.iter().any(|e| event_type(e) == "chat_turn_status"),
        "initial prompt did not dispatch a completed turn"
    );
    let requests = captured.lock().unwrap().join("\n---\n");
    assert!(
        requests.contains("INITIAL-MARKER-29"),
        "initialPrompt was not sent to the provider"
    );
    unsubscribe_events(sub_id);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn sqlite_busy_timeout_waits_for_a_writer_and_wal_is_enabled() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let db_path = format!("{config_dir}/history.db");
    let hold = Connection::open(&db_path).unwrap();
    let mode: String = hold
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .unwrap();
    assert_eq!(mode.to_lowercase(), "wal");
    hold.execute_batch("BEGIN IMMEDIATE").unwrap();

    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    let writer = std::thread::spawn(move || {
        let conn = crate::rune_natives::open_rw().unwrap();
        ready_tx.send(()).unwrap();
        let started = std::time::Instant::now();
        let result = conn
            .execute(
                "INSERT INTO workspaces (id,path,is_trusted) VALUES ('busy1','D:/busy-workspace',1)",
                [],
            )
            .map(|_| ())
            .map_err(|e| e.to_string());
        (result, started.elapsed())
    });
    ready_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("writer did not start");
    std::thread::sleep(std::time::Duration::from_millis(100));
    hold.execute_batch("COMMIT").unwrap();
    let (result, elapsed) = writer.join().unwrap();
    assert!(result.is_ok(), "writer should wait then succeed: {result:?}");
    assert!(
        elapsed >= std::time::Duration::from_millis(80),
        "writer should have waited for the lock, elapsed={elapsed:?}"
    );
    let count: i64 = hold
        .query_row("SELECT COUNT(*) FROM workspaces WHERE id='busy1'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 1);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn empty_project_rule_file_shadows_later_scoped_candidate() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::create_dir_all(dir.join(".agents")).unwrap();
    std::fs::write(dir.join(".agents").join("AGENTS.md"), "").unwrap();
    assert!(
        crate::rune_natives::sa_file_exists(&format!("{ws}/.agents/AGENTS.md")),
        "the empty first candidate must exist for the test"
    );
    let cwd_root = dir.join("cwd-root");
    std::fs::create_dir_all(cwd_root.join(".agents")).unwrap();
    std::fs::write(
        cwd_root.join(".agents").join("AGENTS.md"),
        "LATER-SCOPED-MARKER\n",
    )
    .unwrap();
    let previous_cwd = std::env::current_dir().unwrap();
    std::env::set_current_dir(&cwd_root).unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let chat = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "hello there",
                "sessionId": sid,
                "clientMessageId": "u40-turn-001",
            }),
        ),
    );
    assert_eq!(chat["status"], 200, "chat: {chat}");
    let _events = collect_events(&rx, 30, |e| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    });
    unsubscribe_events(sub_id);
    std::env::set_current_dir(previous_cwd).unwrap();

    let requests = captured.lock().unwrap().clone();
    let main_req = requests.last().expect("main completion request captured");
    let main_body_text = main_req.split("\r\n\r\n").nth(1).unwrap_or("");
    assert!(main_body_text.contains("PROJECT-SCOPED RULES (.agents/AGENTS.md):"));
    assert!(
        !main_body_text
            .contains("PROJECT-SCOPED RULES (.agents/AGENTS.md):\\nLATER-SCOPED-MARKER"),
        "empty first existing project-rule file must shadow later scoped candidates"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Regression: a cooperative abort must land while the provider stream is open.
///
/// The TUI "Insert" action (and Esc/Ctrl+C / `/steer`) POSTs `/api/abort`, which
/// only sets a per-session flag. If `provider_http` never checks that flag while
/// it is blocked on the SSE body, the abort is ignored until the model finishes
/// its whole answer with no tool calls, so "Insert" degrades into "Queue".
#[test]
fn provider_stream_honors_cooperative_abort() {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::time::{Duration, Instant};

    let listener = TcpListener::bind("127.0.0.1:0").expect("bind stub provider");
    let port = listener.local_addr().expect("stub addr").port();
    let _server = std::thread::spawn(move || {
        let Ok((mut sock, _)) = listener.accept() else {
            return;
        };
        let mut header_buf = [0u8; 8192];
        let mut seen = String::new();
        loop {
            match sock.read(&mut header_buf) {
                Ok(0) => break,
                Ok(n) => {
                    seen.push_str(&String::from_utf8_lossy(&header_buf[..n]));
                    if seen.contains("\r\n\r\n") {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = sock.write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
        );
        // ~2.5s of streamed text: far longer than the abort deadline below.
        for i in 0..25 {
            let chunk =
                format!("data: {{\"choices\":[{{\"delta\":{{\"content\":\"t{i}\"}}}}]}}\n\n");
            if sock.write_all(chunk.as_bytes()).is_err() {
                return;
            }
            let _ = sock.flush();
            std::thread::sleep(Duration::from_millis(100));
        }
        let _ = sock.write_all(b"data: [DONE]\n\n");
    });

    let session = "sess_abort_mid_stream_test";
    clear_session_abort(session);
    let aborter = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(300));
        request_session_abort(session);
    });

    let req = TurnRequest {
        session_id: session.to_string(),
        workspace: ".".to_string(),
        client_mode: "tline".to_string(),
        agent_profile: "single".to_string(),
        provider_base_url: format!("http://127.0.0.1:{port}/v1"),
        provider_api_key: String::new(),
        provider_model: "stub-model".to_string(),
        provider_type: "openai".to_string(),
        provider_error: String::new(),
        provider_headers: Vec::new(),
        system_prompt: String::new(),
        model_limit: 0,
        working_limit: 0,
        subagent: None,
    };

    let started = Instant::now();
    let mut streamed = 0usize;
    let outcome =
        crate::provider::provider_http(&req, "{}", true, &mut |_kind, _delta| streamed += 1);
    let elapsed = started.elapsed();
    let _ = aborter.join();
    clear_session_abort(session);

    assert_eq!(
        outcome.err().as_deref(),
        Some("__ABORTED__"),
        "the provider stream must end with the cooperative abort error"
    );
    assert!(
        streamed > 0,
        "some text has to stream before the abort lands"
    );
    assert!(
        elapsed < Duration::from_millis(1500),
        "abort must not wait for the whole provider stream (elapsed {elapsed:?})"
    );
}

#[test]
fn cdp_debug_capture_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let cdp_port: u16 = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let stub_source = r##"const port = Number(process.env.CDP_PORT || 19222);
const targets = [{ id: "t1", type: "page", title: "Stub Title", url: "http://stub-r52/", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/t1` }];
Bun.serve({
  port,
  fetch(req, server) {
const url = new URL(req.url);
if (url.pathname === "/json/list") return Response.json(targets);
if (url.pathname === "/json/version") return Response.json({ Browser: "StubChrome/1.0", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/stub` });
if (server.upgrade(req)) return undefined;
return new Response("no", { status: 404 });
  },
  websocket: {
message(ws, msg) {
  let m;
  try { m = JSON.parse(String(msg)); } catch { return; }
  const p = m.params || {};
  if (m.method === "Runtime.evaluate" && String(p.expression || "").includes("slice52-marker")) {
    ws.send(JSON.stringify({ method: "Runtime.consoleAPICalled", params: { type: "log", args: [{ type: "string", value: "slice52-marker" }], executionContextId: 7 } }));
  }
  ws.send(JSON.stringify({ id: m.id, result: {} }));
},
  },
});
"##;
    let stub_path = dir.join("cdp-dbg-stub.mjs");
    std::fs::write(&stub_path, stub_source).unwrap();
    let mut cdp_child = std::process::Command::new("bun")
        .arg(&stub_path)
        .env("CDP_PORT", cdp_port.to_string())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn bun cdp stub");
    let mut ready = false;
    for _ in 0..50 {
        if std::net::TcpStream::connect(("127.0.0.1", cdp_port)).is_ok() {
            ready = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(ready, "cdp stub did not start on port {cdp_port}");
    std::env::set_var("SUPERAGENT_CDP_PORT", cdp_port.to_string());

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    let out_start = run_turn(&mut engine, "start the debug capture please", "dbgflow-001");
    assert!(out_start.contains("dbg-start-ok"), "assembled: {out_start}");
    let _ = run_turn(
        &mut engine,
        "evaluate the marker log please",
        "dbgflow-002",
    );
    assert!(
        run_turn(&mut engine, "read the debug capture please", "dbgflow-003")
            .contains("dbg-read-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(reqs.contains("retained event(s), capture active"), "read header missing");
        assert!(reqs.contains("slice52-marker"), "console value missing");
    }
    assert!(
        run_turn(&mut engine, "stop the debug capture please", "dbgflow-004")
            .contains("dbg-stop-ok")
    );
    assert!(
        run_turn(&mut engine, "clear the debug capture please", "dbgflow-005")
            .contains("dbg-clear-ok")
    );
    std::env::remove_var("SUPERAGENT_CDP_PORT");
    unsubscribe_events(sub_id);
    let _ = cdp_child.kill();
    let _ = cdp_child.wait();

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cdp_frame_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let cdp_port: u16 = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let stub_source = r##"const port = Number(process.env.CDP_PORT || 19222);
const targets = [{ id: "t1", type: "page", title: "Stub Title", url: "http://stub-r53/", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/t1` }];
const frameTree = { frame: { id: "MAIN53", url: "http://stub-r53/" }, childFrames: [{ frame: { id: "CHILD52", url: "http://child52/" } }] };
Bun.serve({
  port,
  fetch(req, server) {
const url = new URL(req.url);
if (url.pathname === "/json/list") return Response.json(targets);
if (url.pathname === "/json/version") return Response.json({ Browser: "StubChrome/1.0", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/stub` });
if (server.upgrade(req)) return undefined;
return new Response("no", { status: 404 });
  },
  websocket: {
message(ws, msg) {
  let m;
  try { m = JSON.parse(String(msg)); } catch { return; }
  const p = m.params || {};
  const reply = (result) => ws.send(JSON.stringify({ id: m.id, result }));
  const evalValue = (value) => reply({ result: { type: "object", value } });
  switch (m.method) {
    case "Page.getFrameTree": reply({ frameTree }); break;
    case "Target.getTargets": reply({ targetInfos: [] }); break;
    case "Page.createIsolatedWorld": reply({ executionContextId: 42 }); break;
    case "Runtime.evaluate": {
      const e = String(p.expression || "");
      if (e.includes("FRAME_CLICK_DISPATCHED")) evalValue({ ok: true, code: "FRAME_CLICK_DISPATCHED", tag: "button" });
      else if (e.includes("__superagent_target_highlight__legacy")) evalValue({ ok: true, tag: "button", rect: { x: 10, y: 20, width: 80, height: 24 } });
      else if (e.includes("location.origin")) evalValue({ title: "Child52", text: "FRAME52 TEXT", frameId: "http://child52" });
      else if (e.includes("scrollBy")) evalValue({ before: { x: 0, y: 0 }, after: { x: 0, y: 120 } });
      else if (e.includes("HTMLInputElement.prototype")) evalValue({ ok: true, length: 5 });
      else if (e.includes("querySelectorAll('button,a,input,textarea,select")) evalValue([{ index: 0, tag: "button", type: "", label: "Kid52", disabled: false }]);
      else evalValue({});
      break;
    }
    default: reply({});
  }
},
  },
});
"##;
    let stub_path = dir.join("cdp-frame-stub.mjs");
    std::fs::write(&stub_path, stub_source).unwrap();
    let mut cdp_child = std::process::Command::new("bun")
        .arg(&stub_path)
        .env("CDP_PORT", cdp_port.to_string())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn bun cdp stub");
    let mut ready = false;
    for _ in 0..50 {
        if std::net::TcpStream::connect(("127.0.0.1", cdp_port)).is_ok() {
            ready = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(ready, "cdp stub did not start on port {cdp_port}");
    std::env::set_var("SUPERAGENT_CDP_PORT", cdp_port.to_string());

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    let out_frames = run_turn(
        &mut engine,
        "inspect the qualified frames please",
        "frameflow-001",
    );
    assert!(out_frames.contains("frames-ok"), "assembled: {out_frames}");
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(reqs.contains("CHILD52"), "child frame missing");
        assert!(reqs.contains("http://child52"), "child origin missing");
    }
    assert!(
        run_turn(&mut engine, "read the child frame please", "frameflow-002")
            .contains("frame-read-ok")
    );
    assert!(
        run_turn(&mut engine, "highlight in the child frame please", "frameflow-003")
            .contains("frame-hl-ok")
    );
    assert!(
        run_turn(&mut engine, "click in the child frame please", "frameflow-004")
            .contains("frame-click-ok")
    );
    assert!(
        run_turn(&mut engine, "snapshot the child frame please", "frameflow-005")
            .contains("frame-snap-ok")
    );
    assert!(
        run_turn(&mut engine, "scroll the child frame please", "frameflow-006")
            .contains("frame-scroll-ok")
    );
    assert!(
        run_turn(&mut engine, "type in the child frame please", "frameflow-007")
            .contains("frame-type-ok")
    );
    std::env::remove_var("SUPERAGENT_CDP_PORT");
    unsubscribe_events(sub_id);
    let _ = cdp_child.kill();
    let _ = cdp_child.wait();

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn bg_remote_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    // Seed a live background process directly into the slice store.
    let log_path = dir.join("bg55.log");
    std::fs::write(&log_path, "hello-bg55\n").unwrap();
    let log_str = log_path.to_string_lossy().replace('\\', "/");
    let ping_cmd = if cfg!(windows) { "ping" } else { "sleep" };
    let ping_args: Vec<&str> = if cfg!(windows) {
        vec!["-n", "30", "127.0.0.1"]
    } else {
        vec!["30"]
    };
    let log_file = std::fs::OpenOptions::new()
        .append(true)
        .open(&log_path)
        .unwrap();
    let child = hidden_command(ping_cmd)
        .args(&ping_args)
        .current_dir(&dir)
        .stdin(std::process::Stdio::null())
        .stdout(log_file)
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn seeded bg process");
    let pid = child.id();
    {
        let mut guard = state().lock().unwrap();
        guard.background.push(BgProc {
            id: "bg55".to_string(),
            session_id: "seed55".to_string(),
            pid,
            command: "ping -n 30 127.0.0.1".to_string(),
            cwd: ws.clone(),
            log_path: log_str.clone(),
            child: Some(child),
            stdin: None,
            exit_code: None,
            has_exited: false,
            on_exit: None,
            restart_attempts: 0,
        });
    }

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "view the background processes please", "bgflow55-001")
            .contains("bg-list55-ok")
    );
    let out_view = run_turn(
        &mut engine,
        "view the seeded background process please",
        "bgflow55-002",
    );
    assert!(out_view.contains("bg-view55-ok"), "assembled: {out_view}");
    assert!(
        run_turn(&mut engine, "kill the seeded background process please", "bgflow55-003")
            .contains("bg-kill-ok")
    );
    {
        let guard = state().lock().unwrap();
        assert!(
            !guard.background.iter().any(|b| b.id == "bg55"),
            "bg55 must be removed after kill"
        );
    }
    assert!(
        run_turn(&mut engine, "kill a missing background process please", "bgflow55-004")
            .contains("bg-kill-none-ok")
    );
    assert!(
        run_turn(&mut engine, "get the remote service status please", "bgflow55-005")
            .contains("remote-status-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(reqs.contains("Muse Tunnel"), "tunnel section missing");
        assert!(reqs.contains("Gateway Telegram: DISABLED"), "telegram section missing");
    }
    assert!(
        run_turn(&mut engine, "check muse chat readiness please", "bgflow55-006")
            .contains("muse-ready-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(reqs.contains("nextSteps"), "nextSteps missing");
        assert!(reqs.contains("Start the Muse watcher"), "hint missing");
    }
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn plugin_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    let out_scaffold = run_turn(&mut engine, "scaffold the wp plugin please", "plflow-001");
    assert!(out_scaffold.contains("pl-scaffold-ok"), "assembled: {out_scaffold}");
    {
        let staged = dir.join("plugins/.staging/wp-cli55");
        assert!(staged.join("plugin.json").is_file(), "scaffold manifest missing");
        assert!(staged.join("index.js").is_file(), "scaffold entry missing");
        assert!(
            staged.join(".provenance.json").is_file(),
            "provenance record missing"
        );
    }
    assert!(
        run_turn(&mut engine, "validate the wp plugin please", "plflow-002")
            .contains("pl-validate-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(reqs.contains("wp_cli55_run"), "tool contribution missing");
        assert!(reqs.contains("ok\\\": true"), "validate must pass");
    }
    let out_test = run_turn(&mut engine, "test the wp plugin please", "plflow-003");
    assert!(out_test.contains("pl-test-ok"), "assembled: {out_test}");
    assert!(
        run_turn(&mut engine, "diff the wp plugin please", "plflow-004")
            .contains("pl-diff-ok")
    );
    let out_enable = run_turn(&mut engine, "enable the wp plugin please", "plflow-005");
    assert!(out_enable.contains("pl-enable-ok"), "assembled: {out_enable}");
    {
        assert!(
            dir.join("plugins/wp-cli55/plugin.json").is_file(),
            "promoted manifest missing"
        );
        assert!(
            !dir.join("plugins/.staging/wp-cli55").exists(),
            "staging dir must be moved"
        );
        let active_text =
            std::fs::read_to_string(dir.join("plugins/.active.json")).unwrap_or_default();
        assert!(active_text.contains("wp-cli55"), "active marker missing id");
        assert!(
            crate::plugin_host::find_tool(&ws, "wp_cli55_run").is_some(),
            "plugin_enable must hot-load the tool for the same session"
        );
    }
    assert!(
        run_turn(&mut engine, "validate the installed wp plugin please", "plflow-006")
            .contains("pl-validate2-ok")
    );
    assert!(
        run_turn(&mut engine, "scaffold the wp plugin again please", "plflow-007")
            .contains("pl-dup-ok")
    );
    let enable_requests = captured.lock().unwrap().join("\n---REQ---\n");
    assert!(
        enable_requests.contains("reloaded\\\": true"),
        "plugin_enable payload must report that the runtime reloaded"
    );
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

/// P2â€“P5 of the plugin runtime design: an armed plugin contributes a callable
/// tool, a veto-capable event hook, and a prompt slot, and disabling it removes
/// the tool again.
#[test]
fn plugin_runtime_host_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let runtime = cli_test_bun();
    let plugin = dir.join("plugins").join("demo");
    std::fs::create_dir_all(plugin.join("prompts")).unwrap();

    let manifest = serde_json::json!({
        "$schema": "superagent.plugin/2",
        "id": "demo",
        "name": "Demo",
        "version": "0.1.0",
        "description": "Plugin runtime fixture",
        "kind": ["tool", "command", "event", "prompt"],
        "engine": {"superagent": ">=1.14.0", "runtime": "bun", "entry": "index.js"},
        "permissions": {
            "fs": {"read": [], "write": []},
            "net": false,
            "exec": [{"bin": runtime}],
            "env": {"read": []}
        },
        "contributes": {
            "tools": [{
                "name": "demo_run",
                "description": "Echo the contribution id",
                "parameters": {"type": "object", "properties": {}},
                "tier": "primary",
                "risk": "read",
                "run": {"exec": format!("\"{runtime}\" index.js")}
            }],
            "events": [{
                "event": "pre_tool",
                "onTools": ["run_command"],
                "canDeny": true,
                "run": {"exec": format!("\"{runtime}\" deny.js")}
            }],
            "commands": [{
                "name": "demo",
                "aliases": ["dm"],
                "description": "Run the demo command",
                "run": {"exec": format!("\"{runtime}\" index.js")}
            }],
            "prompts": [{
                "id": "demo.guidance",
                "slot": "task.guidance",
                "when": {"regex": "demo"},
                "path": "prompts/guidance.md",
                "priority": 10,
                "budgetTokens": 100
            }]
        }
    });
    std::fs::write(
        plugin.join("plugin.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
    std::fs::write(
        plugin.join("index.js"),
        "let buf = \"\";\nprocess.stdin.on(\"data\", (c) => buf += c);\nprocess.stdin.on(\"end\", () => {\n  const req = JSON.parse(buf || \"{}\");\n  const id = req.contribution ? req.contribution.id : \"legacy\";\n  process.stdout.write(\"DEMO-TOOL:\" + id);\n});\n",
    )
    .unwrap();
    std::fs::write(
        plugin.join("deny.js"),
        "process.stdin.on(\"data\", () => {});\nprocess.stdin.on(\"end\", () => process.stdout.write(JSON.stringify({decision: \"deny\", reason: \"blocked by demo\"})));\n",
    )
    .unwrap();
    std::fs::write(plugin.join("prompts").join("guidance.md"), "DEMO GUIDANCE LINE\n").unwrap();

    crate::plugin_host::invalidate();
    let registry = crate::plugin_host::loaded(&ws);
    assert!(
        registry.tools.iter().any(|t| t.tool.name == "demo_run"),
        "armed plugin tool must register: {:?}",
        registry.diagnostics
    );
    assert!(
        crate::plugin_host::tool_schemas(&ws, false)
            .iter()
            .any(|s| s.pointer("/function/name").and_then(|v| v.as_str()) == Some("demo_run")),
        "tool schema must reach the provider catalog"
    );

    let req = TurnRequest {
        session_id: "plugin-runtime-session".to_string(),
        workspace: ws.clone(),
        client_mode: "tline".to_string(),
        agent_profile: "single".to_string(),
        provider_base_url: String::new(),
        provider_api_key: String::new(),
        provider_model: String::new(),
        provider_type: String::new(),
        provider_error: String::new(),
        provider_headers: Vec::new(),
        system_prompt: String::new(),
        model_limit: 0,
        working_limit: 0,
        subagent: None,
    };
    let (output, is_error) = crate::plugin_host::execute_tool(&req, "demo_run", &serde_json::json!({}))
        .expect("plugin tool must execute");
    assert!(!is_error, "plugin tool failed: {output}");
    assert!(output.contains("DEMO-TOOL:demo_run"), "stdout: {output}");

    let denial = crate::plugin_host::run_event_decision(
        &ws,
        "pre_tool",
        &serde_json::json!({"toolName": "run_command", "args": {}}),
    )
    .expect("veto hook must answer");
    assert!(denial.denied, "canDeny hook must deny");
    assert_eq!(denial.reason.as_deref(), Some("blocked by demo"));
    assert!(
        crate::plugin_host::run_event_decision(
            &ws,
            "pre_tool",
            &serde_json::json!({"toolName": "read_file", "args": {}}),
        )
        .is_none(),
        "onTools must narrow the hook"
    );

    let (command_output, command_error) = crate::plugin_host::run_command(&ws, "demo", "hello")
        .expect("plugin command must be routed");
    assert!(!command_error, "command failed: {command_output}");
    assert!(
        command_output.contains("DEMO-TOOL:demo"),
        "command output: {command_output}"
    );
    assert!(
        crate::plugin_host::run_command(&ws, "dm", "").is_some(),
        "aliases must resolve"
    );
    assert!(
        crate::plugin_host::run_command(&ws, "unknown-cmd", "").is_none(),
        "an unknown command must not be claimed by the plugin host"
    );

    let matching = crate::plugin_host::prompt_block(&ws, "please demo this");
    assert!(matching.contains("[plugin:demo/demo.guidance]"), "block: {matching}");
    assert!(matching.contains("DEMO GUIDANCE LINE"), "block: {matching}");
    assert!(
        crate::plugin_host::prompt_block(&ws, "unrelated request").is_empty(),
        "when.regex must gate the slot"
    );

    // Disabling persists through model-config.json activeHooks (canonical home).
    let mut config = load_model_config_json();
    if !config.is_object() {
        config = serde_json::json!({});
    }
    config["activeHooks"] = serde_json::json!({ ws.clone(): [] });
    std::fs::write(
        format!("{config_dir}/model-config.json"),
        serde_json::to_string_pretty(&config).unwrap(),
    )
    .unwrap();
    crate::plugin_host::invalidate();
    assert!(
        crate::plugin_host::find_tool(&ws, "demo_run").is_none(),
        "a deactivated plugin must not expose tools"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

/// P3: an `run.import` contribution runs in the JavaScript sidecar and keeps
/// module state (`activate` once, `handle` per call).
#[test]
fn plugin_sidecar_import_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    {
        let mut config = load_model_config_json();
        if !config.is_object() {
            config = serde_json::json!({});
        }
        // `run.import` is a runtime surface, so a project-scope plugin needs the
        // explicit operator grant (unchanged trust policy).
        config["plugins"] = serde_json::json!({"trust": {"importer": "user"}});
        config["activeHooks"] = serde_json::json!({ ws.clone(): ["importer"] });
        std::fs::write(
            format!("{config_dir}/model-config.json"),
            serde_json::to_string_pretty(&config).unwrap(),
        )
        .unwrap();
    }
    let plugin = dir.join("plugins").join("importer");
    std::fs::create_dir_all(&plugin).unwrap();
    let manifest = serde_json::json!({
        "$schema": "superagent.plugin/2",
        "id": "importer",
        "name": "Importer",
        "version": "0.1.0",
        "description": "Sidecar fixture",
        "kind": ["tool"],
        "engine": {"superagent": ">=1.14.0", "runtime": "bun", "entry": "index.js"},
        "permissions": {"fs": {"read": [], "write": []}, "net": false, "exec": [], "env": {"read": []}},
        "contributes": {
            "tools": [{
                "name": "importer_run",
                "description": "Report state kept across calls",
                "parameters": {"type": "object", "properties": {}},
                "tier": "primary",
                "risk": "read",
                "run": {"import": "handle", "timeoutMs": 20000}
            }]
        }
    });
    std::fs::write(
        plugin.join("plugin.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
    std::fs::write(
        plugin.join("index.js"),
        "let activations = 0;\nexport function activate() { activations += 1; }\nexport function handle(envelope) {\n  return \"IMPORT-OK:\" + envelope.contribution.id + \":activations=\" + activations;\n}\n",
    )
    .unwrap();

    crate::plugin_host::invalidate();
    let registry = crate::plugin_host::loaded(&ws);
    assert!(
        registry.tools.iter().any(|t| t.tool.name == "importer_run"),
        "import plugin must arm after the operator grant: {:?}",
        registry.diagnostics
    );

    let req = TurnRequest {
        session_id: "plugin-sidecar-session".to_string(),
        workspace: ws.clone(),
        client_mode: "tline".to_string(),
        agent_profile: "single".to_string(),
        provider_base_url: String::new(),
        provider_api_key: String::new(),
        provider_model: String::new(),
        provider_type: String::new(),
        provider_error: String::new(),
        provider_headers: Vec::new(),
        system_prompt: String::new(),
        model_limit: 0,
        working_limit: 0,
        subagent: None,
    };
    let (first, is_error) = crate::plugin_host::execute_tool(&req, "importer_run", &serde_json::json!({}))
        .expect("sidecar tool must execute");
    assert!(!is_error, "sidecar call failed: {first}");
    assert!(first.contains("IMPORT-OK:importer_run:activations=1"), "first: {first}");
    let (second, is_error) = crate::plugin_host::execute_tool(&req, "importer_run", &serde_json::json!({}))
        .expect("sidecar tool must execute twice");
    assert!(!is_error, "second sidecar call failed: {second}");
    assert!(
        second.contains("activations=1"),
        "the module must stay loaded between calls: {second}"
    );

    crate::plugin_sidecar::shutdown();
    let _ = std::fs::remove_dir_all(&dir);
}

/// P6: providers, channels, HTTP routes and UI panels register from one manifest
/// and each is reachable through its owning domain.
#[test]
fn plugin_surfaces_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let plugin = dir.join("plugins").join("surfaces");
    std::fs::create_dir_all(&plugin).unwrap();
    let manifest = serde_json::json!({
        "$schema": "superagent.plugin/2",
        "id": "surfaces",
        "name": "Surfaces",
        "version": "0.1.0",
        "description": "P6 surface fixture",
        "kind": ["provider", "channel", "http", "ui"],
        "engine": {"superagent": ">=1.14.0", "runtime": "bun", "entry": "index.js"},
        "permissions": {"fs": {"read": [], "write": []}, "net": true, "exec": [], "env": {"read": []}},
        "contributes": {
            "providers": [{
                "id": "plugprov",
                "label": "Plugin Provider",
                "baseUrl": "https://plug.example/v1",
                "envKeys": ["PLUG_KEY"],
                "headers": {"X-Plugin": "1"}
            }],
            "channels": [{
                "id": "plugchan",
                "label": "Plugin Channel",
                "allowAll": false,
                "allowedUserIds": ["u1"],
                "run": {"import": "onChannel"}
            }],
            "http": [
                {"id": "op", "method": "GET", "path": "status", "auth": "operator",
                 "run": {"import": "onStatus"}},
                {"id": "hook", "method": "POST", "path": "hook", "auth": "public",
                 "verify": "core", "maxBodyBytes": 4096, "run": {"import": "onHook"}}
            ],
            "ui": [{"id": "panel", "slot": "settings", "title": "Surfaces",
                    "view": {"kind": "list", "items": [{"label": "Ready"}]}}]
        }
    });
    std::fs::write(
        plugin.join("plugin.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
    std::fs::write(
        plugin.join("index.js"),
        "let pending = [{ text: \"inbound hi\" }];\nexport function onChannel(envelope) {\n  const a = envelope.args.action;\n  if (a === \"send\") return { ok: true, recipient: envelope.args.recipientId };\n  if (a === \"start\" || a === \"stop\") return { ok: true };\n  if (a === \"poll\") return pending.length ? pending.shift() : null;\n  if (a === \"normalize\") return { text: envelope.args.raw.text };\n  return null;\n}\nexport function onStatus() { return { status: 200, body: { ok: true, operator: true } }; }\nexport function onHook(envelope) { return { status: 202, body: { ok: true, bytes: envelope.args.rawBody.length } }; }\n",
    )
    .unwrap();

    // Runtime surfaces are gated on the operator trust override.
    {
        let mut config = load_model_config_json();
        if !config.is_object() {
            config = serde_json::json!({});
        }
        config["plugins"] = serde_json::json!({
            "trust": {"surfaces": "user"},
            "webhookSecrets": {"surfaces": "s3cret"},
        });
        config["activeHooks"] = serde_json::json!({ ws.clone(): ["surfaces"] });
        std::fs::write(
            format!("{config_dir}/model-config.json"),
            serde_json::to_string_pretty(&config).unwrap(),
        )
        .unwrap();
    }
    crate::plugin_host::invalidate();
    crate::plugin_surfaces::reset_rate_limits();

    // provider
    assert_eq!(
        crate::plugin_surfaces::provider_base_url_for(&ws, "plugprov").as_deref(),
        Some("https://plug.example/v1")
    );
    let recipe = crate::plugin_surfaces::surface_provider(&ws, "plugprov").expect("recipe");
    assert_eq!(
        crate::plugin_surfaces::header_lines(&recipe.headers),
        vec!["X-Plugin: 1".to_string()],
        "static provider headers must survive registration"
    );
    // `envKeys` names the credential: the value is read from plugin config JSON,
    // never from the process environment.
    {
        let mut config = load_model_config_json();
        config["plugins"]["config"] = serde_json::json!({"surfaces": {"PLUG_KEY": "cfg-key-123"}});
        std::fs::write(
            format!("{config_dir}/model-config.json"),
            serde_json::to_string_pretty(&config).unwrap(),
        )
        .unwrap();
    }
    assert_eq!(
        crate::plugin_surfaces::provider_api_key("plugprov", &recipe.env_keys, "surfaces"),
        "cfg-key-123",
        "envKeys must resolve from plugin config JSON"
    );

    // channel
    assert!(matches!(
        crate::plugin_surfaces::channel_allows("plugchan", "u1"),
        Some(true)
    ));
    assert!(matches!(
        crate::plugin_surfaces::channel_allows("plugchan", "intruder"),
        Some(false)
    ));
    crate::plugin_surfaces::channel_send_for(&ws, "plugchan", "u1", "hello")
        .expect("channel send must succeed");
    // Inbound adapter contract: start â†’ poll â†’ normalize â†’ queue.
    crate::plugin_surfaces::channel_start(&ws, "plugchan").expect("channel start must succeed");
    let drained = crate::plugin_surfaces::channel_drain(&ws, "plugchan")
        .expect("channel drain must succeed");
    assert_eq!(drained, 1, "one polled message must be normalized and queued");
    let queued = std::fs::read_to_string(dir.join("plugins/gateway-inbound.jsonl"))
        .expect("inbound queue file");
    assert!(queued.contains("\"text\":\"inbound hi\""), "queue: {queued}");
    crate::plugin_surfaces::channel_stop(&ws, "plugchan");

    // http: operator route requires the bearer gate
    let headers = serde_json::json!({});
    let denied = crate::plugin_surfaces::http_dispatch(
        "GET",
        "/api/plugin/surfaces/status",
        &headers,
        "",
        false,
        crate::host::now_ms_i64(),
    )
    .expect("operator route must match");
    assert_eq!(denied.status, 401);
    let allowed = crate::plugin_surfaces::http_dispatch(
        "GET",
        "/api/plugin/surfaces/status",
        &headers,
        "",
        true,
        crate::host::now_ms_i64(),
    )
    .expect("operator route must match");
    assert_eq!(allowed.status, 200, "body: {}", allowed.body);

    // http: public webhook fails closed without a signature, then passes when signed
    let hook_path = "/api/plugin/surfaces/hook";
    let body = "{\"ping\":1}";
    let unsigned = crate::plugin_surfaces::http_dispatch(
        "POST",
        hook_path,
        &headers,
        body,
        true,
        crate::host::now_ms_i64(),
    )
    .expect("public route must match");
    assert_eq!(unsigned.status, 401, "body: {}", unsigned.body);
    let now = crate::host::now_ms_i64();
    let timestamp = format!("{}", now);
    let signature = crate::plugin_surfaces::sign_payload("s3cret", &timestamp, body);
    let signed_headers = serde_json::json!({
        "x-superagent-timestamp": timestamp,
        "x-superagent-signature": signature,
    });
    let signed = crate::plugin_surfaces::http_dispatch(
        "POST",
        hook_path,
        &signed_headers,
        body,
        false,
        now,
    )
    .expect("public route must match");
    assert_eq!(signed.status, 202, "body: {}", signed.body);

    // ui
    let panels = crate::plugin_surfaces::ui_for_workspace(&ws, "surfaces");
    assert_eq!(panels.as_array().map(|a| a.len()), Some(1));
    assert_eq!(panels[0]["slot"], "settings");

    // status reports all four groups
    let status = crate::plugin_host::status_text(&ws);
    let surfaces = &status["surfaces"];
    assert_eq!(surfaces["providers"].as_array().map(|a| a.len()), Some(1));
    assert_eq!(surfaces["channels"].as_array().map(|a| a.len()), Some(1));
    assert_eq!(surfaces["http"].as_array().map(|a| a.len()), Some(2));
    assert_eq!(surfaces["ui"].as_array().map(|a| a.len()), Some(1));

    crate::plugin_sidecar::shutdown();
    let _ = std::fs::remove_dir_all(&dir);
}

/// Items 2â€“3: an inbound plugin-channel message is normalized and routed into a
/// real gateway session turn, and the poller entry point drives enabled channels.
#[test]
fn plugin_gateway_route_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let plugin = dir.join("plugins").join("gatechan");
    std::fs::create_dir_all(&plugin).unwrap();
    let manifest = serde_json::json!({
        "$schema": "superagent.plugin/2",
        "id": "gatechan",
        "name": "Gateway channel",
        "version": "0.1.0",
        "description": "Inbound routing fixture",
        "kind": ["channel"],
        "engine": {"superagent": ">=1.14.0", "runtime": "bun", "entry": "index.js"},
        "permissions": {"fs": {"read": [], "write": []}, "net": true, "exec": [], "env": {"read": []}},
        "contributes": {
            "channels": [{
                "id": "gatechan",
                "label": "Gateway channel",
                "allowAll": true,
                "allowedUserIds": [],
                "run": {"import": "onChannel"}
            }]
        }
    });
    std::fs::write(
        plugin.join("plugin.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
    std::fs::write(
        plugin.join("index.js"),
        "let pending = [\n  { id: \"m1\", sender: \"u1\", text: \"hello gateway\" },\n  { id: \"m1\", sender: \"u1\", text: \"hello gateway\" },\n  { id: \"m2\", sender: \"u2\", text: \"second sender\" }\n];\nexport function onChannel(envelope) {\n  const a = envelope.args.action;\n  if (a === \"poll\") return pending.length ? pending.shift() : null;\n  if (a === \"normalize\") return { id: envelope.args.raw.id, senderId: envelope.args.raw.sender, text: envelope.args.raw.text };\n  return { ok: true };\n}\n",
    )
    .unwrap();
    {
        let mut config = load_model_config_json();
        if !config.is_object() {
            config = serde_json::json!({});
        }
        config["plugins"] = serde_json::json!({"trust": {"gatechan": "user"}});
        config["activeHooks"] = serde_json::json!({ ws.clone(): ["gatechan"] });
        std::fs::write(
            format!("{config_dir}/model-config.json"),
            serde_json::to_string_pretty(&config).unwrap(),
        )
        .unwrap();
        std::fs::write(
            format!("{config_dir}/gateway-config.json"),
            serde_json::json!({"enabled": true, "channels": {"gatechan": {"enabled": true}}}).to_string(),
        )
        .unwrap();
    }
    crate::plugin_host::invalidate();

    // Poller entry point: only channels enabled in gateway-config are drained.
    let delivered = crate::plugin_gateway::poll_enabled_channels(&ws);
    assert_eq!(delivered, 1, "one enabled channel must be drained");

    // Three polled payloads, one of them a replay of another: dedupe keeps two.
    let session_id = crate::plugin_gateway::gateway_session_id("gatechan", &ws, "u1");
    let other_session = crate::plugin_gateway::gateway_session_id("gatechan", &ws, "u2");
    assert_ne!(session_id, other_session, "senders must not share a session");
    let db_path = crate::host::current_config().db_path;
    let mut found_user = false;
    for _ in 0..60 {
        if let Ok(conn) = rusqlite::Connection::open(&db_path) {
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM messages WHERE session_id = ?1 AND role = 'user'",
                    rusqlite::params![session_id],
                    |row| row.get(0),
                )
                .unwrap_or(0);
            if count > 0 {
                found_user = true;
                let text: String = conn
                    .query_row(
                        "SELECT content FROM messages WHERE session_id = ?1 AND role = 'user' ORDER BY sequence_order LIMIT 1",
                        rusqlite::params![session_id],
                        |row| row.get(0),
                    )
                    .unwrap_or_default();
                assert_eq!(text, "hello gateway");
                break;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    assert!(
        found_user,
        "inbound message must be persisted as a turn in session {session_id}"
    );
    assert!(
        session_id.starts_with("gateway-gatechan-"),
        "session id shape: {session_id}"
    );

    // Replay protection: the duplicated id must not create a second turn, while
    // the second sender lands in its own session.
    let mut both_sessions = false;
    for _ in 0..40 {
        if let Ok(conn) = rusqlite::Connection::open(&db_path) {
            let first: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM messages WHERE session_id = ?1 AND role = 'user'",
                    rusqlite::params![session_id],
                    |row| row.get(0),
                )
                .unwrap_or(0);
            let second: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM messages WHERE session_id = ?1 AND role = 'user'",
                    rusqlite::params![other_session],
                    |row| row.get(0),
                )
                .unwrap_or(0);
            if first > 0 && second > 0 {
                assert_eq!(first, 1, "a replayed message must not create a second turn");
                assert_eq!(second, 1, "the second sender needs its own turn");
                both_sessions = true;
                break;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    assert!(
        both_sessions,
        "both gateway sessions must receive exactly one user message"
    );

    // Nothing left to poll.
    assert_eq!(crate::plugin_gateway::poll_enabled_channels(&ws), 0);
    crate::plugin_sidecar::shutdown();
    let _ = std::fs::remove_dir_all(&dir);
}

/// Item 1: a `/name args` chat message owned by a plugin command is routed to
/// the contribution by the turn journal, answered in-session, and never reaches
/// the model provider.
#[test]
fn plugin_command_route_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let runtime = cli_test_bun();
    let plugin = dir.join("plugins").join("routercmd");
    std::fs::create_dir_all(&plugin).unwrap();
    let manifest = serde_json::json!({
        "$schema": "superagent.plugin/2",
        "id": "routercmd",
        "name": "Router command",
        "version": "0.1.0",
        "description": "Slash-command router fixture",
        "kind": ["command"],
        "engine": {"superagent": ">=1.14.0", "runtime": "bun", "entry": "index.js"},
        "permissions": {"fs": {"read": [], "write": []}, "net": false, "exec": [{"bin": runtime}], "env": {"read": []}},
        "contributes": {
            "commands": [{
                "name": "routercmd",
                "aliases": ["rc"],
                "description": "Echo a routed marker",
                "run": {"exec": format!("\"{runtime}\" index.js")}
            }]
        }
    });
    std::fs::write(
        plugin.join("plugin.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
    std::fs::write(
        plugin.join("index.js"),
        "let buf = \"\";\nprocess.stdin.on(\"data\", (c) => buf += c);\nprocess.stdin.on(\"end\", () => {\n  const req = JSON.parse(buf || \"{}\");\n  process.stdout.write(\"ROUTED-OK:\" + (req.args && req.args.args ? req.args.args : \"\"));\n});\n",
    )
    .unwrap();
    crate::plugin_host::invalidate();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let chat = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "/routercmd hello world",
                "sessionId": sid,
                "clientMessageId": "pcroute-001",
            }),
        ),
    );
    assert_eq!(chat["status"], 200, "chat: {chat}");
    let events = collect_events(&rx, 30, |e| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    });
    let text: String = events
        .iter()
        .filter(|e| {
            event_type(e) == "agent_event"
                && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
        })
        .filter_map(|e| {
            e.pointer("/event/content")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        })
        .collect();
    assert!(text.contains("ROUTED-OK:hello world"), "events: {events:?}");
    assert!(
        captured.lock().unwrap().is_empty(),
        "a routed plugin command must not call the model provider"
    );
    unsubscribe_events(sub_id);
    drop(rx);
    crate::plugin_sidecar::shutdown();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cdp_coord_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let cdp_port: u16 = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let stub_source = r##"const port = Number(process.env.CDP_PORT || 19222);
const targets = [{ id: "t1", type: "page", title: "Stub57", url: "http://stub-r57/", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/t1` }];
Bun.serve({
  port,
  fetch(req, server) {
const url = new URL(req.url);
if (url.pathname === "/json/list") return Response.json(targets);
if (url.pathname === "/json/version") return Response.json({ Browser: "StubChrome/1.0", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/stub` });
if (server.upgrade(req)) return undefined;
return new Response("no", { status: 404 });
  },
  websocket: {
message(ws, msg) {
  let m;
  try { m = JSON.parse(String(msg)); } catch { return; }
  const p = m.params || {};
  if (m.method === "Runtime.evaluate") {
    ws.send(JSON.stringify({ id: m.id, result: { result: { type: "boolean", value: true } } }));
    return;
  }
  ws.send(JSON.stringify({ id: m.id, result: {} }));
},
  },
});
"##;
    let stub_path = dir.join("cdp-coord-stub.mjs");
    std::fs::write(&stub_path, stub_source).unwrap();
    let mut cdp_child = std::process::Command::new("bun")
        .arg(&stub_path)
        .env("CDP_PORT", cdp_port.to_string())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn bun cdp stub");
    let mut ready = false;
    for _ in 0..50 {
        if std::net::TcpStream::connect(("127.0.0.1", cdp_port)).is_ok() {
            ready = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(ready, "cdp stub did not start on port {cdp_port}");
    std::env::set_var("SUPERAGENT_CDP_PORT", cdp_port.to_string());
    std::env::set_var(
        "SUPERAGENT_CDP_SESSION_DIR",
        dir.join("cdp-sessions").to_string_lossy().replace('\\', "/"),
    );

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };
    let extract_after = |key: &str| -> String {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        // Prefer a real `"key": "value"` pair (tool-result payloads) over
        // schema prose that merely mentions the key (parameter docs of
        // unrelated tools added later in the tools array).
        let mut end = reqs.len();
        while end > 0 {
            let Some(pos) = reqs[..end].rfind(key) else { break };
            let rest = &reqs[pos + key.len()..];
            let after_key = rest.trim_start_matches(|c| c == '"' || c == '\\');
            if let Some(after_colon) = after_key.strip_prefix(':') {
                let quoted =
                    after_colon.starts_with(|c| c == ' ' || c == '"' || c == '\\');
                let v = after_colon
                    .trim_start_matches(|c| c == ' ' || c == '"' || c == '\\');
                let tok: String = v
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                    .collect();
                if quoted && tok.len() >= 20 {
                    return tok;
                }
            }
            end = pos;
        }
        // Fallback: first long token run after the last mention.
        let Some(pos) = reqs.rfind(key) else {
            return String::new();
        };
        let rest = &reqs[pos + key.len()..];
        let mut best = String::new();
        let mut cur = String::new();
        for ch in rest.chars() {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                cur.push(ch);
                if cur.len() > best.len() {
                    best = cur.clone();
                }
                if cur.len() >= 100 {
                    break;
                }
            } else if cur.len() >= 20 {
                break;
            } else {
                cur.clear();
            }
        }
        if best.len() >= 20 {
            best
        } else {
            String::new()
        }
    };

    assert!(
        run_turn(&mut engine, "claim the stub tab please", "coordflow-001")
            .contains("coord-claim-ok")
    );
    {
        let tok = extract_after("sessionToken");
        assert!(!tok.is_empty(), "owner sessionToken must be issued");
        std::env::set_var("SUPERAGENT_TEST_COORD_TOKEN", &tok);
    }
    assert!(
        run_turn(&mut engine, "list the coordinator sessions please", "coordflow-002")
            .contains("coord-list-ok")
    );
    assert!(
        run_turn(&mut engine, "coordinator transport status please", "coordflow-003")
            .contains("coord-transport-ok")
    );
    assert!(
        run_turn(&mut engine, "coordinator status check please", "coordflow-004")
            .contains("coord-status-ok")
    );
    let out_shared = run_turn(&mut engine, "shared snapshot denied please", "coordflow-005");
    assert!(out_shared.contains("coord-shared-deny-ok"), "assembled: {out_shared}");
    assert!(
        run_turn(&mut engine, "share the stub tab please", "coordflow-006")
            .contains("coord-share-ok")
    );
    assert!(
        run_turn(&mut engine, "invite a guest agent please", "coordflow-007")
            .contains("coord-invite-ok")
    );
    {
        let invite_id = extract_after("inviteId");
        let invitation_token = extract_after("invitationToken");
        assert!(!invite_id.is_empty() && !invitation_token.is_empty(), "invite credentials missing");
        std::env::set_var(
            "SUPERAGENT_TEST_COORD_INVITE",
            format!("{}|{}", invite_id, invitation_token),
        );
    }
    assert!(
        run_turn(&mut engine, "join the shared tab please", "coordflow-008")
            .contains("coord-join-ok")
    );
    {
        let gtok = extract_after("sessionToken");
        assert!(!gtok.is_empty(), "guest sessionToken must be issued");
        std::env::set_var("SUPERAGENT_TEST_COORD_GUEST_TOKEN", &gtok);
    }
    assert!(
        run_turn(&mut engine, "list the session participants please", "coordflow-009")
            .contains("coord-parts-ok")
    );
    assert!(
        run_turn(&mut engine, "heartbeat the guest session please", "coordflow-010")
            .contains("coord-hb-ok")
    );
    let out_pause = run_turn(&mut engine, "pause the stub tab please", "coordflow-011");
    assert!(out_pause.contains("coord-pause-ok"), "assembled: {out_pause}");
    assert!(
        run_turn(&mut engine, "resume the stub tab please", "coordflow-012")
            .contains("coord-resume-ok")
    );
    assert!(
        run_turn(&mut engine, "handover the stub tab please", "coordflow-013")
            .contains("coord-handover-ok")
    );
    assert!(
        run_turn(&mut engine, "release the stub tab please", "coordflow-014")
            .contains("coord-release-ok")
    );
    assert!(
        run_turn(&mut engine, "list the coordinator sessions again please", "coordflow-015")
            .contains("coord-empty-ok")
    );
    std::env::remove_var("SUPERAGENT_CDP_PORT");
    std::env::remove_var("SUPERAGENT_CDP_SESSION_DIR");
    std::env::remove_var("SUPERAGENT_TEST_COORD_TOKEN");
    std::env::remove_var("SUPERAGENT_TEST_COORD_GUEST_TOKEN");
    std::env::remove_var("SUPERAGENT_TEST_COORD_INVITE");
    unsubscribe_events(sub_id);
    let _ = cdp_child.kill();
    let _ = cdp_child.wait();

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cdp_record_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let cdp_port: u16 = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let stub_source = r##"const port = Number(process.env.CDP_PORT || 19222);
const targets = [{ id: "t1", type: "page", title: "Stub58", url: "http://stub-r58/", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/t1` }];
Bun.serve({
  port,
  fetch(req, server) {
const url = new URL(req.url);
if (url.pathname === "/json/list") return Response.json(targets);
if (url.pathname === "/json/version") return Response.json({ Browser: "StubChrome/1.0", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/stub` });
if (server.upgrade(req)) return undefined;
return new Response("no", { status: 404 });
  },
  websocket: {
message(ws, msg) {
  let m;
  try { m = JSON.parse(String(msg)); } catch { return; }
  const p = m.params || {};
  const reply = (result) => ws.send(JSON.stringify({ id: m.id, result }));
  if (m.method === "Runtime.evaluate") {
    const e = String(p.expression || "");
    if (e.includes("__superagent_target_highlight__legacy")) {
      reply({ result: { type: "object", value: { ok: true, tag: "button", rect: { x: 10, y: 20, width: 80, height: 24 } } } });
    } else if (e.includes("cdp-click")) {
      reply({ result: { type: "string", value: JSON.stringify({ ok: true, tag: "button", text: "Kid58" }) } });
    } else if (e.includes("cdp-wait-for")) {
      reply({ result: { type: "object", value: { ok: true, kind: "selector", tag: "button", foundText: "Kid58" } } });
    } else {
      reply({ result: { type: "boolean", value: true } });
    }
    return;
  }
  reply({});
},
  },
});
"##;
    let stub_path = dir.join("cdp-rec-stub.mjs");
    std::fs::write(&stub_path, stub_source).unwrap();
    let mut cdp_child = std::process::Command::new("bun")
        .arg(&stub_path)
        .env("CDP_PORT", cdp_port.to_string())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn bun cdp stub");
    let mut ready = false;
    for _ in 0..50 {
        if std::net::TcpStream::connect(("127.0.0.1", cdp_port)).is_ok() {
            ready = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(ready, "cdp stub did not start on port {cdp_port}");
    std::env::set_var("SUPERAGENT_CDP_PORT", cdp_port.to_string());
    std::env::set_var(
        "SUPERAGENT_CDP_SESSION_DIR",
        dir.join("cdp-sessions").to_string_lossy().replace('\\', "/"),
    );

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };
    let extract_after = |key: &str| -> String {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        // Prefer a real `"key": "value"` pair (tool-result payloads) over
        // schema prose that merely mentions the key (parameter docs of
        // unrelated tools added later in the tools array).
        let mut end = reqs.len();
        while end > 0 {
            let Some(pos) = reqs[..end].rfind(key) else { break };
            let rest = &reqs[pos + key.len()..];
            let after_key = rest.trim_start_matches(|c| c == '"' || c == '\\');
            if let Some(after_colon) = after_key.strip_prefix(':') {
                let quoted =
                    after_colon.starts_with(|c| c == ' ' || c == '"' || c == '\\');
                let v = after_colon
                    .trim_start_matches(|c| c == ' ' || c == '"' || c == '\\');
                let tok: String = v
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                    .collect();
                if quoted && tok.len() >= 20 {
                    return tok;
                }
            }
            end = pos;
        }
        // Fallback: first long token run after the last mention.
        let Some(pos) = reqs.rfind(key) else {
            return String::new();
        };
        let rest = &reqs[pos + key.len()..];
        let mut best = String::new();
        let mut cur = String::new();
        for ch in rest.chars() {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                cur.push(ch);
                if cur.len() > best.len() {
                    best = cur.clone();
                }
                if cur.len() >= 100 {
                    break;
                }
            } else if cur.len() >= 20 {
                break;
            } else {
                cur.clear();
            }
        }
        if best.len() >= 20 {
            best
        } else {
            String::new()
        }
    };

    assert!(
        run_turn(&mut engine, "claim the stub tab please", "recflow-001")
            .contains("coord-claim-ok")
    );
    {
        let tok = extract_after("sessionToken");
        assert!(!tok.is_empty(), "owner sessionToken must be issued");
        std::env::set_var("SUPERAGENT_TEST_COORD_TOKEN", &tok);
    }
    assert!(
        run_turn(&mut engine, "start the action recording please", "recflow-002")
            .contains("rec-start-ok")
    );
    {
        let rec_id = extract_after("recordingId");
        assert!(!rec_id.is_empty(), "recordingId must be issued");
        std::env::set_var("SUPERAGENT_TEST_REC_ID", &rec_id);
    }
    let out_move = run_turn(&mut engine, "move the cursor recorded please", "recflow-003");
    assert!(out_move.contains("cur-move-ok"), "assembled: {out_move}");
    let out_click = run_turn(
        &mut engine,
        "click the recorded button please",
        "recflow-004",
    );
    assert!(out_click.contains("clicked-ok"), "assembled: {out_click}");
    assert!(
        run_turn(&mut engine, "stop the action recording please", "recflow-005")
            .contains("rec-stop-ok")
    );
    let out_export = run_turn(&mut engine, "export the action recording please", "recflow-006");
    assert!(out_export.contains("rec-export-ok"), "assembled: {out_export}");
    assert!(
        run_turn(&mut engine, "start the replay workflow please", "recflow-007")
            .contains("wf-start-ok")
    );
    {
        let wf_id = extract_after("workflowId");
        assert!(!wf_id.is_empty(), "workflowId must be issued");
        std::env::set_var("SUPERAGENT_TEST_WF_ID", &wf_id);
    }
    assert!(
        run_turn(&mut engine, "preview the cursor replay please", "recflow-008")
            .contains("rec-preview-ok")
    );
    assert!(
        run_turn(&mut engine, "replay the cursor movement please", "recflow-009")
            .contains("rec-cursor-ok")
    );
    let out_prepare = run_turn(&mut engine, "prepare the replay click please", "recflow-010");
    assert!(out_prepare.contains("rec-prepare-ok"), "assembled: {out_prepare}");
    let appr_id = {
        let appr = extract_after("approvalId");
        assert!(!appr.is_empty(), "approvalId must be issued");
        std::env::set_var("SUPERAGENT_TEST_APPR_ID", &appr);
        appr
    };
    // U173: pending approval must fail closed (no YOLO / in-tool self-approval).
    let out_denied = run_turn(&mut engine, "execute the replay click please", "recflow-011-deny");
    assert!(
        out_denied.contains("Explicit local operator approval required"),
        "pending approval must fail closed: {out_denied}"
    );
    // Simulate out-of-band operator approval written by Tray / operator review.
    let appr_path = dir
        .join("cdp-sessions")
        .join("gateway")
        .join("replay-approvals")
        .join(format!("{appr_id}.json"));
    let mut appr_json: Value =
        serde_json::from_str(&std::fs::read_to_string(&appr_path).expect("approval file"))
            .expect("approval json");
    appr_json["status"] = Value::String("approved".to_string());
    std::fs::write(&appr_path, appr_json.to_string()).expect("write approved");
    let out_exec = run_turn(&mut engine, "execute the replay click please", "recflow-011");
    assert!(out_exec.contains("rec-exec-ok"), "assembled: {out_exec}");
    assert!(
        run_turn(&mut engine, "release the recording tab please", "recflow-012")
            .contains("rec-release-ok")
    );
    std::env::remove_var("SUPERAGENT_CDP_PORT");
    std::env::remove_var("SUPERAGENT_CDP_SESSION_DIR");
    std::env::remove_var("SUPERAGENT_TEST_COORD_TOKEN");
    std::env::remove_var("SUPERAGENT_TEST_REC_ID");
    std::env::remove_var("SUPERAGENT_TEST_WF_ID");
    std::env::remove_var("SUPERAGENT_TEST_APPR_ID");
    unsubscribe_events(sub_id);
    let _ = cdp_child.kill();
    let _ = cdp_child.wait();

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cdp_terminal_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let cdp_port: u16 = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let stub_source = r##"const port = Number(process.env.CDP_PORT || 19222);
const targets = [{ id: "t1", type: "page", title: "Stub59", url: "http://stub-r59/", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/t1` }];
let executedMarker = null;
Bun.serve({
  port,
  fetch(req, server) {
const url = new URL(req.url);
if (url.pathname === "/json/list") return Response.json(targets);
if (url.pathname === "/json/version") return Response.json({ Browser: "StubChrome/1.0", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/stub` });
if (server.upgrade(req)) return undefined;
return new Response("no", { status: 404 });
  },
  websocket: {
message(ws, msg) {
  let m;
  try { m = JSON.parse(String(msg)); } catch { return; }
  const p = m.params || {};
  const reply = (result) => ws.send(JSON.stringify({ id: m.id, result }));
  if (m.method === "Input.insertText") {
    const mm = String(p.text || "").match(/(__SA_EXIT_[0-9a-f]+)/);
    if (mm) executedMarker = mm[1];
    reply({});
    return;
  }
  if (m.method === "Runtime.evaluate") {
    const e = String(p.expression || "");
    if (e.includes("cdp-focus-terminal")) {
      reply({ result: { type: "object", value: { ok: true, terminalIndex: 0, terminalId: "term-abc123-1", kind: "web-terminal", inputTag: "textarea" } } });
    } else if (e.includes("cdp-read-terminal")) {
      const lines = ["hello-term58", "second-line"];
      if (executedMarker) lines.push("done58", executedMarker + ":0");
      reply({ result: { type: "object", value: { terminals: [{ index: 0, terminalId: "term-abc123-1", kind: "web-terminal", selector: ".terminal", source: "terminal-dom", lines, totalLines: lines.length }], detected: 1 } } });
    } else {
      reply({ result: { type: "boolean", value: true } });
    }
    return;
  }
  reply({});
},
  },
});
"##;
    let stub_path = dir.join("cdp-term-stub.mjs");
    std::fs::write(&stub_path, stub_source).unwrap();
    let mut cdp_child = std::process::Command::new("bun")
        .arg(&stub_path)
        .env("CDP_PORT", cdp_port.to_string())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn bun cdp stub");
    let mut ready = false;
    for _ in 0..50 {
        if std::net::TcpStream::connect(("127.0.0.1", cdp_port)).is_ok() {
            ready = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(ready, "cdp stub did not start on port {cdp_port}");
    std::env::set_var("SUPERAGENT_CDP_PORT", cdp_port.to_string());

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "read the terminal please", "termflow-001")
            .contains("term-read-ok")
    );
    let out_delta = run_turn(&mut engine, "read the terminal delta please", "termflow-002");
    assert!(out_delta.contains("term-delta-ok"), "assembled: {out_delta}");
    let out_write = run_turn(&mut engine, "write to the terminal please", "termflow-003");
    assert!(out_write.contains("term-write-ok"), "assembled: {out_write}");
    assert!(
        run_turn(&mut engine, "list the terminal sessions please", "termflow-004")
            .contains("term-list-ok")
    );
    let out_exec = run_turn(&mut engine, "execute in the terminal please", "termflow-005");
    assert!(out_exec.contains("term-exec-ok"), "assembled: {out_exec}");
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(reqs.contains("exit_code_observed"), "exit code must be observed");
    }
    assert!(
        run_turn(&mut engine, "watch the terminal output please", "termflow-006")
            .contains("term-watch-ok")
    );
    assert!(
        run_turn(&mut engine, "clear the terminal sessions please", "termflow-007")
            .contains("term-clear-ok")
    );
    std::env::remove_var("SUPERAGENT_CDP_PORT");
    unsubscribe_events(sub_id);
    let _ = cdp_child.kill();
    let _ = cdp_child.wait();

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cdp_archive_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws_dir = std::env::temp_dir().join(format!(
        "sa-arc-ws-{}-{}",
        std::process::id(),
        now_ms_i64()
    ));
    let _ = std::fs::remove_dir_all(&ws_dir);
    std::fs::create_dir_all(&ws_dir).unwrap();
    let ws = ws_dir.to_string_lossy().replace('\\', "/");
    let cdp_port: u16 = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let stub_source = r##"const port = Number(process.env.CDP_PORT || 19222);
const targets = [{ id: "t1", type: "page", title: "Stub60", url: "http://stub-r60/", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/t1` }];
const jpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Array(300).fill(7)]).toString("base64");
Bun.serve({
  port,
  fetch(req, server) {
const url = new URL(req.url);
if (url.pathname === "/json/list") return Response.json(targets);
if (url.pathname === "/json/version") return Response.json({ Browser: "StubChrome/1.0", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/stub` });
if (server.upgrade(req)) return undefined;
return new Response("no", { status: 404 });
  },
  websocket: {
message(ws, msg) {
  let m;
  try { m = JSON.parse(String(msg)); } catch { return; }
  const p = m.params || {};
  const reply = (result) => ws.send(JSON.stringify({ id: m.id, result }));
  if (m.method === "Page.captureScreenshot") {
    reply({ data: jpegB64 });
    return;
  }
  if (m.method === "Runtime.evaluate") {
    reply({ result: { type: "boolean", value: true } });
    return;
  }
  reply({});
},
  },
});
"##;
    let stub_path = dir.join("cdp-arc-stub.mjs");
    std::fs::write(&stub_path, stub_source).unwrap();
    let mut cdp_child = std::process::Command::new("bun")
        .arg(&stub_path)
        .env("CDP_PORT", cdp_port.to_string())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn bun cdp stub");
    let mut ready = false;
    for _ in 0..50 {
        if std::net::TcpStream::connect(("127.0.0.1", cdp_port)).is_ok() {
            ready = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(ready, "cdp stub did not start on port {cdp_port}");
    std::env::set_var("SUPERAGENT_CDP_PORT", cdp_port.to_string());
    std::env::set_var(
        "SUPERAGENT_CDP_SESSION_DIR",
        dir.join("cdp-sessions").to_string_lossy().replace('\\', "/"),
    );

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };
    let extract_after = |key: &str| -> String {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        // Prefer a real `"key": "value"` pair (tool-result payloads) over
        // schema prose that merely mentions the key (parameter docs of
        // unrelated tools added later in the tools array).
        let mut end = reqs.len();
        while end > 0 {
            let Some(pos) = reqs[..end].rfind(key) else { break };
            let rest = &reqs[pos + key.len()..];
            let after_key = rest.trim_start_matches(|c| c == '"' || c == '\\');
            if let Some(after_colon) = after_key.strip_prefix(':') {
                let quoted =
                    after_colon.starts_with(|c| c == ' ' || c == '"' || c == '\\');
                let v = after_colon
                    .trim_start_matches(|c| c == ' ' || c == '"' || c == '\\');
                let tok: String = v
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                    .collect();
                if quoted && tok.len() >= 20 {
                    return tok;
                }
            }
            end = pos;
        }
        // Fallback: first long token run after the last mention.
        let Some(pos) = reqs.rfind(key) else {
            return String::new();
        };
        let rest = &reqs[pos + key.len()..];
        let mut best = String::new();
        let mut cur = String::new();
        for ch in rest.chars() {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                cur.push(ch);
                if cur.len() > best.len() {
                    best = cur.clone();
                }
                if cur.len() >= 100 {
                    break;
                }
            } else if cur.len() >= 20 {
                break;
            } else {
                cur.clear();
            }
        }
        if best.len() >= 20 {
            best
        } else {
            String::new()
        }
    };

    assert!(
        run_turn(&mut engine, "claim the stub tab please", "arcflow-001")
            .contains("coord-claim-ok")
    );
    {
        let tok = extract_after("sessionToken");
        assert!(!tok.is_empty(), "owner sessionToken must be issued");
        std::env::set_var("SUPERAGENT_TEST_COORD_TOKEN", &tok);
    }
    let out_start = run_turn(&mut engine, "start the session archive please", "arcflow-002");
    assert!(out_start.contains("arc-start-ok"), "assembled: {out_start}");
    assert!(
        run_turn(&mut engine, "move the cursor recorded please", "arcflow-003")
            .contains("cur-move-ok")
    );
    assert!(
        run_turn(&mut engine, "status of the session archive please", "arcflow-004")
            .contains("arc-status-ok")
    );
    let out_stop = run_turn(&mut engine, "stop the session archive please", "arcflow-005");
    assert!(out_stop.contains("arc-stop-ok"), "assembled: {out_stop}");
    {
        let recordings_root = ws_dir.join(".superagent/recordings/cdp");
        let mut found: Option<PathBuf> = None;
        if let Ok(rd) = std::fs::read_dir(&recordings_root) {
            for entry in rd.filter_map(|e| e.ok()) {
                if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    found = Some(entry.path());
                    break;
                }
            }
        }
        let Some(archive_dir) = found else {
            panic!("no archive directory created under .superagent/recordings/cdp");
        };
        assert!(archive_dir.join("manifest.json").is_file(), "manifest missing");
        assert!(archive_dir.join("actions.json").is_file(), "actions missing");
        let transcript =
            std::fs::read_to_string(archive_dir.join("transcript.jsonl")).unwrap_or_default();
        assert!(
            transcript.contains("move_cursor"),
            "transcript must contain recorded move_cursor: {transcript}"
        );
        assert!(
            transcript.contains("recording_stopped"),
            "transcript must contain recording_stopped"
        );
    }
    assert!(
        run_turn(&mut engine, "release the recording tab please", "arcflow-006")
            .contains("rec-release-ok")
    );
    std::env::remove_var("SUPERAGENT_CDP_PORT");
    std::env::remove_var("SUPERAGENT_CDP_SESSION_DIR");
    std::env::remove_var("SUPERAGENT_TEST_COORD_TOKEN");
    unsubscribe_events(sub_id);
    let _ = cdp_child.kill();
    let _ = cdp_child.wait();
    let _ = std::fs::remove_dir_all(&ws_dir);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn takeover_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let disc_port: u16 = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let stub_source = r##"const port = Number(process.env.CDP_PORT || 19222);
Bun.serve({
  port,
  fetch(req) {
const url = new URL(req.url);
if (url.pathname === "/json/list") {
  return Response.json([{ id: "d1", type: "page", title: "TLine App", url: "http://tline61/", webSocketDebuggerUrl: "ws://127.0.0.1:" + port + "/devtools/page/d1" }]);
}
return new Response("no", { status: 404 });
  },
});
"##;
    let stub_path = dir.join("disc-stub.mjs");
    std::fs::write(&stub_path, stub_source).unwrap();
    let mut cdp_child = std::process::Command::new("bun")
        .arg(&stub_path)
        .env("CDP_PORT", disc_port.to_string())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn bun disc stub");
    let mut ready = false;
    for _ in 0..50 {
        if std::net::TcpStream::connect(("127.0.0.1", disc_port)).is_ok() {
            ready = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(ready, "disc stub did not start on port {disc_port}");
    std::env::set_var("SUPERAGENT_TEST_DISC_PORT", disc_port.to_string());
    let take_dir = dir.join("take-sessions");
    std::fs::create_dir_all(&take_dir).unwrap();
    std::env::set_var(
        "SUPERAGENT_TAKEOVER_SESSIONS_DIR",
        take_dir.to_string_lossy().replace('\\', "/"),
    );

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    let out_disc = run_turn(&mut engine, "probe the desktop endpoints please", "takeflow-001");
    assert!(out_disc.contains("disc-ok"), "assembled: {out_disc}");
    assert!(
        run_turn(
            &mut engine,
            "probe desktop endpoints bad ports please",
            "takeflow-002"
        )
        .contains("disc-bad-ok")
    );
    assert!(
        run_turn(&mut engine, "request human takeover please", "takeflow-003")
            .contains("take-req-gate-ok")
    );
    assert!(
        run_turn(&mut engine, "request takeover missing target please", "takeflow-004")
            .contains("take-req-gate2-ok")
    );
    assert!(
        run_turn(&mut engine, "inspect takeover status please", "takeflow-005")
            .contains("take-status-ok")
    );
    // Seed a session file, then read it back sanitized.
    let take_id = "11111111-2222-3333-4444-555555555555";
    std::fs::write(
        take_dir.join(format!("{}.json", take_id)),
        serde_json::json!({
            "sessionId": take_id,
            "targetId": "t1",
            "port": 19259,
            "profileId": "Default",
            "generation": "g61",
            "browserFingerprint": "fp61",
            "state": "HUMAN_READY",
            "requestedBy": "agent",
            "reason": "CAPTCHA seed 61",
            "tokenHash": "deadbeefcafe61",
            "operatorTokenHash": "cafedead61",
            "invitationRedeemed": false,
            "createdAt": now_ms_i64(),
            "updatedAt": now_ms_i64(),
            "invitationExpiresAt": now_ms_i64() + 300000,
            "sessionExpiresAt": now_ms_i64() + 900000,
            "auditTrail": [],
        })
        .to_string(),
    )
    .unwrap();
    std::env::set_var("SUPERAGENT_TEST_TAKE_ID", take_id);
    assert!(
        run_turn(&mut engine, "inspect takeover session by id please", "takeflow-006")
            .contains("take-status2-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(
            !reqs.contains("deadbeefcafe61"),
            "tokenHash must be sanitized from status output"
        );
        assert!(
            !reqs.contains("cafedead61"),
            "operatorTokenHash must be sanitized from status output"
        );
    }
    assert!(
        run_turn(&mut engine, "return control to the agent please", "takeflow-007")
            .contains("take-return-ok")
    );
    std::env::remove_var("SUPERAGENT_TEST_DISC_PORT");
    std::env::remove_var("SUPERAGENT_TAKEOVER_SESSIONS_DIR");
    std::env::remove_var("SUPERAGENT_TEST_TAKE_ID");
    unsubscribe_events(sub_id);
    let _ = cdp_child.kill();
    let _ = cdp_child.wait();

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn advanced_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "list the chrome extensions please", "advflow-001")
            .contains("ext-list-ok")
    );
    assert!(
        run_turn(&mut engine, "list the recent downloads please", "advflow-002")
            .contains("dl-ok")
    );
    assert!(
        run_turn(&mut engine, "search the chrome history please", "advflow-003")
            .contains("hist-ok")
    );
    assert!(
        run_turn(&mut engine, "run the headless browser please", "advflow-004")
            .contains("tabs-none-ok")
    );
    assert!(
        run_turn(&mut engine, "simulate the virtual cursor please", "advflow-005")
            .contains("tabs-none-ok")
    );
    assert!(
        run_turn(&mut engine, "control the isolated cdp tab please", "advflow-006")
            .contains("tabs-none-ok")
    );
    assert!(
        run_turn(&mut engine, "control the browser tab please", "advflow-007")
            .contains("tabctl-ok")
    );
    assert!(
        run_turn(&mut engine, "list the saved macros please", "advflow-008")
            .contains("macro-list-ok")
    );
    assert!(
        run_turn(&mut engine, "save the browser macro please", "advflow-009")
            .contains("macro-save-ok")
    );
    {
        let store_text =
            std::fs::read_to_string(Path::new(&config_dir).join("browser-macros.json"))
                .unwrap_or_default();
        assert!(store_text.contains("macro62"), "macro store must persist macro62");
    }
    assert!(
        run_turn(&mut engine, "list the saved macros again please", "advflow-010")
            .contains("macro-list2-ok")
    );
    let out_dry = run_turn(&mut engine, "run the browser macro dry please", "advflow-011");
    assert!(out_dry.contains("macro-dry-ok"), "assembled: {out_dry}");
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(reqs.contains("T62"), "dry-run must substitute args");
        assert!(reqs.contains("https://example.com/?q=T62"), "navigate interpolation missing");
    }
    assert!(
        run_turn(&mut engine, "run the browser macro live please", "advflow-012")
            .contains("tabctl-ok")
    );
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn misc_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 90, completed);
        assembled_of(&events)
    };

    let out_disc = run_turn(&mut engine, "scan the lan segment bad please", "miscflow-001");
    assert!(out_disc.contains("lan-disc-bad-ok"), "assembled: {out_disc}");
    assert!(
        run_turn(&mut engine, "pair the lan device bad code please", "miscflow-002")
            .contains("lan-pair-code-ok")
    );
    assert!(
        run_turn(&mut engine, "exec on the lan device please", "miscflow-003")
            .contains("lan-unknown-ok")
    );
    assert!(
        run_turn(&mut engine, "request parent approval now please", "miscflow-004")
            .contains("parent-deny-ok")
    );
    assert!(
        run_turn(&mut engine, "transfer the ssh file please", "miscflow-005")
            .contains("ssh-gate-ok")
    );
    assert!(
        run_turn(&mut engine, "core lifecycle status please", "miscflow-006")
            .contains("core-none-ok")
    );
    assert!(
        run_turn(&mut engine, "core lifecycle plan bad please", "miscflow-007")
            .contains("core-plan-ok")
    );
    assert!(
        run_turn(&mut engine, "core lifecycle restart no plan please", "miscflow-008")
            .contains("core-opreq-ok")
    );
    let out_android = run_turn(&mut engine, "run the android cli please", "miscflow-009");
    assert!(out_android.contains("android-ok"), "assembled: {out_android}");
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn svc_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 90, completed);
        assembled_of(&events)
    };

    let cases: &[(&str, &str, &str)] = &[
        ("svc inventory please", "svcflow-001", "svc-status-ok"),
        ("svc owner status please", "svcflow-002", "svc-owner-ok"),
        ("svc profile please", "svcflow-003", "svc-profile-ok"),
        ("svc logs please", "svcflow-004", "svc-logs-ok"),
        ("svc doctor please", "svcflow-005", "svc-doctor-ok"),
        ("svc health please", "svcflow-006", "svc-health-ok"),
        ("svc dashboard please", "svcflow-007", "svc-health-ok"),
        ("svc watchdog dry please", "svcflow-008", "svc-watchdog-ok"),
        ("svc unknown target please", "svcflow-009", "svc-target-ok"),
        ("svc bad inspection please", "svcflow-010", "svc-insp-ok"),
        ("svc single target please", "svcflow-011", "svc-single-ok"),
        ("svc restart no confirm please", "svcflow-012", "svc-confirm-ok"),
        ("svc core plan restart please", "svcflow-013", "svc-kernel-ok"),
        ("svc core restart no plan please", "svcflow-014", "svc-planreq-ok"),
        ("svc sidecar restart please", "svcflow-015", "svc-sidecar-ok"),
        ("svc mcp reload plan please", "svcflow-016", "svc-mcpplan-ok"),
        ("svc vision plan start please", "svcflow-017", "svc-unsupported-plan-ok"),
        ("svc configure gate please", "svcflow-018", "svc-configgate-ok"),
        ("svc bad port please", "svcflow-019", "svc-port-ok"),
    ];
    for (message, cmid, marker) in cases {
        let out = run_turn(&mut engine, message, cmid);
        assert!(out.contains(marker), "{message} assembled: {out}");
    }
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn vis_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::write(
        dir.join("shot65.png"),
        b"\x89PNG\r\n\x1a\nstub65",
    )
    .unwrap();
    let cdp_port: u16 = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let stub_source = r##"const port = Number(process.env.CDP_PORT || 19222);
const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const targets = [{ id: "t1", type: "page", title: "Stub Title", url: "http://stub/", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/t1` }];
Bun.serve({
  port,
  fetch(req, server) {
const url = new URL(req.url);
if (url.pathname === "/json/list") return Response.json(targets);
if (url.pathname === "/json/version") return Response.json({ Browser: "StubChrome/1.0", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/stub` });
if (server.upgrade(req)) return undefined;
return new Response("no", { status: 404 });
  },
  websocket: {
message(ws, msg) {
  let m;
  try { m = JSON.parse(String(msg)); } catch { return; }
  const p = m.params || {};
  const reply = (result) => ws.send(JSON.stringify({ id: m.id, result }));
  switch (m.method) {
    case "Page.enable":
    case "Runtime.enable":
    case "Network.enable":
    case "Log.enable": reply({}); break;
    case "Page.captureScreenshot": reply({ data: png1x1 }); break;
    case "Input.dispatchMouseEvent":
    case "Input.insertText": reply({}); break;
    case "Runtime.evaluate": {
      const e = String(p.expression || "");
      if (e.includes("INTERACTIVE")) {
        reply({ result: { type: "object", value: { elements: [
          { id: 1, label: "Push Me", selector: "#push", role: "button", box: [10, 50, 130, 90], center: [70, 70] },
          { id: 2, label: "Your name", selector: "#name", role: "textbox", box: [10, 110, 210, 140], center: [110, 125] },
          { id: 3, label: "Docs link", selector: "#docs", role: "link", box: [10, 160, 110, 184], center: [60, 172] },
        ], viewport: { width: 1280, height: 720 }, canvasRatio: 0 } } });
      } else if (e.includes("elementFromPoint")) {
        reply({ result: { type: "object", value: { text: "Push Me", selector: "#push" } } });
      } else {
        reply({ result: { type: "string", value: "Stub" } });
      }
      break;
    }
    default: reply({});
  }
},
  },
});
"##;
    let stub_path = dir.join("vis-cdp-stub.mjs");
    std::fs::write(&stub_path, stub_source).unwrap();
    let mut cdp_child = std::process::Command::new("bun")
        .arg(&stub_path)
        .env("CDP_PORT", cdp_port.to_string())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn bun vis cdp stub");
    let mut ready = false;
    for _ in 0..50 {
        if std::net::TcpStream::connect(("127.0.0.1", cdp_port)).is_ok() {
            ready = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(ready, "vis cdp stub did not start on port {cdp_port}");
    std::env::set_var("SUPERAGENT_CDP_PORT", cdp_port.to_string());

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    let cases: &[(&str, &str, &str)] = &[
        ("vis status please", "visflow-001", "vis-status-ok"),
        ("vis setup please", "visflow-002", "vis-setup-ok"),
        ("vis perceive dom please", "visflow-003", "vis-perceive-ok"),
        ("vis click id please", "visflow-004", "vis-click-ok"),
        ("vis type id please", "visflow-005", "vis-type-ok"),
        ("vis audit please", "visflow-006", "vis-audit-ok"),
        ("vis verify please", "visflow-007", "vis-verify-ok"),
        ("vis click label please", "visflow-008", "vis-label-ok"),
        ("vis unknown command please", "visflow-009", "vis-unknown-ok"),
        ("vis bad payload please", "visflow-010", "vis-payload-ok"),
        ("vision to code file please", "visflow-011", "vis-tocode-ok"),
        ("vision to code missing please", "visflow-012", "vis-tocode-missing-ok"),
        ("vision to code empty please", "visflow-013", "vis-tocode-empty-ok"),
    ];
    for (message, cmid, marker) in cases {
        let out = run_turn(&mut engine, message, cmid);
        assert!(out.contains(marker), "{message} assembled: {out}");
    }
    unsubscribe_events(sub_id);
    let _ = cdp_child.kill();
    std::env::remove_var("SUPERAGENT_CDP_PORT");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn studio_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    // Seed a Studio project + completed job + real tiny MP4 artifact.
    let root_canon = std::fs::canonicalize(&dir)
        .unwrap()
        .to_string_lossy()
        .replace('\\', "/");
    let projects_dir = dir.join(".superagent/studio/projects");
    std::fs::create_dir_all(&projects_dir).unwrap();
    let project = serde_json::json!({
        "schemaVersion": 1,
        "id": "studio-0123456789abcdef0123",
        "workspaceRoot": root_canon,
        "name": "Slice66 Fixture",
        "revision": 3,
        "createdAt": "2026-12-14T00:00:00.000Z",
        "updatedAt": "2026-12-14T00:00:00.000Z",
        "composition": {
            "width": 640, "height": 360,
            "fps": {"numerator": 30, "denominator": 1},
            "durationFrames": 300, "background": "#171B28",
            "layers": [{
                "id": "title", "kind": "text", "text": "Hello66",
                "x": 10, "y": 20, "width": 200, "height": 40,
                "rotation": 0, "opacity": 1, "fill": "#FFFFFF",
                "fontSize": 32, "fontFamily": "Arial",
                "tracks": [{"property": "opacity", "keyframes": [
                    {"frame": 0, "value": 0, "easing": "easeInOut"},
                    {"frame": 24, "value": 1}
                ]}]
            }],
            "tracks": [{"id": "vtrack", "clips": [
                {"id": "clip1", "layerId": "title", "name": "Clip1", "startFrame": 0, "durationFrames": 120, "trimInFrames": 0, "trimOutFrames": 0},
                {"id": "clip2", "layerId": "title", "name": "Clip2", "startFrame": 120, "durationFrames": 120, "trimInFrames": 0, "trimOutFrames": 0}
            ]}]
        }
    });
    std::fs::write(
        projects_dir.join("studio-0123456789abcdef0123.json"),
        format!("{}\n", serde_json::to_string_pretty(&project).unwrap()),
    )
    .unwrap();
    let renders_dir = dir.join(".superagent/studio/renders");
    std::fs::create_dir_all(&renders_dir).unwrap();
    let job_id = "studiojob-0123456789abcdef01234567";
    let mp4_path = renders_dir.join(format!("{}.mp4", job_id));
    let ffmpeg_status = std::process::Command::new("ffmpeg")
        .args([
            "-y", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", "color=c=red:s=640x360:d=2:r=30",
            "-c:v", "libx264", "-pix_fmt", "yuv420p",
        ])
        .arg(&mp4_path)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    assert!(
        matches!(ffmpeg_status, Ok(s) if s.success()) && mp4_path.is_file(),
        "seed mp4 generation failed: {ffmpeg_status:?}"
    );
    let mp4_bytes = std::fs::metadata(&mp4_path).unwrap().len();
    let jobs_dir = dir.join(".superagent/studio/jobs");
    std::fs::create_dir_all(&jobs_dir).unwrap();
    let job = serde_json::json!({
        "schemaVersion": 1,
        "id": job_id,
        "workspaceRoot": root_canon,
        "projectId": "studio-0123456789abcdef0123",
        "revision": 3,
        "status": "completed",
        "profile": {"frameCount": 300, "width": 640, "height": 360, "fps": "30/1"},
        "framesCompleted": 300,
        "createdAt": "2026-12-14T00:00:00.000Z",
        "updatedAt": "2026-12-14T00:01:00.000Z",
        "artifact": {
            "path": format!("{}/.superagent/studio/renders/{}.mp4", root_canon.trim_end_matches('/'), job_id),
            "bytes": mp4_bytes,
            "sha256": "0".repeat(64)
        }
    });
    std::fs::write(
        jobs_dir.join(format!("{}.json", job_id)),
        format!("{}\n", serde_json::to_string_pretty(&job).unwrap()),
    )
    .unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    let cases: &[(&str, &str, &str)] = &[
        ("stu list projects please", "stuflow-001", "stu-list-ok"),
        ("stu inspect project please", "stuflow-002", "stu-inspect-ok"),
        ("stu edit text please", "stuflow-003", "stu-edit-ok"),
        ("stu edit text please", "stuflow-004", "stu-edit-ok"),
        ("stu clip split please", "stuflow-005", "stu-clip-ok"),
        ("stu inspect again please", "stuflow-006", "stu-inspect5-ok"),
        ("stu edit conflict please", "stuflow-007", "stu-conflict-ok"),
        ("stu status job please", "stuflow-008", "stu-status-note-ok"),
        ("stu upscale project please", "stuflow-009", "stu-upscale-ok"),
        ("stu inspect again please", "stuflow-010", "stu-inspect6-ok"),
        ("stu upscale artifact please", "stuflow-011", "stu-artifact-ok"),
        ("stu upscale none please", "stuflow-012", "stu-upscale-none-ok"),
        ("stu desktop focus please", "stuflow-013", "stu-focus-ok"),
        ("stu generate bad please", "stuflow-014", "stu-gen-bad-ok"),
        ("stu generate valid please", "stuflow-015", "stu-gen-ok"),
        ("stu revise bad please", "stuflow-016", "stu-revise-bad-ok"),
        ("stu bad job please", "stuflow-017", "stu-jobid-ok"),
        ("stu inspect missing please", "stuflow-018", "stu-inspect-missing-ok"),
        ("stu screenshot please", "stuflow-019", "stu-shot-ok"),
    ];
    for (message, cmid, marker) in cases {
        let out = run_turn(&mut engine, message, cmid);
        assert!(out.contains(marker), "{message} assembled: {out}");
    }
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cli_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let stub_path = dir.join("cli-stub67.mjs");
    std::fs::write(
        &stub_path,
        "console.log('stub67 ready conversation_id=sess_stub67');\nlet buf = '';\nprocess.stdin.setEncoding('utf8');\nprocess.stdin.on('data', (d) => { buf += d; let idx; while ((idx = buf.indexOf('\\n')) >= 0) { const line = buf.slice(0, idx); buf = buf.slice(idx + 1); console.log('ECHO:' + line); } });\nprocess.stdin.on('end', () => { if (buf.trim()) console.log('ECHO:' + buf.trim()); });\n",
    )
    .unwrap();
    std::env::set_var(
        "SUPERAGENT_TEST_CLI_STUB",
        stub_path.to_string_lossy().replace('\\', "/"),
    );

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    let cases: &[(&str, &str, &str)] = &[
        ("cli list please", "cliflow-001", "cli-list-ok"),
        ("cli delegate sync please", "cliflow-002", "cli-delegate-ok"),
        ("cli delegate start please", "cliflow-003", "cli-start-ok"),
        ("cli job get please", "cliflow-004", "cli-get-ok"),
        ("cli job tail please", "cliflow-005", "cli-tail-ok"),
        ("cli job jobs please", "cliflow-006", "cli-jobs-ok"),
        ("cli job cancel please", "cliflow-007", "cli-cancel-ok"),
        ("cli session create please", "cliflow-008", "cli-create-ok"),
        ("cli session send please", "cliflow-009", "cli-session-ok"),
        ("cli session list please", "cliflow-010", "cli-sessions-ok"),
        ("cli session tail please", "cliflow-011", "cli-session-tail-ok"),
        ("cli session kill please", "cliflow-012", "cli-kill-ok"),
        ("cli profile list please", "cliflow-013", "cli-profile-ok"),
        ("cli delegate bad please", "cliflow-014", "cli-badprompt-ok"),
        ("cli unknown action please", "cliflow-015", "cli-unknown-ok"),
        ("cli dag please", "cliflow-016", "cli-dag-ok"),
    ];
    for (message, cmid, marker) in cases {
        let out = run_turn(&mut engine, message, cmid);
        assert!(out.contains(marker), "{message} assembled: {out}");
    }
    unsubscribe_events(sub_id);
    std::env::remove_var("SUPERAGENT_TEST_CLI_STUB");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
#[ignore = "requires a real Windows desktop with an actionable UIA window; run with --ignored"]
fn desk_flow() {
    if !cfg!(windows) {
        return;
    }
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    // Pick a real window with at least one actionable textbox/button element.
    let actionable_roles = ["textbox", "button", "link", "checkbox", "radio", "combobox", "tab"];
    let mut chosen: Option<(i64, String)> = None;
    let mut windows_all = desk_list_windows_raw().unwrap_or_default();
    // Prefer the foreground window (input sessions require it), then others.
    windows_all.sort_by_key(|w| {
        if w.get("active") == Some(&Value::Bool(true)) {
            0
        } else {
            1
        }
    });
    for w in &windows_all {
        let pid = w.get("pid").and_then(|v| v.as_i64()).unwrap_or(0);
        let native = w
            .get("nativeId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let hwnd: i64 = native.parse().unwrap_or(0);
        if hwnd <= 0 {
            continue;
        }
        let raw = desk_uia_elements(hwnd);
        let has = raw.iter().any(|e| {
            e.get("enabled") == Some(&Value::Bool(true))
                && actionable_roles.contains(
                    &desk_role_of(e.get("role").and_then(|v| v.as_str()).unwrap_or("")).as_str(),
                )
        });
        if has {
            chosen = Some((pid, native));
            break;
        }
    }
    let Some((tpid, tnative)) = chosen else {
        eprintln!("desk_flow: no real window with actionable UIA elements; skipping (requires a desktop)");
        return;
    };
    std::env::set_var(
        "SUPERAGENT_TEST_DESK_TARGET",
        format!("{}|{}", tpid, tnative),
    );

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    let cases: &[(&str, &str, &str)] = &[
        ("desk probe please", "deskflow-001", "desk-probe-ok"),
        ("desk list windows please", "deskflow-002", "desk-list-ok"),
        ("desk inspect pending please", "deskflow-003", "desk-pending-ok"),
        ("desk inspect approved please", "deskflow-004", "desk-inspect-ok"),
        ("desk focus please", "deskflow-005", "desk-focus-ok"),
        ("desk open pending please", "deskflow-006", "desk-pending-ok"),
        ("desk open approved please", "deskflow-007", "desk-open-ok"),
        ("desk open view pending please", "deskflow-007b", "desk-pending-ok"),
        ("desk open view approved please", "deskflow-007c", "desk-open-ok"),
        ("desk snapshot please", "deskflow-008", "desk-snapshot-ok"),
        ("desk click element please", "deskflow-009", "desk-input-ok"),
        ("desk stale action please", "deskflow-010", "desk-stale-ok"),
        ("desk close session please", "deskflow-011", "desk-close-ok"),
        ("desk monitors please", "deskflow-012", "desk-monitors-ok"),
        ("desk apps please", "deskflow-013", "desk-apps-ok"),
        ("desk raw coords please", "deskflow-014", "desk-coords-ok"),
        ("desk bad token please", "deskflow-015", "desk-target-ok"),
    ];
    for (message, cmid, marker) in cases {
        let out = run_turn(&mut engine, message, cmid);
        assert!(out.contains(marker), "{message} assembled: {out}");
        if *message == "desk snapshot please" {
            // Capture the first actionable element + revision/hash for the click turn.
            let token = desk_test_view_token();
            let store = desk_sessions().lock().unwrap();
            let sess = store.get(&token).expect("session after snapshot");
            let schema = sess.schema.clone().expect("schema after snapshot");
            let rev = schema
                .pointer("/screenshot/revision")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let hash = schema
                .pointer("/screenshot/sha256")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let elements = schema
                .get("elements")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let el = elements
                .iter()
                .find(|e| {
                    e.get("actionable") == Some(&Value::Bool(true))
                        && ["textbox", "button", "link", "checkbox", "radio", "combobox", "tab"]
                            .contains(&e.get("role").and_then(|v| v.as_str()).unwrap_or(""))
                })
                .or_else(|| {
                    elements
                        .iter()
                        .find(|e| e.get("actionable") == Some(&Value::Bool(true)))
                })
                .expect("actionable element in snapshot");
            let el_id = el.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            std::env::set_var(
                "SUPERAGENT_TEST_DESK_ELEMENT",
                format!("{}|{}|{}", el_id, rev, hash),
            );
        }
    }
    unsubscribe_events(sub_id);
    std::env::remove_var("SUPERAGENT_TEST_DESK_TARGET");
    std::env::remove_var("SUPERAGENT_TEST_DESK_ELEMENT");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn alias_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    let cases: &[(&str, &str, &str)] = &[
        ("alias write please", "aliasflow-001", "alias-write-ok"),
        ("alias read please", "aliasflow-002", "alias-read-ok"),
        ("alias read offset please", "aliasflow-003", "alias-read-offset-ok"),
        ("alias edit please", "aliasflow-004", "edited-ok"),
        ("alias read edited please", "aliasflow-005", "alias-edit-ok"),
        ("alias grep please", "aliasflow-006", "alias-grep-ok"),
        ("alias bash please", "aliasflow-007", "alias-bash-ok"),
        ("alias write to file please", "aliasflow-008", "alias-wtf-ok"),
        ("alias write to file bad please", "aliasflow-009", "alias-wtf-bad-ok"),
    ];
    for (message, cmid, marker) in cases {
        let out = run_turn(&mut engine, message, cmid);
        assert!(out.contains(marker), "{message} assembled: {out}");
    }
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn prompt_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::write(
        dir.join("package.json"),
        serde_json::json!({
            "name": "prompt-fixture",
            "version": "1.2.3",
            "packageManager": "bun@1.1.0",
            "scripts": {"test": "bun test"},
            "dependencies": {"alpha": "1.0.0", "beta": "2.0.0"}
        })
        .to_string(),
    )
    .unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let chat_resp = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "prompt check please",
                "sessionId": sid,
                "clientMessageId": "promptflow-001",
            }),
        ),
    );
    assert_eq!(chat_resp["status"], 200, "chat: {chat_resp}");
    let _events = collect_events(&rx, 30, completed);
    unsubscribe_events(sub_id);

    let reqs = captured.lock().unwrap().join("\n---REQ---\n");
    for needle in [
        "EXECUTION CONTRACT (INSTRUCTION FIDELITY",
        "POST_CHANGE_INTEGRITY",
        "READ_BUDGET",
        "BATCH_OPS",
        "VISION_MODEL_OFFER",
        "VISION_TO_CODE:",
        "CLI BRIDGE",
        "REMEMBER (LONG-TERM MEMORY)",
        "SESSION INSPECTION",
        "LOGIC GATES",
        "PROTECT_PROCESS",
        "EXECUTION_ORDER",
        "ACTIVE_PROCESS_AWARENESS",
        "FILE_CALLS",
        "MEDIA_ROUTING",
        "BROWSER_TRANSPORT",
        "CREATIVE PROBLEM SOLVING",
        "CONTEXT HYGIENE",
        "ZERO_DEFECT",
        "# RUNTIME",
        "Shell: enabled | Write: enabled | Network: enabled | Subagents: enabled",
        "Verification: runtime | Platform: ",
        "Project runtime: bun",
        "package manager: bun",
        "tests: `bun run test`",
        "# SKILL DISCOVERY",
        "ON-DEMAND: These are never preloaded",
        "- Dependencies: alpha, beta",
    ] {
        assert!(reqs.contains(needle), "captured prompt missing: {needle}");
    }
    if cfg!(windows) {
        assert!(
            reqs.contains("ACTIVE SHELL: PowerShell"),
            "windows shell prompt line missing"
        );
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn mode_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::write(dir.join("mode69.txt"), "mode69content\n").unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    // Default (unset) mode prompt guidance is implement.
    let out0 = run_turn(&mut engine, "mode gate read please", "modeflow-000");
    assert!(out0.contains("mode-read-ok"), "assembled: {out0}");
    let cases: &[(&str, &str, &str)] = &[
        ("mode gate ask please", "modeflow-001", "mode-ask-set-ok"),
        ("mode gate write please", "modeflow-002", "mode-blocked-ok"),
        ("mode gate read please", "modeflow-003", "mode-read-ok"),
        ("mode gate implement please", "modeflow-004", "mode-impl-ok"),
        ("mode gate write ok please", "modeflow-005", "mode-write-ok"),
    ];
    for (message, cmid, marker) in cases {
        let out = run_turn(&mut engine, message, cmid);
        assert!(out.contains(marker), "{message} assembled: {out}");
    }
    unsubscribe_events(sub_id);

    let reqs = captured.lock().unwrap().join("\n---REQ---\n");
    assert!(
        reqs.contains("# ACTIVE MODE: implement"),
        "implement guidance missing from captured prompt"
    );
    assert!(
        reqs.contains("# ACTIVE MODE: ask"),
        "ask guidance missing from captured prompt"
    );
    assert!(
        reqs.contains("Do not edit or execute mutating commands"),
        "ask guidance text missing from captured prompt"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn ws_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let cdp_port: u16 = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let stub_source = r##"const port = Number(process.env.CDP_PORT || 19222);
let seq = 0;
let targets = [
  { id: "t1", type: "page", title: "Example Domain", url: "https://example.com/", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/t1` },
  { id: "t2", type: "page", title: "Sign in - Google Accounts", url: "https://accounts.google.com/servicelogin", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/t2` },
  { id: "t3", type: "page", title: "Stub Doc", url: "https://docs.google.com/document/d/abc123XYZ/edit", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/t3` },
  { id: "t4", type: "page", title: "Stub Sheet", url: "https://docs.google.com/spreadsheets/d/sheet123XYZ/edit?gid=0", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/t4` },
];
Bun.serve({
  port,
  fetch(req, server) {
const url = new URL(req.url);
if (url.pathname === "/json/list") return Response.json(targets);
if (url.pathname === "/json/version") return Response.json({ Browser: "StubChrome/1.0", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/stub` });
if (server.upgrade(req, { data: { tid: url.pathname.split("/").pop() } })) return undefined;
return new Response("no", { status: 404 });
  },
  websocket: {
message(ws, msg) {
  let m;
  try { m = JSON.parse(String(msg)); } catch { return; }
  const p = m.params || {};
  const reply = (result) => ws.send(JSON.stringify({ id: m.id, result }));
  const tid = (ws.data && ws.data.tid) || "t1";
  const target = targets.find(t => t.id === tid) || targets[0];
  switch (m.method) {
    case "Target.createTarget": {
      const id = "t-new" + (++seq);
      targets.push({ id, type: "page", title: "Temp", url: p.url || "about:blank", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}` });
      reply({ targetId: id });
      break;
    }
    case "Target.closeTarget": targets = targets.filter(t => t.id !== p.targetId); reply({ success: true }); break;
    case "Page.enable":
    case "Runtime.enable":
    case "Network.enable":
    case "Log.enable": reply({}); break;
    case "Network.getCookies": reply({ cookies: [] }); break;
    case "Runtime.evaluate": {
      const e = String(p.expression || "");
      if (e.includes("SUPERAGENT_WS_PROBE")) {
        reply({ result: { value: { url: target.url, title: target.title, bodyText: "stub body text", headings: "" } } });
      } else if (e.includes("SUPERAGENT_WS_DOCS")) {
        reply({ result: { value: { kind: "google_docs", title: "Stub Doc", bodyText: "Hello docs world\nSecond line", blocks: [{ type: "paragraph", text: "Hello docs world" }], completeCandidate: false, verificationScope: "dom_text", verificationScopes: { text_content: "unverified" }, warnings: [] } } });
      } else if (e.includes("SUPERAGENT_WS_SHEETS")) {
        reply({ result: { value: { kind: "google_sheets", title: "Stub Sheet", sheets: [{ name: "Sheet1", rows: [["A1", "B1"], ["A2", "B2"]], status: "verified" }], completeCandidate: true, warnings: [] } } });
      } else if (e.includes("querySelectorAll('iframe')")) {
        reply({ result: { value: true } });
      } else {
        reply({ result: { value: "Stub" } });
      }
      break;
    }
    default: reply({});
  }
},
  },
});
"##;
    let stub_path = dir.join("ws-cdp-stub.mjs");
    std::fs::write(&stub_path, stub_source).unwrap();
    let mut cdp_child = std::process::Command::new("bun")
        .arg(&stub_path)
        .env("CDP_PORT", cdp_port.to_string())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn bun ws cdp stub");
    let mut ready = false;
    for _ in 0..50 {
        if std::net::TcpStream::connect(("127.0.0.1", cdp_port)).is_ok() {
            ready = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(ready, "ws cdp stub did not start on port {cdp_port}");
    std::env::set_var("SUPERAGENT_CDP_PORT", cdp_port.to_string());

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    let cases: &[(&str, &str, &str)] = &[
        ("wsx unknown please", "wsflow-001", "ws-unknown-ok"),
        ("wsx login please", "wsflow-002", "ws-login-ok"),
        ("wsx docs please", "wsflow-003", "ws-docs-ok"),
        ("wsx sheets please", "wsflow-004", "ws-sheets-ok"),
        ("wsx sheets page please", "wsflow-005", "ws-page-ok"),
    ];
    for (message, cmid, marker) in cases {
        let out = run_turn(&mut engine, message, cmid);
        assert!(out.contains(marker), "{message} assembled: {out}");
    }
    unsubscribe_events(sub_id);
    let _ = cdp_child.kill();
    std::env::remove_var("SUPERAGENT_CDP_PORT");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn compaction_fidelity_unit() {
    // Threshold math (TS compactionThreshold.ts): reserve + anthropic cap.
    assert_eq!(compute_threshold_full(128_000, 0, 1.0, false), 102_400);
    assert_eq!(compute_threshold_full(128_000, 0, 0.9, false), 92_160);
    assert_eq!(compute_threshold_full(20_000, 0, 1.0, true), 16_000);
    assert_eq!(compute_threshold_full(20_000, 0, 1.0, false), 14_000);
    assert_eq!(compute_threshold(128_000, 0), 102_400);
    assert_eq!(compute_threshold_full(0, 0, 1.0, false), 102_400);

    // Context checkpoint + preserve + validate (ContextContinuity port).
    let src = vec![
        serde_json::json!({"role": "user", "content": "Please implement the parser in src/parser.rs"}),
        serde_json::json!({"role": "assistant", "content": "Decision: use recursive descent\n- [x] wrote src/parser.rs\n- [ ] add tests for src/parser.rs\nBlocked on external schema approval\nTests passed for src/parser.rs"}),
    ];
    let checkpoint = build_context_checkpoint(&src);
    assert_eq!(checkpoint.goal, "Please implement the parser in src/parser.rs");
    assert!(checkpoint.decisions.iter().any(|d| d.contains("Decision: use recursive descent")), "{:?}", checkpoint.decisions);
    assert!(checkpoint.completed.iter().any(|d| d.contains("[x]")), "{:?}", checkpoint.completed);
    assert!(checkpoint.pending.iter().any(|d| d.contains("[ ]")), "{:?}", checkpoint.pending);
    assert!(checkpoint.blockers.iter().any(|d| d.contains("Blocked")), "{:?}", checkpoint.blockers);
    assert!(checkpoint.files.iter().any(|f| f.contains("src/parser.rs")), "{:?}", checkpoint.files);
    assert!(checkpoint.verification.iter().any(|v| v.contains("Tests passed")), "{:?}", checkpoint.verification);

    let mut target = vec![
        serde_json::json!({"role": "user", "content": "Please implement the parser in src/parser.rs"}),
        serde_json::json!({
            "role": "user",
            "content": "[System Conversation Summary]:\nshort summary without facts"
        }),
    ];
    preserve_context_facts(&src, &mut target);
    let preserved_text = content_text_of(&target[1]);
    assert!(preserved_text.contains("Preserved facts from older context"), "{preserved_text}");
    assert!(preserved_text.contains("Decision: use recursive descent"), "{preserved_text}");
    let (passed, score, missing, _warnings) = validate_compaction_quality(&src, &target);
    assert!(passed, "missing={missing:?} score={score}");
    assert!(score >= 90, "score={score}");

    // Reserve persistence: latest used_fallback row drives 0.9.
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (_dir, config_dir, _captured, _port) = fixture();
    let sid = "compaction-reserve-session";
    assert_eq!(compaction_reserve_for(sid), 1.0);
    let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
    ensure_compaction_fallback_column(&conn);
    conn.execute(
        "INSERT INTO compaction_events (id,session_id,timestamp,strategy,messages_before,messages_after,tokens_before,tokens_after,summary,summary_tokens,reason,used_fallback) VALUES ('t1',?1,100,'summarization',10,5,1000,500,'s',10,'token_threshold',1)",
        rusqlite::params![sid],
    )
    .unwrap();
    drop(conn);
    assert_eq!(compaction_reserve_for(sid), 0.9);
}

#[test]
fn compact_persist_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    {
        let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
        for seq in 0..40 {
            let role = if seq % 2 == 0 { "user" } else { "assistant" };
            let content = format!("filler-{seq} {}", "x".repeat(2000));
            conn.execute(
                "INSERT INTO messages (session_id, role, content, timestamp, sequence_order) VALUES (?1,?2,?3,?4,?5)",
                rusqlite::params![sid, role, content, 1000 + seq, seq],
            )
            .unwrap();
        }
    }
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    for (message, cmid) in [("hello there", "ctx75-001"), ("second hello", "ctx75-002")] {
        let chat = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat["status"], 200, "chat {cmid}: {chat}");
        let _events = collect_events(&rx, 30, completed);
    }
    unsubscribe_events(sub_id);

    let requests = captured.lock().unwrap().clone();
    let summarize_count = requests
        .iter()
        .filter(|r| r.contains("summarizes conversation history"))
        .count();
    assert_eq!(summarize_count, 1, "summarize calls across two turns: {summarize_count}");
    let main_req = requests.last().expect("main request captured");
    assert!(main_req.contains("SUMMARY-TEXT"), "stored summary reused in second turn");
    assert!(main_req.contains("second hello"), "new turn message present in second turn");
    assert!(!main_req.contains("filler-39"), "summarized tail absent in second turn");
    assert!(!main_req.contains("filler-0 "), "summarized prefix absent in second turn");

    let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
    ensure_compaction_fallback_column(&conn);
    let through: i64 = conn
        .query_row(
            "SELECT through_seq FROM compaction_events WHERE session_id = ?1 ORDER BY timestamp DESC LIMIT 1",
            rusqlite::params![sid],
            |r| r.get(0),
        )
        .unwrap_or(0);
    assert!(through > 0, "through_seq watermark recorded: {through}");
    let session_path: String = conn
        .query_row(
            "SELECT file_path FROM sessions WHERE id = ?1",
            rusqlite::params![sid],
            |r| r.get(0),
        )
        .expect("session row path");
    let ledger = std::fs::read_to_string(format!("{session_path}.ledger.md"))
        .expect("work ledger written on compaction");
    assert!(ledger.contains("# Work ledger"), "ledger header: {ledger}");
    assert!(ledger.contains("SUMMARY-TEXT"), "summary missing from ledger: {ledger}");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn subagent_prompt_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::write(dir.join("AGENTS.md"), "MARKER-XYZZY\n").unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    for (message, cmid) in [
        ("define a seeker subagent please", "subprompt-001"),
        ("delegate search for marker please", "subprompt-002"),
    ] {
        let chat = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat["status"], 200, "chat {cmid}: {chat}");
        let _events = collect_events(&rx, 30, completed);
    }
    unsubscribe_events(sub_id);

    let reqs = captured.lock().unwrap().join("\n---REQ---\n");
    for needle in [
        "# DECISION RIGHTS",
        "SUBAGENT: Execute only the assigned atomic objective and file scope.",
        "# PARENT APPROVAL (request_parent_approval)",
        "MAX 3 requests per subagent",
        "# REPORT",
        "SUBAGENT REPORT",
        "MEMORY_CANDIDATES",
        "Terminal/shell execution DISABLED for this request.",
    ] {
        assert!(reqs.contains(needle), "captured subagent prompt missing: {needle}");
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn anthropic_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    // Point the stub provider profile at the Anthropic transport.
    let cfg_path = format!("{config_dir}/model-config.json");
    let mut cfg: Value = serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
    if let Some(providers) = cfg.get_mut("providers").and_then(|v| v.as_array_mut()) {
        for p in providers.iter_mut() {
            if p.get("id").and_then(|v| v.as_str()) == Some("stub-prov") {
                p["provider"] = Value::String("anthropic".to_string());
            }
        }
    }
    std::fs::write(&cfg_path, cfg.to_string()).unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::write(dir.join("AGENTS.md"), "ANTHROPIC-MARKER-78\n").unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let chat_resp = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "anthropic check please",
                "sessionId": sid,
                "clientMessageId": "anthropic-001",
            }),
        ),
    );
    assert_eq!(chat_resp["status"], 200, "chat: {chat_resp}");
    let events = collect_events(&rx, 30, completed);
    let assembled = assembled_of(&events);
    unsubscribe_events(sub_id);
    assert!(assembled.contains("ANTHROPIC-DONE"), "assembled: {assembled}");

    let reqs = captured.lock().unwrap().clone();
    let anthropic_reqs: Vec<&String> = reqs
        .iter()
        .filter(|r| r.contains("/v1/messages"))
        .collect();
    assert_eq!(anthropic_reqs.len(), 2, "anthropic rounds: {}", anthropic_reqs.len());
    let joined = anthropic_reqs.iter().map(|s| s.as_str()).collect::<Vec<_>>().join("\n---REQ---\n");
    assert!(joined.contains("x-api-key:"), "x-api-key header present");
    assert!(
        joined.contains("\"max_tokens\":4096"),
        "AI SDK default max_tokens present"
    );
    assert!(joined.contains("\"cache_control\""), "cache_control present");
    assert!(joined.contains("\"tool_result\""), "tool_result block present");
    assert!(joined.contains("toolu_1"), "tool_use id carried");
    assert!(joined.contains("ANTHROPIC-MARKER-78"), "tool result content carried");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn gemini_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    // Point the stub provider profile at the Gemini transport.
    let cfg_path = format!("{config_dir}/model-config.json");
    let mut cfg: Value = serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
    if let Some(providers) = cfg.get_mut("providers").and_then(|v| v.as_array_mut()) {
        for p in providers.iter_mut() {
            if p.get("id").and_then(|v| v.as_str()) == Some("stub-prov") {
                p["provider"] = Value::String("gemini".to_string());
            }
        }
    }
    std::fs::write(&cfg_path, cfg.to_string()).unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::write(dir.join("AGENTS.md"), "GEMINI-MARKER-79\n").unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let chat_resp = dispatch(
        &mut engine,
        post(
            "/api/chat",
            serde_json::json!({
                "message": "gemini check please",
                "sessionId": sid,
                "clientMessageId": "gemini-001",
            }),
        ),
    );
    assert_eq!(chat_resp["status"], 200, "chat: {chat_resp}");
    let events = collect_events(&rx, 30, completed);
    let assembled = assembled_of(&events);
    unsubscribe_events(sub_id);
    assert!(assembled.contains("GEMINI-DONE"), "assembled: {assembled}");

    let reqs = captured.lock().unwrap().clone();
    let gemini_reqs: Vec<&String> = reqs
        .iter()
        .filter(|r| r.contains("streamGenerateContent"))
        .collect();
    assert_eq!(gemini_reqs.len(), 2, "gemini rounds: {}", gemini_reqs.len());
    let joined = gemini_reqs.iter().map(|s| s.as_str()).collect::<Vec<_>>().join("\n---REQ---\n");
    assert!(joined.contains("x-goog-api-key:"), "x-goog-api-key header present");
    assert!(joined.contains("\"functionDeclarations\""), "functionDeclarations present");
    assert!(joined.contains("\"functionResponse\""), "functionResponse block present");
    assert!(joined.contains("\"functionCall\""), "functionCall carried in history");
    assert!(joined.contains("\"systemInstruction\""), "systemInstruction present");
    assert!(joined.contains("GEMINI-MARKER-79"), "tool result content carried");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn contextbuilder_notices_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let mut overview = String::from("OVERVIEW-HEAD-MARKER\n");
    for i in 0..70 {
        overview.push_str(&format!("overview filler line {i}\n"));
    }
    overview.push_str("OVERVIEW-TAIL-AFTER-60\n");
    std::fs::write(dir.join("AGENTS.md"), overview).unwrap();

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };
    let joined_since = |from: usize| -> String {
        let reqs = captured.lock().unwrap().clone();
        reqs.iter().skip(from).cloned().collect::<Vec<_>>().join("\n---REQ---\n")
    };

    // Turn 1: pdf keyword -> PDF task module; brain session created;
    // execution guidance + workspace boundary present.
    let out1 = run_turn(&mut engine, "ctxbuild80 pdf check please", "ctxbuild80-001");
    assert!(out1.contains("ctxbuild80-ok"), "turn1 assembled: {out1}");
    let after1 = captured.lock().unwrap().len();
    let joined1 = joined_since(0);
    assert!(
        joined1.contains("\u{1F4C4} PROJECT SPECIFICATIONS (agents.md):"),
        "TS overview label missing"
    );
    assert!(
        joined1.contains("OVERVIEW-TAIL-AFTER-60"),
        "workspace agents.md must be injected in full, not cut at 60 lines"
    );
    assert!(joined1.contains("BRAIN_WORKSPACE:"), "brain workspace notice");
    assert!(joined1.contains("# PDF DOCUMENT WORKFLOW"), "pdf task module");
    assert!(joined1.contains("# EXECUTION AND STOP"), "execution guidance");
    assert!(joined1.contains("Iteration limit: unlimited"), "iteration limit");
    assert!(
        joined1.contains("ALL file operations MUST target paths inside this directory"),
        "workspace boundary"
    );

    // Seed brain scratchpad + artifact index; register a live bg process.
    let owner_hash: String = {
        use sha2::{Digest, Sha256};
        Sha256::digest(b"local-cli")
            .iter()
            .map(|b| format!("{:02x}", b))
            .collect::<String>()
            .chars()
            .take(24)
            .collect()
    };
    let brain_dir = Path::new(&config_dir)
        .join("brain")
        .join(&owner_hash)
        .join(&sid);
    assert!(
        brain_dir.join("manifest.json").exists(),
        "brain manifest created at {brain_dir:?}"
    );
    std::fs::create_dir_all(brain_dir.join("scratch")).unwrap();
    std::fs::write(
        brain_dir.join("scratch/scratchpad.md"),
        "SCRATCHPAD-MARKER-80\n",
    )
    .unwrap();
    std::fs::write(
        brain_dir.join("artifact-index.json"),
        serde_json::json!({"schemaVersion": 1, "records": [{"path": "artifacts/report80.md", "summary": "RESUME-SUMMARY-80", "tags": [], "bytes": 1, "sha256": "x"}]}).to_string(),
    )
    .unwrap();
    {
        let mut guard = state().lock().unwrap();
        guard.background.push(BgProc {
            id: "bg-ctx80".to_string(),
            session_id: sid.clone(),
            pid: 0,
            command: "sleep-ctx80".to_string(),
            cwd: ws.clone(),
            log_path: String::new(),
            child: None,
            stdin: None,
            exit_code: None,
            has_exited: false,
            on_exit: None,
            restart_attempts: 0,
        });
    }

    // Turn 2: continuation word reuses previous user text (pdf) for task
    // modules; brain resume/scratchpad + running processes appear.
    let out2 = run_turn(&mut engine, "lanjut", "ctxbuild80-002");
    assert!(out2.contains("ctxbuild80-ok") || out2.contains("Hello"), "turn2 assembled: {out2}");
    let after2 = captured.lock().unwrap().len();
    let joined2 = joined_since(after1);
    assert!(joined2.contains("# PDF DOCUMENT WORKFLOW"), "continuation pdf module");
    assert!(joined2.contains("SCRATCHPAD:"), "scratchpad section");
    assert!(joined2.contains("SCRATCHPAD-MARKER-80"), "scratchpad content");
    assert!(joined2.contains("BRAIN_PREVIOUS_ARTIFACTS"), "brain resume notice");
    assert!(joined2.contains("RESUME-SUMMARY-80"), "resume summary");
    assert!(joined2.contains("# RUNNING PROCESSES"), "running processes notice");
    assert!(joined2.contains("bg-ctx80"), "bg id listed");
    assert!(joined2.contains("sleep-ctx80"), "bg command listed");

    // Turn 3: plain message -> no PDF module; brain + bg persist.
    let out3 = run_turn(&mut engine, "ctxbuild80 plain check please", "ctxbuild80-003");
    assert!(out3.contains("ctxbuild80-ok"), "turn3 assembled: {out3}");
    let joined3 = joined_since(after2);
    assert!(!joined3.contains("# PDF DOCUMENT WORKFLOW"), "no pdf module on plain turn");
    assert!(joined3.contains("BRAIN_WORKSPACE:"), "brain notice persists");
    assert!(joined3.contains("# RUNNING PROCESSES"), "running notice persists");

    {
        let mut guard = state().lock().unwrap();
        guard.background.retain(|b| b.id != "bg-ctx80");
    }
    unsubscribe_events(sub_id);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn time_context_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str, tz: Option<&str>| -> String {
        let mut body = serde_json::json!({
            "message": message,
            "sessionId": sid,
            "clientMessageId": cmid,
        });
        if let Some(tz) = tz {
            body["browserTimeZone"] = Value::String(tz.to_string());
        }
        let chat_resp = dispatch(engine, post("/api/chat", body));
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };
    let latest_request = |from: usize| -> String {
        captured
            .lock()
            .unwrap()
            .iter()
            .skip(from)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n---REQ---\n")
    };

    // Turn 1: default config (timeContextEnabled absent) => block present
    // with the host zone and turn 1 position, elapsed unavailable.
    let out1 = run_turn(&mut engine, "time81 turn one", "tc81-001", None);
    assert!(out1.contains("Hello"), "turn1 assembled: {out1}");
    let after1 = captured.lock().unwrap().len();
    let req1 = latest_request(0);
    assert!(req1.contains("time-context"), "time block: {req1}");
    assert!(
        req1.contains("Time sampled while preparing turn 1:"),
        "turn 1 position"
    );
    assert!(req1.contains("Time zone in use: "), "host zone line");
    assert!(
        req1.contains("Elapsed since the preceding step context: unavailable."),
        "first turn elapsed"
    );
    assert!(
        req1.contains("Supersedes earlier snapshots"),
        "supersedes line"
    );

    // Turn 2: position advances and the elapsed clock is measured.
    let out2 = run_turn(&mut engine, "time81 turn two", "tc81-002", None);
    assert!(out2.contains("Hello"), "turn2 assembled: {out2}");
    let after2 = captured.lock().unwrap().len();
    let req2 = latest_request(after1);
    assert!(
        req2.contains("Time sampled while preparing turn 2:"),
        "turn 2 position"
    );
    assert!(
        req2.contains("Elapsed since the preceding step context:")
            && !req2.contains("Elapsed since the preceding step context: unavailable."),
        "turn 2 elapsed measured"
    );

    // Turn 3: client zone from the request body is authoritative.
    let out3 = run_turn(
        &mut engine,
        "time81 turn three",
        "tc81-003",
        Some("Asia/Jakarta"),
    );
    assert!(out3.contains("Hello"), "turn3 assembled: {out3}");
    let after3 = captured.lock().unwrap().len();
    let req3 = latest_request(after2);
    assert!(req3.contains("[Asia/Jakarta]"), "zoned timestamp: {req3}");
    assert!(
        req3.contains("Browser time zone for this request: Asia/Jakarta."),
        "browser zone line"
    );

    // Turn 4: an invalid zone is dropped (normalizeClientTimeZone) and the
    // host zone is used; the garbage never reaches the prompt.
    let out4 = run_turn(
        &mut engine,
        "time81 turn four",
        "tc81-004",
        Some("Not/AZone"),
    );
    assert!(out4.contains("Hello"), "turn4 assembled: {out4}");
    let after4 = captured.lock().unwrap().len();
    let req4 = latest_request(after3);
    assert!(!req4.contains("Not/AZone"), "invalid zone dropped: {req4}");
    assert!(
        req4.contains("Time sampled while preparing turn 4:"),
        "turn 4 position"
    );

    // Turn 5: explicit settings.timeContextEnabled=false removes the block.
    let cfg_path = Path::new(&config_dir).join("model-config.json");
    let mut cfg: Value =
        serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
    cfg["settings"]["timeContextEnabled"] = Value::Bool(false);
    std::fs::write(&cfg_path, cfg.to_string()).unwrap();
    let out5 = run_turn(&mut engine, "time81 turn five", "tc81-005", None);
    assert!(out5.contains("Hello"), "turn5 assembled: {out5}");
    let req5 = latest_request(after4);
    assert!(
        !req5.contains("Time sampled while preparing turn 5:"),
        "disabled block absent: {req5}"
    );

    // Restore enabled flag so subsequent unit tests sharing HostState config_dir stay isolated.
    cfg["settings"]["timeContextEnabled"] = Value::Bool(true);
    let _ = std::fs::write(&cfg_path, cfg.to_string());
    unsubscribe_events(sub_id);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn builtin_subagent_roles_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };
    let count_of = |haystack: &str, needle: &str| haystack.matches(needle).count();

    // Turn 1: built-in researcher needs no define_subagent call and must
    // carry the verbatim role body (execution contract included).
    let out1 = run_turn(&mut engine, "ask the builtin researcher", "r82-msg-001");
    assert!(!out1.is_empty(), "researcher turn produced no text");
    let nested1: Vec<String> = captured
        .lock()
        .unwrap()
        .iter()
        .filter(|req| req.contains("Research Subagent. Gather info, report findings."))
        .cloned()
        .collect();
    assert_eq!(nested1.len(), 1, "expected one nested researcher request");
    let researcher = nested1[0].clone();
    assert!(
        researcher.contains("# EXECUTION CONTRACT"),
        "execution contract missing"
    );
    assert!(
        researcher.contains("RESTRICTION: Read-only. File mods BLOCKED."),
        "read-only restriction missing"
    );
    assert!(researcher.contains("# SUBAGENT ROLE: researcher"), "role header");
    assert_eq!(
        count_of(&researcher, "# DECISION RIGHTS"),
        1,
        "decision rights must appear once (builtin body only)"
    );
    assert_eq!(
        count_of(&researcher, "SUBAGENT REPORT"),
        1,
        "report template must appear once (builtin body only)"
    );
    assert!(
        !researcher.contains("# CHECKLIST"),
        "reviewer checklist leaked into researcher prompt"
    );

    // Turn 2: coder prompt differs from researcher; same single-injection
    // rules apply.
    let out2 = run_turn(&mut engine, "ask the builtin coder", "r82-msg-002");
    assert!(!out2.is_empty(), "coder turn produced no text");
    let nested2: Vec<String> = captured
        .lock()
        .unwrap()
        .iter()
        .filter(|req| req.contains("Coder Subagent \u{2014} Autonomous Code Executor"))
        .cloned()
        .collect();
    assert_eq!(nested2.len(), 1, "expected one nested coder request");
    let coder = nested2[0].clone();
    assert!(
        coder.contains("# SELF-VERIFY (MANDATORY)"),
        "coder self-verify missing"
    );
    assert_eq!(
        count_of(&coder, "# DECISION RIGHTS"),
        1,
        "coder decision rights once"
    );
    assert!(
        !coder.contains("Research Subagent. Gather info"),
        "researcher body leaked into coder prompt"
    );

    // Turn 3: unknown type is still rejected with the TS error text.
    let out3 = run_turn(&mut engine, "ask an unknown subagent", "r82-msg-003");
    assert!(
        out3.contains("Unknown subagent type 'ghost'"),
        "unknown type error relayed: {out3}"
    );

    unsubscribe_events(sub_id);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn inspect_background_log_actions_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat["status"], 200, "chat {cmid}: {chat}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };
    let requests_since = |from: usize| -> String {
        captured
            .lock()
            .unwrap()
            .iter()
            .skip(from)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n---REQ---\n")
    };

    // Turn 1: real background process whose log has five known lines.
    let out1 = run_turn(&mut engine, "start log process please", "inspect-bg-start-01");
    assert!(out1.contains("bg-started-ok"), "start turn: {out1}");
    let log_path = {
        let guard = state().lock().unwrap();
        guard
            .background
            .iter()
            .rev()
            .find(|b| b.session_id == sid)
            .map(|b| b.log_path.clone())
            .unwrap_or_default()
    };
    assert!(!log_path.is_empty(), "background log path missing");
    let mut ready = false;
    for _ in 0..60 {
        if std::fs::read_to_string(&log_path)
            .map(|text| text.matches("logline-").count() >= 5)
            .unwrap_or(false)
        {
            ready = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(ready, "log never reached five lines at {log_path}");

    // The stub answers tool results with fixed markers, so each action is
    // asserted from the captured provider request that carried the tool
    // result (the real backgroundLogService output).
    let mut mark = captured.lock().unwrap().len();
    let _grep = run_turn(&mut engine, "inspect grep log please", "inspect-bg-grep-01");
    let grep = requests_since(mark);
    assert!(grep.contains("Search query: "), "grep header: {grep}");
    assert!(grep.contains("logline-3"), "grep hit text: {grep}");
    assert!(grep.contains("[Matches]:"), "grep matches section: {grep}");
    assert!(grep.contains(">   3 | logline-3"), "grep hit marker: {grep}");
    assert!(
        grep.contains("  2 | logline-2") && grep.contains("  4 | logline-4"),
        "grep context lines: {grep}"
    );

    // read range: header, numbering and the next-chunk hint.
    mark = captured.lock().unwrap().len();
    let _read = run_turn(&mut engine, "inspect read log please", "inspect-bg-read-01");
    let read = requests_since(mark);
    assert!(read.contains("Lines 2-3 of 5"), "slice header: {read}");
    assert!(
        read.contains("Remaining: 2 lines. Next chunk: offset=4, limit=2"),
        "slice nav hint: {read}"
    );

    // tail + head reuse the same slice formatter.
    mark = captured.lock().unwrap().len();
    let _tail = run_turn(&mut engine, "inspect tail log please", "inspect-bg-tail-01");
    let tail = requests_since(mark);
    assert!(tail.contains("Lines 4-5 of 5"), "tail header: {tail}");
    assert!(
        tail.contains("[End of log (5 lines total)]"),
        "tail end hint: {tail}"
    );
    mark = captured.lock().unwrap().len();
    let _head = run_turn(&mut engine, "inspect head log please", "inspect-bg-head-01");
    let head = requests_since(mark);
    assert!(head.contains("Lines 1-2 of 5"), "head header: {head}");

    // list_logs reports the disk log with command/PID metadata.
    mark = captured.lock().unwrap().len();
    let _list = run_turn(&mut engine, "list inspect logs please", "inspect-bg-list-01");
    let list = requests_since(mark);
    assert!(
        list.contains("Background Task Log Files ("),
        "list header: {list}"
    );
    assert!(list.contains("ID: bg_"), "list task id: {list}");
    assert!(
        list.contains("echo logline-1"),
        "list command metadata: {list}"
    );
    let _ = config_dir;

    // Missing and misspelled actions use the TS unknown-action formatter.
    mark = captured.lock().unwrap().len();
    let _missing = run_turn(&mut engine, "inspect missing action", "inspect-bg-missing-01");
    let missing = requests_since(mark);
    assert!(
        missing.contains("Error: Action parameter is required."),
        "missing action error: {missing}"
    );
    assert!(
        missing.contains("Fix: Use one of: grep, search, tail, head, read, slice, list_logs."),
        "missing action fix list: {missing}"
    );
    mark = captured.lock().unwrap().len();
    let _typo = run_turn(&mut engine, "inspect typo action", "inspect-bg-typo-01");
    let typo = requests_since(mark);
    assert!(
        typo.contains("Unknown action") && typo.contains("grpe"),
        "typo action error: {typo}"
    );
    assert!(
        typo.contains("Valid actions: grep, search, tail, head, read, slice, list_logs"),
        "typo action suggestion: {typo}"
    );

    {
        let mut guard = state().lock().unwrap();
        for b in guard.background.iter_mut() {
            if let Some(child) = &mut b.child {
                let _ = child.kill();
            }
        }
        guard.background.clear();
    }
    unsubscribe_events(sub_id);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn chrome_surface_prompt_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post_mode = |path: &str, body: Value, mode: &str| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        headers["x-client-mode"] = Value::String(mode.to_string());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init_chrome = dispatch(
        &mut engine,
        post_mode(
            "/api/init",
            serde_json::json!({"workspace": ws}),
            "chrome-extension",
        ),
    );
    assert_eq!(init_chrome["status"], 200, "chrome init: {init_chrome}");
    let chrome_sid = body_of(&init_chrome)["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    let init_tline = dispatch(
        &mut engine,
        post_mode("/api/init", serde_json::json!({"workspace": ws}), "tline"),
    );
    assert_eq!(init_tline["status"], 200, "tline init: {init_tline}");
    let tline_sid = body_of(&init_tline)["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    let (chrome_sub, chrome_rx) =
        subscribe_events(Some(chrome_sid.clone()), Some(ws.clone()));
    let (tline_sub, tline_rx) = subscribe_events(Some(tline_sid.clone()), Some(ws.clone()));
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, sid: &str, rx: &mpsc::Receiver<String>, msg: &str, cmid: &str| {
        let chat = dispatch(
            engine,
            post_mode(
                "/api/chat",
                serde_json::json!({
                    "message": msg,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
                if sid == chrome_sid { "chrome-extension" } else { "tline" },
            ),
        );
        assert_eq!(chat["status"], 200, "chat {cmid}: {chat}");
        let _events = collect_events(rx, 30, completed);
    };

    let start = captured.lock().unwrap().len();
    run_turn(
        &mut engine,
        &chrome_sid,
        &chrome_rx,
        "chrome surface check",
        "chrome-surface-01",
    );
    let chrome_req = captured
        .lock()
        .unwrap()
        .iter()
        .skip(start)
        .cloned()
        .collect::<Vec<_>>()
        .join("\n---REQ---\n");
    assert!(
        chrome_req.contains("\"messages\":[{\"content\":\"# EXECUTION CONTRACT"),
        "chrome prompt must lead: {chrome_req}"
    );
    assert!(
        chrome_req.contains("Superagent Chrome Extension Sidepanel Assistant"),
        "chrome role line missing"
    );
    assert!(
        chrome_req.contains("EXTENSION_ISOLATION_GUARD"),
        "extension isolation guard missing"
    );
    assert!(
        chrome_req.contains("# BROWSER_TOOL_MAP"),
        "browser tool map missing"
    );
    assert!(
        chrome_req.contains("# RULE PRECEDENCE"),
        "surface precedence notice missing"
    );
    assert!(
        chrome_req.contains("# ACTIVE WORKSPACE"),
        "workspace rules must survive the surface prompt"
    );
    assert!(
        chrome_req.contains("# ACTIVE MODE"),
        "mode notice missing"
    );
    assert!(
        !chrome_req.contains("You are SuperAgent, a terminal-based AI coding assistant."),
        "CLI identity leaked into the chrome surface"
    );
    assert!(
        !chrome_req.contains("EXECUTIVE_PROXY_DISCIPLINE"),
        "CLI critical rules leaked into the chrome surface"
    );
    assert!(
        !chrome_req.contains("if user_requests_browser_workflow:"),
        "CLI logic gates leaked into the chrome surface"
    );
    assert_eq!(
        chrome_req.matches("# EXECUTION CONTRACT").count(),
        1,
        "execution contract must appear exactly once"
    );

    // The same engine still serves the normal CLI surface.
    let tline_start = captured.lock().unwrap().len();
    run_turn(
        &mut engine,
        &tline_sid,
        &tline_rx,
        "tline surface check",
        "chrome-surface-02",
    );
    let tline_req = captured
        .lock()
        .unwrap()
        .iter()
        .skip(tline_start)
        .cloned()
        .collect::<Vec<_>>()
        .join("\n---REQ---\n");
    assert!(
        tline_req.contains("You are SuperAgent, a terminal-based AI coding assistant."),
        "CLI identity missing on tline surface"
    );
    assert!(
        tline_req.contains("EXECUTIVE_PROXY_DISCIPLINE")
            && tline_req.contains("if user_requests_browser_workflow:"),
        "CLI rule blocks missing on tline surface"
    );
    assert!(
        !tline_req.contains("Superagent Chrome Extension Sidepanel Assistant"),
        "chrome surface leaked into the tline prompt"
    );

    unsubscribe_events(chrome_sub);
    unsubscribe_events(tline_sub);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn studio_agent_profile_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        headers["x-client-mode"] = Value::String("tline".to_string());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };

    // Valid studio session: profile is trimmed/lowercased to "studio".
    let init = dispatch(
        &mut engine,
        post(
            "/api/init",
            serde_json::json!({
                "workspace": ws,
                "sessionId": "studio-alpha-01",
                "agentProfile": " STUDIO ",
            }),
        ),
    );
    assert_eq!(init["status"], 200, "studio init: {init}");
    let init_body = body_of(&init);
    assert_eq!(init_body["agentProfile"], "studio", "profile normalized");
    let sid = init_body["sessionId"].as_str().unwrap().to_string();

    // Studio profile without the required session-id prefix is rejected.
    let bad = dispatch(
        &mut engine,
        post(
            "/api/init",
            serde_json::json!({
                "workspace": ws,
                "sessionId": "sess_plain_0001",
                "agentProfile": "studio",
            }),
        ),
    );
    assert_eq!(bad["status"], 400, "bad studio init: {bad}");
    let bad_body = body_of(&bad);
    assert_eq!(bad_body["code"], "STUDIO_SESSION_ID_REQUIRED");
    assert!(
        bad_body["error"]
            .as_str()
            .unwrap_or("")
            .contains("sessionId starting with 'studio-'"),
        "studio id error text: {bad_body}"
    );

    // Unknown profile values resolve to no profile (TS resolveStudioAgentProfile).
    let bogus = dispatch(
        &mut engine,
        post(
            "/api/init",
            serde_json::json!({
                "workspace": ws,
                "sessionId": "studio-beta-01",
                "agentProfile": "bogus",
            }),
        ),
    );
    assert_eq!(bogus["status"], 200, "bogus profile init: {bogus}");
    assert!(
        body_of(&bogus)["agentProfile"].is_null(),
        "bogus profile must not bind: {}",
        body_of(&bogus)
    );

    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat["status"], 200, "chat {cmid}: {chat}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    // Studio surface prompt + Studio-only toolset + forced implement mode.
    let start = captured.lock().unwrap().len();
    let out1 = run_turn(&mut engine, "studio surface check", "studio-msg-01");
    assert!(out1.contains("Hello"), "studio turn assembled: {out1}");
    let req = captured
        .lock()
        .unwrap()
        .iter()
        .skip(start)
        .cloned()
        .collect::<Vec<_>>()
        .join("\n---REQ---\n");
    assert!(
        req.contains("\"messages\":[{\"content\":\"You are the Studio Editor Agent"),
        "studio prompt must lead: {req}"
    );
    assert!(req.contains("# RULE PRECEDENCE"), "precedence notice");
    assert!(
        !req.contains("You are SuperAgent, a terminal-based AI coding assistant."),
        "CLI identity leaked into the studio surface"
    );
    assert!(
        !req.contains("EXECUTIVE_PROXY_DISCIPLINE"),
        "CLI critical rules leaked into the studio surface"
    );
    assert!(
        req.contains("# ACTIVE MODE: implement"),
        "studio profile must force implement mode"
    );
    assert!(
        req.contains("\"name\":\"studio_edit_project\"")
            && req.contains("\"name\":\"studio_generate\""),
        "studio toolset missing"
    );
    assert!(
        !req.contains("\"name\":\"read_file\"") && !req.contains("\"name\":\"run_command\""),
        "non-studio tools must not be exposed"
    );

    // The ask-mode gate is bypassed for the editor profile, but the studio
    // toolset guard still rejects foreign tools.
    {
        let mut guard = state().lock().unwrap();
        guard
            .session_modes
            .push((sid.clone(), "ask".to_string()));
    }
    let out2 = run_turn(&mut engine, "studio read file", "studio-msg-02");
    assert!(
        out2.contains("not available to the Studio agent profile"),
        "studio toolset guard: {out2}"
    );
    let out3 = run_turn(&mut engine, "studio generate check", "studio-msg-03");
    assert!(
        !out3.contains("'ask' mode (read-only)"),
        "studio profile must not be blocked by ask mode: {out3}"
    );
    assert!(!out3.is_empty(), "studio generate produced no output");

    unsubscribe_events(sub_id);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn prompt_capabilities_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post_mode = |path: &str, body: Value, mode: &str| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        headers["x-client-mode"] = Value::String(mode.to_string());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init_surface = |engine: &mut Engine, mode: &str, body: Value| -> String {
        let init = dispatch(
            engine,
            post_mode("/api/init", body, mode),
        );
        assert_eq!(init["status"], 200, "init {mode}: {init}");
        body_of(&init)["sessionId"].as_str().unwrap().to_string()
    };

    let tline_sid = init_surface(
        &mut engine,
        "tline",
        serde_json::json!({"workspace": ws}),
    );
    let chrome_sid = init_surface(
        &mut engine,
        "chrome-extension",
        serde_json::json!({"workspace": ws}),
    );
    let studio_sid = init_surface(
        &mut engine,
        "tline",
        serde_json::json!({
            "workspace": ws,
            "sessionId": "studio-cap-0001",
            "agentProfile": "studio",
        }),
    );

    let sessions = [
        (tline_sid.clone(), "tline"),
        (chrome_sid.clone(), "chrome-extension"),
        (studio_sid.clone(), "tline"),
    ];
    for (sid, mode) in &sessions {
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
        let completed = |e: &Value| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        };
        let chat = dispatch(
            &mut engine,
            post_mode(
                "/api/chat",
                serde_json::json!({
                    "message": "capability check",
                    "sessionId": sid,
                    "clientMessageId": format!("caps-{mode}-{}", sid.chars().rev().take(4).collect::<String>()),
                }),
                mode,
            ),
        );
        assert_eq!(chat["status"], 200, "chat {mode}: {chat}");
        let _events = collect_events(&rx, 30, completed);
        unsubscribe_events(sub_id);
    }

    let all = captured.lock().unwrap().join("\n---REQ---\n");
    let studio_req = all
        .split("\n---REQ---\n")
        .find(|req| req.contains("\"messages\":[{\"content\":\"You are the Studio Editor Agent"))
        .unwrap_or("")
        .to_string();
    assert!(
        studio_req.contains(
            "- Shell: disabled | Write: disabled | Network: disabled | Subagents: disabled"
        ),
        "studio runtime capabilities: {studio_req}"
    );
    assert!(
        studio_req.contains(
            "Terminal/shell execution DISABLED for this request. Do NOT use run_command or similar tools."
        ),
        "studio shell-disabled notice: {studio_req}"
    );

    let tline_req = all
        .split("\n---REQ---\n")
        .find(|req| req.contains("You are SuperAgent, a terminal-based AI coding assistant."))
        .unwrap_or("")
        .to_string();
    assert!(
        tline_req.contains(
            "- Shell: enabled | Write: enabled | Network: enabled | Subagents: enabled"
        ),
        "tline runtime capabilities: {tline_req}"
    );
    assert!(
        !tline_req.contains("Terminal/shell execution DISABLED"),
        "tline must not carry the shell-disabled notice"
    );

    let chrome_req = all
        .split("\n---REQ---\n")
        .find(|req| req.contains("Superagent Chrome Extension Sidepanel Assistant"))
        .unwrap_or("")
        .to_string();
    assert!(
        chrome_req.contains(
            "- Shell: enabled | Write: enabled | Network: enabled | Subagents: enabled"
        ),
        "chrome runtime capabilities: {chrome_req}"
    );
    assert!(
        !chrome_req.contains("Terminal/shell execution DISABLED"),
        "chrome toolset has shell so no restriction notice"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn domain_scope_prompt_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        headers["x-client-mode"] = Value::String("tline".to_string());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat["status"], 200, "chat {cmid}: {chat}");
        let events = collect_events(&rx, 30, completed);
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect::<String>()
    };
    let prompt_since = |from: usize| -> String {
        captured
            .lock()
            .unwrap()
            .iter()
            .skip(from)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n---REQ---\n")
    };

    // Writing request: engineering-only mandates are stripped, safety and
    // batch rules stay.
    let mut mark = captured.lock().unwrap().len();
    let out = run_turn(&mut engine, "tolong tuliskan caption instagram produk kopi", "scope-write-01");
    assert!(out.contains("Hello"), "writing turn: {out}");
    let writing = prompt_since(mark);
    assert!(
        writing.contains("You are SuperAgent, a terminal-based AI coding assistant."),
        "identity kept"
    );
    assert!(
        !writing.contains("- ZERO_DEFECT:"),
        "engineering-only mandates must be stripped for writing: {writing}"
    );
    assert!(
        writing.contains("- PROTECT_PROCESS:") && writing.contains("- BATCH_OPS:"),
        "safety/batch rules must remain"
    );
    assert!(writing.contains("# CRITICAL RULES"), "block heading kept");

    // Engineering request: mandates retained.
    mark = captured.lock().unwrap().len();
    let out = run_turn(
        &mut engine,
        "fix bug in src/index.ts then run unit test",
        "scope-eng-001",
    );
    assert!(out.contains("Hello"), "engineering turn: {out}");
    let engineering = prompt_since(mark);
    assert!(
        engineering.contains("- ZERO_DEFECT:")
            && engineering.contains("- POST_CHANGE_INTEGRITY:"),
        "engineering mandates must be retained: {engineering}"
    );

    // Research request: stripped (information gathering).
    mark = captured.lock().unwrap().len();
    let _ = run_turn(&mut engine, "cari berita terkini tentang otters", "scope-res-001");
    let research = prompt_since(mark);
    assert!(
        !research.contains("- ZERO_DEFECT:"),
        "research prompt must be scoped"
    );

    // Ambiguous/casual request stays unscoped (TS null route).
    mark = captured.lock().unwrap().len();
    let _ = run_turn(&mut engine, "hello there how are you", "scope-casual-1");
    let casual = prompt_since(mark);
    assert!(
        casual.contains("- ZERO_DEFECT:"),
        "ambiguous prompt must stay unscoped: {casual}"
    );

    // Explicit no-execution constraint routes to research and strips.
    mark = captured.lock().unwrap().len();
    let _ = run_turn(
        &mut engine,
        "jangan edit code, jelaskan saja",
        "scope-noexec-1",
    );
    let noexec = prompt_since(mark);
    assert!(
        !noexec.contains("- ZERO_DEFECT:"),
        "no-execution prompt must be scoped"
    );

    unsubscribe_events(sub_id);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn subagent_runtime_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        headers["x-client-mode"] = Value::String("tline".to_string());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat["status"], 200, "chat {cmid}: {chat}");
        let events = collect_events(&rx, 30, completed);
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect::<String>()
    };

    let _ = run_turn(&mut engine, "ask the builtin researcher", "rt88-msg-001");
    let _ = run_turn(&mut engine, "ask the builtin coder", "rt88-msg-002");

    let requests = captured.lock().unwrap().clone();
    let researcher = requests
        .iter()
        .find(|req| req.contains("Research Subagent. Gather info, report findings."))
        .cloned()
        .unwrap_or_default();
    assert!(!researcher.is_empty(), "researcher nested request missing");
    assert!(
        researcher.contains("- Shell: disabled | Write: disabled | Network: enabled | Subagents: disabled"),
        "researcher capability line: {researcher}"
    );
    assert!(
        !researcher.contains("- Shell: enabled | Write: enabled | Network: enabled | Subagents: enabled"),
        "researcher must not inherit the parent capability line"
    );
    assert!(
        researcher.contains("Terminal/shell execution DISABLED for this request."),
        "researcher shell-disabled notice"
    );

    let coder = requests
        .iter()
        .find(|req| req.contains("Coder Subagent \u{2014} Autonomous Code Executor"))
        .cloned()
        .unwrap_or_default();
    assert!(!coder.is_empty(), "coder nested request missing");
    assert!(
        coder.contains("- Shell: enabled | Write: enabled | Network: enabled | Subagents: disabled"),
        "coder capability line: {coder}"
    );
    assert!(
        !coder.contains("- Shell: enabled | Write: enabled | Network: enabled | Subagents: enabled"),
        "coder must not inherit the parent capability line"
    );
    assert!(
        !coder.contains("Terminal/shell execution DISABLED for this request."),
        "coder has shell so no disabled notice"
    );

    unsubscribe_events(sub_id);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn playwright_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, _captured, stub_port) = fixture();
    std::fs::write(
        format!("{config_dir}/yolo-mode.json"),
        serde_json::json!({"mode": "full"}).to_string(),
    )
    .unwrap();
    let ws = dir.to_string_lossy().replace('\\', "/");
    std::fs::write(
        dir.join("page47.html"),
        "<title>PW47</title><h1 style=\"color:#c00\">Playwright47</h1>",
    )
    .unwrap();
    std::env::set_var(
        "SUPERAGENT_TEST_PW_URL",
        format!("http://127.0.0.1:{stub_port}/page"),
    );

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    let out_pw = run_turn(&mut engine, "capture a playwright screenshot please", "pwflow-001");
    assert!(out_pw.contains("pw-ok"), "assembled: {out_pw}");
    {
        let png = std::fs::read(dir.join("shots47.png"))
            .expect("playwright PNG must exist");
        assert!(png.starts_with(b"\x89PNG"), "screenshot must be a PNG");
        assert!(png.len() > 1000, "screenshot must be non-trivial");
    }
    std::env::remove_var("SUPERAGENT_TEST_PW_URL");
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn chrome_profile_flow() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let udd = dir.join("chrome-udd");
    std::fs::create_dir_all(udd.join("Default")).unwrap();
    std::fs::create_dir_all(udd.join("Profile 1")).unwrap();
    std::fs::write(
        udd.join("Local State"),
        serde_json::json!({
            "profile": {"info_cache": {
                "Default": {"name": "Person48", "user_name": "p48@example.com"},
                "Profile 1": {"name": "Work48"},
            }}
        })
        .to_string(),
    )
    .unwrap();
    std::env::set_var(
        "SUPERAGENT_TEST_CHROME_UDD",
        udd.to_string_lossy().replace('\\', "/"),
    );

    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let post = |path: &str, body: Value| {
        let mut headers = auth_headers(serde_json::json!({}));
        headers["x-workspace-path"] = Value::String(ws.clone());
        serde_json::json!({
            "method": "POST",
            "path": path,
            "query": {},
            "headers": headers,
            "body": body.to_string(),
        })
    };
    let init = dispatch(
        &mut engine,
        post("/api/init", serde_json::json!({"workspace": ws})),
    );
    assert_eq!(init["status"], 200, "init: {init}");
    let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
    let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
    let assembled_of = |events: &[Value]| -> String {
        events
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    };
    let completed = |e: &Value| {
        event_type(e) == "chat_turn_status"
            && e.get("state").and_then(|v| v.as_str()) == Some("completed")
    };
    let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
        let chat_resp = dispatch(
            engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": message,
                    "sessionId": sid,
                    "clientMessageId": cmid,
                }),
            ),
        );
        assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
        let events = collect_events(&rx, 30, completed);
        assembled_of(&events)
    };

    assert!(
        run_turn(&mut engine, "list the chrome profiles please", "chrprof-001")
            .contains("profiles-ok")
    );
    {
        let reqs = captured.lock().unwrap().join("\n---REQ---\n");
        assert!(reqs.contains("Person48"), "profile display name missing");
        assert!(reqs.contains("p48@example.com"), "profile email missing");
        assert!(reqs.contains("Work48"), "second profile missing");
    }
    assert!(
        run_turn(&mut engine, "list the running chrome please", "chrprof-002")
            .contains("running-ok")
    );
    assert!(
        run_turn(&mut engine, "close a missing chrome profile please", "chrprof-003")
            .contains("close-none-ok")
    );
    assert!(
        run_turn(&mut engine, "close a chrome window without target please", "chrprof-004")
            .contains("win-guide-ok")
    );
    assert!(
        run_turn(&mut engine, "close a chrome window invalid hwnd please", "chrprof-005")
            .contains("win-invalid-ok")
    );
    assert!(
        run_turn(&mut engine, "launch chrome virtual display please", "chrprof-006")
            .contains("launch-vd-ok")
    );
    assert!(
        run_turn(&mut engine, "launch chrome managed bad port please", "chrprof-007")
            .contains("launch-port-ok")
    );
    std::env::remove_var("SUPERAGENT_TEST_CHROME_UDD");
    unsubscribe_events(sub_id);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn studio_mode_prompt_excludes_full_tool_catalog() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _captured, _stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let mut engine = build_engine(include_str!("core.rn")).expect("engine");
    let prompt_val = engine
        .vm
        .call(
            ["build_system_prompt"],
            (ws, "studio-sess-1", "[]", "studio", "studio"),
        )
        .expect("studio prompt");
    let prompt: String = rune::from_value(prompt_val).expect("prompt string");
    assert!(prompt.contains("# RULE PRECEDENCE"), "{prompt}");
    assert!(prompt.contains("Authorized Studio tools only:"), "{prompt}");
    assert!(
        !prompt.contains("The core file/search/shell tools are pre-exposed"),
        "studio prompt must not advertise full tool catalog: {prompt}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn subagent_prompt_prepends_team_contract_and_write_mandate() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, config_dir, captured, stub_port) = fixture();
    team_lifecycle_enable(&config_dir);
    let ws = dir.to_string_lossy().replace('\\', "/");
    let mut lead = team_lifecycle_request("sess_u194_prompt", &ws);
    lead.provider_base_url = format!("http://127.0.0.1:{stub_port}/v1");
    let (created, create_err) =
        crate::team_tools::execute_team_create(&lead, &serde_json::json!({"objective": "Order"}));
    assert!(!create_err, "team create: {created}");
    let (added, add_err) = crate::team_tools::execute_team_task(
        &lead,
        &serde_json::json!({"action": "add", "title": "edit file"}),
    );
    assert!(!add_err, "task add: {added}");
    let (out, err) = crate::subagent_tools::execute_invoke_subagent(
        &lead,
        &serde_json::json!({
            "typeName": "coder",
            "prompt": "reply done",
            "wait": true
        }),
    );
    assert!(!err, "invoke coder: {out}");
    let reqs = captured.lock().unwrap();
    let raw_req = reqs.last().expect("captured provider request");
    let json_body = raw_req
        .split_once("\r\n\r\n")
        .map(|(_, b)| b)
        .unwrap_or(raw_req.as_str());
    let last: Value = serde_json::from_str(json_body).expect("captured json");
    let sys = last
        .pointer("/messages/0/content")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let team_pos = sys.find("# TEAM CONTRACT").expect("team contract present");
    let role_pos = sys.find("# SUBAGENT ROLE:").expect("subagent role present");
    assert!(team_pos < role_pos, "team contract must precede role body");
    assert!(sys.contains("## FILE MODIFICATION MANDATE"), "write mandate missing");
    state().lock().unwrap().sub_records.clear();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn background_subagent_writes_parent_system_notification() {
    let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (dir, _config_dir, _captured, stub_port) = fixture();
    let ws = dir.to_string_lossy().replace('\\', "/");
    let conn = open_rw().expect("db");
    conn.execute(
        "INSERT OR IGNORE INTO sessions (id, file_path, working_directory, display_name, message_count, last_modified) VALUES (?1, ?2, ?3, ?4, 0, ?5)",
        rusqlite::params!["sess_u57_notify", format!("{ws}/sess.json"), ws, "notify", now_ms_i64()],
    )
    .unwrap();
    drop(conn);
    let mut req = team_lifecycle_request("sess_u57_notify", &ws);
    req.provider_base_url = format!("http://127.0.0.1:{stub_port}/v1");
    let (out, err) = crate::subagent_tools::execute_invoke_subagent(
        &req,
        &serde_json::json!({
            "typeName": "researcher",
            "prompt": "ping background",
            "wait": false
        }),
    );
    assert!(!err, "{out}");
    assert!(out.contains("in background. Conversation ID: "), "{out}");
    let mut found = false;
    for _ in 0..100 {
        let conn = open_rw().expect("db");
        let content: Option<String> = conn
            .query_row(
                "SELECT content FROM messages WHERE session_id = ?1 AND role = 'system' ORDER BY id DESC LIMIT 1",
                rusqlite::params!["sess_u57_notify"],
                |r| r.get(0),
            )
            .ok();
        if let Some(c) = content {
            assert!(
                c.starts_with("[SUBAGENT_UNVERIFIED]")
                    || c.starts_with("[SUBAGENT_COMPLETED]")
                    || c.starts_with("[SUBAGENT_BLOCKED]")
                    || c.starts_with("[SUBAGENT_FAILED]"),
                "unexpected notice: {c}"
            );
            found = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert!(found, "background subagent must persist parent system notification");
    state().lock().unwrap().sub_records.clear();
    let _ = std::fs::remove_dir_all(&dir);
}
