// Provider transport: OpenAI/Anthropic/Gemini HTTP + SSE streaming,
// request translation, usage parsing and the per-turn provider loop.
use std::io::{self, BufRead as _, BufReader, Read, Write};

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
            | "azure"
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
    // Plugin prompt slots are rendered per turn from the active workspace, so a
    // plugin-free run keeps the base prompt byte-identical.
    let plugin_guidance = crate::plugin_host::prompt_block(
        &req.workspace,
        &crate::compaction::ctx_active_user_request(&messages),
    );
    if !plugin_guidance.is_empty() {
        if !system_prompt.is_empty() {
            system_prompt.push_str("\n\n");
        }
        system_prompt.push_str(&plugin_guidance);
    }
    // Conversation fast path: the TS agent exposes only `switch_mode` for an
    // unambiguous greeting/acknowledgement (category `conversation`). The Core
    // used to send the whole static catalog on every turn, which put ~43k
    // tokens of tool schemas in front of a bare "hai". Keep the same
    // conservative rule; mixed or actionable text keeps the full toolset.
    let conversation = req.subagent.is_none()
        && crate::policy::is_simple_conversation(&crate::compaction::ctx_active_user_request(&messages));
    if conversation {
        if !system_prompt.is_empty() {
            system_prompt.push_str("\n\n");
        }
        system_prompt.push_str(
            "CLASSIFICATION: conversation\nNo tools are needed for this turn. Answer directly; only switch_mode is available.",
        );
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
        // U58: send_message appends to a nested subagent's inbox; deliver it
        // before the next provider round instead of leaving it queued forever.
        if let Some(sub) = &req.subagent {
            for text in crate::subagent_tools::take_subagent_inbox(&sub.instance_id) {
                messages.push(serde_json::json!({"role": "user", "content": text}));
            }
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
            "tools": tool_schemas_filtered(req, conversation),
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
            if let Some(sub) = &req.subagent {
                let queued = crate::subagent_tools::take_subagent_inbox(&sub.instance_id);
                if !queued.is_empty() {
                    if !outcome.text.is_empty() {
                        messages.push(serde_json::json!({
                            "role": "assistant",
                            "content": outcome.text,
                        }));
                    }
                    for text in queued {
                        messages.push(serde_json::json!({"role": "user", "content": text}));
                    }
                    continue;
                }
            }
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

pub(crate) use crate::provider_pool::ProviderIo;

/// Response body framing for one provider round.
///
/// `Chunked` and `Length` can hand their socket back to the pool once the body
/// was consumed exactly; `Eof` cannot, because such a body ends only when the
/// peer closes the connection.
pub(crate) enum Framed {
    Chunked(ChunkedReaderG<BufReader<ProviderIo>>),
    Length(io::Take<BufReader<ProviderIo>>),
    Eof(BufReader<ProviderIo>),
}

impl Framed {
    /// True when the whole framed body was already consumed.
    fn is_complete(&self) -> bool {
        match self {
            Framed::Chunked(body) => body.is_done(),
            Framed::Length(body) => body.limit() == 0,
            Framed::Eof(_) => false,
        }
    }

    fn set_read_timeout(&self, timeout: Option<std::time::Duration>) {
        match self {
            Framed::Chunked(body) => body.inner_ref().get_ref().get_ref().set_read_timeout(timeout),
            Framed::Length(body) => body.get_ref().get_ref().set_read_timeout(timeout),
            Framed::Eof(body) => body.get_ref().set_read_timeout(timeout),
        }
    }

    /// Return the socket only when the framing finished and no stray bytes are
    /// buffered, so the next request starts on a clean stream.
    fn into_clean_io(self) -> Option<ProviderIo> {
        match self {
            Framed::Chunked(body) => {
                if !body.is_done() {
                    return None;
                }
                let outer = body.into_inner();
                if !outer.buffer().is_empty() {
                    return None;
                }
                let reader = outer.into_inner();
                if !reader.buffer().is_empty() {
                    return None;
                }
                Some(reader.into_inner())
            }
            Framed::Length(body) => {
                if body.limit() != 0 || !body.get_ref().buffer().is_empty() {
                    return None;
                }
                Some(body.into_inner().into_inner())
            }
            Framed::Eof(_) => None,
        }
    }
}

impl Read for Framed {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Framed::Chunked(body) => body.read(buf),
            Framed::Length(body) => body.read(buf),
            Framed::Eof(body) => body.read(buf),
        }
    }
}

impl<R: Read> ChunkedReaderG<R> {
    fn is_done(&self) -> bool {
        self.done
    }

    fn inner_ref(&self) -> &BufReader<R> {
        &self.inner
    }

    fn into_inner(self) -> BufReader<R> {
        self.inner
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
    crate::provider_pool::connect(&crate::provider_pool::PoolKey::new(https, host, port))
}

/// One provider round over a pooled connection.
///
/// A pooled socket can be closed by the peer while it sits idle, so a failed
/// write or a status line that never arrives retries exactly once on a fresh
/// connection. Without that retry keep-alive would turn a harmless idle close
/// into a failed turn.
fn open_round(
    key: &crate::provider_pool::PoolKey,
    head: &str,
    body: &str,
) -> Result<(BufReader<ProviderIo>, String), String> {
    let mut last_error = String::new();
    for attempt in 0..2 {
        let pooled = if attempt == 0 {
            crate::provider_pool::take(key)
        } else {
            None
        };
        let mut io = match pooled {
            Some(io) => io,
            None => crate::provider_pool::connect(key)?,
        };
        let written = io
            .write_all(head.as_bytes())
            .and_then(|_| io.write_all(body.as_bytes()))
            .and_then(|_| io.flush());
        if let Err(error) = written {
            last_error = error.to_string();
            if attempt == 0 {
                continue;
            }
            return Err(last_error);
        }
        let mut reader = BufReader::with_capacity(8192, io);
        let mut status_line = String::new();
        match reader.read_line(&mut status_line) {
            Ok(0) => {
                last_error = "Empty provider response".to_string();
                if attempt == 0 {
                    continue;
                }
                return Err(last_error);
            }
            Ok(_) => return Ok((reader, status_line)),
            Err(error) => {
                last_error = error.to_string();
                if attempt == 0 {
                    continue;
                }
                return Err(last_error);
            }
        }
    }
    Err(last_error)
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

fn azure_chat_path(prefix: &str, model: &str) -> String {
    // @ai-sdk/azure chat model URL with a configured baseURL:
    // ${baseURL}/${deployment}/chat/completions?api-version=2025-03-01-preview
    const AZURE_API_VERSION: &str = "2025-03-01-preview";
    let base = prefix.trim_end_matches('/');
    if base.is_empty() {
        format!("/{model}/chat/completions?api-version={AZURE_API_VERSION}")
    } else {
        format!("{base}/{model}/chat/completions?api-version={AZURE_API_VERSION}")
    }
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
        "max_tokens": 4096,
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
    let provider_type_lower = req.provider_type.to_lowercase();
    let anthropic = provider_type_lower.contains("anthropic");
    let gemini = provider_type_lower.contains("gemini");
    let azure = provider_type_lower.contains("azure");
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
    } else if azure {
        let model_for_path = serde_json::from_str::<Value>(body)
            .ok()
            .and_then(|v| {
                v.get("model")
                    .and_then(|m| m.as_str())
                    .map(|s| s.to_string())
            })
            .unwrap_or_default();
        azure_chat_path(&prefix, &model_for_path)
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
    let mut head = format!("POST {path} HTTP/1.1\r\nHost: {host_header}\r\n");
    if !req.provider_api_key.is_empty() {
        let safe_key: String = req
            .provider_api_key
            .chars()
            .filter(|c| *c != '\r' && *c != '\n')
            .collect();
        if azure {
            head.push_str(&format!("api-key: {safe_key}\r\n"));
        } else if anthropic {
            head.push_str(&format!("x-api-key: {safe_key}\r\n"));
            head.push_str("anthropic-version: 2023-06-01\r\n");
        } else if gemini {
            head.push_str(&format!("x-goog-api-key: {safe_key}\r\n"));
        } else {
            head.push_str(&format!("Authorization: Bearer {safe_key}\r\n"));
        }
    }
    // Static headers contributed by a plugin provider recipe. Names/values are
    // stripped of CR/LF so a manifest can never inject extra header lines, and
    // the credential-bearing names above are never overwritten.
    for header_line in req.provider_headers.iter() {
        head.push_str(header_line);
        head.push_str("\r\n");
    }
    head.push_str(
        "Content-Type: application/json\r\nAccept: text/event-stream\r\nConnection: keep-alive\r\n",
    );
    head.push_str(&format!("Content-Length: {}\r\n\r\n", body_ref.len()));

    let key = crate::provider_pool::PoolKey::new(https, &host, port);
    let (mut reader, status_line) = open_round(&key, &head, body_ref)?;
    let status: u32 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let mut chunked = false;
    let mut content_length: Option<u64> = None;
    let mut connection_close = false;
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
            if name == "connection" && value.to_ascii_lowercase().contains("close") {
                connection_close = true;
            }
        }
    }

    // Only a fully framed response on a keep-alive connection may go back to
    // the pool; a close-delimited body leaves the socket unreadable.
    let allow_pool = !connection_close && (chunked || content_length.is_some());
    let mut body = if chunked {
        Framed::Chunked(ChunkedReaderG::new(reader))
    } else if let Some(length) = content_length {
        Framed::Length(reader.take(length))
    } else {
        Framed::Eof(reader)
    };

    if status != 200 {
        let mut text = String::new();
        let _ = body.by_ref().take(65536).read_to_string(&mut text);
        let snippet: String = text.chars().take(300).collect();
        return Err(format!("Provider HTTP {status}: {snippet}"));
    }
    if !stream {
        let mut full = String::new();
        let _ = body.by_ref().take(1_000_000).read_to_string(&mut full);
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
    let mut br = BufReader::with_capacity(8192, body);
    let mut acc = String::new();
    let mut stream_done = false;
    loop {
        // Cooperative abort (slice 162) must also land mid-answer. `/api/abort`
        // (Esc/Ctrl+C, TUI "Insert", `/steer`) only sets the session flag; without
        // this check the read loop keeps draining the model's whole stream when the
        // answer has no tool calls, so "Insert" degrades into "Queue".
        if crate::host::session_abort_requested(&req.session_id) {
            return Err("__ABORTED__".to_string());
        }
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
            stream_done = true;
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
        if value
            .pointer("/choices/0/finish_reason")
            .map(|v| !v.is_null())
            .unwrap_or(false)
        {
            stream_done = true;
        }
    }
    if !gemini && !anthropic && !stream_done {
        return Err("Provider stream ended before completion ([DONE] or finish_reason)".to_string());
    }
    let outcome = if gemini {
        RoundOutcome {
            text: acc,
            tool_calls: gemini_calls
                .into_iter()
                .filter(|tc| !tc.name.is_empty() || !tc.id.is_empty())
                .collect(),
            usage: gemini_usage,
        }
    } else if anthropic {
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
        RoundOutcome {
            text: acc,
            tool_calls: ordered,
            usage: if anthropic_seen_usage {
                Some((anthropic_input_tokens, anthropic_output_tokens, anthropic_cached))
            } else {
                None
            },
        }
    } else {
        RoundOutcome {
            text: acc,
            tool_calls: tool_acc
                .into_iter()
                .filter(|tc| !tc.name.is_empty() || !tc.id.is_empty())
                .collect(),
            usage: usage_captured,
        }
    };
    finish_round(br, key, allow_pool);
    Ok(outcome)
}

/// Drain the framing tail a stream loop leaves behind (`data: [DONE]` arrives
/// before the final chunk terminator) and hand the socket back to the pool
/// only when it is clean. The 1.5 s budget bounds a peer that never finishes
/// the chunk, so a broken server costs one short wait instead of a turn.
fn finish_round(mut br: BufReader<Framed>, key: crate::provider_pool::PoolKey, allow_pool: bool) {
    if !allow_pool {
        return;
    }
    // A well behaved server sends the chunk terminator right after the last
    // frame, so it is usually already buffered; do not touch the socket then.
    if br.get_ref().is_complete() {
        if let Some(io) = br.into_inner().into_clean_io() {
            crate::provider_pool::put(key, io);
        }
        return;
    }
    // Short budget: a server that never finishes the chunk must cost a few
    // hundred milliseconds, not a full read timeout.
    br.get_ref()
        .set_read_timeout(Some(std::time::Duration::from_millis(400)));
    let mut sink = [0u8; 8192];
    for _ in 0..256 {
        match br.read(&mut sink) {
            Ok(0) => break,
            Ok(_) => continue,
            Err(_) => break,
        }
    }
    if let Some(io) = br.into_inner().into_clean_io() {
        crate::provider_pool::put(key, io);
    }
}

#[cfg(test)]
mod keep_alive_tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    /// Mock OpenAI-compatible SSE endpoint: answers every request on a kept
    /// alive chunked connection and counts how many sockets it accepted.
    fn mock_provider(connections: Arc<AtomicUsize>, requests: Arc<AtomicUsize>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock provider");
        let addr = listener.local_addr().expect("mock addr");
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { return };
                connections.fetch_add(1, Ordering::SeqCst);
                let requests = requests.clone();
                std::thread::spawn(move || {
                    let mut reader = BufReader::new(stream);
                    loop {
                        let mut request_line = String::new();
                        if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
                            return;
                        }
                        let mut length = 0usize;
                        loop {
                            let mut header = String::new();
                            if reader.read_line(&mut header).unwrap_or(0) == 0 {
                                return;
                            }
                            if header == "\r\n" || header == "\n" {
                                break;
                            }
                            if let Some((name, value)) = header.split_once(':') {
                                if name.trim().eq_ignore_ascii_case("content-length") {
                                    length = value.trim().parse().unwrap_or(0);
                                }
                            }
                        }
                        let mut body = vec![0u8; length];
                        if length > 0 && reader.read_exact(&mut body).is_err() {
                            return;
                        }
                        requests.fetch_add(1, Ordering::SeqCst);
                        let payload = "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n\
                                       data: [DONE]\n\n";
                        let mut response = String::new();
                        response.push_str(
                            "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\
                             transfer-encoding: chunked\r\nconnection: keep-alive\r\n\r\n",
                        );
                        response.push_str(&format!("{:x}\r\n{payload}\r\n", payload.len()));
                        response.push_str("0\r\n\r\n");
                        let mut sock = reader.get_ref();
                        if sock.write_all(response.as_bytes()).is_err() || sock.flush().is_err() {
                            return;
                        }
                    }
                });
            }
        });
        format!("http://{addr}")
    }

    #[test]
    fn provider_rounds_reuse_one_connection() {
        let connections = Arc::new(AtomicUsize::new(0));
        let requests = Arc::new(AtomicUsize::new(0));
        let base_url = mock_provider(connections.clone(), requests.clone());
        let req = crate::host::TurnRequest {
            session_id: "sess_keepalive".to_string(),
            workspace: String::new(),
            client_mode: "tline".to_string(),
            agent_profile: String::new(),
            provider_base_url: base_url,
            provider_api_key: "test-key".to_string(),
            provider_model: "test-model".to_string(),
            provider_type: "custom".to_string(),
            provider_error: String::new(),
            provider_headers: Vec::new(),
            system_prompt: String::new(),
            model_limit: 0,
            working_limit: 0,
            subagent: None,
        };
        let mut on_event = |_kind: &str, _chunk: &str| {};
        for round in 0..3 {
            let outcome = provider_http(&req, "{}", true, &mut on_event)
                .unwrap_or_else(|e| panic!("round {round} failed: {e}"));
            assert_eq!(outcome.text, "hi");
        }
        assert_eq!(requests.load(Ordering::SeqCst), 3, "three rounds served");
        assert_eq!(
            connections.load(Ordering::SeqCst),
            1,
            "each round opened a new connection instead of reusing the pooled one"
        );
    }

    #[test]
    fn eof_without_done_or_finish_reason_is_an_error() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut length = 0usize;
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).unwrap_or(0) == 0
                        || header == "\r\n"
                        || header == "\n"
                    {
                        break;
                    }
                    if let Some((name, value)) = header.split_once(':') {
                        if name.trim().eq_ignore_ascii_case("content-length") {
                            length = value.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let mut body = vec![0u8; length];
                if length > 0 && reader.read_exact(&mut body).is_err() {
                    return;
                }
                let payload =
                    "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n";
                let response = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    payload.len(),
                    payload
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });
        let req = crate::host::TurnRequest {
            session_id: "sess_eof_test".to_string(),
            workspace: String::new(),
            client_mode: "tline".to_string(),
            agent_profile: String::new(),
            provider_base_url: format!("http://{addr}"),
            provider_api_key: "test-key".to_string(),
            provider_model: "test-model".to_string(),
            provider_type: "custom".to_string(),
            provider_error: String::new(),
            provider_headers: Vec::new(),
            system_prompt: String::new(),
            model_limit: 0,
            working_limit: 0,
            subagent: None,
        };
        let mut on_event = |_kind: &str, _chunk: &str| {};
        let err = match provider_http(&req, "{}", true, &mut on_event) {
            Ok(_) => panic!("EOF without a completion marker must fail"),
            Err(err) => err,
        };
        assert!(err.contains("completion"), "{err}");
    }

    #[test]
    fn nested_subagent_inbox_is_delivered_between_rounds() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let instance_id = format!("sub_inbox_test_{}", std::process::id());
        {
            let mut guard = crate::host::state().lock().unwrap();
            guard.sub_records.push(crate::host::SubRecord {
                id: instance_id.clone(),
                parent_session: "sess_inbox_parent".to_string(),
                type_name: "coder".to_string(),
                role: "coder".to_string(),
                status: "running".to_string(),
                result: None,
                inbox: Vec::new(),
                file_scope: Vec::new(),
            });
        }
        let server_instance = instance_id.clone();
        let requests = Arc::new(AtomicUsize::new(0));
        let server_requests = requests.clone();
        let server = std::thread::spawn(move || {
            for (index, stream) in listener.incoming().take(2).enumerate() {
                let Ok(mut stream) = stream else { return };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut length = 0usize;
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).unwrap_or(0) == 0
                        || header == "\r\n"
                        || header == "\n"
                    {
                        break;
                    }
                    if let Some((name, value)) = header.split_once(':') {
                        if name.trim().eq_ignore_ascii_case("content-length") {
                            length = value.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let mut body = vec![0u8; length];
                let _ = reader.read_exact(&mut body);
                server_requests.fetch_add(1, Ordering::SeqCst);
                if index == 0 {
                    let mut guard = crate::host::state().lock().unwrap();
                    if let Some(record) =
                        guard.sub_records.iter_mut().find(|r| r.id == server_instance)
                    {
                        record.inbox.push("follow-up".to_string());
                    }
                }
                let text = if index == 0 { "first" } else { "second" };
                let payload = format!(
                    "data: {}\n\ndata: [DONE]\n\n",
                    serde_json::json!({"choices": [{"delta": {"content": text}}]})
                );
                let response = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    payload.len(),
                    payload
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });
        let req = crate::host::TurnRequest {
            session_id: "sess_inbox_parent".to_string(),
            workspace: String::new(),
            client_mode: "tline".to_string(),
            agent_profile: String::new(),
            provider_base_url: format!("http://{addr}"),
            provider_api_key: "test-key".to_string(),
            provider_model: "test-model".to_string(),
            provider_type: "custom".to_string(),
            provider_error: String::new(),
            provider_headers: Vec::new(),
            system_prompt: String::new(),
            model_limit: 0,
            working_limit: 0,
            subagent: Some(crate::host::SubContext {
                name: "coder".to_string(),
                role: "coder".to_string(),
                allowed_tools: Vec::new(),
                file_scope: Vec::new(),
                instance_id: instance_id.clone(),
                team_id: None,
            }),
        };
        let mut on_event = |_kind: &str, _chunk: &str| {};
        let (text, _, _) = run_provider_turn_inner(
            &req,
            vec![serde_json::json!({"role": "user", "content": "start"})],
            Vec::new(),
            false,
            &mut on_event,
        )
        .expect("nested turn should continue after follow-up");
        assert_eq!(text, "firstsecond");
        let _ = server.join();
        assert_eq!(requests.load(Ordering::SeqCst), 2);
        crate::host::state()
            .lock()
            .unwrap()
            .sub_records
            .retain(|r| r.id != instance_id);
    }

    #[test]
    fn azure_provider_uses_deployment_path_and_api_key_header() {
        use std::sync::Mutex as StdMutex;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let captured = Arc::new(StdMutex::new(String::new()));
        let captured_server = captured.clone();
        let server = std::thread::spawn(move || {
            for stream in listener.incoming().take(1) {
                let Ok(mut stream) = stream else {
                    return;
                };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut request_line = String::new();
                if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
                    return;
                }
                let mut headers = request_line;
                let mut length = 0usize;
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).unwrap_or(0) == 0
                        || header == "\r\n"
                        || header == "\n"
                    {
                        break;
                    }
                    headers.push_str(&header);
                    if let Some((name, value)) = header.split_once(':') {
                        if name.trim().eq_ignore_ascii_case("content-length") {
                            length = value.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let mut body = vec![0u8; length];
                let _ = reader.read_exact(&mut body);
                *captured_server.lock().unwrap() = headers;
                let payload = "data: {\"choices\":[{\"delta\":{\"content\":\"azure-ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
                let response = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    payload.len(),
                    payload
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });
        let req = crate::host::TurnRequest {
            session_id: "sess_azure_test".to_string(),
            workspace: String::new(),
            client_mode: "tline".to_string(),
            agent_profile: String::new(),
            provider_base_url: format!("http://{addr}"),
            provider_api_key: "az-key".to_string(),
            provider_model: "deploy1".to_string(),
            provider_type: "azure".to_string(),
            provider_error: String::new(),
            provider_headers: Vec::new(),
            system_prompt: String::new(),
            model_limit: 0,
            working_limit: 0,
            subagent: None,
        };
        let mut on_event = |_kind: &str, _chunk: &str| {};
        let outcome = provider_http(
            &req,
            r#"{"model":"deploy1","messages":[],"stream":true}"#,
            true,
            &mut on_event,
        )
        .expect("azure provider round");
        assert_eq!(outcome.text, "azure-ok");
        let _ = server.join();
        let headers = captured.lock().unwrap().clone();
        assert!(
            headers.starts_with(
                "POST /deploy1/chat/completions?api-version=2025-03-01-preview HTTP/1.1\r\n"
            ),
            "{headers}"
        );
        assert!(headers.contains("\r\napi-key: az-key\r\n"), "{headers}");
        assert!(
            !headers.to_ascii_lowercase().contains("authorization: bearer"),
            "{headers}"
        );
    }
}
