//! Window capture: `PrintWindow(PW_RENDERFULLCONTENT)` into a DIB, returned as a base64 PNG.
//!
//! The pixels come from the window's own surface, even when another window covers it. A window
//! that cannot be captured is an error naming the reason, never a picture of something else.

use crate::{cloaked_of, title_of, IsIconic, IsWindowVisible, Rect};
use base64::Engine;
use serde_json::{json, Value};
use std::ffi::c_void;
use std::ptr::null_mut;

const PW_RENDERFULLCONTENT: u32 = 2;

#[repr(C)]
struct BitmapInfo {
    size: u32,
    width: i32,
    height: i32,
    planes: u16,
    bit_count: u16,
    compression: u32,
    size_image: u32,
    x_per_meter: i32,
    y_per_meter: i32,
    clr_used: u32,
    clr_important: u32,
    colors: [u32; 1],
}

#[link(name = "user32")]
extern "system" {
    fn PrintWindow(h: isize, hdc: isize, flags: u32) -> i32;
}

#[link(name = "gdi32")]
extern "system" {
    fn CreateCompatibleDC(hdc: isize) -> isize;
    fn CreateDIBSection(
        hdc: isize,
        info: *const BitmapInfo,
        usage: u32,
        bits: *mut *mut c_void,
        section: isize,
        offset: u32,
    ) -> isize;
    fn SelectObject(hdc: isize, object: isize) -> isize;
    fn DeleteObject(object: isize) -> i32;
    fn DeleteDC(hdc: isize) -> i32;
    fn GdiFlush() -> i32;
}

/// The window's pixels as RGB rows, top down. `None` when the window refuses to print.
fn print(h: isize, width: i32, height: i32) -> Result<Option<Vec<u8>>, String> {
    let info = BitmapInfo {
        size: 40,
        width,
        height: -height,
        planes: 1,
        bit_count: 32,
        compression: 0,
        size_image: 0,
        x_per_meter: 0,
        y_per_meter: 0,
        clr_used: 0,
        clr_important: 0,
        colors: [0],
    };
    unsafe {
        let dc = CreateCompatibleDC(0);
        if dc == 0 {
            return Err("could not create a device context for the capture".into());
        }
        let mut bits: *mut c_void = null_mut();
        let bitmap = CreateDIBSection(dc, &info, 0, &mut bits, 0, 0);
        if bitmap == 0 || bits.is_null() {
            DeleteDC(dc);
            return Err(format!("could not allocate a {width}x{height} bitmap for the capture"));
        }
        let previous = SelectObject(dc, bitmap);
        let printed = PrintWindow(h, dc, PW_RENDERFULLCONTENT) != 0;
        GdiFlush();
        let rgb = printed.then(|| {
            let bgra = std::slice::from_raw_parts(bits as *const u8, width as usize * height as usize * 4);
            to_rgb(bgra)
        });
        SelectObject(dc, previous);
        DeleteObject(bitmap);
        DeleteDC(dc);
        Ok(rgb)
    }
}

fn to_rgb(bgra: &[u8]) -> Vec<u8> {
    let mut rgb = Vec::with_capacity(bgra.len() / 4 * 3);
    for pixel in bgra.chunks_exact(4) {
        rgb.extend_from_slice(&[pixel[2], pixel[1], pixel[0]]);
    }
    rgb
}

fn encode(rgb: &[u8], width: u32, height: u32) -> Result<String, String> {
    let failed = |e: png::EncodingError| format!("could not encode the capture: {e}");
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, width, height);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().map_err(failed)?;
    writer.write_image_data(rgb).map_err(failed)?;
    writer.finish().map_err(failed)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(out))
}

pub fn screenshot(args: &Value) -> Result<Value, String> {
    let h = crate::ops::live_window(args)?;
    let name = format!("{} [{h}]", title_of(h));
    let refuse = |reason: String| Err(format!("cannot capture {name}: {reason}"));
    let cloaked = cloaked_of(h);
    if cloaked != 0 {
        return refuse(format!(
            "the window is cloaked (cloaked={cloaked} — another virtual desktop or a suspended packaged app), so it has no pixels on this desktop"
        ));
    }
    if unsafe { IsIconic(h) } != 0 {
        return refuse("the window is minimized — desktop_focus it first".into());
    }
    if unsafe { IsWindowVisible(h) } == 0 {
        return refuse("the frame is hidden (WS_VISIBLE is not set), so the window renders no content".into());
    }
    let mut r = Rect::default();
    unsafe { crate::GetWindowRect(h, &mut r) };
    let (width, height) = (r.right - r.left, r.bottom - r.top);
    if width <= 0 || height <= 0 {
        return refuse(format!("the window has no area ({width}x{height})"));
    }
    if crate::is_offscreen(&r) {
        return refuse(format!("the window is off-screen at {},{} {width}x{height}", r.left, r.top));
    }
    let Some(rgb) = print(h, width, height)? else {
        return Err(format!(
            "PrintWindow failed for {name}: the window composits nothing this driver can read (a DirectComposition surface that refuses PW_RENDERFULLCONTENT)"
        ));
    };
    if rgb.iter().all(|&b| b == 0) {
        return Err(format!(
            "the capture of {name} is entirely black: the window rendered nothing, so this is not a picture of it"
        ));
    }
    Ok(json!({ "png": encode(&rgb, width as u32, height as u32)?, "width": width, "height": height }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reorders_bgra_to_rgb() {
        assert_eq!(to_rgb(&[1, 2, 3, 0, 4, 5, 6, 255]), [3, 2, 1, 6, 5, 4]);
    }

    #[test]
    fn encodes_a_png_with_the_given_size() {
        let text = encode(&[255, 0, 0, 0, 255, 0], 2, 1).unwrap();
        let bytes = base64::engine::general_purpose::STANDARD.decode(text).unwrap();
        assert_eq!(&bytes[1..4], b"PNG");
        assert_eq!(&bytes[16..24], [0, 0, 0, 2, 0, 0, 0, 1]);
    }
}
