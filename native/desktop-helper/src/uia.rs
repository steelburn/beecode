//! UI Automation: the element tree, pattern actions and text read-back.
//!
//! Selector indices are positions in "root, then every descendant in FindAll order", and the
//! behaviour (fallbacks, messages) follows the PowerShell driver this replaces.

use crate::ops::live_window;
use crate::{title_of, IsIconic, IsWindowVisible};
use serde_json::{json, Value};
use std::ffi::c_void;
use std::thread::sleep;
use std::time::{Duration, Instant};
use windows::core::{Interface, BSTR};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::*;

const TEXT_LIMIT: usize = 4000;
const BOUNDS_LIMIT: f64 = 100_000.0;
const ROOT_WAIT: Duration = Duration::from_millis(2500);

type Element = IUIAutomationElement;

fn err(error: windows::core::Error) -> String {
    format!("UI Automation failed: {}", error.message())
}

fn automation() -> Result<IUIAutomation, String> {
    unsafe {
        // Repeat calls on an initialised thread are harmless.
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).map_err(err)
    }
}

fn pattern<T: Interface>(element: &Element, id: UIA_PATTERN_ID) -> Option<T> {
    unsafe { element.GetCurrentPatternAs::<T>(id) }.ok()
}

fn find(automation: &IUIAutomation, element: &Element, scope: TreeScope) -> Vec<Element> {
    let found = unsafe {
        automation.CreateTrueCondition().and_then(|all| element.FindAll(scope, &all))
    };
    let Ok(found) = found else { return Vec::new() };
    let count = unsafe { found.Length() }.unwrap_or(0);
    (0..count).filter_map(|i| unsafe { found.GetElement(i) }.ok()).collect()
}

fn from_handle(automation: &IUIAutomation, h: isize) -> Option<Element> {
    unsafe { automation.ElementFromHandle(HWND(h as *mut c_void)) }.ok()
}

/// The window's element, or the hosted content window one level down when the frame is empty.
fn root_once(automation: &IUIAutomation, h: isize) -> Result<Element, String> {
    let root = from_handle(automation, h);
    if let Some(root) = &root {
        // A hidden or minimized window still answers with its title bar, which is not a tree.
        let shown = unsafe { IsIconic(h) == 0 && IsWindowVisible(h) != 0 };
        let children = find(automation, root, TreeScope_Children);
        if children.iter().any(|c| shown || control_type(c) != "TitleBar") {
            return Ok(root.clone());
        }
    }
    let child = crate::hosted_child(h);
    if child != 0 {
        if let Some(alt) = from_handle(automation, child) {
            if !find(automation, &alt, TreeScope_Descendants).is_empty() {
                return Ok(alt);
            }
        }
    }
    let state = if unsafe { IsIconic(h) } != 0 {
        "the window is minimized"
    } else if unsafe { IsWindowVisible(h) } == 0 {
        "the window is hidden"
    } else {
        "the window reports no controls yet (still being laid out, or closing)"
    };
    Err(format!(
        "no UI Automation tree for window handle {h}: {state}. Call desktop_focus to bring it up, or desktop_list_windows if the app has been replaced"
    ))
}

fn root_of(automation: &IUIAutomation, h: isize) -> Result<Element, String> {
    let deadline = Instant::now() + ROOT_WAIT;
    loop {
        match root_once(automation, h) {
            Ok(root) => return Ok(root),
            Err(why) if Instant::now() >= deadline => {
                return Err(format!("{why} (waited {} ms)", ROOT_WAIT.as_millis()))
            }
            Err(_) => sleep(Duration::from_millis(150)),
        }
    }
}

fn flat(automation: &IUIAutomation, root: &Element) -> Vec<Element> {
    let mut all = vec![root.clone()];
    all.extend(find(automation, root, TreeScope_Descendants));
    all
}

#[allow(non_upper_case_globals)]
fn control_type(element: &Element) -> &'static str {
    const NAMES: [&str; 41] = [
        "Button", "Calendar", "CheckBox", "ComboBox", "Edit", "Hyperlink", "Image", "ListItem",
        "List", "Menu", "MenuBar", "MenuItem", "ProgressBar", "RadioButton", "ScrollBar",
        "Slider", "Spinner", "StatusBar", "Tab", "TabItem", "Text", "ToolBar", "ToolTip", "Tree",
        "TreeItem", "Custom", "Group", "Thumb", "DataGrid", "DataItem", "Document",
        "SplitButton", "Window", "Pane", "Header", "HeaderItem", "Table", "TitleBar",
        "Separator", "SemanticZoom", "AppBar",
    ];
    let id = unsafe { element.CurrentControlType() }.map(|t| t.0).unwrap_or(0);
    NAMES.get((id - 50000).max(-1) as usize).copied().unwrap_or("")
}

fn text(value: windows::core::Result<BSTR>) -> String {
    value.map(|s| s.to_string()).unwrap_or_default()
}

/// Newlines as `\n`, cut to the limit; returns (text, full length, truncated).
fn bounded(raw: &str) -> (String, usize, bool) {
    let normal = raw.replace("\r\n", "\n").replace('\r', "\n");
    let length = normal.encode_utf16().count();
    let cut: Vec<u16> = normal.encode_utf16().take(TEXT_LIMIT).collect();
    (String::from_utf16_lossy(&cut), length, length > TEXT_LIMIT)
}

fn document_text(element: &Element) -> Option<String> {
    let provider: IUIAutomationTextPattern = pattern(element, UIA_TextPatternId)?;
    unsafe { provider.DocumentRange().and_then(|r| r.GetText(TEXT_LIMIT as i32 + 1)) }
        .ok()
        .map(|s| s.to_string())
}

fn value_of(element: &Element) -> Option<String> {
    let provider: IUIAutomationValuePattern = pattern(element, UIA_ValuePatternId)?;
    unsafe { provider.CurrentValue() }.ok().map(|s| s.to_string())
}

fn bounds_of(element: &Element) -> Option<(i32, i32, i32, i32)> {
    let r = unsafe { element.CurrentBoundingRectangle() }.ok()?;
    let (width, height) = (r.right as i64 - r.left as i64, r.bottom as i64 - r.top as i64);
    let plausible = width > 0
        && height > 0
        && (r.left as f64).abs() <= BOUNDS_LIMIT
        && (r.top as f64).abs() <= BOUNDS_LIMIT;
    plausible.then(|| (r.left, r.top, width as i32, height as i32))
}

fn node(element: &Element, index: usize, depth: u32) -> Value {
    // A pattern has to be answered to count: some providers leave the "available" flags empty.
    let mut patterns = Vec::new();
    for (name, id) in [
        ("invoke", UIA_InvokePatternId),
        ("toggle", UIA_TogglePatternId),
        ("select", UIA_SelectionItemPatternId),
        ("expand", UIA_ExpandCollapsePatternId),
        ("range", UIA_RangeValuePatternId),
    ] {
        if unsafe { element.GetCurrentPattern(id) }.is_ok() {
            patterns.push(name);
        }
    }
    let mut shown = None;
    let (mut length, mut truncated) = (0, false);
    if pattern::<IUIAutomationTextPattern>(element, UIA_TextPatternId).is_some() {
        patterns.push("text");
        if let Some(raw) = document_text(element) {
            let (cut, len, over) = bounded(&raw);
            (shown, length, truncated) = (Some(cut), len, over);
        }
    }
    let mut value = None;
    if pattern::<IUIAutomationValuePattern>(element, UIA_ValuePatternId).is_some() {
        patterns.push("value");
        if let Some(raw) = value_of(element) {
            let (cut, len, over) = bounded(&raw);
            if shown.is_none() {
                (shown, length, truncated) = (Some(cut.clone()), len, over);
            }
            value = Some(cut);
        }
    }
    let bounds = bounds_of(element);
    let offscreen = bounds.is_none()
        || unsafe { element.CurrentIsOffscreen() }.map(|b| b.as_bool()).unwrap_or(true);
    json!({
        "index": index,
        "depth": depth,
        "name": text(unsafe { element.CurrentName() }),
        "controlType": control_type(element),
        "automationId": text(unsafe { element.CurrentAutomationId() }),
        "className": text(unsafe { element.CurrentClassName() }),
        "enabled": unsafe { element.CurrentIsEnabled() }.map(|b| b.as_bool()).unwrap_or(false),
        "isOffscreen": offscreen,
        "patterns": patterns,
        "value": value,
        "text": shown,
        "textLength": length,
        "textTruncated": truncated,
        "bounds": bounds.map(|(x, y, width, height)| json!({ "x": x, "y": y, "width": width, "height": height })),
    })
}

struct Walk {
    automation: IUIAutomation,
    walker: IUIAutomationTreeWalker,
    max_depth: u32,
    max_nodes: usize,
    budget: Duration,
    deadline: Instant,
    nodes: Vec<Value>,
    expanded: u32,
}

impl Walk {
    /// Forces lazy containers to materialise. Combo boxes and menus are left alone: expanding
    /// them opens a popup, which is a side effect.
    fn expand(&mut self, element: &Element, depth: u32) {
        if depth > 6 || self.expanded >= 60 || Instant::now() > self.deadline {
            return;
        }
        for child in find(&self.automation, element, TreeScope_Children) {
            if matches!(control_type(&child), "Pane" | "Group" | "TreeItem") {
                if let Some(p) = pattern::<IUIAutomationExpandCollapsePattern>(&child, UIA_ExpandCollapsePatternId) {
                    let collapsed = unsafe { p.CurrentExpandCollapseState() }
                        .is_ok_and(|s| s == ExpandCollapseState_Collapsed);
                    if collapsed && unsafe { p.Expand() }.is_ok() {
                        self.expanded += 1;
                    }
                }
            }
            self.expand(&child, depth + 1);
        }
    }

    fn visit(&mut self, element: &Element, depth: u32, h: isize) -> Result<(), String> {
        if depth > self.max_depth || self.nodes.len() >= self.max_nodes {
            return Ok(());
        }
        if Instant::now() > self.deadline {
            return Err(format!(
                "desktop_ui_tree timed out after {}ms walking window {h} (depth {depth}, {} nodes read). The result was NOT truncated at the cap; lower maxDepth or maxNodes and retry.",
                self.budget.as_millis(),
                self.nodes.len()
            ));
        }
        self.nodes.push(node(element, self.nodes.len(), depth));
        let mut child = unsafe { self.walker.GetFirstChildElement(element) }.ok();
        while let Some(current) = child {
            self.visit(&current, depth + 1, h)?;
            if self.nodes.len() >= self.max_nodes {
                break;
            }
            child = unsafe { self.walker.GetNextSiblingElement(&current) }.ok();
        }
        Ok(())
    }
}

pub fn tree(args: &Value) -> Result<Value, String> {
    let h = live_window(args)?;
    let max_depth = args["maxDepth"].as_u64().unwrap_or(4).clamp(1, 24) as u32;
    let max_nodes = args["maxNodes"].as_u64().unwrap_or(200).clamp(1, 4000) as usize;
    let budget = Duration::from_millis(args["budgetMs"].as_u64().unwrap_or(15_000));
    let automation = automation()?;
    let mut walk = Walk {
        walker: unsafe { automation.RawViewWalker() }.map_err(err)?,
        automation,
        max_depth,
        max_nodes,
        budget,
        deadline: Instant::now() + budget,
        nodes: Vec::new(),
        expanded: 0,
    };
    let mut root = root_of(&walk.automation, h)?;
    walk.expand(&root, 0);
    walk.visit(&root, 0, h)?;
    if walk.nodes.len() <= 1 {
        // Root only: give a freshly shown window one chance to lay out. If it stays that way,
        // that is the window's real tree.
        sleep(Duration::from_millis(350));
        root = root_of(&walk.automation, h)?;
        walk.nodes.clear();
        walk.expand(&root, 0);
        walk.visit(&root, 0, h)?;
    }
    let truncated = walk.nodes.len() >= walk.max_nodes;
    Ok(json!({ "nodes": walk.nodes, "truncated": truncated, "expanded": walk.expanded }))
}

/// By index first, then by every selector field given.
fn select(automation: &IUIAutomation, h: isize, selector: &Value) -> Result<Option<Element>, String> {
    let all = flat(automation, &root_of(automation, h)?);
    if let Some(found) = selector["index"].as_u64().and_then(|i| all.get(i as usize)) {
        return Ok(Some(found.clone()));
    }
    let field = |key: &str| selector[key].as_str().filter(|s| !s.is_empty());
    let (id, name, kind) = (field("automationId"), field("name"), field("controlType"));
    if id.is_none() && name.is_none() && kind.is_none() {
        return Ok(None);
    }
    // PowerShell compared without case, so selectors written against it still match.
    let same = |a: &str, b: &str| a.to_lowercase() == b.to_lowercase();
    Ok(all.into_iter().find(|e| {
        id.map_or(true, |w| same(&text(unsafe { e.CurrentAutomationId() }), w))
            && name.map_or(true, |w| same(&text(unsafe { e.CurrentName() }), w))
            && kind.map_or(true, |w| same(control_type(e), w))
    }))
}

fn no_match() -> Value {
    json!({ "ok": false, "detail": "no element matched the selector" })
}

fn default_action(element: &Element) -> Option<&'static str> {
    unsafe {
        if let Some(p) = pattern::<IUIAutomationInvokePattern>(element, UIA_InvokePatternId) {
            if p.Invoke().is_ok() {
                return Some("invoke");
            }
        }
        if let Some(p) = pattern::<IUIAutomationTogglePattern>(element, UIA_TogglePatternId) {
            if p.Toggle().is_ok() {
                return Some("toggle");
            }
        }
        if let Some(p) = pattern::<IUIAutomationSelectionItemPattern>(element, UIA_SelectionItemPatternId) {
            if p.Select().is_ok() {
                return Some("select");
            }
        }
        if let Some(p) = pattern::<IUIAutomationExpandCollapsePattern>(element, UIA_ExpandCollapsePatternId) {
            if p.Expand().is_ok() {
                return Some("expand");
            }
        }
        if let Some(p) = pattern::<IUIAutomationLegacyIAccessiblePattern>(element, UIA_LegacyIAccessiblePatternId) {
            if p.DoDefaultAction().is_ok() {
                return Some("legacy-default-action");
            }
        }
    }
    None
}

pub fn invoke(args: &Value) -> Result<Value, String> {
    let h = live_window(args)?;
    let automation = automation()?;
    let Some(target) = select(&automation, h, &args["selector"])? else { return Ok(no_match()) };
    Ok(match default_action(&target) {
        Some(done) => json!({ "ok": true, "detail": format!("invoked via {done}") }),
        None => json!({ "ok": false, "detail": "element exposes no invokable pattern" }),
    })
}

pub fn set_value(args: &Value) -> Result<Value, String> {
    let h = live_window(args)?;
    let value = args["value"].as_str().ok_or("missing value")?;
    let automation = automation()?;
    let Some(target) = select(&automation, h, &args["selector"])? else { return Ok(no_match()) };
    let set = unsafe { target.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) }
        .and_then(|p| unsafe { p.SetValue(&BSTR::from(value)) });
    Ok(match set {
        Ok(()) => json!({ "ok": true, "detail": "value set through ValuePattern" }),
        Err(error) => json!({ "ok": false, "detail": format!("ValuePattern failed: {}", error.message()) }),
    })
}

/// The first Document or Edit answering TextPattern, else the first element that does.
fn text_element(automation: &IUIAutomation, root: &Element) -> Option<Element> {
    let mut plain = None;
    for element in flat(automation, root) {
        if pattern::<IUIAutomationTextPattern>(&element, UIA_TextPatternId).is_none() {
            continue;
        }
        if matches!(control_type(&element), "Document" | "Edit") {
            return Some(element);
        }
        plain.get_or_insert(element);
    }
    plain
}

/// Text read-back: TextPattern, then ValuePattern, then the window's own text.
pub fn read_text(args: &Value) -> Result<Value, String> {
    let h = live_window(args)?;
    let automation = automation()?;
    let selector = &args["selector"];
    let target = if selector.is_object() {
        Some(select(&automation, h, selector)?.ok_or("no element matched the selector, so there is nothing to read back")?)
    } else {
        text_element(&automation, &root_of(&automation, h)?)
    };
    if let Some(element) = &target {
        let read = document_text(element)
            .map(|t| (t, "text-pattern"))
            .or_else(|| value_of(element).map(|v| (v, "value")));
        if let Some((raw, source)) = read {
            let (shown, length, truncated) = bounded(&raw);
            return Ok(json!({
                "handle": h.to_string(),
                "controlType": control_type(element),
                "automationId": text(unsafe { element.CurrentAutomationId() }),
                "name": text(unsafe { element.CurrentName() }),
                "text": shown,
                "length": length,
                "truncated": truncated,
                "source": source,
            }));
        }
    }
    let title = title_of(h);
    if title.is_empty() {
        return Err(format!("window {h} exposes no readable text (no TextPattern, ValuePattern or window text)"));
    }
    let (shown, length, truncated) = bounded(&title);
    Ok(json!({
        "handle": h.to_string(),
        "controlType": "Window",
        "text": shown,
        "length": length,
        "truncated": truncated,
        "source": "wm-gettext",
    }))
}

/// Where an action will visibly land: the selected element, else what holds focus, else the
/// window. Used only to draw the pointer marker.
pub fn point(args: &Value) -> Result<Value, String> {
    let h = live_window(args)?;
    let automation = automation()?;
    let selector = &args["selector"];
    let target = if selector.is_object() {
        select(&automation, h, selector)?
    } else {
        unsafe { automation.GetFocusedElement() }.ok()
    };
    // A selector that matches nothing leaves no mark.
    if selector.is_object() && target.is_none() {
        return Ok(Value::Null);
    }
    let found = target
        .as_ref()
        .and_then(bounds_of)
        .or_else(|| from_handle(&automation, h).as_ref().and_then(bounds_of));
    Ok(match found {
        Some((x, y, width, height)) => json!({ "x": x + width / 2, "y": y + height / 2 }),
        None => Value::Null,
    })
}
