// PDF tool family: parser core, inspect/extract/render/ocr, edit/split,
// vector-exact edits, searchable OCR, raster redaction and CMS sign/verify.
use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::Value;

use crate::document_tools::find_subsequence;
use crate::document_tools::execute_read_document;
use crate::team_tools::{team_arg_string, team_loose_value};
use crate::host::{
    ask_permission, file_policy, hidden_command, home_dir, normalize_cmp_path, now_ms_i64, path_last_segment, rand_hex,
    resolve_against_workspace, resolve_path, run_hidden_full,
    slash_norm_path, Policy, ToolCallAccum, TurnRequest,
};

pub(crate) struct PdfFail {
    pub(crate) code: String,
    pub(crate) message: String,
}

pub(crate) type PdfResult<T> = Result<T, PdfFail>;

fn pdf_fail(code: &str, message: String) -> PdfFail {
    PdfFail {
        code: code.to_string(),
        message,
    }
}

fn pdf_wrap_result(result: PdfResult<Value>) -> (String, bool) {
    match result {
        Ok(v) => (
            serde_json::to_string(&v).unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
        Err(e) => (
            serde_json::to_string(&serde_json::json!({
                "status": "failed",
                "code": e.code,
                "message": e.message.chars().take(350).collect::<String>(),
            }))
            .unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
    }
}

fn pdf_nonempty(args: &Value, key: &str) -> PdfResult<String> {
    match args.get(key) {
        Some(Value::String(s)) if !s.trim().is_empty() => Ok(s.clone()),
        _ => Err(pdf_fail(
            "invalid_input",
            format!("{} must be a nonempty string.", key),
        )),
    }
}

fn pdf_finite(args: &Value, key: &str, min: f64, max: f64) -> PdfResult<f64> {
    match args.get(key).and_then(|v| v.as_f64()) {
        Some(v) if v.is_finite() && v >= min && v <= max => Ok(v),
        _ => Err(pdf_fail(
            "invalid_input",
            format!("{} must be a finite number in range {} .. {}", key, min, max),
        )),
    }
}

fn pdf_integer(v: f64, label: &str, min: i64, max: i64) -> PdfResult<i64> {
    if v < min as f64 || v > max as f64 {
        return Err(pdf_fail(
            "invalid_input",
            format!(
                "{} must be a finite number in range {} .. {}",
                label, min, max
            ),
        ));
    }
    if v.fract() != 0.0 {
        return Err(pdf_fail(
            "invalid_input",
            format!("{} must be an integer.", label),
        ));
    }
    Ok(v as i64)
}

fn pdf_page_numbers(value: Option<&Value>, count: i64, label: &str) -> PdfResult<Vec<i64>> {
    let Some(Value::Array(items)) = value else {
        return Err(pdf_fail(
            "invalid_input",
            format!("{} must be a nonempty list.", label),
        ));
    };
    if items.is_empty() || items.len() > 500 {
        return Err(pdf_fail(
            "invalid_input",
            format!("{} must be a nonempty list.", label),
        ));
    }
    let mut out: Vec<i64> = Vec::new();
    for (idx, item) in items.iter().enumerate() {
        let n = item
            .as_f64()
            .filter(|f| f.is_finite())
            .ok_or_else(|| {
                pdf_fail(
                    "invalid_input",
                    format!(
                        "{}[{}] must be a finite number in range 1 .. {}",
                        label, idx, count
                    ),
                )
            })?;
        out.push(pdf_integer(n, &format!("{}[{}]", label, idx), 1, count)?);
    }
    Ok(out)
}

fn pdf_optional_pages(value: Option<&Value>, count: i64) -> PdfResult<Vec<i64>> {
    match value {
        None => Ok((1..=count).collect()),
        Some(v) => pdf_page_numbers(Some(v), count, "pages"),
    }
}

pub(crate) fn strip_extended_prefix(s: &str) -> String {
    if let Some(rest) = s.strip_prefix("//?/UNC/") {
        format!("//{rest}")
    } else if let Some(rest) = s.strip_prefix("//?/") {
        rest.to_string()
    } else {
        s.to_string()
    }
}

pub(crate) fn pdf_root_dir(workspace: &str) -> PdfResult<String> {
    let resolved = resolve_path(workspace);
    match std::fs::canonicalize(&resolved) {
        Ok(p) => Ok(strip_extended_prefix(
            &p.to_string_lossy().replace('\\', "/"),
        )),
        Err(_) => Ok(resolved),
    }
}

pub(crate) fn pdf_within(root: &str, candidate: &str) -> bool {
    let root_n = slash_norm_path(root);
    let cand_n = slash_norm_path(candidate);
    if cand_n == root_n {
        return true;
    }
    cand_n.starts_with(&format!("{}/", root_n.trim_end_matches('/')))
}

fn pdf_input_path(name: &str, root: &str) -> PdfResult<String> {
    let candidate = resolve_against_workspace(root, name);
    if !pdf_within(root, &candidate) {
        return Err(pdf_fail(
            "path_denied",
            "Input path leaves the active workspace.".to_string(),
        ));
    }
    let real = match std::fs::canonicalize(&candidate) {
        Ok(p) => strip_extended_prefix(&p.to_string_lossy().replace('\\', "/")),
        Err(_) => {
            return Err(pdf_fail("not_found", "Input file not found.".to_string()))
        }
    };
    if !pdf_within(root, &real) {
        return Err(pdf_fail(
            "path_denied",
            "Input symlink leaves the active workspace.".to_string(),
        ));
    }
    let meta = std::fs::metadata(&real)
        .map_err(|_| pdf_fail("not_found", "Input file not found.".to_string()))?;
    if !meta.is_file() {
        return Err(pdf_fail(
            "invalid_input",
            "Input must be a regular file.".to_string(),
        ));
    }
    if meta.len() > 100 * 1024 * 1024 {
        return Err(pdf_fail("size_limit", "PDF exceeds 100 MiB.".to_string()));
    }
    Ok(real)
}

fn pdf_output_path(name: &str, root: &str) -> PdfResult<String> {
    let target = resolve_against_workspace(root, name);
    if !pdf_within(root, &target) {
        return Err(pdf_fail(
            "path_denied",
            "Output path leaves the active workspace.".to_string(),
        ));
    }
    let parent = Path::new(&target)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|| root.to_string());
    let real_parent = match std::fs::canonicalize(&parent) {
        Ok(p) => strip_extended_prefix(&p.to_string_lossy().replace('\\', "/")),
        Err(_) => {
            return Err(pdf_fail(
                "path_denied",
                "Output directory must already exist.".to_string(),
            ))
        }
    };
    if !pdf_within(root, &real_parent) {
        return Err(pdf_fail(
            "path_denied",
            "Output parent symlink leaves the workspace.".to_string(),
        ));
    }
    let base = path_last_segment(&target);
    let output = format!("{}/{}", real_parent.trim_end_matches('/'), base);
    if Path::new(&output).exists() {
        return Err(pdf_fail(
            "already_exists",
            "Output already exists; choose a new outputPath. In-place edits are unsupported."
                .to_string(),
        ));
    }
    Ok(output)
}

fn pdf_read_input(name: &str, root: &str) -> PdfResult<(String, Vec<u8>, String)> {
    let file = pdf_input_path(name, root)?;
    let bytes = std::fs::read(&file)
        .map_err(|e| pdf_fail("not_found", format!("Input file not found. ({e})")))?;
    let head_len = bytes.len().min(1024);
    let head = String::from_utf8_lossy(&bytes[..head_len]).into_owned();
    if bytes.len() < 8 || !head.contains("%PDF-") {
        return Err(pdf_fail(
            "invalid_pdf",
            "PDF magic bytes were not found.".to_string(),
        ));
    }
    let sha = {
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(&bytes);
        digest.iter().map(|b| format!("{b:02x}")).collect::<String>()
    };
    Ok((file, bytes, sha))
}

fn pdf_is_signed(bytes: &[u8]) -> bool {
    let src = String::from_utf8_lossy(bytes).into_owned();
    let has_byterange = {
        let mut found = false;
        let mut rest = src.as_str();
        while let Some(idx) = rest.find("/ByteRange") {
            let after = &rest[idx + 10..];
            if after.trim_start().starts_with('[') {
                found = true;
                break;
            }
            rest = after;
        }
        found
    };
    has_byterange
        || src.contains("/Type /Sig")
        || src.contains("/Type/Sig")
}

#[derive(Clone)]
struct PdfObj {
    num: u32,
    gen: u32,
    body: Vec<u8>,
}

fn pdf_parse_objects(data: &[u8]) -> Vec<PdfObj> {
    let mut objs: Vec<PdfObj> = Vec::new();
    let mut i = 0usize;
    while i < data.len() {
        // Find " obj" preceded by "<gen> " and "<num> ".
        let Some(rel) = find_subsequence(&data[i..], b" obj") else {
            break;
        };
        let obj_kw = i + rel;
        // Parse generation backwards: digits before " obj", before that space+digits.
        let mut gen_start = obj_kw;
        while gen_start > 0 && data[gen_start - 1].is_ascii_digit() {
            gen_start -= 1;
        }
        if gen_start == obj_kw || gen_start < 2 || data[gen_start - 1] != b' ' {
            i = obj_kw + 4;
            continue;
        }
        let mut num_start = gen_start - 1;
        while num_start > 0 && data[num_start - 1].is_ascii_digit() {
            num_start -= 1;
        }
        if num_start == gen_start - 1 {
            i = obj_kw + 4;
            continue;
        }
        // Boundary before num must be whitespace/start.
        if num_start > 0 && !matches!(data[num_start - 1], b'\n' | b'\r' | b' ' | b'\t') {
            i = obj_kw + 4;
            continue;
        }
        let num: u32 = String::from_utf8_lossy(&data[num_start..gen_start - 1])
            .trim()
            .parse()
            .unwrap_or(0);
        let gen: u32 = String::from_utf8_lossy(&data[gen_start..obj_kw])
            .trim()
            .parse()
            .unwrap_or(0);
        let body_start = obj_kw + 4;
        let Some(end_rel) = find_subsequence(&data[body_start..], b"endobj") else {
            break;
        };
        let body_end = body_start + end_rel;
        objs.push(PdfObj {
            num,
            gen,
            body: data[body_start..body_end].to_vec(),
        });
        i = body_end + 6;
    }
    objs
}

fn pdf_obj_dict_part(body: &[u8]) -> &[u8] {
    let mut from = 0usize;
    while let Some(rel) = find_subsequence(&body[from..], b"stream") {
        let at = from + rel;
        let after = at + 6;
        let is_term = body.get(after..after + 2) == Some(b"\r\n")
            || body.get(after) == Some(&b'\n');
        if is_term {
            return &body[..at];
        }
        from = after;
    }
    body
}

fn pdf_obj_stream(body: &[u8]) -> Option<&[u8]> {
    let mut from = 0usize;
    while let Some(rel) = find_subsequence(&body[from..], b"stream") {
        let at = from + rel;
        let after = at + 6;
        let (start, _is_crlf) = if body.get(after..after + 2) == Some(b"\r\n") {
            (after + 2, true)
        } else if body.get(after) == Some(&b'\n') {
            (after + 1, false)
        } else {
            from = after;
            continue;
        };
        let end = find_subsequence(&body[start..], b"endstream")
            .map(|r| start + r)
            .unwrap_or(body.len());
        let mut e = end;
        while e > start && (body[e - 1] == b'\n' || body[e - 1] == b'\r') {
            e -= 1;
        }
        return Some(&body[start..e]);
    }
    None
}

fn pdf_inflate_or_raw(raw: &[u8]) -> Vec<u8> {
    use std::io::Read as _;
    // PDF FlateDecode is zlib-wrapped; raw deflate is a fallback for
    // nonstandard streams. Uncompressed streams fail both and pass through.
    let mut buf: Vec<u8> = Vec::new();
    let mut zlib = flate2::read::ZlibDecoder::new(raw);
    if zlib.read_to_end(&mut buf).is_ok() && !buf.is_empty() {
        return buf;
    }
    buf.clear();
    let mut deflate = flate2::read::DeflateDecoder::new(raw);
    if deflate.read_to_end(&mut buf).is_ok() && !buf.is_empty() {
        return buf;
    }
    raw.to_vec()
}

fn pdf_dict_text(body: &[u8]) -> String {
    String::from_utf8_lossy(pdf_obj_dict_part(body)).into_owned()
}

fn pdf_parse_ref_after(dict: &str, key: &str) -> Option<(u32, u32)> {
    let pat = format!("/{key}");
    let mut from = 0usize;
    while let Some(rel) = dict[from..].find(&pat) {
        let at = from + rel + pat.len();
        let rest = &dict[at..];
        let trimmed = rest.trim_start();
        let mut nums: Vec<u32> = Vec::new();
        let mut ok = true;
        let mut cur = trimmed;
        for _ in 0..2 {
            let digit_len = cur.chars().take_while(|c| c.is_ascii_digit()).count();
            if digit_len == 0 {
                ok = false;
                break;
            }
            match cur[..digit_len].parse::<u32>() {
                Ok(n) => nums.push(n),
                Err(_) => {
                    ok = false;
                    break;
                }
            }
            cur = cur[digit_len..].trim_start();
        }
        if ok && cur.starts_with('R') {
            let after_r = cur[1..].chars().next();
            if after_r.is_none() || !after_r.unwrap().is_ascii_alphanumeric() {
                return Some((nums[0], nums[1]));
            }
        }
        from = at;
    }
    None
}

fn pdf_parse_array_refs(dict: &str, key: &str) -> Vec<(u32, u32)> {
    let pat = format!("/{key}");
    let Some(rel) = dict.find(&pat) else {
        return Vec::new();
    };
    let after = &dict[rel + pat.len()..];
    let Some(lb) = after.find('[') else {
        return Vec::new();
    };
    let Some(rb) = after[lb..].find(']') else {
        return Vec::new();
    };
    let inside = &after[lb + 1..lb + rb];
    let tokens: Vec<&str> = inside.split_whitespace().collect();
    let mut out: Vec<(u32, u32)> = Vec::new();
    let mut idx = 0;
    while idx + 2 < tokens.len() {
        if tokens[idx + 2] == "R" {
            if let (Ok(a), Ok(b)) = (tokens[idx].parse::<u32>(), tokens[idx + 1].parse::<u32>()) {
                out.push((a, b));
                idx += 3;
                continue;
            }
        }
        idx += 1;
    }
    out
}

fn pdf_parse_number_array(dict: &str, key: &str) -> Option<[f64; 4]> {
    let pat = format!("/{key}");
    let rel = dict.find(&pat)?;
    let after = &dict[rel + pat.len()..];
    let lb = after.find('[')?;
    let rb = after[lb..].find(']')?;
    let inside = &after[lb + 1..lb + rb];
    let nums: Vec<f64> = inside
        .split_whitespace()
        .filter_map(|t| t.parse::<f64>().ok())
        .collect();
    if nums.len() == 4 {
        Some([nums[0], nums[1], nums[2], nums[3]])
    } else {
        None
    }
}

fn pdf_dict_int(dict: &str, key: &str) -> Option<i64> {
    let pat = format!("/{key}");
    let rel = dict.find(&pat)?;
    let after = dict[rel + pat.len()..].trim_start();
    let len = after
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '-')
        .count();
    if len == 0 {
        return None;
    }
    after[..len].parse::<i64>().ok()
}

fn pdf_decode_pdfdoc_bytes(bytes: &[u8]) -> String {
    if bytes.len() >= 2 && bytes[0] == 0xfe && bytes[1] == 0xff {
        let mut s = String::new();
        let mut k = 2usize;
        while k + 1 < bytes.len() {
            let cp = ((bytes[k] as u32) << 8) | bytes[k + 1] as u32;
            if let Some(ch) = char::from_u32(cp) {
                s.push(ch);
            }
            k += 2;
        }
        return s;
    }
    if bytes.len() >= 2 && bytes[0] == 0xff && bytes[1] == 0xfe {
        let mut s = String::new();
        let mut k = 2usize;
        while k + 1 < bytes.len() {
            let cp = ((bytes[k + 1] as u32) << 8) | bytes[k] as u32;
            if let Some(ch) = char::from_u32(cp) {
                s.push(ch);
            }
            k += 2;
        }
        return s;
    }
    bytes.iter().map(|b| *b as char).collect()
}

fn pdf_parse_string_at(dict: &str, start: usize) -> Option<(String, usize)> {
    let bytes = dict.as_bytes();
    if start >= bytes.len() {
        return None;
    }
    match bytes[start] {
        b'(' => {
            let mut depth = 1i32;
            let mut j = start + 1;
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
            // Decode escapes on the raw inner bytes.
            let mut out: Vec<u8> = Vec::new();
            let mut k = 0usize;
            while k < raw.len() {
                if raw[k] == b'\\' && k + 1 < raw.len() {
                    match raw[k + 1] {
                        b'n' => out.push(b'\n'),
                        b'r' => out.push(b'\r'),
                        b't' => out.push(b'\t'),
                        b'b' => out.push(8),
                        b'f' => out.push(12),
                        b'(' | b')' | b'\\' => out.push(raw[k + 1]),
                        d @ b'0'..=b'7' => {
                            let mut val: u32 = (d - b'0') as u32;
                            let mut cnt = 1;
                            let mut m = k + 2;
                            while cnt < 3 && m < raw.len() && (b'0'..=b'7').contains(&raw[m]) {
                                val = val * 8 + (raw[m] - b'0') as u32;
                                cnt += 1;
                                m += 1;
                            }
                            out.push((val & 0xff) as u8);
                            k = m;
                            continue;
                        }
                        other => out.push(other),
                    }
                    k += 2;
                } else {
                    out.push(raw[k]);
                    k += 1;
                }
            }
            Some((pdf_decode_pdfdoc_bytes(&out), j))
        }
        b'<' => {
            let end = dict[start..].find('>')?;
            let hex = &dict[start + 1..start + end];
            let clean: Vec<u8> = hex.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
            let mut out: Vec<u8> = Vec::new();
            let mut i = 0usize;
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
            Some((pdf_decode_pdfdoc_bytes(&out), start + end + 1))
        }
        _ => None,
    }
}

fn pdf_dict_string(dict: &str, key: &str) -> Option<String> {
    let pat = format!("/{key}");
    let rel = dict.find(&pat)?;
    let after = &dict[rel + pat.len()..];
    let skipped = after.len() - after.trim_start().len();
    pdf_parse_string_at(after, skipped).map(|(s, _)| s)
}

#[derive(Clone)]
pub(crate) struct PdfPageInfo {
    num: u32,
    gen: u32,
    media_box: Option<[f64; 4]>,
    crop_box: Option<[f64; 4]>,
    rotate: i64,
    contents: Vec<(u32, u32)>,
    width: f64,
    height: f64,
    crop_x: f64,
    crop_y: f64,
}

#[derive(Clone)]
#[allow(dead_code)]
pub(crate) struct PdfDocParsed {
    objs: Vec<PdfObj>,
    pub(crate) pages: Vec<PdfPageInfo>,
    info_ref: Option<(u32, u32)>,
    pages_root: (u32, u32),
    catalog_ref: Option<(u32, u32)>,
    signed: bool,
    encrypted: bool,
}

fn pdf_obj_index<'a>(objs: &'a [PdfObj], num: u32, gen: u32) -> Option<&'a PdfObj> {
    objs.iter().find(|o| o.num == num && o.gen == gen)
        .or_else(|| objs.iter().find(|o| o.num == num))
}

fn pdf_walk_pages(
    objs: &[PdfObj],
    node_ref: (u32, u32),
    inherited: &Option<[f64; 4]>,
    inherited_crop: &Option<[f64; 4]>,
    inherited_rotate: i64,
    out: &mut Vec<PdfPageInfo>,
    depth: usize,
) {
    if depth > 32 {
        return;
    }
    let Some(obj) = pdf_obj_index(objs, node_ref.0, node_ref.1) else {
        return;
    };
    let dict = pdf_dict_text(&obj.body);
    let media_box = pdf_parse_number_array(&dict, "MediaBox").or(*inherited);
    let crop_box = pdf_parse_number_array(&dict, "CropBox").or(*inherited_crop);
    let rotate = pdf_dict_int(&dict, "Rotate").unwrap_or(inherited_rotate);
    let kids = pdf_parse_array_refs(&dict, "Kids");
    let typ = pdf_dict_string(&dict, "Type").unwrap_or_default();
    let is_page = typ == "Page" || pdf_dict_has_type(&dict, "Page") || (!kids.is_empty() && typ != "Pages" && typ.is_empty() && depth > 0 && pdf_parse_ref_after(&dict, "Parent").is_some());
    if typ == "Page" || pdf_dict_has_type(&dict, "Page") || (kids.is_empty() && depth > 0 && dict.contains("/Contents")) {
        let mut contents: Vec<(u32, u32)> = Vec::new();
        if let Some(r) = pdf_parse_ref_after(&dict, "Contents") {
            contents.push(r);
        } else {
            contents = pdf_parse_array_refs(&dict, "Contents");
        }
        let (cx, cy, cw, ch) = match crop_box.or(media_box) {
            Some(b) => (b[0], b[1], (b[2] - b[0]).abs(), (b[3] - b[1]).abs()),
            None => (0.0, 0.0, 612.0, 792.0),
        };
        out.push(PdfPageInfo {
            num: obj.num,
            gen: obj.gen,
            media_box,
            crop_box,
            rotate,
            contents,
            width: cw,
            height: ch,
            crop_x: cx,
            crop_y: cy,
        });
        return;
    }
    let _ = is_page;
    for kid in kids {
        pdf_walk_pages(objs, kid, &media_box, &crop_box, rotate, out, depth + 1);
    }
}

fn pdf_parse_int_after(dict: &str, key: &str) -> Option<usize> {
    let pat = format!("/{key}");
    let mut from = 0usize;
    while let Some(rel) = dict[from..].find(&pat) {
        let at = from + rel + pat.len();
        let rest = &dict[at..];
        if rest
            .as_bytes()
            .first()
            .map(|b| b.is_ascii_alphanumeric() || *b == b'_')
            .unwrap_or(false)
        {
            from = at;
            continue;
        }
        let trimmed = rest.trim_start();
        let end = trimmed
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(trimmed.len());
        if end > 0 {
            return trimmed[..end].parse::<usize>().ok();
        }
        from = at;
    }
    None
}

fn pdf_dict_has_type(dict: &str, name: &str) -> bool {
    let pat = format!("/Type");
    let mut from = 0usize;
    while let Some(rel) = dict[from..].find(&pat) {
        let at = from + rel + pat.len();
        let rest = dict[at..].trim_start();
        let target = format!("/{name}");
        if let Some(after) = rest.strip_prefix(&target) {
            if !after
                .as_bytes()
                .first()
                .map(|b| b.is_ascii_alphanumeric() || *b == b'_')
                .unwrap_or(false)
            {
                return true;
            }
        }
        from = at;
    }
    false
}

/// U121: Expand PDF 1.5+ `/Type /ObjStm` compressed object streams using
/// existing `flate2` inflation (`pdf_inflate_or_raw`). Explicit top-level
/// objects with the same object number take precedence (incremental updates).
fn pdf_expand_object_streams(objs: &mut Vec<PdfObj>) {
    let mut existing_nums: std::collections::HashSet<u32> =
        objs.iter().map(|o| o.num).collect();
    let mut expanded: Vec<PdfObj> = Vec::new();
    for obj in objs.iter() {
        let dict = pdf_dict_text(&obj.body);
        if !pdf_dict_has_type(&dict, "ObjStm") {
            continue;
        }
        let Some(n_count) = pdf_parse_int_after(&dict, "N") else {
            continue;
        };
        let Some(first_off) = pdf_parse_int_after(&dict, "First") else {
            continue;
        };
        let Some(raw_stream) = pdf_obj_stream(&obj.body) else {
            continue;
        };
        let decoded = if dict.contains("/FlateDecode") {
            pdf_inflate_or_raw(raw_stream)
        } else {
            raw_stream.to_vec()
        };
        if first_off > decoded.len() || n_count == 0 {
            continue;
        }
        let header = String::from_utf8_lossy(&decoded[..first_off]);
        let nums: Vec<usize> = header
            .split_ascii_whitespace()
            .filter_map(|t| t.parse::<usize>().ok())
            .collect();
        if nums.len() < n_count * 2 {
            continue;
        }
        let mut pairs: Vec<(u32, usize)> = Vec::with_capacity(n_count);
        for k in 0..n_count {
            pairs.push((nums[k * 2] as u32, first_off + nums[k * 2 + 1]));
        }
        for k in 0..pairs.len() {
            let (obj_num, start) = pairs[k];
            let end = pairs
                .get(k + 1)
                .map(|(_, s)| *s)
                .unwrap_or(decoded.len())
                .min(decoded.len());
            if start >= end || obj_num == 0 || existing_nums.contains(&obj_num) {
                continue;
            }
            existing_nums.insert(obj_num);
            expanded.push(PdfObj {
                num: obj_num,
                gen: 0,
                body: decoded[start..end].to_vec(),
            });
        }
    }
    objs.extend(expanded);
}

fn pdf_trailer_refs(data: &[u8]) -> (Option<(u32, u32)>, Option<(u32, u32)>, bool) {
    let text = String::from_utf8_lossy(data).into_owned();
    let mut root_ref: Option<(u32, u32)> = None;
    let mut info_ref: Option<(u32, u32)> = None;
    let mut encrypted = false;
    if let Some(rel) = text.rfind("trailer") {
        let dict = &text[rel..];
        root_ref = pdf_parse_ref_after(dict, "Root");
        info_ref = pdf_parse_ref_after(dict, "Info");
        encrypted = dict.contains("/Encrypt");
    }
    (root_ref, info_ref, encrypted)
}

fn pdf_trailer_refs_from_objs(
    data: &[u8],
    objs: &[PdfObj],
) -> (Option<(u32, u32)>, Option<(u32, u32)>, bool) {
    let (mut root_ref, mut info_ref, mut encrypted) = pdf_trailer_refs(data);
    if root_ref.is_none() || (info_ref.is_none() && !encrypted) {
        // Fallback: PDF 1.5+ /Type /XRef cross-reference stream dictionary.
        for obj in objs.iter().rev() {
            let dict = pdf_dict_text(&obj.body);
            if !pdf_dict_has_type(&dict, "XRef") {
                continue;
            }
            if root_ref.is_none() {
                root_ref = pdf_parse_ref_after(&dict, "Root");
            }
            if info_ref.is_none() {
                info_ref = pdf_parse_ref_after(&dict, "Info");
            }
            if !encrypted && dict.contains("/Encrypt") {
                encrypted = true;
            }
            if root_ref.is_some() {
                break;
            }
        }
    }
    (root_ref, info_ref, encrypted)
}

fn pdf_parse_doc(bytes: &[u8]) -> PdfResult<PdfDocParsed> {
    let mut objs = pdf_parse_objects(bytes);
    pdf_expand_object_streams(&mut objs);
    let (trailer_root, trailer_info, encrypted) = pdf_trailer_refs_from_objs(bytes, &objs);
    if encrypted {
        return Err(pdf_fail(
            "password_required",
            "Could not open PDF: PDF is encrypted (password required).".to_string(),
        ));
    }
    // Find catalog.
    let catalog_ref: Option<(u32, u32)> = trailer_root.or_else(|| {
        objs.iter()
            .find(|o| {
                let d = pdf_dict_text(&o.body);
                d.contains("/Catalog")
            })
            .map(|o| (o.num, o.gen))
    });
    let Some(cat_ref) = catalog_ref else {
        return Err(pdf_fail(
            "invalid_pdf",
            "Could not open PDF: no catalog found.".to_string(),
        ));
    };
    let Some(cat_obj) = pdf_obj_index(&objs, cat_ref.0, cat_ref.1) else {
        return Err(pdf_fail(
            "invalid_pdf",
            "Could not open PDF: catalog object missing.".to_string(),
        ));
    };
    let cat_dict = pdf_dict_text(&cat_obj.body);
    let Some(pages_root) = pdf_parse_ref_after(&cat_dict, "Pages") else {
        return Err(pdf_fail(
            "invalid_pdf",
            "Could not open PDF: no Pages tree found.".to_string(),
        ));
    };
    let mut pages: Vec<PdfPageInfo> = Vec::new();
    pdf_walk_pages(&objs, pages_root, &None, &None, 0, &mut pages, 0);
    if pages.len() > 500 {
        return Err(pdf_fail(
            "page_limit",
            "PDF exceeds 500 pages.".to_string(),
        ));
    }
    Ok(PdfDocParsed {
        signed: pdf_is_signed(bytes),
        objs,
        pages,
        info_ref: trailer_info,
        pages_root,
        catalog_ref: Some(cat_ref),
        encrypted,
    })
}

pub(crate) fn pdf_doc_load(bytes: &[u8]) -> PdfResult<PdfDocParsed> {
    pdf_parse_doc(bytes)
}

fn pdf_info_dict(doc: &PdfDocParsed) -> (Option<String>, Option<String>, Option<String>, Option<String>) {
    let Some((num, gen)) = doc.info_ref else {
        return (None, None, None, None);
    };
    let Some(obj) = pdf_obj_index(&doc.objs, num, gen) else {
        return (None, None, None, None);
    };
    let dict = pdf_dict_text(&obj.body);
    (
        pdf_dict_string(&dict, "Title"),
        pdf_dict_string(&dict, "Author"),
        pdf_dict_string(&dict, "Subject"),
        pdf_dict_string(&dict, "Keywords"),
    )
}

fn pdf_form_fields(doc: &PdfDocParsed) -> Vec<Value> {
    let Some(cat_ref) = doc.catalog_ref else {
        return Vec::new();
    };
    let Some(cat) = pdf_obj_index(&doc.objs, cat_ref.0, cat_ref.1) else {
        return Vec::new();
    };
    let cat_dict = pdf_dict_text(&cat.body);
    let Some(acro_ref) = pdf_parse_ref_after(&cat_dict, "AcroForm") else {
        return Vec::new();
    };
    let Some(acro) = pdf_obj_index(&doc.objs, acro_ref.0, acro_ref.1) else {
        return Vec::new();
    };
    let acro_dict = pdf_dict_text(&acro.body);
    if acro_dict.contains("/XFA") {
        // XFA fields still listed by pdf-lib in some cases; slice lists
        // plain fields only (documented approximation).
    }
    let mut out: Vec<Value> = Vec::new();
    let roots = pdf_parse_array_refs(&acro_dict, "Fields");
    let mut stack: Vec<((u32, u32), String)> =
        roots.into_iter().map(|r| (r, String::new())).collect();
    let mut guard = 0usize;
    while let Some(((num, gen), prefix)) = stack.pop() {
        guard += 1;
        if guard > 2000 {
            break;
        }
        let Some(obj) = pdf_obj_index(&doc.objs, num, gen) else {
            continue;
        };
        let dict = pdf_dict_text(&obj.body);
        let own_name = pdf_dict_string(&dict, "T").unwrap_or_default();
        let qualified = if own_name.is_empty() {
            prefix.clone()
        } else if prefix.is_empty() {
            own_name.clone()
        } else {
            format!("{prefix}.{own_name}")
        };
        let kids = pdf_parse_array_refs(&dict, "Kids");
        for kid in kids.iter().rev() {
            stack.push((*kid, qualified.clone()));
        }
        let ft = pdf_dict_string(&dict, "FT").unwrap_or_default();
        if ft.is_empty() || qualified.is_empty() {
            continue;
        }
        let flags = pdf_dict_int(&dict, "Ff").unwrap_or(0);
        let mut entry = serde_json::Map::new();
        entry.insert("name".to_string(), Value::String(qualified));
        let class_name = match ft.as_str() {
            "Tx" => "PDFTextField",
            "Btn" => "PDFCheckBox",
            "Sig" => "PDFSignature",
            "Ch" => {
                if flags & (1 << 15) != 0 {
                    "PDFRadioGroup"
                } else if flags & (1 << 21) != 0 {
                    "PDFOptionList"
                } else {
                    "PDFDropdown"
                }
            }
            _ => continue,
        };
        entry.insert("type".to_string(), Value::String(class_name.to_string()));
        entry.insert(
            "readOnly".to_string(),
            Value::Bool(flags & 1 != 0),
        );
        entry.insert(
            "required".to_string(),
            Value::Bool(flags & 2 != 0),
        );
        if ft == "Ch" {
            let opts = pdf_parse_string_array(&dict, "Opt");
            let total_opts = opts.len();
            let shown: Vec<Value> = opts
                .into_iter()
                .take(100)
                .map(Value::String)
                .collect();
            entry.insert("options".to_string(), Value::Array(shown));
            entry.insert(
                "optionsTruncated".to_string(),
                Value::Bool(total_opts > 100),
            );
        }
        if ft == "Tx" {
            let max_len = pdf_dict_int(&dict, "MaxLen");
            entry.insert(
                "maxLength".to_string(),
                max_len.map(Value::from).unwrap_or(Value::Null),
            );
        }
        out.push(Value::Object(entry));
    }
    out
}

fn pdf_parse_string_array(dict: &str, key: &str) -> Vec<String> {
    let pat = format!("/{key}");
    let Some(rel) = dict.find(&pat) else {
        return Vec::new();
    };
    let after = &dict[rel + pat.len()..];
    let Some(lb_rel) = after.find('[') else {
        return Vec::new();
    };
    let mut out: Vec<String> = Vec::new();
    let mut idx = lb_rel + 1;
    let bytes = after.as_bytes();
    while idx < bytes.len() && bytes[idx] != b']' {
        while idx < bytes.len() && (bytes[idx] as char).is_whitespace() {
            idx += 1;
        }
        if idx >= bytes.len() || bytes[idx] == b']' {
            break;
        }
        match pdf_parse_string_at(after, idx) {
            Some((s, next)) => {
                out.push(s);
                idx = next;
            }
            None => break,
        }
    }
    out
}

fn pdf_inspect_value(doc: &PdfDocParsed, sha: &str, file: &str) -> Value {
    let (title, author, subject, keywords) = pdf_info_dict(doc);
    let pages: Vec<Value> = doc
        .pages
        .iter()
        .enumerate()
        .map(|(i, p)| {
            serde_json::json!({
                "page": i + 1,
                "width": p.width,
                "height": p.height,
                "rotation": p.rotate,
                "cropBox": {"x": p.crop_x, "y": p.crop_y, "width": p.width, "height": p.height},
            })
        })
        .collect();
    serde_json::json!({
        "status": "verified",
        "sha256": sha,
        "pageCount": doc.pages.len(),
        "pages": pages,
        "title": title,
        "author": author,
        "subject": subject,
        "keywords": keywords,
        "forms": pdf_form_fields(doc),
        "signed": doc.signed,
        "editable": !doc.signed,
        "coordinateSystem": "PDF points, origin bottom-left; page numbers 1-based",
        "verificationScopes": {
            "pageStructure": "verified",
            "textLayout": "not_read",
            "signatures": "heuristic",
        },
        "inputPath": file,
    })
}

fn pdf_load_for_tool(args: &Value, req: &TurnRequest) -> PdfResult<(String, Vec<u8>, String, PdfDocParsed)> {
    let root = pdf_root_dir(&req.workspace)?;
    let name = pdf_nonempty(args, "inputPath")?;
    let (file, bytes, sha) = pdf_read_input(&name, &root)?;
    if bytes.len() > 100 * 1024 * 1024 {
        return Err(pdf_fail("size_limit", "PDF exceeds 100 MiB.".to_string()));
    }
    let doc = pdf_doc_load(&bytes)?;
    Ok((file, bytes, sha, doc))
}

pub(crate) fn execute_pdf_inspect(req: &TurnRequest, args: &Value) -> (String, bool) {
    let result = (|| -> PdfResult<Value> {
        let (file, _bytes, sha, doc) = pdf_load_for_tool(args, req)?;
        Ok(pdf_inspect_value(&doc, &sha, &file))
    })();
    pdf_wrap_result(result)
}

fn pdf_content_stream_text(content: &str) -> String {
    fn decode_literal(s: &str) -> String {
        let bytes = s.as_bytes();
        let mut out: Vec<u8> = Vec::new();
        let mut i = 0usize;
        while i < bytes.len() {
            match bytes[i] {
                b'\\' if i + 1 < bytes.len() => {
                    match bytes[i + 1] {
                        b'n' => out.push(b'\n'),
                        b'r' => out.push(b'\r'),
                        b't' => out.push(b'\t'),
                        b'b' => out.push(8),
                        b'f' => out.push(12),
                        b'(' | b')' | b'\\' => out.push(bytes[i + 1]),
                        d @ b'0'..=b'7' => {
                            let mut val: u32 = (d - b'0') as u32;
                            let mut cnt = 1;
                            let mut j = i + 2;
                            while cnt < 3 && j < bytes.len() && (b'0'..=b'7').contains(&bytes[j]) {
                                val = val * 8 + (bytes[j] - b'0') as u32;
                                cnt += 1;
                                j += 1;
                            }
                            out.push((val & 0xff) as u8);
                            i = j;
                            continue;
                        }
                        other => out.push(other),
                    }
                    i += 2;
                }
                b => {
                    out.push(b);
                    i += 1;
                }
            }
        }
        pdf_decode_pdfdoc_bytes(&out)
    }
    fn decode_hex(s: &str) -> String {
        let clean: Vec<u8> = s.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
        let mut out: Vec<u8> = Vec::new();
        let mut i = 0usize;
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
        pdf_decode_pdfdoc_bytes(&out)
    }
    let bytes = content.as_bytes();
    let mut out = String::new();
    let mut i = 0usize;
    let mut last_was_string = false;
    while i < bytes.len() {
        match bytes[i] {
            b'(' => {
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
                out.push_str(&decode_literal(&String::from_utf8_lossy(&raw)));
                last_was_string = true;
                i = j;
            }
            b'<' if i + 1 < bytes.len() && bytes[i + 1] != b'<' => {
                match content[i + 1..].find('>') {
                    Some(rel) => {
                        out.push_str(&decode_hex(&content[i + 1..i + 1 + rel]));
                        last_was_string = true;
                        i = i + 1 + rel + 1;
                    }
                    None => break,
                }
            }
            b'-' | b'0'..=b'9' => {
                let start = i;
                if bytes[i] == b'-' {
                    i += 1;
                }
                while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                    i += 1;
                }
                if last_was_string {
                    if let Ok(v) = content[start..i].parse::<f64>() {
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

pub(crate) fn pdf_page_text(doc: &PdfDocParsed, page: &PdfPageInfo) -> String {
    let mut texts: Vec<String> = Vec::new();
    for (num, gen) in &page.contents {
        if let Some(obj) = pdf_obj_index(&doc.objs, *num, *gen) {
            if let Some(stream) = pdf_obj_stream(&obj.body) {
                let decoded = pdf_inflate_or_raw(stream);
                let text = pdf_content_stream_text(&String::from_utf8_lossy(&decoded));
                if !text.is_empty() {
                    texts.push(text);
                }
            }
        }
    }
    texts.join("\n")
}

pub(crate) fn execute_pdf_extract(req: &TurnRequest, args: &Value) -> (String, bool) {
    let result = (|| -> PdfResult<Value> {
        let (_file, _bytes, sha, doc) = pdf_load_for_tool(args, req)?;
        let count = doc.pages.len() as i64;
        let pages = pdf_optional_pages(args.get("pages"), count)?;
        let max_chars_v = match args.get("maxChars") {
            None => 30_000f64,
            Some(v) => v.as_f64().ok_or_else(|| {
                pdf_fail(
                    "invalid_input",
                    "maxChars must be a finite number in range 1 .. 200000".to_string(),
                )
            })?,
        };
        let max_chars = pdf_integer(max_chars_v, "maxChars", 1, 200_000)? as usize;
        let mut page_texts: Vec<(i64, String)> = Vec::new();
        for pnum in &pages {
            let page = &doc.pages[(*pnum - 1) as usize];
            page_texts.push((*pnum, pdf_page_text(&doc, page)));
        }
        let full = page_texts
            .iter()
            .map(|(_, t)| t.clone())
            .collect::<Vec<_>>()
            .join("\n\n");
        let has_selectable = page_texts.iter().any(|(_, t)| !t.trim().is_empty());
        let mut remaining = max_chars as i64;
        let mut limited_pages: Vec<Value> = Vec::new();
        let mut any_truncated = false;
        for (pnum, text) in &page_texts {
            let take = remaining.max(0) as usize;
            let sliced: String = text.chars().take(take).collect();
            let is_trunc = sliced.chars().count() != text.chars().count();
            if is_trunc {
                any_truncated = true;
            }
            remaining -= text.chars().take(take).count() as i64;
            limited_pages.push(serde_json::json!({
                "page": pnum,
                "text": sliced,
                "truncated": is_trunc,
            }));
        }
        let total_chars = full.chars().count();
        let truncated = total_chars > max_chars || any_truncated;
        let text_out: String = full.chars().take(max_chars).collect();
        Ok(serde_json::json!({
            "status": if has_selectable && !truncated { "verified" } else { "partial" },
            "text": text_out,
            "totalChars": total_chars,
            "truncated": truncated,
            "pages": limited_pages,
            "inputSha256": sha,
            "verificationScopes": {
                "extractedText": if has_selectable { "verified" } else { "empty" },
                "scannedTextOcr": "not_attempted",
            },
        }))
    })();
    pdf_wrap_result(result)
}

pub(crate) fn execute_pdf_render(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let prefix_raw = team_arg_string(args, "outputPrefix");
    if !prefix_raw.trim().is_empty() {
        let probe = resolve_against_workspace(
            &req.workspace,
            &format!("{}-page-1.png", prefix_raw.trim_end_matches('/')),
        );
        if file_policy(req, std::slice::from_ref(&probe), true) == Policy::Prompt
            && !ask_permission(req, tc, args, description, false)
        {
            return ("Permission denied by user".to_string(), true);
        }
    }
    let result = (|| -> PdfResult<Value> {
        let root = pdf_root_dir(&req.workspace)?;
        let (file, _bytes, sha, doc) = pdf_load_for_tool(args, req)?;
        let page_count = doc.pages.len() as i64;
        let pages = pdf_optional_pages(args.get("pages"), page_count)?;
        if pages.len() > 20 {
            return Err(pdf_fail(
                "page_limit",
                "Render no more than 20 pages per call.".to_string(),
            ));
        }
        let scale: f64 = match args.get("scale") {
            None | Some(Value::Null) => 1.0,
            _ => pdf_finite(args, "scale", 0.5, 2.5)?,
        };
        let prefix = pdf_nonempty(args, "outputPrefix")?;
        let mut targets: Vec<String> = Vec::new();
        for p in &pages {
            targets.push(pdf_output_path(&format!("{prefix}-page-{p}.png"), &root)?);
        }
        let pages_csv: Vec<String> = pages.iter().map(|p| p.to_string()).collect();
        let pages_joined = pages_csv.join(",");
        let mut dims: Vec<(i64, i64)> = Vec::new();
        let mut backend_error: Option<String> = None;
        // Backend 1: python + pymupdf (present in dev/staging envs).
        let py_code = "import sys, json\n\
try:\n    import fitz\nexcept Exception as e:\n    print(json.dumps({'ok': False, 'error': 'pymupdf unavailable: ' + str(e)}))\n    sys.exit(3)\ninp = sys.argv[1]\nscale = float(sys.argv[2])\npages = [int(x) for x in sys.argv[3].split(',') if x]\ntargets = sys.argv[4].split('|')\ndoc = fitz.open(inp)\nout = []\nfor p, target in zip(pages, targets):\n    page = doc.load_page(p - 1)\n    pix = page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)\n    pix.save(target)\n    out.append({'path': target, 'page': p, 'width': pix.width, 'height': pix.height})\nprint(json.dumps({'ok': True, 'images': out}))";
        let py_result = crate::exec_helpers::hide_console(
            std::process::Command::new("python")
                .arg("-c")
                .arg(py_code)
                .arg(&file)
                .arg(scale.to_string())
                .arg(&pages_joined)
                .arg(targets.join("|"))
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped()),
        )
        .output();
        let mut rendered = false;
        if let Ok(output) = py_result {
            let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
            let last_line = stdout.lines().last().unwrap_or("").to_string();
            if let Ok(parsed) = serde_json::from_str::<Value>(&last_line) {
                if parsed.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                    if let Some(images) = parsed.get("images").and_then(|v| v.as_array()) {
                        if images.len() == pages.len() {
                            let mut ok_all = true;
                            let mut tmp_dims: Vec<(i64, i64)> = Vec::new();
                            for (idx, img) in images.iter().enumerate() {
                                if img.get("page").and_then(|v| v.as_i64())
                                    != Some(pages[idx])
                                    || !Path::new(&targets[idx]).exists()
                                {
                                    ok_all = false;
                                    break;
                                }
                                tmp_dims.push((
                                    img.get("width").and_then(|v| v.as_i64()).unwrap_or(0),
                                    img.get("height").and_then(|v| v.as_i64()).unwrap_or(0),
                                ));
                            }
                            if ok_all {
                                dims = tmp_dims;
                                rendered = true;
                            }
                        }
                    }
                } else if let Some(err_text) = parsed.get("error").and_then(|v| v.as_str()) {
                    backend_error = Some(err_text.to_string());
                }
            }
            if backend_error.is_none() && !rendered {
                backend_error = Some(
                    String::from_utf8_lossy(&output.stderr).trim().to_string(),
                );
            }
        } else if let Err(e) = py_result {
            backend_error = Some(format!("python unavailable: {e}"));
        }
        // Backend 2: ffmpeg (only when its build has a PDF demuxer).
        if !rendered {
            let mut written: Vec<String> = Vec::new();
            let mut ffmpeg_ok = true;
            let mut ffmpeg_dims: Vec<(i64, i64)> = Vec::new();
            for (idx, page) in pages.iter().enumerate() {
                let filter = format!(
                    "select='eq(n\\,{})',scale=iw*{}:ih*{}",
                    page - 1,
                    scale,
                    scale
                );
                let status = hidden_command("ffmpeg")
                    .args([
                        "-y".to_string(),
                        "-i".to_string(),
                        file.clone(),
                        "-vf".to_string(),
                        filter,
                        "-vsync".to_string(),
                        "vfr".to_string(),
                        "-frames:v".to_string(),
                        "1".to_string(),
                        targets[idx].clone(),
                    ])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status();
                let produced = matches!(status, Ok(s) if s.success())
                    && Path::new(&targets[idx]).exists();
                if !produced {
                    ffmpeg_ok = false;
                    break;
                }
                written.push(targets[idx].clone());
                let probe = run_hidden_full(
                    "ffprobe",
                    &[
                        "-v".to_string(),
                        "error".to_string(),
                        "-select_streams".to_string(),
                        "v:0".to_string(),
                        "-show_entries".to_string(),
                        "stream=width,height".to_string(),
                        "-of".to_string(),
                        "csv=p=0".to_string(),
                        targets[idx].clone(),
                    ],
                    15000,
                );
                let (w, h) = match probe {
                    Some((_, out, _)) => {
                        let first = out.lines().next().unwrap_or("").trim();
                        let mut parts = first.split(',');
                        let w: i64 = parts.next().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
                        let h: i64 = parts.next().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
                        (w, h)
                    }
                    None => (0, 0),
                };
                ffmpeg_dims.push((w, h));
            }
            if ffmpeg_ok && written.len() == pages.len() {
                dims = ffmpeg_dims;
                rendered = true;
            } else {
                for t in &written {
                    let _ = std::fs::remove_file(t);
                }
            }
        }
        if !rendered {
            let detail = backend_error
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "No PDF rendering backend available (python+pymupdf or ffmpeg with PDF demuxer).".to_string());
            return Err(pdf_fail(
                "render_failed",
                format!(
                    "Not all requested pages were rendered. {}",
                    detail.chars().take(240).collect::<String>()
                ),
            ));
        }
        let mut images: Vec<Value> = Vec::new();
        for (idx, page) in pages.iter().enumerate() {
            let bytes =
                std::fs::read(&targets[idx]).map_err(|e| pdf_fail("render_failed", e.to_string()))?;
            let file_sha = {
                use sha2::{Digest, Sha256};
                let digest = Sha256::digest(&bytes);
                digest.iter().map(|b| format!("{b:02x}")).collect::<String>()
            };
            images.push(serde_json::json!({
                "path": targets[idx],
                "page": page,
                "width": dims[idx].0,
                "height": dims[idx].1,
                "sha256": file_sha,
            }));
        }
        Ok(serde_json::json!({
            "status": "verified",
            "inputSha256": sha,
            "images": images,
        }))
    })();
    pdf_wrap_result(result)
}

pub(crate) fn execute_pdf_ocr(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let result = (|| -> PdfResult<Value> {
        let engine = args
            .get("engine")
            .and_then(|v| v.as_str())
            .unwrap_or("auto")
            .to_string();
        if engine != "legacy" {
            return Err(pdf_fail(
                "unsupported_engine",
                "Pretrained OCR engines (RapidOCR ONNX / Tesseract) are not provisioned in the slice host; use engine=legacy for the read_document fallback path."
                    .to_string(),
            ));
        }
        let (file, _bytes, sha, _doc) = pdf_load_for_tool(args, req)?;
        let rd_args = serde_json::json!({"filePath": file});
        let (raw, is_error) = execute_read_document(req, tc, &rd_args, description);
        if is_error || raw.starts_with("Error:") {
            return Ok(serde_json::json!({
                "status": "failed",
                "code": "ocr_read_failed",
                "message": raw.chars().take(350).collect::<String>(),
            }));
        }
        let missing = raw.contains("No text content found");
        let backend = if raw.contains("via OCR Engine") {
            "local_ocr_fallback"
        } else {
            "pdf-parse"
        };
        let max_chars: usize = match args.get("maxChars").and_then(|v| v.as_f64()) {
            Some(f) if f.is_finite() => (f.trunc() as i64).clamp(1, 100000) as usize,
            _ => 30000,
        };
        Ok(serde_json::json!({
            "status": if missing { "unsupported" } else { "partial" },
            "backend": if missing { "none" } else { backend },
            "ocrPerformed": backend == "local_ocr_fallback",
            "text": if missing { String::new() } else { raw.chars().take(max_chars).collect::<String>() },
            "truncated": raw.chars().count() > max_chars,
            "inputSha256": sha,
            "warning": "Legacy OCR read_document fallback requested; backend accuracy, language, and layout require independent verification.",
        }))
    })();
    pdf_wrap_result(result)
}

const PDF_RASTER_PY: &str = r##"import sys, json, hashlib, io
try:
    import fitz
    from PIL import Image, ImageDraw
except Exception as e:
    print(json.dumps({"ok": False, "code": "render_failed", "message": "python raster backend unavailable: " + str(e)}))
    sys.exit(3)
def fail(code, msg):
    print(json.dumps({"ok": False, "code": code, "message": msg}))
    sys.exit(3)
inp, tmp = sys.argv[1], sys.argv[2]
regions = json.loads(sys.argv[3])
expected = json.loads(sys.argv[4])
LABEL = "SuperAgent secure raster redaction"
doc = fitz.open(inp)
n = len(doc)
out = fitz.open()
verified = 0
source_renders = []
blackened = []
for i in range(n):
    page = doc.load_page(i)
    pix = page.get_pixmap(matrix=fitz.Matrix(1, 1), alpha=False)
    if pix.width * pix.height > 16000000:
        fail("size_limit", "Page is too large for secure rasterization.")
    png = pix.tobytes("png")
    sha = hashlib.sha256(png).hexdigest()
    source_renders.append({"page": i + 1, "sha256": sha})
    if expected.get(str(i + 1)) != sha:
        fail("preview_mismatch", "Rendered preview changed or missing matching hash for page " + str(i + 1))
    img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    draw = ImageDraw.Draw(img)
    for r in [r for r in regions if r["page"] == i + 1]:
        if r["x"] + r["width"] > pix.width or r["y"] + r["height"] > pix.height:
            fail("invalid_rectangle", "Redaction rectangle extends beyond rendered page " + str(i + 1))
        draw.rectangle([r["x"], r["y"], r["x"] + r["width"] - 1, r["y"] + r["height"] - 1], fill=(0, 0, 0))
        px = img.load()
        for yy in range(r["y"], r["y"] + r["height"]):
            for xx in range(r["x"], r["x"] + r["width"]):
                if px[xx, yy] != (0, 0, 0):
                    fail("pixel_verification_failed", "At least one redacted pixel was not fully opaque black.")
        verified += r["width"] * r["height"]
    rect = page.rect
    new_page = out.new_page(width=rect.width, height=rect.height)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    new_page.insert_image(rect, pixmap=fitz.Pixmap(buf.getvalue()))
    blackened.append(img)
if verified == 0:
    fail("invalid_input", "No pixels were redacted.")
out.set_metadata({"title": "", "author": "", "subject": "", "keywords": "", "creator": LABEL, "producer": LABEL, "creationDate": "D:19700101000000Z", "modDate": "D:19700101000000Z", "trapped": ""})
out.save(tmp, garbage=0, deflate=True)
out.close()
vdoc = fitz.open(tmp)
if len(vdoc) != n:
    fail("verification_failed", "Reconstructed document does not preserve page count.")
untouched = 0
for i in range(n):
    vp = vdoc.load_page(i)
    if vp.get_text().strip():
        fail("verification_failed", "Output unexpectedly contains a selectable text layer.")
    opix = vp.get_pixmap(matrix=fitz.Matrix(1, 1), alpha=False)
    src_img = blackened[i]
    if opix.width != src_img.width or opix.height != src_img.height:
        fail("verification_failed", "Serialized redaction output changed page geometry.")
    out_img = Image.frombytes("RGB", (opix.width, opix.height), opix.samples)
    reds = [r for r in regions if r["page"] == i + 1]
    opx = out_img.load()
    spx = src_img.load()
    for yy in range(opix.height):
        for xx in range(opix.width):
            inside = any(r["x"] <= xx < r["x"] + r["width"] and r["y"] <= yy < r["y"] + r["height"] for r in reds)
            if inside:
                if opx[xx, yy] != (0, 0, 0):
                    fail("verification_failed", "Redacted pixels are not opaque black in the serialized PDF.")
            else:
                a, b = spx[xx, yy], opx[xx, yy]
                if max(abs(a[0] - b[0]), abs(a[1] - b[1]), abs(a[2] - b[2])) > 1:
                    fail("verification_failed", "Output differs outside authorized raster-redaction rectangles.")
                untouched += 1
print(json.dumps({"ok": True, "verifiedPixels": verified, "verifiedUntouchedPixels": untouched, "verifiedPages": n, "sourceRenders": source_renders}))
"##;

fn pdf_openssl_candidates() -> Vec<String> {
    if cfg!(windows) {
        vec![
            "openssl.exe".to_string(),
            "C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe".to_string(),
        ]
    } else {
        vec!["openssl".to_string()]
    }
}

fn pdf_run_openssl(args: &[String]) -> PdfResult<()> {
    let mut last_error = String::new();
    for exe in pdf_openssl_candidates() {
        let spawned = hidden_command(&exe)
            .args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .spawn();
        match spawned {
            Err(e) => {
                last_error = e.to_string();
                continue;
            }
            Ok(mut child) => {
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
                loop {
                    match child.try_wait() {
                        Ok(Some(status)) => {
                            if status.success() {
                                return Ok(());
                            }
                            let output = child.wait_with_output().ok();
                            let err_text = output
                                .as_ref()
                                .map(|o| String::from_utf8_lossy(&o.stderr).into_owned())
                                .unwrap_or_default();
                            let tail: String = err_text.chars().rev().take(1500).collect::<String>().chars().rev().collect();
                            if tail.to_lowercase().contains("certificate revoked") {
                                return Err(pdf_fail(
                                    "certificate_revoked",
                                    "OpenSSL certificate/CRL verification reports a revoked signer."
                                        .to_string(),
                                ));
                            }
                            return Err(pdf_fail(
                                "invalid_signature",
                                format!(
                                    "CMS signature verification failed: {}",
                                    tail.chars().skip(tail.chars().count().saturating_sub(180)).collect::<String>()
                                ),
                            ));
                        }
                        Ok(None) => {
                            if std::time::Instant::now() >= deadline {
                                let _ = child.kill();
                                let _ = child.wait();
                                last_error = "openssl timed out".to_string();
                                break;
                            }
                            std::thread::sleep(std::time::Duration::from_millis(10));
                        }
                        Err(e) => {
                            last_error = e.to_string();
                            break;
                        }
                    }
                }
            }
        }
    }
    Err(pdf_fail(
        "verification_unavailable",
        format!(
            "OpenSSL executable is not available for independent CMS validation: {}",
            last_error.chars().take(120).collect::<String>()
        ),
    ))
}

struct PdfSignatureParts {
    ranges: [i64; 4],
    cms: Vec<u8>,
    signed_data: Vec<u8>,
}

fn pdf_extract_signature_parts(bytes: &[u8]) -> PdfResult<PdfSignatureParts> {
    let text = String::from_utf8_lossy(bytes).into_owned();
    let mut positions: Vec<usize> = Vec::new();
    let mut from = 0usize;
    while let Some(pos) = text[from..].find("/ByteRange") {
        positions.push(from + pos);
        from += pos + 10;
    }
    if positions.is_empty() {
        return Err(pdf_fail(
            "invalid_signature",
            "PDF has no cryptographic signature.".to_string(),
        ));
    }
    if positions.len() != 1 {
        return Err(pdf_fail(
            "unsupported_signature",
            "Only a single nonincremental CMS signature is supported.".to_string(),
        ));
    }
    let after = &text[positions[0] + 10..];
    let Some(bracket_open) = after.find('[') else {
        return Err(pdf_fail(
            "invalid_signature",
            "Invalid signature ByteRange values.".to_string(),
        ));
    };
    let Some(bracket_close_rel) = after[bracket_open..].find(']') else {
        return Err(pdf_fail(
            "invalid_signature",
            "Invalid signature ByteRange values.".to_string(),
        ));
    };
    let inside = &after[bracket_open + 1..bracket_open + bracket_close_rel];
    let nums: Vec<i64> = inside
        .split_whitespace()
        .filter_map(|t| t.parse::<i64>().ok())
        .collect();
    if nums.len() != 4 || nums.iter().any(|n| *n < 0) {
        return Err(pdf_fail(
            "invalid_signature",
            "Invalid signature ByteRange values.".to_string(),
        ));
    }
    let ranges: [i64; 4] = [nums[0], nums[1], nums[2], nums[3]];
    let (a, b, c, d) = (ranges[0], ranges[1], ranges[2], ranges[3]);
    let gap_start = a + b;
    let gap_end = c;
    if a != 0
        || gap_start >= gap_end
        || gap_end + d != bytes.len() as i64
        || b < 16
        || d < 16
    {
        return Err(pdf_fail(
            "invalid_signature",
            "ByteRange must cover the entire file except one signature payload.".to_string(),
        ));
    }
    let gap = &text[gap_start as usize..gap_end as usize];
    let hex_inner = gap
        .strip_prefix('<')
        .and_then(|g| g.strip_suffix('>'));
    let cms: Vec<u8> = match hex_inner {
        Some(hex) if hex.len() % 2 == 0 && hex.chars().all(|ch| ch.is_ascii_hexdigit()) => {
            let mut out: Vec<u8> = Vec::with_capacity(hex.len() / 2);
            let hb = hex.as_bytes();
            let mut ok = true;
            let mut i = 0;
            while i < hb.len() {
                let hi = (hb[i] as char).to_digit(16);
                let lo = (hb[i + 1] as char).to_digit(16);
                match (hi, lo) {
                    (Some(h), Some(l)) => out.push((h * 16 + l) as u8),
                    _ => {
                        ok = false;
                        break;
                    }
                }
                i += 2;
            }
            if ok {
                out
            } else {
                Vec::new()
            }
        }
        _ => Vec::new(),
    };
    if cms.len() < 100 || cms.len() > 65536 || cms.first() != Some(&0x30) {
        return Err(pdf_fail(
            "invalid_signature",
            "Invalid CMS DER container.".to_string(),
        ));
    }
    let mut signed_data: Vec<u8> = Vec::with_capacity((a + b + d) as usize);
    signed_data.extend_from_slice(&bytes[..(a + b) as usize]);
    signed_data.extend_from_slice(&bytes[c as usize..(c + d) as usize]);
    Ok(PdfSignatureParts {
        ranges,
        cms,
        signed_data,
    })
}

fn pdf_verified_operator_bundle(env_name: &str, label: &str) -> PdfResult<String> {
    let bundle = std::env::var(env_name).unwrap_or_default();
    if bundle.is_empty() || !Path::new(&bundle).is_absolute() {
        return Err(pdf_fail(
            "trust_store_missing",
            format!(
                "An operator-configured absolute {} path is required in {}.",
                label, env_name
            ),
        ));
    }
    let meta_ok = std::fs::symlink_metadata(&bundle)
        .map(|m| m.file_type().is_file() && !m.file_type().is_symlink() && m.len() >= 256 && m.len() <= 5 * 1024 * 1024)
        .unwrap_or(false);
    if !meta_ok {
        return Err(pdf_fail(
            "trust_store_invalid",
            format!(
                "An operator {} must be a regular PEM file smaller than 5 MB.",
                label
            ),
        ));
    }
    Ok(bundle)
}

fn pdf_verify_signature_bytes(
    bytes: &[u8],
    verify_trusted_chain: bool,
    verify_offline_crl: bool,
) -> PdfResult<Value> {
    let parts = pdf_extract_signature_parts(bytes)?;
    let temp_root = std::env::temp_dir();
    let temp_dir = temp_root.join(format!(
        "superagent-pdf-sign-{}-{}",
        std::process::id(),
        now_ms_i64()
    ));
    std::fs::create_dir_all(&temp_dir).map_err(|e| pdf_fail("invalid_signature", e.to_string()))?;
    let cleanup = |dir: &Path| {
        let _ = std::fs::remove_dir_all(dir);
    };
    let cms_path = temp_dir.join("signed.der");
    let content_path = temp_dir.join("document.bin");
    let verified_path = temp_dir.join("verified.bin");
    let result: PdfResult<Value> = (|| {
        std::fs::write(&cms_path, &parts.cms).map_err(|e| pdf_fail("invalid_signature", e.to_string()))?;
        std::fs::write(&content_path, &parts.signed_data)
            .map_err(|e| pdf_fail("invalid_signature", e.to_string()))?;
        pdf_run_openssl(&[
            "cms".to_string(),
            "-verify".to_string(),
            "-inform".to_string(),
            "DER".to_string(),
            "-binary".to_string(),
            "-noverify".to_string(),
            "-in".to_string(),
            cms_path.to_string_lossy().into_owned(),
            "-content".to_string(),
            content_path.to_string_lossy().into_owned(),
            "-out".to_string(),
            verified_path.to_string_lossy().into_owned(),
        ])?;
        let output = std::fs::read(&verified_path)
            .map_err(|e| pdf_fail("invalid_signature", e.to_string()))?;
        if output != parts.signed_data {
            return Err(pdf_fail(
                "invalid_signature",
                "OpenSSL verification returned different signed data.".to_string(),
            ));
        }
        let mut certificate_trusted = "not_checked".to_string();
        let mut certificate_revocation = "not_checked".to_string();
        if verify_trusted_chain || verify_offline_crl {
            let ca_bundle =
                pdf_verified_operator_bundle("SUPERAGENT_PDF_CA_BUNDLE", "trusted CA bundle")?;
            let chain_out = temp_dir.join("chain-checked.bin");
            match pdf_run_openssl(&[
                "cms".to_string(),
                "-verify".to_string(),
                "-inform".to_string(),
                "DER".to_string(),
                "-binary".to_string(),
                "-CAfile".to_string(),
                ca_bundle.clone(),
                "-in".to_string(),
                cms_path.to_string_lossy().into_owned(),
                "-content".to_string(),
                content_path.to_string_lossy().into_owned(),
                "-out".to_string(),
                chain_out.to_string_lossy().into_owned(),
            ]) {
                Ok(()) => {
                    let checked = std::fs::read(&chain_out)
                        .map_err(|e| pdf_fail("invalid_signature", e.to_string()))?;
                    if checked != parts.signed_data {
                        return Err(pdf_fail(
                            "invalid_signature",
                            "Certificate verification changed the signed message.".to_string(),
                        ));
                    }
                    certificate_trusted = "trusted_by_operator_store".to_string();
                }
                Err(e) => {
                    if e.code == "invalid_signature" {
                        certificate_trusted = "untrusted_or_unverifiable".to_string();
                    } else {
                        return Err(e);
                    }
                }
            }
        }
        if verify_offline_crl {
            let crl_file = pdf_verified_operator_bundle(
                "SUPERAGENT_PDF_CA_CRL_BUNDLE",
                "trusted CA+CRL bundle",
            )?;
            let content = std::fs::read_to_string(&crl_file).unwrap_or_default();
            if !content.contains("-----BEGIN CERTIFICATE-----")
                || !content.contains("-----BEGIN X509 CRL-----")
            {
                return Err(pdf_fail(
                    "trust_store_invalid",
                    "Offline CRL bundle must contain operator-approved PEM CA certificate and X509 CRL."
                        .to_string(),
                ));
            }
            let crl_out = temp_dir.join("crl-checked.bin");
            match pdf_run_openssl(&[
                "cms".to_string(),
                "-verify".to_string(),
                "-inform".to_string(),
                "DER".to_string(),
                "-binary".to_string(),
                "-CAfile".to_string(),
                crl_file.clone(),
                "-crl_check".to_string(),
                "-in".to_string(),
                cms_path.to_string_lossy().into_owned(),
                "-content".to_string(),
                content_path.to_string_lossy().into_owned(),
                "-out".to_string(),
                crl_out.to_string_lossy().into_owned(),
            ]) {
                Ok(()) => {
                    let checked = std::fs::read(&crl_out)
                        .map_err(|e| pdf_fail("invalid_signature", e.to_string()))?;
                    if checked != parts.signed_data {
                        return Err(pdf_fail(
                            "invalid_signature",
                            "Offline CRL verification altered signed content.".to_string(),
                        ));
                    }
                    certificate_revocation = "valid_by_operator_offline_crl".to_string();
                }
                Err(e) => {
                    if e.code == "certificate_revoked" {
                        certificate_revocation = "revoked".to_string();
                    } else if e.code == "invalid_signature" {
                        certificate_revocation = "indeterminate".to_string();
                    } else {
                        return Err(e);
                    }
                }
            }
        }
        let latin = String::from_utf8_lossy(bytes).into_owned();
        let cades = latin.contains("/ETSI.CAdES.detached");
        let warning = if certificate_revocation == "revoked" {
            "Certificate REVOKED by operator CRL: do not trust this signature, despite valid CMS content integrity."
        } else if certificate_revocation == "indeterminate" {
            "Offline CRL check was inconclusive (missing/expired/invalid chain or CRL). Do not claim trusted status."
        } else {
            "Cryptographic CMS integrity verified separately. CA and offline CRL statuses only when requested; OCSP, trusted TSA, PAdES B-B/B-T/B-LT/B-LTA and qualified legal status NOT certified."
        };
        Ok(serde_json::json!({
            "cryptographicSignatureValid": true,
            "signedByteLength": bytes.len(),
            "signatureAlgorithm": "detached CMS/PKCS#7",
            "byteRange": parts.ranges,
            "certificateTrusted": certificate_trusted,
            "certificateRevocation": certificate_revocation,
            "ocspStatus": "not_checked",
            "timestampAuthority": "not_checked",
            "padesProfile": "not_independently_validated",
            "padesStructuralIndicators": {
                "etsiCadesDetachedSubFilter": cades,
                "signedDocumentFullyCovered": true,
            },
            "warning": warning,
        }))
    })();
    cleanup(&temp_dir);
    result
}

fn pdf_hex_string_utf16(text: &str) -> String {
    let mut out = String::from("<FEFF");
    for u in text.encode_utf16() {
        out.push_str(&format!("{:04X}", u));
    }
    out.push('>');
    out
}

pub(crate) fn execute_pdf_verify_signature(req: &TurnRequest, args: &Value) -> (String, bool) {
    let result = (|| -> PdfResult<Value> {
        let root = pdf_root_dir(&req.workspace)?;
        let name = match args.get("inputPath") {
            Some(Value::String(s)) if !s.is_empty() => s.clone(),
            _ => {
                return Err(pdf_fail(
                    "invalid_input",
                    "inputPath must be a non-empty string.".to_string(),
                ))
            }
        };
        let (file, bytes, sha) = pdf_read_input(&name, &root)?;
        for field_name in ["verifyTrustedChain", "verifyOfflineCrl", "verifyIndependentPades"] {
            if let Some(v) = args.get(field_name) {
                if !v.is_null() && !v.is_boolean() {
                    return Err(pdf_fail(
                        "invalid_input",
                        format!("{} must be a boolean.", field_name),
                    ));
                }
            }
        }
        if args.get("verifyIndependentPades") == Some(&Value::Bool(true)) {
            return Err(pdf_fail(
                "unsupported_engine",
                "Independent pyHanko PAdES validation is not provisioned in the slice host; use the default CMS path (verifyIndependentPades=false)."
                    .to_string(),
            ));
        }
        let crl_requested = args.get("verifyOfflineCrl") == Some(&Value::Bool(true));
        let trust_requested = args.get("verifyTrustedChain") == Some(&Value::Bool(true)) || crl_requested;
        let report = pdf_verify_signature_bytes(&bytes, trust_requested, crl_requested)?;
        let status = if (trust_requested
            && report.get("certificateTrusted").and_then(|v| v.as_str())
                != Some("trusted_by_operator_store"))
            || (crl_requested
                && report.get("certificateRevocation").and_then(|v| v.as_str())
                    != Some("valid_by_operator_offline_crl"))
        {
            "partial"
        } else {
            "verified"
        };
        let mut out = serde_json::Map::new();
        out.insert("status".to_string(), Value::String(status.to_string()));
        out.insert("path".to_string(), Value::String(file));
        out.insert("inputSha256".to_string(), Value::String(sha));
        if let Value::Object(map) = report {
            for (k, v) in map {
                out.insert(k, v);
            }
        }
        Ok(Value::Object(out))
    })();
    pdf_wrap_result(result)
}

pub(crate) fn execute_pdf_sign(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let output_name = team_arg_string(args, "outputPath");
    if !output_name.trim().is_empty() {
        let resolved_out = resolve_against_workspace(&req.workspace, &output_name);
        if file_policy(req, std::slice::from_ref(&resolved_out), true) == Policy::Prompt
            && !ask_permission(req, tc, args, description, false)
        {
            return ("Permission denied by user".to_string(), true);
        }
    }
    let result = (|| -> PdfResult<Value> {
        if args.get("confirmSign") != Some(&Value::Bool(true)) {
            return Err(pdf_fail(
                "confirmation_required",
                "Explicit confirmSign=true is required before cryptographic signing.".to_string(),
            ));
        }
        let root = pdf_root_dir(&req.workspace)?;
        let name = match args.get("inputPath") {
            Some(Value::String(s)) if !s.trim().is_empty() => s.clone(),
            _ => {
                return Err(pdf_fail(
                    "invalid_input",
                    "inputPath must be a non-empty string.".to_string(),
                ))
            }
        };
        let (file, source_bytes, sha) = pdf_read_input(&name, &root)?;
        if pdf_is_signed(&source_bytes) {
            return Err(pdf_fail(
                "already_signed",
                "Existing signatures cannot be modified or replaced.".to_string(),
            ));
        }
        let expected = match args.get("expectedInputSha256") {
            Some(Value::String(s)) if !s.trim().is_empty() => s.clone(),
            _ => {
                return Err(pdf_fail(
                    "invalid_input",
                    "expectedInputSha256 must be a non-empty string.".to_string(),
                ))
            }
        };
        if expected.to_lowercase() != sha {
            return Err(pdf_fail(
                "hash_mismatch",
                "Source hash changed or does not match expectedInputSha256.".to_string(),
            ));
        }
        let output_name_req = match args.get("outputPath") {
            Some(Value::String(s)) if !s.trim().is_empty() => s.clone(),
            _ => {
                return Err(pdf_fail(
                    "invalid_input",
                    "outputPath must be a non-empty string.".to_string(),
                ))
            }
        };
        let output = pdf_output_path(&output_name_req, &root)?;
        if normalize_cmp_path(&output) == normalize_cmp_path(&file) {
            return Err(pdf_fail(
                "path_denied",
                "Signed PDF must be published to a new path.".to_string(),
            ));
        }
        let cert_name = match args.get("certificatePath") {
            Some(Value::String(s)) if !s.trim().is_empty() => s.clone(),
            _ => {
                return Err(pdf_fail(
                    "invalid_input",
                    "certificatePath must be a non-empty string.".to_string(),
                ))
            }
        };
        let cert_path = pdf_input_path(&cert_name, &root)?;
        let cert_lower = cert_path.to_lowercase();
        if !(cert_lower.ends_with(".p12") || cert_lower.ends_with(".pfx")) {
            return Err(pdf_fail(
                "invalid_input",
                "Certificate file must be a PKCS#12 .p12/.pfx bundle.".to_string(),
            ));
        }
        let cert_bytes = std::fs::read(&cert_path)
            .map_err(|e| pdf_fail("invalid_input", e.to_string()))?;
        if cert_bytes.len() < 256 || cert_bytes.len() > 2 * 1024 * 1024 {
            return Err(pdf_fail(
                "invalid_input",
                "Invalid or oversized PKCS#12 bundle.".to_string(),
            ));
        }
        let env_name_owned: String = match args.get("passwordEnv") {
            None | Some(Value::Null) => "SUPERAGENT_PDF_P12_PASSWORD".to_string(),
            Some(Value::String(s)) if !s.trim().is_empty() => s.clone(),
            _ => {
                return Err(pdf_fail(
                    "invalid_input",
                    "passwordEnv must be a non-empty string.".to_string(),
                ))
            }
        };
        if env_name_owned != "SUPERAGENT_PDF_P12_PASSWORD" {
            return Err(pdf_fail(
                "secret_policy",
                "Only the dedicated signing password environment variable is allowed.".to_string(),
            ));
        }
        let _password = match std::env::var(&env_name_owned) {
            Ok(p) => p,
            Err(_) => {
                return Err(pdf_fail(
                    "password_missing",
                    "Protected signing password is not configured in host environment.".to_string(),
                ))
            }
        };
        let bounded = |key: &str, fallback: &str| -> PdfResult<String> {
            match args.get(key) {
                None | Some(Value::Null) => Ok(fallback.to_string()),
                Some(Value::String(s)) => {
                    if s.trim().is_empty() {
                        Err(pdf_fail(
                            "invalid_input",
                            format!("{} must be a non-empty string.", key),
                        ))
                    } else if s.chars().count() > 250 {
                        Err(pdf_fail(
                            "invalid_input",
                            format!("{} is too long.", key),
                        ))
                    } else {
                        Ok(s.clone())
                    }
                }
                _ => Err(pdf_fail(
                    "invalid_input",
                    format!("{} must be a non-empty string.", key),
                )),
            }
        };
        let reason = bounded("reason", "Document approval")?;
        let signer_name = bounded("signerName", "Authorized signer")?;
        let location = bounded("location", "Local")?;
        if let Some(expected_cert) = args
            .get("expectedCertificateSha256")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            use sha2::{Digest, Sha256};
            let digest = Sha256::digest(&cert_bytes);
            let cert_hash: String = digest.iter().map(|b| format!("{b:02x}")).collect();
            if cert_hash != expected_cert.to_lowercase() {
                return Err(pdf_fail(
                    "certificate_hash_mismatch",
                    "Certificate bundle SHA-256 changed.".to_string(),
                ));
            }
        }
        let doc = pdf_doc_load(&source_bytes)?;
        let Some(catalog_ref) = doc.catalog_ref else {
            return Err(pdf_fail("invalid_pdf", "Could not open PDF: missing catalog.".to_string()));
        };
        let first_page = doc.pages.first().cloned();
        let max_obj = doc.objs.iter().map(|o| o.num).max().unwrap_or(0);
        let sig_num = max_obj + 1;
        let widget_num = max_obj + 2;
        let acroform_num = max_obj + 3;
        let now = now_ms_i64();
        let sign_date = {
            let secs = now / 1000;
            let days = secs.div_euclid(86400);
            let tod = secs.rem_euclid(86400);
            let (hh, mm, ss) = (tod / 3600, (tod % 3600) / 60, tod % 60);
            let z = days + 719468;
            let era = if z >= 0 { z } else { z - 146096 } / 146097;
            let doe = z - era * 146097;
            let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
            let y = yoe + era * 400;
            let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
            let mp = (5 * doy + 2) / 153;
            let d = doy - (153 * mp + 2) / 5 + 1;
            let m = if mp < 10 { mp + 3 } else { mp - 9 };
            let year = if m <= 2 { y + 1 } else { y };
            format!("D:{:04}{:02}{:02}{:02}{:02}{:02}Z", year, m, d, hh, mm, ss)
        };
        let contents_hex_len = 8192 * 2;
        let sig_obj = format!(
            "{num} 0 obj\n<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /ETSI.CAdES.detached /ByteRange [0 0000000000 0000000000 0000000000] /Contents <{zeros}> /M ({date}) /Reason {reason_hex} /Name {name_hex} /Location {loc_hex} >>\nendobj\n",
            num = sig_num,
            zeros = "0".repeat(contents_hex_len),
            date = sign_date,
            reason_hex = pdf_hex_string_utf16(&reason),
            name_hex = pdf_hex_string_utf16(&signer_name),
            loc_hex = pdf_hex_string_utf16(&location),
        );
        let widget_obj = match &first_page {
            Some(pg) => format!(
                "{num} 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /Rect [0 0 0 0] /V {sig} 0 R /F 4 /P {page} {pgen} R >>\nendobj\n",
                num = widget_num,
                sig = sig_num,
                page = pg.num,
                pgen = pg.gen,
            ),
            None => format!(
                "{num} 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /Rect [0 0 0 0] /V {sig} 0 R /F 4 >>\nendobj\n",
                num = widget_num,
                sig = sig_num,
            ),
        };
        let acroform_obj = format!(
            "{num} 0 obj\n<< /Fields [{widget} 0 R] /SigFlags 3 >>\nendobj\n",
            num = acroform_num,
            widget = widget_num,
        );
        let prev_xref: i64 = {
            let text = String::from_utf8_lossy(&source_bytes).into_owned();
            match text.rfind("startxref") {
                Some(pos) => text[pos + 9..]
                    .trim_start()
                    .split_whitespace()
                    .next()
                    .and_then(|t| t.parse::<i64>().ok())
                    .unwrap_or(0),
                None => 0,
            }
        };
        let mut appended: Vec<u8> = Vec::new();
        let base_len = source_bytes.len();
        if !source_bytes.ends_with(b"\n") {
            appended.push(b'\n');
        }
        let obj1_off = base_len + appended.len();
        appended.extend_from_slice(sig_obj.as_bytes());
        let obj2_off = base_len + appended.len();
        appended.extend_from_slice(widget_obj.as_bytes());
        let obj3_off = base_len + appended.len();
        appended.extend_from_slice(acroform_obj.as_bytes());
        let xref_off = base_len + appended.len();
        let info_part = match doc.info_ref {
            Some((n, g)) => format!(" /Info {} {} R", n, g),
            None => String::new(),
        };
        let xref_text = format!(
            "xref\n{} 1\n{:010} 00000 n \n{} 1\n{:010} 00000 n \n{} 1\n{:010} 00000 n \ntrailer\n<< /Size {} /Root {} {} R{} /Prev {} >>\nstartxref\n{}\n%%EOF\n",
            sig_num,
            obj1_off,
            widget_num,
            obj2_off,
            acroform_num,
            obj3_off,
            acroform_num + 1,
            catalog_ref.0,
            catalog_ref.1,
            info_part,
            prev_xref,
            xref_off
        );
        appended.extend_from_slice(xref_text.as_bytes());
        let mut placeholder_doc: Vec<u8> = source_bytes.clone();
        placeholder_doc.extend_from_slice(&appended);
        let contents_start = placeholder_doc
            .windows(11)
            .position(|w| w == b"/Contents <")
            .map(|p| p + 11)
            .ok_or_else(|| pdf_fail("signing_failed", "PKCS#12 signing failed. Validate the bundle, secret, and key algorithm. No output published.".to_string()))?;
        let contents_end = contents_start + contents_hex_len + 1; // after '>'
        let total_len = placeholder_doc.len() as i64;
        let range_b = (contents_start - 1) as i64;
        let range_c = contents_end as i64;
        let range_d = total_len - range_c;
        // Finalize ByteRange BEFORE signing (signed data covers its digits;
        // only the /Contents gap is excluded), like @signpdf's placeholder.
        {
            let range_text = format!(
                "/ByteRange [0 {:010} {:010} {:010}]",
                range_b, range_c, range_d
            );
            let placeholder_range = "/ByteRange [0 0000000000 0000000000 0000000000]";
            if let Some(pos) = placeholder_doc
                .windows(placeholder_range.len())
                .position(|w| w == placeholder_range.as_bytes())
            {
                placeholder_doc[pos..pos + range_text.len()]
                    .copy_from_slice(range_text.as_bytes());
            }
        }
        let signed_data: Vec<u8> = {
            let mut v = Vec::with_capacity(placeholder_doc.len() - (range_c - range_b) as usize);
            v.extend_from_slice(&placeholder_doc[..range_b as usize]);
            v.extend_from_slice(&placeholder_doc[range_c as usize..]);
            v
        };
        // CMS-sign via openssl with cert/key extracted from the p12.
        let temp_root = std::env::temp_dir();
        let temp_dir = temp_root.join(format!(
            "superagent-pdf-sign-{}-{}",
            std::process::id(),
            now
        ));
        let _ = std::fs::create_dir_all(&temp_dir);
        let bundle_path = temp_dir.join("bundle.pem");
        let cert_path_tmp = temp_dir.join("cert.pem");
        let key_path_tmp = temp_dir.join("key.pem");
        let data_path = temp_dir.join("document.bin");
        let cms_path = temp_dir.join("cms.der");
        let signing_failed = |detail: &str| -> PdfFail {
            let _ = detail;
            pdf_fail(
                "signing_failed",
                "PKCS#12 signing failed. Validate the bundle, secret, and key algorithm. No output published."
                    .to_string(),
            )
        };
        let run_sign_step = |args: &[String]| -> PdfResult<()> {
            match pdf_run_openssl(args) {
                Ok(()) => Ok(()),
                Err(_) => Err(signing_failed("")),
            }
        };
        let sign_result: PdfResult<Vec<u8>> = (|| {
            run_sign_step(&[
                "pkcs12".to_string(),
                "-in".to_string(),
                cert_path.clone(),
                "-passin".to_string(),
                format!("env:{env_name_owned}"),
                "-nodes".to_string(),
                "-out".to_string(),
                bundle_path.to_string_lossy().into_owned(),
            ])?;
            run_sign_step(&[
                "pkcs12".to_string(),
                "-in".to_string(),
                cert_path.clone(),
                "-passin".to_string(),
                format!("env:{env_name_owned}"),
                "-clcerts".to_string(),
                "-nokeys".to_string(),
                "-out".to_string(),
                cert_path_tmp.to_string_lossy().into_owned(),
            ])?;
            run_sign_step(&[
                "pkcs12".to_string(),
                "-in".to_string(),
                cert_path.clone(),
                "-passin".to_string(),
                format!("env:{env_name_owned}"),
                "-nocerts".to_string(),
                "-nodes".to_string(),
                "-out".to_string(),
                key_path_tmp.to_string_lossy().into_owned(),
            ])?;
            std::fs::write(&data_path, &signed_data)
                .map_err(|_| signing_failed(""))?;
            run_sign_step(&[
                "cms".to_string(),
                "-sign".to_string(),
                "-binary".to_string(),
                "-in".to_string(),
                data_path.to_string_lossy().into_owned(),
                "-outform".to_string(),
                "DER".to_string(),
                "-out".to_string(),
                cms_path.to_string_lossy().into_owned(),
                "-signer".to_string(),
                cert_path_tmp.to_string_lossy().into_owned(),
                "-inkey".to_string(),
                key_path_tmp.to_string_lossy().into_owned(),
                "-md".to_string(),
                "sha256".to_string(),
            ])?;
            std::fs::read(&cms_path).map_err(|_| signing_failed(""))
        })();
        let cms_bytes = match sign_result {
            Ok(b) => b,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&temp_dir);
                return Err(e);
            }
        };
        let _ = std::fs::remove_dir_all(&temp_dir);
        if cms_bytes.len() > 8192 {
            return Err(signing_failed(""));
        }
        let mut signed_doc = placeholder_doc.clone();
        let cms_hex: String = cms_bytes.iter().map(|b| format!("{:02x}", b)).collect();
        let padded_hex = format!(
            "{}{}",
            cms_hex,
            "0".repeat(contents_hex_len - cms_hex.len())
        );
        signed_doc[contents_start..contents_start + contents_hex_len]
            .copy_from_slice(padded_hex.as_bytes());
        let range_text = format!(
            "/ByteRange [0 {:010} {:010} {:010}]",
            range_b, range_c, range_d
        );
        let placeholder_range = "/ByteRange [0 0000000000 0000000000 0000000000]";
        if let Some(pos) = signed_doc
            .windows(placeholder_range.len())
            .position(|w| w == placeholder_range.as_bytes())
        {
            signed_doc[pos..pos + range_text.len()].copy_from_slice(range_text.as_bytes());
        }
        let _parsed = pdf_doc_load(&signed_doc)?;
        let report = pdf_verify_signature_bytes(&signed_doc, false, false)?;
        let current_sha = {
            use sha2::{Digest, Sha256};
            match std::fs::read(&file) {
                Ok(b) => {
                    let d = Sha256::digest(&b);
                    d.iter().map(|x| format!("{x:02x}")).collect::<String>()
                }
                Err(_) => String::new(),
            }
        };
        if current_sha != sha {
            return Err(pdf_fail(
                "hash_mismatch",
                "Source changed while signing; output not published.".to_string(),
            ));
        }
        let output_sha = {
            use sha2::{Digest, Sha256};
            let d = Sha256::digest(&signed_doc);
            d.iter().map(|x| format!("{x:02x}")).collect::<String>()
        };
        std::fs::write(&output, &signed_doc)
            .map_err(|e| pdf_fail("signing_failed", e.to_string()))?;
        let mut out = serde_json::Map::new();
        out.insert("status".to_string(), Value::String("verified".to_string()));
        out.insert("inputSha256".to_string(), Value::String(sha));
        out.insert("outputSha256".to_string(), Value::String(output_sha));
        out.insert("outputPath".to_string(), Value::String(output));
        if let Value::Object(map) = report {
            for (k, v) in map {
                out.insert(k, v);
            }
        }
        out.insert("signatureCount".to_string(), Value::Number(1.into()));
        Ok(Value::Object(out))
    })();
    pdf_wrap_result(result)
}

pub(crate) fn resolve_bundled_script(file_name: &str) -> Option<String> {
    if let Ok(dir) = std::env::var("SUPERAGENT_BUNDLED_SCRIPTS_DIR") {
        if !dir.trim().is_empty() {
            let cand = Path::new(&dir).join(file_name);
            if cand.is_file() {
                return Some(cand.to_string_lossy().into_owned());
            }
        }
    }
    let mut starts: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            starts.push(dir.to_path_buf());
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        starts.push(cwd);
    }
    for start in starts {
        let mut dir = start;
        for _ in 0..7 {
            let cand = dir.join("scripts").join(file_name);
            if cand.is_file() {
                return Some(cand.to_string_lossy().into_owned());
            }
            if !dir.pop() {
                break;
            }
        }
    }
    None
}

pub(crate) fn resolve_bundled_script_dir(file_name: &str) -> Option<String> {
    resolve_bundled_script(file_name).and_then(|p| {
        Path::new(&p)
            .parent()
            .map(|d| d.to_string_lossy().replace('\\', "/"))
    })
}

#[allow(dead_code)]
struct StdinJsonOutput {
    stdout: String,
    stderr_tail: String,
}

fn run_stdin_json(
    exe: &str,
    script: Option<&str>,
    extra_args: &[String],
    input_json: &str,
    timeout_ms: u64,
    stdout_cap: usize,
    limit_threads: bool,
) -> Result<StdinJsonOutput, String> {
    let mut cmd = hidden_command(exe);
    if let Some(s) = script {
        cmd.arg(s);
    }
    cmd.args(extra_args);
    cmd.stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    if limit_threads {
        cmd.env("OMP_NUM_THREADS", "4")
            .env("OPENBLAS_NUM_THREADS", "4")
            .env("MKL_NUM_THREADS", "4")
            .env("VECLIB_MAXIMUM_THREADS", "4");
    }
    let mut child = cmd.spawn().map_err(|e| format!("spawn:{e}"))?;
    let input_owned = input_json.to_string();
    let mut stdin_handle = child.stdin.take();
    let writer = std::thread::spawn(move || {
        if let Some(mut si) = stdin_handle.take() {
            let _ = si.write_all(input_owned.as_bytes());
        }
    });
    let overflow = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let out_buf = std::sync::Arc::new(Mutex::new(Vec::<u8>::new()));
    let mut stdout_handle = child.stdout.take();
    let reader = {
        let buf = out_buf.clone();
        let over = overflow.clone();
        std::thread::spawn(move || {
            if let Some(mut so) = stdout_handle.take() {
                let mut chunk = [0u8; 8192];
                loop {
                    match so.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let mut guard = buf.lock().unwrap();
                            if guard.len() + n > stdout_cap {
                                over.store(true, std::sync::atomic::Ordering::SeqCst);
                            }
                            if guard.len() <= stdout_cap {
                                guard.extend_from_slice(&chunk[..n]);
                            }
                        }
                    }
                }
            }
        })
    };
    let err_buf = std::sync::Arc::new(Mutex::new(Vec::<u8>::new()));
    let mut stderr_handle = child.stderr.take();
    let err_reader = {
        let buf = err_buf.clone();
        std::thread::spawn(move || {
            if let Some(mut se) = stderr_handle.take() {
                let mut chunk = [0u8; 8192];
                loop {
                    match se.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let mut guard = buf.lock().unwrap();
                            if guard.len() < 65536 {
                                guard.extend_from_slice(&chunk[..n]);
                            }
                        }
                    }
                }
            }
        })
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    let status_result: Result<std::process::ExitStatus, String> = loop {
        if overflow.load(std::sync::atomic::Ordering::SeqCst) {
            let _ = child.kill();
            break Err("overflow".to_string());
        }
        match child.try_wait() {
            Ok(Some(s)) => break Ok(s),
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    break Err("timeout".to_string());
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(e) => break Err(format!("wait:{e}")),
        }
    };
    let _ = child.wait();
    let _ = writer.join();
    let _ = reader.join();
    let _ = err_reader.join();
    match status_result {
        Err(kind) => Err(kind),
        Ok(status) => {
            let stdout = String::from_utf8_lossy(&out_buf.lock().unwrap()).into_owned();
            let stderr_all = String::from_utf8_lossy(&err_buf.lock().unwrap()).into_owned();
            let tail: String = stderr_all
                .chars()
                .rev()
                .take(1000)
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            if status.success() {
                Ok(StdinJsonOutput {
                    stdout,
                    stderr_tail: tail,
                })
            } else {
                Err(format!(
                    "exit:{}:{}",
                    status.code().unwrap_or(-1),
                    tail
                ))
            }
        }
    }
}

const PDF_TAIL_PY_HELPER: &str = r##"import fitz, json, math, sys

mode = sys.argv[1]

def emit(obj):
    print(json.dumps(obj))
    sys.exit(0)

if mode == "render":
    inp, pages_csv, scale_s, outdir = sys.argv[2:6]
    scale = float(scale_s)
    doc = fitz.open(inp)
    out = []
    for p in [int(x) for x in pages_csv.split(",") if x]:
        page = doc.load_page(p - 1)
        pix = page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)
        target = outdir + "/page-" + str(p) + ".png"
        pix.save(target)
        out.append({"page": p, "width": pix.width, "height": pix.height, "path": target})
    emit({"ok": True, "images": out})
elif mode == "insert":
    inp, outp, manifest_path = sys.argv[2:5]
    with open(manifest_path, encoding="utf-8") as fh:
        manifest = json.load(fh)
    doc = fitz.open(inp)
    unicode_font = None
    fontfile = manifest.get("unicodeFontfile")
    if fontfile:
        try:
            unicode_font = fitz.Font(fontfile=fontfile)
        except Exception:
            emit({"ok": False, "code": "ocr_font_invalid", "message": "Unicode font cannot be parsed safely."})
    for page_entry in manifest["pages"]:
        page = doc.load_page(page_entry["page"] - 1)
        page_h = page.rect.height
        for line in page_entry["lines"]:
            text = line["text"]
            size = min(80.0, max(1.0, line["boxH"] * 0.9))
            if line.get("unicode"):
                if unicode_font is None:
                    emit({"ok": False, "code": "ocr_font_invalid", "message": "Unicode font verifier has not been initialized."})
                for ch in text:
                    if not unicode_font.has_glyph(ord(ch)):
                        emit({"ok": False, "code": "unsupported_unicode", "message": "OCR text contains unsupported font glyphs."})
                w = unicode_font.text_length(text, fontsize=size)
                if not (w > 0):
                    emit({"ok": False, "code": "unsupported_unicode", "message": "OCR text has invalid embedded-font geometry."})
                if w > line["boxW"]:
                    size = max(0.5, min(size, size * line["boxW"] / w))
                page.insert_text(fitz.Point(line["x"], page_h - line["y"]), text, fontsize=size, fontname="slice-noto", fontfile=fontfile, render_mode=3)
            else:
                w = fitz.get_text_length(text, fontname="helv", fontsize=size)
                if not (w > 0):
                    emit({"ok": False, "code": "unsupported_unicode", "message": "OCR text has invalid embedded-font geometry."})
                if w > line["boxW"]:
                    size = max(0.5, min(size, size * line["boxW"] / w))
                page.insert_text(fitz.Point(line["x"], page_h - line["y"]), text, fontsize=size, fontname="helv", render_mode=3)
    doc.save(outp, garbage=0, deflate=True)
    emit({"ok": True})
elif mode == "parity":
    a_path, b_path, pages_csv, bounds_json = sys.argv[2:6]
    bounds = json.loads(bounds_json)
    da = fitz.open(a_path)
    db = fitz.open(b_path)
    for p in [int(x) for x in pages_csv.split(",") if x]:
        pa = da.load_page(p - 1)
        pb = db.load_page(p - 1)
        xa = pa.get_pixmap(matrix=fitz.Matrix(1, 1), alpha=False)
        xb = pb.get_pixmap(matrix=fitz.Matrix(1, 1), alpha=False)
        if xa.width != xb.width or xa.height != xb.height or xa.width * xa.height > 12000000:
            emit({"ok": False, "reason": "dimensions"})
        sa = xa.samples
        sb = xb.samples
        n = xa.n
        if bounds is None:
            for i in range(len(sa)):
                if abs(sa[i] - sb[i]) > 1:
                    emit({"ok": False, "reason": "pixels"})
        else:
            left = math.floor(bounds[0]) - 2
            right = math.ceil(bounds[2]) + 2
            top = math.floor(xa.height - bounds[3]) - 2
            bottom = math.ceil(xa.height - bounds[1]) + 2
            for yy in range(xa.height):
                for xx in range(xa.width):
                    if left <= xx <= right and top <= yy <= bottom:
                        continue
                    i = (yy * xa.width + xx) * n
                    for c in range(n):
                        if abs(sa[i + c] - sb[i + c]) > 2:
                            emit({"ok": False, "reason": "pixels"})
    emit({"ok": True})
else:
    emit({"ok": False, "reason": "unknown_mode"})
"##;

fn pdf_tail_stage_dir(tag: &str) -> PdfResult<PathBuf> {
    let dir = std::env::temp_dir().join(format!(
        "superagent-pdf{}-{}-{}",
        tag,
        std::process::id(),
        now_ms_i64()
    ));
    std::fs::create_dir_all(&dir).map_err(|e| pdf_fail("verification_failed", e.to_string()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    std::fs::write(dir.join("pdf_tail_helper.py"), PDF_TAIL_PY_HELPER)
        .map_err(|e| pdf_fail("verification_failed", e.to_string()))?;
    Ok(dir)
}

fn pdf_run_tail_helper(
    stage_dir: &Path,
    mode_args: &[String],
) -> PdfResult<Value> {
    let script = stage_dir.join("pdf_tail_helper.py");
    let out = hidden_command("python")
        .arg(&script)
        .args(mode_args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .output()
        .map_err(|e| pdf_fail("verification_failed", format!("python+pymupdf unavailable: {e}")))?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    let parsed: Value = serde_json::from_str::<Value>(stdout.trim()).map_err(|_| {
        pdf_fail(
            "verification_failed",
            "PDF helper returned an invalid response.".to_string(),
        )
    })?;
    if parsed.get("ok") != Some(&Value::Bool(true)) {
        return Err(pdf_fail(
            "verification_failed",
            "PDF helper reported failure.".to_string(),
        ));
    }
    Ok(parsed)
}

fn python_can_import_pikepdf(py: &str) -> bool {
    hidden_command(py)
        .args(["-c", "import pikepdf"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// First configured Python candidate that can actually import pikepdf.
/// Existence alone is not enough: a stale venv trampoline (target
/// interpreter gone) previously got selected and failed every vector op
/// with an opaque backend-exit error.
pub(crate) fn pdf_vector_python() -> Option<String> {
    pdf_vector_py_candidates()
        .into_iter()
        .find(|p| Path::new(p).is_file() && python_can_import_pikepdf(p))
}

fn pdf_vector_py_candidates() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Ok(v) = std::env::var("SUPERAGENT_PDF_PYTHON_BIN") {
        if !v.trim().is_empty() {
            out.push(v);
        }
    }
    let venv = if cfg!(windows) {
        home_dir().join(".superagent-r/venvs/pdf-advanced/Scripts/python.exe")
    } else {
        home_dir().join(".superagent-r/venvs/pdf-advanced/bin/python")
    };
    out.push(venv.to_string_lossy().replace('\\', "/"));
    out
}

fn pdf_vector_allowable_unicode(text: &str) -> bool {
    let count = text.chars().count();
    if count < 1 || count > 200 {
        return false;
    }
    for ch in text.chars() {
        let cp = ch as u32;
        let in_range = (0x20..=0x24f).contains(&cp)
            || matches!(cp, 0x2013 | 0x2014 | 0x2018 | 0x2019 | 0x201c | 0x201d | 0x2026);
        if !in_range {
            return false;
        }
        let combining = (0x300..=0x36f).contains(&cp)
            || (0x1ab0..=0x1aff).contains(&cp)
            || (0x1dc0..=0x1dff).contains(&cp)
            || (0x20d0..=0x20ff).contains(&cp)
            || (0xfe20..=0xfe2f).contains(&cp);
        if combining {
            return false;
        }
    }
    true
}

fn pdf_vector_ascii_ok(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= 200
        && text.bytes().all(|b| (0x20..=0x7e).contains(&b))
}

fn pdf_normalize_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn execute_pdf_edit_vector_exact(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let output_name = team_arg_string(args, "outputPath");
    if !output_name.trim().is_empty() {
        let resolved_out = resolve_against_workspace(&req.workspace, &output_name);
        if file_policy(req, std::slice::from_ref(&resolved_out), true) == Policy::Prompt
            && !ask_permission(req, tc, args, description, false)
        {
            return ("Permission denied by user".to_string(), true);
        }
    }
    let result = (|| -> PdfResult<Value> {
        let mode = match args.get("mode") {
            Some(Value::String(s)) => s.clone(),
            _ => String::new(),
        };
        if mode != "replace_exact" && mode != "redact_exact" {
            return Err(pdf_fail(
                "invalid_input",
                "Mode must be replace_exact or redact_exact.".to_string(),
            ));
        }
        if mode == "redact_exact" && args.get("confirmRedact") != Some(&Value::Bool(true)) {
            return Err(pdf_fail(
                "confirmation_required",
                "Exact vector redaction irreversibly removes text; confirmRedact=true required."
                    .to_string(),
            ));
        }
        let font_policy = match args.get("fontPolicy") {
            None | Some(Value::Null) => "standard14".to_string(),
            Some(Value::String(s)) => s.clone(),
            _ => String::new(),
        };
        if font_policy != "standard14" && font_policy != "embedded_subset" {
            return Err(pdf_fail(
                "invalid_input",
                "fontPolicy must be standard14 or embedded_subset.".to_string(),
            ));
        }
        let mut fit_bounds: Option<[f64; 4]> = None;
        if let Some(fb) = args.get("fitBounds") {
            if !fb.is_null() {
                if mode != "replace_exact" || font_policy != "embedded_subset" || !fb.is_object() {
                    return Err(pdf_fail(
                        "invalid_input",
                        "fitBounds is only supported for embedded-subset text replacement."
                            .to_string(),
                    ));
                }
                let obj = fb.as_object().unwrap();
                let mut keys: Vec<&String> = obj.keys().collect();
                keys.sort();
                let key_names: Vec<&str> = keys.iter().map(|k| k.as_str()).collect();
                if key_names != ["x0", "x1", "y0", "y1"] {
                    return Err(pdf_fail(
                        "invalid_input",
                        "fitBounds requires exactly x0,y0,x1,y1.".to_string(),
                    ));
                }
                let vals: Vec<f64> = ["x0", "y0", "x1", "y1"]
                    .iter()
                    .map(|k| obj.get(*k).and_then(|v| v.as_f64()))
                    .collect::<Option<Vec<_>>>()
                    .ok_or_else(|| {
                        pdf_fail(
                            "invalid_input",
                            "fitBounds values must be finite numbers.".to_string(),
                        )
                    })?;
                if vals.iter().any(|v| !v.is_finite()) {
                    return Err(pdf_fail(
                        "invalid_input",
                        "fitBounds values must be finite numbers.".to_string(),
                    ));
                }
                let (x0, y0, x1, y1) = (vals[0], vals[1], vals[2], vals[3]);
                if !(x1 > x0
                    && y1 > y0
                    && x1 - x0 >= 10.0
                    && x1 - x0 <= 450.0
                    && y1 - y0 >= 6.0
                    && y1 - y0 <= 120.0)
                {
                    return Err(pdf_fail(
                        "invalid_input",
                        "fitBounds must define a bounded visible page region.".to_string(),
                    ));
                }
                fit_bounds = Some([x0, y0, x1, y1]);
            }
        }
        if font_policy == "embedded_subset" && mode == "redact_exact" {
            return Err(pdf_fail(
                "unsupported_content",
                "Embedded Unicode redaction requires a separate, forensically verified workflow."
                    .to_string(),
            ));
        }
        let target_opt = args.get("targetText").and_then(|v| v.as_str());
        let replacement_opt = args.get("replacementText").and_then(|v| v.as_str());
        let text_ok = if font_policy == "standard14" {
            match target_opt {
                Some(t) if pdf_vector_ascii_ok(t) => {
                    mode != "replace_exact"
                        || replacement_opt.map(pdf_vector_ascii_ok).unwrap_or(false)
                }
                _ => false,
            }
        } else {
            match target_opt {
                Some(t) if pdf_vector_allowable_unicode(t) => {
                    mode != "replace_exact"
                        || replacement_opt
                            .map(pdf_vector_allowable_unicode)
                            .unwrap_or(false)
                }
                _ => false,
            }
        };
        if !text_ok {
            return Err(pdf_fail(
                "unsupported_unicode",
                "Exact vector edit requires supported original glyphs and explicit font policy."
                    .to_string(),
            ));
        }
        let target_text = target_opt.unwrap().to_string();
        let page_v = args.get("page").and_then(|v| v.as_f64());
        let page_num: i64 = match page_v {
            Some(f) if f.fract() == 0.0 && (1.0..=500.0).contains(&f) => f as i64,
            _ => {
                return Err(pdf_fail(
                    "invalid_input",
                    "page must be an integer between 1 and 500.".to_string(),
                ))
            }
        };
        let root = pdf_root_dir(&req.workspace)?;
        let (file, _bytes, sha) = pdf_read_input(&team_arg_string(args, "inputPath"), &root)?;
        if pdf_is_signed(&_bytes) {
            return Err(pdf_fail(
                "signed_document",
                "Modifying a signed PDF is prohibited.".to_string(),
            ));
        }
        let expected = args
            .get("expectedInputSha256")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_lowercase();
        if expected != sha {
            return Err(pdf_fail(
                "hash_mismatch",
                "A verified expectedInputSha256 from pdf_inspect is required.".to_string(),
            ));
        }
        let output = pdf_output_path(&team_arg_string(args, "outputPath"), &root)?;
        if normalize_cmp_path(&output) == normalize_cmp_path(&file) {
            return Err(pdf_fail(
                "path_denied",
                "In-place PDF editing is not permitted.".to_string(),
            ));
        }
        let source_doc = pdf_doc_load(&_bytes)?;
        let page_count = source_doc.pages.len() as i64;
        if page_num > page_count {
            return Err(pdf_fail(
                "invalid_input",
                "Selected page does not exist.".to_string(),
            ));
        }
        if let Some(fb) = fit_bounds {
            let pg = &source_doc.pages[(page_num - 1) as usize];
            if fb[0] < 0.0 || fb[1] < 0.0 || fb[2] > pg.width || fb[3] > pg.height {
                return Err(pdf_fail(
                    "invalid_input",
                    "fitBounds must be inside the source page.".to_string(),
                ));
            }
        }
        let Some(script) = resolve_bundled_script("pdf_vector_backend.py") else {
            return Err(pdf_fail(
                "advanced_backend_unavailable",
                "Install the bundled pdf_vector_backend.py script with the SuperAgent runtime."
                    .to_string(),
            ));
        };
        let python = pdf_vector_python();
        let Some(python) = python else {
            return Err(pdf_fail(
                "advanced_backend_unavailable",
                "pikepdf environment is not installed. See scripts/pdf-vector-requirements.txt."
                    .to_string(),
            ));
        };
        let stage_dir = pdf_tail_stage_dir("-vector-")?;
        let staging_path = stage_dir.join("edited.pdf");
        let staging_str = staging_path.to_string_lossy().replace('\\', "/");
        let mut request_map = serde_json::Map::new();
        request_map.insert("mode".to_string(), Value::String(mode.clone()));
        request_map.insert("fontPolicy".to_string(), Value::String(font_policy.clone()));
        request_map.insert("page".to_string(), Value::Number(page_num.into()));
        request_map.insert("inputPath".to_string(), Value::String(file.clone()));
        request_map.insert("stagingPath".to_string(), Value::String(staging_str.clone()));
        request_map.insert("targetText".to_string(), Value::String(target_text.clone()));
        if let Some(r) = replacement_opt {
            request_map.insert("replacementText".to_string(), Value::String(r.to_string()));
        }
        request_map.insert("expectedInputSha256".to_string(), Value::String(sha.clone()));
        if let Some(fb) = fit_bounds {
            request_map.insert(
                "fitBounds".to_string(),
                serde_json::json!({"x0": fb[0], "y0": fb[1], "x1": fb[2], "y1": fb[3]}),
            );
        }
        let request_json = Value::Object(request_map).to_string();
        if request_json.len() > 16 * 1024 {
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err(pdf_fail(
                "size_limit",
                "Operation exceeds restricted backend input size.".to_string(),
            ));
        }
        let run_result = run_stdin_json(&python, Some(&script), &[], &request_json, 25_000, 32_768, false);
        let stdout = match run_result {
            Ok(o) => o.stdout,
            Err(kind) => {
                let _ = std::fs::remove_dir_all(&stage_dir);
                if kind == "timeout" {
                    return Err(pdf_fail("timeout", "Vector engine exceeded 25 seconds.".to_string()));
                }
                if let Some(detail) = kind.strip_prefix("spawn:") {
                    return Err(pdf_fail(
                        "advanced_backend_unavailable",
                        format!(
                            "Could not start Python PDF backend: {}",
                            detail.chars().take(150).collect::<String>()
                        ),
                    ));
                }
                if kind == "overflow" || kind.starts_with("exit:") {
                    return Err(pdf_fail(
                        "advanced_backend_failed",
                        "Vector backend exited without a valid result.".to_string(),
                    ));
                }
                return Err(pdf_fail(
                    "advanced_backend_failed",
                    "Vector backend exited without a valid result.".to_string(),
                ));
            }
        };
        let backend_result: Value = match serde_json::from_str::<Value>(stdout.trim()) {
            Ok(v) if v.is_object() => v,
            _ => {
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(pdf_fail(
                    "advanced_backend_failed",
                    "Vector backend returned an invalid response; ".to_string(),
                ));
            }
        };
        if backend_result.get("status").and_then(|v| v.as_str()) == Some("failed") {
            let _ = std::fs::remove_dir_all(&stage_dir);
            let code = backend_result
                .get("code")
                .and_then(|v| v.as_str())
                .unwrap_or("advanced_backend_failed")
                .to_string();
            let message = backend_result
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("Unable to safely edit this PDF.")
                .to_string();
            return Err(pdf_fail(&code, message));
        }
        let staged_bytes = std::fs::read(&staging_path).map_err(|_| {
            let _ = std::fs::remove_dir_all(&stage_dir);
            pdf_fail(
                "verification_failed",
                "Python backend output integrity mismatch.".to_string(),
            )
        })?;
        let integrity = (|| -> PdfResult<()> {
            if staged_bytes.len() > 100 * 1024 * 1024 {
                return Err(pdf_fail(
                    "verification_failed",
                    "Python backend output integrity mismatch.".to_string(),
                ));
            }
            let staged_sha = {
                use sha2::{Digest, Sha256};
                let d = Sha256::digest(&staged_bytes);
                d.iter().map(|b| format!("{b:02x}")).collect::<String>()
            };
            let expected_staged = backend_result
                .get("stagingSha256")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if staged_sha != expected_staged {
                return Err(pdf_fail(
                    "verification_failed",
                    "Python backend output integrity mismatch.".to_string(),
                ));
            }
            Ok(())
        })();
        if let Err(e) = integrity {
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err(e);
        }
        let check_doc = pdf_doc_load(&staged_bytes)?;
        if check_doc.pages.len() as i64 != page_count {
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err(pdf_fail(
                "verification_failed",
                "Page count changed during local vector modification.".to_string(),
            ));
        }
        let mut visible_lines: Vec<String> = Vec::new();
        for pg in &check_doc.pages {
            let text = pdf_page_text(&check_doc, pg);
            for line in text.lines() {
                visible_lines.push(pdf_normalize_line(line));
            }
        }
        let target_norm = pdf_normalize_line(&target_text);
        if visible_lines.iter().any(|l| l == &target_norm) {
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err(pdf_fail(
                "verification_failed",
                "Original target remains as a selectable PDF text line.".to_string(),
            ));
        }
        if mode == "replace_exact" {
            let replacement_norm =
                pdf_normalize_line(replacement_opt.unwrap_or(""));
            let count = visible_lines
                .iter()
                .filter(|l| **l == replacement_norm)
                .count();
            if count != 1 {
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(pdf_fail(
                    "verification_failed",
                    "Replacement not extractable as exactly one text line.".to_string(),
                ));
            }
        }
        if mode == "redact_exact" {
            let latin = String::from_utf8_lossy(&staged_bytes).into_owned();
            let hex_lower: String = target_text.bytes().map(|b| format!("{:02x}", b)).collect();
            if latin.contains(&target_text) || latin.to_lowercase().contains(&hex_lower) {
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(pdf_fail(
                    "verification_failed",
                    "Sensitive ASCII bytes still appear in saved PDF; refusing publication."
                        .to_string(),
                ));
            }
        }
        if let Some(fb) = fit_bounds {
            let approved_ok = backend_result
                .pointer("/verificationScopes/approvedFitBounds")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.len() == 4
                        && arr.iter().enumerate().all(|(i, v)| {
                            v.as_f64()
                                .map(|n| (n - fb[i]).abs() <= 0.001)
                                .unwrap_or(false)
                        })
                })
                .unwrap_or(false);
            if !approved_ok {
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(pdf_fail(
                    "verification_failed",
                    "Python backend did not certify the exact approved fit bounds.".to_string(),
                ));
            }
            let bounds_json = serde_json::json!([fb[0], fb[1], fb[2], fb[3]]).to_string();
            let parity = pdf_run_tail_helper(
                &stage_dir,
                &[
                    "parity".to_string(),
                    file.clone(),
                    staging_str.clone(),
                    page_num.to_string(),
                    bounds_json,
                ],
            );
            match parity {
                Ok(v) if v.get("ok") == Some(&Value::Bool(true)) => {}
                _ => {
                    let _ = std::fs::remove_dir_all(&stage_dir);
                    return Err(pdf_fail(
                        "verification_failed",
                        "Cannot verify pixel parity outside the approved fit region.".to_string(),
                    ));
                }
            }
        }
        let _ = std::fs::remove_dir_all(&stage_dir);
        let current_sha = {
            use sha2::{Digest, Sha256};
            match std::fs::read(&file) {
                Ok(b) => {
                    let d = Sha256::digest(&b);
                    d.iter().map(|x| format!("{x:02x}")).collect::<String>()
                }
                Err(_) => String::new(),
            }
        };
        if current_sha != sha {
            return Err(pdf_fail(
                "hash_mismatch",
                "Original PDF changed during transformation.".to_string(),
            ));
        }
        std::fs::write(&output, &staged_bytes)
            .map_err(|e| pdf_fail("verification_failed", e.to_string()))?;
        let output_sha = {
            use sha2::{Digest, Sha256};
            let d = Sha256::digest(&staged_bytes);
            d.iter().map(|b| format!("{b:02x}")).collect::<String>()
        };
        Ok(serde_json::json!({
            "status": "verified",
            "mode": mode,
            "inputPath": file,
            "outputPath": output,
            "inputSha256": sha,
            "outputSha256": output_sha,
            "pageCount": page_count,
            "vectorGraphicsPreserved": backend_result.get("vectorGraphicsPreserved").and_then(|v| v.as_bool()).unwrap_or(false),
            "originalBoundingBox": backend_result.get("originalBoundingBox").cloned().unwrap_or(Value::Null),
            "verificationScopes": backend_result.get("verificationScopes").cloned().unwrap_or(Value::Null),
            "warnings": backend_result.get("warnings").cloned().unwrap_or(Value::Null),
        }))
    })();
    pdf_wrap_result(result)
}

fn pdf_winansi_encodable(text: &str) -> bool {
    const EXTRAS: &[u32] = &[
        0x20AC, 0x2013, 0x2014, 0x2018, 0x2019, 0x201A, 0x201C, 0x201D, 0x201E, 0x2020, 0x2021,
        0x2022, 0x2026, 0x2030, 0x2039, 0x203A, 0x2122, 0x0152, 0x0153, 0x0160, 0x0161, 0x0178,
        0x017D, 0x017E, 0x0192, 0x02C6, 0x02DC,
    ];
    text.chars().all(|ch| {
        let cp = ch as u32;
        (cp < 0x80 && cp >= 0x20) || (0xA0..=0xFF).contains(&cp) || EXTRAS.contains(&cp)
    })
}

fn pdf_unicode_font_gate() -> PdfResult<String> {
    let Some(scripts_dir) = resolve_bundled_script_dir("pdf-ocr-v6-lock.json") else {
        return Err(pdf_fail(
            "ocr_font_unavailable",
            "A pinned Unicode OCR font definition must be installed.".to_string(),
        ));
    };
    let lock_path = format!("{scripts_dir}/pdf-ocr-v6-lock.json");
    let lock_text = std::fs::read_to_string(&lock_path).unwrap_or_default();
    let lock: Value = serde_json::from_str(&lock_text).unwrap_or(Value::Null);
    let pin_sha = lock
        .pointer("/fonts/noto_sans_regular/sha256")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let pin_bytes = lock
        .pointer("/fonts/noto_sans_regular/bytes")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    if pin_sha.is_empty() || pin_bytes == 0 {
        return Err(pdf_fail(
            "ocr_font_unavailable",
            "A pinned Unicode OCR font definition must be installed.".to_string(),
        ));
    }
    let font_path = home_dir()
        .join(".superagent-r/models/pdf-ocr-v6/fonts/NotoSans-Regular.ttf");
    let font_str = font_path.to_string_lossy().replace('\\', "/");
    let meta_ok = std::fs::symlink_metadata(&font_path)
        .map(|m| {
            m.file_type().is_file() && !m.file_type().is_symlink() && m.len() == pin_bytes
        })
        .unwrap_or(false);
    if !meta_ok {
        return Err(pdf_fail(
            "ocr_font_unavailable",
            "A private, pinned Unicode font is required. Provision the OCR font explicitly."
                .to_string(),
        ));
    }
    let font_bytes = std::fs::read(&font_path)
        .map_err(|_| pdf_fail("ocr_font_invalid", "Unicode font cannot be parsed safely.".to_string()))?;
    let digest = {
        use sha2::{Digest, Sha256};
        let d = Sha256::digest(&font_bytes);
        d.iter().map(|b| format!("{b:02x}")).collect::<String>()
    };
    if digest != pin_sha.to_lowercase() {
        return Err(pdf_fail(
            "ocr_font_invalid",
            "Pinned Unicode font SHA-256 mismatch; refusing to publish a searchable PDF."
                .to_string(),
        ));
    }
    Ok(font_str)
}

pub(crate) fn execute_pdf_ocr_searchable(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let output_name = team_arg_string(args, "outputPath");
    if !output_name.trim().is_empty() {
        let resolved_out = resolve_against_workspace(&req.workspace, &output_name);
        if file_policy(req, std::slice::from_ref(&resolved_out), true) == Policy::Prompt
            && !ask_permission(req, tc, args, description, false)
        {
            return ("Permission denied by user".to_string(), true);
        }
    }
    let result = (|| -> PdfResult<Value> {
        let input_name = match args.get("inputPath") {
            Some(Value::String(s)) => s.clone(),
            _ => {
                return Err(pdf_fail(
                    "invalid_input",
                    "inputPath and new outputPath are required.".to_string(),
                ))
            }
        };
        let output_req = match args.get("outputPath") {
            Some(Value::String(s)) => s.clone(),
            _ => {
                return Err(pdf_fail(
                    "invalid_input",
                    "inputPath and new outputPath are required.".to_string(),
                ))
            }
        };
        let expected = match args.get("expectedInputSha256") {
            Some(Value::String(s)) => s.clone(),
            _ => String::new(),
        };
        let hash_format_ok =
            expected.len() == 64 && expected.bytes().all(|b| b.is_ascii_hexdigit());
        if !hash_format_ok {
            return Err(pdf_fail(
                "hash_required",
                "Require source SHA-256 obtained from pdf_inspect.".to_string(),
            ));
        }
        let root = pdf_root_dir(&req.workspace)?;
        let (file, bytes, sha) = pdf_read_input(&input_name, &root)?;
        if sha != expected.to_lowercase() {
            return Err(pdf_fail(
                "hash_mismatch",
                "Input PDF has changed since inspection.".to_string(),
            ));
        }
        if pdf_is_signed(&bytes) {
            return Err(pdf_fail(
                "signed_document",
                "Searchable OCR layers cannot be added to an existing signed document."
                    .to_string(),
            ));
        }
        let output = pdf_output_path(&output_req, &root)?;
        let doc0 = pdf_doc_load(&bytes)?;
        let page_total = doc0.pages.len() as i64;
        // boundedPages selection.
        let selected_pages: Vec<i64> = match args.get("pages") {
            None | Some(Value::Null) => {
                if page_total > 20 {
                    return Err(pdf_fail(
                        "page_limit",
                        "Choose explicit pages for PDFs exceeding 20 pages.".to_string(),
                    ));
                }
                (1..=page_total).collect()
            }
            Some(Value::Array(arr)) => {
                let mut pages: Vec<i64> = Vec::new();
                let mut valid = arr.len() >= 1 && arr.len() <= 20;
                if valid {
                    for item in arr {
                        match item.as_f64() {
                            Some(f)
                                if f.fract() == 0.0
                                && f >= 1.0
                                && f <= page_total as f64 =>
                            {
                                pages.push(f as i64);
                            }
                            _ => {
                                valid = false;
                                break;
                            }
                        }
                    }
                }
                if valid {
                    let uniq: std::collections::HashSet<i64> = pages.iter().cloned().collect();
                    if uniq.len() != pages.len() {
                        valid = false;
                    }
                }
                if !valid {
                    return Err(pdf_fail(
                        "invalid_input",
                        "Choose 1 to 20 unique 1-based page numbers.".to_string(),
                    ));
                }
                pages
            }
            _ => {
                return Err(pdf_fail(
                    "invalid_input",
                    "Choose 1 to 20 unique 1-based page numbers.".to_string(),
                ))
            }
        };
        let engine_choice = |key: &str, allowed: &[&str], fallback: &str| -> PdfResult<String> {
            match args.get(key) {
                None | Some(Value::Null) => Ok(fallback.to_string()),
                Some(Value::String(s)) if allowed.contains(&s.as_str()) => Ok(s.clone()),
                _ => Err(pdf_fail(
                    "invalid_input",
                    format!("Invalid {}. Allowed: {}", key, allowed.join(", ")),
                )),
            }
        };
        let tier = engine_choice("engine", &["auto", "tiny", "small", "medium", "tesseract"], "auto")?;
        let language = engine_choice("language", &["auto", "id", "en"], "auto")?;
        let max_chars: usize = 100_000;
        // Partition pages into text-layer vs scan (forceOcr=false).
        #[derive(Clone)]
        struct LayerPage {
            page: i64,
            text: String,
            lines: Vec<Value>,
            line_count: i64,
            ocr_performed: bool,
            image_width: f64,
            image_height: f64,
        }
        let mut page_results: std::collections::HashMap<i64, LayerPage> =
            std::collections::HashMap::new();
        let mut scan_pages: Vec<i64> = Vec::new();
        for pnum in &selected_pages {
            let pg = &doc0.pages[(*pnum - 1) as usize];
            let text = pdf_page_text(&doc0, pg);
            if !text.trim().is_empty() {
                page_results.insert(
                    *pnum,
                    LayerPage {
                        page: *pnum,
                        text,
                        lines: Vec::new(),
                        line_count: 0,
                        ocr_performed: false,
                        image_width: 0.0,
                        image_height: 0.0,
                    },
                );
            } else {
                scan_pages.push(*pnum);
            }
        }
        let stage_dir = pdf_tail_stage_dir("-ocrsearch-")?;
        let mut worker_engine = String::new();
        let mut model_hashes: Value = serde_json::json!({});
        if !scan_pages.is_empty() {
            // Render scan pages at scale 2.
            let pages_csv = scan_pages
                .iter()
                .map(|p| p.to_string())
                .collect::<Vec<_>>()
                .join(",");
            let stage_str = stage_dir.to_string_lossy().replace('\\', "/");
            let rendered = pdf_run_tail_helper(
                &stage_dir,
                &[
                    "render".to_string(),
                    file.clone(),
                    pages_csv,
                    "2".to_string(),
                    stage_str.clone(),
                ],
            )?;
            let images_arr: Vec<Value> = rendered
                .get("images")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if images_arr.len() != scan_pages.len() {
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(pdf_fail(
                    "ocr_render_failed",
                    "Unexpected PDF render count.".to_string(),
                ));
            }
            let mut image_files: Vec<(String, f64, f64)> = Vec::new();
            for (i, img) in images_arr.iter().enumerate() {
                let w = img.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let h = img.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let path = img
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                if img.get("page").and_then(|v| v.as_i64()) != Some(scan_pages[i])
                    || path.is_empty()
                    || size > 35 * 1024 * 1024
                    || !(w >= 1.0)
                    || !(h >= 1.0)
                    || w * h > 12_000_000.0
                {
                    let _ = std::fs::remove_dir_all(&stage_dir);
                    return Err(pdf_fail(
                        "ocr_render_failed",
                        "Invalid or oversized OCR page raster.".to_string(),
                    ));
                }
                image_files.push((path, w, h));
            }
            // pickBackend (before worker-installed check, mirroring TS eval order).
            let model_root = home_dir().join(".superagent-r/models/pdf-ocr-v6");
            let picked_engine: String = if tier != "auto" {
                tier.clone()
            } else {
                let small = model_root.join("small/PP-OCRv6_rec_small.onnx");
                let tiny = model_root.join("tiny/PP-OCRv6_rec_tiny.onnx");
                let tess = model_root.join("tessdata/ind.traineddata");
                if small.is_file() {
                    "small".to_string()
                } else if tiny.is_file() {
                    "tiny".to_string()
                } else if tess.is_file() {
                    "tesseract".to_string()
                } else {
                    let _ = std::fs::remove_dir_all(&stage_dir);
                    return Err(pdf_fail(
                        "ocr_backend_unavailable",
                        "No provisioned pretrained offline OCR model found.".to_string(),
                    ));
                }
            };
            let python_exe = if cfg!(windows) {
                home_dir().join(".superagent-r/venvs/pdf-ocr-rapid/Scripts/python.exe")
            } else {
                home_dir().join(".superagent-r/venvs/pdf-ocr-rapid/bin/python")
            };
            let worker_script = resolve_bundled_script("pdf_ocr_backend.py");
            if !python_exe.is_file() || worker_script.is_none() {
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(pdf_fail(
                    "ocr_backend_unavailable",
                    "Pinned offline OCR worker is not installed.".to_string(),
                ));
            }
            let request_json = serde_json::json!({
                "engine": picked_engine,
                "language": language,
                "images": image_files.iter().map(|(p, _, _)| serde_json::json!({"path": p})).collect::<Vec<_>>(),
                "maxChars": max_chars,
            })
            .to_string();
            if request_json.chars().count() > 32_000 {
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(pdf_fail(
                    "invalid_input",
                    "OCR request exceeds worker limit.".to_string(),
                ));
            }
            let run_result = run_stdin_json(
                &python_exe.to_string_lossy().replace('\\', "/"),
                worker_script.as_deref(),
                &[],
                &request_json,
                105_000,
                6_000_000,
                true,
            );
            let stdout = match run_result {
                Ok(o) => o.stdout,
                Err(kind) => {
                    let _ = std::fs::remove_dir_all(&stage_dir);
                    if kind == "timeout" {
                        return Err(pdf_fail(
                            "ocr_timeout",
                            "Local OCR exceeded bounded deadline.".to_string(),
                        ));
                    }
                    if kind == "overflow" {
                        return Err(pdf_fail(
                            "ocr_result_limit",
                            "OCR returned excessive output.".to_string(),
                        ));
                    }
                    if let Some(detail) = kind.strip_prefix("spawn:") {
                        return Err(pdf_fail(
                            "ocr_backend_failed",
                            format!(
                                "Cannot start local OCR worker: {}",
                                detail.chars().take(100).collect::<String>()
                            ),
                        ));
                    }
                    return Err(pdf_fail(
                        "ocr_backend_failed",
                        "Local OCR worker exited abnormally.".to_string(),
                    ));
                }
            };
            let worker: Value = match serde_json::from_str::<Value>(stdout.trim()) {
                Ok(v) => v,
                Err(_) => {
                    let _ = std::fs::remove_dir_all(&stage_dir);
                    return Err(pdf_fail(
                        "ocr_backend_failed",
                        "OCR worker returned non-JSON output.".to_string(),
                    ));
                }
            };
            let worker_pages: Vec<Value> = worker
                .get("pages")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if worker.get("status").and_then(|v| v.as_str()) != Some("verified")
                || worker_pages.len() != image_files.len()
            {
                let _ = std::fs::remove_dir_all(&stage_dir);
                let code = worker
                    .get("code")
                    .and_then(|v| v.as_str())
                    .unwrap_or("ocr_backend_failed")
                    .to_string();
                let message = worker
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Invalid OCR worker result.")
                    .to_string();
                return Err(pdf_fail(&code, message));
            }
            worker_engine = worker
                .get("engine")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            model_hashes = worker.get("modelHashes").cloned().unwrap_or(serde_json::json!({}));
            for (i, item) in worker_pages.iter().enumerate() {
                let (path, w, h) = &image_files[i];
                let file_bytes = std::fs::read(path).unwrap_or_default();
                let file_sha = {
                    use sha2::{Digest, Sha256};
                    let d = Sha256::digest(&file_bytes);
                    d.iter().map(|b| format!("{b:02x}")).collect::<String>()
                };
                if item.get("imageSha256").and_then(|v| v.as_str()) != Some(file_sha.as_str()) {
                    let _ = std::fs::remove_dir_all(&stage_dir);
                    return Err(pdf_fail(
                        "ocr_integrity_mismatch",
                        "OCR page bytes changed.".to_string(),
                    ));
                }
                let lines: Vec<Value> = item
                    .get("lines")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                page_results.insert(
                    scan_pages[i],
                    LayerPage {
                        page: scan_pages[i],
                        text: item
                            .get("text")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        line_count: item
                            .get("lineCount")
                            .and_then(|v| v.as_i64())
                            .unwrap_or(lines.len() as i64),
                        lines,
                        ocr_performed: true,
                        image_width: *w,
                        image_height: *h,
                    },
                );
            }
        }
        let current_sha = {
            use sha2::{Digest, Sha256};
            match std::fs::read(&file) {
                Ok(b) => {
                    let d = Sha256::digest(&b);
                    d.iter().map(|x| format!("{x:02x}")).collect::<String>()
                }
                Err(_) => String::new(),
            }
        };
        if current_sha != sha {
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err(pdf_fail(
                "hash_mismatch",
                "Source PDF changed during OCR.".to_string(),
            ));
        }
        let ordered: Vec<LayerPage> = selected_pages
            .iter()
            .map(|p| page_results.get(p).cloned())
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| {
                pdf_fail("ocr_backend_failed", "Missing OCR page result.".to_string())
            })?;
        let full_text = ordered
            .iter()
            .map(|p| p.text.clone())
            .collect::<Vec<_>>()
            .join("\n\n");
        let full_len = full_text.chars().count();
        let status_verified = !full_text.trim().is_empty() && full_len <= max_chars;
        let truncated = full_len > max_chars;
        if !status_verified || truncated {
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err(pdf_fail(
                "ocr_incomplete",
                "A scanned page was empty, incomplete or truncated; refuse to publish a partial searchable PDF."
                    .to_string(),
            ));
        }
        let new_layers: Vec<&LayerPage> =
            ordered.iter().filter(|p| p.ocr_performed).collect();
        if new_layers.is_empty() {
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err(pdf_fail(
                "not_scanned",
                "All selected pages already have selectable text; no hidden OCR layer added."
                    .to_string(),
            ));
        }
        for layer in &new_layers {
            let lines_ok = !layer.text.trim().is_empty()
                && !layer.lines.is_empty()
                && layer.lines.len() <= 5000
                && layer.lines.iter().all(|line| {
                    let t = line.get("text").and_then(|v| v.as_str()).unwrap_or("");
                    let quad = line.get("quad").and_then(|v| v.as_array());
                    !t.trim().is_empty()
                        && quad.map(|q| {
                            q.len() == 4
                                && q.iter().all(|pt| {
                                    pt.as_array()
                                        .map(|pair| {
                                            pair.len() == 2
                                                && pair
                                                    .iter()
                                                    .all(|n| n.as_f64().map(|f| f.is_finite()).unwrap_or(false))
                                        })
                                        .unwrap_or(false)
                                })
                        })
                        .unwrap_or(false)
                });
            if !lines_ok {
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(pdf_fail(
                    "ocr_incomplete",
                    "Scanned page contains empty, malformed or incomplete OCR text/coordinates."
                        .to_string(),
                ));
            }
            if layer.line_count != layer.lines.len() as i64 {
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(pdf_fail(
                    "ocr_incomplete",
                    "OCR worker omitted bounding boxes for one or more recognized lines."
                        .to_string(),
                ));
            }
        }
        // Geometry + line mapping (manifest for the pymupdf inserter).
        let mut manifest_pages: Vec<Value> = Vec::new();
        let mut inserted_lines: i64 = 0;
        let mut unicode_texts: std::collections::HashSet<String> =
            std::collections::HashSet::new();
        let mut unicode_font: Option<String> = None;
        for layer in &new_layers {
            let pg = &doc0.pages[(layer.page - 1) as usize];
            let page_w = pg.width;
            let page_h = pg.height;
            let (crop_x, crop_y, crop_w, crop_h) = match pg.crop_box {
                Some([x0, y0, x1, y1]) => (x0, y0, x1 - x0, y1 - y0),
                None => (pg.crop_x, pg.crop_y, page_w, page_h),
            };
            if pg.rotate != 0
                || crop_x != 0.0
                || crop_y != 0.0
                || (crop_w - page_w).abs() > 0.001
                || (crop_h - page_h).abs() > 0.001
            {
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(pdf_fail(
                    "unsupported_geometry",
                    "Searchable OCR export currently supports unrotated, uncropped pages only."
                        .to_string(),
                ));
            }
            if !(layer.image_width >= 1.0) || !(layer.image_height >= 1.0) {
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(pdf_fail(
                    "invalid_ocr_geometry",
                    "Missing image geometry from OCR.".to_string(),
                ));
            }
            let mut manifest_lines: Vec<Value> = Vec::new();
            for line in &layer.lines {
                let text = line
                    .get("text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let quad = line.get("quad").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                let mut xs: Vec<f64> = Vec::new();
                let mut ys: Vec<f64> = Vec::new();
                for pt in &quad {
                    let pair = pt.as_array().cloned().unwrap_or_default();
                    xs.push(pair.first().and_then(|v| v.as_f64()).unwrap_or(0.0));
                    ys.push(pair.get(1).and_then(|v| v.as_f64()).unwrap_or(0.0));
                }
                let x0 = xs.iter().cloned().fold(f64::INFINITY, f64::min);
                let x1 = xs.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
                let top = ys.iter().cloned().fold(f64::INFINITY, f64::min);
                let bottom = ys.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
                if x0 < 0.0
                    || x1 > layer.image_width + 1.0
                    || top < 0.0
                    || bottom > layer.image_height + 1.0
                    || bottom <= top
                    || x1 <= x0
                {
                    let _ = std::fs::remove_dir_all(&stage_dir);
                    return Err(pdf_fail(
                        "invalid_ocr_geometry",
                        "OCR returned a line outside the original page.".to_string(),
                    ));
                }
                let x = (x0 / layer.image_width) * page_w;
                let y = ((layer.image_height - bottom) / layer.image_height) * page_h;
                let box_w = ((x1 - x0) / layer.image_width) * page_w;
                let box_h = ((bottom - top) / layer.image_height) * page_h;
                let use_unicode = !pdf_winansi_encodable(&text);
                if use_unicode {
                    if unicode_font.is_none() {
                        match pdf_unicode_font_gate() {
                            Ok(p) => unicode_font = Some(p),
                            Err(e) => {
                                let _ = std::fs::remove_dir_all(&stage_dir);
                                return Err(e);
                            }
                        }
                    }
                    unicode_texts.insert(text.clone());
                }
                manifest_lines.push(serde_json::json!({
                    "text": text,
                    "x": x,
                    "y": y,
                    "boxW": box_w,
                    "boxH": box_h,
                    "unicode": use_unicode,
                }));
                inserted_lines += 1;
            }
            manifest_pages.push(serde_json::json!({
                "page": layer.page,
                "lines": manifest_lines,
            }));
        }
        if inserted_lines == 0 {
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err(pdf_fail(
                "ocr_empty",
                "No valid OCR text was mapped onto the page.".to_string(),
            ));
        }
        let manifest = serde_json::json!({
            "unicodeFontfile": unicode_font,
            "pages": manifest_pages,
        });
        let manifest_path = stage_dir.join("manifest.json");
        std::fs::write(&manifest_path, manifest.to_string())
            .map_err(|e| pdf_fail("verification_failed", e.to_string()))?;
        let inserted_path = stage_dir.join("searchable.pdf");
        let inserted_str = inserted_path.to_string_lossy().replace('\\', "/");
        let insert_out = pdf_run_tail_helper(
            &stage_dir,
            &[
                "insert".to_string(),
                file.clone(),
                inserted_str.clone(),
                manifest_path.to_string_lossy().replace('\\', "/"),
            ],
        );
        match &insert_out {
            Ok(v) if v.get("ok") == Some(&Value::Bool(true)) => {}
            _ => {
                // Helper already mapped failures; surface its code if present.
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(pdf_fail(
                    "unsupported_unicode",
                    "Could not embed the exact OCR text without changing characters.".to_string(),
                ));
            }
        }
        let output_bytes = std::fs::read(&inserted_path).map_err(|_| {
            pdf_fail("verification_failed", "Searchable output missing.".to_string())
        })?;
        let output_doc = pdf_doc_load(&output_bytes)?;
        if output_doc.pages.len() != doc0.pages.len() {
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err(pdf_fail(
                "verification_failed",
                "Searchable PDF changed the original page count.".to_string(),
            ));
        }
        for layer in &new_layers {
            let pg = &output_doc.pages[(layer.page - 1) as usize];
            let actual = pdf_page_text(&output_doc, pg);
            for line in &layer.lines {
                let expected_line = line
                    .get("text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if expected_line.is_empty() || !actual.contains(&expected_line) {
                    let _ = std::fs::remove_dir_all(&stage_dir);
                    return Err(pdf_fail(
                        "verification_failed",
                        "At least one OCR line failed independent PDF text extraction."
                            .to_string(),
                    ));
                }
            }
        }
        let layer_csv = new_layers
            .iter()
            .map(|l| l.page.to_string())
            .collect::<Vec<_>>()
            .join(",");
        let parity = pdf_run_tail_helper(
            &stage_dir,
            &[
                "parity".to_string(),
                file.clone(),
                inserted_str.clone(),
                layer_csv,
                "null".to_string(),
            ],
        );
        match &parity {
            Ok(v) if v.get("ok") == Some(&Value::Bool(true)) => {}
            _ => {
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(pdf_fail(
                    "layout_mismatch",
                    "OCR layer changed visible source image pixels; output refused.".to_string(),
                ));
            }
        }
        let _ = std::fs::remove_dir_all(&stage_dir);
        let final_sha = {
            use sha2::{Digest, Sha256};
            match std::fs::read(&file) {
                Ok(b) => {
                    let d = Sha256::digest(&b);
                    d.iter().map(|x| format!("{x:02x}")).collect::<String>()
                }
                Err(_) => String::new(),
            }
        };
        if final_sha != sha {
            return Err(pdf_fail(
                "hash_mismatch",
                "Source changed while creating searchable PDF.".to_string(),
            ));
        }
        std::fs::write(&output, &output_bytes)
            .map_err(|e| pdf_fail("verification_failed", e.to_string()))?;
        let output_sha = {
            use sha2::{Digest, Sha256};
            let d = Sha256::digest(&output_bytes);
            d.iter().map(|b| format!("{b:02x}")).collect::<String>()
        };
        let new_pages: Vec<i64> = new_layers.iter().map(|l| l.page).collect();
        Ok(serde_json::json!({
            "status": "verified",
            "inputSha256": sha,
            "outputSha256": output_sha,
            "outputPath": output,
            "ocrEngine": if worker_engine.is_empty() { "pdf-text-layer" } else { worker_engine.as_str() },
            "modelHashes": model_hashes,
            "originalPageCount": page_total,
            "newSearchablePages": new_pages,
            "mappedTextLines": inserted_lines,
            "fontProvenance": if unicode_texts.is_empty() {
                serde_json::json!({"standard14": true, "unicode": null, "unicodeLines": 0})
            } else {
                serde_json::json!({
                    "standard14": true,
                    "unicode": "SIL OFL 1.1 Noto Sans; SHA-256 verified from local model lock",
                    "unicodeLines": unicode_texts.len(),
                })
            },
            "verificationScopes": {
                "sourceUnmodified": true,
                "originalVisiblePixels": "pixel_parity_verified_for_modified_pages",
                "textLayerExtractable": true,
                "signatures": "input_must_be_unsigned",
                "pdfUaAccessibleText": "not_certified",
                "textBoundingBoxExactness": "not_certified",
            },
            "warning": "This adds hidden selectable OCR text; it is NOT editing existing text or privacy redaction. OCR accuracy and PDF/UA conformance require separate review.",
        }))
    })();
    pdf_wrap_result(result)
}

fn pdf_verify_raster_forensics(out_bytes: &[u8], page_count: i64) -> Result<Value, String> {
    let latin = String::from_utf8_lossy(out_bytes);
    let count_marker = |needle: &str| -> usize {
        let mut count = 0usize;
        let mut from = 0usize;
        while let Some(pos) = latin[from..].find(needle) {
            count += 1;
            from += pos + needle.len();
        }
        count
    };
    let startxref_count = count_marker("\nstartxref");
    let eof_count = count_marker("%%EOF");
    if startxref_count != 1 || eof_count != 1 {
        return Err(
            "Raster-redacted output must be a single fresh PDF revision with one xref/EOF."
                .to_string(),
        );
    }
    let doc = pdf_doc_load(out_bytes).map_err(|e| format!("Failed to parse raster PDF: {}", e.message))?;
    // 1. Forbidden catalog keys.
    let forbidden_catalog = [
        "/Names",
        "/EmbeddedFiles",
        "/OpenAction",
        "/AA",
        "/AcroForm",
        "/Outlines",
        "/Metadata",
        "/StructTreeRoot",
        "/OCProperties",
        "/AF",
        "/PieceInfo",
        "/Threads",
        "/Dests",
        "/PageLabels",
    ];
    let mut catalog_forbidden = 0usize;
    if let Some((cn, cg)) = doc.catalog_ref {
        if let Some(cat) = pdf_obj_index(&doc.objs, cn, cg) {
            let dict = pdf_dict_text(pdf_obj_dict_part(&cat.body));
            for key in forbidden_catalog {
                if dict.contains(key) {
                    catalog_forbidden += 1;
                }
            }
        }
    }
    if catalog_forbidden > 0 {
        return Err(format!(
            "Raster-redacted catalog contains {catalog_forbidden} forbidden entry(s)."
        ));
    }
    // 2. Scrubbed metadata verification via Info dict.
    let (title, author, subject, keywords) = pdf_info_dict(&doc);
    let producer_ok = doc
        .info_ref
        .and_then(|(n, g)| pdf_obj_index(&doc.objs, n, g))
        .map(|obj| {
            let d = pdf_dict_text(pdf_obj_dict_part(&obj.body));
            let prod = pdf_dict_string(&d, "Producer").unwrap_or_default();
            let creator = pdf_dict_string(&d, "Creator").unwrap_or_default();
            prod.contains("SuperAgent secure raster redaction")
                || creator.contains("SuperAgent secure raster redaction")
        })
        .unwrap_or(false);
    let descriptive_copied = [title, author, subject, keywords]
        .iter()
        .any(|f| f.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false));
    if !producer_ok || descriptive_copied {
        return Err(
            "Raster-redacted output metadata was not reset to the scrubbed producer/creator."
                .to_string(),
        );
    }
    // 3. Walk all indirect objects for interactive/hidden/form/annot/font/stream artifacts.
    let mut interactive_or_hidden = 0usize;
    let mut annotations = 0usize;
    let mut form_xobjects = 0usize;
    let mut image_xobjects = 0usize;
    let bad_keys = [
        "/JavaScript",
        "/JS",
        "/URI",
        "/Launch",
        "/GoToR",
        "/SubmitForm",
        "/ImportData",
        "/RichMedia",
        "/Sound",
        "/Movie",
        "/Rendition",
        "/Filespec",
        "/EmbeddedFile",
        "/OCG",
        "/OCMD",
        "/Artifact",
    ];
    for obj in &doc.objs {
        let dict = pdf_dict_text(pdf_obj_dict_part(&obj.body));
        if dict.contains("/Subtype /Annot")
            || dict.contains("/Subtype/Annot")
            || dict.contains("/Subtype /Widget")
            || dict.contains("/Subtype/Widget")
            || dict.contains("/Type /Annot")
            || dict.contains("/Type/Annot")
        {
            annotations += 1;
        }
        if dict.contains("/Subtype /Form") || dict.contains("/Subtype/Form") {
            form_xobjects += 1;
        }
        if dict.contains("/Subtype /Image") || dict.contains("/Subtype/Image") {
            image_xobjects += 1;
        }
        for key in bad_keys {
            if dict.contains(key) {
                interactive_or_hidden += 1;
            }
        }
        if dict.contains("/Type /Page") || dict.contains("/Type/Page") {
            if !dict.contains("/Type /Pages") && !dict.contains("/Type/Pages") {
                if !pdf_parse_array_refs(&dict, "Annots").is_empty() {
                    annotations += 1;
                }
                if let Some((rn, rg)) = pdf_parse_ref_after(&dict, "Resources") {
                    if let Some(res_obj) = pdf_obj_index(&doc.objs, rn, rg) {
                        let rdict = pdf_dict_text(pdf_obj_dict_part(&res_obj.body));
                        for forbidden_res in ["/Font", "/ExtGState", "/Properties", "/Pattern", "/Shading"] {
                            if rdict.contains(forbidden_res) {
                                interactive_or_hidden += 1;
                            }
                        }
                    }
                }
            }
        }
    }
    if interactive_or_hidden > 0 || annotations > 0 || form_xobjects > 0 {
        return Err(format!(
            "Raster-redacted PDF failed object-graph forensic audit (interactive={interactive_or_hidden}, annots={annotations}, formXObjects={form_xobjects})."
        ));
    }
    if image_xobjects as i64 != page_count {
        return Err(
            "Reconstructed document does not satisfy image-only structure.".to_string(),
        );
    }
    Ok(serde_json::json!({
        "catalogForbiddenEntries": catalog_forbidden,
        "interactiveOrHiddenObjects": interactive_or_hidden,
        "annotations": annotations,
        "formXObjects": form_xobjects,
        "imageXObjects": image_xobjects,
        "pageCount": page_count,
        "sourceDescriptiveMetadataCopied": descriptive_copied,
        "producer": "SuperAgent secure raster redaction",
        "incrementalRevisionMarkers": {"startxref": startxref_count, "eof": eof_count},
    }))
}

pub(crate) fn execute_pdf_redact_raster(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let output_name = team_arg_string(args, "outputPath");
    if !output_name.trim().is_empty() {
        let resolved_out = resolve_against_workspace(&req.workspace, &output_name);
        if file_policy(req, std::slice::from_ref(&resolved_out), true) == Policy::Prompt
            && !ask_permission(req, tc, args, description, false)
        {
            return ("Permission denied by user".to_string(), true);
        }
    }
    let result = (|| -> PdfResult<Value> {
        if args.get("confirmDestructiveRasterization") != Some(&Value::Bool(true)) {
            return Err(pdf_fail(
                "confirmation_required",
                "Pass confirmDestructiveRasterization=true to acknowledge loss of all selectable text, links, forms and vector objects."
                    .to_string(),
            ));
        }
        let root = pdf_root_dir(&req.workspace)?;
        let (file, bytes, sha, doc) = pdf_load_for_tool(args, req)?;
        if pdf_is_signed(&bytes) {
            return Err(pdf_fail(
                "signed_document",
                "Cannot redact a digitally signed PDF.".to_string(),
            ));
        }
        let sha_ok = args
            .get("expectedInputSha256")
            .and_then(|v| v.as_str())
            .map(|s| s.to_lowercase() == sha)
            .unwrap_or(false);
        if !sha_ok {
            return Err(pdf_fail(
                "hash_mismatch",
                "A matching expectedInputSha256 from pdf_inspect is required for destructive raster redaction."
                    .to_string(),
            ));
        }
        let output = pdf_output_path(&pdf_nonempty(args, "outputPath")?, &root)?;
        let page_count = doc.pages.len() as i64;
        if page_count > 20 {
            return Err(pdf_fail(
                "page_limit",
                "Secure raster redaction currently supports at most 20 pages per document."
                    .to_string(),
            ));
        }
        let regions_value = args.get("regions").cloned().unwrap_or(Value::Null);
        let Some(regions_arr) = regions_value.as_array() else {
            return Err(pdf_fail(
                "invalid_input",
                "regions must contain 1..100 reviewed pixel rectangles.".to_string(),
            ));
        };
        if regions_arr.is_empty() || regions_arr.len() > 100 {
            return Err(pdf_fail(
                "invalid_input",
                "regions must contain 1..100 reviewed pixel rectangles.".to_string(),
            ));
        }
        let mut selections: Vec<Value> = Vec::new();
        for (idx, raw) in regions_arr.iter().enumerate() {
            if !raw.is_object() {
                return Err(pdf_fail("invalid_input", "An object is required.".to_string()));
            }
            let get_num = |key: &str| -> PdfResult<f64> {
                raw.get(key)
                    .and_then(|v| v.as_f64())
                    .filter(|f| f.is_finite())
                    .ok_or_else(|| {
                        pdf_fail(
                            "invalid_input",
                            format!(
                                "{} must be a finite number in range {} .. {}",
                                key,
                                if key == "page" { 1 } else { 0 },
                                if key == "page" { page_count } else { 100000 }
                            ),
                        )
                    })
            };
            let page = pdf_integer(
                get_num("page")?,
                &format!("regions[{idx}].page"),
                1,
                page_count,
            )?;
            let x = pdf_integer(get_num("x")?, "x", 0, 100000)?;
            let y = pdf_integer(get_num("y")?, "y", 0, 100000)?;
            let width = pdf_integer(get_num("width")?, "width", 1, 100000)?;
            let height = pdf_integer(get_num("height")?, "height", 1, 100000)?;
            selections.push(serde_json::json!({
                "page": page, "x": x, "y": y, "width": width, "height": height,
            }));
        }
        for page_info in &doc.pages {
            let media = page_info.media_box.unwrap_or([0.0, 0.0, page_info.width, page_info.height]);
            let media_norm = [
                media[0],
                media[1],
                (media[2] - media[0]).abs(),
                (media[3] - media[1]).abs(),
            ];
            let crop_norm = [page_info.crop_x, page_info.crop_y, page_info.width, page_info.height];
            let geometry_differs = crop_norm
                .iter()
                .zip(media_norm.iter())
                .any(|(a, b)| (a - b).abs() > 0.01);
            if page_info.rotate != 0 || geometry_differs {
                return Err(pdf_fail(
                    "unsupported_geometry",
                    "Raster redaction needs unrotated, uncropped pages. Normalize geometry and visually review before retrying."
                        .to_string(),
                ));
            }
        }
        let previews_value = args.get("expectedPreviewHashes").cloned().unwrap_or(Value::Null);
        let previews_obj = previews_value.as_object();
        let previews_ok = match &previews_obj {
            Some(map) => {
                map.len() as i64 == page_count
                    && (1..=page_count).all(|p| {
                        map.get(&p.to_string())
                            .and_then(|v| v.as_str())
                            .map(|s| {
                                s.len() == 64
                                    && s.chars()
                                        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
                            })
                            .unwrap_or(false)
                    })
            }
            None => false,
        };
        if !previews_ok {
            return Err(pdf_fail(
                "preview_required",
                "Secure raster redaction requires exact SHA-256 preview hashes for every page at scale=1 after visual review."
                    .to_string(),
            ));
        }
        let tmp_path = format!("{output}.tmp-{}", std::process::id());
        let regions_json = Value::Array(selections.clone()).to_string();
        let previews_json = previews_value.to_string();
        let run_output = crate::exec_helpers::hide_console(
            std::process::Command::new("python")
                .arg("-c")
                .arg(PDF_RASTER_PY)
                .arg(&file)
                .arg(&tmp_path)
                .arg(&regions_json)
                .arg(&previews_json)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped()),
        )
        .output();
        let parsed: Value = match run_output {
            Ok(out) => {
                let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
                let last_line = stdout.lines().last().unwrap_or("").to_string();
                serde_json::from_str::<Value>(&last_line).unwrap_or(Value::Null)
            }
            Err(e) => {
                return Err(pdf_fail(
                    "render_failed",
                    format!("python raster backend unavailable: {e}"),
                ))
            }
        };
        if parsed.get("ok").and_then(|v| v.as_bool()) != Some(true) {
            let _ = std::fs::remove_file(&tmp_path);
            let code = parsed
                .get("code")
                .and_then(|v| v.as_str())
                .unwrap_or("render_failed")
                .to_string();
            let message = parsed
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("Raster redaction backend failed.")
                .to_string();
            return Err(pdf_fail(&code, message));
        }
        let out_bytes = std::fs::read(&tmp_path)
            .map_err(|e| pdf_fail("render_failed", e.to_string()))?;
        let (out_sha, forensic) = {
            use sha2::{Digest, Sha256};
            let digest = Sha256::digest(&out_bytes);
            let sha_hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
            match pdf_verify_raster_forensics(&out_bytes, page_count) {
                Ok(report) => (sha_hex, report),
                Err(msg) => {
                    let _ = std::fs::remove_file(&tmp_path);
                    return Err(pdf_fail("verification_failed", msg));
                }
            }
        };
        let meta = std::fs::metadata(&tmp_path).map_err(|e| pdf_fail("render_failed", e.to_string()))?;
        let _ = meta;
        let current_sha = {
            use sha2::{Digest, Sha256};
            match std::fs::read(&file) {
                Ok(b) => {
                    let d = Sha256::digest(&b);
                    d.iter().map(|x| format!("{x:02x}")).collect::<String>()
                }
                Err(_) => String::new(),
            }
        };
        if current_sha != sha {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(pdf_fail(
                "hash_mismatch",
                "Input changed before final publish.".to_string(),
            ));
        }
        if let Err(e) = std::fs::rename(&tmp_path, &output) {
            let copy_ok = std::fs::copy(&tmp_path, &output).is_ok();
            let _ = std::fs::remove_file(&tmp_path);
            if !copy_ok {
                return Err(pdf_fail("render_failed", e.to_string()));
            }
        }
        Ok(serde_json::json!({
            "status": "verified",
            "inputSha256": sha,
            "outputSha256": out_sha,
            "outputPath": output,
            "pageCount": page_count,
            "verifiedOpaqueBlackPixels": parsed.get("verifiedPixels"),
            "verifiedUntouchedPixels": parsed.get("verifiedUntouchedPixels"),
            "verifiedPagesAfterSerialization": parsed.get("verifiedPages"),
            "sourceRenders": parsed.get("sourceRenders"),
            "forensicStructure": forensic,
            "warnings": [
                "All pages converted to raster images; selectable text, links, bookmarks, annotations, form fields, accessibility structure, and vector fidelity are lost.",
                "Only submitted rectangles were covered. Check every visible occurrence of sensitive content in a rendered preview.",
                "Image-only reconstruction discards original page content streams; hidden layers and metadata are not copied.",
            ],
            "verificationScopes": {
                "originalContentStreams": "removed_by_reconstruction",
                "sourceMetadataAttachmentsActionsLayers": "verified_not_copied_by_fresh_object_graph_reconstruction",
                "annotationsAndFormXObjects": "verified_absent",
                "incrementalHistory": "verified_single_fresh_xref_and_eof",
                "pageXObjects": "exactly_one_image_xobject_per_page",
                "outputTextLayer": "verified_absent",
                "targetPixels": "verified_opaque_black_after_serialization_and_rerender",
                "unaffectedPixels": "pixel_parity_checked_outside_authorized_rectangles",
                "fullDocumentVisualReview": "required",
            },
        }))
    })();
    pdf_wrap_result(result)
}

pub(crate) fn execute_pdf_verify(req: &TurnRequest, args: &Value) -> (String, bool) {
    let result = (|| -> PdfResult<Value> {
        let (file, _bytes, sha, doc) = pdf_load_for_tool(args, req)?;
        let mut value = pdf_inspect_value(&doc, &sha, &file);
        if let Some(expected) = args.get("expectedSha256").and_then(|v| v.as_str()) {
            if expected != sha {
                return Err(pdf_fail(
                    "hash_mismatch",
                    "Output SHA-256 does not match expectedSha256.".to_string(),
                ));
            }
        }
        if let Some(expected_count) = args.get("expectedPageCount") {
            let n = expected_count
                .as_f64()
                .ok_or_else(|| {
                    pdf_fail(
                        "invalid_input",
                        "expectedPageCount must be a finite number in range 1 .. 500".to_string(),
                    )
                })?;
            let n = pdf_integer(n, "expectedPageCount", 1, 500)?;
            if doc.pages.len() as i64 != n {
                return Err(pdf_fail(
                    "page_mismatch",
                    "Output page count differs from expectedPageCount.".to_string(),
                ));
            }
        }
        if let Value::Object(map) = &mut value {
            map.insert(
                "hashMatches".to_string(),
                if args.get("expectedSha256").is_some() {
                    Value::Bool(true)
                } else {
                    Value::Null
                },
            );
        }
        Ok(value)
    })();
    pdf_wrap_result(result)
}

pub(crate) fn pdf_sha_bytes(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn pdf_publish(output: &str, content: &[u8]) -> PdfResult<String> {
    let dir = Path::new(output)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|| "/".to_string());
    let base = path_last_segment(output);
    let temp = format!("{}/.{}.{}.tmp", dir.trim_end_matches('/'), base, rand_hex(16));
    let write_result = (|| -> Result<(), String> {
        std::fs::write(&temp, content).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let _ = std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600));
        }
        std::fs::hard_link(&temp, output).map_err(|e| e.to_string())?;
        Ok(())
    })();
    let _ = std::fs::remove_file(&temp);
    match write_result {
        Ok(()) => Ok(pdf_sha_bytes(content)),
        Err(e) => {
            if Path::new(output).exists() {
                Err(pdf_fail(
                    "already_exists",
                    "Output already exists; choose a new outputPath. In-place edits are unsupported."
                        .to_string(),
                ))
            } else {
                Err(pdf_fail("pdf_operation_failed", e))
            }
        }
    }
}

pub(crate) fn pdf_fmt_num(v: f64) -> String {
    if v == v.trunc() && v.abs() < 1e15 {
        format!("{}", v as i64)
    } else {
        let s = format!("{:.4}", v);
        let trimmed = s.trim_end_matches('0').trim_end_matches('.');
        trimmed.to_string()
    }
}

fn pdf_encode_string(s: &str) -> String {
    if s.chars().all(|c| (' '..='~').contains(&c)) {
        let mut out = String::from("(");
        for c in s.chars() {
            if matches!(c, '(' | ')' | '\\') {
                out.push('\\');
            }
            out.push(c);
        }
        out.push(')');
        out
    } else {
        let mut hex = String::from("<FEFF");
        for unit in s.encode_utf16() {
            hex.push_str(&format!("{unit:04X}"));
        }
        hex.push('>');
        hex
    }
}

fn pdf_dict_set_value(dict: &[u8], key: &str, new_value: &str) -> Vec<u8> {
    let text = String::from_utf8_lossy(dict).into_owned();
    let pat = format!("/{key}");
    if let Some(rel) = find_subsequence(text.as_bytes(), pat.as_bytes()) {
        let after_key = rel + pat.len();
        let mut vstart = after_key;
        while vstart < text.len() && (text.as_bytes()[vstart] as char).is_whitespace() {
            vstart += 1;
        }
        let vend = if text[vstart..].starts_with('[') {
            match text[vstart..].find(']') {
                Some(r) => vstart + r + 1,
                None => text.len(),
            }
        } else {
            let mut e = vstart;
            while e < text.len() {
                let c = text.as_bytes()[e] as char;
                if c == '/' || c == '>' {
                    break;
                }
                e += 1;
            }
            while e > vstart && (text.as_bytes()[e - 1] as char).is_whitespace() {
                e -= 1;
            }
            e
        };
        let mut out: Vec<u8> = Vec::with_capacity(text.len() + new_value.len());
        out.extend_from_slice(&text.as_bytes()[..vstart]);
        out.extend_from_slice(new_value.as_bytes());
        out.extend_from_slice(&text.as_bytes()[vend..]);
        return out;
    }
    match text.rfind(">>") {
        Some(pos) => {
            let mut out: Vec<u8> = Vec::with_capacity(text.len() + new_value.len() + key.len() + 4);
            out.extend_from_slice(&text.as_bytes()[..pos]);
            out.extend_from_slice(format!(" /{} {} ", key, new_value).as_bytes());
            out.extend_from_slice(&text.as_bytes()[pos..]);
            out
        }
        None => dict.to_vec(),
    }
}

fn pdf_rewrite_refs(
    dict: &[u8],
    map: &std::collections::HashMap<(u32, u32), (u32, u32)>,
) -> Vec<u8> {
    let mut out: Vec<u8> = Vec::with_capacity(dict.len());
    let mut i = 0usize;
    while i < dict.len() {
        if dict[i].is_ascii_digit() && (i == 0 || !dict[i - 1].is_ascii_digit()) {
            let mut j = i;
            while j < dict.len() && dict[j].is_ascii_digit() {
                j += 1;
            }
            let num_str = String::from_utf8_lossy(&dict[i..j]).into_owned();
            let mut k = j;
            while k < dict.len() && matches!(dict[k], b' ' | b'\t' | b'\n' | b'\r') {
                k += 1;
            }
            let gen_start = k;
            while k < dict.len() && dict[k].is_ascii_digit() {
                k += 1;
            }
            if k > gen_start && k < dict.len() && dict[k] == b'R' {
                let after_ok = k + 1 >= dict.len()
                    || !(dict[k + 1] as char).is_ascii_alphanumeric();
                if after_ok {
                    if let (Ok(num), Ok(gen)) = (
                        num_str.parse::<u32>(),
                        String::from_utf8_lossy(&dict[gen_start..k]).parse::<u32>(),
                    ) {
                        if let Some(&(new_num, new_gen)) = map.get(&(num, gen)) {
                            out.extend_from_slice(format!("{} {} R", new_num, new_gen).as_bytes());
                            i = k + 1;
                            continue;
                        }
                    }
                }
            }
        }
        out.push(dict[i]);
        i += 1;
    }
    out
}

#[derive(Clone, Default)]
struct PdfInfoData {
    title: Option<String>,
    author: Option<String>,
    subject: Option<String>,
    keywords: Option<String>,
}

fn pdf_info_data(doc: &PdfDocParsed) -> PdfInfoData {
    let (title, author, subject, keywords) = pdf_info_dict(doc);
    PdfInfoData {
        title,
        author,
        subject,
        keywords,
    }
}

fn pdf_parse_rgb(v: Option<&Value>, default_rgb: [f64; 3]) -> PdfResult<[f64; 3]> {
    let Some(val) = v else {
        return Ok(default_rgb);
    };
    if val.is_null() {
        return Ok(default_rgb);
    }
    if let Some(arr) = val.as_array() {
        if arr.len() == 3 {
            let mut out = default_rgb;
            for (i, item) in arr.iter().enumerate() {
                let n = item.as_f64().unwrap_or(f64::NAN);
                if !n.is_finite() || !(0.0..=1.0).contains(&n) {
                    return Err(pdf_fail(
                        "invalid_color",
                        "Color array channels must be finite numbers in [0, 1].".to_string(),
                    ));
                }
                out[i] = n;
            }
            return Ok(out);
        }
    }
    if let Some(s) = val.as_str() {
        let hex = s.trim().trim_start_matches('#');
        if hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            let r = u8::from_str_radix(&hex[0..2], 16).unwrap() as f64 / 255.0;
            let g = u8::from_str_radix(&hex[2..4], 16).unwrap() as f64 / 255.0;
            let b = u8::from_str_radix(&hex[4..6], 16).unwrap() as f64 / 255.0;
            return Ok([r, g, b]);
        }
    }
    Err(pdf_fail(
        "invalid_color",
        "Color must be a #rrggbb string or [r, g, b] array in [0, 1].".to_string(),
    ))
}

fn pdf_literal_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('(');
    for ch in text.chars() {
        match ch {
            '(' => out.push_str("\\("),
            ')' => out.push_str("\\)"),
            '\\' => out.push_str("\\\\"),
            '\n' | '\r' => out.push(' '),
            c if (c as u32) < 0x80 => out.push(c),
            c => {
                // Map cp1252 WinAnsi extras to single byte octal escapes.
                let byte = match c as u32 {
                    0x20AC => 0x80, 0x201A => 0x82, 0x0192 => 0x83, 0x201E => 0x84,
                    0x2026 => 0x85, 0x2020 => 0x86, 0x2021 => 0x87, 0x02C6 => 0x88,
                    0x2030 => 0x89, 0x0160 => 0x8A, 0x2039 => 0x8B, 0x0152 => 0x8C,
                    0x017D => 0x8E, 0x2018 => 0x91, 0x2019 => 0x92, 0x201C => 0x93,
                    0x201D => 0x94, 0x2022 => 0x95, 0x2013 => 0x96, 0x2014 => 0x97,
                    0x02DC => 0x98, 0x2122 => 0x99, 0x0161 => 0x9A, 0x203A => 0x9B,
                    0x0153 => 0x9C, 0x017E => 0x9E, 0x0178 => 0x9F,
                    cp if (0xA0..=0xFF).contains(&cp) => cp as u8,
                    _ => b'?',
                };
                out.push_str(&format!("\\{:03o}", byte));
            }
        }
    }
    out.push(')');
    out
}

fn pdf_gs_key(opacity: f64) -> String {
    let pct = (opacity.clamp(0.0, 1.0) * 100.0).round() as u32;
    format!("SAGS{pct}")
}

fn pdf_inject_overlay_resources(dict: &[u8], font_num: u32, gs_entries: &[(String, u32)]) -> Vec<u8> {
    let text = String::from_utf8_lossy(dict).into_owned();
    let gs_refs: String = gs_entries
        .iter()
        .map(|(k, n)| format!("/{k} {n} 0 R"))
        .collect::<Vec<_>>()
        .join(" ");
    let font_entry = format!("/SAF1 {font_num} 0 R");
    let extra_res = if gs_refs.is_empty() {
        format!("<< /Font << {font_entry} >> >>")
    } else {
        format!("<< /Font << {font_entry} >> /ExtGState << {gs_refs} >> >>")
    };
    if !text.contains("/Resources") {
        return pdf_dict_set_value(&text.into_bytes(), "Resources", &extra_res);
    }
    // Insert /SAF1 into existing inline /Font dict if present, or append a minimal subdict merge.
    let mut updated = text.clone();
    if let Some(res_pos) = updated.find("/Resources") {
        let after_res = &updated[res_pos + "/Resources".len()..];
        let trimmed = after_res.trim_start();
        if trimmed.starts_with("<<") {
            let open_rel = updated[res_pos + "/Resources".len()..].find("<<").unwrap();
            let insert_at = res_pos + "/Resources".len() + open_rel + 2;
            let mut inject = String::new();
            if let Some(fpos) = updated[insert_at..].find("/Font") {
                let fa = insert_at + fpos + 5;
                if let Some(flb) = updated[fa..].find("<<") {
                    if !updated[fa..fa + flb].contains(" R") {
                        let finsert = fa + flb + 2;
                        updated.insert_str(finsert, &format!(" {font_entry}"));
                    }
                }
            } else {
                inject.push_str(&format!(" /Font << {font_entry} >>"));
            }
            if !gs_refs.is_empty() {
                if let Some(gpos) = updated[insert_at..].find("/ExtGState") {
                    let ga = insert_at + gpos + 10;
                    if let Some(glb) = updated[ga..].find("<<") {
                        if !updated[ga..ga + glb].contains(" R") {
                            let ginsert = ga + glb + 2;
                            updated.insert_str(ginsert, &format!(" {gs_refs}"));
                        }
                    }
                } else {
                    inject.push_str(&format!(" /ExtGState << {gs_refs} >>"));
                }
            }
            if !inject.is_empty() {
                updated.insert_str(insert_at, &inject);
            }
            return updated.into_bytes();
        }
    }
    // Indirect /Resources ref: replace with inline merge-free dict containing overlay resources
    // only when not already inline; preserve safe PDF syntax.
    pdf_dict_set_value(&text.into_bytes(), "Resources", &extra_res)
}

struct PdfImageXObject {
    name: String,
    width: u32,
    height: u32,
    filter: &'static str,
    color_space: &'static str,
    data: Vec<u8>,
    smask: Option<Vec<u8>>,
}

fn pdf_load_image_xobject(path: &str, name: String) -> PdfResult<PdfImageXObject> {
    let meta = std::fs::metadata(path).map_err(|_| {
        pdf_fail("invalid_image", format!("Image file not found: {path}"))
    })?;
    if meta.len() > 20 * 1024 * 1024 {
        return Err(pdf_fail("size_limit", "Image exceeds 20 MiB.".to_string()));
    }
    let ext = Path::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if ext != "png" && ext != "jpg" && ext != "jpeg" {
        return Err(pdf_fail(
            "invalid_image",
            "Only PNG/JPEG images are supported.".to_string(),
        ));
    }
    let bytes = std::fs::read(path).map_err(|e| {
        pdf_fail("invalid_image", format!("Failed to read image: {e}"))
    })?;
    let img = image::load_from_memory(&bytes).map_err(|e| {
        pdf_fail("invalid_image", format!("Failed to decode image: {e}"))
    })?;
    let (width, height) = (img.width(), img.height());
    if width == 0 || height == 0 {
        return Err(pdf_fail("invalid_image", "Image has zero dimensions.".to_string()));
    }
    if ext == "jpg" || ext == "jpeg" {
        let color_space = if matches!(img.color(), image::ColorType::L8 | image::ColorType::La8 | image::ColorType::L16 | image::ColorType::La16) {
            "DeviceGray"
        } else {
            "DeviceRGB"
        };
        return Ok(PdfImageXObject {
            name,
            width,
            height,
            filter: "DCTDecode",
            color_space,
            data: bytes,
            smask: None,
        });
    }
    let rgba = img.to_rgba8();
    let mut rgb = Vec::with_capacity((width as usize) * (height as usize) * 3);
    let mut alpha = Vec::with_capacity((width as usize) * (height as usize));
    let mut has_transparency = false;
    for px in rgba.pixels() {
        rgb.push(px[0]);
        rgb.push(px[1]);
        rgb.push(px[2]);
        alpha.push(px[3]);
        if px[3] < 255 {
            has_transparency = true;
        }
    }
    use std::io::Write as _;
    let mut z_rgb = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    z_rgb
        .write_all(&rgb)
        .map_err(|e| pdf_fail("invalid_image", format!("PNG compression failed: {e}")))?;
    let rgb_compressed = z_rgb
        .finish()
        .map_err(|e| pdf_fail("invalid_image", format!("PNG compression failed: {e}")))?;
    let smask = if has_transparency {
        let mut z_a = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        z_a.write_all(&alpha)
            .map_err(|e| pdf_fail("invalid_image", format!("PNG alpha compression failed: {e}")))?;
        Some(
            z_a.finish()
                .map_err(|e| pdf_fail("invalid_image", format!("PNG alpha compression failed: {e}")))?,
        )
    } else {
        None
    };
    Ok(PdfImageXObject {
        name,
        width,
        height,
        filter: "FlateDecode",
        color_space: "DeviceRGB",
        data: rgb_compressed,
        smask,
    })
}

fn pdf_inject_xobjects_resource(dict: &[u8], xobjs: &[(String, u32)]) -> Vec<u8> {
    if xobjs.is_empty() {
        return dict.to_vec();
    }
    let text = String::from_utf8_lossy(dict).into_owned();
    let entries: String = xobjs
        .iter()
        .map(|(k, n)| format!("/{k} {n} 0 R"))
        .collect::<Vec<_>>()
        .join(" ");
    if !text.contains("/Resources") {
        return pdf_dict_set_value(&text.into_bytes(), "Resources", &format!("<< /XObject << {entries} >> >>"));
    }
    let mut updated = text.clone();
    if let Some(res_pos) = updated.find("/Resources") {
        let after_res = &updated[res_pos + "/Resources".len()..];
        let trimmed = after_res.trim_start();
        if trimmed.starts_with("<<") {
            let open_rel = updated[res_pos + "/Resources".len()..].find("<<").unwrap();
            let insert_at = res_pos + "/Resources".len() + open_rel + 2;
            if let Some(xpos) = updated[insert_at..].find("/XObject") {
                let xa = insert_at + xpos + 8;
                if let Some(xlb) = updated[xa..].find("<<") {
                    if !updated[xa..xa + xlb].contains(" R") {
                        updated.insert_str(xa + xlb + 2, &format!(" {entries}"));
                        return updated.into_bytes();
                    }
                }
            }
            updated.insert_str(insert_at, &format!(" /XObject << {entries} >>"));
            return updated.into_bytes();
        }
    }
    dict.to_vec()
}

fn pdf_dict_remove_key(dict: &[u8], key: &str) -> Vec<u8> {
    let text = String::from_utf8_lossy(dict).into_owned();
    let pat = format!("/{key}");
    let bytes = text.as_bytes();
    let Some(rel) = find_subsequence(bytes, pat.as_bytes()) else {
        return dict.to_vec();
    };
    let after_key = rel + pat.len();
    if let Some(&next) = bytes.get(after_key) {
        if next.is_ascii_alphanumeric() {
            return dict.to_vec();
        }
    }
    let mut vstart = after_key;
    while vstart < bytes.len() && bytes[vstart].is_ascii_whitespace() {
        vstart += 1;
    }
    let vend = if bytes.get(vstart) == Some(&b'[') {
        let mut depth = 0i32;
        let mut e = vstart;
        while e < bytes.len() {
            if bytes[e] == b'[' {
                depth += 1;
            } else if bytes[e] == b']' {
                depth -= 1;
                if depth == 0 {
                    e += 1;
                    break;
                }
            }
            e += 1;
        }
        e
    } else if bytes.get(vstart) == Some(&b'(') {
        let mut depth = 0i32;
        let mut e = vstart;
        while e < bytes.len() {
            if bytes[e] == b'\\' {
                e += 2;
                continue;
            }
            if bytes[e] == b'(' {
                depth += 1;
            } else if bytes[e] == b')' {
                depth -= 1;
                if depth == 0 {
                    e += 1;
                    break;
                }
            }
            e += 1;
        }
        e
    } else if bytes.get(vstart..vstart + 2) == Some(b"<<") {
        let mut depth = 0i32;
        let mut e = vstart;
        while e < bytes.len() {
            if bytes.get(e..e + 2) == Some(b"<<") {
                depth += 1;
                e += 2;
                continue;
            }
            if bytes.get(e..e + 2) == Some(b">>") {
                depth -= 1;
                e += 2;
                if depth == 0 {
                    break;
                }
                continue;
            }
            e += 1;
        }
        e
    } else {
        let mut e = vstart;
        while e < bytes.len() {
            if bytes[e] == b'/' || bytes[e] == b'>' {
                break;
            }
            e += 1;
        }
        e
    };
    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&bytes[..rel]);
    out.extend_from_slice(&bytes[vend..]);
    out
}

fn pdf_parse_rect_array(dict: &str) -> Option<[f64; 4]> {
    let pos = dict.find("/Rect")?;
    let after = &dict[pos + 5..];
    let lb = after.find('[')?;
    let rb = after[lb + 1..].find(']')?;
    let nums: Vec<f64> = after[lb + 1..lb + 1 + rb]
        .split_whitespace()
        .filter_map(|t| t.parse::<f64>().ok())
        .collect();
    if nums.len() == 4 {
        Some([nums[0], nums[1], nums[2], nums[3]])
    } else {
        None
    }
}

fn pdf_collect_acro_field_objs(doc: &PdfDocParsed) -> Vec<((u32, u32), String, String, i64)> {
    let Some(cat_ref) = doc.catalog_ref else {
        return Vec::new();
    };
    let Some(cat) = pdf_obj_index(&doc.objs, cat_ref.0, cat_ref.1) else {
        return Vec::new();
    };
    let cat_dict = pdf_dict_text(&cat.body);
    let Some(acro_ref) = pdf_parse_ref_after(&cat_dict, "AcroForm") else {
        return Vec::new();
    };
    let Some(acro) = pdf_obj_index(&doc.objs, acro_ref.0, acro_ref.1) else {
        return Vec::new();
    };
    let acro_dict = pdf_dict_text(&acro.body);
    let mut out = Vec::new();
    let mut stack: Vec<((u32, u32), String)> = pdf_parse_array_refs(&acro_dict, "Fields")
        .into_iter()
        .map(|r| (r, String::new()))
        .collect();
    let mut guard = 0usize;
    while let Some(((num, gen), prefix)) = stack.pop() {
        guard += 1;
        if guard > 2000 {
            break;
        }
        let Some(obj) = pdf_obj_index(&doc.objs, num, gen) else {
            continue;
        };
        let dict = pdf_dict_text(&obj.body);
        let own = pdf_dict_string(&dict, "T").unwrap_or_default();
        let qualified = if own.is_empty() {
            prefix.clone()
        } else if prefix.is_empty() {
            own
        } else {
            format!("{prefix}.{own}")
        };
        let kids = pdf_parse_array_refs(&dict, "Kids");
        for kid in kids.iter().rev() {
            stack.push((*kid, qualified.clone()));
        }
        let ft = pdf_dict_string(&dict, "FT").unwrap_or_default();
        let flags = pdf_dict_int(&dict, "Ff").unwrap_or(0);
        if !ft.is_empty() && !qualified.is_empty() {
            out.push(((num, gen), qualified, ft, flags));
        }
    }
    out
}

fn pdf_append_page_contents(dict: &[u8], stream_num: u32) -> Vec<u8> {
    let text = String::from_utf8_lossy(dict).into_owned();
    if let Some(r) = pdf_parse_ref_after(&text, "Contents") {
        let new_val = format!("[{} {} R {stream_num} 0 R]", r.0, r.1);
        return pdf_dict_set_value(&text.into_bytes(), "Contents", &new_val);
    }
    let arr = pdf_parse_array_refs(&text, "Contents");
    if !arr.is_empty() {
        let mut refs: Vec<String> = arr.iter().map(|(n, g)| format!("{n} {g} R")).collect();
        refs.push(format!("{stream_num} 0 R"));
        let new_val = format!("[{}]", refs.join(" "));
        return pdf_dict_set_value(&text.into_bytes(), "Contents", &new_val);
    }
    pdf_dict_set_value(&text.into_bytes(), "Contents", &format!("{stream_num} 0 R"))
}

fn pdf_build_pdf(
    docs: &[PdfDocParsed],
    page_sel: &[(usize, u32, u32)],
    rotations: &std::collections::HashMap<(usize, u32, u32), i64>,
    crops: &std::collections::HashMap<(usize, u32, u32), [f64; 4]>,
    info: &PdfInfoData,
    overlays: &std::collections::HashMap<(usize, u32, u32), Vec<(String, Option<u32>)>>,
    images: &[PdfImageXObject],
    page_images: &std::collections::HashMap<(usize, u32, u32), Vec<String>>,
) -> PdfResult<Vec<u8>> {
    // Assign new object numbers. New Pages root gets 1.
    let pages_root_new: (u32, u32) = (1, 0);
    let mut maps: Vec<std::collections::HashMap<(u32, u32), (u32, u32)>> =
        Vec::with_capacity(docs.len());
    let mut next_num: u32 = 2;
    // Info objects of every doc are recreated at the end; collect their refs to skip.
    let mut info_nums: Vec<(usize, u32, u32)> = Vec::new();
    for (di, doc) in docs.iter().enumerate() {
        if let Some((n, g)) = doc.info_ref {
            info_nums.push((di, n, g));
        }
    }
    for (di, doc) in docs.iter().enumerate() {
        let mut map: std::collections::HashMap<(u32, u32), (u32, u32)> =
            std::collections::HashMap::new();
        map.insert(doc.pages_root, pages_root_new);
        for obj in &doc.objs {
            let key = (obj.num, obj.gen);
            if key == doc.pages_root {
                continue;
            }
            if info_nums.iter().any(|(d, n, g)| *d == di && *n == obj.num && *g == obj.gen) {
                continue;
            }
            if !map.contains_key(&key) {
                map.insert(key, (next_num, 0));
                next_num += 1;
            }
        }
        maps.push(map);
    }
    let catalog_new: (u32, u32) = {
        let doc0 = &docs[0];
        match doc0.catalog_ref {
            Some(cat) => maps[0]
                .get(&cat)
                .cloned()
                .unwrap_or(pages_root_new),
            None => {
                let n = next_num;
                next_num += 1;
                (n, 0)
            }
        }
    };
    let info_new: Option<(u32, u32)> = if info.title.is_some()
        || info.author.is_some()
        || info.subject.is_some()
        || info.keywords.is_some()
    {
        let n = next_num;
        next_num += 1;
        Some((n, 0))
    } else {
        None
    };
    let has_overlays = overlays.values().any(|v| !v.is_empty());
    let overlay_font_num: Option<u32> = if has_overlays {
        let n = next_num;
        next_num += 1;
        Some(n)
    } else {
        None
    };
    let mut gs_nums: std::collections::BTreeMap<u32, u32> = std::collections::BTreeMap::new();
    let mut page_overlay_streams: std::collections::HashMap<(usize, u32, u32), (u32, Vec<u8>, Vec<(String, u32)>)> =
        std::collections::HashMap::new();
    if has_overlays {
        for (page_key, ops) in overlays {
            if ops.is_empty() {
                continue;
            }
            let mut gs_for_page: Vec<(String, u32)> = Vec::new();
            let mut content = String::from("q\n");
            for (frag, op_pct) in ops {
                if let Some(pct) = op_pct {
                    let g_num = *gs_nums.entry(*pct).or_insert_with(|| {
                        let n = next_num;
                        next_num += 1;
                        n
                    });
                    let key = format!("SAGS{pct}");
                    if !gs_for_page.iter().any(|(k, _)| k == &key) {
                        gs_for_page.push((key, g_num));
                    }
                }
                content.push_str(frag);
                if !frag.ends_with('\n') {
                    content.push('\n');
                }
            }
            content.push_str("Q\n");
            let stream_num = next_num;
            next_num += 1;
            page_overlay_streams.insert(*page_key, (stream_num, content.into_bytes(), gs_for_page));
        }
    }
    let mut image_obj_nums: std::collections::HashMap<String, (u32, Option<u32>)> =
        std::collections::HashMap::new();
    for img in images {
        let smask_num = img.smask.as_ref().map(|_| {
            let n = next_num;
            next_num += 1;
            n
        });
        let img_num = next_num;
        next_num += 1;
        image_obj_nums.insert(img.name.clone(), (img_num, smask_num));
    }
    let selected_set: std::collections::HashSet<(usize, u32, u32)> =
        page_sel.iter().cloned().collect();
    // Build object bodies keyed by new number.
    let mut bodies: std::collections::BTreeMap<u32, Vec<u8>> =
        std::collections::BTreeMap::new();
    for (di, doc) in docs.iter().enumerate() {
        for obj in &doc.objs {
            let key = (obj.num, obj.gen);
            let Some(&(new_num, _)) = maps[di].get(&key) else {
                continue;
            };
            if new_num == pages_root_new.0 {
                continue;
            }
            let dict_len = pdf_obj_dict_part(&obj.body).len();
            let dict_part = &obj.body[..dict_len];
            let stream_part = &obj.body[dict_len..];
            let mut new_dict = pdf_rewrite_refs(dict_part, &maps[di]);
            let is_selected_page = selected_set.contains(&(di, obj.num, obj.gen));
            if is_selected_page {
                if let Some(page_info) = doc.pages.iter().find(|p| p.num == obj.num && p.gen == obj.gen) {
                    let dict_text_check = String::from_utf8_lossy(&new_dict).into_owned();
                    new_dict = pdf_dict_set_value(
                        &new_dict,
                        "Parent",
                        &format!("{} {} R", pages_root_new.0, pages_root_new.1),
                    );
                    if page_info.media_box.is_some()
                        && !dict_text_check.contains("/MediaBox")
                    {
                        let b = page_info.media_box.unwrap();
                        let v = format!(
                            "[{} {} {} {}]",
                            pdf_fmt_num(b[0]),
                            pdf_fmt_num(b[1]),
                            pdf_fmt_num(b[2]),
                            pdf_fmt_num(b[3])
                        );
                        new_dict = pdf_dict_set_value(&new_dict, "MediaBox", &v);
                    }
                    if page_info.crop_box.is_some()
                        && !dict_text_check.contains("/CropBox")
                    {
                        let b = page_info.crop_box.unwrap();
                        let v = format!(
                            "[{} {} {} {}]",
                            pdf_fmt_num(b[0]),
                            pdf_fmt_num(b[1]),
                            pdf_fmt_num(b[2]),
                            pdf_fmt_num(b[3])
                        );
                        new_dict = pdf_dict_set_value(&new_dict, "CropBox", &v);
                    }
                    if let Some(rot) = rotations.get(&(di, obj.num, obj.gen)) {
                        new_dict = pdf_dict_set_value(
                            &new_dict,
                            "Rotate",
                            &rot.to_string(),
                        );
                    }
                    if let (Some(font_num), Some((stream_num, _, gs_for_page))) = (
                        overlay_font_num,
                        page_overlay_streams.get(&(di, obj.num, obj.gen)),
                    ) {
                        new_dict = pdf_inject_overlay_resources(&new_dict, font_num, gs_for_page);
                        if let Some(names) = page_images.get(&(di, obj.num, obj.gen)) {
                            let xobjs: Vec<(String, u32)> = names
                                .iter()
                                .filter_map(|nm| image_obj_nums.get(nm).map(|(n, _)| (nm.clone(), *n)))
                                .collect();
                            new_dict = pdf_inject_xobjects_resource(&new_dict, &xobjs);
                        }
                        new_dict = pdf_append_page_contents(&new_dict, *stream_num);
                    } else if page_info.rotate != 0
                        && !dict_text_check.contains("/Rotate")
                    {
                        new_dict = pdf_dict_set_value(
                            &new_dict,
                            "Rotate",
                            &page_info.rotate.to_string(),
                        );
                    }
                    if let Some(crop) = crops.get(&(di, obj.num, obj.gen)) {
                        let v = format!(
                            "[{} {} {} {}]",
                            pdf_fmt_num(crop[0]),
                            pdf_fmt_num(crop[1]),
                            pdf_fmt_num(crop[0] + crop[2]),
                            pdf_fmt_num(crop[1] + crop[3])
                        );
                        new_dict = pdf_dict_set_value(&new_dict, "CropBox", &v);
                    }
                }
            }
            let mut full: Vec<u8> = Vec::with_capacity(new_dict.len() + stream_part.len());
            full.extend_from_slice(&new_dict);
            full.extend_from_slice(stream_part);
            bodies.insert(new_num, full);
        }
    }
    // Pages root.
    let kids: Vec<String> = page_sel
        .iter()
        .map(|(di, num, gen)| {
            let mapped = maps[*di]
                .get(&(*num, *gen))
                .cloned()
                .unwrap_or((0, 0));
            format!("{} {} R", mapped.0, mapped.1)
        })
        .collect();
    bodies.insert(
        pages_root_new.0,
        format!(
            "<< /Type /Pages /Kids [{}] /Count {} >>",
            kids.join(" "),
            page_sel.len()
        )
        .into_bytes(),
    );
    // Catalog fallback.
    if docs[0].catalog_ref.is_none() {
        bodies.insert(
            catalog_new.0,
            format!(
                "<< /Type /Catalog /Pages {} {} R >>",
                pages_root_new.0, pages_root_new.1
            )
            .into_bytes(),
        );
    }
    // Info object.
    if let Some((info_num, _)) = info_new {
        let mut parts: Vec<String> = Vec::new();
        if let Some(t) = &info.title {
            parts.push(format!("/Title {}", pdf_encode_string(t)));
        }
        if let Some(a) = &info.author {
            parts.push(format!("/Author {}", pdf_encode_string(a)));
        }
        if let Some(s) = &info.subject {
            parts.push(format!("/Subject {}", pdf_encode_string(s)));
        }
        if let Some(k) = &info.keywords {
            parts.push(format!("/Keywords {}", pdf_encode_string(k)));
        }
        bodies.insert(
            info_num,
            format!("<< {} >>", parts.join(" ")).into_bytes(),
        );
    }
    if let Some(font_num) = overlay_font_num {
        bodies.insert(
            font_num,
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".to_vec(),
        );
    }
    for (pct, g_num) in &gs_nums {
        let val = format!("{:.2}", (*pct as f64) / 100.0);
        bodies.insert(
            *g_num,
            format!("<< /Type /ExtGState /ca {val} /CA {val} >>").into_bytes(),
        );
    }
    for (_key, (stream_num, content, _)) in &page_overlay_streams {
        let mut obj_body = format!("<< /Length {} >>\nstream\n", content.len()).into_bytes();
        obj_body.extend_from_slice(content);
        obj_body.extend_from_slice(b"endstream");
        bodies.insert(*stream_num, obj_body);
    }
    for img in images {
        let Some(&(img_num, smask_num)) = image_obj_nums.get(&img.name) else {
            continue;
        };
        if let (Some(snum), Some(sdata)) = (smask_num, &img.smask) {
            let mut sb = format!(
                "<< /Type /XObject /Subtype /Image /Width {} /Height {} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length {} >>\nstream\n",
                img.width,
                img.height,
                sdata.len()
            )
            .into_bytes();
            sb.extend_from_slice(sdata);
            sb.extend_from_slice(b"\nendstream");
            bodies.insert(snum, sb);
        }
        let smask_entry = smask_num
            .map(|n| format!(" /SMask {n} 0 R"))
            .unwrap_or_default();
        let mut ib = format!(
            "<< /Type /XObject /Subtype /Image /Width {} /Height {} /ColorSpace /{} /BitsPerComponent 8 /Filter /{}{} /Length {} >>\nstream\n",
            img.width,
            img.height,
            img.color_space,
            img.filter,
            smask_entry,
            img.data.len()
        )
        .into_bytes();
        ib.extend_from_slice(&img.data);
        ib.extend_from_slice(b"\nendstream");
        bodies.insert(img_num, ib);
    }
    // Serialize with xref table.
    let mut out: Vec<u8> = Vec::new();
    out.extend_from_slice(b"%PDF-1.4\n");
    let max_num = bodies.keys().max().cloned().unwrap_or(0);
    let mut offsets: std::collections::HashMap<u32, usize> = std::collections::HashMap::new();
    for (num, body) in &bodies {
        offsets.insert(*num, out.len());
        out.extend_from_slice(format!("{} 0 obj\n", num).as_bytes());
        out.extend_from_slice(body);
        if !body.ends_with(b"\n") {
            out.push(b'\n');
        }
        out.extend_from_slice(b"endobj\n");
    }
    let xref_start = out.len();
    let mut xref = String::new();
    xref.push_str(&format!("xref\n0 {}\n", max_num + 1));
    xref.push_str("0000000000 65535 f \n");
    for n in 1..=max_num {
        match offsets.get(&n) {
            Some(off) => xref.push_str(&format!("{:010} 00000 n \n", off)),
            None => xref.push_str("0000000000 65535 f \n"),
        }
    }
    out.extend_from_slice(xref.as_bytes());
    let mut trailer = format!(
        "trailer\n<< /Size {} /Root {} {} R",
        max_num + 1,
        catalog_new.0,
        catalog_new.1
    );
    if let Some((info_num, info_gen)) = info_new {
        trailer.push_str(&format!(" /Info {} {} R", info_num, info_gen));
    }
    trailer.push_str(&format!(" >>\nstartxref\n{}\n%%EOF\n", xref_start));
    out.extend_from_slice(trailer.as_bytes());
    Ok(out)
}

fn pdf_op_record(raw: &Value) -> PdfResult<Value> {
    if raw.is_object() {
        Ok(raw.clone())
    } else {
        Err(pdf_fail(
            "invalid_input",
            "An object is required.".to_string(),
        ))
    }
}

fn pdf_op_finite(op: &Value, key: &str, min: f64, max: f64) -> PdfResult<f64> {
    match op.get(key).and_then(|v| v.as_f64()) {
        Some(v) if v.is_finite() && v >= min && v <= max => Ok(v),
        _ => Err(pdf_fail(
            "invalid_input",
            format!("{} must be a finite number in range {} .. {}", key, min, max),
        )),
    }
}

pub(crate) fn execute_pdf_edit(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    // Permission gate on the resolved output path (write-class tool).
    let output_name = team_arg_string(args, "outputPath");
    if !output_name.trim().is_empty() {
        let resolved_out = resolve_against_workspace(&req.workspace, &output_name);
        if file_policy(req, std::slice::from_ref(&resolved_out), true) == Policy::Prompt
            && !ask_permission(req, tc, args, description, false)
        {
            return ("Permission denied by user".to_string(), true);
        }
    }
    let result = (|| -> PdfResult<Value> {
        let root = pdf_root_dir(&req.workspace)?;
        let name = pdf_nonempty(args, "inputPath")?;
        let (file, bytes, sha) = pdf_read_input(&name, &root)?;
        if pdf_is_signed(&bytes) {
            return Err(pdf_fail(
                "signed_document",
                "Signed PDFs cannot be edited; edits would invalidate signatures.".to_string(),
            ));
        }
        if let Some(expected) = args.get("expectedInputSha256") {
            let expected_str = match expected {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            if expected_str.to_lowercase() != sha {
                return Err(pdf_fail(
                    "hash_mismatch",
                    "Source SHA-256 does not match expectedInputSha256.".to_string(),
                ));
            }
        }
        let output = pdf_output_path(&pdf_nonempty(args, "outputPath")?, &root)?;
        if file == output {
            return Err(pdf_fail(
                "path_denied",
                "In-place edits are not allowed.".to_string(),
            ));
        }
        let operations = match args.get("operations") {
            Some(Value::Array(items)) if !items.is_empty() && items.len() <= 100 => {
                items.clone()
            }
            _ => {
                return Err(pdf_fail(
                    "invalid_input",
                    "operations must contain 1..100 typed PDF operations.".to_string(),
                ))
            }
        };
        let doc0 = pdf_doc_load(&bytes)?;
        let before_pages = doc0.pages.len() as i64;
        let mut docs: Vec<PdfDocParsed> = vec![doc0];
        let mut pages: Vec<(usize, u32, u32)> = docs[0]
            .pages
            .iter()
            .map(|p| (0usize, p.num, p.gen))
            .collect();
        let mut rotations: std::collections::HashMap<(usize, u32, u32), i64> =
            std::collections::HashMap::new();
        let mut crops: std::collections::HashMap<(usize, u32, u32), [f64; 4]> =
            std::collections::HashMap::new();
        let mut overlays: std::collections::HashMap<(usize, u32, u32), Vec<(String, Option<u32>)>> =
            std::collections::HashMap::new();
        let mut images: Vec<PdfImageXObject> = Vec::new();
        let mut page_images: std::collections::HashMap<(usize, u32, u32), Vec<String>> =
            std::collections::HashMap::new();
        let mut flatten_requested = false;
        let mut form_filled = false;
        let mut info = pdf_info_data(&docs[0]);
        let mut ops_names: Vec<String> = Vec::new();
        let current_page_info = |docs: &[PdfDocParsed],
                                 pages: &[(usize, u32, u32)],
                                 pos: usize|
         -> PdfResult<(f64, f64)> {
            let (di, num, gen) = pages[pos];
            match docs[di].pages.iter().find(|p| p.num == num && p.gen == gen) {
                Some(p) => Ok((p.width, p.height)),
                None => Err(pdf_fail(
                    "invalid_pdf",
                    "Could not open PDF: page missing.".to_string(),
                )),
            }
        };
        for raw_op in &operations {
            let op = pdf_op_record(raw_op)?;
            let kind = match op.get("op") {
                Some(Value::String(s)) if !s.trim().is_empty() => s.clone(),
                _ => {
                    return Err(pdf_fail(
                        "invalid_input",
                        "op must be a nonempty string.".to_string(),
                    ))
                }
            };
            let count_now = pages.len() as i64;
            match kind.as_str() {
                "replace_text" | "redact" => {
                    return Err(pdf_fail(
                        "unsupported_exact_edit",
                        "Covering text does not delete it. Arbitrary text replacement and secure redaction need a validated content-removal engine."
                            .to_string(),
                    ));
                }
                "rotate_pages" => {
                    let degrees_v = op
                        .get("degrees")
                        .and_then(|v| v.as_f64())
                        .ok_or_else(|| {
                            pdf_fail(
                                "invalid_input",
                                "degrees must be a finite number in range 0 .. 359".to_string(),
                            )
                        })?;
                    let angle = pdf_integer(degrees_v, "degrees", 0, 359)?;
                    if !matches!(angle, 0 | 90 | 180 | 270) {
                        return Err(pdf_fail(
                            "invalid_rotation",
                            "Rotation must be 0, 90, 180, or 270 degrees.".to_string(),
                        ));
                    }
                    let sel = pdf_optional_pages(op.get("pages"), count_now)?;
                    for pnum in sel {
                        let key = pages[(pnum - 1) as usize];
                        rotations.insert(key, angle);
                    }
                }
                "delete_pages" => {
                    let mut sel = pdf_page_numbers(op.get("pages"), count_now, "pages")?;
                    sel.sort_by(|a, b| b.cmp(a));
                    sel.dedup();
                    if sel.len() as i64 >= count_now {
                        return Err(pdf_fail(
                            "invalid_input",
                            "Cannot delete every page.".to_string(),
                        ));
                    }
                    for pnum in &sel {
                        pages.remove((*pnum - 1) as usize);
                    }
                }
                "extract_pages" | "reorder_pages" => {
                    let sel = pdf_page_numbers(op.get("pages"), count_now, "pages")?;
                    if kind == "reorder_pages" {
                        let mut sorted = sel.clone();
                        sorted.sort();
                        let unique: std::collections::HashSet<i64> =
                            sel.iter().cloned().collect();
                        if sel.len() as i64 != count_now || unique.len() != sel.len() {
                            return Err(pdf_fail(
                                "invalid_input",
                                "reorder_pages requires every original page exactly once."
                                    .to_string(),
                            ));
                        }
                    }
                    if docs.iter().any(|d| !pdf_form_fields(d).is_empty()) {
                        return Err(pdf_fail(
                            "unsupported_form_preservation",
                            "Page copying of PDFs with form fields is blocked to prevent field loss."
                                .to_string(),
                        ));
                    }
                    pages = sel.iter().map(|p| pages[(*p - 1) as usize]).collect();
                }
                "merge_pdf" | "insert_pdf" => {
                    let source_name = match op.get("sourcePath") {
                        Some(Value::String(s)) if !s.trim().is_empty() => s.clone(),
                        _ => {
                            return Err(pdf_fail(
                                "invalid_input",
                                "sourcePath must be a nonempty string.".to_string(),
                            ))
                        }
                    };
                    let (_sfile, sbytes, _ssha) = pdf_read_input(&source_name, &root)?;
                    if pdf_is_signed(&sbytes) {
                        return Err(pdf_fail(
                            "signed_document",
                            "Copying pages from signed PDFs would invalidate the signature."
                                .to_string(),
                        ));
                    }
                    let other = pdf_doc_load(&sbytes)?;
                    if !pdf_form_fields(&other).is_empty() {
                        return Err(pdf_fail(
                            "unsupported_form_preservation",
                            "Merging PDFs with forms requires field-renaming support."
                                .to_string(),
                        ));
                    }
                    if !pdf_form_fields(&docs[0]).is_empty() {
                        return Err(pdf_fail(
                            "unsupported_form_preservation",
                            "Cannot merge into a PDF containing forms with current backend."
                                .to_string(),
                        ));
                    }
                    let selected = pdf_optional_pages(op.get("pages"), other.pages.len() as i64)?;
                    if pages.len() as i64 + selected.len() as i64 > 500 {
                        return Err(pdf_fail(
                            "page_limit",
                            "Result exceeds 500 pages.".to_string(),
                        ));
                    }
                    let new_di = docs.len();
                    let mut new_pages: Vec<(usize, u32, u32)> = selected
                        .iter()
                        .map(|p| {
                            let pg = &other.pages[(*p - 1) as usize];
                            (new_di, pg.num, pg.gen)
                        })
                        .collect();
                    docs.push(other);
                    if kind == "merge_pdf" {
                        pages.extend(new_pages.drain(..));
                    } else {
                        let at_v = op.get("atPage").and_then(|v| v.as_f64()).ok_or_else(|| {
                            pdf_fail(
                                "invalid_input",
                                "atPage must be a finite number in range 1 .. 501".to_string(),
                            )
                        })?;
                        let at = pdf_integer(at_v, "atPage", 1, count_now + 1)? as usize;
                        for (off, entry) in new_pages.into_iter().enumerate() {
                            pages.insert(at - 1 + off, entry);
                        }
                    }
                }
                "crop_pages" => {
                    let x = match op.get("x") {
                        None | Some(Value::Null) => 0.0,
                        _ => pdf_op_finite(&op, "x", 0.0, f64::MAX)?,
                    };
                    let y = match op.get("y") {
                        None | Some(Value::Null) => 0.0,
                        _ => pdf_op_finite(&op, "y", 0.0, f64::MAX)?,
                    };
                    let width = pdf_op_finite(&op, "width", 1.0, f64::MAX)?;
                    let height = pdf_op_finite(&op, "height", 1.0, f64::MAX)?;
                    let sel = pdf_optional_pages(op.get("pages"), count_now)?;
                    for pnum in &sel {
                        let (pw, ph) =
                            current_page_info(&docs, &pages, (*pnum - 1) as usize)?;
                        if x + width > pw || y + height > ph {
                            return Err(pdf_fail(
                                "invalid_crop",
                                "Crop box outside page boundary.".to_string(),
                            ));
                        }
                        crops.insert(pages[(*pnum - 1) as usize], [x, y, width, height]);
                    }
                }
                "set_metadata" => {
                    if let Some(v) = op.get("title") {
                        info.title = Some(
                            team_loose_value(v).chars().take(500).collect(),
                        );
                    }
                    if let Some(v) = op.get("author") {
                        info.author = Some(
                            team_loose_value(v).chars().take(500).collect(),
                        );
                    }
                    if let Some(v) = op.get("subject") {
                        info.subject = Some(
                            team_loose_value(v).chars().take(500).collect(),
                        );
                    }
                    if let Some(v) = op.get("keywords") {
                        match v {
                            Value::Array(items)
                                if items.iter().all(|i| i.is_string()) =>
                            {
                                let words: Vec<String> = items
                                    .iter()
                                    .take(30)
                                    .filter_map(|i| i.as_str().map(|s| s.to_string()))
                                    .collect();
                                info.keywords = Some(words.join(","));
                            }
                            _ => {
                                return Err(pdf_fail(
                                    "invalid_input",
                                    "keywords must be string[].".to_string(),
                                ))
                            }
                        }
                    }
                }
                "add_text" | "watermark" | "page_numbers" => {
                    let size = match op.get("fontSize") {
                        None | Some(Value::Null) => if kind == "watermark" { 40.0 } else { 12.0 },
                        Some(_) => pdf_op_finite(&op, "fontSize", 1.0, 200.0)?,
                    };
                    let opacity = match op.get("opacity") {
                        None | Some(Value::Null) => if kind == "watermark" { 0.22 } else { 1.0 },
                        Some(_) => pdf_op_finite(&op, "opacity", 0.0, 1.0)?,
                    };
                    let color = pdf_parse_rgb(
                        op.get("color"),
                        if kind == "watermark" { [0.5, 0.5, 0.5] } else { [0.0, 0.0, 0.0] },
                    )?;
                    let rotation = match op.get("rotation") {
                        None | Some(Value::Null) => if kind == "watermark" { 35.0 } else { 0.0 },
                        Some(_) => pdf_op_finite(&op, "rotation", -180.0, 180.0)?,
                    };
                    let base_text = if kind == "page_numbers" {
                        String::new()
                    } else {
                        match op.get("text").and_then(|v| v.as_str()) {
                            Some(s) if !s.trim().is_empty() => s.to_string(),
                            _ => return Err(pdf_fail("invalid_input", "text must be a non-empty string.".to_string())),
                        }
                    };
                    if base_text.chars().count() > 12_000 {
                        return Err(pdf_fail("size_limit", "Text overlay exceeds 12,000 characters.".to_string()));
                    }
                    if !pdf_winansi_encodable(&base_text) {
                        return Err(pdf_fail(
                            "unsupported_font",
                            "Text cannot be encoded with Standard14 Helvetica (WinAnsi).".to_string(),
                        ));
                    }
                    let op_pct = if opacity < 0.999 {
                        Some((opacity.clamp(0.0, 1.0) * 100.0).round() as u32)
                    } else {
                        None
                    };
                    let sel = pdf_page_numbers(op.get("pages"), count_now, "pages")?;
                    let rad = rotation.to_radians();
                    let cos_a = rad.cos();
                    let sin_a = rad.sin();
                    for pnum in &sel {
                        let pkey = pages[(*pnum - 1) as usize];
                        let (pw, ph) = current_page_info(&docs, &pages, (*pnum - 1) as usize)?;
                        let (x, y) = if kind == "watermark" {
                            (pw * 0.23, ph * 0.5)
                        } else {
                            let xv = match op.get("x") {
                                None | Some(Value::Null) => 30.0,
                                Some(_) => pdf_op_finite(&op, "x", 0.0, 100_000.0)?,
                            };
                            let yv = match op.get("y") {
                                None | Some(Value::Null) => 30.0,
                                Some(_) => pdf_op_finite(&op, "y", 0.0, 100_000.0)?,
                            };
                            (xv, yv)
                        };
                        let label = if kind == "page_numbers" {
                            pnum.to_string()
                        } else {
                            base_text.clone()
                        };
                        let gs_cmd = op_pct
                            .map(|pct| format!("/{} gs ", pdf_gs_key(pct as f64 / 100.0)))
                            .unwrap_or_default();
                        let frag = format!(
                            "q {gs_cmd}{:.3} {:.3} {:.3} rg BT /SAF1 {} Tf {:.4} {:.4} {:.4} {:.4} {} {} Tm {} Tj ET Q",
                            color[0],
                            color[1],
                            color[2],
                            pdf_fmt_num(size),
                            cos_a,
                            sin_a,
                            -sin_a,
                            cos_a,
                            pdf_fmt_num(x),
                            pdf_fmt_num(y),
                            pdf_literal_escape(&label),
                        );
                        overlays.entry(pkey).or_default().push((frag, op_pct));
                    }
                }
                "add_rectangle" | "highlight_overlay" => {
                    let x = pdf_op_finite(&op, "x", 0.0, 100_000.0)?;
                    let y = pdf_op_finite(&op, "y", 0.0, 100_000.0)?;
                    let width = pdf_op_finite(&op, "width", 0.1, 100_000.0)?;
                    let height = pdf_op_finite(&op, "height", 0.1, 100_000.0)?;
                    let opacity = match op.get("opacity") {
                        None | Some(Value::Null) => if kind == "highlight_overlay" { 0.3 } else { 1.0 },
                        Some(_) => pdf_op_finite(&op, "opacity", 0.0, 1.0)?,
                    };
                    let color = pdf_parse_rgb(
                        op.get("color"),
                        if kind == "highlight_overlay" { [1.0, 0.95, 0.0] } else { [1.0, 1.0, 1.0] },
                    )?;
                    let op_pct = if opacity < 0.999 {
                        Some((opacity.clamp(0.0, 1.0) * 100.0).round() as u32)
                    } else {
                        None
                    };
                    let sel = pdf_page_numbers(op.get("pages"), count_now, "pages")?;
                    for pnum in &sel {
                        let pkey = pages[(*pnum - 1) as usize];
                        let (pw, ph) = current_page_info(&docs, &pages, (*pnum - 1) as usize)?;
                        if x + width > pw || y + height > ph {
                            return Err(pdf_fail(
                                "invalid_rectangle",
                                "Rectangle outside page boundary.".to_string(),
                            ));
                        }
                        let gs_cmd = op_pct
                            .map(|pct| format!("/{} gs ", pdf_gs_key(pct as f64 / 100.0)))
                            .unwrap_or_default();
                        let frag = format!(
                            "q {gs_cmd}{:.3} {:.3} {:.3} rg {} {} {} {} re f Q",
                            color[0],
                            color[1],
                            color[2],
                            pdf_fmt_num(x),
                            pdf_fmt_num(y),
                            pdf_fmt_num(width),
                            pdf_fmt_num(height),
                        );
                        overlays.entry(pkey).or_default().push((frag, op_pct));
                    }
                }
                "add_image" => {
                    let img_name_arg = pdf_nonempty(&op, "imagePath")?;
                    let img_path = pdf_input_path(&img_name_arg, &root)?;
                    let xobj_name = format!("SAIM{}", images.len());
                    let xobj = pdf_load_image_xobject(&img_path, xobj_name.clone())?;
                    let x = match op.get("x") {
                        None | Some(Value::Null) => 0.0,
                        Some(_) => pdf_op_finite(&op, "x", 0.0, 100_000.0)?,
                    };
                    let y = match op.get("y") {
                        None | Some(Value::Null) => 0.0,
                        Some(_) => pdf_op_finite(&op, "y", 0.0, 100_000.0)?,
                    };
                    let width = match op.get("width") {
                        None | Some(Value::Null) => xobj.width as f64,
                        Some(_) => pdf_op_finite(&op, "width", 1.0, 100_000.0)?,
                    };
                    let height = match op.get("height") {
                        None | Some(Value::Null) => xobj.height as f64,
                        Some(_) => pdf_op_finite(&op, "height", 1.0, 100_000.0)?,
                    };
                    let opacity = match op.get("opacity") {
                        None | Some(Value::Null) => 1.0,
                        Some(_) => pdf_op_finite(&op, "opacity", 0.0, 1.0)?,
                    };
                    let op_pct = if opacity < 0.999 {
                        Some((opacity.clamp(0.0, 1.0) * 100.0).round() as u32)
                    } else {
                        None
                    };
                    let gs_cmd = op_pct
                        .map(|pct| format!("/{} gs ", pdf_gs_key(pct as f64 / 100.0)))
                        .unwrap_or_default();
                    let sel = pdf_page_numbers(op.get("pages"), count_now, "pages")?;
                    for pnum in &sel {
                        let pkey = pages[(*pnum - 1) as usize];
                        let (pw, ph) = current_page_info(&docs, &pages, (*pnum - 1) as usize)?;
                        if x + width > pw || y + height > ph {
                            return Err(pdf_fail(
                                "invalid_rectangle",
                                "Image outside page boundary.".to_string(),
                            ));
                        }
                        let frag = format!(
                            "q {gs_cmd}{} 0 0 {} {} {} cm /{xobj_name} Do Q",
                            pdf_fmt_num(width),
                            pdf_fmt_num(height),
                            pdf_fmt_num(x),
                            pdf_fmt_num(y),
                        );
                        overlays.entry(pkey).or_default().push((frag, op_pct));
                        page_images.entry(pkey).or_default().push(xobj_name.clone());
                    }
                    images.push(xobj);
                }
                "fill_form" => {
                    let field_name = pdf_nonempty(&op, "field")?;
                    if field_name.chars().count() > 255 {
                        return Err(pdf_fail(
                            "invalid_input",
                            "Form field name exceeds 255 characters.".to_string(),
                        ));
                    }
                    if let Some(cat_ref) = docs[0].catalog_ref {
                        if let Some(cat) = pdf_obj_index(&docs[0].objs, cat_ref.0, cat_ref.1) {
                            let cat_dict = pdf_dict_text(&cat.body);
                            if let Some(acro_ref) = pdf_parse_ref_after(&cat_dict, "AcroForm") {
                                if let Some(acro) = pdf_obj_index(&docs[0].objs, acro_ref.0, acro_ref.1) {
                                    if pdf_dict_text(&acro.body).contains("/XFA") {
                                        return Err(pdf_fail(
                                            "unsupported_xfa",
                                            "XFA forms require a separate, XFA-aware engine; no mutation published.".to_string(),
                                        ));
                                    }
                                }
                            }
                        }
                    }
                    let fields = pdf_collect_acro_field_objs(&docs[0]);
                    let Some(((fnum, fgen), _qname, ft, flags)) = fields
                        .into_iter()
                        .find(|(_, q, _, _)| q == &field_name)
                    else {
                        return Err(pdf_fail(
                            "field_not_found",
                            "The requested form field was not found.".to_string(),
                        ));
                    };
                    if flags & 1 != 0 {
                        return Err(pdf_fail(
                            "form_readonly",
                            "Cannot modify a read-only PDF form field.".to_string(),
                        ));
                    }
                    if ft == "Sig" {
                        return Err(pdf_fail(
                            "unsupported_signature",
                            "A signature field cannot be filled as a regular form.".to_string(),
                        ));
                    }
                    let val = op.get("value").cloned().unwrap_or(Value::Null);
                    let (new_v, new_as): (String, Option<&'static str>) = match ft.as_str() {
                        "Tx" => {
                            let Some(s) = val.as_str() else {
                                return Err(pdf_fail(
                                    "invalid_form_value",
                                    "A text field requires a string no longer than 12000 characters.".to_string(),
                                ));
                            };
                            if s.chars().count() > 12_000 {
                                return Err(pdf_fail(
                                    "invalid_form_value",
                                    "A text field requires a string no longer than 12000 characters.".to_string(),
                                ));
                            }
                            if (flags & 2 != 0) && s.trim().is_empty() {
                                return Err(pdf_fail(
                                    "invalid_form_value",
                                    "A required text field cannot be empty.".to_string(),
                                ));
                            }
                            (pdf_encode_string(s), None)
                        }
                        "Btn" => {
                            let Some(b) = val.as_bool() else {
                                return Err(pdf_fail(
                                    "invalid_form_value",
                                    "Checkbox requires a boolean true or false.".to_string(),
                                ));
                            };
                            let nm = if b { "/Yes" } else { "/Off" };
                            (nm.to_string(), Some(if b { "/Yes" } else { "/Off" }))
                        }
                        _ => {
                            return Err(pdf_fail(
                                "unsupported_form",
                                "Unsupported form field type for native slice fill_form.".to_string(),
                            ));
                        }
                    };
                    if let Some(obj) = docs[0]
                        .objs
                        .iter_mut()
                        .find(|o| o.num == fnum && o.gen == fgen)
                    {
                        let mut updated = pdf_dict_set_value(&obj.body, "V", &new_v);
                        if let Some(as_val) = new_as {
                            updated = pdf_dict_set_value(&updated, "AS", as_val);
                        }
                        obj.body = updated;
                    }
                    if let Some(cat_ref) = docs[0].catalog_ref {
                        let acro_ref = pdf_obj_index(&docs[0].objs, cat_ref.0, cat_ref.1)
                            .and_then(|c| pdf_parse_ref_after(&pdf_dict_text(&c.body), "AcroForm"));
                        if let Some((an, ag)) = acro_ref {
                            if let Some(acro) = docs[0]
                                .objs
                                .iter_mut()
                                .find(|o| o.num == an && o.gen == ag)
                            {
                                acro.body = pdf_dict_set_value(&acro.body, "NeedAppearances", "true");
                            }
                        }
                    }
                    form_filled = true;
                }
                "flatten_forms" => {
                    if let Some(cat_ref) = docs[0].catalog_ref {
                        if let Some(cat) = pdf_obj_index(&docs[0].objs, cat_ref.0, cat_ref.1) {
                            let cat_dict = pdf_dict_text(&cat.body);
                            if let Some(acro_ref) = pdf_parse_ref_after(&cat_dict, "AcroForm") {
                                if let Some(acro) = pdf_obj_index(&docs[0].objs, acro_ref.0, acro_ref.1) {
                                    if pdf_dict_text(&acro.body).contains("/XFA") {
                                        return Err(pdf_fail(
                                            "unsupported_xfa",
                                            "Dynamic XFA forms cannot be safely flattened.".to_string(),
                                        ));
                                    }
                                }
                            }
                        }
                    }
                    let fields = pdf_collect_acro_field_objs(&docs[0]);
                    if fields.iter().any(|(_, _, ft, _)| ft == "Sig") {
                        return Err(pdf_fail(
                            "unsupported_signature",
                            "Flattening a PDF with a signature field requires a signature-aware engine.".to_string(),
                        ));
                    }
                    let field_refs: std::collections::HashSet<(u32, u32)> =
                        fields.iter().map(|(r, _, _, _)| *r).collect();
                    // Bake field values onto owning page contents using Helvetica.
                    for ((fnum, fgen), _qname, ft, _) in &fields {
                        let Some(obj) = pdf_obj_index(&docs[0].objs, *fnum, *fgen) else {
                            continue;
                        };
                        let dict = pdf_dict_text(&obj.body);
                        let Some(rect) = pdf_parse_rect_array(&dict) else {
                            continue;
                        };
                        let raw_val = if ft == "Btn" {
                            if dict.contains("/V /Yes") || dict.contains("/AS /Yes") {
                                "[X]".to_string()
                            } else {
                                String::new()
                            }
                        } else {
                            pdf_dict_string(&dict, "V").unwrap_or_default()
                        };
                        if raw_val.is_empty() || !pdf_winansi_encodable(&raw_val) {
                            continue;
                        }
                        let owner_page = pdf_parse_ref_after(&dict, "P")
                            .map(|r| (0usize, r.0, r.1))
                            .or_else(|| {
                                pages.iter().copied().find(|&(di, pnum, pgen)| {
                                    if di != 0 {
                                        return false;
                                    }
                                    pdf_obj_index(&docs[0].objs, pnum, pgen)
                                        .map(|p| {
                                            let pd = pdf_dict_text(&p.body);
                                            pdf_parse_array_refs(&pd, "Annots")
                                                .iter()
                                                .any(|a| *a == (*fnum, *fgen))
                                        })
                                        .unwrap_or(false)
                                })
                            })
                            .or_else(|| pages.first().copied());
                        if let Some(pkey) = owner_page {
                            let h = (rect[3] - rect[1]).abs().max(10.0);
                            let font_size = (h * 0.65).clamp(7.0, 14.0);
                            let tx = rect[0].min(rect[2]) + 2.0;
                            let ty = rect[1].min(rect[3]) + ((h - font_size) / 2.0).max(1.0);
                            let frag = format!(
                                "q 0.000 0.000 0.000 rg BT /SAF1 {} Tf 1 0 0 1 {} {} Tm {} Tj ET Q",
                                pdf_fmt_num(font_size),
                                pdf_fmt_num(tx),
                                pdf_fmt_num(ty),
                                pdf_encode_string(&raw_val),
                            );
                            overlays.entry(pkey).or_default().push((frag, None));
                        }
                    }
                    // Strip widget annotations from page /Annots arrays.
                    for &(_, pnum, pgen) in &pages {
                        if let Some(pobj) = docs[0]
                            .objs
                            .iter_mut()
                            .find(|o| o.num == pnum && o.gen == pgen)
                        {
                            let pd = pdf_dict_text(&pobj.body);
                            let annots = pdf_parse_array_refs(&pd, "Annots");
                            if !annots.is_empty() {
                                let kept: Vec<String> = annots
                                    .into_iter()
                                    .filter(|r| !field_refs.contains(r))
                                    .map(|(n, g)| format!("{n} {g} R"))
                                    .collect();
                                if kept.is_empty() {
                                    pobj.body = pdf_dict_remove_key(&pobj.body, "Annots");
                                } else {
                                    pobj.body = pdf_dict_set_value(
                                        &pobj.body,
                                        "Annots",
                                        &format!("[{}]", kept.join(" ")),
                                    );
                                }
                            }
                        }
                    }
                    // Remove /AcroForm from catalog so no interactive fields remain.
                    if let Some(cat_ref) = docs[0].catalog_ref {
                        if let Some(cat) = docs[0]
                            .objs
                            .iter_mut()
                            .find(|o| o.num == cat_ref.0 && o.gen == cat_ref.1)
                        {
                            cat.body = pdf_dict_remove_key(&cat.body, "AcroForm");
                        }
                    }
                    flatten_requested = true;
                }
                _ => {
                    return Err(pdf_fail(
                        "unsupported_operation",
                        format!("Unknown PDF operation: {}", kind),
                    ));
                }
            }
            ops_names.push(kind);
            if pages.len() > 500 {
                return Err(pdf_fail(
                    "page_limit",
                    "Output exceeds 500 pages.".to_string(),
                ));
            }
        }
        if args.get("dryRun").and_then(|v| v.as_bool()).unwrap_or(false) {
            return Ok(serde_json::json!({
                "status": "preview",
                "inputSha256": sha,
                "inputPageCount": before_pages,
                "outputPageCount": pages.len(),
                "operations": ops_names,
                "outputWritten": false,
            }));
        }
        let fresh = std::fs::read(&file).unwrap_or_default();
        if pdf_sha_bytes(&fresh) != sha {
            return Err(pdf_fail(
                "hash_mismatch",
                "Source changed during editing; no PDF published.".to_string(),
            ));
        }
        let built = pdf_build_pdf(
            &docs,
            &pages,
            &rotations,
            &crops,
            &info,
            &overlays,
            &images,
            &page_images,
        )?;
        let checked = pdf_doc_load(&built)?;
        if flatten_requested && !pdf_form_fields(&checked).is_empty() {
            return Err(pdf_fail(
                "form_verification_failed",
                "Flattened PDF still contains interactive form fields.".to_string(),
            ));
        }
        let form_verification = if flatten_requested || form_filled {
            "verified"
        } else {
            "not_applicable"
        };
        let output_sha = pdf_publish(&output, &built)?;
        let warnings: Vec<Value> = if ops_names
            .iter()
            .any(|s| s == "reorder_pages" || s == "extract_pages")
        {
            vec![Value::String(
                "Page copying can omit some interactive PDF structures. Inspect any bookmarks/links manually."
                    .to_string(),
            )]
        } else {
            Vec::new()
        };
        Ok(serde_json::json!({
            "status": "verified",
            "inputPath": file,
            "outputPath": output,
            "inputSha256": sha,
            "outputSha256": output_sha,
            "inputPageCount": before_pages,
            "outputPageCount": checked.pages.len(),
            "operations": ops_names,
            "outputWritten": true,
            "formVerification": form_verification,
            "warnings": warnings,
            "verificationScopes": {
                "pdfParse": "verified",
                "pageStructure": "verified",
                "visualLayout": "not_verified",
                "originalContentStreams": "not_verified",
            },
        }))
    })();
    pdf_wrap_result(result)
}

pub(crate) fn execute_pdf_split(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let prefix_arg = team_arg_string(args, "outputPrefix");
    if !prefix_arg.trim().is_empty() {
        let resolved_out = resolve_against_workspace(
            &req.workspace,
            &format!("{}-part-1.pdf", prefix_arg),
        );
        if file_policy(req, std::slice::from_ref(&resolved_out), true) == Policy::Prompt
            && !ask_permission(req, tc, args, description, false)
        {
            return ("Permission denied by user".to_string(), true);
        }
    }
    let result = (|| -> PdfResult<Value> {
        let root = pdf_root_dir(&req.workspace)?;
        let name = pdf_nonempty(args, "inputPath")?;
        let (_file, bytes, sha) = pdf_read_input(&name, &root)?;
        if pdf_is_signed(&bytes) {
            return Err(pdf_fail(
                "signed_document",
                "Splitting signed PDFs invalidates signatures.".to_string(),
            ));
        }
        let doc = pdf_doc_load(&bytes)?;
        if !pdf_form_fields(&doc).is_empty() {
            return Err(pdf_fail(
                "unsupported_form_preservation",
                "Splitting PDFs containing forms requires field preservation.".to_string(),
            ));
        }
        let (groups_raw, _is_array) = match args.get("groups") {
            Some(Value::Array(items)) if !items.is_empty() && items.len() <= 20 => {
                (items.clone(), true)
            }
            _ => {
                return Err(pdf_fail(
                    "invalid_input",
                    "groups must be 1..20 arrays of page numbers.".to_string(),
                ))
            }
        };
        let prefix = pdf_nonempty(args, "outputPrefix")?;
        let mut outputs: Vec<String> = Vec::new();
        for i in 0..groups_raw.len() {
            outputs.push(pdf_output_path(&format!("{}-part-{}.pdf", prefix, i + 1), &root)?);
        }
        let docs = vec![doc.clone()];
        let mut staged: Vec<Vec<u8>> = Vec::new();
        let mut counts: Vec<i64> = Vec::new();
        for group in &groups_raw {
            let pages_sel = pdf_page_numbers(Some(group), doc.pages.len() as i64, "pages")?;
            let sel: Vec<(usize, u32, u32)> = pages_sel
                .iter()
                .map(|p| {
                    let pg = &doc.pages[(*p - 1) as usize];
                    (0usize, pg.num, pg.gen)
                })
                .collect();
            let info = pdf_info_data(&doc);
            let built = pdf_build_pdf(
                &docs,
                &sel,
                &std::collections::HashMap::new(),
                &std::collections::HashMap::new(),
                &info,
                &std::collections::HashMap::new(),
                &[],
                &std::collections::HashMap::new(),
            )?;
            let _checked = pdf_doc_load(&built)?;
            counts.push(pages_sel.len() as i64);
            staged.push(built);
        }
        let mut files: Vec<Value> = Vec::new();
        let mut publish_result: PdfResult<()> = Ok(());
        for (i, out_path) in outputs.iter().enumerate() {
            match pdf_publish(out_path, &staged[i]) {
                Ok(out_sha) => {
                    files.push(serde_json::json!({
                        "path": out_path,
                        "sha256": out_sha,
                        "pageCount": counts[i],
                    }));
                }
                Err(e) => {
                    publish_result = Err(e);
                    break;
                }
            }
        }
        if let Err(e) = publish_result {
            for item in &files {
                if let (Some(p), Some(s)) = (
                    item.get("path").and_then(|v| v.as_str()),
                    item.get("sha256").and_then(|v| v.as_str()),
                ) {
                    if let Ok(existing) = std::fs::read(p) {
                        if pdf_sha_bytes(&existing) == s {
                            let _ = std::fs::remove_file(p);
                        }
                    }
                }
            }
            return Err(e);
        }
        Ok(serde_json::json!({
            "status": "verified",
            "inputSha256": sha,
            "files": files,
        }))
    })();
    pdf_wrap_result(result)
}

#[cfg(test)]
mod raster_forensics_tests {
    use super::pdf_verify_raster_forensics;

    fn build_min_pdf(catalog_extra: &str, info_extra: &str, page_extra: &str) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"%PDF-1.4\n");
        let mut offsets = vec![0usize];
        let mut push_obj = |n: u32, body: &str| {
            offsets.push(out.len());
            out.extend_from_slice(format!("{n} 0 obj\n{body}\nendobj\n").as_bytes());
        };
        push_obj(1, &format!("<< /Type /Catalog /Pages 2 0 R{catalog_extra} >>"));
        push_obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
        push_obj(3, &format!("<< /Type /Page /Parent 2 0 R /Resources 4 0 R{page_extra} >>"));
        push_obj(4, "<< /XObject << /Im0 5 0 R >> >>");
        push_obj(5, "<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /Length 0 >>\nstream\n\nendstream");
        push_obj(
            6,
            &format!("<< /Producer (SuperAgent secure raster redaction) /Creator (SuperAgent secure raster redaction){info_extra} >>"),
        );
        let xref_pos = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", offsets.len()).as_bytes());
        for off in &offsets[1..] {
            out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!("trailer\n<< /Size {} /Root 1 0 R /Info 6 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n", offsets.len())
                .as_bytes(),
        );
        out
    }

    #[test]
    fn forensic_audit_accepts_clean_image_pdf_and_rejects_forbidden_structures() {
        let clean = build_min_pdf("", "", "");
        let report = pdf_verify_raster_forensics(&clean, 1).expect("clean pdf passes");
        assert_eq!(report["catalogForbiddenEntries"], 0);
        assert_eq!(report["imageXObjects"], 1);
        assert_eq!(report["sourceDescriptiveMetadataCopied"], false);

        let with_open_action = build_min_pdf(" /OpenAction 3 0 R", "", "");
        assert!(pdf_verify_raster_forensics(&with_open_action, 1).is_err());

        let with_title = build_min_pdf("", " /Title (Secret)", "");
        assert!(pdf_verify_raster_forensics(&with_title, 1).is_err());

        let with_annot = build_min_pdf("", "", " /Annots [5 0 R]");
        assert!(pdf_verify_raster_forensics(&with_annot, 1).is_err());
    }

    #[test]
    fn parses_xref_stream_and_compressed_objstm() {
        use std::io::Write as _;
        let body1 = b"<< /Type /Catalog /Pages 2 0 R >>\n";
        let body2 = b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>\n";
        let body3 = b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\n";
        let off2 = body1.len();
        let off3 = off2 + body2.len();
        let header = format!("1 0 2 {off2} 3 {off3} ");
        let mut stm_plain = header.as_bytes().to_vec();
        stm_plain.extend_from_slice(body1);
        stm_plain.extend_from_slice(body2);
        stm_plain.extend_from_slice(body3);

        let mut enc = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(&stm_plain).unwrap();
        let compressed = enc.finish().unwrap();

        let mut pdf = b"%PDF-1.5\n".to_vec();
        pdf.extend_from_slice(
            format!(
                "4 0 obj\n<< /Type /ObjStm /N 3 /First {} /Filter /FlateDecode /Length {} >>\nstream\n",
                header.len(),
                compressed.len()
            )
            .as_bytes(),
        );
        pdf.extend_from_slice(&compressed);
        pdf.extend_from_slice(b"\nendstream\nendobj\n");
        pdf.extend_from_slice(b"5 0 obj\n<< /Producer (ObjStmTest) >>\nendobj\n");
        let xref_off = pdf.len();
        pdf.extend_from_slice(
            b"6 0 obj\n<< /Type /XRef /Size 7 /W [1 2 1] /Root 1 0 R /Info 5 0 R /Length 0 >>\nstream\n\nendstream\nendobj\n",
        );
        pdf.extend_from_slice(format!("startxref\n{xref_off}\n%%EOF\n").as_bytes());

        let doc = match super::pdf_parse_doc(&pdf) {
            Ok(d) => d,
            Err(e) => panic!("xref+objstm pdf should parse: {}", e.message),
        };
        assert_eq!(doc.pages.len(), 1);
        assert_eq!(doc.catalog_ref, Some((1, 0)));
        assert_eq!(doc.info_ref, Some((5, 0)));
    }

    #[test]
    fn pdf_build_injects_overlay_font_gstate_and_contents() {
        let base = build_min_pdf("", "", "");
        let doc = match super::pdf_parse_doc(&base) {
            Ok(d) => d,
            Err(e) => panic!("{}", e.message),
        };
        let p = &doc.pages[0];
        let pkey = (0usize, p.num, p.gen);
        let mut overlays: std::collections::HashMap<(usize, u32, u32), Vec<(String, Option<u32>)>> =
            std::collections::HashMap::new();
        overlays.insert(
            pkey,
            vec![
                ("q /SAGS30 gs 1.000 0.950 0.000 rg 10 10 50 20 re f Q".to_string(), Some(30)),
                ("q 0.000 0.000 0.000 rg BT /SAF1 12 Tf 1 0 0 1 30 30 Tm (Hello • ™) Tj ET Q".to_string(), None),
            ],
        );
        let info = super::PdfInfoData {
            title: None,
            author: None,
            subject: None,
            keywords: None,
        };
        let built = match super::pdf_build_pdf(
            &[doc],
            &[pkey],
            &std::collections::HashMap::new(),
            &std::collections::HashMap::new(),
            &info,
            &overlays,
            &[],
            &std::collections::HashMap::new(),
        ) {
            Ok(b) => b,
            Err(e) => panic!("{}", e.message),
        };
        let text = String::from_utf8_lossy(&built);
        assert!(text.contains("/BaseFont /Helvetica /Encoding /WinAnsiEncoding"), "{text}");
        assert!(text.contains("/Type /ExtGState /ca 0.30 /CA 0.30"), "{text}");
        assert!(text.contains("/SAF1"), "{text}");
        assert!(text.contains("/SAGS30 gs"), "{text}");
        assert!(super::pdf_winansi_encodable("Hello • ™"));
        assert!(super::pdf_parse_doc(&built).is_ok());
    }

    #[test]
    fn pdf_embeds_png_image_xobject_and_flattens_acroform_text() {
        // 1. Encode a tiny 2x2 RGBA PNG with transparency via `image` crate.
        let dir = std::env::temp_dir().join(format!("sa_pdf_u122_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let png_path = dir.join("dot.png");
        let mut rgba = image::RgbaImage::new(2, 2);
        rgba.put_pixel(0, 0, image::Rgba([255, 0, 0, 128]));
        rgba.put_pixel(1, 1, image::Rgba([0, 255, 0, 255]));
        rgba.save(&png_path).unwrap();
        let xobj = match super::pdf_load_image_xobject(&png_path.to_string_lossy(), "SAIM0".to_string()) {
            Ok(x) => x,
            Err(e) => panic!("{}", e.message),
        };
        assert_eq!(xobj.width, 2);
        assert_eq!(xobj.height, 2);
        assert_eq!(xobj.filter, "FlateDecode");
        assert!(xobj.smask.is_some());

        // 2. Embed into minimal PDF and verify XObject + SMask objects exist.
        let base = build_min_pdf("", "", "");
        let doc = match super::pdf_parse_doc(&base) {
            Ok(d) => d,
            Err(e) => panic!("{}", e.message),
        };
        let pkey = (0usize, doc.pages[0].num, doc.pages[0].gen);
        let mut overlays = std::collections::HashMap::new();
        overlays.insert(pkey, vec![("q 20 0 0 20 10 10 cm /SAIM0 Do Q".to_string(), None)]);
        let mut page_images = std::collections::HashMap::new();
        page_images.insert(pkey, vec!["SAIM0".to_string()]);
        let info = super::PdfInfoData { title: None, author: None, subject: None, keywords: None };
        let built = match super::pdf_build_pdf(&[doc], &[pkey], &std::collections::HashMap::new(), &std::collections::HashMap::new(), &info, &overlays, &[xobj], &page_images) {
            Ok(b) => b,
            Err(e) => panic!("{}", e.message),
        };
        let text = String::from_utf8_lossy(&built);
        assert!(text.contains("/Subtype /Image"), "{text}");
        assert!(text.contains("/SMask "), "{text}");
        assert!(text.contains("/XObject << /SAIM0 "), "{text}");
        assert!(super::pdf_parse_doc(&built).is_ok());

        // 3. Verify pdf_dict_remove_key strips /AcroForm cleanly.
        let cat = b"<< /Type /Catalog /Pages 2 0 R /AcroForm 5 0 R >>";
        let stripped = String::from_utf8_lossy(&super::pdf_dict_remove_key(cat, "AcroForm")).into_owned();
        assert!(!stripped.contains("/AcroForm") && stripped.contains("/Pages 2 0 R"), "{stripped}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
