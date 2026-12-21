use crate::storage::{data_root_dir, session_dir_checked};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::Serialize;
use std::fs;
use std::path::PathBuf;
use tauri::AppHandle;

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

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedWindowRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub title: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveSnipPayload {
    pub session_id: String,
    pub screenshot_data_url: String,
    pub monitor_width: u32,
    pub monitor_height: u32,
    pub rects: Vec<DetectedWindowRect>,
}

#[cfg(target_os = "windows")]
struct PendingSnipSession {
    session_id: String,
    rgba: xcap::image::RgbaImage,
    monitor_width: u32,
    monitor_height: u32,
    was_overlay_visible: bool,
    payload: InteractiveSnipPayload,
}

#[cfg(target_os = "windows")]
static PENDING_SNIP: std::sync::OnceLock<std::sync::Mutex<Option<PendingSnipSession>>> =
    std::sync::OnceLock::new();

#[cfg(target_os = "windows")]
fn pending_snip_slot() -> &'static std::sync::Mutex<Option<PendingSnipSession>> {
    PENDING_SNIP.get_or_init(|| std::sync::Mutex::new(None))
}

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
fn encode_jpeg_within_budget(rgb: &xcap::image::RgbImage) -> Result<Vec<u8>, String> {
    use std::io::Cursor;
    use xcap::image::codecs::jpeg::JpegEncoder;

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

#[cfg(target_os = "windows")]
fn encode_preview_jpeg(rgb: &xcap::image::RgbImage) -> Result<Vec<u8>, String> {
    use std::io::Cursor;
    use xcap::image::codecs::jpeg::JpegEncoder;

    let mut buf = Vec::with_capacity(256 * 1024);
    let mut encoder = JpegEncoder::new_with_quality(Cursor::new(&mut buf), 84);
    encoder
        .encode_image(rgb)
        .map_err(|e| format!("预览图编码失败: {e}"))?;
    Ok(buf)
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
fn enumerate_monitor_window_rects(
    mon_x: i32,
    mon_y: i32,
    mon_w: u32,
    mon_h: u32,
) -> Vec<DetectedWindowRect> {
    let mut rects: Vec<DetectedWindowRect> = Vec::new();
    let mw = mon_w as f64;
    let mh = mon_h as f64;
    let mon_right = mon_x + mon_w as i32;
    let mon_bottom = mon_y + mon_h as i32;

    if let Ok(windows) = xcap::Window::all() {
        for win in windows {
            if win.is_minimized().unwrap_or(true) {
                continue;
            }
            let title = win.title().unwrap_or_default();
            let app_name = win.app_name().unwrap_or_default();
            if title.contains("Vision Kitchen 悬浮窗") || title.contains("Vision Kitchen 截屏") {
                continue;
            }
            let wx = match win.x() {
                Ok(v) => v,
                Err(_) => continue,
            };
            let wy = match win.y() {
                Ok(v) => v,
                Err(_) => continue,
            };
            let ww = match win.width() {
                Ok(v) if v >= 32 => v as i32,
                _ => continue,
            };
            let wh = match win.height() {
                Ok(v) if v >= 32 => v as i32,
                _ => continue,
            };

            let left = wx.max(mon_x);
            let top = wy.max(mon_y);
            let right = (wx + ww).min(mon_right);
            let bottom = (wy + wh).min(mon_bottom);
            let cw = right - left;
            let ch = bottom - top;
            if cw < 32 || ch < 32 {
                continue;
            }
            let label = if !title.trim().is_empty() {
                title.trim().to_string()
            } else if !app_name.trim().is_empty() {
                app_name.trim().to_string()
            } else {
                "窗口".to_string()
            };

            rects.push(DetectedWindowRect {
                x: ((left - mon_x) as f64 / mw).clamp(0.0, 1.0),
                y: ((top - mon_y) as f64 / mh).clamp(0.0, 1.0),
                width: (cw as f64 / mw).clamp(0.0, 1.0),
                height: (ch as f64 / mh).clamp(0.0, 1.0),
                pixel_width: cw as u32,
                pixel_height: ch as u32,
                title: label,
            });
            if rects.len() >= 48 {
                break;
            }
        }
    }

    // 兜底：整块屏幕作为最底层选区
    rects.push(DetectedWindowRect {
        x: 0.0,
        y: 0.0,
        width: 1.0,
        height: 1.0,
        pixel_width: mon_w,
        pixel_height: mon_h,
        title: "整个屏幕".to_string(),
    });
    rects
}

#[cfg(target_os = "windows")]
fn encode_and_save_keyframe(
    session_id: &str,
    dyn_img: xcap::image::DynamicImage,
) -> Result<CapturedKeyframeResult, String> {
    use std::time::{SystemTime, UNIX_EPOCH};
    use xcap::image::imageops::FilterType;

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

#[cfg(target_os = "windows")]
fn overlay_desired_visible(app: &AppHandle) -> bool {
    use std::sync::atomic::Ordering;
    use tauri::Manager;
    app.state::<crate::AppRuntimeState>()
        .overlay_desired_visible
        .load(Ordering::SeqCst)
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

/// 清理进行中的交互式截屏会话、按需隐藏 snipper 覆盖层、恢复之前可见的悬浮窗并广播取消事件。
/// 返回 true 表示确实存在并清理了一个待处理会话。
pub fn cleanup_pending_snip_and_restore(app: &AppHandle, hide_snipper: bool) -> bool {
    #[cfg(target_os = "windows")]
    {
        use tauri::{Emitter, Manager};
        if hide_snipper {
            if let Some(snipper) = app.get_webview_window("snipper") {
                let _ = snipper.hide();
            }
        }
        let pending = pending_snip_slot().lock().ok().and_then(|mut g| g.take());
        if let Some(state) = pending {
            if state.was_overlay_visible && overlay_desired_visible(app) {
                if let Some(overlay) = app.get_webview_window("overlay") {
                    let _ = overlay.show();
                }
            }
            let _ = app.emit("vk-snip-cancelled", ());
            return true;
        }
        false
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, hide_snipper);
        false
    }
}

#[tauri::command]
pub async fn start_interactive_snip(
    app: AppHandle,
    session_id: String,
) -> Result<(), String> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, session_id);
        return Err("交互式框选截屏仅支持 Windows 桌面端".into());
    }

    #[cfg(target_os = "windows")]
    {
        use std::time::Duration;
        use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
        use xcap::image::DynamicImage;

        // 重入保护：若已有进行中的截屏会话，保留原始 was_overlay_visible，避免读到隐藏后的 false
        let existing_was_overlay_visible = pending_snip_slot()
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|s| s.was_overlay_visible));

        let mut hid_existing_snipper = false;
        if let Some(existing_snipper) = app.get_webview_window("snipper") {
            if existing_snipper.is_visible().unwrap_or(false) {
                let _ = existing_snipper.hide();
                hid_existing_snipper = true;
            }
        }

        let overlay = app.get_webview_window("overlay");
        let overlay_is_visible = overlay
            .as_ref()
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(false);
        let was_overlay_visible = existing_was_overlay_visible.unwrap_or(overlay_is_visible);
        if overlay_is_visible {
            if let Some(ref w) = overlay {
                let _ = w.hide();
            }
        }
        if overlay_is_visible || hid_existing_snipper {
            tokio::time::sleep(Duration::from_millis(65)).await;
        }

        let sid_clone = session_id.clone();
        let captured = tokio::task::spawn_blocking(move || -> Result<_, String> {
            let monitor = select_target_monitor()?;
            let mon_x = monitor.x().unwrap_or(0);
            let mon_y = monitor.y().unwrap_or(0);
            let rgba = monitor
                .capture_image()
                .map_err(|e| format!("捕获屏幕画面失败: {e}"))?;
            let (mon_w, mon_h) = rgba.dimensions();
            if mon_w == 0 || mon_h == 0 {
                return Err("捕获到的屏幕图像为空".into());
            }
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
                rects,
            };
            Ok((mon_x, mon_y, mon_w, mon_h, rgba, payload))
        })
        .await
        .map_err(|e| format!("抓屏线程异常: {e}"))?;

        let (mon_x, mon_y, mon_w, mon_h, rgba, payload) = match captured {
            Ok(v) => v,
            Err(err) => {
                if let Ok(mut g) = pending_snip_slot().lock() {
                    g.take();
                }
                if was_overlay_visible && overlay_desired_visible(&app) {
                    if let Some(ref w) = overlay {
                        let _ = w.show();
                    }
                }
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
            if was_overlay_visible && overlay_desired_visible(&app) {
                if let Some(ref w) = overlay {
                    let _ = w.show();
                }
            }
            return Err(err);
        }

        let snipper = if let Some(existing) = app.get_webview_window("snipper") {
            position_and_size_snipper_physical(&existing, mon_x, mon_y, mon_w, mon_h);
            let _ = existing.set_always_on_top(true);
            let _ = existing.emit("vk-snip-start", ());
            let _ = existing.show();
            let _ = existing.set_focus();
            existing
        } else {
            let win = match WebviewWindowBuilder::new(&app, "snipper", WebviewUrl::App("snipper.html".into()))
                .title("Vision Kitchen 截屏")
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
            position_and_size_snipper_physical(&win, mon_x, mon_y, mon_w, mon_h);
            let _ = win.show();
            let _ = win.set_focus();
            win
        };
        let _ = snipper;
        Ok(())
    }
}

#[tauri::command]
pub fn get_pending_snip_payload() -> Option<InteractiveSnipPayload> {
    #[cfg(target_os = "windows")]
    {
        pending_snip_slot()
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|s| s.payload.clone()))
    }
    #[cfg(not(target_os = "windows"))]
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
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, norm_x, norm_y, norm_w, norm_h);
        return Err("仅支持 Windows 桌面端".into());
    }

    #[cfg(target_os = "windows")]
    {
        use tauri::{Emitter, Manager};
        use xcap::image::DynamicImage;

        if let Some(snipper) = app.get_webview_window("snipper") {
            let _ = snipper.hide();
        }

        let pending = pending_snip_slot()
            .lock()
            .map_err(|_| "截屏状态锁异常".to_string())?
            .take();

        let Some(state) = pending else {
            return Err("没有进行中的截屏会话".into());
        };

        let was_overlay_visible = state.was_overlay_visible;
        let crop_res = tokio::task::spawn_blocking(move || -> Result<CapturedKeyframeResult, String> {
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

            let cropped = DynamicImage::ImageRgba8(state.rgba).crop_imm(safe_x, safe_y, safe_w, safe_h);
            encode_and_save_keyframe(&state.session_id, cropped)
        })
        .await
        .map_err(|e| format!("裁剪截图线程异常: {e}"))?;

        if was_overlay_visible && overlay_desired_visible(&app) {
            if let Some(overlay) = app.get_webview_window("overlay") {
                let _ = overlay.show();
            }
        }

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
    #[cfg(target_os = "windows")]
    {
        use tauri::Emitter;
        if !cleanup_pending_snip_and_restore(&app, true) {
            let _ = app.emit("vk-snip-cancelled", ());
        }
    }
    #[cfg(not(target_os = "windows"))]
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
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, session_id);
        return Err("当前抓屏分析仅支持 Windows 桌面端".into());
    }

    #[cfg(target_os = "windows")]
    {
        use std::time::Duration;
        use tauri::Manager;
        use xcap::image::DynamicImage;

        let overlay = app.get_webview_window("overlay");
        let was_overlay_visible = overlay
            .as_ref()
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(false);
        if was_overlay_visible {
            if let Some(ref w) = overlay {
                let _ = w.hide();
            }
            tokio::time::sleep(Duration::from_millis(75)).await;
        }

        let sid = session_id.clone();
        let capture_res = tokio::task::spawn_blocking(move || -> Result<CapturedKeyframeResult, String> {
            let monitor = select_target_monitor()?;
            let rgba = monitor
                .capture_image()
                .map_err(|e| format!("捕获屏幕画面失败: {e}"))?;
            if rgba.width() == 0 || rgba.height() == 0 {
                return Err("捕获到的屏幕图像为空".into());
            }
            encode_and_save_keyframe(&sid, DynamicImage::ImageRgba8(rgba))
        })
        .await
        .map_err(|e| format!("抓屏线程异常: {e}"))?;

        if was_overlay_visible {
            if let Some(ref w) = overlay {
                let _ = w.show();
            }
        }

        capture_res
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
