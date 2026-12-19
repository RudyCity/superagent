//! Visual content contract v1: validate inert chart/card/diagram/svg fences.
//!
//! Port of `src/core/content/visualBlocks.ts`. The markdown is never mutated;
//! `extract_visual_blocks` returns the validated blocks a client may render.

use regex::Regex;
use serde_json::{Map, Value};

const VISUAL_CONTENT_VERSION: f64 = 1.0;
const LIMIT_POINTS: usize = 40;
const LIMIT_SERIES: usize = 6;
const LIMIT_ITEMS: usize = 24;
const LIMIT_SVG_BYTES: usize = 200_000;
const LIMIT_SPEC_CHARS: usize = 60_000;

const CHART_TYPES: [&str; 6] = ["bar", "line", "area", "sparkline", "donut", "kpi"];
const CARD_TYPES: [&str; 5] = ["stat", "progress", "comparison", "timeline", "facts"];
const FENCE_LANGS: [&str; 6] = ["chart", "card", "svg", "mermaid", "flowchart", "sequence"];

fn format_number(n: &serde_json::Number) -> String {
    if let Some(i) = n.as_i64() {
        return i.to_string();
    }
    if let Some(u) = n.as_u64() {
        return u.to_string();
    }
    let f = n.as_f64().unwrap_or(0.0);
    if f.fract() == 0.0 && f.abs() < 1e21 {
        format!("{f:.0}")
    } else {
        f.to_string()
    }
}

fn number_value(f: f64) -> Value {
    if f.fract() == 0.0 && f.abs() <= 9_007_199_254_740_991.0 {
        Value::from(f as i64)
    } else {
        serde_json::Number::from_f64(f)
            .map(Value::Number)
            .unwrap_or(Value::Null)
    }
}

fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => format_number(n),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(js_string).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

fn text(value: Option<&Value>) -> Option<String> {
    let Some(value) = value else {
        return None;
    };
    match value {
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Value::Number(n) => {
            let f = n.as_f64()?;
            if f.is_finite() {
                Some(format_number(n))
            } else {
                None
            }
        }
        _ => None,
    }
}

fn number_string(text: &str) -> Option<f64> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Some(0.0);
    }
    let lower = trimmed.to_ascii_lowercase();
    let parsed = if let Some(hex) = lower.strip_prefix("0x") {
        u64::from_str_radix(hex, 16).ok().map(|v| v as f64)
    } else if let Some(binary) = lower.strip_prefix("0b") {
        u64::from_str_radix(binary, 2).ok().map(|v| v as f64)
    } else if let Some(octal) = lower.strip_prefix("0o") {
        u64::from_str_radix(octal, 8).ok().map(|v| v as f64)
    } else {
        trimmed.parse::<f64>().ok()
    };
    parsed.filter(|v| v.is_finite())
}

fn number(value: Option<&Value>) -> Option<f64> {
    let value = value?;
    match value {
        Value::Number(n) => n.as_f64().filter(|v| v.is_finite()),
        Value::String(s) => number_string(s),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        _ => None,
    }
}

fn parse_json_object(body: &str) -> Option<Map<String, Value>> {
    if body.trim().is_empty() || body.encode_utf16().count() > LIMIT_SPEC_CHARS {
        return None;
    }
    match serde_json::from_str::<Value>(body) {
        Ok(Value::Object(map)) => Some(map),
        _ => None,
    }
}

fn read_version(source: &Map<String, Value>) -> f64 {
    match source.get("v").or_else(|| source.get("version")) {
        Some(Value::Number(n)) => n.as_f64().filter(|v| v.is_finite()).unwrap_or(1.0),
        _ => 1.0,
    }
}

fn parse_chart_spec(source: &Map<String, Value>) -> Result<Value, (&'static str, String)> {
    let chart_type = source
        .get("type")
        .and_then(Value::as_str)
        .filter(|t| CHART_TYPES.contains(t));
    let mut data: Vec<Value> = Vec::new();
    if let Some(entries) = source.get("data").and_then(Value::as_array) {
        for entry in entries.iter().take(LIMIT_POINTS) {
            let Some(entry) = entry.as_object() else {
                continue;
            };
            let Some(value) = number(entry.get("value")) else {
                continue;
            };
            let label = text(entry.get("label")).unwrap_or_else(|| (data.len() + 1).to_string());
            data.push(serde_json::json!({"label": label, "value": number_value(value)}));
        }
    }

    let mut series: Vec<serde_json::Map<String, Value>> = Vec::new();
    if let Some(entries) = source.get("series").and_then(Value::as_array) {
        for entry in entries.iter().take(LIMIT_SERIES) {
            let Some(row) = entry.as_object() else {
                continue;
            };
            let values: Vec<Value> = row
                .get("values")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .take(LIMIT_POINTS)
                        .filter_map(|value| number(Some(value)).map(number_value))
                        .collect()
                })
                .unwrap_or_default();
            if values.is_empty() {
                continue;
            }
            let name = text(row.get("name")).unwrap_or_else(|| format!("series {}", series.len() + 1));
            let mut row_out = Map::new();
            row_out.insert("name".to_string(), Value::String(name));
            row_out.insert("values".to_string(), Value::Array(values));
            series.push(row_out);
        }
    }

    let mut labels: Vec<String> = source
        .get("labels")
        .and_then(Value::as_array)
        .map(|list| list.iter().take(LIMIT_POINTS).map(js_string).collect())
        .unwrap_or_default();
    if !series.is_empty() {
        let width = series
            .iter()
            .filter_map(|item| item.get("values").and_then(Value::as_array).map(Vec::len))
            .min()
            .unwrap_or(0);
        for item in series.iter_mut() {
            if let Some(values) = item.get("values").and_then(Value::as_array).cloned() {
                item.insert(
                    "values".to_string(),
                    Value::Array(values.into_iter().take(width).collect()),
                );
            }
        }
        labels.truncate(width);
        while labels.len() < width {
            labels.push((labels.len() + 1).to_string());
        }
    } else if !data.is_empty() {
        labels = data
            .iter()
            .filter_map(|point| point.get("label").and_then(Value::as_str).map(str::to_string))
            .collect();
    }

    if chart_type == Some("area") && series.is_empty() && !data.is_empty() {
        let name = text(source.get("title")).unwrap_or_else(|| "value".to_string());
        let values: Vec<Value> = data
            .iter()
            .filter_map(|point| point.get("value").cloned())
            .collect();
        let mut row = Map::new();
        row.insert("name".to_string(), Value::String(name));
        row.insert("values".to_string(), Value::Array(values));
        series.push(row);
        labels = data
            .iter()
            .filter_map(|point| point.get("label").and_then(Value::as_str).map(str::to_string))
            .collect();
    }

    let value = text(source.get("value"));
    let usable = !series.is_empty() || !data.is_empty();
    let Some(chart_type) = chart_type else {
        return Err(("invalid-spec", "Unknown chart type.".to_string()));
    };
    if chart_type == "kpi" && value.is_none() && !usable {
        return Err(("invalid-spec", "A kpi chart needs value or data.".to_string()));
    }
    if chart_type != "kpi" && !usable {
        return Err((
            "invalid-spec",
            "A chart needs data or series points.".to_string(),
        ));
    }

    let mut spec = Map::new();
    spec.insert("type".to_string(), Value::String(chart_type.to_string()));
    for (key, item) in [
        ("title", text(source.get("title"))),
        ("unit", text(source.get("unit"))),
        ("caption", text(source.get("caption"))),
        ("value", value),
        ("delta", text(source.get("delta"))),
    ] {
        if let Some(item) = item {
            spec.insert(key.to_string(), Value::String(item));
        }
    }
    spec.insert(
        "labels".to_string(),
        Value::Array(labels.into_iter().map(Value::String).collect()),
    );
    spec.insert(
        "series".to_string(),
        Value::Array(series.into_iter().map(Value::Object).collect()),
    );
    spec.insert("data".to_string(), Value::Array(data));

    let mut block = Map::new();
    block.insert("kind".to_string(), Value::String("chart".to_string()));
    block.insert("v".to_string(), Value::from(1));
    block.insert("spec".to_string(), Value::Object(spec));
    Ok(Value::Object(block))
}

fn parse_card_spec(source: &Map<String, Value>) -> Result<Value, (&'static str, String)> {
    let card_type = source
        .get("type")
        .and_then(Value::as_str)
        .filter(|t| CARD_TYPES.contains(t));
    let Some(card_type) = card_type else {
        return Err(("invalid-spec", "Unknown card type.".to_string()));
    };

    let mut items: Vec<Value> = Vec::new();
    if let Some(entries) = source.get("items").and_then(Value::as_array) {
        for entry in entries.iter().take(LIMIT_ITEMS) {
            let Some(row) = entry.as_object() else {
                continue;
            };
            let Some(label) = text(row.get("label")) else {
                continue;
            };
            let mut item = Map::new();
            item.insert("label".to_string(), Value::String(label));
            if let Some(value) = text(row.get("value")) {
                item.insert("value".to_string(), Value::String(value));
            }
            if let Some(max) = number(row.get("max")).filter(|max| *max > 0.0) {
                item.insert("max".to_string(), number_value(max));
            }
            for key in ["delta", "detail"] {
                if let Some(value) = text(row.get(key)) {
                    item.insert(key.to_string(), Value::String(value));
                }
            }
            if let Some(state) = row
                .get("state")
                .and_then(Value::as_str)
                .filter(|state| matches!(*state, "done" | "active" | "pending"))
            {
                item.insert("state".to_string(), Value::String(state.to_string()));
            }
            items.push(Value::Object(item));
        }
    }

    let value = text(source.get("value"));
    let first_value = items
        .first()
        .and_then(|item| item.get("value"))
        .and_then(Value::as_str);
    if card_type == "stat" && value.is_none() && first_value.is_none() {
        return Err((
            "invalid-spec",
            "A stat card needs value or one item value.".to_string(),
        ));
    }
    if card_type != "stat" && items.is_empty() {
        return Err((
            "invalid-spec",
            "This card needs at least one item.".to_string(),
        ));
    }

    let trend: Vec<Value> = source
        .get("trend")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .take(LIMIT_POINTS)
                .filter_map(|value| number(Some(value)).map(number_value))
                .collect()
        })
        .unwrap_or_default();

    let mut spec = Map::new();
    spec.insert("type".to_string(), Value::String(card_type.to_string()));
    for (key, item) in [
        ("title", text(source.get("title"))),
        ("unit", text(source.get("unit"))),
        ("caption", text(source.get("caption"))),
        ("value", value),
        ("delta", text(source.get("delta"))),
    ] {
        if let Some(item) = item {
            spec.insert(key.to_string(), Value::String(item));
        }
    }
    if trend.len() > 1 {
        spec.insert("trend".to_string(), Value::Array(trend));
    }
    spec.insert("items".to_string(), Value::Array(items));

    let mut block = Map::new();
    block.insert("kind".to_string(), Value::String("card".to_string()));
    block.insert("v".to_string(), Value::from(1));
    block.insert("spec".to_string(), Value::Object(spec));
    Ok(Value::Object(block))
}

fn parse_diagram(source: &str) -> Result<Value, (&'static str, String)> {
    let first_line = source
        .split('\n')
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    let sequence = Regex::new(r"(?i)^sequenceDiagram\b").unwrap();
    let flowchart = Regex::new(r"(?i)^(?:graph|flowchart)\s+(?:TB|TD|BT|LR|RL)\b").unwrap();
    let format = if sequence.is_match(first_line) {
        "sequence"
    } else if flowchart.is_match(first_line) {
        "flowchart"
    } else {
        return Err((
            "invalid-spec",
            "Diagram must start with sequenceDiagram or graph/flowchart DIR.".to_string(),
        ));
    };
    Ok(serde_json::json!({
        "kind": "diagram",
        "v": 1,
        "format": format,
        "source": source,
    }))
}

fn parse_svg(source: &str) -> Result<Value, (&'static str, String)> {
    let root = Regex::new(r"(?i)<svg[\s>]").unwrap();
    if !root.is_match(source) {
        return Err(("invalid-spec", "SVG block has no <svg> root.".to_string()));
    }
    if source.len() > LIMIT_SVG_BYTES {
        return Err(("over-limit", "SVG block exceeds the byte limit.".to_string()));
    }
    let script = Regex::new(r"(?i)<script\b").unwrap();
    let handler = Regex::new(r"(?i)\son[a-z]+\s*=").unwrap();
    if script.is_match(source) || handler.is_match(source) {
        return Err((
            "unsafe-svg",
            "SVG block contains script or inline event handlers.".to_string(),
        ));
    }
    Ok(serde_json::json!({"kind": "svg", "v": 1, "markup": source}))
}

pub(crate) fn parse_visual_block(
    lang: &str,
    body: &str,
) -> Result<Value, (&'static str, String)> {
    let language = lang.trim().to_ascii_lowercase();
    if !FENCE_LANGS.contains(&language.as_str()) {
        return Err((
            "unsupported-version",
            format!("Unknown visual fence \"{lang}\"."),
        ));
    }
    if language == "svg" {
        return parse_svg(body);
    }
    if matches!(language.as_str(), "mermaid" | "flowchart" | "sequence") {
        return parse_diagram(body);
    }
    let Some(source) = parse_json_object(body) else {
        return Err((
            "invalid-spec",
            "Fence body is not a JSON object.".to_string(),
        ));
    };
    let version = read_version(&source);
    if version > VISUAL_CONTENT_VERSION {
        let version_text = if version.fract() == 0.0 {
            format!("{version:.0}")
        } else {
            version.to_string()
        };
        return Err((
            "unsupported-version",
            format!("Visual spec v{version_text} is newer than v1."),
        ));
    }
    if language == "chart" {
        parse_chart_spec(&source)
    } else {
        parse_card_spec(&source)
    }
}

/// Scan assistant markdown for validated visual fences. Invalid bodies stay in
/// the markdown; callers only get the blocks that passed validation.
pub fn extract_visual_blocks(markdown: &str) -> Vec<Value> {
    let mut blocks = Vec::new();
    if markdown.is_empty() {
        return blocks;
    }
    let normalized = markdown.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut index = 0;
    while index < lines.len() {
        let trimmed = lines[index].trim();
        if !trimmed.starts_with("```") {
            index += 1;
            continue;
        }
        let lang = trimmed[3..]
            .trim()
            .split_whitespace()
            .next()
            .unwrap_or("")
            .to_string();
        let mut body: Vec<&str> = Vec::new();
        index += 1;
        let mut closed = false;
        while index < lines.len() {
            if lines[index].trim().starts_with("```") {
                closed = true;
                index += 1;
                break;
            }
            body.push(lines[index]);
            index += 1;
        }
        if !closed {
            break;
        }
        if !FENCE_LANGS.contains(&lang.to_ascii_lowercase().as_str()) {
            continue;
        }
        if let Ok(block) = parse_visual_block(&lang, &body.join("\n")) {
            blocks.push(block);
        }
    }
    blocks
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extracts_chart_and_normalizes_series_width() {
        let markdown = concat!(
            "before\n",
            "```chart\n",
            "{\"type\":\"line\",\"title\":\"Latency\",\"labels\":[\"a\",\"b\"],",
            "\"series\":[{\"name\":\"p50\",\"values\":[1,2,3]}],\"data\":[]}\n",
            "```\n",
            "after"
        );
        let blocks = extract_visual_blocks(markdown);
        assert_eq!(blocks.len(), 1);
        let spec = &blocks[0]["spec"];
        assert_eq!(blocks[0]["kind"], "chart");
        assert_eq!(blocks[0]["v"], 1);
        assert_eq!(spec["type"], "line");
        assert_eq!(spec["title"], "Latency");
        assert_eq!(spec["labels"], json!(["a", "b", "3"]));
        assert_eq!(spec["series"][0]["name"], "p50");
        assert_eq!(spec["series"][0]["values"], json!([1, 2, 3]));
        assert!(spec.get("unit").is_none());
    }

    #[test]
    fn extracts_cards_and_keeps_only_valid_items() {
        let markdown = concat!(
            "```card\n",
            "{\"type\":\"stat\",\"title\":\"Build\",\"value\":\"42\",",
            "\"items\":[{\"label\":\"a\",\"value\":\"1\"},{\"bad\":true}],",
            "\"trend\":[1,2]}\n",
            "```"
        );
        let blocks = extract_visual_blocks(markdown);
        assert_eq!(blocks.len(), 1);
        let spec = &blocks[0]["spec"];
        assert_eq!(blocks[0]["kind"], "card");
        assert_eq!(spec["value"], "42");
        assert_eq!(spec["trend"], json!([1, 2]));
        assert_eq!(spec["items"].as_array().unwrap().len(), 1);
        assert_eq!(spec["items"][0]["label"], "a");
    }

    #[test]
    fn accepts_diagrams_and_rejects_unsafe_or_malformed_fences() {
        let markdown = concat!(
            "```mermaid\n",
            "graph LR\n",
            "A-->B\n",
            "```\n",
            "```svg\n",
            "<svg viewBox=\"0 0 1 1\"><rect/></svg>\n",
            "```\n",
            "```svg\n",
            "<svg><script>alert(1)</script></svg>\n",
            "```\n",
            "```chart\n",
            "{\"type\":\"bar\"}\n",
            "```"
        );
        let blocks = extract_visual_blocks(markdown);
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0]["kind"], "diagram");
        assert_eq!(blocks[0]["format"], "flowchart");
        assert_eq!(blocks[0]["source"], "graph LR\nA-->B");
        assert_eq!(blocks[1]["kind"], "svg");
        assert_eq!(blocks[1]["markup"], "<svg viewBox=\"0 0 1 1\"><rect/></svg>");
    }

    #[test]
    fn rejects_unknown_types_versions_and_unclosed_fences() {
        assert!(extract_visual_blocks("```chart\n{\"type\":\"pie\",\"data\":[{\"value\":1}]}\n```").is_empty());
        assert!(extract_visual_blocks("```chart\n{\"v\":2,\"type\":\"bar\",\"data\":[{\"value\":1}]}\n```").is_empty());
        assert!(extract_visual_blocks("```chart\n{\"type\":\"bar\"}").is_empty());
        assert!(extract_visual_blocks("```text\nhello\n```").is_empty());
    }
}
