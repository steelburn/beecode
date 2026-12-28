//! Pointer and keyboard input. Input is global, so every action first proves that it will land
//! in the requested window and refuses otherwise.

use crate::ops::{force_foreground, live_window};
use crate::{cloaked_of, GetForegroundWindow, GetWindowRect, IsIconic, Rect};
use serde_json::{json, Value};
use std::thread::sleep;
use std::time::{Duration, Instant};

#[repr(C)]
#[derive(Clone, Copy)]
struct MouseInput {
    dx: i32,
    dy: i32,
    data: u32,
    flags: u32,
    time: u32,
    extra: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct KeyInput {
    vk: u16,
    scan: u16,
    flags: u32,
    time: u32,
    extra: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
union InputData {
    mouse: MouseInput,
    key: KeyInput,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Input {
    kind: u32,
    data: InputData,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Point {
    x: i32,
    y: i32,
}

#[link(name = "user32")]
extern "system" {
    fn SendInput(count: u32, inputs: *const Input, size: i32) -> u32;
    fn GetSystemMetrics(index: i32) -> i32;
    fn GetCursorPos(point: *mut Point) -> i32;
    fn WindowFromPoint(point: Point) -> isize;
    fn GetAncestor(h: isize, flags: u32) -> isize;
    fn SetWindowPos(h: isize, after: isize, x: i32, y: i32, cx: i32, cy: i32, flags: u32) -> i32;
    fn ShowWindow(h: isize, command: i32) -> i32;
    fn VkKeyScanW(character: u16) -> i16;
}

const KEY_EXTENDED: u32 = 0x0001;
const KEY_UP: u32 = 0x0002;
const KEY_UNICODE: u32 = 0x0004;
const LEFT_DOWN: u32 = 0x0002;
const LEFT_UP: u32 = 0x0004;
const SHIFT: u16 = 0x10;
const CONTROL: u16 = 0x11;
const ALT: u16 = 0x12;
const RETURN: u16 = 0x0D;
const TAB: u16 = 0x09;

fn send(inputs: &[Input]) -> Result<(), String> {
    let size = std::mem::size_of::<Input>() as i32;
    let sent = unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(), size) };
    if sent as usize == inputs.len() {
        Ok(())
    } else {
        Err("Windows blocked the input (locked screen, or a window running as administrator)".into())
    }
}

fn key(vk: u16, scan: u16, flags: u32) -> Input {
    Input {
        kind: 1,
        data: InputData { key: KeyInput { vk, scan, flags, time: 0, extra: 0 } },
    }
}

fn mouse(dx: i32, dy: i32, flags: u32) -> Input {
    Input {
        kind: 0,
        data: InputData { mouse: MouseInput { dx, dy, data: 0, flags, time: 0, extra: 0 } },
    }
}

/// Arrows, navigation keys, numpad divide and num lock need the extended flag.
fn key_flags(vk: u16) -> u32 {
    if matches!(vk, 0x21..=0x28 | 0x2D | 0x2E | 0x6F | 0x90) {
        KEY_EXTENDED
    } else {
        0
    }
}

fn refuse_cloaked(h: isize, action: &str) -> Result<(), String> {
    match cloaked_of(h) {
        0 => Ok(()),
        c => Err(format!(
            "window {h} is cloaked (cloaked={c}): it is on another virtual desktop or belongs to a suspended app, so input cannot reach it — nothing was {action}"
        )),
    }
}

fn keyboard_guard(args: &Value, action: &str) -> Result<isize, String> {
    let h = live_window(args)?;
    refuse_cloaked(h, action)?;
    unsafe {
        if IsIconic(h) != 0 {
            ShowWindow(h, 9);
        }
        let deadline = Instant::now() + Duration::from_millis(2000);
        let mut moved = false;
        while GetForegroundWindow() != h {
            if Instant::now() >= deadline {
                return Err(format!(
                    "window {h} did not come to the foreground — nothing was {action}"
                ));
            }
            force_foreground(h);
            sleep(Duration::from_millis(50));
            moved = true;
        }
        if moved {
            sleep(Duration::from_millis(100));
        }
    }
    Ok(h)
}

fn owns_pixel(h: isize, p: Point) -> bool {
    unsafe {
        let hit = WindowFromPoint(p);
        hit != 0 && GetAncestor(hit, 2) == GetAncestor(h, 2)
    }
}

/// The window must be on top at every point, not merely foreground.
fn pointer_guard(args: &Value, points: &[Point], verb: &str) -> Result<(), String> {
    let h = live_window(args)?;
    refuse_cloaked(h, "done")?;
    unsafe {
        if IsIconic(h) != 0 {
            ShowWindow(h, 9);
            sleep(Duration::from_millis(250));
        }
        let mut r = Rect::default();
        GetWindowRect(h, &mut r);
        for p in points {
            if p.x < r.left || p.y < r.top || p.x >= r.right || p.y >= r.bottom {
                return Err(format!("point {},{} is outside the window frame", p.x, p.y));
            }
        }
        let focus = || {
            if GetForegroundWindow() != h {
                force_foreground(h);
                sleep(Duration::from_millis(200));
            }
        };
        focus();
        if GetForegroundWindow() != h {
            return Err(format!("the window is not foreground, refusing to {verb} another application"));
        }
        for p in points {
            if !owns_pixel(h, *p) {
                SetWindowPos(h, 0, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);
                sleep(Duration::from_millis(250));
                focus();
                if !owns_pixel(h, *p) {
                    return Err(format!(
                        "the pixel {},{} belongs to another application, refusing to {verb}",
                        p.x, p.y
                    ));
                }
            }
        }
    }
    Ok(())
}

fn cursor() -> Point {
    let mut p = Point::default();
    unsafe { GetCursorPos(&mut p) };
    p
}

/// A screen pixel as SendInput's 0..65535 position across the virtual desktop.
fn normalize(value: i32, origin: i32, extent: i32) -> i32 {
    let span = i64::from((extent - 1).max(1));
    ((i64::from(value - origin) * 65535 + span / 2) / span) as i32
}

fn move_to(p: Point) -> Result<(), String> {
    let (x, y) = unsafe {
        (
            normalize(p.x, GetSystemMetrics(76), GetSystemMetrics(78)),
            normalize(p.y, GetSystemMetrics(77), GetSystemMetrics(79)),
        )
    };
    send(&[mouse(x, y, 0x0001 | 0x8000 | 0x4000)])
}

/// Eased travel so a person can follow the pointer; a zero budget jumps.
fn glide(to: Point, budget_ms: u64) -> Result<(), String> {
    let from = cursor();
    if budget_ms > 0 {
        let steps = (budget_ms / 14).clamp(2, 36);
        let started = Instant::now();
        for i in 1..=steps {
            let t = i as f64 / steps as f64;
            let eased = t * t * (3.0 - 2.0 * t);
            move_to(between(from, to, eased))?;
            let due = Duration::from_millis((budget_ms as f64 * t) as u64);
            sleep(due.saturating_sub(started.elapsed()));
        }
    }
    move_to(to)?;
    let at = cursor();
    if (at.x - to.x).abs() > 1 || (at.y - to.y).abs() > 1 {
        return Err(format!("cursor ended at {},{} instead of {},{}", at.x, at.y, to.x, to.y));
    }
    Ok(())
}

fn between(a: Point, b: Point, t: f64) -> Point {
    Point {
        x: a.x + (f64::from(b.x - a.x) * t).round() as i32,
        y: a.y + (f64::from(b.y - a.y) * t).round() as i32,
    }
}

fn point(x: &Value, y: &Value) -> Result<Point, String> {
    let read = |v: &Value| v.as_f64().map(|n| n.round() as i32);
    match (read(x), read(y)) {
        (Some(x), Some(y)) => Ok(Point { x, y }),
        _ => Err("x and y must be numbers".into()),
    }
}

pub fn click(args: &Value) -> Result<Value, String> {
    let to = point(&args["x"], &args["y"])?;
    pointer_guard(args, &[to], "click")?;
    glide(to, args["glideMs"].as_u64().unwrap_or(0).min(2000))?;
    // Hover first: XAML hit-tests on the move and swallows a down/up in the same tick.
    sleep(Duration::from_millis(150));
    send(&[mouse(0, 0, LEFT_DOWN)])?;
    sleep(Duration::from_millis(80));
    send(&[mouse(0, 0, LEFT_UP)])?;
    sleep(Duration::from_millis(150));
    Ok(json!({ "x": to.x, "y": to.y }))
}

pub fn drag(args: &Value) -> Result<Value, String> {
    let from = point(&args["from"]["x"], &args["from"]["y"])?;
    let to = point(&args["to"]["x"], &args["to"]["y"])?;
    pointer_guard(args, &[from, to], "drag")?;
    glide(from, args["glideMs"].as_u64().unwrap_or(0).min(2000))?;
    sleep(Duration::from_millis(150));
    let length = f64::from(to.x - from.x).hypot(f64::from(to.y - from.y));
    let steps = ((length / 6.0).ceil() as u32).clamp(2, 300);
    send(&[mouse(0, 0, LEFT_DOWN)])?;
    sleep(Duration::from_millis(60));
    let travelled = (1..=steps).try_for_each(|i| {
        move_to(between(from, to, f64::from(i) / f64::from(steps)))?;
        sleep(Duration::from_millis(6));
        Ok::<(), String>(())
    });
    sleep(Duration::from_millis(60));
    // Release whatever happened on the way: a stuck button is worse than a failed drag.
    let released = send(&[mouse(0, 0, LEFT_UP)]);
    travelled.and(released)?;
    Ok(json!({ "from": { "x": from.x, "y": from.y }, "to": { "x": to.x, "y": to.y }, "steps": steps }))
}

fn text_inputs(text: &str) -> Vec<Vec<Input>> {
    let mut previous = '\0';
    let mut keys = Vec::new();
    for c in text.chars() {
        let after_cr = previous == '\r';
        previous = c;
        let named = match c {
            '\n' if after_cr => continue,
            '\r' | '\n' => Some(RETURN),
            '\t' => Some(TAB),
            _ => None,
        };
        keys.push(match named {
            Some(vk) => vec![key(vk, 0, 0), key(vk, 0, KEY_UP)],
            None => c
                .encode_utf16(&mut [0; 2])
                .iter()
                .flat_map(|&u| [key(0, u, KEY_UNICODE), key(0, u, KEY_UNICODE | KEY_UP)])
                .collect(),
        });
    }
    keys
}

pub fn type_text(args: &Value) -> Result<Value, String> {
    let text = args["text"].as_str().ok_or("text must be a string")?;
    let h = keyboard_guard(args, "typed")?;
    let mut typed = 0;
    for batch in text_inputs(text).chunks(32) {
        if unsafe { GetForegroundWindow() } != h {
            return Err(format!(
                "the window lost the foreground after {typed} characters — the rest was not typed"
            ));
        }
        send(&batch.concat())?;
        typed += batch.len();
        sleep(Duration::from_millis(10));
    }
    Ok(json!({ "typed": text.encode_utf16().count() }))
}

#[derive(Debug, PartialEq)]
struct Stroke {
    modifiers: Vec<u16>,
    target: Target,
}

#[derive(Debug, PartialEq, Clone, Copy)]
enum Target {
    Key(u16),
    Character(char),
}

fn named_key(name: &str) -> Option<u16> {
    let upper = name.to_ascii_uppercase();
    if let Some(n) = upper.strip_prefix('F').and_then(|n| n.parse::<u16>().ok()) {
        return (1..=16).contains(&n).then(|| 0x6F + n);
    }
    Some(match upper.as_str() {
        "BACKSPACE" | "BS" | "BKSP" => 0x08,
        "TAB" => TAB,
        "ENTER" => RETURN,
        "BREAK" => 0x03,
        "CAPSLOCK" => 0x14,
        "ESC" => 0x1B,
        "PGUP" => 0x21,
        "PGDN" => 0x22,
        "END" => 0x23,
        "HOME" => 0x24,
        "LEFT" => 0x25,
        "UP" => 0x26,
        "RIGHT" => 0x27,
        "DOWN" => 0x28,
        "PRTSC" => 0x2C,
        "INSERT" | "INS" => 0x2D,
        "DELETE" | "DEL" => 0x2E,
        "HELP" => 0x2F,
        "MULTIPLY" => 0x6A,
        "ADD" => 0x6B,
        "SUBTRACT" => 0x6D,
        "DIVIDE" => 0x6F,
        "NUMLOCK" => 0x90,
        "SCROLLLOCK" => 0x91,
        _ => return None,
    })
}

/// The `SendKeys` chord syntax: `^` Ctrl, `%` Alt, `+` Shift, `~` Enter, `(..)` to hold the
/// modifiers over a group, and `{NAME}` or `{NAME count}`.
fn parse_chord(chord: &str) -> Result<Vec<Stroke>, String> {
    let bad = || format!("Unsupported key chord: {chord:?}");
    let chars: Vec<char> = chord.chars().collect();
    let (mut strokes, mut held, mut group) = (Vec::new(), Vec::new(), None::<Vec<u16>>);
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        i += 1;
        let (target, count) = match c {
            '^' | '%' | '+' => {
                held.push(match c {
                    '^' => CONTROL,
                    '%' => ALT,
                    _ => SHIFT,
                });
                continue;
            }
            '(' if group.is_none() => {
                group = Some(std::mem::take(&mut held));
                continue;
            }
            ')' if group.is_some() && held.is_empty() => {
                group = None;
                continue;
            }
            '(' | ')' | '}' => return Err(bad()),
            '~' => (Target::Key(RETURN), 1),
            '{' => {
                // Searching from the second character lets `{}}` name a closing brace.
                let end = (i + 1..chars.len()).find(|&j| chars[j] == '}').ok_or_else(bad)?;
                let body: String = chars[i..end].iter().collect();
                i = end + 1;
                let (name, count) = match body.rsplit_once(' ') {
                    Some((name, n)) if !name.is_empty() => {
                        (name, n.parse::<usize>().ok().filter(|n| *n <= 100).ok_or_else(bad)?)
                    }
                    _ => (body.as_str(), 1),
                };
                let mut letters = name.chars();
                let target = match (letters.next(), letters.next()) {
                    (Some(only), None) => Target::Character(only),
                    _ => Target::Key(named_key(name).ok_or_else(bad)?),
                };
                (target, count)
            }
            other => (Target::Character(other), 1),
        };
        let mut modifiers = group.clone().unwrap_or_default();
        modifiers.append(&mut held);
        for _ in 0..count {
            strokes.push(Stroke { modifiers: modifiers.clone(), target });
        }
    }
    if strokes.is_empty() || !held.is_empty() || group.is_some() {
        return Err(bad());
    }
    Ok(strokes)
}

/// One stroke as a single SendInput batch, so no modifier can be left held down.
fn stroke_inputs(stroke: &Stroke) -> Vec<Input> {
    let mut modifiers = stroke.modifiers.clone();
    let vk = match stroke.target {
        Target::Key(vk) => Some(vk),
        Target::Character(c) => {
            let scan = unsafe { VkKeyScanW(c as u16) };
            (scan != -1).then(|| {
                for (bit, modifier) in [(0x100, SHIFT), (0x200, CONTROL), (0x400, ALT)] {
                    if scan & bit != 0 && !modifiers.contains(&modifier) {
                        modifiers.push(modifier);
                    }
                }
                (scan & 0xFF) as u16
            })
        }
    };
    let mut inputs: Vec<Input> = modifiers.iter().map(|&m| key(m, 0, 0)).collect();
    match (vk, stroke.target) {
        (Some(vk), _) => {
            inputs.push(key(vk, 0, key_flags(vk)));
            inputs.push(key(vk, 0, key_flags(vk) | KEY_UP));
        }
        (None, Target::Character(c)) => {
            inputs.push(key(0, c as u16, KEY_UNICODE));
            inputs.push(key(0, c as u16, KEY_UNICODE | KEY_UP));
        }
        (None, Target::Key(_)) => unreachable!("a named key always has a code"),
    }
    inputs.extend(modifiers.iter().rev().map(|&m| key(m, 0, KEY_UP)));
    inputs
}

pub fn send_keys(args: &Value) -> Result<Value, String> {
    let chord = args["keys"].as_str().ok_or("keys must be a string")?;
    // Parsed before the window is touched, so a bad chord sends nothing at all.
    let strokes = parse_chord(chord)?;
    let h = keyboard_guard(args, "sent")?;
    for stroke in &strokes {
        if unsafe { GetForegroundWindow() } != h {
            return Err("the window lost the foreground — the remaining keys were not sent".into());
        }
        send(&stroke_inputs(stroke))?;
        sleep(Duration::from_millis(10));
    }
    Ok(json!({ "strokes": strokes.len() }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stroke(modifiers: &[u16], target: Target) -> Stroke {
        Stroke { modifiers: modifiers.to_vec(), target }
    }

    #[test]
    fn parses_chords() {
        assert_eq!(parse_chord("^a").unwrap(), [stroke(&[CONTROL], Target::Character('a'))]);
        assert_eq!(parse_chord("%{F4}").unwrap(), [stroke(&[ALT], Target::Key(0x73))]);
        assert_eq!(
            parse_chord("+(ab)c").unwrap(),
            [
                stroke(&[SHIFT], Target::Character('a')),
                stroke(&[SHIFT], Target::Character('b')),
                stroke(&[], Target::Character('c')),
            ]
        );
        assert_eq!(parse_chord("{TAB 3}").unwrap().len(), 3);
        assert_eq!(parse_chord("{}}{{}{+}").unwrap().len(), 3);
        assert_eq!(parse_chord("~").unwrap(), [stroke(&[], Target::Key(RETURN))]);
    }

    #[test]
    fn rejects_bad_chords() {
        for chord in ["", "^", "(a", "a)", "{NOPE}", "{TAB", "}", "{TAB 1000}", "{F17}"] {
            assert!(parse_chord(chord).is_err(), "{chord:?} was accepted");
        }
    }

    #[test]
    fn newlines_become_one_enter_and_surrogates_stay_together() {
        assert_eq!(text_inputs("a\r\nb").len(), 3);
        assert_eq!(text_inputs("😀")[0].len(), 4);
    }

    #[test]
    fn input_matches_the_win32_layout() {
        assert_eq!(std::mem::size_of::<Input>(), if cfg!(target_pointer_width = "64") { 40 } else { 28 });
    }

    #[test]
    fn normalizes_the_virtual_desktop_edges() {
        assert_eq!(normalize(-1920, -1920, 3840), 0);
        assert_eq!(normalize(1919, -1920, 3840), 65535);
    }
}
