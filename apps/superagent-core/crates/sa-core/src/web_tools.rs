// Web fetch/search family: fetch_url, web_search, search_journal and
// their HTML extraction helpers. Transport (http_get_text/http_get_full)
// stays in the host.
use serde_json::Value;

use crate::host::{
    http_get_full_with_timeout, http_get_text, load_model_config_json,
    request_question, TurnRequest,
};

fn html_to_markdown(html: &str) -> String {
    let mut md = html.to_string();
    for tag in [
        "script", "style", "head", "nav", "footer", "iframe", "noscript", "header",
    ] {
        let pattern = format!(r"(?is)<{tag}\b[^>]*>.*?</{tag}>");
        if let Ok(re) = regex::Regex::new(&pattern) {
            md = re.replace_all(&md, "").into_owned();
        }
    }
    for (tag, prefix) in [("h1", "#"), ("h2", "##"), ("h3", "###"), ("h4", "####")] {
        let pattern = format!(r"(?is)<{tag}\b[^>]*>(.*?)</{tag}>");
        if let Ok(re) = regex::Regex::new(&pattern) {
            let replacement = format!("\n{prefix} $1\n");
            md = re.replace_all(&md, replacement.as_str()).into_owned();
        }
    }
    let strip_tags = regex::Regex::new(r"(?s)<[^>]+>").unwrap();
    if let Ok(re) = regex::Regex::new(r#"(?is)<a\b[^>]*href="([^"]*)"[^>]*>(.*?)</a>"#) {
        md = re
            .replace_all(&md, |caps: &regex::Captures| {
                let text = strip_tags.replace_all(&caps[2], "").trim().to_string();
                if text.is_empty() {
                    String::new()
                } else {
                    format!("[{text}]({})", &caps[1])
                }
            })
            .into_owned();
    }
    if let Ok(re) = regex::Regex::new(r"(?is)<li\b[^>]*>(.*?)</li>") {
        md = re.replace_all(&md, "\n* $1").into_owned();
    }
    if let Ok(re) = regex::Regex::new(r"(?is)<p\b[^>]*>(.*?)</p>") {
        md = re.replace_all(&md, "\n\n$1\n\n").into_owned();
    }
    if let Ok(re) = regex::Regex::new(r"(?is)<br\s*/?>") {
        md = re.replace_all(&md, "\n").into_owned();
    }
    md = strip_tags.replace_all(&md, " ").into_owned();
    md = md
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'");
    if let Ok(re) = regex::Regex::new(r"[ \t]+") {
        md = re.replace_all(&md, " ").into_owned();
    }
    if let Ok(re) = regex::Regex::new(r"\n\s*\n\s*\n+") {
        md = re.replace_all(&md, "\n\n").into_owned();
    }
    md.trim().to_string()
}

pub(crate) fn execute_fetch_url(args: &Value) -> (String, bool) {
    let url = args
        .get("url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if url.trim().is_empty() {
        return ("Error: fetch_url requires a url".to_string(), true);
    }
    match http_get_text(&url) {
        Ok((status, body, content_type)) => {
            if status != 200 {
                return (format!("Failed to fetch URL. Status: {status}"), false);
            }
            if content_type.contains("application/json") {
                match serde_json::from_str::<Value>(&body) {
                    Ok(v) => (serde_json::to_string_pretty(&v).unwrap_or(body), false),
                    Err(_) => (body.chars().take(256_000).collect(), false),
                }
            } else if content_type.contains("html") {
                (
                    html_to_markdown(&body).chars().take(256_000).collect(),
                    false,
                )
            } else {
                (body.chars().take(256_000).collect(), false)
            }
        }
        Err(e) => (format!("Failed to fetch URL: {e}"), true),
    }
}

fn url_encode_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'!' | b'\''
            | b'(' | b')' | b'*' => out.push(b as char),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
            if let Ok(v) = u8::from_str_radix(hex, 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn ddg_decode_uddg(url: &str) -> String {
    if let Some(pos) = url.find("uddg=") {
        let rest = &url[pos + 5..];
        let enc = rest.split('&').next().unwrap_or("");
        return percent_decode(enc);
    }
    url.to_string()
}

fn strip_tags_simple(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_tag = false;
    for ch in s.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ => {
                if !in_tag {
                    out.push(ch);
                }
            }
        }
    }
    out
}

#[allow(dead_code)]
fn ddg_href_in_tag(tag: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let pos = lower.find("href=\"")?;
    let rest = &tag[pos + 6..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

#[allow(dead_code)]
fn ddg_anchor_class_first(block: &str, class: &str) -> Option<(Option<String>, String)> {
    let lower = block.to_ascii_lowercase();
    let needle = format!("<a class=\"{}\"", class.to_ascii_lowercase());
    let mut from = 0usize;
    while let Some(off) = lower[from..].find(&needle) {
        let tag_start = from + off;
        let gt_rel = lower[tag_start..].find('>')?;
        let tag_end = tag_start + gt_rel;
        let tag = &block[tag_start..=tag_end];
        let href = ddg_href_in_tag(tag);
        let inner_start = tag_end + 1;
        if let Some(close) = lower[inner_start..].find("</a>") {
            return Some((href, block[inner_start..inner_start + close].to_string()));
        }
        from = tag_end + 1;
    }
    None
}

#[allow(dead_code)]
fn ddg_div_class_first(block: &str, class: &str) -> Option<String> {
    let lower = block.to_ascii_lowercase();
    let needle = format!("<div class=\"{}\"", class.to_ascii_lowercase());
    let off = lower.find(&needle)?;
    let gt_rel = lower[off..].find('>')?;
    let inner_start = off + gt_rel + 1;
    let close = lower[inner_start..].find("</div>")?;
    Some(block[inner_start..inner_start + close].to_string())
}

#[allow(dead_code)]
fn ddg_result_blocks(html: &str) -> Vec<String> {
    let lower = html.to_ascii_lowercase();
    let mut blocks: Vec<String> = Vec::new();
    let mut from = 0usize;
    while let Some(off) = lower[from..].find("<div class=\"result") {
        let start = from + off;
        let Some(gt) = lower[start..].find('>') else { break };
        let inner_start = start + gt + 1;
        let mut scan = inner_start;
        let mut found: Option<usize> = None;
        while let Some(c) = lower[scan..].find("</div>") {
            let close1 = scan + c;
            let after = close1 + 6;
            let rest = &lower[after..];
            let skipped = rest.len() - rest.trim_start().len();
            if rest[skipped..].starts_with("</div>") {
                found = Some(close1);
                break;
            }
            scan = after;
        }
        let Some(end) = found else { break };
        blocks.push(html[inner_start..end].to_string());
        from = end + 6;
    }
    blocks
}

#[allow(dead_code)]
fn ddg_iter_anchors(html: &str) -> Vec<(String, String)> {
    let lower = html.to_ascii_lowercase();
    let mut out: Vec<(String, String)> = Vec::new();
    let mut from = 0usize;
    while let Some(off) = lower[from..].find("<a") {
        let tag_start = from + off;
        let after_a = tag_start + 2;
        let next_ch = lower[after_a..].chars().next().unwrap_or(' ');
        if next_ch != ' ' && next_ch != '>' && next_ch != '\t' && next_ch != '\n' {
            from = after_a;
            continue;
        }
        let Some(gt) = lower[tag_start..].find('>') else { break };
        let tag_end = tag_start + gt;
        let inner_start = tag_end + 1;
        let Some(close) = lower[inner_start..].find("</a>") else { break };
        out.push((
            html[tag_start..=tag_end].to_string(),
            html[inner_start..inner_start + close].to_string(),
        ));
        from = inner_start + close + 4;
    }
    out
}

fn ddg_ts_results(html: &str) -> Vec<String> {
    let block_re = regex::Regex::new(
        r#"(?is)<div class="result[^"]*">([\s\S]*?)</div>\s*</div>"#,
    )
    .unwrap();
    let snippet_a = regex::Regex::new(
        r#"(?is)<a class="result__snippet"[^>]*>([\s\S]*?)</a>"#,
    )
    .unwrap();
    let url_a = regex::Regex::new(r#"(?is)<a class="result__url"[^>]*>([\s\S]*?)</a>"#)
        .unwrap();
    let snippet_b = regex::Regex::new(
        r#"(?is)<div class="result__snippet"[^>]*>([\s\S]*?)</div>"#,
    )
    .unwrap();
    let url_href = regex::Regex::new(r#"(?i)<a class="result__url"[^>]*href="([^"]*)""#)
        .unwrap();
    let snippet_href = regex::Regex::new(
        r#"(?i)<a class="result__snippet"[^>]*href="([^"]*)""#,
    )
    .unwrap();
    let mut results: Vec<String> = Vec::new();
    let mut count = 0usize;
    for block_match in block_re.captures_iter(html) {
        if count >= 5 {
            break;
        }
        let block = &block_match[1];
        let title = snippet_a
            .captures(block)
            .or_else(|| url_a.captures(block))
            .and_then(|cap| cap.get(1).map(|m| m.as_str().to_string()))
            .map(|raw| strip_tags_simple(&raw).trim().to_string())
            .unwrap_or_default();
        let snippet = snippet_a
            .captures(block)
            .or_else(|| snippet_b.captures(block))
            .and_then(|cap| cap.get(1).map(|m| m.as_str().to_string()))
            .map(|raw| strip_tags_simple(&raw).trim().to_string())
            .unwrap_or_default();
        let raw_url = url_href
            .captures(block)
            .or_else(|| snippet_href.captures(block))
            .and_then(|cap| cap.get(1).map(|m| m.as_str().to_string()))
            .unwrap_or_default();
        let url = if let Some(rest) = raw_url.strip_prefix("//") {
            format!("https:{rest}")
        } else {
            raw_url
        };
        let url = ddg_decode_uddg(&url);
        if !title.is_empty() || !snippet.is_empty() {
            results.push(format!("Title: {title}\nURL: {url}\nSnippet: {snippet}"));
            count += 1;
        }
    }
    if results.is_empty() {
        let link_re = regex::Regex::new(
            r#"(?i)<a href="([^"]+)"[^>]*class="result__url"[^>]*>([^<]+)</a>"#,
        )
        .unwrap();
        for cap in link_re.captures_iter(html) {
            if count >= 5 {
                break;
            }
            let url = ddg_decode_uddg(&cap[1]);
            results.push(format!("URL: {url}"));
            count += 1;
        }
    }
    if results.is_empty() {
        let fallback_re = regex::Regex::new(
            r#"(?is)<a[^>]*href="([^"]*)"[^>]*class="[^"]*result__url[^"]*"[^>]*>([\s\S]*?)</a>"#,
        )
        .unwrap();
        for cap in fallback_re.captures_iter(html) {
            if count >= 5 {
                break;
            }
            let url = ddg_decode_uddg(&cap[1]);
            let title = strip_tags_simple(&cap[2]).trim().to_string();
            results.push(format!("Title: {title}\nURL: {url}"));
            count += 1;
        }
    }
    results
}

struct JournalResult {
    source: String,
    title: String,
    authors: String,
    year: String,
    url_or_doi: String,
    description: Option<String>,
}

fn journal_decode_entities(html: &str) -> String {
    html.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&nbsp;", " ")
}

fn journal_clean_html(html: &str) -> String {
    let no_tags = strip_tags_simple(html);
    let decoded = journal_decode_entities(&no_tags);
    decoded.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn journal_parse_xml_tag(xml: &str, tag: &str) -> String {
    let lower = xml.to_ascii_lowercase();
    let open = format!("<{}", tag.to_ascii_lowercase());
    let Some(start) = lower.find(&open) else {
        return String::new();
    };
    let Some(gt) = lower[start..].find('>') else {
        return String::new();
    };
    let inner_start = start + gt + 1;
    let close = format!("</{}>", tag.to_ascii_lowercase());
    let Some(end_rel) = lower[inner_start..].find(&close) else {
        return String::new();
    };
    xml[inner_start..inner_start + end_rel].to_string()
}

const JOURNAL_UA: &str = "Superagent/1.0 (mailto:info@superagent.ai)";

fn journal_url(template_env: &str, default_template: &str, query_enc: &str, limit: i64) -> String {
    let template = std::env::var(template_env).unwrap_or_else(|_| default_template.to_string());
    template
        .replace("{query}", query_enc)
        .replace("{limit}", &limit.to_string())
}

fn journal_get_json(
    url: &str,
    extra_headers: &[(&str, &str)],
) -> Result<(u32, String, Vec<(String, String)>), String> {
    match http_get_full_with_timeout(
        url,
        extra_headers,
        JOURNAL_UA,
        Some(std::time::Duration::from_secs(8)),
    ) {
        Ok((status, body, _, headers)) => Ok((status, body, headers)),
        Err(e) => Err(e),
    }
}

fn journal_header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

fn prompt_for_journal_key(
    req: &TurnRequest,
    key: &mut String,
    prompt: &str,
    skip_option: &str,
    second_prompt: &str,
    config_field: &str,
) {
    let options = vec![
        skip_option.to_string(),
        "Yes, enter key now".to_string(),
    ];
    let Some(answer) = request_question(
        &req.session_id,
        &req.workspace,
        prompt,
        &options,
        false,
        None,
    ) else {
        return;
    };
    if answer != "Yes, enter key now" {
        return;
    }
    let Some(key_answer) = request_question(
        &req.session_id,
        &req.workspace,
        second_prompt,
        &[],
        false,
        Some("text"),
    ) else {
        return;
    };
    let trimmed = key_answer.trim().to_string();
    *key = trimmed.clone();
    let mut cfg = load_model_config_json();
    if !cfg.is_object() {
        cfg = serde_json::json!({});
    }
    if let Some(obj) = cfg.as_object_mut() {
        obj.insert(config_field.to_string(), Value::String(trimmed));
        let _ = crate::mcp_tools::save_model_config_json(&cfg);
    }
}

pub(crate) fn execute_search_journal(req: &TurnRequest, args: &Value) -> (String, bool) {
    let query = match args.get("query") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => "undefined".to_string(),
        Some(other) => other.to_string(),
    };
    let provider = args
        .get("provider")
        .and_then(|v| v.as_str())
        .unwrap_or("auto")
        .to_string();
    let limit: i64 = match args.get("limit") {
        Some(Value::Number(n)) => n.as_f64().map(|f| f.trunc() as i64).unwrap_or(5),
        _ => 5,
    };
    let cfg = load_model_config_json();
    let mut semantic_key = cfg
        .get("semanticScholarKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mut core_key = cfg
        .get("coreKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if provider == "semanticscholar" && semantic_key.is_empty() {
        prompt_for_journal_key(
            req,
            &mut semantic_key,
            "Semantic Scholar API Key is not configured. Would you like to provide one?",
            "No, run without key (rate-limited)",
            "Enter your Semantic Scholar API Key:",
            "semanticScholarKey",
        );
    }
    if provider == "core" && core_key.is_empty() {
        prompt_for_journal_key(
            req,
            &mut core_key,
            "CORE API Key is not configured. CORE requires an API key to search. Enter one?",
            "No, skip CORE",
            "Enter your CORE API Key:",
            "coreKey",
        );
    }
    let query_enc = url_encode_component(&query);

    let fetch_openalex = |query_enc: &str, limit: i64| -> Result<Vec<JournalResult>, String> {
        let url = journal_url(
            "SUPERAGENT_JOURNAL_OPENALEX_URL",
            "https://api.openalex.org/works?search={query}&per-page={limit}",
            query_enc,
            limit,
        );
        let (status, body, headers) = journal_get_json(&url, &[])?;
        if status == 429 {
            let retry_after = journal_header(&headers, "retry-after").unwrap_or("unknown");
            return Err(format!(
                "OpenAlex Rate Limited. Retry after: {retry_after}s"
            ));
        }
        if !(200..300).contains(&status) {
            return Err(format!("OpenAlex search failed with status {status}"));
        }
        let data: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
        let mut out = Vec::new();
        if let Some(items) = data.get("results").and_then(|v| v.as_array()) {
            for item in items {
                let authors = item
                    .get("authorships")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .take(3)
                            .filter_map(|a| {
                                a.pointer("/author/display_name").and_then(|v| v.as_str())
                            })
                            .collect::<Vec<_>>()
                            .join(", ")
                    })
                    .unwrap_or_default();
                out.push(JournalResult {
                    source: "OpenAlex".to_string(),
                    title: journal_clean_html(item.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled")),
                    authors: if authors.is_empty() { "Unknown".to_string() } else { authors },
                    year: item
                        .get("publication_year")
                        .and_then(|v| v.as_i64())
                        .map(|y| y.to_string())
                        .unwrap_or_else(|| "N/A".to_string()),
                    url_or_doi: item
                        .get("doi")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string())
                        .or_else(|| item.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()))
                        .unwrap_or_else(|| "N/A".to_string()),
                    description: None,
                });
            }
        }
        Ok(out)
    };

    let fetch_arxiv = |query_enc: &str, limit: i64| -> Result<Vec<JournalResult>, String> {
        let url = journal_url(
            "SUPERAGENT_JOURNAL_ARXIV_URL",
            "https://export.arxiv.org/api/query?search_query=all:{query}&max_results={limit}",
            query_enc,
            limit,
        );
        let (status, body, _) = journal_get_json(&url, &[])?;
        if status == 429 {
            return Err("ArXiv Rate Limited.".to_string());
        }
        if !(200..300).contains(&status) {
            return Err(format!("ArXiv search failed with status {status}"));
        }
        let mut out = Vec::new();
        let lower = body.to_ascii_lowercase();
        let mut from = 0usize;
        while let Some(off) = lower[from..].find("<entry>") {
            let start = from + off + 7;
            let Some(end_rel) = lower[start..].find("</entry>") else {
                break;
            };
            let entry = &body[start..start + end_rel];
            let title = journal_clean_html(&journal_parse_xml_tag(entry, "title"));
            let summary = journal_clean_html(&journal_parse_xml_tag(entry, "summary"));
            let id = journal_clean_html(&journal_parse_xml_tag(entry, "id"));
            let mut authors: Vec<String> = Vec::new();
            let entry_lower = entry.to_ascii_lowercase();
            let mut afrom = 0usize;
            while let Some(aoff) = entry_lower[afrom..].find("<author>") {
                let astart = afrom + aoff + 8;
                let Some(aend_rel) = entry_lower[astart..].find("</author>") else {
                    break;
                };
                let ablock = &entry[astart..astart + aend_rel];
                let name = journal_clean_html(&journal_parse_xml_tag(ablock, "name"));
                if !name.is_empty() {
                    authors.push(name);
                }
                afrom = astart + aend_rel + 9;
            }
            let authors_str = authors.iter().take(3).cloned().collect::<Vec<_>>().join(", ");
            let description = format!(
                "{}{}",
                summary.chars().take(200).collect::<String>(),
                if summary.chars().count() > 200 { "..." } else { "" }
            );
            out.push(JournalResult {
                source: "ArXiv".to_string(),
                title,
                authors: if authors_str.is_empty() {
                    "Unknown".to_string()
                } else {
                    authors_str
                },
                year: "N/A".to_string(),
                url_or_doi: id,
                description: Some(description),
            });
            from = start + end_rel + 8;
        }
        Ok(out)
    };

    let fetch_semantic = |query_enc: &str,
                          limit: i64,
                          key: &str|
     -> Result<Vec<JournalResult>, String> {
        let url = journal_url(
            "SUPERAGENT_JOURNAL_SEMANTICSCHOLAR_URL",
            "https://api.semanticscholar.org/graph/v1/paper/search?query={query}&limit={limit}&fields=title,authors,year,url,abstract",
            query_enc,
            limit,
        );
        let mut extra_owned: Vec<(String, String)> = Vec::new();
        if !key.is_empty() {
            extra_owned.push(("x-api-key".to_string(), key.to_string()));
        }
        let extra_refs: Vec<(&str, &str)> =
            extra_owned.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        let (status, body, _) = journal_get_json(&url, &extra_refs)?;
        if status == 429 {
            return Err("Semantic Scholar Rate Limited.".to_string());
        }
        if !(200..300).contains(&status) {
            return Err(format!("Semantic Scholar failed with status {status}"));
        }
        let data: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
        let mut out = Vec::new();
        if let Some(items) = data.get("data").and_then(|v| v.as_array()) {
            for item in items {
                let authors = item
                    .get("authors")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|a| a.get("name").and_then(|v| v.as_str()))
                            .collect::<Vec<_>>()
                            .join(", ")
                    })
                    .unwrap_or_default();
                let description = item
                    .get("abstract")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|a| format!("{}...", journal_clean_html(a).chars().take(200).collect::<String>()));
                out.push(JournalResult {
                    source: "Semantic Scholar".to_string(),
                    title: journal_clean_html(item.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled")),
                    authors: if authors.is_empty() { "Unknown".to_string() } else { authors },
                    year: item
                        .get("year")
                        .and_then(|v| v.as_i64())
                        .map(|y| y.to_string())
                        .unwrap_or_else(|| "N/A".to_string()),
                    url_or_doi: item
                        .get("url")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| "N/A".to_string()),
                    description,
                });
            }
        }
        Ok(out)
    };

    let fetch_crossref = |query_enc: &str, limit: i64| -> Result<Vec<JournalResult>, String> {
        let url = journal_url(
            "SUPERAGENT_JOURNAL_CROSSREF_URL",
            "https://api.crossref.org/works?query={query}&rows={limit}",
            query_enc,
            limit,
        );
        let (status, body, _) = journal_get_json(&url, &[])?;
        if status == 429 {
            return Err("Crossref Rate Limited.".to_string());
        }
        if !(200..300).contains(&status) {
            return Err(format!("Crossref search failed with status {status}"));
        }
        let data: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
        let mut out = Vec::new();
        if let Some(items) = data.pointer("/message/items").and_then(|v| v.as_array()) {
            for item in items {
                let title_raw = item
                    .get("title")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|t| t.as_str())
                            .collect::<Vec<_>>()
                            .join(" ")
                    })
                    .unwrap_or_default();
                let authors = item
                    .get("author")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .map(|a| {
                                format!(
                                    "{} {}",
                                    a.get("given").and_then(|v| v.as_str()).unwrap_or(""),
                                    a.get("family").and_then(|v| v.as_str()).unwrap_or("")
                                )
                                .trim()
                                .to_string()
                            })
                            .collect::<Vec<_>>()
                            .join(", ")
                    })
                    .unwrap_or_default();
                let year = item
                    .pointer("/created/date-parts/0/0")
                    .and_then(|v| v.as_i64())
                    .map(|y| y.to_string())
                    .unwrap_or_else(|| "N/A".to_string());
                out.push(JournalResult {
                    source: "Crossref".to_string(),
                    title: journal_clean_html(if title_raw.is_empty() { "Untitled" } else { &title_raw }),
                    authors: if authors.is_empty() { "Unknown".to_string() } else { authors },
                    year,
                    url_or_doi: item
                        .get("DOI")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(|d| format!("https://doi.org/{d}"))
                        .unwrap_or_else(|| "N/A".to_string()),
                    description: None,
                });
            }
        }
        Ok(out)
    };

    let fetch_core = |query_enc: &str,
                      limit: i64,
                      key: &str|
     -> Result<Vec<JournalResult>, String> {
        if key.is_empty() {
            return Ok(Vec::new());
        }
        let url = journal_url(
            "SUPERAGENT_JOURNAL_CORE_URL",
            "https://api.core.ac.uk/v3/search/works?q={query}&limit={limit}",
            query_enc,
            limit,
        );
        let auth = format!("Bearer {key}");
        let extra: Vec<(&str, &str)> = vec![("Authorization", auth.as_str())];
        let (status, body, _) = journal_get_json(&url, &extra)?;
        if status == 429 {
            return Err("CORE Rate Limited.".to_string());
        }
        if !(200..300).contains(&status) {
            return Err(format!("CORE failed with status {status}"));
        }
        let data: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
        let mut out = Vec::new();
        if let Some(items) = data.get("results").and_then(|v| v.as_array()) {
            for item in items {
                let authors = item
                    .get("authors")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|a| a.get("name").and_then(|v| v.as_str()))
                            .collect::<Vec<_>>()
                            .join(", ")
                    })
                    .unwrap_or_default();
                out.push(JournalResult {
                    source: "CORE".to_string(),
                    title: journal_clean_html(item.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled")),
                    authors: if authors.is_empty() { "Unknown".to_string() } else { authors },
                    year: item
                        .get("yearPublished")
                        .and_then(|v| v.as_i64())
                        .map(|y| y.to_string())
                        .unwrap_or_else(|| "N/A".to_string()),
                    url_or_doi: item
                        .get("downloadUrl")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| "N/A".to_string()),
                    description: None,
                });
            }
        }
        Ok(out)
    };

    let mut final_results: Vec<JournalResult> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    if provider == "auto" {
        match fetch_openalex(&query_enc, limit) {
            Ok(list) => final_results.extend(list),
            Err(e) => errors.push(e),
        }
        match fetch_crossref(&query_enc, limit) {
            Ok(list) => final_results.extend(list),
            Err(e) => errors.push(e),
        }
        match fetch_arxiv(&query_enc, limit) {
            Ok(list) => final_results.extend(list),
            Err(e) => errors.push(e),
        }
        match fetch_semantic(&query_enc, limit, &semantic_key) {
            Ok(list) => final_results.extend(list),
            Err(e) => {
                if !semantic_key.is_empty() {
                    errors.push(e);
                }
            }
        }
        if !core_key.is_empty() {
            match fetch_core(&query_enc, limit, &core_key) {
                Ok(list) => final_results.extend(list),
                Err(e) => errors.push(e),
            }
        }
    } else {
        let result = match provider.as_str() {
            "openalex" => fetch_openalex(&query_enc, limit),
            "arxiv" => fetch_arxiv(&query_enc, limit),
            "semanticscholar" => fetch_semantic(&query_enc, limit, &semantic_key),
            "crossref" => fetch_crossref(&query_enc, limit),
            "core" => fetch_core(&query_enc, limit, &core_key),
            _ => Ok(Vec::new()),
        };
        match result {
            Ok(list) => final_results.extend(list),
            Err(e) => errors.push(e),
        }
    }

    let mut formatted: Vec<String> = Vec::new();
    if !final_results.is_empty() {
        let mut source_order: Vec<String> = Vec::new();
        for r in &final_results {
            if !source_order.contains(&r.source) {
                source_order.push(r.source.clone());
            }
        }
        for source in &source_order {
            formatted.push(format!("--- {source} Results ---"));
            for item in final_results.iter().filter(|r| &r.source == source) {
                let mut text = format!(
                    "Title: {}\nAuthors: {}\nYear: {}\nLink/DOI: {}",
                    item.title, item.authors, item.year, item.url_or_doi
                );
                if let Some(desc) = &item.description {
                    text.push_str(&format!("\nSummary: {desc}"));
                }
                formatted.push(text);
            }
        }
        if !errors.is_empty() {
            formatted.push(format!(
                "(Note: {} upstream academic source(s) unavailable or rate-limited: {})",
                errors.len(),
                errors.join("; ")
            ));
        }
    } else {
        if !errors.is_empty() {
            formatted.push(format!(
                "Academic engine warnings/errors encountered:\n- {}",
                errors.join("\n- ")
            ));
        }
        formatted.push("No academic journal results found. Falling back to general web search...".to_string());
        let fallback_query = format!("{query} academic journal paper");
        let (web_text, _) = execute_web_search(&serde_json::json!({"query": fallback_query}));
        formatted.push(web_text);
    }
    (formatted.join("\n\n"), false)
}

pub(crate) fn execute_web_search(args: &Value) -> (String, bool) {
    let query = match args.get("query") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => "undefined".to_string(),
        Some(other) => other.to_string(),
    };
    let encoded = url_encode_component(&query);
    let template = std::env::var("SUPERAGENT_WEB_SEARCH_URL")
        .unwrap_or_else(|_| "https://html.duckduckgo.com/html/?q={query}".to_string());
    let url = if template.contains("{query}") {
        template.replace("{query}", &encoded)
    } else if template.contains('?') {
        format!("{template}&q={encoded}")
    } else {
        format!("{template}?q={encoded}")
    };
    let (status, html) = match http_get_text(&url) {
        Ok((s, b, _)) => (s, b),
        Err(e) => return (format!("Search error: {e}"), true),
    };
    if !(200..300).contains(&status) {
        return (format!("Search failed with status {status}"), false);
    }
    let results = ddg_ts_results(&html);
    if results.is_empty() {
        ("No results found.".to_string(), false)
    } else {
        (results.join("\n\n"), false)
    }
}

#[cfg(test)]
mod html_markdown_tests {
    use super::{ddg_ts_results, html_to_markdown};

    #[test]
    fn ddg_parser_keeps_ts_url_fallback_and_decodes_uddg() {
        let html = r#"<a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%26b&x=1" class="result__url">Example</a>"#;
        assert_eq!(
            ddg_ts_results(html),
            vec!["URL: https://example.com/a&b".to_string()]
        );
    }

    #[test]
    fn converts_headings_links_lists_paragraphs_and_entities() {
        let html = r#"<html><head><title>T</title></head><body><header>HEADER</header><h1>Title</h1><p>Hello <b>bold</b><br>next</p><a href="https://example.com">Link <span>me</span></a><ul><li>one</li><li>two</li></ul><script>evil()</script><footer>FOOT</footer><p>Tom &amp; Jerry&nbsp;!</p></body></html>"#;
        let md = html_to_markdown(html);
        for absent in ["evil()", "FOOT", "HEADER", "<h1>"] {
            assert!(!md.contains(absent), "unexpected {absent:?} in: {md}");
        }
        for expected in [
            "# Title",
            "Hello bold",
            "next",
            "[Link me](https://example.com)",
            "* one",
            "Tom & Jerry !",
        ] {
            assert!(md.contains(expected), "missing {expected:?} in: {md}");
        }
    }
}
