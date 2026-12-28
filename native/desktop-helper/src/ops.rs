//! Window operations that change something, plus the process facts `launch` needs.

use crate::{GetForegroundWindow, GetWindowRect, IsIconic, IsWindow, Rect};
use serde_json::{json, Value};
use std::ffi::c_void;
use std::time::{Duration, Instant};

#[repr(C)]
struct ShellExecuteInfo {
    size: u32,
    mask: u32,
    hwnd: isize,
    verb: *const u16,
    file: *const u16,
    parameters: *const u16,
    directory: *const u16,
    show: i32,
    inst_app: isize,
    id_list: *mut c_void,
    class: *const u16,
    key_class: isize,
    hot_key: u32,
    icon: isize,
    process: isize,
}

#[link(name = "user32")]
extern "system" {
    fn ShowWindow(h: isize, command: i32) -> i32;
    fn SetForegroundWindow(h: isize) -> i32;
    fn BringWindowToTop(h: isize) -> i32;
    fn AttachThreadInput(from: u32, to: u32, attach: i32) -> i32;
    fn GetWindowThreadProcessId(h: isize, pid: *mut u32) -> u32;
    fn keybd_event(key: u8, scan: u8, flags: u32, extra: usize);
    fn SendMessageTimeoutW(h: isize, msg: u32, w: usize, l: *mut u16, flags: u32, ms: u32, result: *mut usize) -> isize;
    fn SetWindowPos(h: isize, after: isize, x: i32, y: i32, cx: i32, cy: i32, flags: u32) -> i32;
}

#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentThreadId() -> u32;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
    fn CloseHandle(h: isize) -> i32;
    fn GetProcessId(process: isize) -> u32;
    fn GetExitCodeProcess(process: isize, code: *mut u32) -> i32;
    fn GetProcessTimes(process: isize, created: *mut u64, exited: *mut u64, kernel: *mut u64, user: *mut u64) -> i32;
    fn GetLastError() -> u32;
}

#[link(name = "shell32")]
extern "system" {
    fn ShellExecuteExW(info: *mut ShellExecuteInfo) -> i32;
}

#[link(name = "ole32")]
extern "system" {
    fn CoInitializeEx(reserved: *mut c_void, model: u32) -> i32;
}

/// The window named by `args.handle`, which must still exist.
pub fn live_window(args: &Value) -> Result<isize, String> {
    let argument = args["handle"].as_str().unwrap_or("");
    let h: isize = argument.parse().map_err(|_| format!("invalid window handle: {argument}"))?;
    if unsafe { IsWindow(h) } == 0 {
        return Err(format!(
            "window handle {h} is no longer valid: that window is gone. Call desktop_list_windows to find its current handle"
        ));
    }
    Ok(h)
}

/// Plain SetForegroundWindow is refused unless the caller owns the foreground, so unlock it with
/// a synthetic Alt press and, failing that, attach to the foreground thread's input queue.
pub unsafe fn force_foreground(h: isize) -> bool {
    if IsIconic(h) != 0 {
        ShowWindow(h, 9);
    }
    ShowWindow(h, 5);
    if SetForegroundWindow(h) != 0 && GetForegroundWindow() == h {
        return true;
    }
    keybd_event(0x12, 0, 0, 0);
    keybd_event(0x12, 0, 2, 0);
    if SetForegroundWindow(h) != 0 && GetForegroundWindow() == h {
        return true;
    }
    let front = GetForegroundWindow();
    let mut pid = 0u32;
    let front_thread = if front == 0 { 0 } else { GetWindowThreadProcessId(front, &mut pid) };
    let own_thread = GetCurrentThreadId();
    if front_thread != 0 && front_thread != own_thread {
        AttachThreadInput(own_thread, front_thread, 1);
        BringWindowToTop(h);
        SetForegroundWindow(h);
        AttachThreadInput(own_thread, front_thread, 0);
    }
    GetForegroundWindow() == h
}

pub fn activate(h: isize, cloaked: i32, title: &str) -> Result<(), String> {
    if cloaked != 0 {
        return Err(format!(
            "window {h} is cloaked (cloaked={cloaked}): it is on another virtual desktop or belongs to a suspended app and cannot be activated from here"
        ));
    }
    unsafe {
        if IsIconic(h) != 0 {
            ShowWindow(h, 9);
        }
        let deadline = Instant::now() + Duration::from_millis(2500);
        while GetForegroundWindow() != h {
            if Instant::now() >= deadline {
                return Err(format!("the window did not come to the foreground within 2500ms: {title} [{h}]"));
            }
            force_foreground(h);
            if GetForegroundWindow() != h {
                std::thread::sleep(Duration::from_millis(120));
            }
        }
    }
    Ok(())
}

/// WM_CLOSE with a bounded wait: an app that answers it with a "save?" prompt must not hang us.
pub fn close(h: isize) {
    let mut result = 0usize;
    unsafe { SendMessageTimeoutW(h, 0x0010, 0, std::ptr::null_mut(), 0x0002, 2000, &mut result) };
}

pub fn resize(args: &Value) -> Result<Value, String> {
    let h = live_window(args)?;
    let side = |name: &str| args[name].as_i64().and_then(|n| i32::try_from(n).ok()).filter(|n| *n > 0);
    let (Some(width), Some(height)) = (side("width"), side("height")) else {
        return Err("resize needs a positive width and height".into());
    };
    // SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE
    if unsafe { SetWindowPos(h, 0, 0, 0, width, height, 0x0016) } == 0 {
        return Err("SetWindowPos failed".into());
    }
    std::thread::sleep(Duration::from_millis(300));
    let mut r = Rect::default();
    unsafe { GetWindowRect(h, &mut r) };
    Ok(json!({ "width": r.right - r.left, "height": r.bottom - r.top }))
}

/// Quotes one argument so `CommandLineToArgvW` gives it back unchanged.
fn quote(argument: &str) -> String {
    if !argument.is_empty() && !argument.contains([' ', '\t', '\n', '"']) {
        return argument.to_string();
    }
    let mut out = String::from('"');
    let mut slashes = 0;
    for c in argument.chars() {
        if c == '\\' {
            slashes += 1;
        } else {
            if c == '"' {
                out.extend(std::iter::repeat('\\').take(slashes + 1));
            }
            slashes = 0;
        }
        out.push(c);
    }
    out.extend(std::iter::repeat('\\').take(slashes));
    out.push('"');
    out
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

/// Starts a program the way the shell does (PATH, App Paths, execution aliases).
pub fn spawn(args: &Value) -> Result<Value, String> {
    let file = args["file"].as_str().filter(|f| !f.is_empty()).ok_or("spawn needs a file")?;
    let parameters = args["args"]
        .as_array()
        .map(|list| list.iter().filter_map(Value::as_str).map(quote).collect::<Vec<_>>().join(" "))
        .unwrap_or_default();
    let (file_w, parameters_w) = (wide(file), wide(&parameters));
    let directory = args["cwd"].as_str().map(wide);
    let mut info: ShellExecuteInfo = unsafe { std::mem::zeroed() };
    info.size = std::mem::size_of::<ShellExecuteInfo>() as u32;
    // NOCLOSEPROCESS | NOASYNC | FLAG_NO_UI
    info.mask = 0x40 | 0x100 | 0x400;
    info.file = file_w.as_ptr();
    info.parameters = parameters_w.as_ptr();
    info.directory = directory.as_ref().map_or(std::ptr::null(), |d| d.as_ptr());
    info.show = 1;
    unsafe {
        CoInitializeEx(std::ptr::null_mut(), 0x2 | 0x4);
        if ShellExecuteExW(&mut info) == 0 {
            return Err(format!("could not start {file} (Windows error {})", GetLastError()));
        }
        let pid = if info.process == 0 { 0 } else { GetProcessId(info.process) };
        if info.process != 0 {
            CloseHandle(info.process);
        }
        Ok(json!({ "processId": pid }))
    }
}

/// Whether a process is running, and when it started (Unix milliseconds).
pub fn process(args: &Value) -> Result<Value, String> {
    let pid = args["processId"].as_u64().and_then(|n| u32::try_from(n).ok()).ok_or("process needs a processId")?;
    unsafe {
        let handle = OpenProcess(0x1000, 0, pid);
        if handle == 0 {
            return Ok(json!({ "alive": false }));
        }
        let mut code = 0u32;
        let alive = GetExitCodeProcess(handle, &mut code) != 0 && code == 259;
        let (mut created, mut exited, mut kernel, mut user) = (0u64, 0u64, 0u64, 0u64);
        let timed = GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) != 0;
        CloseHandle(handle);
        let started = timed.then(|| (created / 10_000).saturating_sub(11_644_473_600_000));
        Ok(json!({ "alive": alive, "startedAt": started }))
    }
}

#[cfg(test)]
mod tests {
    use super::quote;

    #[test]
    fn quotes_only_what_needs_it() {
        assert_eq!(quote("/c"), "/c");
        assert_eq!(quote(""), r#""""#);
        assert_eq!(quote(r"C:\Program Files\"), r#""C:\Program Files\\""#);
        assert_eq!(quote(r#"say "hi""#), r#""say \"hi\"""#);
        assert_eq!(quote(r#"a\"b"#), r#""a\\\"b""#);
    }
}
