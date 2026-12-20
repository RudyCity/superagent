// Document reading family: read_document + office_cli, with self-contained
// ZIP/XML text extraction for docx/xlsx/pdf. PDF authoring stays in the host.
use std::path::Path;

use serde_json::Value;

use crate::host::{
    ask_permission, current_config, file_policy, is_protected_config_path, path_last_segment, rand_hex,
    resolve_against_workspace, scope_denied, shell_policy, sub_scope_allows, team_arg_string,
    Policy, ToolCallAccum, TurnRequest,
};

fn officecli_bin() -> String {
    let local = Path::new(&current_config().config_dir)
        .join("bin")
        .join(if cfg!(windows) {
            "officecli.exe"
        } else {
            "officecli"
        });
    if local.exists() {
        local.to_string_lossy().replace('\\', "/")
    } else {
        "officecli".to_string()
    }
}

fn run_officecli_view_text(bytes: &[u8], ext: &str) -> Option<String> {
    let tmp = std::env::temp_dir().join(format!(
        "sa-doc-{}-{}.{}",
        std::process::id(),
        rand_hex(8),
        ext
    ));
    if std::fs::write(&tmp, bytes).is_err() {
        return None;
    }
    let result = crate::exec_helpers::hide_console(
        std::process::Command::new(officecli_bin())
            .args(["view", "text"])
            .arg(&tmp),
    )
    .output();
    let _ = std::fs::remove_file(&tmp);
    let out = result.ok()?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    if out.status.success() && !stdout.trim().is_empty() {
        Some(stdout)
    } else {
        None
    }
}

pub(crate) fn zip_read_entries(data: &[u8]) -> Result<Vec<(String, Vec<u8>)>, String> {
    fn u16_at(d: &[u8], off: usize) -> Option<u16> {
        d.get(off..off + 2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
    }
    fn u32_at(d: &[u8], off: usize) -> Option<u32> {
        d.get(off..off + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }
    if data.len() < 22 {
        return Err("file is too small to be a zip archive".to_string());
    }
    // Find End Of Central Directory by scanning backwards.
    let scan_start = data.len().saturating_sub(65_557);
    let mut eocd: Option<usize> = None;
    let mut i = data.len() - 22;
    loop {
        if data[i..i + 4] == [0x50, 0x4b, 0x05, 0x06] {
            eocd = Some(i);
            break;
        }
        if i == scan_start || i == 0 {
            break;
        }
        i -= 1;
    }
    let Some(eocd) = eocd else {
        return Err("zip end-of-central-directory not found".to_string());
    };
    let total = u16_at(data, eocd + 10).unwrap_or(0) as usize;
    let cd_offset = u32_at(data, eocd + 16).unwrap_or(0) as usize;
    let mut out: Vec<(String, Vec<u8>)> = Vec::new();
    let mut pos = cd_offset;
    for _ in 0..total {
        if u32_at(data, pos) != Some(0x0201_4b50) {
            return Err("invalid zip central directory".to_string());
        }
        let method = u16_at(data, pos + 10).unwrap_or(0);
        let comp_size = u32_at(data, pos + 20).unwrap_or(0) as usize;
        let name_len = u16_at(data, pos + 28).unwrap_or(0) as usize;
        let extra_len = u16_at(data, pos + 30).unwrap_or(0) as usize;
        let comment_len = u16_at(data, pos + 32).unwrap_or(0) as usize;
        let local_off = u32_at(data, pos + 42).unwrap_or(0) as usize;
        let name_start = pos + 46;
        let name = String::from_utf8_lossy(data.get(name_start..name_start + name_len).unwrap_or(&[]))
            .into_owned();
        // Local header -> compressed data.
        if u32_at(data, local_off) != Some(0x0403_4b50) {
            return Err("invalid zip local header".to_string());
        }
        let l_name_len = u16_at(data, local_off + 26).unwrap_or(0) as usize;
        let l_extra_len = u16_at(data, local_off + 28).unwrap_or(0) as usize;
        let data_start = local_off + 30 + l_name_len + l_extra_len;
        let comp = data
            .get(data_start..data_start + comp_size)
            .ok_or_else(|| "zip entry data out of bounds".to_string())?;
        let decoded: Vec<u8> = match method {
            0 => comp.to_vec(),
            8 => {
                use std::io::Read as _;
                let mut decoder = flate2::read::DeflateDecoder::new(comp);
                let mut buf: Vec<u8> = Vec::new();
                decoder
                    .read_to_end(&mut buf)
                    .map_err(|e| format!("zip inflate failed: {e}"))?;
                buf
            }
            other => return Err(format!("unsupported zip compression method {other}")),
        };
        out.push((name, decoded));
        pos = name_start + name_len + extra_len + comment_len;
    }
    Ok(out)
}

pub(crate) fn zip_entry<'a>(entries: &'a [(String, Vec<u8>)], name: &str) -> Option<&'a [u8]> {
    entries
        .iter()
        .find(|(n, _)| n == name)
        .map(|(_, d)| d.as_slice())
}

fn xml_unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    loop {
        match rest.find('&') {
            None => {
                out.push_str(rest);
                break;
            }
            Some(idx) => {
                out.push_str(&rest[..idx]);
                let after = &rest[idx..];
                let semi = after.find(';');
                match semi {
                    Some(slen) if slen <= 12 => {
                        let ent = &after[1..slen];
                        let replacement: Option<String> = match ent {
                            "lt" => Some("<".to_string()),
                            "gt" => Some(">".to_string()),
                            "amp" => Some("&".to_string()),
                            "quot" => Some("\"".to_string()),
                            "apos" => Some("'".to_string()),
                            _ => {
                                if let Some(hex) = ent.strip_prefix("#x").or_else(|| ent.strip_prefix("#X")) {
                                    u32::from_str_radix(hex, 16)
                                        .ok()
                                        .and_then(char::from_u32)
                                        .map(|c| c.to_string())
                                } else if let Some(dec) = ent.strip_prefix('#') {
                                    dec.parse::<u32>()
                                        .ok()
                                        .and_then(char::from_u32)
                                        .map(|c| c.to_string())
                                } else {
                                    None
                                }
                            }
                        };
                        match replacement {
                            Some(r) => {
                                out.push_str(&r);
                                rest = &after[slen + 1..];
                            }
                            None => {
                                out.push('&');
                                rest = &after[1..];
                            }
                        }
                    }
                    _ => {
                        out.push('&');
                        rest = &after[1..];
                    }
                }
            }
        }
    }
    out
}

fn docx_heading_level(style_val: &str) -> Option<usize> {
    let lower = style_val.to_ascii_lowercase();
    for lvl in 1..=6 {
        if lower == format!("heading{lvl}") || lower == format!("heading {lvl}") {
            return Some(lvl);
        }
    }
    None
}

fn docx_paragraphs(xml: &str) -> Vec<String> {
    let mut paragraphs: Vec<String> = Vec::new();
    let mut current: Option<String> = None;
    let mut heading_level: Option<usize> = None;
    let mut is_list_item = false;
    let mut in_table = false;
    let mut table_rows: Vec<Vec<String>> = Vec::new();
    let mut current_row: Vec<String> = Vec::new();
    let mut current_cell: Option<String> = None;

    let flush_para = |buf: String,
                      hl: Option<usize>,
                      list: bool,
                      in_cell: &mut Option<String>,
                      out: &mut Vec<String>| {
        let trimmed = buf.trim().to_string();
        if let Some(cell) = in_cell.as_mut() {
            if !trimmed.is_empty() {
                if !cell.is_empty() {
                    cell.push(' ');
                }
                cell.push_str(&trimmed);
            }
            return;
        }
        if trimmed.is_empty() {
            return;
        }
        if let Some(lvl) = hl {
            out.push(format!("{} {trimmed}", "#".repeat(lvl)));
        } else if list {
            out.push(format!("- {trimmed}"));
        } else {
            out.push(trimmed);
        }
    };

    let bytes = xml.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            let tag_end = match xml[i..].find('>') {
                Some(rel) => i + rel,
                None => break,
            };
            let tag = &xml[i + 1..tag_end];
            let is_close = tag.starts_with('/');
            let tag_name = tag
                .trim_start_matches('/')
                .split_whitespace()
                .next()
                .unwrap_or("")
                .trim_end_matches('/');
            match tag_name {
                "w:tbl" if !is_close => {
                    in_table = true;
                    table_rows.clear();
                }
                "w:tbl" if is_close => {
                    if !table_rows.is_empty() {
                        let cols = table_rows.iter().map(|r| r.len()).max().unwrap_or(0);
                        if cols > 0 {
                            let mut md_lines: Vec<String> = Vec::new();
                            for (idx, row) in table_rows.iter().enumerate() {
                                let mut padded = row.clone();
                                while padded.len() < cols {
                                    padded.push(String::new());
                                }
                                md_lines.push(format!("| {} |", padded.join(" | ")));
                                if idx == 0 {
                                    md_lines.push(format!(
                                        "| {} |",
                                        vec!["---"; cols].join(" | ")
                                    ));
                                }
                            }
                            paragraphs.push(md_lines.join("\n"));
                        }
                    }
                    in_table = false;
                    table_rows.clear();
                }
                "w:tr" if !is_close && in_table => current_row.clear(),
                "w:tr" if is_close && in_table => {
                    if !current_row.is_empty() {
                        table_rows.push(std::mem::take(&mut current_row));
                    }
                }
                "w:tc" if !is_close && in_table => current_cell = Some(String::new()),
                "w:tc" if is_close && in_table => {
                    if let Some(cell) = current_cell.take() {
                        current_row.push(cell.replace('|', "\\|"));
                    }
                }
                "w:p" if !is_close => {
                    if let Some(done) = current.take() {
                        flush_para(done, heading_level.take(), is_list_item, &mut current_cell, &mut paragraphs);
                    }
                    current = Some(String::new());
                    heading_level = None;
                    is_list_item = false;
                }
                "w:p" if is_close => {
                    if let Some(done) = current.take() {
                        flush_para(done, heading_level.take(), is_list_item, &mut current_cell, &mut paragraphs);
                    }
                    is_list_item = false;
                }
                "w:pStyle" if !is_close => {
                    if let Some(val) = xml_attr(tag, "w:val") {
                        heading_level = docx_heading_level(val);
                    }
                }
                "w:numPr" if !is_close => {
                    is_list_item = true;
                }
                "w:t" if !is_close => {
                    if let Some(buf) = &mut current {
                        let close = xml[tag_end..]
                            .find("</w:t>")
                            .map(|rel| tag_end + rel);
                        if let Some(close_at) = close {
                            buf.push_str(&xml_unescape(&xml[tag_end + 1..close_at]));
                            i = close_at + 6;
                            continue;
                        }
                    }
                }
                "w:tab" => {
                    if let Some(buf) = &mut current {
                        buf.push('\t');
                    }
                }
                "w:br" => {
                    if let Some(buf) = &mut current {
                        buf.push('\n');
                    }
                }
                _ => {}
            }
            i = tag_end + 1;
        } else {
            i += 1;
        }
    }
    if let Some(done) = current.take() {
        flush_para(done, heading_level, is_list_item, &mut current_cell, &mut paragraphs);
    }
    paragraphs
}

fn docx_to_text(data: &[u8]) -> Result<String, String> {
    let entries = zip_read_entries(data)?;
    let xml_bytes = zip_entry(&entries, "word/document.xml")
        .ok_or_else(|| "word/document.xml missing".to_string())?;
    let xml = String::from_utf8_lossy(xml_bytes).into_owned();
    let paras: Vec<String> = docx_paragraphs(&xml)
        .into_iter()
        .filter(|p| !p.trim().is_empty())
        .collect();
    Ok(paras.join("\n\n"))
}

fn xml_attr<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let pat_d = format!("{name}=\"");
    if let Some(idx) = tag.find(&pat_d) {
        let start = idx + pat_d.len();
        let end = tag[start..].find('"').map(|r| start + r)?;
        return Some(&tag[start..end]);
    }
    let pat_s = format!("{name}='");
    let idx = tag.find(&pat_s)?;
    let start = idx + pat_s.len();
    let end = tag[start..].find('\'').map(|r| start + r)?;
    Some(&tag[start..end])
}

fn xml_inner_texts(xml: &str, local: &str) -> Vec<String> {
    // Concatenated <t> contents per <si> handled by caller via tag scan.
    let open_pat = format!("<{local}");
    let close_pat = format!("</{local}>");
    let mut out: Vec<String> = Vec::new();
    let mut rest = xml;
    loop {
        let Some(start_rel) = rest.find(&open_pat) else {
            break;
        };
        let after_open = &rest[start_rel..];
        let Some(gt_rel) = after_open.find('>') else {
            break;
        };
        let text_start = start_rel + gt_rel + 1;
        match rest[text_start..].find(&close_pat) {
            Some(end_rel) => {
                out.push(xml_unescape(&rest[text_start..text_start + end_rel]));
                rest = &rest[text_start + end_rel + close_pat.len()..];
            }
            None => break,
        }
    }
    out
}

pub(crate) fn xlsx_shared_strings(entries: &[(String, Vec<u8>)]) -> Vec<String> {
    let Some(xml_bytes) = zip_entry(entries, "xl/sharedStrings.xml") else {
        return Vec::new();
    };
    let xml = String::from_utf8_lossy(xml_bytes).into_owned();
    let mut items: Vec<String> = Vec::new();
    let mut rest = xml.as_str();
    loop {
        let Some(start_rel) = rest.find("<si") else {
            break;
        };
        let after = &rest[start_rel..];
        let Some(end_rel) = after.find("</si>") else {
            break;
        };
        let chunk = &after[..end_rel];
        items.push(xml_inner_texts(chunk, "t").join(""));
        rest = &after[end_rel + 5..];
    }
    items
}

pub(crate) fn csv_escape(value: &str) -> String {
    if value.contains(',') || value.contains('"') || value.contains('\n') {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_string()
    }
}

pub(crate) fn xlsx_sheet_rows(xml: &str, shared: &[String]) -> Vec<Vec<String>> {
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut rest = xml;
    loop {
        let Some(row_rel) = rest.find("<row") else {
            break;
        };
        let after = &rest[row_rel..];
        let Some(row_end_rel) = after.find("</row>").or_else(|| after.find("<row")) else {
            break;
        };
        let row_chunk = &after[..row_end_rel];
        // Cells
        let mut cells: Vec<(usize, String)> = Vec::new();
        let mut crest = row_chunk;
        loop {
            let Some(c_rel) = crest.find("<c") else {
                break;
            };
            let c_after = &crest[c_rel..];
            let Some(gt_rel) = c_after.find('>') else {
                break;
            };
            let open_tag = &c_after[..gt_rel];
            let col_idx: usize = xml_attr(open_tag, "r")
                .map(|r| {
                    let letters: String =
                        r.chars().take_while(|c| c.is_ascii_alphabetic()).collect();
                    let mut n: i64 = 0;
                    for ch in letters.chars() {
                        n = n * 26 + (ch.to_ascii_uppercase() as i64 - 'A' as i64 + 1);
                    }
                    (n.max(1) - 1) as usize
                })
                .unwrap_or(0);
            let cell_type = xml_attr(open_tag, "t").unwrap_or("");
            let cell_end = c_after.find("</c>").map(|r| r).unwrap_or(c_after.len());
            let cell_body = &c_after[gt_rel + 1..cell_end];
            let value: String = if cell_type == "s" {
                let idx_text = xml_inner_texts(cell_body, "v")
                    .join("")
                    .trim()
                    .to_string();
                idx_text
                    .parse::<usize>()
                    .ok()
                    .and_then(|i| shared.get(i).cloned())
                    .unwrap_or_default()
            } else if cell_type == "inlineStr" {
                xml_inner_texts(cell_body, "t").join("")
            } else {
                xml_inner_texts(cell_body, "v").join("")
            };
            cells.push((col_idx, value));
            if cell_end >= c_after.len() {
                break;
            }
            crest = &c_after[cell_end + 4..];
        }
        if !cells.is_empty() {
            cells.sort_by_key(|(idx, _)| *idx);
            let max_col = cells.iter().map(|(i, _)| *i).max().unwrap_or(0);
            let mut fields: Vec<String> = vec![String::new(); max_col + 1];
            for (idx, v) in cells {
                fields[idx] = csv_escape(&v);
            }
            rows.push(fields);
        }
        rest = &after[row_end_rel..];
        if row_end_rel == 0 {
            break;
        }
    }
    rows
}

fn xlsx_sheet_csv(xml: &str, shared: &[String]) -> String {
    xlsx_sheet_rows(xml, shared)
        .iter()
        .map(|fields| fields.join(","))
        .collect::<Vec<_>>()
        .join("\n")
}

pub(crate) fn xlsx_to_sheets(data: &[u8]) -> Result<Vec<(String, String)>, String> {
    let entries = zip_read_entries(data)?;
    let shared = xlsx_shared_strings(&entries);
    let workbook_xml = zip_entry(&entries, "xl/workbook.xml")
        .ok_or_else(|| "xl/workbook.xml missing".to_string())?;
    let workbook = String::from_utf8_lossy(workbook_xml).into_owned();
    let rels_map: Vec<(String, String)> = {
        let rels_xml = zip_entry(&entries, "xl/_rels/workbook.xml.rels")
            .map(|b| String::from_utf8_lossy(b).into_owned())
            .unwrap_or_default();
        let mut v: Vec<(String, String)> = Vec::new();
        let mut rest = rels_xml.as_str();
        loop {
            let Some(rel) = rest.find("<Relationship") else {
                break;
            };
            let after = &rest[rel..];
            let Some(gt) = after.find('>') else {
                break;
            };
            let tag = &after[..gt];
            if let (Some(id), Some(target)) =
                (xml_attr(tag, "Id"), xml_attr(tag, "Target"))
            {
                v.push((id.to_string(), target.to_string()));
            }
            rest = &after[gt + 1..];
        }
        v
    };
    let mut sheets: Vec<(String, String)> = Vec::new();
    let mut rest = workbook.as_str();
    loop {
        let Some(rel) = rest.find("<sheet") else {
            break;
        };
        let after = &rest[rel..];
        let Some(gt) = after.find('>') else {
            break;
        };
        let tag = &after[..gt];
        let name = xml_attr(tag, "name").unwrap_or("Sheet").to_string();
        let rid = xml_attr(tag, "r:id").unwrap_or("").to_string();
        let target = rels_map
            .iter()
            .find(|(id, _)| *id == rid)
            .map(|(_, t)| t.clone())
            .unwrap_or_default();
        let entry_name = if let Some(stripped) = target.strip_prefix('/') {
            stripped.to_string()
        } else if target.starts_with("xl/") {
            target.clone()
        } else {
            format!("xl/{target}")
        };
        if let Some(xml_bytes) = zip_entry(&entries, &entry_name) {
            let xml = String::from_utf8_lossy(xml_bytes).into_owned();
            sheets.push((name, xlsx_sheet_csv(&xml, &shared)));
        }
        rest = &after[gt + 1..];
    }
    Ok(sheets)
}

/// Native BIFF8 `.xls` / `.xlsx` / `.ods` workbook reader via `calamine` (U117).
pub(crate) fn xls_to_sheets(data: &[u8]) -> Result<Vec<(String, String)>, String> {
    use calamine::{open_workbook_auto_from_rs, Data, Reader};
    use std::io::Cursor;
    let mut wb = open_workbook_auto_from_rs(Cursor::new(data))
        .map_err(|e| format!("Failed to open spreadsheet: {e}"))?;
    let sheet_names = wb.sheet_names().to_vec();
    let escape_csv = |s: &str| -> String {
        if s.contains([',', '"', '\n', '\r']) {
            format!("\"{}\"", s.replace('"', "\"\""))
        } else {
            s.to_string()
        }
    };
    let fmt_cell = |c: &Data| -> String {
        match c {
            Data::Empty => String::new(),
            Data::String(s) => s.clone(),
            Data::Float(f) => {
                if f.fract() == 0.0 && f.abs() < 1e15 {
                    format!("{}", *f as i64)
                } else {
                    f.to_string()
                }
            }
            Data::Int(i) => i.to_string(),
            Data::Bool(b) => b.to_string(),
            Data::DateTime(dt) => dt.to_string(),
            Data::DateTimeIso(s) | Data::DurationIso(s) => s.clone(),
            Data::Error(e) => format!("#{:?}", e),
        }
    };
    let mut sheets: Vec<(String, String)> = Vec::new();
    for name in sheet_names {
        let Ok(range) = wb.worksheet_range(&name) else {
            continue;
        };
        let mut rows: Vec<String> = Vec::new();
        for row in range.rows() {
            let fields: Vec<String> = row.iter().map(|c| escape_csv(&fmt_cell(c))).collect();
            if fields.iter().any(|f| !f.is_empty()) {
                rows.push(fields.join(","));
            }
        }
        sheets.push((name, rows.join("\n")));
    }
    Ok(sheets)
}

/// Minimal PDF text extraction: inflate FlateDecode streams (raw fallback)
/// and pull literal/hex strings out of content streams in order.
fn pdf_extract_text(data: &[u8]) -> String {
    fn glyph_name_to_char(name: &str) -> Option<char> {
        if name.len() == 1 {
            return name.chars().next();
        }
        if let Some(hex) = name.strip_prefix("uni") {
            if hex.len() == 4 {
                if let Ok(cp) = u32::from_str_radix(hex, 16) {
                    return char::from_u32(cp);
                }
            }
        }
        if let Some(hex) = name.strip_prefix('u') {
            if (4..=6).contains(&hex.len()) && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                if let Ok(cp) = u32::from_str_radix(hex, 16) {
                    return char::from_u32(cp);
                }
            }
        }
        let ch = match name {
            "space" => ' ',
            "exclam" => '!',
            "quotedbl" => '"',
            "numbersign" => '#',
            "dollar" => '$',
            "percent" => '%',
            "ampersand" => '&',
            "quotesingle" => '\'',
            "parenleft" => '(',
            "parenright" => ')',
            "asterisk" => '*',
            "plus" => '+',
            "comma" => ',',
            "hyphen" | "minus" => '-',
            "period" => '.',
            "slash" => '/',
            "zero" => '0',
            "one" => '1',
            "two" => '2',
            "three" => '3',
            "four" => '4',
            "five" => '5',
            "six" => '6',
            "seven" => '7',
            "eight" => '8',
            "nine" => '9',
            "colon" => ':',
            "semicolon" => ';',
            "less" => '<',
            "equal" => '=',
            "greater" => '>',
            "question" => '?',
            "at" => '@',
            "bracketleft" => '[',
            "backslash" => '\\',
            "bracketright" => ']',
            "asciicircum" => '^',
            "underscore" => '_',
            "grave" => '`',
            "braceleft" => '{',
            "bar" => '|',
            "braceright" => '}',
            "asciitilde" => '~',
            "endash" => '\u{2013}',
            "emdash" => '\u{2014}',
            "bullet" => '\u{2022}',
            "ellipsis" => '\u{2026}',
            "quoteleft" => '\u{2018}',
            "quoteright" => '\u{2019}',
            "quotedblleft" => '\u{201C}',
            "quotedblright" => '\u{201D}',
            "Euro" => '\u{20AC}',
            "trademark" => '\u{2122}',
            "copyright" => '\u{00A9}',
            "registered" => '\u{00AE}',
            "degree" => '\u{00B0}',
            "plusminus" => '\u{00B1}',
            "multiply" => '\u{00D7}',
            "divide" => '\u{00F7}',
            "Agrave" => '\u{00C0}',
            "Aacute" => '\u{00C1}',
            "Acircumflex" => '\u{00C2}',
            "Atilde" => '\u{00C3}',
            "Adieresis" => '\u{00C4}',
            "Ccedilla" => '\u{00C7}',
            "Egrave" => '\u{00C8}',
            "Eacute" => '\u{00C9}',
            "Ecircumflex" => '\u{00CA}',
            "Edieresis" => '\u{00CB}',
            "Iacute" => '\u{00CD}',
            "Ntilde" => '\u{00D1}',
            "Oacute" => '\u{00D3}',
            "Odieresis" => '\u{00D6}',
            "Uacute" => '\u{00DA}',
            "Udieresis" => '\u{00DC}',
            "agrave" => '\u{00E0}',
            "aacute" => '\u{00E1}',
            "acircumflex" => '\u{00E2}',
            "atilde" => '\u{00E3}',
            "adieresis" => '\u{00E4}',
            "ccedilla" => '\u{00E7}',
            "egrave" => '\u{00E8}',
            "eacute" => '\u{00E9}',
            "ecircumflex" => '\u{00EA}',
            "edieresis" => '\u{00EB}',
            "iacute" => '\u{00ED}',
            "ntilde" => '\u{00F1}',
            "oacute" => '\u{00F3}',
            "odieresis" => '\u{00F6}',
            "uacute" => '\u{00FA}',
            "udieresis" => '\u{00FC}',
            "germandbls" => '\u{00DF}',
            _ => return None,
        };
        Some(ch)
    }
    fn parse_encoding_differences(data: &[u8]) -> std::collections::HashMap<u8, String> {
        let mut map = std::collections::HashMap::new();
        let text = String::from_utf8_lossy(data);
        let mut pos = 0;
        while let Some(rel) = text[pos..].find("/Differences") {
            let after = pos + rel + "/Differences".len();
            let Some(lb) = text[after..].find('[') else {
                break;
            };
            let arr_start = after + lb + 1;
            let Some(rb) = text[arr_start..].find(']') else {
                break;
            };
            let body = &text[arr_start..arr_start + rb];
            let mut code: Option<u32> = None;
            for tok in body.split_whitespace() {
                if let Some(name) = tok.strip_prefix('/') {
                    let clean_name = name.split('/').next().unwrap_or(name);
                    if let Some(c) = code {
                        if c <= 255 {
                            let mapped = if clean_name == "fi" {
                                Some("fi".to_string())
                            } else if clean_name == "fl" {
                                Some("fl".to_string())
                            } else {
                                glyph_name_to_char(clean_name).map(|ch| ch.to_string())
                            };
                            if let Some(s) = mapped {
                                map.insert(c as u8, s);
                            }
                        }
                        code = Some(c + 1);
                    }
                } else if let Ok(n) = tok.parse::<u32>() {
                    code = Some(n);
                }
            }
            pos = arr_start + rb + 1;
        }
        map
    }
    fn decode_literal(s: &str, diffs: &std::collections::HashMap<u8, String>) -> String {
        let mut out: Vec<u8> = Vec::new();
        let bytes = s.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            match bytes[i] {
                b'\\' if i + 1 < bytes.len() => {
                    let n = bytes[i + 1];
                    match n {
                        b'n' => out.push(b'\n'),
                        b'r' => out.push(b'\r'),
                        b't' => out.push(b'\t'),
                        b'b' => out.push(8),
                        b'f' => out.push(12),
                        b'(' | b')' | b'\\' => out.push(n),
                        b'0'..=b'7' => {
                            let mut val: u32 = (n - b'0') as u32;
                            let mut count = 1;
                            let mut j = i + 2;
                            while count < 3 && j < bytes.len() && (b'0'..=b'7').contains(&bytes[j]) {
                                val = val * 8 + (bytes[j] - b'0') as u32;
                                count += 1;
                                j += 1;
                            }
                            out.push((val & 0xff) as u8);
                            i = j;
                            continue;
                        }
                        _ => out.push(n),
                    }
                    i += 2;
                }
                b => {
                    out.push(b);
                    i += 1;
                }
            }
        }
        if !diffs.is_empty() && !(out.len() >= 2 && out[0] == 0xfe && out[1] == 0xff) {
            let mut decoded = String::new();
            for &b in &out {
                if let Some(s) = diffs.get(&b) {
                    decoded.push_str(s);
                } else {
                    decoded.push(b as char);
                }
            }
            return decoded;
        }
        decode_pdf_bytes(&out)
    }
    fn decode_pdf_bytes(bytes: &[u8]) -> String {
        if bytes.len() >= 2 && bytes[0] == 0xfe && bytes[1] == 0xff {
            let mut s = String::new();
            let mut k = 2;
            while k + 1 < bytes.len() + 1 && k + 1 < bytes.len() {
                let cp = ((bytes[k] as u32) << 8) | bytes[k + 1] as u32;
                if let Some(ch) = char::from_u32(cp) {
                    s.push(ch);
                }
                k += 2;
            }
            return s;
        }
        bytes.iter().map(|b| *b as char).collect()
    }
    fn parse_hex_bytes(s: &str) -> Vec<u8> {
        let clean: Vec<u8> = s
            .bytes()
            .filter(|b| b.is_ascii_hexdigit())
            .collect();
        let mut out: Vec<u8> = Vec::new();
        let mut i = 0;
        while i < clean.len() {
            let hi = (clean[i] as char).to_digit(16).unwrap_or(0) as u8;
            let lo = if i + 1 < clean.len() {
                (clean[i + 1] as char).to_digit(16).unwrap_or(0) as u8
            } else {
                0
            };
            out.push((hi << 4) | lo);
            i += 2;
        }
        out
    }
    fn decode_utf16be(bytes: &[u8]) -> String {
        let mut u16s = Vec::with_capacity(bytes.len() / 2);
        let mut i = 0;
        while i + 1 < bytes.len() {
            u16s.push(((bytes[i] as u16) << 8) | bytes[i + 1] as u16);
            i += 2;
        }
        String::from_utf16_lossy(&u16s)
    }
    fn parse_tounicode_cmap(content: &str, map: &mut std::collections::HashMap<Vec<u8>, String>) {
        // Parse beginbfchar..endbfchar entries: <srcHex> <dstUtf16Hex>
        let mut pos = 0;
        while let Some(rel) = content[pos..].find("beginbfchar") {
            let start = pos + rel + "beginbfchar".len();
            let Some(end_rel) = content[start..].find("endbfchar") else { break };
            let block = &content[start..start + end_rel];
            let mut bi = 0;
            while let Some(l1) = block[bi..].find('<') {
                let s1 = bi + l1 + 1;
                let Some(r1) = block[s1..].find('>') else { break };
                let src = parse_hex_bytes(&block[s1..s1 + r1]);
                let after1 = s1 + r1 + 1;
                let Some(l2) = block[after1..].find('<') else { break };
                let s2 = after1 + l2 + 1;
                let Some(r2) = block[s2..].find('>') else { break };
                let dst_bytes = parse_hex_bytes(&block[s2..s2 + r2]);
                let dst = if dst_bytes.len() >= 2 {
                    decode_utf16be(&dst_bytes)
                } else {
                    dst_bytes.iter().map(|b| *b as char).collect()
                };
                if !src.is_empty() && !dst.is_empty() {
                    map.insert(src, dst);
                }
                bi = s2 + r2 + 1;
            }
            pos = start + end_rel + "endbfchar".len();
        }
        // Parse beginbfrange..endbfrange entries: <startHex> <endHex> <dstStartHex>
        pos = 0;
        while let Some(rel) = content[pos..].find("beginbfrange") {
            let start = pos + rel + "beginbfrange".len();
            let Some(end_rel) = content[start..].find("endbfrange") else { break };
            let block = &content[start..start + end_rel];
            let mut bi = 0;
            while let Some(l1) = block[bi..].find('<') {
                let s1 = bi + l1 + 1;
                let Some(r1) = block[s1..].find('>') else { break };
                let start_b = parse_hex_bytes(&block[s1..s1 + r1]);
                let after1 = s1 + r1 + 1;
                let Some(l2) = block[after1..].find('<') else { break };
                let s2 = after1 + l2 + 1;
                let Some(r2) = block[s2..].find('>') else { break };
                let end_b = parse_hex_bytes(&block[s2..s2 + r2]);
                let after2 = s2 + r2 + 1;
                let trimmed = block[after2..].trim_start();
                let ws_skip = block[after2..].len() - trimmed.len();
                let val_pos = after2 + ws_skip;
                if trimmed.starts_with('<') {
                    let s3 = val_pos + 1;
                    let Some(r3) = block[s3..].find('>') else { break };
                    let dst_b = parse_hex_bytes(&block[s3..s3 + r3]);
                    if !start_b.is_empty()
                        && start_b.len() == end_b.len()
                        && start_b.len() <= 2
                        && dst_b.len() == 2
                    {
                        let lo = start_b.iter().fold(0u32, |acc, &x| (acc << 8) | x as u32);
                        let hi = end_b.iter().fold(0u32, |acc, &x| (acc << 8) | x as u32);
                        let base_cp = ((dst_b[0] as u32) << 8) | dst_b[1] as u32;
                        if hi >= lo && hi - lo <= 512 {
                            for offset in 0..=(hi - lo) {
                                let code = lo + offset;
                                let key = if start_b.len() == 1 {
                                    vec![code as u8]
                                } else {
                                    vec![(code >> 8) as u8, code as u8]
                                };
                                if let Some(ch) = char::from_u32(base_cp + offset) {
                                    map.insert(key, ch.to_string());
                                }
                            }
                        }
                    }
                    bi = s3 + r3 + 1;
                } else {
                    bi = val_pos + 1;
                }
            }
            pos = start + end_rel + "endbfrange".len();
        }
    }
    fn decode_hex(s: &str, cmap: &std::collections::HashMap<Vec<u8>, String>) -> String {
        let out = parse_hex_bytes(s);
        if !cmap.is_empty() && !out.is_empty() {
            let mut decoded = String::new();
            let mut matched_any = false;
            let mut k = 0;
            while k < out.len() {
                if k + 2 <= out.len() {
                    if let Some(ch) = cmap.get(&out[k..k + 2]) {
                        decoded.push_str(ch);
                        matched_any = true;
                        k += 2;
                        continue;
                    }
                }
                if let Some(ch) = cmap.get(&out[k..k + 1]) {
                    decoded.push_str(ch);
                    matched_any = true;
                    k += 1;
                } else {
                    decoded.push(out[k] as char);
                    k += 1;
                }
            }
            if matched_any {
                return decoded;
            }
        }
        decode_pdf_bytes(&out)
    }
    fn stream_text(
        content: &str,
        cmap: &std::collections::HashMap<Vec<u8>, String>,
        diffs: &std::collections::HashMap<u8, String>,
    ) -> String {
        let bytes = content.as_bytes();
        let mut out = String::new();
        let mut i = 0usize;
        let mut last_was_string = false;
        while i < bytes.len() {
            match bytes[i] {
                b'(' => {
                    // Literal string with nesting.
                    let mut depth = 1i32;
                    let mut j = i + 1;
                    let mut raw: Vec<u8> = Vec::new();
                    while j < bytes.len() && depth > 0 {
                        match bytes[j] {
                            b'\\' => {
                                raw.push(b'\\');
                                if j + 1 < bytes.len() {
                                    raw.push(bytes[j + 1]);
                                    j += 2;
                                    continue;
                                }
                                j += 1;
                            }
                            b'(' => {
                                depth += 1;
                                raw.push(bytes[j]);
                                j += 1;
                            }
                            b')' => {
                                depth -= 1;
                                if depth > 0 {
                                    raw.push(bytes[j]);
                                }
                                j += 1;
                            }
                            b => {
                                raw.push(b);
                                j += 1;
                            }
                        }
                    }
                    out.push_str(&decode_literal(&String::from_utf8_lossy(&raw), diffs));
                    last_was_string = true;
                    i = j;
                }
                b'<' if i + 1 < bytes.len() && bytes[i + 1] != b'<' => {
                    match content[i + 1..].find('>') {
                        Some(rel) => {
                            out.push_str(&decode_hex(&content[i + 1..i + 1 + rel], cmap));
                            last_was_string = true;
                            i = i + 1 + rel + 1;
                        }
                        None => break,
                    }
                }
                b'-' | b'0'..=b'9' => {
                    // Number token: TJ spacing heuristic.
                    let start = i;
                    if bytes[i] == b'-' {
                        i += 1;
                    }
                    while i < bytes.len()
                        && (bytes[i].is_ascii_digit() || bytes[i] == b'.')
                    {
                        i += 1;
                    }
                    let num_text = &content[start..i];
                    if last_was_string {
                        if let Ok(v) = num_text.parse::<f64>() {
                            if v <= -250.0 {
                                out.push(' ');
                            }
                        }
                    }
                }
                b'\'' | b'"' => {
                    out.push('\n');
                    last_was_string = false;
                    i += 1;
                }
                _ => {
                    if !(bytes[i] as char).is_whitespace() {
                        last_was_string = false;
                    }
                    i += 1;
                }
            }
        }
        out
    }
    let mut decoded_streams: Vec<String> = Vec::new();
    let mut cmap: std::collections::HashMap<Vec<u8>, String> = std::collections::HashMap::new();
    let mut search_from = 0usize;
    while let Some(rel) = find_subsequence(&data[search_from..], b"stream") {
        let kw = search_from + rel;
        let after_kw = kw + 6;
        // Must be followed by CRLF or LF (and not "endstream").
        let data_start = if data.get(after_kw..after_kw + 2) == Some(b"\r\n") {
            after_kw + 2
        } else if data.get(after_kw) == Some(&b'\n') {
            after_kw + 1
        } else {
            search_from = after_kw;
            continue;
        };
        let Some(end_rel) = find_subsequence(&data[data_start..], b"endstream") else {
            break;
        };
        let raw = &data[data_start..data_start + end_rel];
        let trimmed_end = {
            let mut e = raw.len();
            while e > 0 && (raw[e - 1] == b'\n' || raw[e - 1] == b'\r') {
                e -= 1;
            }
            e
        };
        let raw = &raw[..trimmed_end];
        let decoded: Vec<u8> = {
            use std::io::Read as _;
            let mut buf: Vec<u8> = Vec::new();
            let mut z = flate2::read::ZlibDecoder::new(raw);
            if z.read_to_end(&mut buf).is_ok() && !buf.is_empty() {
                buf
            } else {
                buf.clear();
                let mut d = flate2::read::DeflateDecoder::new(raw);
                if d.read_to_end(&mut buf).is_ok() && !buf.is_empty() {
                    buf
                } else {
                    raw.to_vec()
                }
            }
        };
        let content = String::from_utf8_lossy(&decoded).into_owned();
        if content.contains("beginbfchar") || content.contains("beginbfrange") {
            parse_tounicode_cmap(&content, &mut cmap);
        } else {
            decoded_streams.push(content);
        }
        search_from = data_start + end_rel + 9;
    }
    let diffs = parse_encoding_differences(data);
    let mut stream_texts: Vec<String> = Vec::new();
    for content in decoded_streams {
        let text = stream_text(&content, &cmap, &diffs);
        if !text.trim().is_empty() {
            stream_texts.push(text.trim().to_string());
        }
    }
    stream_texts.join("\n\n")
}

pub(crate) fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|w| w == needle)
}

const READ_DOCUMENT_TEXT_EXTS: &[&str] = &[
    "md", "markdown", "txt", "text", "rst", "log", "csv", "tsv", "json", "jsonc", "yaml",
    "yml", "xml", "html", "htm", "ini", "toml", "sql", "js", "jsx", "ts", "tsx", "mjs", "cjs",
    "css", "scss", "less", "py", "sh", "bash", "ps1", "bat", "cmd", "c", "h", "cpp", "hpp",
    "java", "go", "rs", "php", "rb", "vue", "svelte", "env", "gitignore",
];

pub(crate) fn execute_read_document(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let raw_path = team_arg_string(args, "filePath");
    if raw_path.trim().is_empty() {
        return ("Error: Invalid or missing filePath parameter".to_string(), false);
    }
    let resolved = resolve_against_workspace(&req.workspace, &raw_path);
    let meta = match std::fs::metadata(&resolved) {
        Ok(m) => m,
        Err(_) => {
            return (
                format!("Error: File not found at {}", resolved),
                false,
            )
        }
    };
    if meta.len() > 100 * 1024 * 1024 {
        let mb = meta.len() as f64 / 1024.0 / 1024.0;
        return (
            format!(
                "Error: File too large ({:.1} MB). 100 MB limit.",
                mb
            ),
            false,
        );
    }
    if !sub_scope_allows(req, std::slice::from_ref(&resolved)) {
        return scope_denied();
    }
    if file_policy(req, std::slice::from_ref(&resolved), false) == Policy::Prompt
        && !ask_permission(
            req,
            tc,
            args,
            description,
            is_protected_config_path(&resolved),
        )
    {
        return ("Permission denied by user".to_string(), true);
    }
    let bytes = match std::fs::read(&resolved) {
        Ok(b) => b,
        Err(e) => {
            return (
                format!("Error parsing document: {}", e),
                false,
            )
        }
    };
    let base = path_last_segment(&resolved);
    let ext = resolved
        .rsplit('.')
        .next()
        .filter(|_| resolved.contains('.'))
        .unwrap_or("")
        .to_lowercase();
    if READ_DOCUMENT_TEXT_EXTS.contains(&ext.as_str()) {
        let mut text = String::from_utf8_lossy(&bytes).into_owned();
        if text.starts_with('\u{feff}') {
            text.remove(0);
        }
        if text.contains('\u{0}') {
            return (
                format!(
                    "Error: File appears to be binary, not a readable text document: {}",
                    base
                ),
                false,
            );
        }
        return (
            format!("--- Text Document Content ({}) ---\n\n{}", base, text),
            false,
        );
    }
    if ext == "docx" || ext == "xlsx" || ext == "xls" {
        if let Some(stdout) = run_officecli_view_text(&bytes, &ext) {
            return (
                format!(
                    "--- Document Content ({} via OfficeCLI) ---\n\n{}",
                    base, stdout
                ),
                false,
            );
        }
    }
    match ext.as_str() {
        "pdf" => {
            let text = pdf_extract_text(&bytes);
            let trimmed = text.trim();
            if trimmed.is_empty() {
                (
                    format!(
                        "--- PDF Document Content ({}) ---\n\nNo text content found (PDF may be scanned image or protected).",
                        base
                    ),
                    false,
                )
            } else {
                (
                    format!("--- PDF Document Content ({}) ---\n\n{}", base, trimmed),
                    false,
                )
            }
        }
        "xlsx" | "xls" => {
            let sheets_res = if ext == "xls" {
                xls_to_sheets(&bytes).or_else(|_| xlsx_to_sheets(&bytes))
            } else {
                xlsx_to_sheets(&bytes).or_else(|_| xls_to_sheets(&bytes))
            };
            match sheets_res {
            Ok(sheets) => {
                let sections: Vec<String> = sheets
                    .iter()
                    .filter(|(_, csv)| !csv.trim().is_empty())
                    .map(|(name, csv)| format!("Sheet: {}\n{}", name, csv))
                    .collect();
                let body = if sections.is_empty() {
                    "No spreadsheet content found.".to_string()
                } else {
                    sections.join("\n\n")
                };
                (
                    format!("--- Excel Document Content ({}) ---\n\n{}", base, body),
                    false,
                )
            }
            Err(_) => (
                format!(
                    "--- Excel Document Content ({}) ---\n\nNo spreadsheet content found.",
                    base
                ),
                false,
            ),
            }
        }
        "docx" => match docx_to_text(&bytes) {
            Ok(text) => {
                let body = if text.trim().is_empty() {
                    "No text content found.".to_string()
                } else {
                    text.trim_end().to_string()
                };
                (
                    format!("--- Word Document Content ({}) ---\n\n{}", base, body),
                    false,
                )
            }
            Err(e) => (format!("Error parsing document: {}", e), false),
        },
        _ => (
            format!(
                "Error: Unsupported document type \"{}\". Supported formats include PDF, XLSX, XLS, DOCX, and common text formats such as MD, TXT, CSV, JSON, YAML, XML, HTML, and source-code files.",
                ext
            ),
            false,
        ),
    }
}

#[cfg(test)]
mod read_document_size_tests {
    use super::execute_read_document;
    use crate::host::TurnRequest;
    use crate::provider::ToolCallAccum;
    use serde_json::json;

    fn request(workspace: &str) -> TurnRequest {
        TurnRequest {
            session_id: "sess_read_document_size_test".to_string(),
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
            model_limit: 0,
            working_limit: 0,
            subagent: None,
        }
    }

    #[test]
    fn text_document_past_256k_is_not_truncated() {
        let root = std::env::temp_dir().join(format!(
            "sa-read-document-size-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let body = format!("{}\nTAIL-MARKER\n", "a".repeat(300_000));
        std::fs::write(root.join("large.txt"), body).unwrap();

        let req = request(&root.to_string_lossy());
        crate::rune_natives::grant_session(&req.session_id);
        let tc = ToolCallAccum {
            id: "call_read_document_size".to_string(),
            name: "read_document".to_string(),
            args_text: String::new(),
        };
        let (out, is_error) = execute_read_document(
            &req,
            &tc,
            &json!({"filePath": "large.txt"}),
            "Read document",
        );
        assert!(!is_error, "large text document should be readable: {out}");
        assert!(out.contains("TAIL-MARKER"), "tail marker was truncated");

        let _ = std::fs::remove_dir_all(&root);
    }
}

fn officecli_tokenize(raw: &str) -> Vec<String> {
    let bytes: Vec<char> = raw.chars().collect();
    let mut parts: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let mut token = String::new();
        while i < bytes.len() && !bytes[i].is_whitespace() {
            if bytes[i] == '"' || bytes[i] == '\'' {
                let quote = bytes[i];
                token.push(quote);
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == '\\' && i + 1 < bytes.len() {
                        token.push(bytes[i]);
                        token.push(bytes[i + 1]);
                        i += 2;
                        continue;
                    }
                    if bytes[i] == quote {
                        token.push(quote);
                        i += 1;
                        break;
                    }
                    token.push(bytes[i]);
                    i += 1;
                }
            } else {
                token.push(bytes[i]);
                i += 1;
            }
        }
        if !token.is_empty() {
            parts.push(token);
        }
    }
    parts
        .into_iter()
        .map(|part| {
            let p = part.as_str();
            if p.len() >= 2
                && ((p.starts_with('"') && p.ends_with('"'))
                    || (p.starts_with('\'') && p.ends_with('\'')))
            {
                p[1..p.len() - 1].to_string()
            } else {
                part
            }
        })
        .collect()
}

fn office_cli_ssh_command(
    proxy: &crate::ssh_proxy::SshProxy,
    parts: &[String],
) -> Result<String, String> {
    let remote_cwd = proxy.config.remote_cwd.clone();
    for token in parts {
        if token.contains('/') {
            let posix = token.replace('\\', "/");
            if posix.starts_with('/') && proxy.normalize_posix_path(&posix).is_err() {
                let hint = posix.split('/').take(3).collect::<Vec<_>>().join("/");
                return Err(format!(
                    "Error: Path \"{token}\" violates SSH workspace boundary. Use `/ssh expand {hint}` to allow access, or move the file into \"{remote_cwd}\"."
                ));
            }
        }
    }
    let escaped = parts
        .iter()
        .map(|part| crate::ssh_proxy::escape_shell_arg(part))
        .collect::<Vec<_>>()
        .join(" ");
    Ok(format!("officecli {escaped}"))
}

pub(crate) fn execute_office_cli(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let raw_command = team_arg_string(args, "command");
    if raw_command.trim().is_empty() {
        return (
            "Error: Missing required parameter 'command'. Provide the officecli sub-command to execute."
                .to_string(),
            false,
        );
    }
    let clean_parts = officecli_tokenize(&raw_command);
    if clean_parts.is_empty() {
        return ("Error: Empty command parameter".to_string(), false);
    }
    let joined = clean_parts.join(" ");
    if shell_policy(req, &format!("officecli {joined}")) == Policy::Prompt
        && !ask_permission(req, tc, args, description, false)
    {
        return ("Permission denied by user".to_string(), true);
    }
    if let Some(proxy) = crate::ssh_proxy::current_for_workspace(&req.workspace) {
        let command = match office_cli_ssh_command(&proxy, &clean_parts) {
            Ok(command) => command,
            Err(message) => return (message, false),
        };
        return match proxy.exec(&command, Some("."), 600_000) {
            Ok((stdout, stderr, code)) => {
                if code != 0 {
                    let lower = stderr.to_lowercase();
                    if lower.contains("command not found")
                        || (lower.contains("not found") && lower.contains("officecli"))
                    {
                        return (
                            "Error: 'officecli' command not found on remote SSH host. Install it via:\n  curl -fsSL https://d.officecli.ai/install.sh | bash"
                                .to_string(),
                            false,
                        );
                    }
                    if !stderr.is_empty() {
                        (stderr, false)
                    } else if !stdout.is_empty() {
                        (stdout, false)
                    } else {
                        (format!("Remote officecli failed with exit {code}"), false)
                    }
                } else if !stdout.is_empty() {
                    (stdout, false)
                } else if !stderr.is_empty() {
                    (stderr, false)
                } else {
                    ("Command executed successfully with no output.".to_string(), false)
                }
            }
            Err(e) => (
                format!("Error executing officecli on remote SSH host: {e}"),
                false,
            ),
        };
    }
    let bin = officecli_bin();
    let (text, is_error) =
        crate::exec_helpers::run_argv_with_timeout(&req.workspace, &bin, &clean_parts, 600_000);
    if text.starts_with("Failed to start shell:") {
        let lower = text.to_lowercase();
        if lower.contains("not found")
            || lower.contains("no such file")
            || lower.contains("cannot find")
        {
            return (
                "Error: 'officecli' command not found. Please install it using:\nWindows (PowerShell):\n  irm https://d.officecli.ai/install.ps1 | iex\nmacOS / Linux:\n  curl -fsSL https://d.officecli.ai/install.sh | bash"
                    .to_string(),
                false,
            );
        }
        return (format!("Error executing officecli: {text}"), false);
    }
    if is_error {
        if text.is_empty() {
            ("Error: officecli exited with a non-zero status.".to_string(), false)
        } else {
            (text, false)
        }
    } else if !text.is_empty() {
        (text, false)
    } else {
        ("Command executed successfully with no output.".to_string(), false)
    }
}

#[cfg(test)]
mod office_cli_ssh_tests {
    use super::office_cli_ssh_command;
    use crate::ssh_proxy::{SshConfig, SshProxy};

    fn proxy(extra: Vec<&str>) -> SshProxy {
        SshProxy {
            config: SshConfig {
                host: "example.invalid".to_string(),
                port: 22,
                username: "tester".to_string(),
                private_key_path: None,
                remote_cwd: "/srv/project".to_string(),
                ready_timeout_ms: None,
                compression: false,
                agent_forward: false,
                proxy_jump: None,
                bandwidth_limit: None,
                additional_allowed_paths: extra.into_iter().map(str::to_string).collect(),
            },
        }
    }

    #[test]
    fn ssh_officecli_validates_boundary_and_escapes_arguments() {
        let p = proxy(vec![]);
        let parts = ["view".to_string(), "/etc/passwd".to_string()];
        let err = office_cli_ssh_command(&p, &parts).unwrap_err();
        assert!(err.contains("violates SSH workspace boundary"), "{err}");

        let parts = ["view".to_string(), "/srv/project-other/x".to_string()];
        assert!(office_cli_ssh_command(&p, &parts).is_err());

        let parts = ["view".to_string(), "/srv/project/report.docx".to_string()];
        let command = office_cli_ssh_command(&p, &parts).unwrap();
        assert!(command.starts_with("officecli "), "{command}");
        assert!(command.contains("/srv/project/report.docx"), "{command}");

        let parts = ["view".to_string(), "a; touch hacked".to_string()];
        let command = office_cli_ssh_command(&p, &parts).unwrap();
        assert!(!command.contains(" view a; touch hacked"), "{command}");
        assert!(command.contains("touch hacked"), "{command}");

        let p = proxy(vec!["/etc/allowed"]);
        let parts = ["view".to_string(), "/etc/allowed/x.docx".to_string()];
        assert!(office_cli_ssh_command(&p, &parts).is_ok());
    }
}

#[cfg(test)]
mod zip_data_descriptor_tests {
    use super::zip_read_entries;

    fn crc32(data: &[u8]) -> u32 {
        let mut crc = 0xFFFF_FFFFu32;
        for &byte in data {
            crc ^= byte as u32;
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
            }
        }
        !crc
    }

    #[test]
    fn data_descriptor_entry_is_read_via_central_directory() {
        let name = b"a.txt";
        let content = b"hello";
        let crc = crc32(content);
        let mut local = Vec::new();
        local.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        local.extend_from_slice(&20u16.to_le_bytes());
        local.extend_from_slice(&0x0008u16.to_le_bytes()); // general purpose bit 3
        local.extend_from_slice(&0u16.to_le_bytes()); // stored
        local.extend_from_slice(&0u16.to_le_bytes());
        local.extend_from_slice(&0u16.to_le_bytes());
        local.extend_from_slice(&0u32.to_le_bytes()); // local crc is zero
        local.extend_from_slice(&0u32.to_le_bytes()); // local sizes are zero
        local.extend_from_slice(&0u32.to_le_bytes());
        local.extend_from_slice(&(name.len() as u16).to_le_bytes());
        local.extend_from_slice(&0u16.to_le_bytes());
        local.extend_from_slice(name);
        local.extend_from_slice(content);
        local.extend_from_slice(&0x0807_4b50u32.to_le_bytes()); // data descriptor
        local.extend_from_slice(&crc.to_le_bytes());
        local.extend_from_slice(&(content.len() as u32).to_le_bytes());
        local.extend_from_slice(&(content.len() as u32).to_le_bytes());

        let cd_offset = local.len();
        let mut central = Vec::new();
        central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0x0008u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&(content.len() as u32).to_le_bytes());
        central.extend_from_slice(&(content.len() as u32).to_le_bytes());
        central.extend_from_slice(&(name.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(name);

        let mut zip = local;
        zip.extend_from_slice(&central);
        zip.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&1u16.to_le_bytes());
        zip.extend_from_slice(&1u16.to_le_bytes());
        zip.extend_from_slice(&(central.len() as u32).to_le_bytes());
        zip.extend_from_slice(&(cd_offset as u32).to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());

        let entries = zip_read_entries(&zip).expect("data-descriptor zip should decode");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].0, "a.txt");
        assert_eq!(entries[0].1, b"hello");
    }

    #[test]
    fn docx_renders_headings_lists_and_tables_as_markdown() {
        let xml = r#"<w:body>
            <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Overview</w:t></w:r></w:p>
            <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>Item A</w:t></w:r></w:p>
            <w:tbl>
                <w:tr><w:tc><w:p><w:r><w:t>Key</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Val</w:t></w:r></w:p></w:tc></w:tr>
                <w:tr><w:tc><w:p><w:r><w:t>a</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc></w:tr>
            </w:tbl>
        </w:body>"#;
        let out = super::docx_paragraphs(xml).join("\n\n");
        assert!(out.contains("## Overview"), "{out}");
        assert!(out.contains("- Item A"), "{out}");
        assert!(out.contains("| Key | Val |\n| --- | --- |\n| a | 1 |"), "{out}");
    }

    #[test]
    fn pdf_extract_text_decodes_tounicode_cmap() {
        let cmap = "beginbfchar\n<0003> <0048>\nendbfchar\nbeginbfrange\n<0004> <0006> <0069>\nendbfrange\n";
        let content = "BT /F1 12 Tf <0003000400050006> Tj ET";
        let pdf = format!(
            "%PDF-1.4\n1 0 obj\n<< /Length {} >>\nstream\n{cmap}\nendstream\nendobj\n2 0 obj\n<< /Length {} >>\nstream\n{content}\nendstream\nendobj\n%%EOF",
            cmap.len(),
            content.len()
        );
        let text = super::pdf_extract_text(pdf.as_bytes());
        assert_eq!(text, "Hijk");
    }

    #[test]
    fn pdf_extract_text_applies_encoding_differences_and_xls_fallback() {
        let enc = "<< /Type /Encoding /Differences [1 /Euro /endash /fi /uni00E9] >>";
        let content = "BT /F1 12 Tf (\\001\\002\\003\\004) Tj ET";
        let pdf = format!(
            "%PDF-1.4\n1 0 obj\n{enc}\nendobj\n2 0 obj\n<< /Length {} >>\nstream\n{content}\nendstream\nendobj\n%%EOF",
            content.len()
        );
        let text = super::pdf_extract_text(pdf.as_bytes());
        assert_eq!(text, "€–fié");
        // Verify calamine rejects garbage bytes cleanly with a descriptive error.
        assert!(super::xls_to_sheets(b"not a real xls").is_err());
    }
}
