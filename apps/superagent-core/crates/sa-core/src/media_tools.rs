// Media tool family (TS slices 24+ port): inspect/capabilities/plan,
// transform/convert/batch over ffmpeg/ffprobe + python backends.
use std::path::Path;

use serde_json::Value;

use crate::document_tools::{
    csv_escape, xlsx_shared_strings, xlsx_sheet_rows, xlsx_to_sheets, zip_entry, zip_read_entries,
};
use crate::pdf_tools::{
    pdf_doc_load, pdf_fmt_num, pdf_root_dir, pdf_sha_bytes, pdf_within, strip_extended_prefix, PdfFail,
};
use crate::host::{
    ask_permission, file_policy, path_last_segment, rand_hex, resolve_against_workspace, session_granted, slash_norm_path, team_arg_string, yolo_mode,
    Policy, ToolCallAccum, TurnRequest,
};

struct MediaFail {
    code: String,
    message: String,
}

type MediaResult<T> = Result<T, MediaFail>;

const JPEG_ALPHA_FLATTEN_WHITE: &str = "format=rgba,split[fg][bg];[bg]drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill[bgw];[bgw][fg]overlay=format=auto,format=yuvj420p";

fn media_fail(code: &str, message: String) -> MediaFail {
    MediaFail {
        code: code.to_string(),
        message,
    }
}

impl From<PdfFail> for MediaFail {
    fn from(e: PdfFail) -> Self {
        MediaFail {
            code: e.code,
            message: e.message,
        }
    }
}

fn media_has_prefix(bytes: &[u8], prefix: &[u8]) -> bool {
    bytes.len() >= prefix.len() && &bytes[..prefix.len()] == prefix
}

fn media_check_signature(header: &[u8], ext: &str) -> bool {
    match ext {
        ".png" => media_has_prefix(
            header,
            &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
        ),
        ".jpg" | ".jpeg" => media_has_prefix(header, &[0xff, 0xd8, 0xff]),
        ".gif" => {
            header.len() >= 6
                && (&header[..6] == b"GIF89a" || &header[..6] == b"GIF87a")
        }
        ".bmp" => media_has_prefix(header, b"BM"),
        ".tif" | ".tiff" => {
            media_has_prefix(header, &[0x49, 0x49, 0x2a, 0x00])
                || media_has_prefix(header, &[0x4d, 0x4d, 0x00, 0x2a])
        }
        ".webp" => {
            header.len() >= 12
                && &header[0..4] == b"RIFF"
                && &header[8..12] == b"WEBP"
        }
        ".avif" => {
            header.len() >= 12
                && &header[4..8] == b"ftyp"
                && (String::from_utf8_lossy(&header[8..16.min(header.len())])
                    .contains("avif")
                    || String::from_utf8_lossy(&header[8..32.min(header.len())])
                        .contains("avif"))
        }
        _ => false,
    }
}

const MEDIA_RASTERS: &[&str] = &[
    ".png", ".jpg", ".jpeg", ".webp", ".avif", ".tif", ".tiff", ".bmp", ".gif",
];
const MEDIA_OFFICE_PARTS: &[(&str, &str)] = &[
    (".docx", "word/document.xml"),
    (".xlsx", "xl/workbook.xml"),
    (".pptx", "ppt/presentation.xml"),
];

fn media_inspect_format(file: &str, maximum_size: u64) -> MediaResult<String> {
    let ext = {
        let base = path_last_segment(&slash_norm_path(file));
        match base.rfind('.') {
            Some(idx) => base[idx..].to_lowercase(),
            None => String::new(),
        }
    };
    let is_raster = MEDIA_RASTERS.contains(&ext.as_str());
    let office_part = MEDIA_OFFICE_PARTS
        .iter()
        .find(|(e, _)| *e == ext)
        .map(|(_, part)| *part);
    if !is_raster
        && office_part.is_none()
        && !matches!(ext.as_str(), ".pdf" | ".csv" | ".tsv")
    {
        return Err(media_fail(
            "unsupported_format",
            format!("Unsupported media extension: {ext}"),
        ));
    }
    let meta = std::fs::metadata(file).map_err(|_| {
        media_fail(
            "input_invalid",
            "Media file size is empty or exceeds its bounded limit".to_string(),
        )
    })?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > maximum_size {
        return Err(media_fail(
            "input_invalid",
            "Media file size is empty or exceeds its bounded limit".to_string(),
        ));
    }
    if is_raster {
        let header = read_file_prefix(file, 32);
        if !media_check_signature(&header, &ext) {
            return Err(media_fail(
                "invalid_signature",
                "Raster signature does not match declared extension".to_string(),
            ));
        }
        return Ok(ext);
    }
    if ext == ".pdf" {
        let header = read_file_prefix(file, 32);
        if !media_has_prefix(&header, b"%PDF-") {
            return Err(media_fail(
                "invalid_signature",
                "Invalid PDF header".to_string(),
            ));
        }
        return Ok(ext);
    }
    if let Some(required_part) = office_part {
        let bytes = std::fs::read(file)
            .map_err(|e| media_fail("input_invalid", e.to_string()))?;
        if !media_has_prefix(&bytes, &[0x50, 0x4b, 0x03, 0x04]) {
            return Err(media_fail(
                "invalid_signature",
                "Office document must start with a ZIP local-file header".to_string(),
            ));
        }
        let entries = zip_read_entries(&bytes).map_err(|_| {
            media_fail(
                "invalid_archive",
                "Office container lacks a valid ZIP end-of-directory".to_string(),
            )
        })?;
        if entries.len() > 4000 || entries.is_empty() {
            return Err(media_fail(
                "archive_limit_exceeded",
                "Office ZIP entry count exceeds limit".to_string(),
            ));
        }
        let names: Vec<String> = entries
            .iter()
            .map(|(n, _)| n.to_lowercase())
            .collect();
        if !names.iter().any(|n| n == "[content_types].xml")
            || !names.iter().any(|n| n == required_part)
        {
            return Err(media_fail(
                "invalid_office_document",
                format!(
                    "OpenXML container lacks required {} document parts",
                    ext
                ),
            ));
        }
        return Ok(ext);
    }
    // csv/tsv utf8 check
    let bytes = std::fs::read(file)
        .map_err(|e| media_fail("input_invalid", e.to_string()))?;
    match std::str::from_utf8(&bytes) {
        Ok(text) => {
            if text.contains('\u{0}') {
                Err(media_fail(
                    "invalid_text",
                    "Delimited text file contains NUL bytes".to_string(),
                ))
            } else {
                Ok(ext)
            }
        }
        Err(_) => Err(media_fail(
            "invalid_text",
            "Delimited text must contain valid UTF-8".to_string(),
        )),
    }
}

fn read_file_prefix(file: &str, n: usize) -> Vec<u8> {
    use std::io::Read as _;
    let mut buf = vec![0u8; n];
    if let Ok(mut f) = std::fs::File::open(file) {
        let read = f.read(&mut buf).unwrap_or(0);
        buf.truncate(read);
    }
    buf
}

fn media_scoped_path(
    workspace: &str,
    raw: &str,
    must_exist: bool,
) -> MediaResult<String> {
    let root = pdf_root_dir(workspace).map_err(|e| media_fail("path_outside_workspace", e.message))?;
    let requested = resolve_against_workspace(&root, raw);
    if !pdf_within(&root, &requested) {
        return Err(media_fail(
            "path_outside_workspace",
            "File is outside the authorized workspace".to_string(),
        ));
    }
    if must_exist {
        let real = std::fs::canonicalize(&requested).map_err(|_| {
            media_fail("input_missing", "Input file does not exist".to_string())
        })?;
        let real_s = strip_extended_prefix(&real.to_string_lossy().replace('\\', "/"));
        if !pdf_within(&root, &real_s) {
            return Err(media_fail(
                "path_outside_workspace",
                "Input resolves outside workspace".to_string(),
            ));
        }
        let meta = std::fs::metadata(&real_s)
            .map_err(|_| media_fail("input_missing", "Input file does not exist".to_string()))?;
        if !meta.is_file() || meta.len() == 0 || meta.len() > 100 * 1024 * 1024 {
            return Err(media_fail(
                "input_invalid",
                "Input must be a regular nonempty file at most 100 MiB".to_string(),
            ));
        }
        return Ok(real_s);
    }
    let parent = Path::new(&requested)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|| root.clone());
    let real_parent = std::fs::canonicalize(&parent).map_err(|_| {
        media_fail(
            "output_parent_missing",
            "Output directory must already exist".to_string(),
        )
    })?;
    let real_parent_s = strip_extended_prefix(&real_parent.to_string_lossy().replace('\\', "/"));
    if !pdf_within(&root, &real_parent_s) {
        return Err(media_fail(
            "path_outside_workspace",
            "Output directory resolves outside workspace".to_string(),
        ));
    }
    let destination = format!(
        "{}/{}",
        real_parent_s.trim_end_matches('/'),
        path_last_segment(&requested)
    );
    if Path::new(&destination).exists() {
        return Err(media_fail(
            "output_exists",
            "Output already exists; overwrite is disabled".to_string(),
        ));
    }
    Ok(destination)
}

fn media_get_string(args: &Value, key: &str) -> MediaResult<String> {
    match args.get(key) {
        Some(Value::String(s)) if !s.trim().is_empty() => Ok(s.clone()),
        _ => Err(media_fail(
            "invalid_argument",
            format!("{} is required", key),
        )),
    }
}

fn media_number_option(
    value: Option<&Value>,
    fallback: f64,
    min: f64,
    max: f64,
    name: &str,
) -> MediaResult<f64> {
    let result = match value {
        None => fallback,
        Some(v) => v.as_f64().unwrap_or(f64::NAN),
    };
    if !result.is_finite() || result < min || result > max {
        return Err(media_fail(
            "invalid_argument",
            format!("{} is outside its supported range", name),
        ));
    }
    Ok(result)
}

fn media_sha256_file(file: &str) -> MediaResult<String> {
    let bytes = std::fs::read(file)
        .map_err(|e| media_fail("input_invalid", e.to_string()))?;
    Ok(pdf_sha_bytes(&bytes))
}

pub(crate) struct MediaProbe {
    pub(crate) width: Option<i64>,
    pub(crate) height: Option<i64>,
    pub(crate) pages: i64,
    pub(crate) has_alpha: bool,
    pub(crate) orientation: Option<i64>,
}

fn media_probe_ffprobe(file: &str) -> Option<MediaProbe> {
    let out = crate::exec_helpers::hide_console(
        std::process::Command::new("ffprobe").args([
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_streams",
            "-show_format",
            "-count_frames",
            file,
        ]),
    )
    .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let value: Value = serde_json::from_str(&text).ok()?;
    let stream = value
        .get("streams")
        .and_then(|s| s.as_array())
        .and_then(|a| a.iter().find(|s| s.get("codec_type").and_then(|v| v.as_str()) == Some("video")))
        .or_else(|| {
            value
                .get("streams")
                .and_then(|s| s.as_array())
                .and_then(|a| a.first())
        })?;
    let width = stream.get("width").and_then(|v| v.as_i64());
    let height = stream.get("height").and_then(|v| v.as_i64());
    let pages = stream
        .get("nb_read_frames")
        .and_then(|v| v.as_i64())
        .or_else(|| stream.get("nb_frames").and_then(|v| v.as_i64()))
        .unwrap_or(1)
        .max(1);
    let pix = stream
        .get("pix_fmt")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let has_alpha = pix.contains("yuva")
        || pix.contains("rgba")
        || pix.contains("argb")
        || pix.contains("abgr")
        || pix.contains("bgra")
        || pix.contains("ya8")
        || pix.contains("ya16");
    let orientation = stream
        .pointer("/side_data_list/0/rotation")
        .and_then(|v| v.as_i64())
        .map(|r| match r {
            -90 | 270 => 6,
            90 | -270 => 8,
            180 | -180 => 3,
            _ => 1,
        });
    Some(MediaProbe {
        width,
        height,
        pages,
        has_alpha,
        orientation,
    })
}

fn media_probe_header(file: &str, ext: &str) -> MediaProbe {
    let fallback = MediaProbe {
        width: None,
        height: None,
        pages: 1,
        has_alpha: false,
        orientation: None,
    };
    let bytes = read_file_prefix(file, 64 * 1024);
    match ext {
        ".png" => {
            if bytes.len() < 33 || !media_has_prefix(&bytes, &[0x89, 0x50, 0x4e, 0x47]) {
                return fallback;
            }
            let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]) as i64;
            let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]) as i64;
            let color_type = bytes[25];
            MediaProbe {
                width: Some(w),
                height: Some(h),
                pages: 1,
                has_alpha: color_type == 4 || color_type == 6,
                orientation: None,
            }
        }
        ".jpg" | ".jpeg" => {
            let mut i = 2usize;
            while i + 9 < bytes.len() {
                if bytes[i] != 0xff {
                    break;
                }
                let marker = bytes[i + 1];
                if marker == 0xd8 || marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
                    i += 2;
                    continue;
                }
                let seg_len =
                    ((bytes[i + 2] as usize) << 8) | bytes[i + 3] as usize;
                if matches!(marker, 0xc0 | 0xc1 | 0xc2) {
                    if i + 9 < bytes.len() {
                        let h = ((bytes[i + 5] as usize) << 8) | bytes[i + 6] as usize;
                        let w = ((bytes[i + 7] as usize) << 8) | bytes[i + 8] as usize;
                        return MediaProbe {
                            width: Some(w as i64),
                            height: Some(h as i64),
                            pages: 1,
                            has_alpha: false,
                            orientation: None,
                        };
                    }
                    break;
                }
                i += 2 + seg_len;
            }
            fallback
        }
        ".gif" => {
            if bytes.len() < 13 {
                return fallback;
            }
            let w = (bytes[6] as i64) | ((bytes[7] as i64) << 8);
            let h = (bytes[8] as i64) | ((bytes[9] as i64) << 8);
            let mut frames = 0i64;
            let mut j = 0usize;
            while j + 1 < bytes.len() {
                if bytes[j] == 0x21 && bytes[j + 1] == 0xf9 {
                    frames += 1;
                }
                j += 1;
            }
            MediaProbe {
                width: Some(w),
                height: Some(h),
                pages: frames.max(1),
                has_alpha: true,
                orientation: None,
            }
        }
        _ => fallback,
    }
}

pub(crate) fn media_probe(file: &str, ext: &str) -> MediaProbe {
    media_probe_ffprobe(file)
        .filter(|p| p.width.is_some() && p.height.is_some())
        .unwrap_or_else(|| media_probe_header(file, ext))
}

fn media_inspect_value(req: &TurnRequest, args: &Value) -> MediaResult<Value> {
    let workspace = pdf_root_dir(&req.workspace)?;
    let input_raw = media_get_string(args, "inputPath")?;
    let input = media_scoped_path(&workspace, &input_raw, true)?;
    let ext = media_inspect_format(&input, 100 * 1024 * 1024)?;
    let meta = std::fs::metadata(&input)
        .map_err(|e| media_fail("input_invalid", e.to_string()))?;
    let sha = media_sha256_file(&input)?;
    let mut common = serde_json::Map::new();
    common.insert("status".to_string(), Value::String("ok".to_string()));
    common.insert("input".to_string(), Value::String(input.clone()));
    common.insert(
        "format".to_string(),
        Value::String(ext.trim_start_matches('.').to_string()),
    );
    common.insert(
        "sizeBytes".to_string(),
        Value::Number((meta.len() as i64).into()),
    );
    common.insert("sha256".to_string(), Value::String(sha));
    if MEDIA_RASTERS.contains(&ext.as_str()) {
        let probe = media_probe(&input, &ext);
        if let Some(w) = probe.width {
            common.insert("width".to_string(), Value::Number(w.into()));
        }
        if let Some(h) = probe.height {
            common.insert("height".to_string(), Value::Number(h.into()));
        }
        common.insert("pages".to_string(), Value::Number(probe.pages.into()));
        common.insert(
            "hasAlpha".to_string(),
            Value::Bool(probe.has_alpha),
        );
        if let Some(o) = probe.orientation {
            common.insert("orientation".to_string(), Value::Number(o.into()));
        }
        return Ok(Value::Object(common));
    }
    if ext == ".pdf" {
        let bytes = std::fs::read(&input)
            .map_err(|e| media_fail("input_invalid", e.to_string()))?;
        let doc = pdf_doc_load(&bytes).map_err(|e| media_fail(&e.code, e.message))?;
        common.insert(
            "pages".to_string(),
            Value::Number((doc.pages.len() as i64).into()),
        );
        common.insert("encrypted".to_string(), Value::Bool(false));
        return Ok(Value::Object(common));
    }
    common.insert(
        "note".to_string(),
        Value::String(
            "Office metadata inspection is limited to container signature and file hash"
                .to_string(),
        ),
    );
    Ok(Value::Object(common))
}

fn media_capabilities_value() -> Value {
    let mut available = serde_json::Map::new();
    let set = |m: &mut serde_json::Map<String, Value>, k: &str, v: bool| {
        m.insert(k.to_string(), Value::Bool(v));
    };
    set(&mut available, "sharp", false);
    let ffmpeg_ok = crate::exec_helpers::hide_console(
        std::process::Command::new("ffmpeg")
            .arg("-version")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null()),
    )
    .status()
        .map(|s| s.success())
        .unwrap_or(false);
    set(&mut available, "ffmpeg", ffmpeg_ok);
    set(&mut available, "python", false);
    for k in [
        "rembg",
        "pillow",
        "pymupdf",
        "openpyxl",
        "python_docx",
        "python_pptx",
        "win32com",
    ] {
        set(&mut available, k, false);
    }
    set(&mut available, "libreoffice", false);
    set(&mut available, "realesrgan_ncnn", false);
    if let Ok(out) = crate::exec_helpers::hide_console(
        std::process::Command::new("python").args([
            "-c",
            "import importlib.util,json,shutil;print(json.dumps({k:bool(importlib.util.find_spec(v)) for k,v in {'rembg':'rembg','pillow':'PIL','pymupdf':'fitz','openpyxl':'openpyxl','python_docx':'docx','python_pptx':'pptx','win32com':'win32com'}.items()}))",
        ]),
    )
    .output()
    {
        if out.status.success() {
            if let Ok(Value::Object(probe)) =
                serde_json::from_str::<Value>(&String::from_utf8_lossy(&out.stdout))
            {
                available.insert("python".to_string(), Value::Bool(true));
                for (k, v) in probe {
                    available.insert(k, v);
                }
            }
        }
    }
    let soffice_ok = crate::exec_helpers::hide_console(
        std::process::Command::new("soffice")
            .arg("--version")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null()),
    )
    .status()
        .map(|s| s.success())
        .unwrap_or(false);
    set(&mut available, "libreoffice", soffice_ok);
    let home = std::env::var("USERPROFILE").unwrap_or_default();
    let realesrgan_dir = Path::new(&home).join(".superagent-r").join("media-backends").join("realesrgan");
    let realesrgan_bin = realesrgan_dir.join(if cfg!(windows) {
        "realesrgan-ncnn-vulkan.exe"
    } else {
        "realesrgan-ncnn-vulkan"
    });
    let realesrgan_ok = realesrgan_bin.exists() && realesrgan_dir.join("models").exists();
    set(&mut available, "realesrgan_ncnn", realesrgan_ok);
    // Probe PATH binary as fallback (TS checks exe --version there too).
    if !realesrgan_ok {
        let path_ok = crate::exec_helpers::hide_console(
            std::process::Command::new("realesrgan-ncnn-vulkan")
                .arg("--version")
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null()),
        )
        .status()
            .map(|s| s.success())
            .unwrap_or(false);
        set(&mut available, "realesrgan_ncnn", path_ok);
    }
    let rembg_on = available
        .get("rembg")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let u2netp_path = Path::new(&home).join(".u2net").join("u2netp.onnx");
    set(
        &mut available,
        "rembg_model_u2netp",
        rembg_on && u2netp_path.exists(),
    );
    let win32com_on = available
        .get("win32com")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    set(
        &mut available,
        "office_win32",
        cfg!(windows) && win32com_on,
    );
    serde_json::json!({
        "status": "ok",
        "available": Value::Object(available),
        "imageFormats": [".png", ".jpg", ".jpeg", ".webp", ".avif", ".tif", ".tiff", ".gif"],
        "documents": [".docx", ".xlsx", ".pptx", ".pdf", ".csv", ".tsv"],
        "limitations": [
            "Editable PDF conversion is best-effort",
            "Office export requires LibreOffice or installed Windows Office with pywin32",
            "Background removal requires locally provisioned rembg and model",
            "AI upscale requires Real-ESRGAN NCNN Vulkan",
        ],
    })
}

pub(crate) fn execute_media_inspect(req: &TurnRequest, args: &Value) -> (String, bool) {
    match media_inspect_value(req, args) {
        Ok(v) => (
            serde_json::to_string(&v).unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
        Err(e) => (
            serde_json::to_string(&serde_json::json!({
                "status": "failed",
                "code": e.code,
                "message": e.message.chars().take(400).collect::<String>(),
            }))
            .unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
    }
}

pub(crate) fn execute_media_capabilities() -> (String, bool) {
    (
        serde_json::to_string(&media_capabilities_value())
            .unwrap_or_else(|_| "{}".to_string()),
        false,
    )
}

fn media_python_backend(task: Value) -> MediaResult<(Vec<String>, String, Vec<String>)> {
    let candidates: Vec<std::path::PathBuf> = {
        let mut v: Vec<std::path::PathBuf> = Vec::new();
        if let Ok(cwd) = std::env::current_dir() {
            v.push(cwd.join("scripts").join("media_backend.py"));
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                v.push(dir.join("scripts").join("media_backend.py"));
                v.push(
                    dir.join("..")
                        .join("..")
                        .join("scripts")
                        .join("media_backend.py"),
                );
                v.push(
                    dir.join("..")
                        .join("..")
                        .join("..")
                        .join("scripts")
                        .join("media_backend.py"),
                );
            }
        }
        v
    };
    let script = candidates
        .into_iter()
        .find(|p| p.exists())
        .ok_or_else(|| {
            media_fail(
                "backend_unavailable",
                "Bundled Python media adapter not found".to_string(),
            )
        })?;
    let out = crate::exec_helpers::hide_console(
        std::process::Command::new("python")
            .arg(&script)
            .arg(task.to_string()),
    )
    .output()
        .map_err(|e| {
            media_fail(
                "backend_unavailable",
                format!(
                    "Python adapter could not start: {}",
                    e.to_string().chars().take(180).collect::<String>()
                ),
            )
        })?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    let last_line = stdout.lines().last().unwrap_or("{}");
    let payload: Value = serde_json::from_str(last_line).map_err(|_| {
        media_fail("backend_error", "Python backend returned malformed JSON".to_string())
    })?;
    let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
    if !out.status.success()
        || payload.get("status").and_then(|v| v.as_str()) != Some("ok")
    {
        let code = payload
            .get("code")
            .and_then(|v| v.as_str())
            .unwrap_or("backend_error")
            .to_string();
        let msg = payload
            .get("message")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                if stderr.trim().is_empty() {
                    "Python conversion failed".to_string()
                } else {
                    stderr.trim().to_string()
                }
            });
        return Err(media_fail(
            &code,
            msg.chars().take(320).collect(),
        ));
    }
    let outputs: Vec<String> = match payload.get("outputs") {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.replace('\\', "/")))
            .collect(),
        _ => {
            return Err(media_fail(
                "invalid_backend",
                "Backend returned no artifact list".to_string(),
            ))
        }
    };
    let backend = payload
        .get("backend")
        .and_then(|v| v.as_str())
        .unwrap_or("python")
        .to_string();
    let warnings: Vec<String> = payload
        .get("warnings")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    Ok((outputs, backend, warnings))
}

fn media_stage_path(output: &str) -> String {
    let ext = {
        let base = path_last_segment(output);
        match base.rfind('.') {
            Some(i) => base[i..].to_string(),
            None => String::new(),
        }
    };
    let dir = Path::new(output)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|| "/".to_string());
    format!(
        "{}/.sa-media-{}{}",
        dir.trim_end_matches('/'),
        rand_hex(16),
        ext
    )
}

fn media_attest(file: &str, maximum: u64) -> MediaResult<Value> {
    let meta = std::fs::metadata(file).map_err(|_| {
        media_fail(
            "output_invalid",
            "Output exceeds size limit or is empty".to_string(),
        )
    })?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > maximum {
        return Err(media_fail(
            "output_invalid",
            "Output exceeds size limit or is empty".to_string(),
        ));
    }
    media_inspect_format(file, maximum)?;
    Ok(serde_json::json!({
        "path": file,
        "sizeBytes": meta.len() as i64,
        "sha256": media_sha256_file(file)?,
    }))
}

fn media_publish_stage(stage: &str, output: &str) -> MediaResult<Value> {
    let attested = media_attest(stage, 200 * 1024 * 1024)?;
    std::fs::hard_link(stage, output).map_err(|e| {
        if Path::new(output).exists() {
            media_fail(
                "output_exists",
                "Output already exists; overwrite is disabled".to_string(),
            )
        } else {
            media_fail("backend_error", e.to_string())
        }
    })?;
    let _ = attested;
    media_attest(output, 200 * 1024 * 1024)
}

fn media_run_ffmpeg(args: &[String], cwd: &str) -> MediaResult<()> {
    let out = crate::exec_helpers::hide_console(
        std::process::Command::new("ffmpeg")
            .args(args)
            .current_dir(cwd),
    )
    .output()
        .map_err(|e| {
            media_fail(
                "backend_unavailable",
                format!("ffmpeg could not start: {e}"),
            )
        })?;
    if out.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
        let tail: String = stderr
            .chars()
            .rev()
            .take(320)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        Err(media_fail(
            "backend_error",
            if tail.trim().is_empty() {
                "ffmpeg conversion failed".to_string()
            } else {
                tail.trim().to_string()
            },
        ))
    }
}

fn media_ffmpeg_encoder_args(target_ext: &str, quality: i64) -> MediaResult<Vec<String>> {
    match target_ext {
        ".png" => Ok(vec![
            "-compression_level".to_string(),
            "9".to_string(),
        ]),
        ".jpg" | ".jpeg" => {
            let q = (31.0 - (quality as f64 - 1.0) * (29.0 / 99.0)).round().clamp(2.0, 31.0);
            Ok(vec!["-q:v".to_string(), format!("{}", q as i64)])
        }
        ".webp" => Ok(vec!["-quality".to_string(), quality.to_string()]),
        ".avif" => {
            let encoders = crate::exec_helpers::hide_console(
                std::process::Command::new("ffmpeg").args(["-hide_banner", "-encoders"]),
            )
            .output()
                .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
                .unwrap_or_default();
            let crf = (63.0 - (quality as f64 - 1.0) * (62.0 / 99.0)).round().clamp(0.0, 63.0);
            if encoders.contains("libaom-av1") {
                Ok(vec![
                    "-c:v".to_string(),
                    "libaom-av1".to_string(),
                    "-crf".to_string(),
                    format!("{}", crf as i64),
                    "-b:v".to_string(),
                    "0".to_string(),
                ])
            } else if encoders.contains("libsvtav1") {
                Ok(vec![
                    "-c:v".to_string(),
                    "libsvtav1".to_string(),
                    "-crf".to_string(),
                    format!("{}", crf as i64),
                ])
            } else {
                Err(media_fail(
                    "backend_unavailable",
                    "AVIF encoding is not available in the installed ffmpeg build".to_string(),
                ))
            }
        }
        _ => Ok(Vec::new()),
    }
}

fn media_transform_inner(
    req: &TurnRequest,
    args: &Value,
) -> MediaResult<Value> {
    let workspace = pdf_root_dir(&req.workspace)?;
    let source = media_scoped_path(&workspace, &media_get_string(args, "inputPath")?, true)?;
    let ext = media_inspect_format(&source, 100 * 1024 * 1024)?;
    const IMAGE_INPUTS: &[&str] = &[
        ".png", ".jpg", ".jpeg", ".webp", ".avif", ".tif", ".tiff", ".bmp", ".gif",
    ];
    if !IMAGE_INPUTS.contains(&ext.as_str()) {
        return Err(media_fail(
            "unsupported_format",
            "media_transform requires an image".to_string(),
        ));
    }
    let output = media_scoped_path(&workspace, &media_get_string(args, "outputPath")?, false)?;
    let action = media_get_string(args, "operation")?;
    let target = {
        let base = path_last_segment(&output);
        match base.rfind('.') {
            Some(i) => base[i..].to_lowercase(),
            None => String::new(),
        }
    };
    const IMAGE_OUTPUTS: &[&str] = &[
        ".png", ".jpg", ".jpeg", ".webp", ".avif", ".tif", ".tiff", ".gif",
    ];
    if action == "remove_background" {
        if target != ".png" {
            return Err(media_fail(
                "unsupported_format",
                "Background removal requires PNG output".to_string(),
            ));
        }
        let stage = media_stage_path(&output);
        let task = serde_json::json!({
            "kind": "remove_background",
            "source": source,
            "output": stage,
            "model": args.get("model").cloned().unwrap_or(Value::Null),
        });
        let (outputs, backend, warnings) = media_python_backend(task)?;
        let _ = outputs;
        let attested = media_publish_stage(&stage, &output)?;
        let _ = std::fs::remove_file(&stage);
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": backend,
            "outputs": [attested],
            "warnings": warnings,
        }));
    }
    if action == "upscale_ai" {
        if target != ".png" {
            return Err(media_fail(
                "unsupported_format",
                "AI upscale currently requires PNG output".to_string(),
            ));
        }
        let factor = media_number_option(args.get("scale"), 2.0, 2.0, 4.0, "scale")?;
        if ![2.0, 3.0, 4.0].contains(&factor) {
            return Err(media_fail(
                "invalid_argument",
                "Upscale scale must be 2, 3, or 4".to_string(),
            ));
        }
        let probe = media_probe(&source, &ext);
        let (w, h) = (probe.width.unwrap_or(0), probe.height.unwrap_or(0));
        if w * h * (factor as i64) * (factor as i64) > 40_000_000 {
            return Err(media_fail(
                "limit_exceeded",
                "AI upscale would exceed pixel limit".to_string(),
            ));
        }
        let home = std::env::var("USERPROFILE").unwrap_or_default();
        let installed_root = Path::new(&home)
            .join(".superagent-r")
            .join("media-backends")
            .join("realesrgan");
        let portable = installed_root.join(if cfg!(windows) {
            "realesrgan-ncnn-vulkan.exe"
        } else {
            "realesrgan-ncnn-vulkan"
        });
        let has_portable = portable.exists();
        let binary = if has_portable {
            portable.to_string_lossy().replace('\\', "/")
        } else {
            "realesrgan-ncnn-vulkan".to_string()
        };
        let stage = media_stage_path(&output);
        let mut cmd = std::process::Command::new(&binary);
        crate::exec_helpers::hide_console(&mut cmd);
        cmd.args([
            "-i",
            &source,
            "-o",
            &stage,
            "-s",
            &format!("{}", factor as i64),
            "-n",
            "realesrgan-x4plus",
            "-t",
            "128",
        ]);
        if has_portable {
            let models = installed_root.join("models");
            cmd.args(["-m", &models.to_string_lossy()]);
            cmd.current_dir(&installed_root);
        }
        let run = cmd.output();
        match run {
            Err(_) => {
                return Err(media_fail(
                    "backend_unavailable",
                    "Install Real-ESRGAN NCNN Vulkan and weights for AI upscale".to_string(),
                ))
            }
            Ok(out) => {
                if !out.status.success() {
                    let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
                    return Err(media_fail(
                        "upscale_failed",
                        stderr.chars().take(300).collect(),
                    ));
                }
            }
        }
        let attested = media_publish_stage(&stage, &output)?;
        let _ = std::fs::remove_file(&stage);
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": "Real-ESRGAN NCNN Vulkan",
            "outputs": [attested],
            "warnings": [],
        }));
    }
    if !IMAGE_OUTPUTS.contains(&target.as_str()) {
        return Err(media_fail(
            "unsupported_format",
            "Output must be a raster image".to_string(),
        ));
    }
    // Watermark source validation.
    let mut watermark_source: Option<String> = None;
    if action == "watermark" {
        let wm = media_scoped_path(
            &workspace,
            &media_get_string(args, "watermarkPath")?,
            true,
        )?;
        let wm_ext = media_inspect_format(&wm, 100 * 1024 * 1024)?;
        if !IMAGE_INPUTS.contains(&wm_ext.as_str()) {
            return Err(media_fail(
                "unsupported_format",
                "Watermark source must be a supported raster image".to_string(),
            ));
        }
        watermark_source = Some(wm);
    }
    if action == "compress" {
        let stage = media_stage_path(&output);
        let result = media_compress_raster(&source, &stage, args, &ext)?;
        let attested = media_publish_stage(&stage, &output)?;
        let _ = std::fs::remove_file(&stage);
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": "ffmpeg",
            "outputs": [attested],
            "warnings": result.1,
            "compression": result.0,
        }));
    }
    // Generic ffmpeg transform path (sharpConvert equivalent).
    let probe = media_probe(&source, &ext);
    let pages = probe.pages.max(1);
    if pages > 1 && args.get("frame").is_none() {
        return Err(media_fail(
            "multi_frame_requires_selection",
            "Animated/multi-frame image needs explicit frame selection".to_string(),
        ));
    }
    let frame = media_number_option(
        args.get("frame"),
        0.0,
        0.0,
        (pages - 1).max(0) as f64,
        "frame",
    )? as i64;
    let mut vf_parts: Vec<String> = Vec::new();
    let mut extra_out: Vec<String> = Vec::new();
    if pages > 1 || frame > 0 {
        vf_parts.push(format!("select='eq(n\\,{})'", frame));
        extra_out = vec!["-vsync".to_string(), "vfr".to_string()];
    }
    match action.as_str() {
        "rotate" => {
            let degrees_v = media_number_option(args.get("degrees"), 90.0, 0.0, 360.0, "degrees")?;
            let deg_int = degrees_v.round() as i64;
            if degrees_v.fract() == 0.0 {
                match deg_int {
                    90 => vf_parts.push("transpose=1".to_string()),
                    180 => vf_parts.push("transpose=2,transpose=2".to_string()),
                    270 => vf_parts.push("transpose=2".to_string()),
                    0 | 360 => {}
                    other => vf_parts.push(format!(
                        "rotate={}*(PI/180):ow=iw:oh=ih",
                        other
                    )),
                }
            } else {
                vf_parts.push(format!("rotate={}*(PI/180):ow=iw:oh=ih", degrees_v));
            }
        }
        "resize" | "convert" => {
            if action == "resize" || args.get("width").is_some() || args.get("height").is_some() {
                let w_opt = match args.get("width") {
                    Some(_) => Some(
                        media_number_option(args.get("width"), 1.0, 1.0, 16000.0, "width")?
                            .floor() as i64,
                    ),
                    None => None,
                };
                let h_opt = match args.get("height") {
                    Some(_) => Some(
                        media_number_option(args.get("height"), 1.0, 1.0, 16000.0, "height")?
                            .floor() as i64,
                    ),
                    None => None,
                };
                if let (Some(w), Some(h)) = (w_opt, h_opt) {
                    if w * h > 40_000_000 {
                        return Err(media_fail(
                            "limit_exceeded",
                            "Output dimensions exceed 40 megapixels".to_string(),
                        ));
                    }
                }
                let fit = args
                    .get("fit")
                    .and_then(|v| v.as_str())
                    .unwrap_or("inside");
                let allow_enlarge = args
                    .get("allowEnlarge")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if action == "resize" || w_opt.is_some() || h_opt.is_some() {
                    if fit == "cover" && w_opt.is_some() && h_opt.is_some() {
                        let (w, h) = (w_opt.unwrap(), h_opt.unwrap());
                        vf_parts.push(format!(
                            "scale={}:{}:force_original_aspect_ratio=increase",
                            w, h
                        ));
                        vf_parts.push(format!("crop={}:{}", w, h));
                    } else {
                        let w_expr = match w_opt {
                            Some(w) => {
                                if allow_enlarge {
                                    w.to_string()
                                } else {
                                    format!("min(iw\\,{})", w)
                                }
                            }
                            None => "-1".to_string(),
                        };
                        let h_expr = match h_opt {
                            Some(h) => {
                                if allow_enlarge {
                                    h.to_string()
                                } else {
                                    format!("min(ih\\,{})", h)
                                }
                            }
                            None => "-1".to_string(),
                        };
                        vf_parts.push(format!(
                            "scale={}:{}:force_original_aspect_ratio=decrease",
                            w_expr, h_expr
                        ));
                    }
                }
            }
        }
        "crop" => {
            let w = media_number_option(args.get("width"), 1.0, 1.0, 16000.0, "width")?.floor() as i64;
            let h = media_number_option(args.get("height"), 1.0, 1.0, 16000.0, "height")?.floor() as i64;
            if args.get("width").is_none() || args.get("height").is_none() {
                return Err(media_fail(
                    "invalid_argument",
                    "Crop requires width and height".to_string(),
                ));
            }
            let left = media_number_option(args.get("left"), 0.0, 0.0, 16000.0, "left")?.floor() as i64;
            let top = media_number_option(args.get("top"), 0.0, 0.0, 16000.0, "top")?.floor() as i64;
            vf_parts.push(format!("crop={}:{}:{}:{}", w, h, left, top));
        }
        "flip_vertical" => vf_parts.push("vflip".to_string()),
        "flop_horizontal" => vf_parts.push("hflip".to_string()),
        "grayscale" => vf_parts.push("format=gray".to_string()),
        "watermark" => {
            // Handled via filter_complex below.
        }
        other => {
            return Err(media_fail(
                "unsupported_operation",
                format!("Unsupported raster transform operation: {}", other),
            ));
        }
    }
    let quality = media_number_option(args.get("quality"), 85.0, 1.0, 100.0, "quality")?.floor() as i64;
    let encode_args = media_ffmpeg_encoder_args(&target, quality)?;
    if target == ".jpg" || target == ".jpeg" {
        if probe.has_alpha {
            vf_parts.push(JPEG_ALPHA_FLATTEN_WHITE.to_string());
        } else {
            vf_parts.push("format=yuvj420p".to_string());
        }
    }
    let stage = media_stage_path(&output);
    let mut cmd_args: Vec<String> = vec![
        "-y".to_string(),
        "-i".to_string(),
        source.clone(),
    ];
    if let Some(wm) = &watermark_source {
        cmd_args.push("-i".to_string());
        cmd_args.push(wm.clone());
        let base_width = probe.width.unwrap_or(1).max(1);
        let mark_default = (base_width / 4).max(1);
        let mark_w = media_number_option(
            args.get("watermarkWidth"),
            mark_default as f64,
            1.0,
            16000.0,
            "watermarkWidth",
        )? as i64;
        let pre = vf_parts.join(",");
        let mut fc = String::new();
        if pre.is_empty() {
            fc.push_str("[0:v]null[base];");
        } else {
            fc.push_str(&format!("[0:v]{pre}[base];"));
        }
        fc.push_str(&format!(
            "[1:v]scale='min(iw\\,{})':-1[wm];[base][wm]overlay=W-w:H-h[vout]",
            mark_w
        ));
        cmd_args.push("-filter_complex".to_string());
        cmd_args.push(fc);
        cmd_args.push("-map".to_string());
        cmd_args.push("[vout]".to_string());
    } else if !vf_parts.is_empty() {
        cmd_args.push("-vf".to_string());
        cmd_args.push(vf_parts.join(","));
    }
    cmd_args.extend(extra_out);
    cmd_args.extend(encode_args);
    cmd_args.push(stage.clone());
    let run = media_run_ffmpeg(&cmd_args, &req.workspace);
    if let Err(e) = run {
        let _ = std::fs::remove_file(&stage);
        return Err(e);
    }
    let attested = media_publish_stage(&stage, &output)?;
    let _ = std::fs::remove_file(&stage);
    Ok(serde_json::json!({
        "status": "ok",
        "backend": "ffmpeg",
        "outputs": [attested],
        "warnings": [],
    }))
}

fn media_compression_settings(args: &Value) -> MediaResult<(i64, Option<i64>)> {
    let quality_v = media_number_option(args.get("quality"), 85.0, 1.0, 100.0, "quality")?;
    if quality_v.fract() != 0.0 {
        return Err(media_fail(
            "invalid_argument",
            "quality must be an integer".to_string(),
        ));
    }
    let quality = quality_v as i64;
    if args.get("targetBytes").is_some() && args.get("targetKB").is_some() {
        return Err(media_fail(
            "invalid_argument",
            "Specify only one compression target".to_string(),
        ));
    }
    let kb = args.get("targetKB").is_some();
    let raw = if kb {
        args.get("targetKB")
    } else {
        args.get("targetBytes")
    };
    let Some(raw) = raw else {
        return Ok((quality, None));
    };
    let bound: i64 = if kb { 200 * 1024 } else { 200 * 1024 * 1024 };
    let Some(n) = raw.as_i64().filter(|v| *v >= 1 && *v <= bound) else {
        return Err(media_fail(
            "invalid_argument",
            "Compression target must be a bounded positive integer".to_string(),
        ));
    };
    Ok((quality, Some(n * if kb { 1024 } else { 1 })))
}

fn media_compress_raster(
    source: &str,
    stage: &str,
    args: &Value,
    input_ext: &str,
) -> MediaResult<(Value, Vec<String>)> {
    let (quality, target_bytes) = media_compression_settings(args)?;
    for key in ["width", "height", "left", "top", "fit", "allowEnlarge"] {
        if args.get(key).is_some() {
            return Err(media_fail(
                "invalid_argument",
                "compress cannot resize or crop; use a separate operation".to_string(),
            ));
        }
    }
    let target = {
        let base = path_last_segment(stage);
        match base.rfind('.') {
            Some(i) => base[i..].to_lowercase(),
            None => String::new(),
        }
    };
    let format = match target.as_str() {
        ".jpg" | ".jpeg" => "jpeg",
        ".webp" => "webp",
        ".avif" => "avif",
        ".png" => "png",
        _ => {
            return Err(media_fail(
                "unsupported_format",
                "Compression requires JPEG, WebP, AVIF, or PNG output".to_string(),
            ))
        }
    };
    let probe = media_probe(source, input_ext);
    let pages = probe.pages.max(1);
    if pages > 1 && args.get("frame").is_none() {
        return Err(media_fail(
            "multi_frame_requires_selection",
            "Select a frame of an animated image".to_string(),
        ));
    }
    let frame = media_number_option(
        args.get("frame"),
        0.0,
        0.0,
        (pages - 1).max(0) as f64,
        "frame",
    )? as i64;
    let original = std::fs::metadata(source)
        .map_err(|e| media_fail("input_invalid", e.to_string()))?
        .len() as i64;
    let mut warnings: Vec<String> = Vec::new();
    if format == "jpeg" && probe.has_alpha {
        warnings.push("JPEG flattens transparency onto white.".to_string());
    }
    if format == "png" && args.get("quality").is_some() {
        warnings.push("PNG is lossless; quality is ignored.".to_string());
    }
    warnings.push(
        if format == "png" {
            "Lossless optimization can strip metadata."
        } else {
            "Lossy re-encoding can change pixels and strip metadata."
        }
        .to_string(),
    );
    let input_format = match input_ext {
        ".jpg" | ".jpeg" => "jpeg",
        other => other.trim_start_matches('.'),
    };
    let ext = target.clone();
    let encode_one = |q: i64, dest: &str| -> MediaResult<i64> {
        let mut cmd_args: Vec<String> = vec![
            "-y".to_string(),
            "-i".to_string(),
            source.to_string(),
        ];
        let mut vf: Vec<String> = Vec::new();
        if pages > 1 || frame > 0 {
            vf.push(format!("select='eq(n\\,{})'", frame));
        }
        if format == "jpeg" {
            if probe.has_alpha {
                vf.push(JPEG_ALPHA_FLATTEN_WHITE.to_string());
            } else {
                vf.push("format=yuvj420p".to_string());
            }
        }
        if !vf.is_empty() {
            cmd_args.push("-vf".to_string());
            cmd_args.push(vf.join(","));
            if pages > 1 || frame > 0 {
                cmd_args.push("-vsync".to_string());
                cmd_args.push("vfr".to_string());
            }
        }
        cmd_args.extend(media_ffmpeg_encoder_args(&ext, q)?);
        cmd_args.push(dest.to_string());
        media_run_ffmpeg(&cmd_args, ".")?;
        let size = std::fs::metadata(dest)
            .map_err(|e| media_fail("backend_error", e.to_string()))?
            .len() as i64;
        Ok(size)
    };
    let stage_dir = Path::new(stage)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    let stage_base = {
        let b = path_last_segment(stage);
        match b.rfind('.') {
            Some(i) => b[..i].to_string(),
            None => b,
        }
    };
    struct Cand {
        file: String,
        size: i64,
        quality: i64,
        fits: bool,
    }
    let mut best: Option<Cand> = None;
    let mut attempts: i64 = 0;
    let encode = |q: i64,
                      best: &mut Option<Cand>,
                      attempts: &mut i64|
     -> MediaResult<bool> {
        let file = format!("{}/{}-p{}{}", stage_dir, stage_base, q, ext);
        let size = encode_one(q, &file)?;
        *attempts += 1;
        let fits = target_bytes.map(|t| size <= t).unwrap_or(false);
        let prefer = match best {
            None => true,
            Some(b) => {
                (fits && !b.fits)
                    || (fits && b.fits && q > b.quality)
                    || (!fits && !b.fits && size < b.size)
            }
        };
        if prefer {
            if let Some(old) = best.take() {
                let _ = std::fs::remove_file(&old.file);
            }
            *best = Some(Cand {
                file,
                size,
                quality: q,
                fits,
            });
        } else {
            let _ = std::fs::remove_file(&file);
        }
        Ok(fits)
    };
    let meets = encode(quality, &mut best, &mut attempts)?;
    if target_bytes.is_some() && !meets && format != "png" && quality > 1 {
        if encode(1, &mut best, &mut attempts)? {
            let mut low: i64 = 1;
            let mut high: i64 = quality;
            for _ in 0..7 {
                if high - low <= 1 {
                    break;
                }
                let mid = (low + high) / 2;
                if encode(mid, &mut best, &mut attempts)? {
                    low = mid;
                } else {
                    high = mid;
                }
            }
        }
    }
    let Some(best_cand) = best else {
        return Err(media_fail(
            "backend_error",
            "No compression candidate".to_string(),
        ));
    };
    let same_codec = input_format == format && pages == 1 && args.get("frame").is_none();
    let skipped = same_codec && best_cand.size >= original;
    let chosen_quality: Option<i64> = if skipped || format == "png" {
        None
    } else {
        Some(best_cand.quality)
    };
    let achieved: i64;
    if skipped {
        let _ = std::fs::remove_file(&best_cand.file);
        std::fs::copy(source, stage)
            .map_err(|e| media_fail("backend_error", e.to_string()))?;
        warnings.push(
            "Already compressed: original bytes copied to avoid enlargement.".to_string(),
        );
        achieved = original;
    } else {
        std::fs::rename(&best_cand.file, stage)
            .map_err(|e| media_fail("backend_error", e.to_string()))?;
        achieved = best_cand.size;
    }
    let target_met: Option<bool> = target_bytes.map(|t| achieved <= t);
    if target_met == Some(false) {
        warnings.push(
            "Requested size was not achieved; target is not guaranteed.".to_string(),
        );
    }
    if input_format != format {
        warnings.push("Format conversion can increase image size.".to_string());
    }
    Ok((
        serde_json::json!({
            "originalSizeBytes": original,
            "outputSizeBytes": achieved,
            "savedBytes": (original - achieved).max(0),
            "savingsPercent": ((original - achieved) as f64 / original as f64 * 10000.0).round() / 100.0,
            "grewBytes": (achieved - original).max(0),
            "outputFormat": format,
            "lossless": format == "png",
            "chosenQuality": chosen_quality,
            "targetBytes": target_bytes,
            "targetMet": target_met,
            "attempts": attempts,
            "skipped": skipped,
            "originalPreserved": true,
        }),
        warnings,
    ))
}

fn media_error_value(e: &MediaFail) -> Value {
    serde_json::json!({
        "status": "failed",
        "code": e.code,
        "message": e.message.chars().take(400).collect::<String>(),
    })
}

fn media_plan_value(req: &TurnRequest, args: &Value) -> Value {
    let plan_error = |code: &str, message: String| -> Value {
        serde_json::json!({
            "status": "failed",
            "supported": false,
            "code": code,
            "message": message,
        })
    };
    let run = (|| -> MediaResult<Value> {
        let output_raw = match args.get("outputPath") {
            Some(Value::String(s)) if !s.trim().is_empty() => s.clone(),
            _ => {
                return Ok(plan_error(
                    "invalid_argument",
                    "outputPath must be a nonempty workspace path.".to_string(),
                ))
            }
        };
        let root = pdf_root_dir(&req.workspace)
            .map_err(|e| media_fail(&e.code, e.message))?;
        let dest = resolve_against_workspace(&root, &output_raw);
        if !pdf_within(&root, &dest) {
            return Ok(plan_error(
                "path_outside_workspace",
                "Output is outside the workspace.".to_string(),
            ));
        }
        let parent = Path::new(&dest)
            .parent()
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|| root.clone());
        let real_parent = match std::fs::canonicalize(&parent) {
            Ok(p) => strip_extended_prefix(&p.to_string_lossy().replace('\\', "/")),
            Err(_) => {
                return Ok(plan_error(
                    "output_parent_missing",
                    "Output parent must exist.".to_string(),
                ))
            }
        };
        if !pdf_within(&root, &real_parent) {
            return Ok(plan_error(
                "path_outside_workspace",
                "Output parent resolves outside workspace.".to_string(),
            ));
        }
        if Path::new(&dest).exists() {
            return Ok(plan_error(
                "output_exists",
                "Output exists and cannot be overwritten.".to_string(),
            ));
        }
        let paths: Vec<Value> = match args.get("inputPaths") {
            Some(Value::Array(items)) => items.clone(),
            _ => vec![args.get("inputPath").cloned().unwrap_or(Value::Null)],
        };
        if paths.is_empty()
            || paths.len() > 50
            || paths.iter().any(|p| {
                !matches!(p, Value::String(s) if !s.trim().is_empty())
            })
        {
            return Ok(plan_error(
                "invalid_argument",
                "Provide 1-50 input files.".to_string(),
            ));
        }
        let mut inspected: Vec<Value> = Vec::new();
        for p in &paths {
            let single = serde_json::json!({"inputPath": p});
            inspected.push(media_inspect_value(req, &single)?);
        }
        let types: Vec<String> = inspected
            .iter()
            .map(|v| {
                v.get("format")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .trim_start_matches('.')
                    .to_string()
            })
            .collect();
        let input = types[0].clone();
        let target = {
            let base = path_last_segment(&slash_norm_path(&output_raw));
            match base.rfind('.') {
                Some(i) => base[i + 1..].to_lowercase(),
                None => String::new(),
            }
        };
        if target.is_empty() {
            return Ok(plan_error(
                "invalid_argument",
                "outputPath must include a supported file extension.".to_string(),
            ));
        }
        let mode_arg = args.get("mode").and_then(|v| v.as_str());
        if mode_arg.is_some() && mode_arg != Some("convert") && mode_arg != Some("transform") {
            return Ok(plan_error(
                "invalid_argument",
                "mode must be transform or convert.".to_string(),
            ));
        }
        let mode = if mode_arg == Some("transform")
            || (mode_arg.is_none() && args.get("operation").is_some())
        {
            "transform"
        } else {
            "convert"
        };
        if mode_arg == Some("convert") && args.get("operation").is_some() {
            return Ok(plan_error(
                "invalid_argument",
                "Explicit convert mode cannot also specify a transform operation.".to_string(),
            ));
        }
        const RASTERS: &[&str] = &[
            "png", "jpg", "jpeg", "webp", "avif", "tif", "tiff", "bmp", "gif",
        ];
        const OUTPUT_RASTERS: &[&str] = &[
            "png", "jpg", "jpeg", "webp", "avif", "tif", "tiff", "gif",
        ];
        const OFFICE: &[&str] = &["docx", "xlsx", "pptx"];
        struct Route {
            backend: String,
            requirements: Vec<String>,
            fidelity: &'static str,
            warnings: Vec<String>,
        }
        let mut route: Option<Route> = None;
        if mode == "transform" {
            let action = args
                .get("operation")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            const COMPOSITES: &[&str] = &[
                "resize",
                "crop",
                "convert",
                "compress",
                "rotate",
                "flip_vertical",
                "flop_horizontal",
                "grayscale",
                "watermark",
                "remove_background",
                "upscale_ai",
            ];
            if !COMPOSITES.contains(&action.as_str()) {
                return Ok(plan_error(
                    "invalid_operation",
                    "Unknown raster transform operation.".to_string(),
                ));
            }
            if !RASTERS.contains(&input.as_str()) || paths.len() != 1 {
                return Ok(plan_error(
                    "unsupported_conversion",
                    "Image transforms accept one raster file.".to_string(),
                ));
            }
            if !OUTPUT_RASTERS.contains(&target.as_str()) {
                return Ok(plan_error(
                    "unsupported_conversion",
                    "Transform outputs must be raster images.".to_string(),
                ));
            }
            if action == "remove_background" {
                if target != "png" {
                    return Ok(plan_error(
                        "unsupported_conversion",
                        "Background removal requires PNG output.".to_string(),
                    ));
                }
                let model = args
                    .get("model")
                    .and_then(|v| v.as_str())
                    .unwrap_or("u2netp")
                    .to_string();
                if !["u2netp", "u2net", "isnet-general-use"].contains(&model.as_str()) {
                    return Ok(plan_error(
                        "invalid_argument",
                        "Unsupported background model.".to_string(),
                    ));
                }
                route = Some(Route {
                    backend: "rembg".to_string(),
                    requirements: vec![
                        "rembg".to_string(),
                        if model == "u2netp" {
                            "rembg_model_u2netp".to_string()
                        } else {
                            format!("model:{}", model)
                        },
                    ],
                    fidelity: "lossy_visual",
                    warnings: vec![
                        "Alpha mask must be visually reviewed around edges.".to_string(),
                    ],
                });
            } else if action == "upscale_ai" {
                if target != "png" {
                    return Ok(plan_error(
                        "unsupported_conversion",
                        "AI upscale requires PNG output.".to_string(),
                    ));
                }
                route = Some(Route {
                    backend: "Real-ESRGAN NCNN Vulkan".to_string(),
                    requirements: vec!["realesrgan_ncnn".to_string()],
                    fidelity: "lossy_visual",
                    warnings: vec![
                        "Upscaling synthesizes plausible detail and is not evidence of original fine detail."
                            .to_string(),
                    ],
                });
            } else {
                if action == "watermark" {
                    let wm_ok = matches!(args.get("watermarkPath"), Some(Value::String(s)) if !s.trim().is_empty());
                    if !wm_ok {
                        return Ok(plan_error(
                            "invalid_argument",
                            "watermarkPath must identify a workspace raster image.".to_string(),
                        ));
                    }
                    let wm_arg = serde_json::json!({
                        "inputPath": args.get("watermarkPath").cloned().unwrap_or(Value::Null)
                    });
                    let mark = media_inspect_value(req, &wm_arg)?;
                    let mark_fmt = mark
                        .get("format")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if !RASTERS.contains(&mark_fmt) {
                        return Ok(plan_error(
                            "unsupported_format",
                            "Watermark must be a raster image.".to_string(),
                        ));
                    }
                }
                if action == "compress" {
                    if !["jpg", "jpeg", "webp", "avif", "png"].contains(&target.as_str()) {
                        return Ok(plan_error(
                            "unsupported_format",
                            "Compression supports JPEG, WebP, AVIF, or PNG.".to_string(),
                        ));
                    }
                    let _ = media_compression_settings(args)?;
                    if ["width", "height", "left", "top", "fit", "allowEnlarge"]
                        .iter()
                        .any(|k| args.get(k).is_some())
                    {
                        return Ok(plan_error(
                            "invalid_argument",
                            "compress cannot resize/crop; use a separate operation."
                                .to_string(),
                        ));
                    }
                    route = Some(Route {
                        backend: "ffmpeg".to_string(),
                        requirements: vec!["ffmpeg".to_string()],
                        fidelity: if target == "png" {
                            "lossless_visual"
                        } else {
                            "lossy_visual"
                        },
                        warnings: vec![
                            "Size target is best-effort, never guaranteed; at most nine encoder passes."
                                .to_string(),
                            if target == "png" {
                                "PNG optimization is lossless; quality is ignored.".to_string()
                            } else {
                                "Lossy output can change pixels and strip metadata.".to_string()
                            },
                            "If same-format recompression would enlarge the image, original bytes are copied instead."
                                .to_string(),
                            if ["jpg", "jpeg"].contains(&target.as_str()) {
                                "JPEG flattens any transparency to white.".to_string()
                            } else {
                                "Transparency is supported where the format allows.".to_string()
                            },
                        ],
                    });
                } else {
                    route = Some(Route {
                        backend: "ffmpeg".to_string(),
                        requirements: vec!["ffmpeg".to_string()],
                        fidelity: if ["jpg", "jpeg", "webp", "avif"]
                            .contains(&target.as_str())
                        {
                            "lossy_visual"
                        } else {
                            "lossless_visual"
                        },
                        warnings: if action == "watermark" {
                            vec![
                                "The watermark remains part of the resulting raster image, not an editable layer."
                                    .to_string(),
                            ]
                        } else {
                            Vec::new()
                        },
                    });
                }
            }
        } else if types.iter().all(|t| RASTERS.contains(&t.as_str())) {
            if target == "pdf" {
                route = Some(Route {
                    backend: "ffmpeg + slice-pdf".to_string(),
                    requirements: vec!["ffmpeg".to_string()],
                    fidelity: "lossless_visual",
                    warnings: vec!["PDF pages contain raster images.".to_string()],
                });
            } else if paths.len() == 1 && OUTPUT_RASTERS.contains(&target.as_str()) {
                route = Some(Route {
                    backend: "ffmpeg".to_string(),
                    requirements: vec!["ffmpeg".to_string()],
                    fidelity: if ["jpg", "jpeg", "webp", "avif"]
                        .contains(&target.as_str())
                    {
                        "lossy_visual"
                    } else {
                        "lossless_visual"
                    },
                    warnings: Vec::new(),
                });
            }
        } else if types.len() == 1 && input == "pdf" {
            if ["png", "jpg", "jpeg", "webp"].contains(&target.as_str()) {
                route = Some(Route {
                    backend: "python (media_backend.py render_pdf)".to_string(),
                    requirements: vec![
                        "python".to_string(),
                        "pymupdf".to_string(),
                        "pillow".to_string(),
                    ],
                    fidelity: "lossy_visual",
                    warnings: vec!["PDF pages are rendered as images.".to_string()],
                });
            } else if target == "docx" {
                route = Some(Route {
                    backend: "python (media_backend.py pdf_editable)".to_string(),
                    requirements: vec![
                        "python".to_string(),
                        "pymupdf".to_string(),
                        "python_docx".to_string(),
                    ],
                    fidelity: "editable_text",
                    warnings: vec![
                        "Text-only reconstruction cannot preserve exact layout and does not OCR scanned pages."
                            .to_string(),
                    ],
                });
            } else if target == "xlsx" {
                route = Some(Route {
                    backend: "python (media_backend.py pdf_editable)".to_string(),
                    requirements: vec![
                        "python".to_string(),
                        "pymupdf".to_string(),
                        "openpyxl".to_string(),
                    ],
                    fidelity: "structured_table",
                    warnings: vec![
                        "Only tables detected on each page are extracted; review cell alignment."
                            .to_string(),
                    ],
                });
            } else if target == "pptx" {
                route = Some(Route {
                    backend: "python (media_backend.py pdf_editable)".to_string(),
                    requirements: vec![
                        "python".to_string(),
                        "pymupdf".to_string(),
                        "python_pptx".to_string(),
                    ],
                    fidelity: "raster_slide",
                    warnings: vec![
                        "Slides visually preserve PDF pages as pictures, not editable shapes."
                            .to_string(),
                    ],
                });
            }
        } else if types.len() == 1 && OFFICE.contains(&input.as_str()) {
            if input == "xlsx" && (target == "csv" || target == "tsv") {
                route = Some(Route {
                    backend: "slice-xlsx".to_string(),
                    requirements: Vec::new(),
                    fidelity: "structured_table",
                    warnings: vec![
                        "Only the first worksheet is exported as delimited text.".to_string(),
                    ],
                });
            } else if target == "pdf"
                || ["png", "jpg", "jpeg", "webp"].contains(&target.as_str())
            {
                route = Some(Route {
                    backend: "LibreOffice or Windows Office".to_string(),
                    requirements: if target == "pdf" {
                        Vec::new()
                    } else {
                        vec!["pymupdf".to_string(), "pillow".to_string()]
                    },
                    fidelity: if ["png", "jpg", "jpeg", "webp"]
                        .contains(&target.as_str())
                    {
                        "lossy_visual"
                    } else {
                        "lossless_visual"
                    },
                    warnings: vec![
                        "Rendering depends on installed fonts and Office backend.".to_string(),
                    ],
                });
            }
        } else if types.len() == 1
            && ((input == "csv" || input == "tsv") && target == "xlsx"
                || input == "xlsx" && (target == "csv" || target == "tsv"))
        {
            route = Some(Route {
                backend: "slice-xlsx".to_string(),
                requirements: Vec::new(),
                fidelity: "structured_table",
                warnings: if input == "xlsx" {
                    vec![
                        "Only the first worksheet is exported as delimited text.".to_string(),
                    ]
                } else {
                    Vec::new()
                },
            });
        }
        let Some(route) = route else {
            return Ok(plan_error(
                "unsupported_conversion",
                format!(
                    "No implemented conversion route exists for {} -> {}",
                    types.join("+"),
                    target
                ),
            ));
        };
        let caps = media_capabilities_value();
        let available = caps.get("available").cloned().unwrap_or(Value::Null);
        let avail_get = |name: &str| -> bool {
            available
                .get(name)
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
        };
        let mut missing: Vec<String> = route
            .requirements
            .iter()
            .filter(|name| !avail_get(name))
            .cloned()
            .collect();
        if route.backend == "LibreOffice or Windows Office"
            && !avail_get("libreoffice")
            && !avail_get("office_win32")
        {
            missing.push("libreoffice_or_windows_office".to_string());
        }
        let mut result = serde_json::Map::new();
        result.insert("status".to_string(), Value::String("ok".to_string()));
        result.insert("supported".to_string(), Value::Bool(true));
        result.insert("ready".to_string(), Value::Bool(missing.is_empty()));
        result.insert("mode".to_string(), Value::String(mode.to_string()));
        result.insert(
            "inputFormats".to_string(),
            Value::Array(types.iter().map(|t| Value::String(t.clone())).collect()),
        );
        result.insert(
            "targetFormat".to_string(),
            Value::String(target.clone()),
        );
        result.insert(
            "backend".to_string(),
            Value::String(route.backend.clone()),
        );
        result.insert(
            "requiredBackends".to_string(),
            Value::Array(
                route
                    .requirements
                    .iter()
                    .map(|r| Value::String(r.clone()))
                    .collect(),
            ),
        );
        result.insert(
            "missingBackends".to_string(),
            Value::Array(missing.iter().map(|r| Value::String(r.clone())).collect()),
        );
        result.insert(
            "fidelity".to_string(),
            Value::String(route.fidelity.to_string()),
        );
        result.insert(
            "warnings".to_string(),
            Value::Array(
                route
                    .warnings
                    .iter()
                    .map(|w| Value::String(w.clone()))
                    .collect(),
            ),
        );
        if mode == "transform"
            && args.get("operation").and_then(|v| v.as_str()) == Some("compress")
        {
            let (_, requested) = media_compression_settings(args)?;
            result.insert(
                "operation".to_string(),
                Value::String("compress".to_string()),
            );
            result.insert(
                "requestedTargetBytes".to_string(),
                requested.map(Value::from).unwrap_or(Value::Null),
            );
            result.insert("targetGuaranteed".to_string(), Value::Bool(false));
            result.insert(
                "maxQualityAttempts".to_string(),
                Value::Number(9.into()),
            );
        }
        let hashes: Vec<Value> = inspected
            .iter()
            .map(|v| v.get("sha256").cloned().unwrap_or(Value::Null))
            .collect();
        result.insert("inputHashes".to_string(), Value::Array(hashes));
        result.insert("noFileCreated".to_string(), Value::Bool(true));
        Ok(Value::Object(result))
    })();
    match run {
        Ok(v) => v,
        Err(e) => {
            let mut err_val = media_error_value(&e);
            if let Value::Object(map) = &mut err_val {
                map.insert("supported".to_string(), Value::Bool(false));
            }
            err_val
        }
    }
}

pub(crate) fn execute_media_plan(req: &TurnRequest, args: &Value) -> (String, bool) {
    let value = media_plan_value(req, args);
    (
        serde_json::to_string(&value).unwrap_or_else(|_| "{}".to_string()),
        false,
    )
}

fn media_publish_python_outputs(
    paths: &[String],
    stage: &str,
    output: &str,
) -> MediaResult<(Vec<Value>, String, Vec<String>)> {
    let _ = stage;
    let mut outputs: Vec<Value> = Vec::new();
    let out_dir = Path::new(output)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    for source in paths {
        let source_abs = if Path::new(source).is_absolute() {
            source.clone()
        } else {
            resolve_against_workspace(&out_dir, source)
        };
        let target = if source_abs == stage {
            output.to_string()
        } else {
            format!(
                "{}/{}",
                out_dir.trim_end_matches('/'),
                path_last_segment(&source_abs)
            )
        };
        if target == source_abs {
            let attested = media_attest(&target, 200 * 1024 * 1024)?;
            outputs.push(attested);
            continue;
        }
        let attested = media_publish_stage(&source_abs, &target)?;
        outputs.push(attested);
    }
    Ok((outputs, "python".to_string(), Vec::new()))
}

fn zip_write_stored(entries: &[(String, Vec<u8>)]) -> Vec<u8> {
    fn crc32(data: &[u8]) -> u32 {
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
    let mut out: Vec<u8> = Vec::new();
    let mut central: Vec<(String, u32, u32, u32)> = Vec::new();
    for (name, data) in entries {
        let offset = out.len() as u32;
        let crc = crc32(data);
        let size = data.len() as u32;
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(data);
        central.push((name.clone(), offset, size, crc));
    }
    let cd_start = out.len() as u32;
    for (name, offset, size, crc) in &central {
        out.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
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
    out
}

fn parse_csv_rows(text: &str, delim: char) -> Vec<Vec<String>> {
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(c);
            }
        } else if c == '"' && field.is_empty() {
            in_quotes = true;
        } else if c == delim {
            row.push(std::mem::take(&mut field));
        } else if c == '\n' || c == '\r' {
            if c == '\r' && chars.peek() == Some(&'\n') {
                chars.next();
            }
            row.push(std::mem::take(&mut field));
            rows.push(std::mem::take(&mut row));
        } else {
            field.push(c);
        }
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }
    rows
}

fn xml_escape_text(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn csv_to_xlsx_bytes(text: &str, delim: char) -> Vec<u8> {
    let rows = parse_csv_rows(text, delim);
    let mut sheet = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData>",
    );
    for (ri, row) in rows.iter().enumerate() {
        sheet.push_str(&format!("<row r=\"{}\">", ri + 1));
        for (ci, value) in row.iter().enumerate() {
            let mut col = String::new();
            let mut n = ci + 1;
            while n > 0 {
                let rem = (n - 1) % 26;
                col.insert(0, (b'A' + rem as u8) as char);
                n = (n - 1) / 26;
            }
            sheet.push_str(&format!(
                "<c r=\"{}{}\" t=\"inlineStr\"><is><t>{}</t></is></c>",
                col,
                ri + 1,
                xml_escape_text(value)
            ));
        }
        sheet.push_str("</row>");
    }
    sheet.push_str("</sheetData></worksheet>");
    let content_types = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/><Override PartName=\"/xl/worksheets/sheet1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/></Types>";
    let root_rels = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/></Relationships>";
    let workbook = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets><sheet name=\"Sheet1\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>";
    let workbook_rels = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/></Relationships>";
    zip_write_stored(&[
        ("[Content_Types].xml".to_string(), content_types.as_bytes().to_vec()),
        ("_rels/.rels".to_string(), root_rels.as_bytes().to_vec()),
        ("xl/workbook.xml".to_string(), workbook.as_bytes().to_vec()),
        (
            "xl/_rels/workbook.xml.rels".to_string(),
            workbook_rels.as_bytes().to_vec(),
        ),
        (
            "xl/worksheets/sheet1.xml".to_string(),
            sheet.as_bytes().to_vec(),
        ),
    ])
}

fn pdf_build_image_pdf(images: &[(Vec<u8>, i64, i64)]) -> Vec<u8> {
    // images: (jpeg bytes, width px, height px). Page size in points = px * 0.75 (TS).
    let mut objects: Vec<(u32, Vec<u8>)> = Vec::new();
    let mut next: u32 = 3;
    let mut page_nums: Vec<u32> = Vec::new();
    let mut page_bodies: Vec<(u32, Vec<u8>)> = Vec::new();
    for (idx, (jpeg, w, h)) in images.iter().enumerate() {
        let page_num = next;
        let content_num = next + 1;
        let xobj_num = next + 2;
        next += 3;
        let pw = pdf_fmt_num(*w as f64 * 0.75);
        let ph = pdf_fmt_num(*h as f64 * 0.75);
        let content = format!("q {} 0 0 {} 0 0 cm /Im{} Do Q", pw, ph, idx);
        let mut page_body = format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {} {}] /Resources << /XObject << /Im{} {} 0 R >> >> /Contents {} 0 R >>",
            pw, ph, idx, xobj_num, content_num
        )
        .into_bytes();
        let _ = &mut page_body;
        page_bodies.push((page_num, page_body));
        page_bodies.push((
            content_num,
            format!(
                "<< /Length {} >>\nstream\n{}\nendstream",
                content.len(),
                content
            )
            .into_bytes(),
        ));
        let mut xobj: Vec<u8> = Vec::new();
        xobj.extend_from_slice(
            format!(
                "<< /Type /XObject /Subtype /Image /Width {} /Height {} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n",
                w,
                h,
                jpeg.len()
            )
            .as_bytes(),
        );
        xobj.extend_from_slice(jpeg);
        xobj.extend_from_slice(b"\nendstream");
        page_bodies.push((xobj_num, xobj));
        page_nums.push(page_num);
    }
    objects.push((
        1,
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
    ));
    let kids: Vec<String> = page_nums.iter().map(|n| format!("{} 0 R", n)).collect();
    objects.push((
        2,
        format!(
            "<< /Type /Pages /Kids [{}] /Count {} >>",
            kids.join(" "),
            page_nums.len()
        )
        .into_bytes(),
    ));
    objects.extend(page_bodies);
    objects.sort_by_key(|(n, _)| *n);
    let mut out: Vec<u8> = Vec::new();
    out.extend_from_slice(b"%PDF-1.4\n");
    let mut offsets: std::collections::HashMap<u32, usize> = std::collections::HashMap::new();
    for (num, body) in &objects {
        offsets.insert(*num, out.len());
        out.extend_from_slice(format!("{} 0 obj\n", num).as_bytes());
        out.extend_from_slice(body);
        if !body.ends_with(b"\n") {
            out.push(b'\n');
        }
        out.extend_from_slice(b"endobj\n");
    }
    let max_num = objects.iter().map(|(n, _)| *n).max().unwrap_or(0);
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
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
            max_num + 1,
            xref_start
        )
        .as_bytes(),
    );
    out
}

fn media_convert_inner(req: &TurnRequest, args: &Value) -> MediaResult<Value> {
    let workspace = pdf_root_dir(&req.workspace)?;
    const IMAGE_INPUTS: &[&str] = &[
        ".png", ".jpg", ".jpeg", ".webp", ".avif", ".tif", ".tiff", ".bmp", ".gif",
    ];
    const IMAGE_OUTPUTS: &[&str] = &[
        ".png", ".jpg", ".jpeg", ".webp", ".avif", ".tif", ".tiff", ".gif",
    ];
    const OFFICE: &[&str] = &[".docx", ".xlsx", ".pptx"];
    let raws: Vec<Value> = match args.get("inputPaths") {
        Some(Value::Array(items)) => items.clone(),
        _ => vec![args.get("inputPath").cloned().unwrap_or(Value::Null)],
    };
    if raws.is_empty() || raws.len() > 50 {
        return Err(media_fail(
            "invalid_argument",
            "Specify 1-50 inputs".to_string(),
        ));
    }
    let mut sources: Vec<(String, String)> = Vec::new();
    for raw in &raws {
        let raw_s = media_get_string(
            &serde_json::json!({"inputPath": raw}),
            "inputPath",
        )?;
        let source = media_scoped_path(&workspace, &raw_s, true)?;
        let ext = media_inspect_format(&source, 100 * 1024 * 1024)?;
        sources.push((source, ext));
    }
    let output = media_scoped_path(&workspace, &media_get_string(args, "outputPath")?, false)?;
    let target = {
        let base = path_last_segment(&output);
        match base.rfind('.') {
            Some(i) => base[i..].to_lowercase(),
            None => String::new(),
        }
    };
    let all_images = sources.iter().all(|(_, e)| IMAGE_INPUTS.contains(&e.as_str()));
    if all_images {
        let mut total_pixels: i64 = 0;
        let mut probes: Vec<MediaProbe> = Vec::new();
        for (source, ext) in &sources {
            let probe = media_probe(source, ext);
            let pixels = probe.width.unwrap_or(0) * probe.height.unwrap_or(0);
            if pixels < 1 || pixels > 40_000_000 {
                return Err(media_fail(
                    "limit_exceeded",
                    "Source image exceeds 40 megapixels".to_string(),
                ));
            }
            total_pixels += pixels;
            if total_pixels > 100_000_000 {
                return Err(media_fail(
                    "limit_exceeded",
                    "Combined source images exceed the 100-megapixel batch budget"
                        .to_string(),
                ));
            }
            if probe.pages > 1 && OFFICE.contains(&target.as_str()) {
                return Err(media_fail(
                    "unsupported_multiframe",
                    "Animated or multi-page raster sources cannot be embedded into Office documents"
                        .to_string(),
                ));
            }
            if probe.pages > 1 && args.get("frame").is_none() {
                return Err(media_fail(
                    "multi_frame_requires_selection",
                    "Animated raster sources require an explicit frame selection".to_string(),
                ));
            }
            probes.push(probe);
        }
        if target == ".pdf" {
            let stage = media_stage_path(&output);
            let dir = Path::new(&stage)
                .parent()
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|| workspace.clone());
            let mut images: Vec<(Vec<u8>, i64, i64)> = Vec::new();
            let mut temp_files: Vec<String> = Vec::new();
            let frame = match args.get("frame") {
                Some(_) => media_number_option(args.get("frame"), 0.0, 0.0, 100.0, "frame")? as i64,
                None => 0,
            };
            for (idx, (source, ext)) in sources.iter().enumerate() {
                let tmp = format!("{dir}/.sa-media-img-{}{}.jpg", rand_hex(8), idx);
                let mut cmd_args: Vec<String> = vec![
                    "-y".to_string(),
                    "-i".to_string(),
                    source.clone(),
                ];
                if probes[idx].pages > 1 || frame > 0 {
                    cmd_args.push("-vf".to_string());
                    cmd_args.push(format!("select='eq(n\\,{})',format=yuvj420p", frame));
                    cmd_args.push("-vsync".to_string());
                    cmd_args.push("vfr".to_string());
                } else {
                    cmd_args.push("-vf".to_string());
                    cmd_args.push("format=yuvj420p".to_string());
                }
                cmd_args.push("-q:v".to_string());
                cmd_args.push("3".to_string());
                cmd_args.push(tmp.clone());
                media_run_ffmpeg(&cmd_args, &req.workspace)?;
                let jpeg = std::fs::read(&tmp)
                    .map_err(|e| media_fail("backend_error", e.to_string()))?;
                let dims = media_probe(&tmp, ".jpg");
                images.push((
                    jpeg,
                    dims.width.unwrap_or(probes[idx].width.unwrap_or(0)),
                    dims.height.unwrap_or(probes[idx].height.unwrap_or(0)),
                ));
                temp_files.push(tmp);
                let _ = ext;
            }
            let pdf_bytes = pdf_build_image_pdf(&images);
            std::fs::write(&stage, &pdf_bytes)
                .map_err(|e| media_fail("backend_error", e.to_string()))?;
            let attested = media_publish_stage(&stage, &output)?;
            let _ = std::fs::remove_file(&stage);
            for t in &temp_files {
                let _ = std::fs::remove_file(t);
            }
            let _ = stage;
            return Ok(serde_json::json!({
                "status": "ok",
                "backend": "ffmpeg + slice-pdf",
                "outputs": [attested],
                "warnings": [],
            }));
        }
        if OFFICE.contains(&target.as_str()) {
            let stage = media_stage_path(&output);
            let task = serde_json::json!({
                "kind": "image_document",
                "sources": sources.iter().map(|(s, _)| s.clone()).collect::<Vec<_>>(),
                "output": stage,
                "targetExt": target,
            });
            let (paths, backend, warnings) = media_python_backend(task)?;
            let (outputs, _b, _w) = media_publish_python_outputs(&paths, &stage, &output)?;
            return Ok(serde_json::json!({
                "status": "ok",
                "backend": backend,
                "outputs": outputs,
                "warnings": warnings,
            }));
        }
        if IMAGE_OUTPUTS.contains(&target.as_str()) && sources.len() == 1 {
            let mut nested = args.clone();
            if let Value::Object(map) = &mut nested {
                map.insert(
                    "operation".to_string(),
                    Value::String("convert".to_string()),
                );
                map.insert(
                    "inputPath".to_string(),
                    raws[0].clone(),
                );
            }
            return media_transform_inner(req, &nested);
        }
    }
    if sources.len() != 1 {
        return Err(media_fail(
            "unsupported_conversion",
            "Multiple inputs are supported only for image-to-PDF/Office".to_string(),
        ));
    }
    let (first_source, first_ext) = sources[0].clone();
    if first_ext == ".pdf" && IMAGE_OUTPUTS.contains(&target.as_str()) {
        if ![".png", ".jpg", ".jpeg", ".webp"].contains(&target.as_str()) {
            return Err(media_fail(
                "unsupported_conversion",
                "PDF can render to PNG, JPEG, or WebP".to_string(),
            ));
        }
        let stage = media_stage_path(&output);
        let task = serde_json::json!({
            "kind": "render_pdf",
            "source": first_source,
            "output": stage,
            "page": args.get("page").cloned().unwrap_or(Value::Null),
            "allPages": args.get("allPages").cloned().unwrap_or(Value::Null),
            "dpi": args.get("dpi").cloned().unwrap_or(Value::Null),
        });
        let (paths, backend, warnings) = media_python_backend(task)?;
        let (outputs, _b, _w) = media_publish_python_outputs(&paths, &stage, &output)?;
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": backend,
            "outputs": outputs,
            "warnings": warnings,
        }));
    }
    if first_ext == ".pdf" && OFFICE.contains(&target.as_str()) {
        let stage = media_stage_path(&output);
        let task = serde_json::json!({
            "kind": "pdf_editable",
            "source": first_source,
            "output": stage,
            "targetExt": target,
        });
        let (paths, backend, warnings) = media_python_backend(task)?;
        let (outputs, _b, _w) = media_publish_python_outputs(&paths, &stage, &output)?;
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": backend,
            "outputs": outputs,
            "warnings": warnings,
        }));
    }
    if OFFICE.contains(&first_ext.as_str()) && target == ".pdf" {
        let stage = media_stage_path(&output);
        let task = serde_json::json!({
            "kind": "office_pdf",
            "source": first_source,
            "output": stage,
        });
        let (paths, backend, warnings) = media_python_backend(task)?;
        let (outputs, _b, _w) = media_publish_python_outputs(&paths, &stage, &output)?;
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": backend,
            "outputs": outputs,
            "warnings": warnings,
        }));
    }
    if OFFICE.contains(&first_ext.as_str())
        && [".png", ".jpg", ".jpeg", ".webp"].contains(&target.as_str())
    {
        let stage = media_stage_path(&output);
        let task = serde_json::json!({
            "kind": "office_image",
            "source": first_source,
            "output": stage,
            "page": args.get("page").cloned().unwrap_or(Value::Null),
            "allPages": args.get("allPages").cloned().unwrap_or(Value::Null),
            "dpi": args.get("dpi").cloned().unwrap_or(Value::Null),
        });
        let (paths, backend, warnings) = media_python_backend(task)?;
        let (outputs, _b, _w) = media_publish_python_outputs(&paths, &stage, &output)?;
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": backend,
            "outputs": outputs,
            "warnings": warnings,
        }));
    }
    if (first_ext == ".csv" || first_ext == ".tsv") && target == ".xlsx" {
        let text = std::fs::read_to_string(&first_source)
            .map_err(|e| media_fail("backend_error", e.to_string()))?;
        let delim = if first_ext == ".tsv" { '\t' } else { ',' };
        let bytes = csv_to_xlsx_bytes(&text, delim);
        let stage = media_stage_path(&output);
        std::fs::write(&stage, &bytes)
            .map_err(|e| media_fail("backend_error", e.to_string()))?;
        let attested = media_publish_stage(&stage, &output)?;
        let _ = std::fs::remove_file(&stage);
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": "slice-xlsx",
            "outputs": [attested],
            "warnings": [],
        }));
    }
    if first_ext == ".xlsx" && (target == ".csv" || target == ".tsv") {
        let bytes = std::fs::read(&first_source)
            .map_err(|e| media_fail("backend_error", e.to_string()))?;
        let sheets = xlsx_to_sheets(&bytes).map_err(|e| {
            media_fail("backend_error", format!("Workbook parse failed: {e}"))
        })?;
        if sheets.is_empty() {
            return Err(media_fail(
                "input_invalid",
                "Workbook is empty".to_string(),
            ));
        }
        let delim = if target == ".tsv" { '\t' } else { ',' };
        let sheet_xml = {
            // Re-derive rows joined with the target delimiter.
            let entries = zip_read_entries(&bytes)
                .map_err(|e| media_fail("backend_error", e))?;
            let shared = xlsx_shared_strings(&entries);
            // First sheet target resolution mirrors xlsx_to_sheets order:
            // reuse its CSV by re-joining fields is lossy for quoted commas,
            // so reparse the first sheet XML directly.
            let workbook_xml = zip_entry(&entries, "xl/workbook.xml")
                .map(|b| String::from_utf8_lossy(b).into_owned())
                .unwrap_or_default();
            let _ = workbook_xml;
            let first_name = sheets[0].0.clone();
            let _ = first_name;
            // Find first sheet xml via rels (same walk as xlsx_to_sheets).
            let sheets2 = xlsx_to_sheets(&bytes).unwrap_or_default();
            let _ = sheets2;
            // Direct: pick worksheets/sheet1.xml if present else first sheet csv with delim swap.
            match zip_entry(&entries, "xl/worksheets/sheet1.xml") {
                Some(xml_bytes) => {
                    let xml = String::from_utf8_lossy(xml_bytes).into_owned();
                    let rows = xlsx_sheet_rows(&xml, &shared);
                    rows.iter()
                        .map(|fields| {
                            fields
                                .iter()
                                .map(|f| csv_escape(f))
                                .collect::<Vec<_>>()
                                .join(&delim.to_string())
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                }
                None => sheets[0].1.clone(),
            }
        };
        let stage = media_stage_path(&output);
        std::fs::write(&stage, sheet_xml.as_bytes())
            .map_err(|e| media_fail("backend_error", e.to_string()))?;
        let attested = media_publish_stage(&stage, &output)?;
        let _ = std::fs::remove_file(&stage);
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": "slice-xlsx",
            "outputs": [attested],
            "warnings": ["Only the first worksheet was exported."],
        }));
    }
    Err(media_fail(
        "unsupported_conversion",
        format!(
            "No safe verified conversion route for {} -> {}",
            first_ext, target
        ),
    ))
}

pub(crate) fn execute_media_transform(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let output_raw = team_arg_string(args, "outputPath");
    if !output_raw.trim().is_empty() {
        let resolved_out = resolve_against_workspace(&req.workspace, &output_raw);
        if file_policy(req, std::slice::from_ref(&resolved_out), true) == Policy::Prompt
            && !ask_permission(req, tc, args, description, false)
        {
            return ("Permission denied by user".to_string(), true);
        }
    }
    match media_transform_inner(req, args) {
        Ok(v) => (
            serde_json::to_string(&v).unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
        Err(e) => (
            serde_json::to_string(&media_error_value(&e))
                .unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
    }
}

pub(crate) fn execute_media_convert(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let output_raw = team_arg_string(args, "outputPath");
    if !output_raw.trim().is_empty() {
        let resolved_out = resolve_against_workspace(&req.workspace, &output_raw);
        if file_policy(req, std::slice::from_ref(&resolved_out), true) == Policy::Prompt
            && !ask_permission(req, tc, args, description, false)
        {
            return ("Permission denied by user".to_string(), true);
        }
    }
    match media_convert_inner(req, args) {
        Ok(v) => (
            serde_json::to_string(&v).unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
        Err(e) => (
            serde_json::to_string(&media_error_value(&e))
                .unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
    }
}

pub(crate) fn execute_media_batch(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    if !session_granted(&req.session_id) && yolo_mode() == "off" {
        if !ask_permission(req, tc, args, description, false) {
            return ("Permission denied by user".to_string(), true);
        }
    }
    let jobs_arg = match args.get("jobs") {
        Some(Value::Array(items)) if !items.is_empty() && items.len() <= 20 => items.clone(),
        _ => {
            let e = media_fail(
                "invalid_argument",
                "Batch requires 1-20 jobs".to_string(),
            );
            return (
                serde_json::to_string(&media_error_value(&e))
                    .unwrap_or_else(|_| "{}".to_string()),
                false,
            );
        }
    };
    let total = jobs_arg.len();
    let mut jobs: Vec<Value> = Vec::new();
    for job in &jobs_arg {
        if !job.is_object() {
            jobs.push(serde_json::json!({"status": "failed", "code": "invalid_job"}));
        } else {
            let mode = job.get("mode").and_then(|v| v.as_str()).unwrap_or("");
            if mode != "convert" && mode != "transform" {
                let e = media_fail(
                    "invalid_job",
                    "Batch mode must be transform or convert".to_string(),
                );
                jobs.push(media_error_value(&e));
            } else {
                let result = if mode == "convert" {
                    media_convert_inner(req, job)
                } else {
                    media_transform_inner(req, job)
                };
                match result {
                    Ok(v) => jobs.push(v),
                    Err(e) => jobs.push(media_error_value(&e)),
                }
            }
        }
        if args.get("stopOnError").and_then(|v| v.as_bool()).unwrap_or(false)
            && jobs
                .last()
                .and_then(|j| j.get("status"))
                .and_then(|s| s.as_str())
                == Some("failed")
        {
            break;
        }
    }
    let succeeded = jobs
        .iter()
        .filter(|j| j.get("status").and_then(|s| s.as_str()) == Some("ok"))
        .count();
    let completed = jobs.len();
    let value = serde_json::json!({
        "status": if completed == total && succeeded == total { "ok" } else { "failed" },
        "completed": completed,
        "total": total,
        "succeeded": succeeded,
        "failed": completed - succeeded,
        "stoppedEarly": completed < total,
        "jobs": jobs,
    });
    (
        serde_json::to_string(&value).unwrap_or_else(|_| "{}".to_string()),
        false,
    )
}
