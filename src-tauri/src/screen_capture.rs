use crate::storage::data_root_dir;
#[cfg(any(target_os = "windows", target_os = "macos"))]
use crate::storage::session_dir_checked;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
#[cfg(any(target_os = "windows", target_os = "macos"))]
use image::{DynamicImage, RgbaImage};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use tauri::AppHandle;

#[cfg(any(target_os = "windows", target_os = "macos"))]
const MAX_LONG_EDGE_PX: u32 = 1280;
const MAX_JPEG_BYTES: usize = 300 * 1024;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedKeyframeResult {
    pub image_path: String,
    pub base64_data_url: String,
    pub width: u32,
    pub height: u32,
    pub size_bytes: usize,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedWindowRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub title: String,
    /// 所属顶层窗口从前到后的 Z-Order 层级（0 为最前层，u32::MAX 为整屏兜底）
    pub window_z: u32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveSnipPayload {
    pub session_id: String,
    pub screenshot_data_url: String,
    pub monitor_width: u32,
    pub monitor_height: u32,
    pub initial_cursor_x: f64,
    pub initial_cursor_y: f64,
    pub rects: Vec<DetectedWindowRect>,
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
struct PendingSnipSession {
    session_id: String,
    rgba: RgbaImage,
    monitor_width: u32,
    monitor_height: u32,
    was_overlay_visible: bool,
    payload: InteractiveSnipPayload,
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
static PENDING_SNIP: std::sync::OnceLock<std::sync::Mutex<Option<PendingSnipSession>>> =
    std::sync::OnceLock::new();

#[cfg(any(target_os = "windows", target_os = "macos"))]
fn pending_snip_slot() -> &'static std::sync::Mutex<Option<PendingSnipSession>> {
    PENDING_SNIP.get_or_init(|| std::sync::Mutex::new(None))
}

#[allow(dead_code)]
fn encode_jpeg_within_budget(rgb: &image::RgbImage) -> Result<Vec<u8>, String> {
    use image::codecs::jpeg::JpegEncoder;
    use std::io::Cursor;

    for quality in [82_u8, 72, 62, 52, 42] {
        let mut buf = Vec::with_capacity(96 * 1024);
        let mut encoder = JpegEncoder::new_with_quality(Cursor::new(&mut buf), quality);
        encoder
            .encode_image(rgb)
            .map_err(|e| format!("JPEG 编码失败: {e}"))?;
        if buf.len() <= MAX_JPEG_BYTES || quality == 42 {
            return Ok(buf);
        }
    }
    Err("JPEG 编码失败".into())
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
fn encode_preview_jpeg(rgb: &image::RgbImage) -> Result<Vec<u8>, String> {
    use image::codecs::jpeg::JpegEncoder;
    use std::io::Cursor;

    let mut buf = Vec::with_capacity(256 * 1024);
    let mut encoder = JpegEncoder::new_with_quality(Cursor::new(&mut buf), 84);
    encoder
        .encode_image(rgb)
        .map_err(|e| format!("预览图编码失败: {e}"))?;
    Ok(buf)
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
fn encode_and_save_keyframe(
    session_id: &str,
    dyn_img: DynamicImage,
) -> Result<CapturedKeyframeResult, String> {
    use image::imageops::FilterType;
    use std::time::{SystemTime, UNIX_EPOCH};

    let session_dir = session_dir_checked(session_id)?;
    let keyframes_dir = session_dir.join("keyframes");
    fs::create_dir_all(&keyframes_dir).map_err(|e| format!("创建关键帧目录失败: {e}"))?;

    let (orig_w, orig_h) = (dyn_img.width(), dyn_img.height());
    let resized = if orig_w > MAX_LONG_EDGE_PX || orig_h > MAX_LONG_EDGE_PX {
        dyn_img.resize(MAX_LONG_EDGE_PX, MAX_LONG_EDGE_PX, FilterType::Triangle)
    } else {
        dyn_img
    };
    let rgb = resized.to_rgb8();
    let (width, height) = rgb.dimensions();
    let jpeg_bytes = encode_jpeg_within_budget(&rgb)?;

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let file_path = keyframes_dir.join(format!("kf-{ts}.jpg"));
    fs::write(&file_path, &jpeg_bytes).map_err(|e| format!("保存关键帧截图失败: {e}"))?;

    let b64 = STANDARD.encode(&jpeg_bytes);
    let base64_data_url = format!("data:image/jpeg;base64,{b64}");

    Ok(CapturedKeyframeResult {
        image_path: file_path.to_string_lossy().to_string(),
        base64_data_url,
        width,
        height,
        size_bytes: jpeg_bytes.len(),
    })
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
fn overlay_desired_visible(app: &AppHandle) -> bool {
    use std::sync::atomic::Ordering;
    use tauri::Manager;
    app.state::<crate::AppRuntimeState>()
        .overlay_desired_visible
        .load(Ordering::SeqCst)
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
async fn hide_windows_for_capture(
    app: &AppHandle,
    existing_was_overlay_visible: Option<bool>,
) -> bool {
    use std::sync::atomic::Ordering;
    use std::time::Duration;
    use tauri::Manager;

    let state = app.state::<crate::AppRuntimeState>();
    let _guard = state.overlay_lock.lock().await;
    state.snip_in_progress.store(true, Ordering::SeqCst);

    let mut hid_any = false;
    if let Some(existing_snipper) = app.get_webview_window("snipper") {
        if existing_snipper.is_visible().unwrap_or(false) {
            hid_any = true;
        }
        let _ = existing_snipper.hide();
    }

    let overlay = app.get_webview_window("overlay");
    let overlay_is_visible = overlay
        .as_ref()
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false);
    let desired_visible = state.overlay_desired_visible.load(Ordering::SeqCst);
    let was_overlay_visible =
        existing_was_overlay_visible.unwrap_or(overlay_is_visible || desired_visible);

    if let Some(ref w) = overlay {
        let _ = w.hide();
        hid_any = true;
    }
    drop(_guard);

    #[cfg(target_os = "windows")]
    {
        let overlay_hwnd_val = overlay
            .as_ref()
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize);
        if let (Some(ref w), Some(hwnd_val)) = (&overlay, overlay_hwnd_val) {
            for attempt in 0..16 {
                let still_visible = unsafe {
                    use windows::Win32::Foundation::HWND;
                    use windows::Win32::UI::WindowsAndMessaging::IsWindowVisible;
                    IsWindowVisible(HWND(hwnd_val as *mut core::ffi::c_void)).as_bool()
                };
                if !still_visible {
                    break;
                }
                if attempt == 2 || attempt == 6 {
                    let _ = w.hide();
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        }
        if hid_any || was_overlay_visible {
            // 同步等待 DWM 完成多帧合成刷新，避免透明 WebView2 悬浮窗残留在截屏像素中
            let _ = tokio::task::spawn_blocking(|| {
                use windows::Win32::Graphics::Dwm::DwmFlush;
                for _ in 0..3 {
                    let _ = unsafe { DwmFlush() };
                }
            })
            .await;
            tokio::time::sleep(Duration::from_millis(90)).await;
        }
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(ref w) = overlay {
            for _ in 0..12 {
                if !w.is_visible().unwrap_or(false) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        }
        if hid_any || was_overlay_visible {
            tokio::time::sleep(Duration::from_millis(160)).await;
        }
    }

    was_overlay_visible
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
async fn finish_snip_and_restore_overlay(app: &AppHandle, was_overlay_visible: bool) {
    use std::sync::atomic::Ordering;
    use tauri::Manager;

    let state = app.state::<crate::AppRuntimeState>();
    let _guard = state.overlay_lock.lock().await;
    state.snip_in_progress.store(false, Ordering::SeqCst);
    if was_overlay_visible && state.overlay_desired_visible.load(Ordering::SeqCst) {
        if let Some(overlay) = app.get_webview_window("overlay") {
            configure_overlay_window_platform(&overlay);
            let _ = overlay.show();
        }
    }
}

// ========================= Windows 原生实现 =========================

#[cfg(target_os = "windows")]
fn get_cursor_screen_point() -> Option<(i32, i32)> {
    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }
    extern "system" {
        fn GetCursorPos(lp_point: *mut Point) -> i32;
    }
    let mut pt = Point { x: 0, y: 0 };
    let ok = unsafe { GetCursorPos(&mut pt) };
    if ok != 0 {
        Some((pt.x, pt.y))
    } else {
        None
    }
}

#[cfg(target_os = "windows")]
fn select_target_monitor() -> Result<xcap::Monitor, String> {
    use xcap::Monitor;

    let monitor = if let Some((cx, cy)) = get_cursor_screen_point() {
        Monitor::from_point(cx, cy).ok()
    } else {
        None
    };

    match monitor {
        Some(m) => Ok(m),
        None => {
            let all = Monitor::all().map_err(|e| format!("枚举显示器失败: {e}"))?;
            all.into_iter()
                .find(|m| m.is_primary().unwrap_or(false))
                .or_else(|| Monitor::all().ok().and_then(|v| v.into_iter().next()))
                .ok_or_else(|| "未检测到可用显示器".to_string())
        }
    }
}

#[cfg(target_os = "windows")]
fn read_hwnd_title(hwnd: windows::Win32::Foundation::HWND) -> String {
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowTextLengthW, GetWindowTextW};
    unsafe {
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (len as usize) + 1];
        let copied = GetWindowTextW(hwnd, &mut buf);
        if copied <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..copied as usize]).trim().to_string()
    }
}

#[cfg(target_os = "windows")]
fn read_hwnd_class_name(hwnd: windows::Win32::Foundation::HWND) -> String {
    use windows::Win32::UI::WindowsAndMessaging::GetClassNameW;
    unsafe {
        let mut buf = [0u16; 128];
        let copied = GetClassNameW(hwnd, &mut buf);
        if copied <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..copied as usize]).trim().to_string()
    }
}

#[cfg(target_os = "windows")]
fn get_visual_window_rect(hwnd: windows::Win32::Foundation::HWND) -> Option<(i32, i32, i32, i32)> {
    use std::mem::size_of;
    use windows::Win32::Foundation::RECT;
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
    use windows::Win32::UI::WindowsAndMessaging::GetWindowRect;

    let mut rect = RECT::default();
    let dwm_ok = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut rect as *mut RECT).cast(),
            size_of::<RECT>() as u32,
        )
    }
    .is_ok();

    if !dwm_ok && unsafe { GetWindowRect(hwnd, &mut rect) }.is_err() {
        return None;
    }
    if rect.right <= rect.left || rect.bottom <= rect.top {
        return None;
    }
    Some((rect.left, rect.top, rect.right, rect.bottom))
}

#[cfg(target_os = "windows")]
fn is_window_cloaked(hwnd: windows::Win32::Foundation::HWND) -> bool {
    use std::mem::size_of;
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    let mut cloaked: u32 = 0;
    let ok = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast(),
            size_of::<u32>() as u32,
        )
    }
    .is_ok();
    ok && cloaked != 0
}

#[cfg(target_os = "windows")]
fn push_dedup_rect(
    rects: &mut Vec<DetectedWindowRect>,
    seen_px: &mut Vec<(u32, i32, i32, i32, i32)>,
    window_z: u32,
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
    mon_x: i32,
    mon_y: i32,
    mw: f64,
    mh: f64,
    title: String,
) {
    let cw = right - left;
    let ch = bottom - top;
    if cw < 20 || ch < 20 {
        return;
    }
    let dup = seen_px.iter().any(|&(z, l, t, r, b)| {
        z == window_z
            && (l - left).abs() <= 4
            && (t - top).abs() <= 4
            && (r - right).abs() <= 4
            && (b - bottom).abs() <= 4
    });
    if dup {
        return;
    }
    seen_px.push((window_z, left, top, right, bottom));
    rects.push(DetectedWindowRect {
        x: ((left - mon_x) as f64 / mw).clamp(0.0, 1.0),
        y: ((top - mon_y) as f64 / mh).clamp(0.0, 1.0),
        width: (cw as f64 / mw).clamp(0.0, 1.0),
        height: (ch as f64 / mh).clamp(0.0, 1.0),
        pixel_width: cw as u32,
        pixel_height: ch as u32,
        title,
        window_z,
    });
}

#[cfg(target_os = "windows")]
fn enumerate_monitor_window_rects(
    mon_x: i32,
    mon_y: i32,
    mon_w: u32,
    mon_h: u32,
) -> Vec<DetectedWindowRect> {
    use std::collections::VecDeque;
    use std::time::{Duration, Instant};
    use windows::core::BOOL;
    use windows::Win32::Foundation::{HWND, LPARAM, RECT, TRUE};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Accessibility::{CUIAutomation, IUIAutomation, IUIAutomationElement};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumChildWindows, EnumWindows, GetWindowLongW, GetWindowRect, IsIconic, IsWindowVisible,
        GWL_EXSTYLE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
    };

    struct TopWin {
        hwnd: HWND,
        z: u32,
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
        title: String,
    }

    struct EnumCtx {
        mon_x: i32,
        mon_y: i32,
        mon_right: i32,
        mon_bottom: i32,
        out: Vec<TopWin>,
    }

    unsafe extern "system" fn enum_top_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam.0 as *mut EnumCtx);
        if ctx.out.len() >= 32 {
            return BOOL(0);
        }
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            return TRUE;
        }
        if is_window_cloaked(hwnd) {
            return TRUE;
        }
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if (ex_style & WS_EX_TRANSPARENT.0) != 0 {
            return TRUE;
        }

        let class_name = read_hwnd_class_name(hwnd);
        if matches!(
            class_name.as_str(),
            "Progman"
                | "WorkerW"
                | "EdgeUiInputTopWndClass"
                | "ApplicationManager_DesktopShellWindow"
                | "ForegroundStaging"
                | "MultitaskingViewFrame"
                | "Shell_Dim"
                | "Windows.UI.Core.CoreWindow"
        ) {
            return TRUE;
        }

        let title = read_hwnd_title(hwnd);
        if title.contains("Voice Kitchen 悬浮窗")
            || title.contains("Voice Kitchen 截屏")
            || title.contains("Vision Kitchen 悬浮窗")
            || title.contains("Vision Kitchen 截屏")
        {
            return TRUE;
        }
        let is_taskbar = class_name == "Shell_TrayWnd" || class_name == "Shell_SecondaryTrayWnd";
        if (ex_style & WS_EX_TOOLWINDOW.0) != 0 && title.is_empty() && !is_taskbar {
            return TRUE;
        }
        if title.is_empty() && !is_taskbar {
            return TRUE;
        }

        let Some((wx1, wy1, wx2, wy2)) = get_visual_window_rect(hwnd) else {
            return TRUE;
        };
        let left = wx1.max(ctx.mon_x);
        let top = wy1.max(ctx.mon_y);
        let right = wx2.min(ctx.mon_right);
        let bottom = wy2.min(ctx.mon_bottom);
        if right - left < 24 || bottom - top < 24 {
            return TRUE;
        }

        let z = ctx.out.len() as u32;
        let label = if is_taskbar {
            "任务栏".to_string()
        } else {
            title
        };
        ctx.out.push(TopWin {
            hwnd,
            z,
            left,
            top,
            right,
            bottom,
            title: label,
        });
        TRUE
    }

    let mw = mon_w as f64;
    let mh = mon_h as f64;
    let mon_right = mon_x + mon_w as i32;
    let mon_bottom = mon_y + mon_h as i32;

    let mut ctx = EnumCtx {
        mon_x,
        mon_y,
        mon_right,
        mon_bottom,
        out: Vec::new(),
    };
    let _ = unsafe { EnumWindows(Some(enum_top_cb), LPARAM((&mut ctx as *mut EnumCtx) as isize)) };

    let mut rects: Vec<DetectedWindowRect> = Vec::with_capacity(256);
    let mut seen_px: Vec<(u32, i32, i32, i32, i32)> = Vec::with_capacity(256);

    for win in &ctx.out {
        push_dedup_rect(
            &mut rects,
            &mut seen_px,
            win.z,
            win.left,
            win.top,
            win.right,
            win.bottom,
            mon_x,
            mon_y,
            mw,
            mh,
            win.title.clone(),
        );
    }

    // 筛选未被前层窗口完全遮挡的前 5 个顶层窗口，采集其子控件（EnumChildWindows + UI Automation）
    let mut inspect_indices: Vec<usize> = Vec::new();
    for (idx, win) in ctx.out.iter().enumerate() {
        let fully_covered = ctx.out[..idx].iter().any(|prev| {
            prev.left <= win.left
                && prev.top <= win.top
                && prev.right >= win.right
                && prev.bottom >= win.bottom
        });
        if !fully_covered {
            inspect_indices.push(idx);
            if inspect_indices.len() >= 5 {
                break;
            }
        }
    }

    struct ChildCtx {
        parent_left: i32,
        parent_top: i32,
        parent_right: i32,
        parent_bottom: i32,
        collected: Vec<(i32, i32, i32, i32, String)>,
    }
    unsafe extern "system" fn enum_child_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let c = &mut *(lparam.0 as *mut ChildCtx);
        if c.collected.len() >= 48 {
            return BOOL(0);
        }
        if !IsWindowVisible(hwnd).as_bool() {
            return TRUE;
        }
        let mut r = RECT::default();
        if GetWindowRect(hwnd, &mut r).is_err() {
            return TRUE;
        }
        let left = r.left.max(c.parent_left);
        let top = r.top.max(c.parent_top);
        let right = r.right.min(c.parent_right);
        let bottom = r.bottom.min(c.parent_bottom);
        if right - left < 20 || bottom - top < 20 {
            return TRUE;
        }
        let title = read_hwnd_title(hwnd);
        c.collected.push((left, top, right, bottom, title));
        TRUE
    }

    for &idx in &inspect_indices {
        let win = &ctx.out[idx];
        let mut child_ctx = ChildCtx {
            parent_left: win.left,
            parent_top: win.top,
            parent_right: win.right,
            parent_bottom: win.bottom,
            collected: Vec::new(),
        };
        let _ = unsafe {
            EnumChildWindows(
                Some(win.hwnd),
                Some(enum_child_cb),
                LPARAM((&mut child_ctx as *mut ChildCtx) as isize),
            )
        };
        for (l, t, r, b, title) in child_ctx.collected {
            let label = if title.is_empty() {
                win.title.clone()
            } else {
                format!("{} · {}", win.title, title)
            };
            push_dedup_rect(
                &mut rects,
                &mut seen_px,
                win.z,
                l,
                t,
                r,
                b,
                mon_x,
                mon_y,
                mw,
                mh,
                label,
            );
        }
    }

    // 通过 Windows UI Automation 采集浏览器 / Electron / Office / WinUI 内部面板与控件元素（限 140ms 预算防卡顿）
    let uia_deadline = Instant::now() + Duration::from_millis(140);
    let com_hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let should_uninit_com = com_hr.is_ok();
    if let Ok(automation) =
        unsafe { CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }
    {
        if let Ok(walker) = unsafe { automation.ControlViewWalker() } {
            let mut total_uia_added = 0usize;
            for &idx in &inspect_indices {
                if Instant::now() >= uia_deadline || total_uia_added >= 240 {
                    break;
                }
                let win = &ctx.out[idx];
                let Ok(root) = (unsafe { automation.ElementFromHandle(win.hwnd) }) else {
                    continue;
                };
                let mut queue: VecDeque<(IUIAutomationElement, u8)> = VecDeque::new();
                queue.push_back((root, 0));
                let mut per_win_visited = 0usize;

                while let Some((el, depth)) = queue.pop_front() {
                    if Instant::now() >= uia_deadline
                        || total_uia_added >= 240
                        || per_win_visited >= 120
                    {
                        break;
                    }
                    per_win_visited += 1;

                    if depth > 0 {
                        let offscreen = unsafe { el.CurrentIsOffscreen() }
                            .map(|b| b.as_bool())
                            .unwrap_or(false);
                        if offscreen {
                            continue;
                        }
                        if let Ok(br) = unsafe { el.CurrentBoundingRectangle() } {
                            let left = br.left.max(win.left);
                            let top = br.top.max(win.top);
                            let right = br.right.min(win.right);
                            let bottom = br.bottom.min(win.bottom);
                            if right - left >= 20 && bottom - top >= 20 {
                                let el_name = unsafe { el.CurrentName() }
                                    .map(|s| s.to_string())
                                    .unwrap_or_default();
                                let trimmed_name = el_name.trim();
                                let label = if trimmed_name.is_empty() {
                                    win.title.clone()
                                } else {
                                    let short_name: String =
                                        trimmed_name.chars().take(36).collect();
                                    format!("{} · {}", win.title, short_name)
                                };
                                let before = rects.len();
                                push_dedup_rect(
                                    &mut rects,
                                    &mut seen_px,
                                    win.z,
                                    left,
                                    top,
                                    right,
                                    bottom,
                                    mon_x,
                                    mon_y,
                                    mw,
                                    mh,
                                    label,
                                );
                                if rects.len() > before {
                                    total_uia_added += 1;
                                }
                            } else {
                                continue;
                            }
                        }
                    }

                    if depth < 5 {
                        if let Ok(mut child) = unsafe { walker.GetFirstChildElement(&el) } {
                            let mut sibling_count = 0usize;
                            loop {
                                if Instant::now() >= uia_deadline || sibling_count >= 28 {
                                    break;
                                }
                                sibling_count += 1;
                                let next_res = unsafe { walker.GetNextSiblingElement(&child) };
                                queue.push_back((child, depth + 1));
                                match next_res {
                                    Ok(next) => child = next,
                                    Err(_) => break,
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    if should_uninit_com {
        unsafe {
            CoUninitialize();
        }
    }

    rects.push(DetectedWindowRect {
        x: 0.0,
        y: 0.0,
        width: 1.0,
        height: 1.0,
        pixel_width: mon_w,
        pixel_height: mon_h,
        title: "整个屏幕".to_string(),
        window_z: u32::MAX,
    });
    rects
}

#[cfg(target_os = "windows")]
fn activate_snipper_foreground(win: &tauri::WebviewWindow) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows::Win32::UI::Input::KeyboardAndMouse::SetFocus;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowThreadProcessId, SetForegroundWindow, SetWindowPos,
        HWND_TOPMOST, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW,
    };

    let Ok(raw_hwnd) = win.hwnd() else {
        return;
    };
    let hwnd = HWND(raw_hwnd.0 as *mut core::ffi::c_void);
    unsafe {
        let _ = SetWindowPos(
            hwnd,
            Some(HWND_TOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
        );
        let fg = GetForegroundWindow();
        let fg_tid = if !fg.0.is_null() {
            GetWindowThreadProcessId(fg, None)
        } else {
            0
        };
        let cur_tid = GetCurrentThreadId();
        let attached =
            fg_tid != 0 && fg_tid != cur_tid && AttachThreadInput(fg_tid, cur_tid, true).as_bool();
        let _ = SetForegroundWindow(hwnd);
        let _ = SetFocus(Some(hwnd));
        if attached {
            let _ = AttachThreadInput(fg_tid, cur_tid, false);
        }
    }
}

#[cfg(target_os = "windows")]
fn position_and_size_snipper_physical(
    win: &tauri::WebviewWindow,
    mon_x: i32,
    mon_y: i32,
    mon_w: u32,
    mon_h: u32,
) {
    use tauri::{PhysicalPosition, PhysicalSize, Position, Size};
    let _ = win.set_position(Position::Physical(PhysicalPosition { x: mon_x, y: mon_y }));
    let _ = win.set_size(Size::Physical(PhysicalSize {
        width: mon_w,
        height: mon_h,
    }));
    // Windows 混合 DPI 跨屏移动会触发 WM_DPICHANGED 自动重缩放，补查并再对齐一次物理尺寸与位置
    if let Ok(actual) = win.outer_size() {
        if actual.width != mon_w || actual.height != mon_h {
            let _ = win.set_position(Position::Physical(PhysicalPosition { x: mon_x, y: mon_y }));
            let _ = win.set_size(Size::Physical(PhysicalSize {
                width: mon_w,
                height: mon_h,
            }));
        }
    } else {
        let _ = win.set_size(Size::Physical(PhysicalSize {
            width: mon_w,
            height: mon_h,
        }));
    }
}

// ========================= macOS 14.2+ 原生实现 =========================

#[allow(dead_code)]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MacRawWindowRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    title: String,
    window_z: u32,
}

#[allow(dead_code)]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MacDisplayQueryPayload {
    mon_x: f64,
    mon_y: f64,
    mon_w: f64,
    mon_h: f64,
    initial_cursor_x: f64,
    initial_cursor_y: f64,
    windows: Vec<MacRawWindowRect>,
}

#[allow(dead_code)]
fn build_mac_detected_rects(
    raw_windows: Vec<MacRawWindowRect>,
    pixel_mon_w: u32,
    pixel_mon_h: u32,
) -> Vec<DetectedWindowRect> {
    let mut rects: Vec<DetectedWindowRect> = Vec::with_capacity(raw_windows.len() + 1);
    for w in raw_windows {
        let nx = w.x.clamp(0.0, 1.0);
        let ny = w.y.clamp(0.0, 1.0);
        let nw = w.width.clamp(0.0, 1.0 - nx);
        let nh = w.height.clamp(0.0, 1.0 - ny);
        let pw = (nw * pixel_mon_w as f64).round() as u32;
        let ph = (nh * pixel_mon_h as f64).round() as u32;
        if pw < 20 || ph < 20 {
            continue;
        }
        rects.push(DetectedWindowRect {
            x: nx,
            y: ny,
            width: nw,
            height: nh,
            pixel_width: pw,
            pixel_height: ph,
            title: w.title,
            window_z: w.window_z,
        });
    }
    rects.push(DetectedWindowRect {
        x: 0.0,
        y: 0.0,
        width: 1.0,
        height: 1.0,
        pixel_width: pixel_mon_w,
        pixel_height: pixel_mon_h,
        title: "整个屏幕".to_string(),
        window_z: u32::MAX,
    });
    rects
}

#[cfg(target_os = "macos")]
mod macos_ffi {
    use std::ffi::{c_char, c_void, CStr};

    extern "C" {
        pub fn vk_mac_has_screen_capture_permission() -> bool;
        pub fn vk_mac_request_screen_capture_permission() -> bool;
        pub fn vk_mac_query_display_and_windows_json() -> *mut c_char;
        pub fn vk_mac_free_cstr(ptr: *mut c_char);
        pub fn vk_mac_elevate_snipper_window(ns_window_ptr: *mut c_void);
        pub fn vk_mac_configure_overlay_window(ns_window_ptr: *mut c_void);
    }

    pub fn query_display_and_windows() -> Result<super::MacDisplayQueryPayload, String> {
        let raw_ptr = unsafe { vk_mac_query_display_and_windows_json() };
        if raw_ptr.is_null() {
            return Err("未检测到可用的 macOS 显示器".into());
        }
        let json_res = unsafe { CStr::from_ptr(raw_ptr) }.to_str().map(|s| s.to_string());
        unsafe { vk_mac_free_cstr(raw_ptr) };
        let json = json_res.map_err(|e| format!("读取 macOS 显示器信息失败: {e}"))?;
        serde_json::from_str::<super::MacDisplayQueryPayload>(&json)
            .map_err(|e| format!("解析 macOS 窗口列表失败: {e}"))
    }
}

#[cfg(target_os = "macos")]
fn capture_mac_display_rgba(mon_x: f64, mon_y: f64, mon_w: f64, mon_h: f64) -> Result<RgbaImage, String> {
    use std::process::Command;
    use std::time::{SystemTime, UNIX_EPOCH};

    if !unsafe { macos_ffi::vk_mac_has_screen_capture_permission() } {
        let _ = unsafe { macos_ffi::vk_mac_request_screen_capture_permission() };
        return Err(
            "尚未授予 macOS「屏幕录制」权限。请在「系统设置 → 隐私与安全性 → 录屏与系统录音」中开启 Voice Kitchen 并重启应用后重试（纯语音录音不需要此权限）。"
                .into(),
        );
    }

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = std::env::temp_dir().join(format!(
        "vk-mac-snip-{}-{ts}.jpg",
        std::process::id()
    ));

    let rect_arg = format!(
        "{},{},{},{}",
        mon_x.round() as i64,
        mon_y.round() as i64,
        (mon_w.round() as i64).max(1),
        (mon_h.round() as i64).max(1)
    );
    let output = Command::new("/usr/sbin/screencapture")
        .args(["-x", "-t", "jpg", "-R", &rect_arg])
        .arg(&tmp_path)
        .output()
        .map_err(|e| format!("调用 macOS screencapture 失败: {e}"))?;

    if !output.status.success() {
        let _ = fs::remove_file(&tmp_path);
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "捕获 macOS 屏幕画面失败，请确认已授予「屏幕录制」权限".into()
        } else {
            format!("捕获 macOS 屏幕画面失败: {stderr}")
        });
    }

    let img_res = image::open(&tmp_path)
        .map(|img| img.to_rgba8())
        .map_err(|e| format!("解码 macOS 截屏图像失败: {e}"));
    let _ = fs::remove_file(&tmp_path);
    img_res
}

#[cfg(target_os = "macos")]
fn position_and_elevate_mac_snipper(
    win: &tauri::WebviewWindow,
    mon_x: f64,
    mon_y: f64,
    mon_w: f64,
    mon_h: f64,
) {
    use tauri::{LogicalPosition, LogicalSize, Position, Size};
    let _ = win.set_position(Position::Logical(LogicalPosition { x: mon_x, y: mon_y }));
    let _ = win.set_size(Size::Logical(LogicalSize {
        width: mon_w,
        height: mon_h,
    }));
    let _ = win.set_always_on_top(true);
    let _ = win.show();
    let _ = win.set_focus();
    if let Ok(ns_win) = win.ns_window() {
        unsafe {
            macos_ffi::vk_mac_elevate_snipper_window(ns_win);
        }
    }
}

// ========================= 通用桌面命令接口 =========================

/// 在 macOS 上将独立悬浮窗设为跨 Space 且支持覆盖全屏应用的浮动层级；其余平台无额外操作。
pub fn configure_overlay_window_platform(win: &tauri::WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        if let Ok(ns_win) = win.ns_window() {
            unsafe {
                macos_ffi::vk_mac_configure_overlay_window(ns_win);
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = win;
    }
}

/// 清理进行中的交互式截屏会话、按需隐藏 snipper 覆盖层、恢复之前可见的悬浮窗并广播取消事件。
pub fn cleanup_pending_snip_and_restore(app: &AppHandle, hide_snipper: bool) -> bool {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        use std::sync::atomic::Ordering;
        use tauri::{Emitter, Manager};
        if hide_snipper {
            if let Some(snipper) = app.get_webview_window("snipper") {
                let _ = snipper.hide();
            }
        }
        let runtime_state = app.state::<crate::AppRuntimeState>();
        let was_in_progress = runtime_state.snip_in_progress.swap(false, Ordering::SeqCst);
        let pending = pending_snip_slot().lock().ok().and_then(|mut g| g.take());
        if let Some(state) = pending {
            if state.was_overlay_visible && overlay_desired_visible(app) {
                if let Some(overlay) = app.get_webview_window("overlay") {
                    configure_overlay_window_platform(&overlay);
                    let _ = overlay.show();
                }
            }
            let _ = app.emit("vk-snip-cancelled", ());
            return true;
        }
        if was_in_progress && overlay_desired_visible(app) {
            if let Some(overlay) = app.get_webview_window("overlay") {
                configure_overlay_window_platform(&overlay);
                let _ = overlay.show();
            }
        }
        false
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = (app, hide_snipper);
        false
    }
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
enum SnipperPlacement {
    #[cfg(target_os = "windows")]
    Physical(i32, i32, u32, u32),
    #[cfg(target_os = "macos")]
    Logical(f64, f64, f64, f64),
}

#[tauri::command]
pub async fn start_interactive_snip(app: AppHandle, session_id: String) -> Result<(), String> {
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = (app, session_id);
        return Err("当前操作系统暂不支持桌面端交互式框选截屏".into());
    }

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

        // 重入保护：若已有进行中的截屏会话，保留原始 was_overlay_visible，避免读到隐藏后的 false
        let existing_was_overlay_visible = pending_snip_slot()
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|s| s.was_overlay_visible));

        let was_overlay_visible =
            hide_windows_for_capture(&app, existing_was_overlay_visible).await;

        let sid_clone = session_id.clone();
        let captured_join = tokio::task::spawn_blocking(
            move || -> Result<(SnipperPlacement, u32, u32, RgbaImage, InteractiveSnipPayload), String> {
                #[cfg(target_os = "windows")]
                {
                    let cursor_pt = get_cursor_screen_point();
                    let monitor = select_target_monitor()?;
                    let mon_x = monitor.x().unwrap_or(0);
                    let mon_y = monitor.y().unwrap_or(0);
                    let xcap_rgba = monitor
                        .capture_image()
                        .map_err(|e| format!("捕获屏幕画面失败: {e}"))?;
                    let (mon_w, mon_h) = xcap_rgba.dimensions();
                    if mon_w == 0 || mon_h == 0 {
                        return Err("捕获到的屏幕图像为空".into());
                    }
                    let rgba = RgbaImage::from_raw(mon_w, mon_h, xcap_rgba.into_raw())
                        .ok_or_else(|| "转换屏幕像素缓冲区失败".to_string())?;
                    let (initial_cursor_x, initial_cursor_y) = cursor_pt
                        .map(|(cx, cy)| {
                            (
                                ((cx - mon_x) as f64 / mon_w as f64).clamp(0.0, 1.0),
                                ((cy - mon_y) as f64 / mon_h as f64).clamp(0.0, 1.0),
                            )
                        })
                        .unwrap_or((0.5, 0.5));
                    let rects = enumerate_monitor_window_rects(mon_x, mon_y, mon_w, mon_h);
                    let preview_rgb = DynamicImage::ImageRgba8(rgba.clone()).to_rgb8();
                    let preview_jpeg = encode_preview_jpeg(&preview_rgb)?;
                    let screenshot_data_url =
                        format!("data:image/jpeg;base64,{}", STANDARD.encode(&preview_jpeg));
                    let payload = InteractiveSnipPayload {
                        session_id: sid_clone,
                        screenshot_data_url,
                        monitor_width: mon_w,
                        monitor_height: mon_h,
                        initial_cursor_x,
                        initial_cursor_y,
                        rects,
                    };
                    Ok((
                        SnipperPlacement::Physical(mon_x, mon_y, mon_w, mon_h),
                        mon_w,
                        mon_h,
                        rgba,
                        payload,
                    ))
                }

                #[cfg(target_os = "macos")]
                {
                    let info = macos_ffi::query_display_and_windows()?;
                    let rgba = capture_mac_display_rgba(
                        info.mon_x,
                        info.mon_y,
                        info.mon_w,
                        info.mon_h,
                    )?;
                    let (mon_w, mon_h) = rgba.dimensions();
                    if mon_w == 0 || mon_h == 0 {
                        return Err("捕获到的屏幕图像为空".into());
                    }
                    let rects = build_mac_detected_rects(info.windows, mon_w, mon_h);
                    let preview_rgb = DynamicImage::ImageRgba8(rgba.clone()).to_rgb8();
                    let preview_jpeg = encode_preview_jpeg(&preview_rgb)?;
                    let screenshot_data_url =
                        format!("data:image/jpeg;base64,{}", STANDARD.encode(&preview_jpeg));
                    let payload = InteractiveSnipPayload {
                        session_id: sid_clone,
                        screenshot_data_url,
                        monitor_width: mon_w,
                        monitor_height: mon_h,
                        initial_cursor_x: info.initial_cursor_x.clamp(0.0, 1.0),
                        initial_cursor_y: info.initial_cursor_y.clamp(0.0, 1.0),
                        rects,
                    };
                    Ok((
                        SnipperPlacement::Logical(info.mon_x, info.mon_y, info.mon_w, info.mon_h),
                        mon_w,
                        mon_h,
                        rgba,
                        payload,
                    ))
                }
            },
        );
        let captured = match captured_join.await {
            Ok(res) => res,
            Err(e) => {
                if let Ok(mut g) = pending_snip_slot().lock() {
                    g.take();
                }
                finish_snip_and_restore_overlay(&app, was_overlay_visible).await;
                return Err(format!("抓屏线程异常: {e}"));
            }
        };

        let (placement, mon_w, mon_h, rgba, payload) = match captured {
            Ok(v) => v,
            Err(err) => {
                if let Ok(mut g) = pending_snip_slot().lock() {
                    g.take();
                }
                finish_snip_and_restore_overlay(&app, was_overlay_visible).await;
                return Err(err);
            }
        };

        let store_res = pending_snip_slot()
            .lock()
            .map(|mut guard| {
                *guard = Some(PendingSnipSession {
                    session_id,
                    rgba,
                    monitor_width: mon_w,
                    monitor_height: mon_h,
                    was_overlay_visible,
                    payload,
                });
            })
            .map_err(|_| "截屏状态锁异常".to_string());
        if let Err(err) = store_res {
            finish_snip_and_restore_overlay(&app, was_overlay_visible).await;
            return Err(err);
        }

        let apply_placement = |win: &tauri::WebviewWindow| match placement {
            #[cfg(target_os = "windows")]
            SnipperPlacement::Physical(mx, my, mw, mh) => {
                position_and_size_snipper_physical(win, mx, my, mw, mh);
                let _ = win.set_always_on_top(true);
                let _ = win.show();
                let _ = win.set_focus();
                activate_snipper_foreground(win);
            }
            #[cfg(target_os = "macos")]
            SnipperPlacement::Logical(mx, my, mw, mh) => {
                position_and_elevate_mac_snipper(win, mx, my, mw, mh);
            }
        };

        if let Some(existing) = app.get_webview_window("snipper") {
            let _ = existing.emit("vk-snip-start", ());
            apply_placement(&existing);
        } else {
            let win = match WebviewWindowBuilder::new(
                &app,
                "snipper",
                WebviewUrl::App("snipper.html".into()),
            )
            .title("Voice Kitchen 截屏")
            .decorations(false)
            .resizable(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .shadow(false)
            .visible(false)
            .build()
            {
                Ok(w) => w,
                Err(e) => {
                    cleanup_pending_snip_and_restore(&app, false);
                    return Err(format!("创建截屏覆盖层失败: {e}"));
                }
            };
            apply_placement(&win);
        }
        Ok(())
    }
}

#[tauri::command]
pub fn get_pending_snip_payload() -> Option<InteractiveSnipPayload> {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        pending_snip_slot()
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|s| s.payload.clone()))
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        None
    }
}

#[tauri::command]
pub async fn confirm_interactive_snip(
    app: AppHandle,
    norm_x: f64,
    norm_y: f64,
    norm_w: f64,
    norm_h: f64,
) -> Result<(), String> {
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = (app, norm_x, norm_y, norm_w, norm_h);
        return Err("当前操作系统暂不支持交互式截屏".into());
    }

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        use tauri::{Emitter, Manager};

        if let Some(snipper) = app.get_webview_window("snipper") {
            let _ = snipper.hide();
        }

        let pending_res = {
            pending_snip_slot()
                .lock()
                .map(|mut guard| guard.take())
                .map_err(|_| "截屏状态锁异常".to_string())
        };
        let pending = match pending_res {
            Ok(p) => p,
            Err(err) => {
                finish_snip_and_restore_overlay(&app, true).await;
                return Err(err);
            }
        };

        let Some(state) = pending else {
            finish_snip_and_restore_overlay(&app, true).await;
            return Err("没有进行中的截屏会话".into());
        };

        let was_overlay_visible = state.was_overlay_visible;
        let crop_join =
            tokio::task::spawn_blocking(move || -> Result<CapturedKeyframeResult, String> {
                let mw = state.monitor_width;
                let mh = state.monitor_height;
                let x = ((norm_x.clamp(0.0, 1.0)) * mw as f64).round() as u32;
                let y = ((norm_y.clamp(0.0, 1.0)) * mh as f64).round() as u32;
                let w = ((norm_w.clamp(0.0, 1.0)) * mw as f64).round() as u32;
                let h = ((norm_h.clamp(0.0, 1.0)) * mh as f64).round() as u32;

                let safe_x = x.min(mw.saturating_sub(1));
                let safe_y = y.min(mh.saturating_sub(1));
                let safe_w = w.max(16).min(mw.saturating_sub(safe_x));
                let safe_h = h.max(16).min(mh.saturating_sub(safe_y));

                let cropped =
                    DynamicImage::ImageRgba8(state.rgba).crop_imm(safe_x, safe_y, safe_w, safe_h);
                encode_and_save_keyframe(&state.session_id, cropped)
            })
            .await;

        finish_snip_and_restore_overlay(&app, was_overlay_visible).await;

        let crop_res = match crop_join {
            Ok(res) => res,
            Err(e) => {
                let _ = app.emit("vk-snip-cancelled", ());
                return Err(format!("裁剪截图线程异常: {e}"));
            }
        };

        match crop_res {
            Ok(result) => {
                let _ = app.emit("vk-snip-captured", result);
                Ok(())
            }
            Err(err) => {
                let _ = app.emit("vk-snip-cancelled", ());
                Err(err)
            }
        }
    }
}

#[tauri::command]
pub fn cancel_interactive_snip(app: AppHandle) -> Result<(), String> {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        use tauri::Emitter;
        if !cleanup_pending_snip_and_restore(&app, true) {
            let _ = app.emit("vk-snip-cancelled", ());
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = app;
    }
    Ok(())
}

#[tauri::command]
pub async fn capture_screen_keyframe(
    app: AppHandle,
    session_id: String,
) -> Result<CapturedKeyframeResult, String> {
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = (app, session_id);
        return Err("当前操作系统暂不支持桌面端抓屏分析".into());
    }

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        let was_overlay_visible = hide_windows_for_capture(&app, None).await;

        let sid = session_id.clone();
        let capture_join =
            tokio::task::spawn_blocking(move || -> Result<CapturedKeyframeResult, String> {
                #[cfg(target_os = "windows")]
                let rgba = {
                    let monitor = select_target_monitor()?;
                    let raw = monitor
                        .capture_image()
                        .map_err(|e| format!("捕获屏幕画面失败: {e}"))?;
                    let (w, h) = raw.dimensions();
                    RgbaImage::from_raw(w, h, raw.into_raw())
                        .ok_or_else(|| "转换屏幕像素缓冲区失败".to_string())?
                };

                #[cfg(target_os = "macos")]
                let rgba = {
                    let info = macos_ffi::query_display_and_windows()?;
                    capture_mac_display_rgba(info.mon_x, info.mon_y, info.mon_w, info.mon_h)?
                };

                if rgba.width() == 0 || rgba.height() == 0 {
                    return Err("捕获到的屏幕图像为空".into());
                }
                encode_and_save_keyframe(&sid, DynamicImage::ImageRgba8(rgba))
            })
            .await;

        finish_snip_and_restore_overlay(&app, was_overlay_visible).await;

        match capture_join {
            Ok(res) => res,
            Err(e) => Err(format!("抓屏线程异常: {e}")),
        }
    }
}

fn verify_keyframe_path_in_data_dir(raw_path: &str) -> Result<PathBuf, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("无效的关键帧路径".into());
    }
    let root = fs::canonicalize(data_root_dir()).map_err(|e| format!("数据目录不可访问: {e}"))?;
    let target = fs::canonicalize(PathBuf::from(trimmed))
        .map_err(|e| format!("关键帧文件不存在或不可访问: {e}"))?;
    if !target.starts_with(&root) {
        return Err("安全策略拦截：关键帧路径超出应用数据目录".into());
    }
    Ok(target)
}

#[tauri::command]
pub fn read_keyframe_base64(image_path: String) -> Result<String, String> {
    let path = verify_keyframe_path_in_data_dir(&image_path)?;
    let bytes = fs::read(&path).map_err(|e| format!("读取关键帧截图失败: {e}"))?;
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("jpg")
        .to_ascii_lowercase();
    let mime = if ext == "png" { "image/png" } else { "image/jpeg" };
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(&bytes)))
}

#[tauri::command]
pub fn delete_keyframe_file(image_path: String) -> Result<(), String> {
    let path = match verify_keyframe_path_in_data_dir(&image_path) {
        Ok(p) => p,
        Err(_) => return Ok(()),
    };
    let _ = fs::remove_file(path);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_jpeg_within_size_budget() {
        let rgb = image::RgbImage::from_fn(320, 180, |x, y| {
            image::Rgb([(x % 256) as u8, (y % 256) as u8, ((x + y) % 256) as u8])
        });
        let bytes = encode_jpeg_within_budget(&rgb).expect("jpeg encode should succeed");
        assert!(!bytes.is_empty());
        assert!(bytes.len() <= MAX_JPEG_BYTES);
        assert_eq!(&bytes[0..2], &[0xFF, 0xD8]);
    }

    #[test]
    fn builds_mac_detected_rects_with_fullscreen_fallback_and_filters_tiny_windows() {
        let json = r#"{
            "monX": 0.0,
            "monY": 0.0,
            "monW": 1440.0,
            "monH": 900.0,
            "initialCursorX": 0.25,
            "initialCursorY": 0.5,
            "windows": [
                { "x": 0.1, "y": 0.2, "width": 0.5, "height": 0.4, "title": "Safari · Docs", "windowZ": 0 },
                { "x": 0.0, "y": 0.0, "width": 0.005, "height": 0.005, "title": "Tiny", "windowZ": 1 }
            ]
        }"#;
        let parsed: MacDisplayQueryPayload =
            serde_json::from_str(json).expect("macOS display query JSON should parse");
        assert_eq!(parsed.mon_w, 1440.0);
        assert_eq!(parsed.initial_cursor_x, 0.25);

        let rects = build_mac_detected_rects(parsed.windows, 2560, 1600);
        assert_eq!(rects.len(), 2);
        assert_eq!(rects[0].title, "Safari · Docs");
        assert_eq!(rects[0].pixel_width, 1280);
        assert_eq!(rects[0].pixel_height, 640);
        assert_eq!(rects[0].window_z, 0);
        assert_eq!(rects[1].title, "整个屏幕");
        assert_eq!(rects[1].window_z, u32::MAX);
    }
}
