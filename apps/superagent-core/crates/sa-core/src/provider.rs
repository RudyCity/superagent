// Provider transport: OpenAI/Anthropic/Gemini HTTP + SSE streaming,
// request translation, usage parsing and the per-turn provider loop.
use std::io::{self, BufRead as _, BufReader, Read, Write};
use std::sync::Arc;
use std::net::TcpStream;

use serde_json::Value;

use crate::tool_schemas::tool_description;
use crate::host::{
    content_text_of, execute_tool, load_history_messages, maybe_compact, session_file_path,
    broadcast_event_json, strip_old_tool_results, tool_schemas_filtered, TurnRequest,
};

pub(crate) fn run_provider_turn(req: &TurnRequest) -> Result<(String, String, String), String> {
    let (messages, seqs) = load_history_messages(req)?;
    let mut on_event = |kind: &str, chunk: &str| {
        let ev_type = if kind == "reasoning" { "reasoning" } else { "text" };
        broadcast_event_json(
            &serde_json::json!({
                "type": "agent_event",
                "event": {"type": ev_type, "content": chunk},
                "sessionId": req.session_id,
                "workspace": req.workspace,
            })
            .to_string(),
        );
    };
    run_provider_turn_inner(req, messages, seqs, true, &mut on_event)
}

pub(crate) fn run_provider_turn_inner(
    req: &TurnRequest,
    mut messages: Vec<Value>,
    mut seqs: Vec<i64>,
    compact: bool,
    on_event: &mut dyn FnMut(&str, &str),
) -> Result<(String, String, String), String> {
    if !req.provider_error.is_empty() {
        return Err(req.provider_error.clone());
    }
    let ptype = if req.provider_type.is_empty() {
        "custom"
    } else {
        req.provider_type.as_str()
    };
    if !matches!(
        ptype,
        "custom"
            | "openai"
            | "openrouter"
            | "opencode"
            | "anthropic"
            | "gemini"
            | "deepseek"
            | "xai"
            | "mistral"
            | "groq"
            | "zai"
            | "kimi"
            | "cerebras"
            | "together"
            | "fireworks"
            | "ollama"
            | "lmstudio"
            | "tokenrouter"
            | "commandcode"
            | "zenmux"
            | "kilo"
    ) {
        return Err(format!(
            "Unsupported provider type '{ptype}' in Rune slice (only OpenAI-compatible chat completions implemented)"
        ));
    }
    if req.provider_base_url.is_empty() {
        return Err("Provider baseUrl is empty".to_string());
    }
    if req.provider_model.is_empty() {
        return Err("Provider model is empty".to_string());
    }

    let live = req.subagent.is_none();
    let auto_memory = if live && crate::remember_auto::auto_memory_enabled() {
        let query = crate::compaction::ctx_active_user_request(&messages);
        crate::remember_auto::remember_auto_recall(&req.workspace, &query, &messages)
    } else {
        None
    };
    let mut system_prompt = req.system_prompt.clone();
    if let Some(memory) = &auto_memory {
        if !system_prompt.is_empty() {
            system_prompt.push_str("\n\n");
        }
        system_prompt.push_str(memory);
    }
    if compact {
        maybe_compact(req, &mut messages, &mut seqs);
    }

    let mut final_text = String::new();
    let mut all_calls: Vec<Value> = Vec::new();
    let mut all_results: Vec<Value> = Vec::new();
    for round in 0..25 {
        // Cooperative abort (slice 162): /api/abort or ACP cancel sets
        // the session flag; checked between rounds and tool calls.
        if crate::host::session_abort_requested(&req.session_id) {
            return Err("__ABORTED__".to_string());
        }
        if round > 0 {
            let sp = session_file_path(req);
            strip_old_tool_results(sp.as_deref(), &mut messages);
        }
        let mut req_messages: Vec<Value> = Vec::new();
        if !system_prompt.is_empty() {
            req_messages.push(serde_json::json!({
                "role": "system",
                "content": system_prompt,
            }));
        }
        req_messages.extend(messages.iter().cloned());
        let body = serde_json::json!({
            "model": req.provider_model,
            "stream": true,
            "stream_options": {"include_usage": true},
            "messages": req_messages,
            "tools": tool_schemas_filtered(req),
        })
        .to_string();
        let round_start = std::time::Instant::now();
        let outcome = provider_http(req, &body, true, &mut *on_event)?;
        if let Some((prompt_tokens, completion_tokens, cached)) = outcome.usage {
            let mut usage_event = serde_json::json!({
                "type": "agent_event",
                "event": {
                    "type": "token_usage",
                    "promptTokens": prompt_tokens,
                    "completionTokens": completion_tokens,
                    "durationMs": round_start.elapsed().as_millis() as i64,
                },
                "sessionId": req.session_id,
                "workspace": req.workspace,
            });
            if let Some(cached_tokens) = cached {
                usage_event["event"]["cachedPromptTokens"] = serde_json::json!(cached_tokens);
            }
            if live {
                broadcast_event_json(&usage_event.to_string());
            }
        }
        final_text.push_str(&outcome.text);
        if outcome.tool_calls.is_empty() {
            break;
        }
        if round == 24 {
            return Err("Tool loop exceeded 25 rounds".to_string());
        }
        let provider_tc: Vec<Value> = outcome
            .tool_calls
            .iter()
            .map(|tc| {
                serde_json::json!({
                    "id": tc.id,
                    "type": "function",
                    "function": {"name": tc.name, "arguments": tc.args_text},
                })
            })
            .collect();
        messages.push(serde_json::json!({
            "role": "assistant",
            "content": if outcome.text.is_empty() {
                Value::Null
            } else {
                Value::String(outcome.text.clone())
            },
            "tool_calls": provider_tc,
        }));
        for tc in &outcome.tool_calls {
            if crate::host::session_abort_requested(&req.session_id) {
                return Err("__ABORTED__".to_string());
            }
            let args_value: Value =
                serde_json::from_str(&tc.args_text).unwrap_or(Value::Object(Default::default()));
            let description = tool_description(&tc.name, &args_value);
            let tool_call_value =
                serde_json::json!({"id": tc.id, "name": tc.name, "args": args_value});
            if live {
                broadcast_event_json(
                    &serde_json::json!({
                        "type": "agent_event",
                        "event": {"type": "tool_start", "toolCall": tool_call_value, "description": description},
                        "sessionId": req.session_id,
                        "workspace": req.workspace,
                    })
                    .to_string(),
                );
            }
            let (result_text, is_error) = execute_tool(req, tc, &args_value, &description);
            if live {
                broadcast_event_json(
                    &serde_json::json!({
                        "type": "agent_event",
                        "event": {
                            "type": "tool_end",
                            "toolResult": {"toolCallId": tc.id, "name": tc.name, "result": result_text, "isError": is_error},
                            "description": description,
                            "toolCall": tool_call_value,
                        },
                        "sessionId": req.session_id,
                        "workspace": req.workspace,
                    })
                    .to_string(),
                );
            }
            messages.push(serde_json::json!({
                "role": "tool",
                "tool_call_id": tc.id,
                "content": result_text,
            }));
            all_calls.push(tool_call_value);
            all_results.push(serde_json::json!({
                "toolCallId": tc.id,
                "name": tc.name,
                "result": result_text,
                "isError": is_error,
            }));
        }
    }
    let calls_json = if all_calls.is_empty() {
        String::new()
    } else {
        Value::Array(all_calls).to_string()
    };
    let results_json = if all_results.is_empty() {
        String::new()
    } else {
        Value::Array(all_results).to_string()
    };
    Ok((final_text, calls_json, results_json))
}

pub(crate) struct ChunkedReaderG<R: Read> {
    inner: BufReader<R>,
    remaining: usize,
    need_crlf: bool,
    done: bool,
}

impl<R: Read> ChunkedReaderG<R> {
    pub(crate) fn new(inner: R) -> Self {
        ChunkedReaderG {
            inner: BufReader::with_capacity(8192, inner),
            remaining: 0,
            need_crlf: false,
            done: false,
        }
    }

    fn read_line(&mut self) -> io::Result<Vec<u8>> {
        let mut line = Vec::new();
        let n = self.inner.read_until(b'\n', &mut line)?;
        if n == 0 && line.is_empty() {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "eof in chunk"));
        }
        Ok(line)
    }

    fn read_chunk_size(&mut self) -> io::Result<usize> {
        let line = self.read_line()?;
        let text = String::from_utf8_lossy(&line);
        let size_text = text.trim().split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "bad chunk size"))?;
        if size == 0 {
            loop {
                let trailer = self.read_line()?;
                if trailer == b"\r\n" || trailer == b"\n" || trailer.is_empty() {
                    break;
                }
            }
        }
        Ok(size)
    }
}

impl<R: Read> Read for ChunkedReaderG<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.done {
            return Ok(0);
        }
        if self.remaining == 0 {
            if self.need_crlf {
                let _ = self.read_line();
                self.need_crlf = false;
            }
            self.remaining = self.read_chunk_size()?;
            if self.remaining == 0 {
                self.done = true;
                return Ok(0);
            }
        }
        let to_read = buf.len().min(self.remaining);
        let n = self.inner.read(&mut buf[..to_read])?;
        self.remaining -= n;
        if self.remaining == 0 {
            self.need_crlf = true;
        }
        Ok(n)
    }
}

pub(crate) enum ProviderIo {
    Plain(TcpStream),
    Tls(rustls::StreamOwned<rustls::ClientConnection, TcpStream>),
}

impl Read for ProviderIo {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            ProviderIo::Plain(s) => s.read(buf),
            ProviderIo::Tls(s) => s.read(buf),
        }
    }
}

impl Write for ProviderIo {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            ProviderIo::Plain(s) => s.write(buf),
            ProviderIo::Tls(s) => s.write(buf),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            ProviderIo::Plain(s) => s.flush(),
            ProviderIo::Tls(s) => s.flush(),
        }
    }
}

pub(crate) fn parse_provider_url(url: &str) -> Result<(bool, String, u16, String), String> {
    let (https, rest) = if let Some(r) = url.strip_prefix("https://") {
        (true, r)
    } else if let Some(r) = url.strip_prefix("http://") {
        (false, r)
    } else {
        return Err(format!("Unsupported provider URL scheme: {url}"));
    };
    let (authority, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    let default_port = if https { 443 } else { 80 };
    let (host, port) = if let Some(stripped) = authority.strip_prefix('[') {
        match stripped.split_once(']') {
            Some((h, tail)) => {
                let p = tail
                    .strip_prefix(':')
                    .and_then(|s| s.parse::<u16>().ok())
                    .unwrap_or(default_port);
                (h.to_string(), p)
            }
            None => (authority.to_string(), default_port),
        }
    } else {
        match authority.rsplit_once(':') {
            Some((h, p)) if p.chars().all(|c| c.is_ascii_digit()) && !p.is_empty() => {
                (h.to_string(), p.parse::<u16>().unwrap_or(default_port))
            }
            _ => (authority.to_string(), default_port),
        }
    };
    Ok((https, host, port, path.to_string()))
}

#[allow(deprecated)]
#[derive(Default)]
pub(crate) struct ToolCallAccum {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) args_text: String,
}

pub(crate) struct RoundOutcome {
    pub(crate) text: String,
    pub(crate) tool_calls: Vec<ToolCallAccum>,
    pub(crate) usage: Option<(i64, i64, Option<i64>)>,
}

pub(crate) fn connect_provider_io(https: bool, host: &str, port: u16) -> Result<ProviderIo, String> {
    let tcp = TcpStream::connect((host, port))
        .map_err(|e| format!("Could not connect to {host}:{port}: {e}"))?;
    let _ = tcp.set_read_timeout(Some(std::time::Duration::from_secs(120)));
    let _ = tcp.set_write_timeout(Some(std::time::Duration::from_secs(15)));
    if https {
        let crypto_provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut root_store = rustls::RootCertStore::empty();
        root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let config = rustls::ClientConfig::builder_with_provider(crypto_provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| e.to_string())?
            .with_root_certificates(root_store)
            .with_no_client_auth();
        let server_name = rustls::pki_types::ServerName::try_from(host.to_string())
            .map_err(|e| e.to_string())?;
        let conn = rustls::ClientConnection::new(Arc::new(config), server_name)
            .map_err(|e| e.to_string())?;
        Ok(ProviderIo::Tls(rustls::StreamOwned::new(conn, tcp)))
    } else {
        Ok(ProviderIo::Plain(tcp))
    }
}

fn parse_usage(value: &Value) -> Option<(i64, i64, Option<i64>)> {
    let usage = value.get("usage")?;
    let prompt = usage.get("prompt_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
    let completion = usage.get("completion_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
    let cached = usage
        .pointer("/prompt_tokens_details/cached_tokens")
        .and_then(|v| v.as_i64());
    Some((prompt, completion, cached))
}

fn anthropic_messages_path(prefix: &str) -> String {
    let p = prefix.trim_end_matches('/');
    if let Some(stripped) = p.strip_suffix("/chat/completions") {
        return format!("{}/messages", stripped);
    }
    if p.ends_with("/messages") {
        return if p.is_empty() { "/v1/messages".to_string() } else { p.to_string() };
    }
    if p.ends_with("/v1") {
        return format!("{}/messages", p);
    }
    if p.is_empty() {
        return "/v1/messages".to_string();
    }
    format!("{}/messages", p)
}

fn anthropic_translate_body(openai_body: &str) -> String {
    let parsed: Value = serde_json::from_str(openai_body).unwrap_or(Value::Null);
    let model = parsed.get("model").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let stream = parsed.get("stream") == Some(&Value::Bool(true));
    let mut system_parts: Vec<String> = Vec::new();
    let mut out_msgs: Vec<Value> = Vec::new();
    let mut pending_results: Vec<Value> = Vec::new();
    let push_msg = |out_msgs: &mut Vec<Value>, role: &str, content: Vec<Value>| {
        if let Some(last) = out_msgs.last_mut() {
            if last.get("role").and_then(|v| v.as_str()) == Some(role) {
                if let Some(arr) = last.get_mut("content").and_then(|v| v.as_array_mut()) {
                    arr.extend(content);
                    return;
                }
            }
        }
        out_msgs.push(serde_json::json!({"role": role, "content": content}));
    };
    if let Some(messages) = parsed.get("messages").and_then(|v| v.as_array()) {
        for m in messages {
            let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
            let text = content_text_of(m);
            match role {
                "system" => {
                    if !text.trim().is_empty() {
                        system_parts.push(text);
                    }
                }
                "tool" => {
                    pending_results.push(serde_json::json!({
                        "type": "tool_result",
                        "tool_use_id": m.get("tool_call_id").cloned().unwrap_or(Value::Null),
                        "content": text,
                    }));
                }
                "assistant" => {
                    if !pending_results.is_empty() {
                        let blocks = std::mem::take(&mut pending_results);
                        push_msg(&mut out_msgs, "user", blocks);
                    }
                    let mut blocks: Vec<Value> = Vec::new();
                    if !text.is_empty() {
                        blocks.push(serde_json::json!({"type": "text", "text": text}));
                    }
                    if let Some(calls) = m.get("tool_calls").and_then(|v| v.as_array()) {
                        for tc in calls {
                            let name = tc
                                .get("name")
                                .or_else(|| tc.pointer("/function/name"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            let args_raw = tc
                                .get("arguments")
                                .cloned()
                                .or_else(|| tc.pointer("/function/arguments").cloned());
                            let input_value: Value = match &args_raw {
                                Some(Value::String(s)) => {
                                    serde_json::from_str(s).unwrap_or(Value::Object(Default::default()))
                                }
                                Some(v) => v.clone(),
                                None => Value::Object(Default::default()),
                            };
                            blocks.push(serde_json::json!({
                                "type": "tool_use",
                                "id": tc.get("id").cloned().unwrap_or(Value::Null),
                                "name": name,
                                "input": input_value,
                            }));
                        }
                    }
                    if blocks.is_empty() {
                        blocks.push(serde_json::json!({"type": "text", "text": ""}));
                    }
                    push_msg(&mut out_msgs, "assistant", blocks);
                }
                _ => {
                    let mut blocks: Vec<Value> = std::mem::take(&mut pending_results);
                    if !text.is_empty() || blocks.is_empty() {
                        blocks.push(serde_json::json!({"type": "text", "text": text}));
                    }
                    push_msg(&mut out_msgs, "user", blocks);
                }
            }
        }
    }
    if !pending_results.is_empty() {
        push_msg(&mut out_msgs, "user", pending_results);
    }
    if out_msgs.is_empty()
        || out_msgs[0].get("role").and_then(|v| v.as_str()) != Some("user")
    {
        out_msgs.insert(
            0,
            serde_json::json!({"role": "user", "content": [{"type": "text", "text": ""}]}),
        );
    }
    let mut body = serde_json::json!({
        "model": model,
        "max_tokens": 8192,
        "messages": out_msgs,
        "stream": stream,
    });
    if !system_parts.is_empty() {
        body["system"] = serde_json::json!([{
            "type": "text",
            "text": system_parts.join("\n"),
            "cache_control": {"type": "ephemeral"},
        }]);
    }
    if let Some(tools) = parsed.get("tools").and_then(|v| v.as_array()) {
        if !tools.is_empty() {
            let converted: Vec<Value> = tools
                .iter()
                .filter_map(|t| {
                    let func = t.get("function").cloned().unwrap_or(Value::Null);
                    let name = func
                        .get("name")
                        .or_else(|| t.get("name"))
                        .and_then(|v| v.as_str())?
                        .to_string();
                    Some(serde_json::json!({
                        "name": name,
                        "description": func.get("description").cloned().unwrap_or(Value::Null),
                        "input_schema": func.get("parameters").cloned().unwrap_or(Value::Null),
                    }))
                })
                .collect();
            if !converted.is_empty() {
                body["tools"] = Value::Array(converted);
            }
        }
    }
    body.to_string()
}

fn gemini_model_id(model: &str) -> String {
    let m = model.trim();
    m.strip_prefix("models/").map(|s| s.to_string()).unwrap_or_else(|| m.to_string())
}

fn gemini_path(prefix: &str, model: &str, stream: bool) -> String {
    let verb = if stream {
        ":streamGenerateContent?alt=sse"
    } else {
        ":generateContent"
    };
    let mut base = prefix.trim_end_matches('/').to_string();
    if let Some(stripped) = base.strip_suffix("/chat/completions") {
        base = stripped.to_string();
    }
    // Already a generateContent URL: normalize verb + query.
    for marker in [":streamGenerateContent", ":generateContent"] {
        if let Some(idx) = base.find(marker) {
            base = base[..idx].to_string();
            break;
        }
    }
    format!("{}/models/{}{}", base, gemini_model_id(model), verb)
}

fn gemini_translate_body(openai_body: &str) -> String {
    let parsed: Value = serde_json::from_str(openai_body).unwrap_or(Value::Null);
    // id -> tool name map from assistant tool_calls in history.
    let mut id_to_name: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    if let Some(messages) = parsed.get("messages").and_then(|v| v.as_array()) {
        for m in messages {
            if let Some(calls) = m.get("tool_calls").and_then(|v| v.as_array()) {
                for tc in calls {
                    let id = tc.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let name = tc
                        .get("name")
                        .or_else(|| tc.pointer("/function/name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if !id.is_empty() {
                        id_to_name.insert(id, name);
                    }
                }
            }
        }
    }
    let mut system_parts: Vec<String> = Vec::new();
    let mut contents: Vec<Value> = Vec::new();
    let mut pending_parts: Vec<Value> = Vec::new();
    let push_content = |contents: &mut Vec<Value>, role: &str, parts: Vec<Value>| {
        if let Some(last) = contents.last_mut() {
            if last.get("role").and_then(|v| v.as_str()) == Some(role) {
                if let Some(arr) = last.get_mut("parts").and_then(|v| v.as_array_mut()) {
                    arr.extend(parts);
                    return;
                }
            }
        }
        contents.push(serde_json::json!({"role": role, "parts": parts}));
    };
    if let Some(messages) = parsed.get("messages").and_then(|v| v.as_array()) {
        for m in messages {
            let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
            let text = content_text_of(m);
            match role {
                "system" => {
                    if !text.trim().is_empty() {
                        system_parts.push(text);
                    }
                }
                "tool" => {
                    let call_id = m.get("tool_call_id").and_then(|v| v.as_str()).unwrap_or("");
                    let name = id_to_name.get(call_id).cloned().unwrap_or_default();
                    pending_parts.push(serde_json::json!({
                        "functionResponse": {
                            "name": name,
                            "response": {"result": text},
                        }
                    }));
                }
                "assistant" => {
                    if !pending_parts.is_empty() {
                        let parts = std::mem::take(&mut pending_parts);
                        push_content(&mut contents, "user", parts);
                    }
                    let mut parts: Vec<Value> = Vec::new();
                    if !text.is_empty() {
                        parts.push(serde_json::json!({"text": text}));
                    }
                    if let Some(calls) = m.get("tool_calls").and_then(|v| v.as_array()) {
                        for tc in calls {
                            let name = tc
                                .get("name")
                                .or_else(|| tc.pointer("/function/name"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let args_raw = tc
                                .get("arguments")
                                .cloned()
                                .or_else(|| tc.pointer("/function/arguments").cloned());
                            let args_value: Value = match &args_raw {
                                Some(Value::String(s)) => {
                                    serde_json::from_str(s).unwrap_or(Value::Object(Default::default()))
                                }
                                Some(v) => v.clone(),
                                None => Value::Object(Default::default()),
                            };
                            parts.push(serde_json::json!({
                                "functionCall": {"name": name, "args": args_value}
                            }));
                        }
                    }
                    if parts.is_empty() {
                        parts.push(serde_json::json!({"text": ""}));
                    }
                    push_content(&mut contents, "model", parts);
                }
                _ => {
                    let mut parts: Vec<Value> = std::mem::take(&mut pending_parts);
                    if !text.is_empty() || parts.is_empty() {
                        parts.push(serde_json::json!({"text": text}));
                    }
                    push_content(&mut contents, "user", parts);
                }
            }
        }
    }
    if !pending_parts.is_empty() {
        push_content(&mut contents, "user", pending_parts);
    }
    if contents.is_empty()
        || contents[0].get("role").and_then(|v| v.as_str()) != Some("user")
    {
        contents.insert(
            0,
            serde_json::json!({"role": "user", "parts": [{"text": ""}]}),
        );
    }
    let mut body = serde_json::json!({"contents": contents});
    if !system_parts.is_empty() {
        body["systemInstruction"] = serde_json::json!({
            "parts": [{"text": system_parts.join("\n")}]
        });
    }
    if let Some(tools) = parsed.get("tools").and_then(|v| v.as_array()) {
        if !tools.is_empty() {
            let decls: Vec<Value> = tools
                .iter()
                .filter_map(|t| {
                    let func = t.get("function").cloned().unwrap_or(Value::Null);
                    let name = func
                        .get("name")
                        .or_else(|| t.get("name"))
                        .and_then(|v| v.as_str())?
                        .to_string();
                    Some(serde_json::json!({
                        "name": name,
                        "description": func.get("description").cloned().unwrap_or(Value::Null),
                        "parameters": func.get("parameters").cloned().unwrap_or(Value::Null),
                    }))
                })
                .collect();
            if !decls.is_empty() {
                body["tools"] = serde_json::json!({"functionDeclarations": decls});
            }
        }
    }
    body.to_string()
}

pub(crate) fn provider_http(
    req: &TurnRequest,
    body: &str,
    stream: bool,
    on_event: &mut dyn FnMut(&str, &str),
) -> Result<RoundOutcome, String> {
    let (https, host, port, prefix) = parse_provider_url(&req.provider_base_url)?;
    let anthropic = req.provider_type.to_lowercase().contains("anthropic");
    let gemini = req.provider_type.to_lowercase().contains("gemini");
    let body_owned: String;
    let body_ref: &str = if anthropic {
        body_owned = anthropic_translate_body(body);
        &body_owned
    } else if gemini {
        body_owned = gemini_translate_body(body);
        &body_owned
    } else {
        body
    };
    let mut path = if anthropic {
        anthropic_messages_path(&prefix)
    } else if gemini {
        let model_for_path = serde_json::from_str::<Value>(body)
            .ok()
            .and_then(|v| {
                v.get("model")
                    .and_then(|m| m.as_str())
                    .map(|s| s.to_string())
            })
            .unwrap_or_default();
        gemini_path(&prefix, &model_for_path, stream)
    } else {
        let mut p = prefix.trim_end_matches('/').to_string();
        if !p.ends_with("/chat/completions") {
            p.push_str("/chat/completions");
        }
        if p.is_empty() {
            p = "/chat/completions".to_string();
        }
        p
    };
    let host_header = if (https && port == 443) || (!https && port == 80) {
        host.clone()
    } else {
        format!("{host}:{port}")
    };
    let mut io = connect_provider_io(https, &host, port)?;

    let mut head = format!("POST {path} HTTP/1.1\r\nHost: {host_header}\r\n");
    if !req.provider_api_key.is_empty() {
        let safe_key: String = req
            .provider_api_key
            .chars()
            .filter(|c| *c != '\r' && *c != '\n')
            .collect();
        if anthropic {
            head.push_str(&format!("x-api-key: {safe_key}\r\n"));
            head.push_str("anthropic-version: 2023-06-01\r\n");
        } else if gemini {
            head.push_str(&format!("x-goog-api-key: {safe_key}\r\n"));
        } else {
            head.push_str(&format!("Authorization: Bearer {safe_key}\r\n"));
        }
    }
    head.push_str("Content-Type: application/json\r\nAccept: text/event-stream\r\nConnection: close\r\n");
    head.push_str(&format!("Content-Length: {}\r\n\r\n", body_ref.len()));
    io.write_all(head.as_bytes()).map_err(|e| e.to_string())?;
    io.write_all(body_ref.as_bytes()).map_err(|e| e.to_string())?;
    io.flush().map_err(|e| e.to_string())?;

    let mut reader = BufReader::with_capacity(8192, io);
    let mut status_line = String::new();
    let n = reader
        .read_line(&mut status_line)
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err("Empty provider response".to_string());
    }
    let status: u32 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let mut chunked = false;
    let mut content_length: Option<u64> = None;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).map_err(|e| e.to_string())?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if let Some((name, value)) = trimmed.split_once(':') {
            let name = name.trim().to_ascii_lowercase();
            let value = value.trim().to_string();
            if name == "transfer-encoding" && value.to_ascii_lowercase().contains("chunked") {
                chunked = true;
            }
            if name == "content-length" {
                content_length = value.parse().ok();
            }
        }
    }

    let mut body_reader: Box<dyn Read + Send> = if chunked {
        Box::new(ChunkedReaderG::new(reader))
    } else {
        Box::new(reader)
    };

    if status != 200 {
        let mut text = String::new();
        let _ = body_reader.by_ref().take(65536).read_to_string(&mut text);
        let snippet: String = text.chars().take(300).collect();
        return Err(format!("Provider HTTP {status}: {snippet}"));
    }
    if !stream {
        let mut full = String::new();
        let _ = body_reader.by_ref().take(1_000_000).read_to_string(&mut full);
        let value: Value = serde_json::from_str(&full)
            .map_err(|e| format!("Provider returned invalid JSON: {e}"))?;
        if gemini {
            let mut text_out = String::new();
            let mut calls: Vec<ToolCallAccum> = Vec::new();
            if let Some(parts) = value
                .pointer("/candidates/0/content/parts")
                .and_then(|v| v.as_array())
            {
                for part in parts {
                    if part.get("thought") == Some(&Value::Bool(true)) {
                        continue;
                    }
                    if let Some(t) = part.get("text").and_then(|v| v.as_str()) {
                        text_out.push_str(t);
                    }
                    if let Some(fc) = part.get("functionCall") {
                        let name = fc
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let args_text = fc
                            .get("args")
                            .map(|v| v.to_string())
                            .unwrap_or_else(|| "{}".to_string());
                        calls.push(ToolCallAccum {
                            id: format!("gemini_call_{}", calls.len()),
                            name,
                            args_text,
                        });
                    }
                }
            }
            let usage = value.get("usageMetadata").map(|u| {
                (
                    u.get("promptTokenCount").and_then(|v| v.as_i64()).unwrap_or(0),
                    u.get("candidatesTokenCount").and_then(|v| v.as_i64()).unwrap_or(0),
                    u.get("cachedContentTokenCount").and_then(|v| v.as_i64()),
                )
            });
            return Ok(RoundOutcome {
                text: text_out,
                tool_calls: calls,
                usage,
            });
        }
        if anthropic {
            let mut text_out = String::new();
            let mut calls: Vec<ToolCallAccum> = Vec::new();
            if let Some(blocks) = value.get("content").and_then(|v| v.as_array()) {
                for block in blocks {
                    match block.get("type").and_then(|v| v.as_str()) {
                        Some("text") => {
                            if let Some(t) = block.get("text").and_then(|v| v.as_str()) {
                                text_out.push_str(t);
                            }
                        }
                        Some("tool_use") => {
                            calls.push(ToolCallAccum {
                                id: block.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                name: block.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                args_text: block
                                    .get("input")
                                    .map(|v| v.to_string())
                                    .unwrap_or_else(|| "{}".to_string()),
                            });
                        }
                        _ => {}
                    }
                }
            }
            let usage = value.get("usage").map(|u| {
                (
                    u.get("input_tokens").and_then(|v| v.as_i64()).unwrap_or(0),
                    u.get("output_tokens").and_then(|v| v.as_i64()).unwrap_or(0),
                    u.get("cache_read_input_tokens").and_then(|v| v.as_i64()),
                )
            });
            return Ok(RoundOutcome {
                text: text_out,
                tool_calls: calls,
                usage,
            });
        }
        let text_out = value
            .pointer("/choices/0/message/content")
            .and_then(|c| c.as_str())
            .or_else(|| value.pointer("/choices/0/text").and_then(|c| c.as_str()))
            .unwrap_or("")
            .to_string();
        let mut calls: Vec<ToolCallAccum> = Vec::new();
        if let Some(items) = value
            .pointer("/choices/0/message/tool_calls")
            .and_then(|v| v.as_array())
        {
            for item in items {
                calls.push(ToolCallAccum {
                    id: item.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    name: item
                        .pointer("/function/name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    args_text: item
                        .pointer("/function/arguments")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                });
            }
        }
        let usage = parse_usage(&value);
        return Ok(RoundOutcome {
            text: text_out,
            tool_calls: calls,
            usage,
        });
    }

    let _ = content_length;

    let mut tool_acc: Vec<ToolCallAccum> = Vec::new();
    let mut anthropic_tools: std::collections::HashMap<usize, ToolCallAccum> =
        std::collections::HashMap::new();
    let mut gemini_calls: Vec<ToolCallAccum> = Vec::new();
    let mut gemini_usage: Option<(i64, i64, Option<i64>)> = None;
    let mut anthropic_input_tokens: i64 = 0;
    let mut anthropic_output_tokens: i64 = 0;
    let mut anthropic_cached: Option<i64> = None;
    let mut anthropic_seen_usage = false;
    let mut usage_captured: Option<(i64, i64, Option<i64>)> = None;
    let mut br = BufReader::with_capacity(8192, body_reader);
    let mut acc = String::new();
    loop {
        let mut line = String::new();
        let n = br.read_line(&mut line).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        let Some(rest) = trimmed.strip_prefix("data:") else {
            continue;
        };
        let payload = rest.strip_prefix(' ').unwrap_or(rest);
        if payload == "[DONE]" {
            break;
        }
        let Ok(value) = serde_json::from_str::<Value>(payload) else {
            continue;
        };
        if gemini {
            let mut stop_after = false;
            if let Some(parts) = value
                .pointer("/candidates/0/content/parts")
                .and_then(|v| v.as_array())
            {
                for part in parts {
                    if part.get("thought") == Some(&Value::Bool(true)) {
                        if let Some(t) = part.get("text").and_then(|v| v.as_str()) {
                            if !t.is_empty() {
                                on_event("reasoning", t);
                            }
                        }
                        continue;
                    }
                    if let Some(t) = part.get("text").and_then(|v| v.as_str()) {
                        if !t.is_empty() {
                            acc.push_str(t);
                            on_event("text", t);
                        }
                    }
                    if let Some(fc) = part.get("functionCall") {
                        let name = fc
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let args_obj: serde_json::Map<String, Value> = fc
                            .get("args")
                            .and_then(|v| v.as_object().cloned())
                            .unwrap_or_default();
                        let mut merged = false;
                        if let Some(last) = gemini_calls.last_mut() {
                            if last.name == name {
                                if let Ok(Value::Object(existing)) =
                                    serde_json::from_str::<Value>(&last.args_text)
                                {
                                    if args_obj.keys().all(|k| !existing.contains_key(k)) {
                                        let mut merged_obj = existing;
                                        for (k2, v2) in args_obj.iter() {
                                            merged_obj.insert(k2.clone(), v2.clone());
                                        }
                                        last.args_text =
                                            Value::Object(merged_obj).to_string();
                                        merged = true;
                                    }
                                }
                            }
                        }
                        if !merged {
                            gemini_calls.push(ToolCallAccum {
                                id: format!("gemini_call_{}", gemini_calls.len()),
                                name,
                                args_text: Value::Object(args_obj).to_string(),
                            });
                        }
                    }
                }
            }
            if let Some(u) = value.get("usageMetadata") {
                gemini_usage = Some((
                    u.get("promptTokenCount").and_then(|v| v.as_i64()).unwrap_or(0),
                    u.get("candidatesTokenCount").and_then(|v| v.as_i64()).unwrap_or(0),
                    u.get("cachedContentTokenCount").and_then(|v| v.as_i64()),
                ));
            }
            if value.pointer("/candidates/0/finishReason").is_some() {
                // Gemini marks the final streamed chunk; still drain loop ends on EOF.
                stop_after = true;
            }
            if stop_after {
                break;
            }
            continue;
        }
        if anthropic {
            let mut stop_after = false;
            match value.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                "message_start" => {
                    if let Some(u) = value.pointer("/message/usage") {
                        anthropic_input_tokens =
                            u.get("input_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
                        anthropic_cached =
                            u.get("cache_read_input_tokens").and_then(|v| v.as_i64());
                        anthropic_seen_usage = true;
                    }
                }
                "content_block_start" => {
                    let idx = value.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                    if let Some(cb) = value.get("content_block") {
                        if cb.get("type").and_then(|v| v.as_str()) == Some("tool_use") {
                            anthropic_tools.insert(
                                idx,
                                ToolCallAccum {
                                    id: cb.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                    name: cb.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                    args_text: String::new(),
                                },
                            );
                        }
                    }
                }
                "content_block_delta" => {
                    let idx = value.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                    if let Some(delta) = value.get("delta") {
                        match delta.get("type").and_then(|v| v.as_str()) {
                            Some("text_delta") => {
                                if let Some(t) = delta.get("text").and_then(|v| v.as_str()) {
                                    if !t.is_empty() {
                                        acc.push_str(t);
                                        on_event("text", t);
                                    }
                                }
                            }
                            Some("thinking_delta") => {
                                if let Some(t) = delta.get("thinking").and_then(|v| v.as_str()) {
                                    if !t.is_empty() {
                                        on_event("reasoning", t);
                                    }
                                }
                            }
                            Some("input_json_delta") => {
                                if let Some(partial) =
                                    delta.get("partial_json").and_then(|v| v.as_str())
                                {
                                    if let Some(entry) = anthropic_tools.get_mut(&idx) {
                                        entry.args_text.push_str(partial);
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
                "message_delta" => {
                    if let Some(u) = value.get("usage") {
                        anthropic_output_tokens =
                            u.get("output_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
                        anthropic_seen_usage = true;
                    }
                }
                "error" => {
                    let msg = value
                        .pointer("/error/message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown provider error");
                    return Err(format!("Provider error: {}", msg));
                }
                "message_stop" => {
                    stop_after = true;
                }
                _ => {}
            }
            if stop_after {
                break;
            }
            continue;
        }
        if let Some(content) = value
            .pointer("/choices/0/delta/content")
            .and_then(|c| c.as_str())
        {
            if !content.is_empty() {
                acc.push_str(content);
                on_event("text", content);
            }
        }
        if let Some(reasoning) = value
            .pointer("/choices/0/delta/reasoning_content")
            .and_then(|c| c.as_str())
        {
            if !reasoning.is_empty() {
                on_event("reasoning", reasoning);
            }
        }
        if let Some(parsed_usage) = parse_usage(&value) {
            usage_captured = Some(parsed_usage);
        }
        if let Some(calls) = value
            .pointer("/choices/0/delta/tool_calls")
            .and_then(|v| v.as_array())
        {
            for call in calls {
                let idx = call.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                while tool_acc.len() <= idx {
                    tool_acc.push(ToolCallAccum::default());
                }
                if let Some(id) = call.get("id").and_then(|v| v.as_str()) {
                    if !id.is_empty() {
                        tool_acc[idx].id = id.to_string();
                    }
                }
                if let Some(function) = call.get("function") {
                    if let Some(name) = function.get("name").and_then(|v| v.as_str()) {
                        if !name.is_empty() {
                            tool_acc[idx].name = name.to_string();
                        }
                    }
                    if let Some(args) = function.get("arguments").and_then(|v| v.as_str()) {
                        tool_acc[idx].args_text.push_str(args);
                    }
                }
            }
        }
    }
    if gemini {
        return Ok(RoundOutcome {
            text: acc,
            tool_calls: gemini_calls
                .into_iter()
                .filter(|tc| !tc.name.is_empty() || !tc.id.is_empty())
                .collect(),
            usage: gemini_usage,
        });
    }
    if anthropic {
        let mut indices: Vec<usize> = anthropic_tools.keys().copied().collect();
        indices.sort_unstable();
        let mut ordered: Vec<ToolCallAccum> = Vec::new();
        for idx in indices {
            if let Some(tc) = anthropic_tools.remove(&idx) {
                if !tc.name.is_empty() || !tc.id.is_empty() {
                    ordered.push(tc);
                }
            }
        }
        return Ok(RoundOutcome {
            text: acc,
            tool_calls: ordered,
            usage: if anthropic_seen_usage {
                Some((anthropic_input_tokens, anthropic_output_tokens, anthropic_cached))
            } else {
                None
            },
        });
    }
    Ok(RoundOutcome {
        text: acc,
        tool_calls: tool_acc
            .into_iter()
            .filter(|tc| !tc.name.is_empty() || !tc.id.is_empty())
            .collect(),
        usage: usage_captured,
    })
}
