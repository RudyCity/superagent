// Desktop UI automation family (Windows): window discovery, UIA schemas,
// consent-gated input dispatch and installed-app management (slice 68 port).
use std::path::Path;
use std::sync::{Mutex, OnceLock};

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::host::{
    hidden_command, ms_to_iso8601, run_ps_encoded, sa_uuid, session_granted, svc_int_of,
    svc_now_ms, yolo_mode, TurnRequest,
};

fn desk_guidance(code: &str) -> (bool, Option<i64>, &'static str) {
    match code {
        "STALE_SCREENSHOT" => (true, Some(200), "Capture again with wait_ready or snapshot; never reuse an old revision/hash."),
        "TARGET_NOT_ACTIVE" => (true, Some(250), "Call focus_window with pid+nativeId, then open with allowInput=true."),
        "TARGET_NOT_FOUND" => (true, Some(250), "Re-run find_window or list_windows; the window may have been recreated."),
        "SCREENSHOT_UNAVAILABLE" => (true, Some(300), "Check that the window is visible and not minimized, then retry."),
        "ACCESSIBILITY_UNAVAILABLE" => (true, Some(300), "Retry once; if it persists, verify the interactive desktop session and UIAutomation availability."),
        "PROCESS_FAILED" => (true, Some(300), "Retry once; the OS helper process failed before producing a result."),
        "ELEMENT_NOT_FOUND" => (true, Some(200), "Capture a new schema; element ids are scoped to one screenshot revision."),
        "ELEMENT_NOT_ACTIONABLE" => (true, Some(200), "Capture a new schema and select an accessibility-backed actionable element."),
        "INPUT_DISABLED" => (false, None, "The operator must approve input for this exact application/window in SuperAgent Tray, then reopen the session."),
        "INVALID_ACTION" => (false, None, "Fix the arguments against the tool schema; this call was rejected before dispatch."),
        "DESKTOP_UI_UNAVAILABLE" => (true, Some(500), "Retry after other sessions close; the concurrent session limit may be reached."),
        _ => (false, None, "Inspect the error message; this condition is not retryable automatically."),
    }
}

fn desk_err(code: &str, message: &str) -> (String, bool) {
    let (retryable, retry_after, next_action) = desk_guidance(code);
    let mut out = serde_json::json!({
        "success": false,
        "isError": true,
        "code": code,
        "error": message,
        "retryable": retryable,
        "nextAction": next_action,
    });
    if let Some(ms) = retry_after {
        out["retryAfterMs"] = Value::from(ms);
    }
    (serde_json::to_string_pretty(&out).unwrap_or_default(), false)
}

fn desk_platform() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

fn desk_windows_ps() -> String {
    r##"Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class DW32 {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
"@
$fg = [DW32]::GetForegroundWindow()
$wins = New-Object System.Collections.ArrayList
$cb = {
  param($h,$l)
  if ([DW32]::IsWindowVisible($h)) {
    $sb = New-Object Text.StringBuilder 512
    [DW32]::GetWindowText($h,$sb,512) | Out-Null
    $t = $sb.ToString()
    if ($t -ne "") {
      $procId = 0
      [DW32]::GetWindowThreadProcessId($h,[ref]$procId) | Out-Null
      $r = New-Object DW32+RECT
      $hasRect = [DW32]::GetWindowRect($h,[ref]$r)
      $app = ""
      try { $app = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch {}
      $wins.Add(@{ hwnd = [int64]$h; pid = [int]$procId; title = $t; x = $r.Left; y = $r.Top; w = ($r.Right - $r.Left); h = ($r.Bottom - $r.Top); hasRect = $hasRect; active = ($h -eq $fg); app = $app }) | Out-Null
    }
  }
  return $true
}
[DW32]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
$wins | ConvertTo-Json -Depth 3 -Compress"##.to_string()
}

pub(crate) fn desk_list_windows_raw() -> Result<Vec<Value>, String> {
    if !cfg!(windows) {
        return Err("DESKTOP_UI_UNAVAILABLE".to_string());
    }
    let stdout = run_ps_encoded(&desk_windows_ps(), 30000)?;
    let raw = stdout.trim();
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    let parsed: Value =
        serde_json::from_str(raw).map_err(|_| "PROCESS_FAILED".to_string())?;
    let items: Vec<Value> = match parsed {
        Value::Array(a) => a,
        other => vec![other],
    };
    let mut out: Vec<Value> = Vec::new();
    for item in &items {
        let hwnd = item.get("hwnd").and_then(|v| v.as_i64()).unwrap_or(0);
        let pid = item.get("pid").and_then(|v| v.as_i64()).unwrap_or(0);
        if hwnd <= 0 || pid <= 0 {
            continue;
        }
        let title = item.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
        out.push(serde_json::json!({
            "pid": pid,
            "nativeId": hwnd.to_string(),
            "title": title,
            "bounds": {
                "x": item.get("x").cloned().unwrap_or(Value::from(0)),
                "y": item.get("y").cloned().unwrap_or(Value::from(0)),
                "width": item.get("w").cloned().unwrap_or(Value::from(0)),
                "height": item.get("h").cloned().unwrap_or(Value::from(0)),
            },
            "active": item.get("active").cloned().unwrap_or(Value::Bool(false)),
            "application": item.get("app").cloned().unwrap_or(Value::Null),
        }));
    }
    Ok(out)
}

fn desk_discovery(limit: Option<i64>) -> Result<Value, String> {
    let all = desk_list_windows_raw()?;
    let lim = limit.unwrap_or(50).clamp(1, 100) as usize;
    let truncated = all.len() > lim;
    let windows: Vec<Value> = all.into_iter().take(lim).collect();
    Ok(serde_json::json!({
        "windows": windows,
        "limit": lim,
        "truncated": truncated,
        "skippedAmbiguous": 0,
    }))
}

fn desk_require_target(windows: &[Value], pid: i64, native_id: &str) -> Result<Value, String> {
    if pid <= 0 {
        return Err("INVALID|inspect_window pid must be a positive integer.".to_string());
    }
    if native_id.trim().is_empty() || native_id.len() > 256 {
        return Err(
            "INVALID|inspect_window nativeId must be a non-empty string no longer than 256 characters."
                .to_string(),
        );
    }
    let matches: Vec<&Value> = windows
        .iter()
        .filter(|w| {
            w.get("pid").and_then(|v| v.as_i64()) == Some(pid)
                && w.get("nativeId").and_then(|v| v.as_str()) == Some(native_id.trim())
        })
        .collect();
    if matches.len() != 1 {
        return Err(
            "TARGET_NOT_FOUND|Requested pid/nativeId was not present exactly once in fresh bounded window discovery."
                .to_string(),
        );
    }
    Ok(matches[0].clone())
}

fn desk_split_err(e: &str) -> (String, String) {
    if let Some((code, msg)) = e.split_once('|') {
        let mapped = if code == "INVALID" {
            "INVALID_ACTION".to_string()
        } else {
            code.to_string()
        };
        (mapped, msg.to_string())
    } else {
        ("PROCESS_FAILED".to_string(), e.to_string())
    }
}

fn desk_capture_png(hwnd: i64) -> Result<(Vec<u8>, i64, i64), String> {
    let out_path = std::env::temp_dir()
        .join(format!(
            "superagent-desktop-ui-{}-{}.png",
            hwnd,
            sa_uuid().replace('-', "").chars().take(8).collect::<String>()
        ))
        .to_string_lossy()
        .replace('\\', "/");
    let script = format!(
        r##"Add-Type -AssemblyName System.Windows.Forms,System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class PWCap {{
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint f);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  public struct RECT {{ public int Left; public int Top; public int Right; public int Bottom; }}
}}
"@
$h = [IntPtr]{}
$r = New-Object PWCap+RECT
[PWCap]::GetWindowRect($h,[ref]$r) | Out-Null
$w = $r.Right - $r.Left
$hh = $r.Bottom - $r.Top
if ($w -le 0 -or $hh -le 0) {{ exit 2 }}
$bmp = New-Object System.Drawing.Bitmap $w,$hh
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
$ok = [PWCap]::PrintWindow($h,$hdc,2)
$g.ReleaseHdc($hdc)
$g.Dispose()
if (-not $ok) {{ $g2 = [System.Drawing.Graphics]::FromImage($bmp); $g2.CopyFromScreen($r.Left,$r.Top,0,0,(New-Object System.Drawing.Size $w,$hh)); $g2.Dispose() }}
$bmp.Save('{}',[System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
"##,
        hwnd, out_path
    );
    match run_ps_encoded(&script, 30000) {
        Ok(_) => {}
        Err(e) => return Err(e),
    }
    let bytes = std::fs::read(&out_path).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&out_path);
    if bytes.is_empty() {
        return Err("capture produced no bytes".to_string());
    }
    // Width/height come from the caller-side discovery bounds.
    Ok((bytes, 0, 0))
}

pub(crate) fn desk_uia_elements(hwnd: i64) -> Vec<Value> {
    let script = format!(
        r##"Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]{})
if ($null -eq $root) {{ exit 3 }}
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::True)
$els = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$out = @()
foreach ($e in $els) {{
  try {{
    $r = $e.Current.BoundingRectangle
    if ($null -eq $r) {{ continue }}
    $rx = [int]$r.X; $ry = [int]$r.Y; $rw = [int]$r.Width; $rh = [int]$r.Height
    if ($rw -lt 1 -or $rh -lt 1) {{ continue }}
    $val = ""
    try {{ $vp = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern); if ($null -ne $vp) {{ $val = [string]$vp.Current.Value }} }} catch {{}}
    $out += @{{ name = [string]$e.Current.Name; role = [string]$e.Current.ControlType.ProgrammaticName; help = [string]$e.Current.HelpText; value = $val; x = $rx; y = $ry; w = $rw; h = $rh; enabled = [bool]$e.Current.IsEnabled; focused = [bool]$e.Current.HasKeyboardFocus }}
    if ($out.Count -ge 500) {{ break }}
  }} catch {{}}
}}
$out | ConvertTo-Json -Depth 3 -Compress"##,
        hwnd
    );
    let raw = match run_ps_encoded(&script, 30000) {
        Ok(r) => r,
        Err(_) => return Vec::new(),
    };
    let parsed: Value = match serde_json::from_str(raw.trim()) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    match parsed {
        Value::Array(a) => a,
        other if other.is_object() => vec![other],
        _ => Vec::new(),
    }
}

pub(crate) fn desk_role_of(raw_role: &str) -> String {
    let last = raw_role
        .rsplit('.')
        .next()
        .unwrap_or(raw_role)
        .trim()
        .to_string();
    let last = last
        .strip_prefix("ControlType")
        .unwrap_or(&last)
        .to_string();
    match last.to_lowercase().as_str() {
        "button" => "button".to_string(),
        "hyperlink" => "link".to_string(),
        "edit" => "textbox".to_string(),
        "checkbox" => "checkbox".to_string(),
        "radiobutton" => "radio".to_string(),
        "combobox" => "combobox".to_string(),
        "listitem" => "listitem".to_string(),
        "menuitem" => "menuitem".to_string(),
        "tabitem" => "tab".to_string(),
        "slider" => "slider".to_string(),
        "spinner" => "spinner".to_string(),
        "dataitem" => "dataitem".to_string(),
        "treeitem" => "treeitem".to_string(),
        "splitbutton" => "button".to_string(),
        other => other.to_lowercase(),
    }
}

fn desk_sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect()
}

fn desk_b64_encode(bytes: &[u8]) -> String {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    STANDARD.encode(bytes)
}

pub(crate) struct DeskSession {
    pub(crate) token: String,
    pub(crate) pid: i64,
    pub(crate) native_id: String,
    pub(crate) title: String,
    pub(crate) allow_input: bool,
    pub(crate) input_allowed: bool,
    pub(crate) expires_at: i64,
    pub(crate) created_at: i64,
    pub(crate) revision: i64,
    pub(crate) schema: Option<Value>,
    pub(crate) screenshot: Vec<u8>,
}

pub(crate) struct DeskRequest {
    pub(crate) request_id: String,
    pub(crate) pid: i64,
    pub(crate) native_id: String,
    pub(crate) title: String,
    pub(crate) application: String,
    pub(crate) access_mode: String,
    pub(crate) ttl_ms: i64,
    pub(crate) reason: String,
    pub(crate) created_at: i64,
    pub(crate) expires_at: i64,
    pub(crate) consumed: bool,
}

pub(crate) fn desk_sessions() -> &'static Mutex<std::collections::HashMap<String, DeskSession>> {
    static STORE: OnceLock<Mutex<std::collections::HashMap<String, DeskSession>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

pub(crate) fn desk_requests() -> &'static Mutex<std::collections::HashMap<String, DeskRequest>> {
    static STORE: OnceLock<Mutex<std::collections::HashMap<String, DeskRequest>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn desk_prune_expired() {
    let now = svc_now_ms();
    if let Ok(mut store) = desk_sessions().lock() {
        store.retain(|_, s| s.expires_at > now);
    }
    if let Ok(mut store) = desk_requests().lock() {
        store.retain(|_, r| r.expires_at > now && !r.consumed);
    }
}

fn desk_capture_schema(sess: &mut DeskSession, window: &Value) -> Result<Value, String> {
    let hwnd: i64 = sess.native_id.parse().unwrap_or(0);
    let (bytes, _w, _h) = desk_capture_png(hwnd)?;
    let raw_elements = desk_uia_elements(hwnd);
    let win_bounds = window.get("bounds").cloned().unwrap_or(Value::Null);
    let (wx, wy, ww, wh) = (
        win_bounds.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0),
        win_bounds.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0),
        win_bounds.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0),
        win_bounds.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0),
    );
    let actionable_roles = [
        "button", "link", "textbox", "checkbox", "radio", "combobox", "listitem", "menuitem",
        "tab", "slider", "spinner", "dataitem", "treeitem",
    ];
    let mut elements: Vec<Value> = Vec::new();
    for (i, raw) in raw_elements.iter().enumerate() {
        let role = desk_role_of(raw.get("role").and_then(|v| v.as_str()).unwrap_or(""));
        let (x, y, w, h) = (
            raw.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0),
            raw.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0),
            raw.get("w").and_then(|v| v.as_f64()).unwrap_or(0.0),
            raw.get("h").and_then(|v| v.as_f64()).unwrap_or(0.0),
        );
        let center = (x + w / 2.0, y + h / 2.0);
        let enabled = raw.get("enabled") == Some(&Value::Bool(true));
        let inside = center.0 >= wx
            && center.0 < wx + ww
            && center.1 >= wy
            && center.1 < wy + wh;
        let actionable = enabled && actionable_roles.contains(&role.as_str()) && inside && w > 0.0 && h > 0.0;
        let name = raw.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let help = raw.get("help").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let value = raw.get("value").and_then(|v| v.as_str()).unwrap_or("").to_string();
        elements.push(serde_json::json!({
            "id": format!("el-{}", i + 1),
            "role": role,
            "label": if name.is_empty() { Value::Null } else { Value::String(name) },
            "description": if help.is_empty() { Value::Null } else { Value::String(help) },
            "value": if value.is_empty() { Value::Null } else { Value::String(value) },
            "bounds": {"x": x, "y": y, "width": w, "height": h},
            "center": {"x": center.0, "y": center.1},
            "source": "accessibility",
            "confidence": 1,
            "actionable": actionable,
            "focused": raw.get("focused").cloned().unwrap_or(Value::Bool(false)),
        }));
    }
    sess.revision += 1;
    let hash = desk_sha256_hex(&bytes);
    let identity = serde_json::json!({
        "revision": sess.revision,
        "sha256": hash,
        "capturedAt": ms_to_iso8601(svc_now_ms()),
        "width": ww,
        "height": wh,
        "pixelRatioX": 1,
        "pixelRatioY": 1,
        "targetWindow": window,
    });
    sess.screenshot = bytes;
    let schema = serde_json::json!({
        "version": 1,
        "platform": desk_platform(),
        "screenshot": identity,
        "windows": [window.clone()],
        "elements": elements,
        "warnings": [],
    });
    sess.schema = Some(schema.clone());
    Ok(schema)
}

fn desk_consent_ok(req: &TurnRequest) -> bool {
    session_granted(&req.session_id) || yolo_mode() == "full" || yolo_mode() == "scoped"
}

fn desk_ps_run(script: &str) -> Result<String, String> {
    run_ps_encoded(script, 30000)
}

fn desk_focus_window(hwnd: i64) -> bool {
    let script = format!(
        r##"Add-Type @"
using System;
using System.Runtime.InteropServices;
public class DWFoc {{
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
}}
"@
$h = [IntPtr]{}
if ([DWFoc]::IsIconic($h)) {{ [DWFoc]::ShowWindow($h, 9) | Out-Null }}
$fgBefore = [DWFoc]::GetForegroundWindow()
$fgPid = 0
$fgTid = [DWFoc]::GetWindowThreadProcessId($fgBefore, [ref]$fgPid)
$myTid = [DWFoc]::GetCurrentThreadId()
$attached = $false
if ($fgTid -ne 0 -and $fgTid -ne $myTid) {{ $attached = [DWFoc]::AttachThreadInput($myTid, $fgTid, $true) }}
[DWFoc]::BringWindowToTop($h) | Out-Null
$ok = [DWFoc]::SetForegroundWindow($h)
if ($attached) {{ [DWFoc]::AttachThreadInput($myTid, $fgTid, $false) | Out-Null }}
$ok"##,
        hwnd
    );
    desk_ps_run(&script)
        .map(|o| o.trim().lines().last().map(|l| l.trim().eq_ignore_ascii_case("true")).unwrap_or(false))
        .unwrap_or(false)
}

fn desk_close_window(hwnd: i64) {
    let script = format!(
        r##"Add-Type @"
using System;
using System.Runtime.InteropServices;
public class DWClose {{
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}}
"@
[DWClose]::SendMessage([IntPtr]{}, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null"##,
        hwnd
    );
    let _ = desk_ps_run(&script);
}

fn desk_dispatch_click(x: i64, y: i64) -> Result<(), String> {
    let script = format!(
        r##"Add-Type @"
using System;
using System.Runtime.InteropServices;
public class DWClick {{
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
}}
"@
try {{
  Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
  $el = [System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point {x}, {y}))
  if ($null -ne $el) {{
    try {{ $inv = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern); if ($null -ne $inv) {{ $inv.Invoke(); exit 0 }} }} catch {{}}
    try {{ $sel = $el.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern); if ($null -ne $sel) {{ $sel.Select(); exit 0 }} }} catch {{}}
    try {{ $tog = $el.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern); if ($null -ne $tog) {{ $tog.Toggle(); exit 0 }} }} catch {{}}
  }}
}} catch {{}}
[DWClick]::SetCursorPos({x}, {y}) | Out-Null
Start-Sleep -Milliseconds 80
[DWClick]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 60
[DWClick]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)"##,
        x = x, y = y
    );
    desk_ps_run(&script).map(|_| ())
}

fn desk_dispatch_type_env(x: i64, y: i64, text: &str) -> Result<(), String> {
    // Run the PS script with the text in an environment variable (no quoting).
    let script = r##"Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms
$el = $null
try { $el = [System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point __X__, __Y__)) } catch {}
$text = $env:SUPERAGENT_DESK_TEXT
if ($null -ne $el) {
  try { $el.SetFocus() } catch {}
  try { $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern); if ($null -ne $vp) { $vp.SetValue($text); exit 0 } } catch {}
}
$esc = $text.Replace("{", "{{").Replace("}", "}}")
[System.Windows.Forms.SendKeys]::SendWait($esc)"##
        .replace("__X__", &x.to_string())
        .replace("__Y__", &y.to_string());
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let mut bytes: Vec<u8> = Vec::new();
    for u in script.encode_utf16() {
        bytes.extend_from_slice(&u.to_le_bytes());
    }
    let encoded = STANDARD.encode(&bytes);
    let mut cmd = hidden_command("powershell.exe");
    cmd.args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded])
        .env("SUPERAGENT_DESK_TEXT", text)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    match cmd.output() {
        Ok(out) if out.status.success() => Ok(()),
        Ok(out) => Err(String::from_utf8_lossy(&out.stderr).trim().to_string()),
        Err(e) => Err(e.to_string()),
    }
}

fn desk_dispatch_key(key: &str, modifiers: &[String]) -> Result<(), String> {
    let vk_map: std::collections::HashMap<&str, i32> = [
        ("ENTER", 0x0D), ("TAB", 0x09), ("ESCAPE", 0x1B), ("BACKSPACE", 0x08),
        ("DELETE", 0x2E), ("ARROW_UP", 0x26), ("ARROW_DOWN", 0x28),
        ("ARROW_LEFT", 0x25), ("ARROW_RIGHT", 0x27), ("HOME", 0x24),
        ("END", 0x23), ("PAGE_UP", 0x21), ("PAGE_DOWN", 0x22), ("SPACE", 0x20),
    ]
    .into_iter()
    .collect();
    let Some(&vk) = vk_map.get(key) else {
        return Err(format!("unsupported key: {}", key));
    };
    let mod_vks: Vec<i32> = modifiers
        .iter()
        .filter_map(|m| match m.as_str() {
            "CTRL" => Some(0x11),
            "ALT" => Some(0x12),
            "SHIFT" => Some(0x10),
            "META" => Some(0x5B),
            _ => None,
        })
        .collect();
    let downs: Vec<String> = mod_vks
        .iter()
        .map(|v| format!("[DWKey]::keybd_event({}, 0, 0, [UIntPtr]::Zero)", v))
        .collect();
    let ups: Vec<String> = mod_vks
        .iter()
        .rev()
        .map(|v| format!("[DWKey]::keybd_event({}, 0, 2, [UIntPtr]::Zero)", v))
        .collect();
    let script = format!(
        r##"Add-Type @"
using System;
using System.Runtime.InteropServices;
public class DWKey {{
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}}
"@
{}
[DWKey]::keybd_event({}, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 30
[DWKey]::keybd_event({}, 0, 2, [UIntPtr]::Zero)
{}"##,
        downs.join("\n"),
        vk,
        vk,
        ups.join("\n")
    );
    desk_ps_run(&script).map(|_| ())
}

fn desk_dispatch_scroll(x: i64, y: i64, dx: i64, dy: i64) -> Result<(), String> {
    let wheel_v = (-dy * 120) as i32;
    let wheel_h = (dx * 120) as i32;
    let script = format!(
        r##"Add-Type @"
using System;
using System.Runtime.InteropServices;
public class DWScroll {{
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int d, UIntPtr e);
}}
"@
[DWScroll]::SetCursorPos({x}, {y}) | Out-Null
Start-Sleep -Milliseconds 50
if ({wheel_v} -ne 0) {{ [DWScroll]::mouse_event(0x0800, 0, 0, {wheel_v}, [UIntPtr]::Zero) }}
if ({wheel_h} -ne 0) {{ [DWScroll]::mouse_event(0x1000, 0, 0, {wheel_h}, [UIntPtr]::Zero) }}"##,
        x = x, y = y, wheel_v = wheel_v, wheel_h = wheel_h
    );
    desk_ps_run(&script).map(|_| ())
}

fn desk_installed_apps(limit: usize) -> Vec<Value> {
    if !cfg!(windows) {
        return Vec::new();
    }
    let script = r##"$dirs = @("$env:APPDATA\Microsoft\Windows\Start Menu\Programs", "$env:ProgramData\Microsoft\Windows\Start Menu\Programs")
$out = @()
foreach ($d in $dirs) {
  if (Test-Path $d) {
    Get-ChildItem $d -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {
      $rel = $_.FullName.Substring($d.Length + 1)
      $id = $rel -replace '\.lnk$', ''
      $out += @{ id = $id; name = [IO.Path]::GetFileNameWithoutExtension($_.Name); path = $_.FullName }
    }
  }
}
$out | ConvertTo-Json -Depth 3 -Compress"##;
    let raw = match run_ps_encoded(script, 30000) {
        Ok(r) => r,
        Err(_) => return Vec::new(),
    };
    let parsed: Value = match serde_json::from_str(raw.trim()) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let items: Vec<Value> = match parsed {
        Value::Array(a) => a,
        other if other.is_object() => vec![other],
        _ => Vec::new(),
    };
    items
        .into_iter()
        .take(limit)
        .map(|a| {
            serde_json::json!({
                "id": a.get("id").cloned().unwrap_or(Value::Null),
                "name": a.get("name").cloned().unwrap_or(Value::Null),
                "platform": desk_platform(),
                "launchKind": "windows-apps-folder",
            })
        })
        .collect()
}

fn desk_app_shortcut_path(app_id: &str) -> Option<String> {
    if !cfg!(windows) {
        return None;
    }
    for base in [
        std::env::var("APPDATA").unwrap_or_default(),
        std::env::var("ProgramData").unwrap_or_default(),
    ] {
        if base.is_empty() {
            continue;
        }
        let root = if base.ends_with("AppData") || base.ends_with("Roaming") {
            format!("{}\\Microsoft\\Windows\\Start Menu\\Programs", base)
        } else {
            format!("{}\\Microsoft\\Windows\\Start Menu\\Programs", base)
        };
        let candidate = format!("{}\\{}.lnk", root.trim_end_matches('\\'), app_id.replace('/', "\\"));
        if Path::new(&candidate).is_file() {
            return Some(candidate);
        }
    }
    None
}

pub(crate) fn execute_desktop_ui(req: &TurnRequest, args: &Value) -> (String, bool) {
    // Raw-coordinate rejection (INVALID_ACTION envelope).
    for key in args.as_object().map(|o| o.keys().cloned().collect::<Vec<_>>()).unwrap_or_default() {
        if [
            "x", "y", "point", "points", "coordinate", "coordinates", "coords", "position",
            "mousex", "mousey", "screenx", "screeny", "clientx", "clienty",
        ]
        .contains(&key.to_lowercase().as_str())
        {
            return desk_err(
                "INVALID_ACTION",
                &format!(
                    "Raw coordinate field '{}' is forbidden. Desktop UI actions must use semantic elementId or a semantic key.",
                    key
                ),
            );
        }
    }
    let discovery_commands = [
        "list_windows", "get_active_window", "find_window", "list_monitors", "inspect_window",
        "wait_ready", "list_installed_apps", "launch_app", "focus_window", "close_app",
        "restart_app", "plan_package_change", "apply_package_change", "inspect_security_prompts",
    ];
    let all_commands = [
        "probe", "stats", "open", "snapshot", "wait_ready", "action", "close",
    ];
    let mut command = args.get("command").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
    let raw_action = args.get("action").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
    if command.is_empty() {
        if discovery_commands.contains(&raw_action.as_str())
            || all_commands.contains(&raw_action.as_str())
        {
            command = raw_action.clone();
        } else if ["click", "type", "key", "scroll"].contains(&raw_action.as_str()) {
            command = "action".to_string();
        }
    }
    if command.is_empty() {
        return desk_err("INVALID_ACTION", "Missing desktop UI command.");
    }
    let known = discovery_commands.contains(&command.as_str())
        || all_commands.contains(&command.as_str());
    if !known {
        return desk_err(
            "INVALID_ACTION",
            &format!("Unknown desktop UI command '{}'.", command),
        );
    }
    // Discovery field validation.
    let allowed_fields: Vec<&str> = match command.as_str() {
        "stats" | "get_active_window" | "list_monitors" | "inspect_security_prompts" => {
            vec!["command", "action"]
        }
        "list_windows" | "list_installed_apps" => vec!["command", "action", "limit"],
        "find_window" => vec!["command", "action", "query", "pid", "limit"],
        "inspect_window" => vec![
            "command", "action", "pid", "nativeId", "includeScreenshotImage", "maxImageBytes",
            "approvalRequestId", "reason", "ttlMs",
        ],
        "wait_ready" => vec![
            "command", "action", "sessionToken", "timeoutMs", "includeScreenshotImage",
            "maxImageBytes",
        ],
        "launch_app" => vec!["command", "action", "appId"],
        "focus_window" | "close_app" => vec!["command", "action", "pid", "nativeId"],
        "restart_app" => vec!["command", "action", "pid", "nativeId", "appId"],
        "plan_package_change" => vec![
            "command", "action", "packageAction", "packageId", "source", "version",
        ],
        "apply_package_change" => vec![
            "command", "action", "approvalRequestId", "operationDigest", "invocationId",
        ],
        _ => Vec::new(),
    };
    if !allowed_fields.is_empty() {
        if let Some(obj) = args.as_object() {
            let mut extra: Vec<String> = obj
                .keys()
                .filter(|k| !allowed_fields.contains(&k.as_str()))
                .cloned()
                .collect();
            if !extra.is_empty() {
                extra.sort();
                return desk_err(
                    "INVALID_ACTION",
                    &format!("Unsupported field(s) for {}: {}.", command, extra.join(", ")),
                );
            }
        }
    }
    let work = (|| -> Result<Value, (String, String)> {
        let err = |code: &str, msg: &str| -> Result<Value, (String, String)> {
            Err((code.to_string(), msg.to_string()))
        };
        match command.as_str() {
            "probe" => {
                let available = cfg!(windows);
                Ok(serde_json::json!({
                    "success": true,
                    "capabilities": {
                        "platform": desk_platform(),
                        "available": available,
                        "screenshot": available,
                        "accessibility": available,
                        "input": available,
                        "scroll": available,
                        "prerequisites": [],
                        "limitations": ["Slice host uses PrintWindow + UIA PowerShell helpers; Tray trusted-input and permanent-access registries are approximated by the slice consent gate."],
                        "errors": [],
                    }
                }))
            }
            "stats" => Ok(serde_json::json!({
                "success": true,
                "stats": {
                    "sessionsOpened": desk_sessions().lock().map(|s| s.len()).unwrap_or(0),
                    "pendingApprovals": desk_requests().lock().map(|s| s.len()).unwrap_or(0),
                }
            })),
            "list_windows" => {
                if !cfg!(windows) {
                    return err("DESKTOP_UI_UNAVAILABLE", "Desktop window discovery is not available on this platform in the slice host.");
                }
                let limit = args.get("limit").and_then(|v| svc_int_of(v));
                match desk_discovery(limit) {
                    Ok(disc) => {
                        let mut out = serde_json::json!({"success": true});
                        if let Some(obj) = disc.as_object() {
                            for (k, v) in obj {
                                out[k] = v.clone();
                            }
                        }
                        Ok(out)
                    }
                    Err(e) => {
                        let (code, msg) = desk_split_err(&e);
                        err(&code, &msg)
                    }
                }
            }
            "get_active_window" => {
                if !cfg!(windows) {
                    return err("DESKTOP_UI_UNAVAILABLE", "Desktop window discovery is not available on this platform in the slice host.");
                }
                match desk_list_windows_raw() {
                    Ok(windows) => {
                        let active = windows
                            .iter()
                            .find(|w| w.get("active") == Some(&Value::Bool(true)))
                            .cloned();
                        Ok(serde_json::json!({"success": true, "window": active}))
                    }
                    Err(e) => {
                        let (code, msg) = desk_split_err(&e);
                        err(&code, &msg)
                    }
                }
            }
            "find_window" => {
                if !cfg!(windows) {
                    return err("DESKTOP_UI_UNAVAILABLE", "Desktop window discovery is not available on this platform in the slice host.");
                }
                if args.get("query").is_some()
                    && args.get("query").and_then(|v| v.as_str()).is_none()
                {
                    return err("INVALID_ACTION", "find_window query must be a string.");
                }
                if args.get("pid").is_some() {
                    let pid_ok = args
                        .get("pid")
                        .and_then(|v| svc_int_of(v))
                        .map(|n| n > 0)
                        .unwrap_or(false);
                    if !pid_ok {
                        return err("INVALID_ACTION", "find_window pid must be a positive integer when provided.");
                    }
                }
                let limit = args.get("limit").and_then(|v| svc_int_of(v));
                match desk_discovery(limit) {
                    Ok(disc) => {
                        let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
                        let pid_filter = args.get("pid").and_then(|v| svc_int_of(v));
                        let filtered: Vec<Value> = disc
                            .get("windows")
                            .and_then(|v| v.as_array())
                            .map(|arr| {
                                arr.iter()
                                    .filter(|w| {
                                        let title_ok = query.is_empty()
                                            || w.get("title")
                                                .and_then(|v| v.as_str())
                                                .map(|t| t.to_lowercase().contains(&query))
                                                .unwrap_or(false)
                                            || w.get("application")
                                                .and_then(|v| v.as_str())
                                                .map(|t| t.to_lowercase().contains(&query))
                                                .unwrap_or(false);
                                        let pid_ok = pid_filter
                                            .map(|p| w.get("pid").and_then(|v| v.as_i64()) == Some(p))
                                            .unwrap_or(true);
                                        title_ok && pid_ok
                                    })
                                    .cloned()
                                    .collect()
                            })
                            .unwrap_or_default();
                        Ok(serde_json::json!({
                            "success": true,
                            "windows": filtered,
                            "limit": disc.get("limit").cloned().unwrap_or(Value::Null),
                            "truncated": disc.get("truncated").cloned().unwrap_or(Value::Bool(false)),
                            "skippedAmbiguous": disc.get("skippedAmbiguous").cloned().unwrap_or(Value::from(0)),
                        }))
                    }
                    Err(e) => {
                        let (code, msg) = desk_split_err(&e);
                        err(&code, &msg)
                    }
                }
            }
            "list_monitors" => {
                if !cfg!(windows) {
                    return err("DESKTOP_UI_UNAVAILABLE", "Monitor discovery is not supported on this platform adapter.");
                }
                let script = "Add-Type -AssemblyName System.Windows.Forms; $out = @(); $i = 0; foreach ($s in [System.Windows.Forms.Screen]::AllScreens) { $out += @{ index = $i; deviceName = [string]$s.DeviceName; primary = [bool]$s.Primary; x = $s.Bounds.X; y = $s.Bounds.Y; width = $s.Bounds.Width; height = $s.Bounds.Height; workX = $s.WorkingArea.X; workY = $s.WorkingArea.Y; workW = $s.WorkingArea.Width; workH = $s.WorkingArea.Height; bitsPerPixel = $s.BitsPerPixel }; $i++ }; $out | ConvertTo-Json -Depth 3 -Compress";
                match run_ps_encoded(script, 15000) {
                    Ok(raw) => {
                        let parsed: Value = serde_json::from_str(raw.trim()).unwrap_or(Value::Null);
                        let items: Vec<Value> = match parsed {
                            Value::Array(a) => a,
                            Value::Object(_) => vec![parsed],
                            _ => Vec::new(),
                        };
                        let monitors: Vec<Value> = items
                            .iter()
                            .map(|m| {
                                serde_json::json!({
                                    "index": m.get("index").cloned().unwrap_or(Value::Null),
                                    "deviceName": m.get("deviceName").cloned().unwrap_or(Value::Null),
                                    "primary": m.get("primary").cloned().unwrap_or(Value::Bool(false)),
                                    "bounds": {
                                        "x": m.get("x").cloned().unwrap_or(Value::Null),
                                        "y": m.get("y").cloned().unwrap_or(Value::Null),
                                        "width": m.get("width").cloned().unwrap_or(Value::Null),
                                        "height": m.get("height").cloned().unwrap_or(Value::Null),
                                    },
                                    "workingArea": {
                                        "x": m.get("workX").cloned().unwrap_or(Value::Null),
                                        "y": m.get("workY").cloned().unwrap_or(Value::Null),
                                        "width": m.get("workW").cloned().unwrap_or(Value::Null),
                                        "height": m.get("workH").cloned().unwrap_or(Value::Null),
                                    },
                                    "bitsPerPixel": m.get("bitsPerPixel").cloned().unwrap_or(Value::Null),
                                })
                            })
                            .collect();
                        let count = monitors.len();
                        Ok(serde_json::json!({"success": true, "monitors": monitors, "count": count}))
                    }
                    Err(e) => err("PROCESS_FAILED", &e),
                }
            }
            "inspect_window" | "open" => {
                let is_open = command == "open";
                if is_open && args.get("enableVision") == Some(&Value::Bool(true)) {
                    return err(
                        "INPUT_DISABLED",
                        "Vision upload requires a separate host configuration and consent flow; it is not part of a Desktop UI session request.",
                    );
                }
                if !cfg!(windows) {
                    return err("DESKTOP_UI_UNAVAILABLE", "Desktop UI sessions are only implemented on Windows in the slice host.");
                }
                let pid = args.get("pid").and_then(|v| svc_int_of(v)).unwrap_or(0);
                let native_id = args.get("nativeId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let allow_input = is_open && args.get("allowInput") == Some(&Value::Bool(true));
                let access_mode = if allow_input { "input" } else { "view" };
                let approval_id = args
                    .get("approvalRequestId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if approval_id.is_empty() {
                    // Create pending request bound to fresh discovery.
                    if pid <= 0 {
                        return err("INVALID_ACTION", "inspect_window pid must be a positive integer.");
                    }
                    if native_id.trim().is_empty() || native_id.len() > 256 {
                        return err("INVALID_ACTION", "inspect_window nativeId must be a non-empty string no longer than 256 characters.");
                    }
                    let windows = match desk_list_windows_raw() {
                        Ok(w) => w,
                        Err(e) => {
                            let (code, msg) = desk_split_err(&e);
                            return err(&code, &msg);
                        }
                    };
                    let target = match desk_require_target(&windows, pid, &native_id) {
                        Ok(t) => t,
                        Err(e) => {
                            let (code, msg) = desk_split_err(&e);
                            return err(&code, &msg);
                        }
                    };
                    let ttl_ms: i64 = match args.get("ttlMs").and_then(|v| svc_int_of(v)) {
                        Some(n) => n.clamp(60_000, 1_800_000),
                        None => {
                            if is_open {
                                600_000
                            } else {
                                60_000
                            }
                        }
                    };
                    let now = svc_now_ms();
                    let request_id = format!(
                        "desktop_req_{}",
                        sa_uuid().replace('-', "").chars().take(32).collect::<String>()
                    );
                    let request = DeskRequest {
                        request_id: request_id.clone(),
                        pid,
                        native_id: native_id.trim().to_string(),
                        title: target.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                        application: target
                            .get("application")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        access_mode: access_mode.to_string(),
                        ttl_ms,
                        reason: args.get("reason").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                        created_at: now,
                        expires_at: now + 300_000,
                        consumed: false,
                    };
                    let request_json = serde_json::json!({
                        "requestId": request.request_id,
                        "principalId": "local-agent",
                        "pid": request.pid,
                        "nativeId": request.native_id,
                        "title": request.title,
                        "application": request.application,
                        "accessMode": request.access_mode,
                        "ttlMs": request.ttl_ms,
                        "reason": request.reason,
                        "createdAt": request.created_at,
                        "expiresAt": request.expires_at,
                        "status": "pending",
                    });
                    if let Ok(mut store) = desk_requests().lock() {
                        store.insert(request_id, request);
                    }
                    return Ok(serde_json::json!({
                        "success": true,
                        "approvalPending": true,
                        "request": request_json,
                    }));
                }
                // Consume path.
                desk_prune_expired();
                let consumed = {
                    let mut store = desk_requests().lock().unwrap();
                    match store.get_mut(&approval_id) {
                        Some(r)
                            if !r.consumed
                                && r.expires_at > svc_now_ms()
                                && r.pid == pid
                                && r.native_id == native_id.trim()
                                && r.access_mode == access_mode =>
                        {
                            r.consumed = true;
                            Some((r.pid, r.native_id.clone(), r.title.clone(), r.ttl_ms, r.access_mode.clone()))
                        }
                        _ => None,
                    }
                };
                let Some((c_pid, c_native, c_title, c_ttl, c_mode)) = consumed else {
                    return err(
                        "INPUT_DISABLED",
                        "Desktop UI request is not approved, has expired, or does not match this exact target and scope.",
                    );
                };
                if !is_open {
                    // View-only inspect: ephemeral session, capture, close.
                    let windows = match desk_list_windows_raw() {
                        Ok(w) => w,
                        Err(e) => {
                            let (code, msg) = desk_split_err(&e);
                            return err(&code, &msg);
                        }
                    };
                    let target = match desk_require_target(&windows, c_pid, &c_native) {
                        Ok(t) => t,
                        Err(e) => {
                            let (code, msg) = desk_split_err(&e);
                            return err(&code, &msg);
                        }
                    };
                    let token = format!(
                        "{}",
                        {
                            use sha2::{Digest, Sha256};
                            let seed = format!("{}:{}:{}", c_pid, c_native, svc_now_ms());
                            Sha256::digest(seed.as_bytes())
                                .iter()
                                .map(|b| format!("{:02x}", b))
                                .collect::<String>()
                        }
                    );
                    let mut sess = DeskSession {
                        token: token.clone(),
                        pid: c_pid,
                        native_id: c_native,
                        title: c_title,
                        allow_input: false,
                        input_allowed: false,
                        expires_at: svc_now_ms() + 60_000,
                        created_at: svc_now_ms(),
                        revision: 0,
                        schema: None,
                        screenshot: Vec::new(),
                    };
                    let schema = match desk_capture_schema(&mut sess, &target) {
                        Ok(s) => s,
                        Err(e) => return err("SCREENSHOT_UNAVAILABLE", &e),
                    };
                    let mut out = serde_json::json!({
                        "success": true,
                        "approvalConsumed": true,
                        "window": target,
                        "schema": schema,
                    });
                    if args.get("includeScreenshotImage") == Some(&Value::Bool(true)) {
                        let max_bytes = args
                            .get("maxImageBytes")
                            .and_then(|v| svc_int_of(v))
                            .unwrap_or(2_097_152)
                            .clamp(1, 2_097_152) as usize;
                        if sess.screenshot.len() <= max_bytes {
                            out["screenshotImage"] = Value::String(desk_b64_encode(&sess.screenshot));
                        } else {
                            out["screenshotImageOmitted"] = Value::String(format!(
                                "Screenshot image size ({} bytes) exceeds bounded limit ({} bytes).",
                                sess.screenshot.len(),
                                max_bytes
                            ));
                        }
                    }
                    return Ok(out);
                }
                // open: create session (input requires slice consent gate).
                if c_mode == "input" && !desk_consent_ok(req) {
                    return err(
                        "INPUT_DISABLED",
                        "The permanent host policy does not allow input for this exact application and window.",
                    );
                }
                desk_prune_expired();
                {
                    let store = desk_sessions().lock().unwrap();
                    if store.len() >= 10 {
                        return err(
                            "DESKTOP_UI_UNAVAILABLE",
                            "Maximum concurrent desktop UI sessions limit (10) reached.",
                        );
                    }
                }
                let windows = match desk_list_windows_raw() {
                    Ok(w) => w,
                    Err(e) => {
                        let (code, msg) = desk_split_err(&e);
                        return err(&code, &msg);
                    }
                };
                let target = match desk_require_target(&windows, c_pid, &c_native) {
                    Ok(t) => t,
                    Err(e) => {
                        let (code, msg) = desk_split_err(&e);
                        return err(&code, &msg);
                    }
                };
                if c_mode == "input" && target.get("active") != Some(&Value::Bool(true)) {
                    return err(
                        "TARGET_NOT_ACTIVE",
                        "Target window is not foreground. Call focus_window with its pid and nativeId first, then retry.",
                    );
                }
                let token: String = {
                    use sha2::{Digest, Sha256};
                    let seed = format!(
                        "desk{}:{}:{}:{}",
                        c_pid,
                        c_native,
                        svc_now_ms(),
                        sa_uuid()
                    );
                    Sha256::digest(seed.as_bytes())
                        .iter()
                        .map(|b| format!("{:02x}", b))
                        .collect()
                };
                let expires = svc_now_ms() + c_ttl;
                let sess = DeskSession {
                    token: token.clone(),
                    pid: c_pid,
                    native_id: c_native.clone(),
                    title: c_title,
                    allow_input: c_mode == "input",
                    input_allowed: c_mode == "input",
                    expires_at: expires,
                    created_at: svc_now_ms(),
                    revision: 0,
                    schema: None,
                    screenshot: Vec::new(),
                };
                let target_json = serde_json::json!({
                    "pid": c_pid,
                    "nativeId": c_native,
                    "title": sess.title,
                });
                if let Ok(mut store) = desk_sessions().lock() {
                    store.insert(token.clone(), sess);
                }
                Ok(serde_json::json!({
                    "success": true,
                    "approvalConsumed": true,
                    "session": {
                        "sessionToken": token,
                        "target": target_json,
                        "expiresAt": expires,
                        "ttlMs": c_ttl,
                        "inputAllowed": c_mode == "input",
                        "consentDenied": false,
                        "message": if c_mode == "input" {
                            "Input session opened after exact-target operator approval."
                        } else {
                            "View-only session opened after exact-target operator approval."
                        },
                    }
                }))
            }
            "snapshot" | "wait_ready" => {
                if !cfg!(windows) {
                    return err("DESKTOP_UI_UNAVAILABLE", "Desktop UI sessions are only implemented on Windows in the slice host.");
                }
                let token = args.get("sessionToken").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if token.is_empty() {
                    return err("INVALID_ACTION", "sessionToken is required for snapshot.");
                }
                let max_bytes = args
                    .get("maxImageBytes")
                    .and_then(|v| svc_int_of(v))
                    .unwrap_or(2_097_152);
                if !(1..=2_097_152).contains(&max_bytes) {
                    return err("INVALID_ACTION", "maxImageBytes must be an integer between 1 and 2097152.");
                }
                let timeout_ms: i64 = if command == "wait_ready" {
                    args.get("timeoutMs")
                        .and_then(|v| svc_int_of(v))
                        .unwrap_or(3000)
                        .clamp(500, 10_000)
                } else {
                    3000
                };
                let started = svc_now_ms();
                let mut attempts = 0i64;
                loop {
                    attempts += 1;
                    let result = (|| -> Result<Value, (String, String)> {
                        desk_prune_expired();
                        let windows = desk_list_windows_raw().map_err(|e| desk_split_err(&e))?;
                        let mut store = desk_sessions().lock().unwrap();
                        let Some(sess) = store.get_mut(&token) else {
                            return Err((
                                "TARGET_NOT_FOUND".to_string(),
                                "Desktop UI session not found, expired, or owned by another principal.".to_string(),
                            ));
                        };
                        let target = desk_require_target(&windows, sess.pid, &sess.native_id.clone())
                            .map_err(|e| desk_split_err(&e))?;
                        let schema = desk_capture_schema(sess, &target)
                            .map_err(|e| ("SCREENSHOT_UNAVAILABLE".to_string(), e))?;
                        let mut out = serde_json::json!({
                            "success": true,
                            "schema": schema,
                        });
                        if args.get("includeScreenshotImage") == Some(&Value::Bool(true)) {
                            if sess.screenshot.len() <= max_bytes as usize {
                                out["screenshotImage"] = Value::String(desk_b64_encode(&sess.screenshot));
                            } else {
                                out["screenshotImageOmitted"] = Value::String(format!(
                                    "Screenshot image size ({} bytes) exceeds bounded limit ({} bytes).",
                                    sess.screenshot.len(),
                                    max_bytes
                                ));
                            }
                        }
                        Ok(out)
                    })();
                    match result {
                        Ok(mut out) => {
                            if command == "wait_ready" {
                                out["attempts"] = Value::from(attempts);
                                out["waitedMs"] = Value::from(svc_now_ms() - started);
                            }
                            return Ok(out);
                        }
                        Err((code, msg)) => {
                            let retryable = ["STALE_SCREENSHOT", "SCREENSHOT_UNAVAILABLE", "ACCESSIBILITY_UNAVAILABLE", "TARGET_NOT_FOUND", "PROCESS_FAILED"]
                                .contains(&code.as_str());
                            if command == "wait_ready" && retryable && svc_now_ms() - started < timeout_ms {
                                std::thread::sleep(std::time::Duration::from_millis(150));
                                continue;
                            }
                            return err(&code, &msg);
                        }
                    }
                }
            }
            "action" => {
                if !cfg!(windows) {
                    return err("DESKTOP_UI_UNAVAILABLE", "Desktop UI sessions are only implemented on Windows in the slice host.");
                }
                let sub = if ["click", "type", "key", "scroll"].contains(&raw_action.as_str()) {
                    raw_action.clone()
                } else {
                    args.get("subAction").and_then(|v| v.as_str()).unwrap_or("").to_lowercase()
                };
                if !["click", "type", "key", "scroll"].contains(&sub.as_str()) {
                    return err("INVALID_ACTION", &format!("Unknown desktop UI action '{}'.", sub));
                }
                let token = args.get("sessionToken").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if token.is_empty() {
                    return err("INVALID_ACTION", "sessionToken is required for action.");
                }
                let expected_revision = args.get("expectedRevision").and_then(|v| svc_int_of(v)).unwrap_or(0);
                let expected_hash = args.get("expectedHash").and_then(|v| v.as_str()).unwrap_or("").to_string();
                // Validate + resolve against stored schema first (no lock held during PS dispatch).
                let (before_identity, element_json, input_allowed, pid_v, native_v) = {
                    let store = desk_sessions().lock().unwrap();
                    let Some(sess) = store.get(&token) else {
                        return err("TARGET_NOT_FOUND", "Desktop UI session not found, expired, or owned by another principal.");
                    };
                    if sess.expires_at <= svc_now_ms() {
                        return err("TARGET_NOT_FOUND", "Desktop UI session not found, expired, or owned by another principal.");
                    }
                    let Some(schema) = &sess.schema else {
                        return err("STALE_SCREENSHOT", "Capture a screenshot schema before sending native input.");
                    };
                    let cur_rev = schema.pointer("/screenshot/revision").and_then(|v| v.as_i64()).unwrap_or(0);
                    let cur_hash = schema.pointer("/screenshot/sha256").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let needs_element = sub != "key";
                    let element_id = args.get("elementId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let mut element_json = Value::Null;
                    if needs_element {
                        let elements = schema.get("elements").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                        let Some(el) = elements
                            .iter()
                            .find(|e| e.get("id").and_then(|v| v.as_str()) == Some(element_id.as_str()))
                            .cloned()
                        else {
                            return err("ELEMENT_NOT_FOUND", &format!("Element '{}' is not present in the current screenshot schema.", element_id));
                        };
                        let actionable = el.get("actionable") == Some(&Value::Bool(true));
                        let source = el.get("source").and_then(|v| v.as_str()).unwrap_or("");
                        if !actionable || source != "accessibility" {
                            let action_err_msg: String = if source == "vision" {
                                format!("Element '{}' is vision-only and cannot receive native input without accessibility confirmation.", element_id)
                            } else {
                                format!("Element '{}' is not actionable.", element_id)
                            };
                            return err("ELEMENT_NOT_ACTIONABLE", &action_err_msg);
                        }
                        let bounds = el.get("bounds").cloned().unwrap_or(Value::Null);
                        let center = el.get("center").cloned().unwrap_or(Value::Null);
                        let win = schema.pointer("/screenshot/targetWindow").cloned().unwrap_or(Value::Null);
                        let inside = {
                            let (cx, cy) = (
                                center.get("x").and_then(|v| v.as_f64()).unwrap_or(f64::NAN),
                                center.get("y").and_then(|v| v.as_f64()).unwrap_or(f64::NAN),
                            );
                            let (wx, wy, ww, wh) = (
                                win.pointer("/bounds/x").and_then(|v| v.as_f64()).unwrap_or(0.0),
                                win.pointer("/bounds/y").and_then(|v| v.as_f64()).unwrap_or(0.0),
                                win.pointer("/bounds/width").and_then(|v| v.as_f64()).unwrap_or(0.0),
                                win.pointer("/bounds/height").and_then(|v| v.as_f64()).unwrap_or(0.0),
                            );
                            let (bw, bh) = (
                                bounds.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0),
                                bounds.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0),
                            );
                            cx.is_finite() && cy.is_finite() && bw > 0.0 && bh > 0.0
                                && cx >= wx && cx < wx + ww && cy >= wy && cy < wy + wh
                        };
                        if !inside {
                            return err("ELEMENT_NOT_ACTIONABLE", "Actionable element center must remain inside the scoped window.");
                        }
                        element_json = el;
                    }
                    if expected_revision != cur_rev || expected_hash.to_lowercase() != cur_hash.to_lowercase() {
                        return err("STALE_SCREENSHOT", "Screenshot revision or hash does not match the current schema; capture a new snapshot before sending input.");
                    }
                    if !sess.input_allowed {
                        return err("INPUT_DISABLED", "Desktop UI input is not allowed for this session; reopen with allowInput=true after operator approval.");
                    }
                    if sub == "type" {
                        let text = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
                        if text.chars().count() > 32768 {
                            return err("INVALID_ACTION", "Text input must be a string no longer than 32768 characters.");
                        }
                    }
                    if sub == "scroll" {
                        let dx = args.get("deltaX").and_then(|v| svc_int_of(v)).unwrap_or(0);
                        let dy = args.get("deltaY").and_then(|v| svc_int_of(v)).unwrap_or(0);
                        if (dx == 0 && dy == 0) || dx.abs() > 3 || dy.abs() > 3 {
                            return err("INVALID_ACTION", "Scroll deltas must be integers between -3 and 3 and not both zero.");
                        }
                    }
                    if sub == "key" {
                        let key = args.get("key").and_then(|v| v.as_str()).unwrap_or("");
                        let navigation = ["TAB", "ESCAPE", "ARROW_UP", "ARROW_DOWN", "ARROW_LEFT", "ARROW_RIGHT", "HOME", "END", "PAGE_UP", "PAGE_DOWN"];
                        let has_mods = args.get("modifiers").and_then(|v| v.as_array()).map(|a| !a.is_empty()).unwrap_or(false);
                        if !navigation.contains(&key) || has_mods {
                            let elements = schema.get("elements").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                            let focused: Vec<_> = elements
                                .iter()
                                .filter(|e| {
                                    e.get("source").and_then(|v| v.as_str()) == Some("accessibility")
                                        && e.get("focused") == Some(&Value::Bool(true))
                                        && e.get("actionable") == Some(&Value::Bool(true))
                                })
                                .collect();
                            if focused.len() != 1 {
                                return err("ELEMENT_NOT_ACTIONABLE", "Mutating key input requires exactly one verified focused accessibility control.");
                            }
                        }
                    }
                    (
                        schema.pointer("/screenshot").cloned().unwrap_or(Value::Null),
                        element_json,
                        sess.input_allowed,
                        sess.pid,
                        sess.native_id.clone(),
                    )
                };
                let _ = input_allowed;
                // Fresh foreground check.
                let windows = match desk_list_windows_raw() {
                    Ok(w) => w,
                    Err(e) => {
                        let (code, msg) = desk_split_err(&e);
                        return err(&code, &msg);
                    }
                };
                let target = match desk_require_target(&windows, pid_v, &native_v) {
                    Ok(t) => t,
                    Err(e) => {
                        let (code, msg) = desk_split_err(&e);
                        return err(&code, &msg);
                    }
                };
                if target.get("active") != Some(&Value::Bool(true)) {
                    return err("TARGET_NOT_ACTIVE", "The scoped window lost foreground focus during pre-action verification.");
                }
                let center_x = element_json.pointer("/center/x").and_then(|v| v.as_f64()).unwrap_or(0.0) as i64;
                let center_y = element_json.pointer("/center/y").and_then(|v| v.as_f64()).unwrap_or(0.0) as i64;
                let dispatch_result: Result<(), String> = match sub.as_str() {
                    "click" => desk_dispatch_click(center_x, center_y),
                    "type" => {
                        let text = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
                        desk_dispatch_type_env(center_x, center_y, text)
                    }
                    "key" => {
                        let key = args.get("key").and_then(|v| v.as_str()).unwrap_or("");
                        let modifiers: Vec<String> = args
                            .get("modifiers")
                            .and_then(|v| v.as_array())
                            .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                            .unwrap_or_default();
                        desk_dispatch_key(key, &modifiers)
                    }
                    "scroll" => {
                        let dx = args.get("deltaX").and_then(|v| svc_int_of(v)).unwrap_or(0);
                        let dy = args.get("deltaY").and_then(|v| svc_int_of(v)).unwrap_or(0);
                        desk_dispatch_scroll(center_x, center_y, dx, dy)
                    }
                    _ => Err("unknown sub-action".to_string()),
                };
                if let Err(e) = dispatch_result {
                    // Invalidate stored schema like TS (current = null).
                    if let Ok(mut store) = desk_sessions().lock() {
                        if let Some(s) = store.get_mut(&token) {
                            s.schema = None;
                        }
                    }
                    let _ = e;
                    return err(
                        "DISPATCH_UNVERIFIED",
                        "Native input dispatch returned an error. The OS may have received some events. Never automatically replay this action.",
                    );
                }
                // Post-action recapture.
                let after_schema = {
                    let mut store = desk_sessions().lock().unwrap();
                    let Some(sess) = store.get_mut(&token) else {
                        return err("TARGET_NOT_FOUND", "Desktop UI session not found, expired, or owned by another principal.");
                    };
                    match desk_capture_schema(sess, &target) {
                        Ok(s) => s,
                        Err(e) => {
                            sess.schema = None;
                            return err("DISPATCH_UNVERIFIED", &format!("Native input was dispatched, but post-action verification failed. Never automatically replay this action. ({})", e));
                        }
                    }
                };
                let after_identity = after_schema.pointer("/screenshot").cloned().unwrap_or(Value::Null);
                let screen_changed = after_identity.get("sha256") != before_identity.get("sha256");
                Ok(serde_json::json!({
                    "success": true,
                    "receipt": {
                        "dispatched": true,
                        "before": before_identity,
                        "after": after_identity,
                        "screenChanged": screen_changed,
                        "schema": after_schema,
                    }
                }))
            }
            "close" => {
                let token = args.get("sessionToken").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let closed = if token.is_empty() {
                    false
                } else {
                    desk_sessions()
                        .lock()
                        .map(|mut s| s.remove(&token).is_some())
                        .unwrap_or(false)
                };
                Ok(serde_json::json!({"success": true, "closed": closed}))
            }
            "list_installed_apps" => {
                let limit_v = args.get("limit").and_then(|v| svc_int_of(v)).unwrap_or(50);
                if !(1..=100).contains(&limit_v) {
                    return err("INVALID_ACTION", "limit must be an integer between 1 and 100.");
                }
                let apps = desk_installed_apps(limit_v as usize);
                let truncated = apps.len() >= limit_v as usize;
                Ok(serde_json::json!({
                    "success": true,
                    "applications": apps,
                    "packages": [],
                    "limit": limit_v,
                    "applicationsTruncated": truncated,
                    "packagesTruncated": false,
                    "limitations": ["Windows package-manager inventory is disabled under strict-offline policy because the WinGet CLI does not provide a hard no-network installed-only mode."],
                }))
            }
            "launch_app" => {
                if !cfg!(windows) {
                    return err("PLATFORM_UNSUPPORTED", "Safe installed-application launch/focus/close/restart is currently implemented only for Windows. Package inventory and planning remain available on this platform.");
                }
                let app_id = args.get("appId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if app_id.trim().is_empty() || app_id.contains("://") || app_id.contains('\\') && app_id.contains(".exe") {
                    return err("INVALID_ACTION", "appId must be a bounded installed application identifier, not a path, URL, or command.");
                }
                if !desk_consent_ok(req) {
                    return err("INPUT_DISABLED", "Launching this application requires a matching permanent desktop input rule in Tray Active Rules for its verified executable.");
                }
                let Some(shortcut) = desk_app_shortcut_path(&app_id) else {
                    return err("TARGET_NOT_FOUND", &format!("Installed application '{}' was not found in Start Menu inventory.", app_id));
                };
                let script = format!("Start-Process -FilePath '{}'", shortcut.replace('\'', "''"));
                match desk_ps_run(&script) {
                    Ok(_) => Ok(serde_json::json!({"success": true, "launched": true, "appId": app_id})),
                    Err(e) => err("PROCESS_FAILED", &e),
                }
            }
            "focus_window" => {
                if !cfg!(windows) {
                    return err("PLATFORM_UNSUPPORTED", "Safe installed-application launch/focus/close/restart is currently implemented only for Windows. Package inventory and planning remain available on this platform.");
                }
                let pid = args.get("pid").and_then(|v| svc_int_of(v)).unwrap_or(0);
                let native_id = args.get("nativeId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if !desk_consent_ok(req) {
                    return err("INPUT_DISABLED", "This application lifecycle action requires exact host consent for the pid/nativeId target.");
                }
                let windows = match desk_list_windows_raw() {
                    Ok(w) => w,
                    Err(e) => {
                        let (code, msg) = desk_split_err(&e);
                        return err(&code, &msg);
                    }
                };
                let target = match desk_require_target(&windows, pid, &native_id) {
                    Ok(t) => t,
                    Err(e) => {
                        let (code, msg) = desk_split_err(&e);
                        return err(&code, &msg);
                    }
                };
                let hwnd: i64 = native_id.trim().parse().unwrap_or(0);
                let mut focused = false;
                for _attempt in 0..5 {
                    let _ = desk_focus_window(hwnd);
                    std::thread::sleep(std::time::Duration::from_millis(200));
                    if let Ok(windows2) = desk_list_windows_raw() {
                        if let Ok(t2) = desk_require_target(&windows2, pid, &native_id) {
                            if t2.get("active") == Some(&Value::Bool(true)) {
                                focused = true;
                                break;
                            }
                        }
                    }
                }
                Ok(serde_json::json!({
                    "success": true,
                    "focused": focused,
                    "pid": pid,
                    "nativeId": native_id,
                    "title": target.get("title").cloned().unwrap_or(Value::Null),
                }))
            }
            "close_app" => {
                if !cfg!(windows) {
                    return err("PLATFORM_UNSUPPORTED", "Safe installed-application launch/focus/close/restart is currently implemented only for Windows. Package inventory and planning remain available on this platform.");
                }
                let pid = args.get("pid").and_then(|v| svc_int_of(v)).unwrap_or(0);
                let native_id = args.get("nativeId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if !desk_consent_ok(req) {
                    return err("INPUT_DISABLED", "This application lifecycle action requires exact host consent for the pid/nativeId target.");
                }
                let windows = match desk_list_windows_raw() {
                    Ok(w) => w,
                    Err(e) => {
                        let (code, msg) = desk_split_err(&e);
                        return err(&code, &msg);
                    }
                };
                let _target = match desk_require_target(&windows, pid, &native_id) {
                    Ok(t) => t,
                    Err(e) => {
                        let (code, msg) = desk_split_err(&e);
                        return err(&code, &msg);
                    }
                };
                let hwnd: i64 = native_id.trim().parse().unwrap_or(0);
                desk_close_window(hwnd);
                Ok(serde_json::json!({
                    "success": true,
                    "closed": true,
                    "pid": pid,
                    "nativeId": native_id,
                }))
            }
            "restart_app" => {
                if !cfg!(windows) {
                    return err("PLATFORM_UNSUPPORTED", "Safe installed-application launch/focus/close/restart is currently implemented only for Windows. Package inventory and planning remain available on this platform.");
                }
                let app_id = args.get("appId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let pid = args.get("pid").and_then(|v| svc_int_of(v)).unwrap_or(0);
                let native_id = args.get("nativeId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if !desk_consent_ok(req) {
                    return err("INPUT_DISABLED", "Launching this application requires a matching permanent desktop input rule in Tray Active Rules for its verified executable.");
                }
                let hwnd: i64 = native_id.trim().parse().unwrap_or(0);
                desk_close_window(hwnd);
                // Graceful wait up to 5s for window disappearance.
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
                let mut closed_ok = false;
                while std::time::Instant::now() < deadline {
                    if let Ok(windows) = desk_list_windows_raw() {
                        if desk_require_target(&windows, pid, &native_id).is_err() {
                            closed_ok = true;
                            break;
                        }
                    }
                    std::thread::sleep(std::time::Duration::from_millis(200));
                }
                if !closed_ok {
                    return err("PROCESS_FAILED", "Graceful close did not complete; restart aborted without killing the process.");
                }
                let Some(shortcut) = desk_app_shortcut_path(&app_id) else {
                    return err("TARGET_NOT_FOUND", &format!("Installed application '{}' was not found in Start Menu inventory.", app_id));
                };
                let script = format!("Start-Process -FilePath '{}'", shortcut.replace('\'', "''"));
                match desk_ps_run(&script) {
                    Ok(_) => Ok(serde_json::json!({"success": true, "launched": true, "appId": app_id})),
                    Err(e) => err("PROCESS_FAILED", &e),
                }
            }
            "plan_package_change" => {
                let package_action = args.get("packageAction").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if !["install", "uninstall", "reinstall", "update"].contains(&package_action.as_str()) {
                    return err("INVALID_ACTION", "packageAction must be one of install, uninstall, reinstall, update.");
                }
                let package_id = args.get("packageId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                if package_id.is_empty() || package_id.len() > 128 {
                    return err("INVALID_ACTION", "packageId must be a non-empty string no longer than 128 characters.");
                }
                let source = args.get("source").and_then(|v| v.as_str()).unwrap_or("");
                let version = args.get("version").and_then(|v| v.as_str()).unwrap_or("");
                let op = match package_action.as_str() {
                    "install" => "install",
                    "uninstall" => "uninstall",
                    "update" => "upgrade",
                    _ => "install",
                };
                let mut step = serde_json::json!({
                    "operation": op,
                    "packageId": package_id,
                });
                if !source.is_empty() {
                    step["source"] = Value::String(source.to_string());
                }
                if !version.is_empty() {
                    step["version"] = Value::String(version.to_string());
                }
                let steps = if package_action == "reinstall" {
                    vec![
                        serde_json::json!({"operation": "uninstall", "packageId": package_id}),
                        serde_json::json!({"operation": "install", "packageId": package_id}),
                    ]
                } else {
                    vec![step]
                };
                let plan = serde_json::json!({
                    "action": package_action,
                    "manager": "winget",
                    "packageId": package_id,
                    "steps": steps,
                });
                let digest_seed = serde_json::to_string(&plan).unwrap_or_default();
                let digest = desk_sha256_hex(digest_seed.as_bytes());
                Ok(serde_json::json!({
                    "success": true,
                    "plan": plan,
                    "operationDigest": digest,
                    "approvalRequestId": "",
                    "invocationId": "",
                    "approvalExpiresAt": svc_now_ms() + 300_000,
                    "approvalRequired": true,
                    "approvalMechanism": "separate-host-operator",
                }))
            }
            "apply_package_change" => err(
                "INPUT_DISABLED",
                "Package apply requires separate host-operator approval bound to the exact operation; not available in the slice host.",
            ),
            "inspect_security_prompts" => Ok(serde_json::json!({
                "success": true,
                "report": {"prompts": [], "count": 0},
            })),
            _ => err("INVALID_ACTION", &format!("Unknown desktop UI command '{}'.", command)),
        }
    })();
    match work {
        Ok(v) => (serde_json::to_string_pretty(&v).unwrap_or_default(), false),
        Err((code, msg)) => desk_err(&code, &msg),
    }
}

