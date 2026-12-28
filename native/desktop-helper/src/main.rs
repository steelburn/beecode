//! Resident Windows desktop helper.
//!
//! Protocol: one JSON request per stdin line, `{"id":N,"cmd":"...","args":{}}`; one reply per
//! stdout line, `{"id":N,"ok":...}` or `{"id":N,"error":"..."}`. It exits when stdin closes,
//! so it cannot outlive the service that started it.

mod capture;
mod input;
mod ops;
mod uia;

use serde_json::{json, Value};
use std::ffi::c_void;
use std::io::{BufRead, Write};
use std::sync::OnceLock;

type Hwnd = isize;
type Handle = isize;
type EnumProc = unsafe extern "system" fn(Hwnd, isize) -> i32;

#[repr(C)]
#[derive(Default, Clone, Copy)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[link(name = "user32")]
extern "system" {
    fn SetProcessDpiAwarenessContext(context: isize) -> i32;
    fn EnumWindows(cb: EnumProc, l: isize) -> i32;
    fn EnumChildWindows(parent: Hwnd, cb: EnumProc, l: isize) -> i32;
    fn IsWindow(h: Hwnd) -> i32;
    fn IsWindowVisible(h: Hwnd) -> i32;
    fn IsIconic(h: Hwnd) -> i32;
    fn GetForegroundWindow() -> Hwnd;
    fn GetWindowRect(h: Hwnd, r: *mut Rect) -> i32;
    fn GetWindowLongW(h: Hwnd, index: i32) -> i32;
    fn GetSystemMetrics(index: i32) -> i32;
    fn GetClassNameW(h: Hwnd, buf: *mut u16, max: i32) -> i32;
    fn GetWindowTextW(h: Hwnd, buf: *mut u16, max: i32) -> i32;
    fn GetWindowThreadProcessId(h: Hwnd, pid: *mut u32) -> u32;
    fn SendMessageTimeoutW(h: Hwnd, msg: u32, w: usize, l: *mut u16, flags: u32, timeout: u32, result: *mut usize) -> isize;
    fn SetProcessDPIAware() -> i32;
}

type DwmGetWindowAttributeFn = unsafe extern "system" fn(Hwnd, u32, *mut c_void, u32) -> i32;

#[link(name = "kernel32")]
extern "system" {
    fn LoadLibraryW(name: *const u16) -> Handle;
    fn GetProcAddress(module: Handle, name: *const u8) -> *const c_void;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
    fn CloseHandle(h: Handle) -> i32;
    fn QueryFullProcessImageNameW(process: Handle, flags: u32, name: *mut u16, size: *mut u32) -> i32;
}

/// Loaded at runtime: the GNU toolchain ships no import library for dwmapi.
fn cloaked_of(h: Hwnd) -> i32 {
    static PROC: OnceLock<Option<DwmGetWindowAttributeFn>> = OnceLock::new();
    let proc = PROC.get_or_init(|| unsafe {
        let name: Vec<u16> = "dwmapi.dll\0".encode_utf16().collect();
        let address = GetProcAddress(LoadLibraryW(name.as_ptr()), b"DwmGetWindowAttribute\0".as_ptr());
        (!address.is_null()).then(|| std::mem::transmute::<*const c_void, DwmGetWindowAttributeFn>(address))
    });
    let mut cloaked = 0i32;
    match proc {
        Some(get) if unsafe { get(h, 14, &mut cloaked as *mut _ as *mut c_void, 4) } == 0 => cloaked,
        _ => 0,
    }
}

fn pid_of(h: Hwnd) -> u32 {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(h, &mut pid) };
    pid
}

fn exe_of(pid: u32) -> String {
    unsafe {
        // PROCESS_QUERY_LIMITED_INFORMATION also works on elevated processes.
        let process = OpenProcess(0x1000, 0, pid);
        if process == 0 {
            return String::new();
        }
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(process, 0, buf.as_mut_ptr(), &mut len);
        CloseHandle(process);
        if ok == 0 {
            return String::new();
        }
        let path = String::from_utf16_lossy(&buf[..len as usize]);
        path.rsplit('\\').next().unwrap_or("").to_string()
    }
}

struct ChildSearch {
    parent_pid: u32,
    found: u32,
}

unsafe extern "system" fn find_child_pid(h: Hwnd, l: isize) -> i32 {
    let search = &mut *(l as *mut ChildSearch);
    let pid = pid_of(h);
    if pid != 0 && pid != search.parent_pid {
        search.found = pid;
        return 0;
    }
    1
}

/// UWP apps live inside ApplicationFrameHost: the real process is behind a child window.
fn app_of(h: Hwnd) -> (u32, String) {
    let pid = pid_of(h);
    let exe = exe_of(pid);
    if exe.eq_ignore_ascii_case("ApplicationFrameHost.exe") {
        let mut search = ChildSearch { parent_pid: pid, found: 0 };
        unsafe { EnumChildWindows(h, find_child_pid, &mut search as *mut _ as isize) };
        if search.found != 0 {
            return (search.found, exe_of(search.found));
        }
    }
    (pid, exe)
}

/// WM_GETTEXT with SMTO_ABORTIFHUNG, so one hung application cannot stall the listing.
/// A child window of another process (hosted UWP content), a visible one if there is any.
pub(crate) fn hosted_child(parent: Hwnd) -> Hwnd {
    struct Search {
        parent_pid: u32,
        visible: Hwnd,
        any: Hwnd,
    }
    unsafe extern "system" fn visit(h: Hwnd, l: isize) -> i32 {
        let search = &mut *(l as *mut Search);
        let pid = pid_of(h);
        if pid == 0 || pid == search.parent_pid {
            return 1;
        }
        if search.any == 0 {
            search.any = h;
        }
        if IsWindowVisible(h) != 0 {
            search.visible = h;
            return 0;
        }
        1
    }
    let mut search = Search { parent_pid: pid_of(parent), visible: 0, any: 0 };
    unsafe { EnumChildWindows(parent, visit, &mut search as *mut Search as isize) };
    if search.visible != 0 {
        search.visible
    } else {
        search.any
    }
}

pub(crate) fn title_of(h: Hwnd) -> String {
    let mut buf = [0u16; 512];
    let mut result = 0usize;
    unsafe {
        SendMessageTimeoutW(h, 0x000D, buf.len(), buf.as_mut_ptr(), 0x0002, 150, &mut result);
        if buf[0] == 0 {
            GetWindowTextW(h, buf.as_mut_ptr(), buf.len() as i32);
        }
    }
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..len])
}

/// No area, or wholly outside the virtual screen.
pub(crate) fn is_offscreen(r: &Rect) -> bool {
    let (left, top) = unsafe { (GetSystemMetrics(76), GetSystemMetrics(77)) };
    let (right, bottom) = unsafe { (left + GetSystemMetrics(78), top + GetSystemMetrics(79)) };
    r.right <= r.left
        || r.bottom <= r.top
        || r.right <= left
        || r.bottom <= top
        || r.left >= right
        || r.top >= bottom
}

/// The window as JSON, and whether it belongs in a listing (something a user could point at).
fn describe(h: Hwnd, foreground: Hwnd) -> (bool, Box<dyn Fn() -> Value>) {
    let (visible, iconic, tool, cloaked, rect, offscreen) = unsafe {
        let visible = IsWindowVisible(h) != 0;
        let iconic = IsIconic(h) != 0;
        let tool = GetWindowLongW(h, -20) & 0x80 != 0;
        let cloaked = cloaked_of(h);
        let mut r = Rect::default();
        GetWindowRect(h, &mut r);
        let offscreen = is_offscreen(&r);
        (visible, iconic, tool, cloaked, r, offscreen)
    };
    let worth_title = !tool && !offscreen && (visible || cloaked != 0);
    let title = if worth_title { title_of(h) } else { String::new() };
    let candidate = !title.is_empty();

    // Deferred: the process lookups are only worth making for windows that are returned.
    let render = move || {
        let mut class = [0u16; 256];
        let len = unsafe { GetClassNameW(h, class.as_mut_ptr(), 256) }.max(0) as usize;
        let (pid, exe) = app_of(h);
        json!({
            "handle": h.to_string(),
            "title": title,
            "processId": pid,
            "exe": exe,
            "className": String::from_utf16_lossy(&class[..len]),
            "isForeground": h == foreground,
            "isVisible": visible,
            "isMinimized": iconic,
            "cloaked": cloaked,
            "offscreen": offscreen,
            "bounds": {
                "x": rect.left,
                "y": rect.top,
                "width": rect.right - rect.left,
                "height": rect.bottom - rect.top,
            },
        })
    };
    (candidate, Box::new(render))
}

unsafe extern "system" fn collect(h: Hwnd, l: isize) -> i32 {
    (*(l as *mut Vec<Hwnd>)).push(h);
    1
}

fn handle_command(command: &str, args: &Value) -> Result<Value, String> {
    let foreground = unsafe { GetForegroundWindow() };
    match command {
        "click" => input::click(args),
        "drag" => input::drag(args),
        "type" => input::type_text(args),
        "keys" => input::send_keys(args),
        "list" => {
            let mut handles: Vec<Hwnd> = Vec::new();
            unsafe { EnumWindows(collect, &mut handles as *mut _ as isize) };
            Ok(handles
                .into_iter()
                .filter_map(|h| {
                    let (candidate, render) = describe(h, foreground);
                    candidate.then(|| render())
                })
                .collect())
        }
        "foreground" if foreground == 0 => Ok(json!([])),
        "foreground" => Ok(json!([describe(foreground, foreground).1()])),
        "window" => {
            let argument = args["handle"].as_str().unwrap_or("");
            let h: Hwnd = argument.parse().map_err(|_| format!("invalid window handle: {argument}"))?;
            if unsafe { IsWindow(h) } == 0 {
                return Ok(json!([]));
            }
            Ok(json!([describe(h, foreground).1()]))
        }
        "activate" => {
            let h = ops::live_window(args)?;
            let before = describe(h, foreground).1();
            let cloaked = before["cloaked"].as_i64().unwrap_or(0) as i32;
            ops::activate(h, cloaked, before["title"].as_str().unwrap_or(""))?;
            Ok(json!([describe(h, unsafe { GetForegroundWindow() }).1()]))
        }
        "close" => {
            ops::close(ops::live_window(args)?);
            Ok(Value::Null)
        }
        "resize" => ops::resize(args),
        "tree" => uia::tree(args),
        "invoke" => uia::invoke(args),
        "setValue" => uia::set_value(args),
        "readText" => uia::read_text(args),
        "point" => uia::point(args),
        "spawn" => ops::spawn(args),
        "process" => ops::process(args),
        "screenshot" => capture::screenshot(args),
        other => Err(format!("unknown command: {other}")),
    }
}

fn main() {
    // Per-monitor aware, so every rectangle and point is in real pixels, as UI Automation reports them.
    unsafe { SetProcessDpiAwarenessContext(-4) };
    unsafe { SetProcessDPIAware() };
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        // A line without an id cannot be answered to anyone.
        let Ok(request) = serde_json::from_str::<Value>(&line) else { continue };
        let Some(id) = request["id"].as_u64() else { continue };
        let reply = match handle_command(request["cmd"].as_str().unwrap_or(""), &request["args"]) {
            Ok(value) => json!({ "id": id, "ok": value }),
            Err(error) => json!({ "id": id, "error": error }),
        };
        let mut out = stdout.lock();
        if writeln!(out, "{reply}").and_then(|()| out.flush()).is_err() {
            break;
        }
    }
}
