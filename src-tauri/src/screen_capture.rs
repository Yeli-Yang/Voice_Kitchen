use crate::storage::{data_root_dir, session_dir_checked};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::Serialize;
use std::fs;
use std::path::PathBuf;
use tauri::AppHandle;

const MAX_LONG_EDGE_PX: u32 = 1280;
const MAX_JPEG_BYTES: usize = 300 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedKeyframeResult {
    pub image_path: String,
    pub base64_data_url: String,
    pub width: u32,
    pub height: u32,
    pub size_bytes: usize,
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
fn capture_windows_monitor_jpeg() -> Result<(Vec<u8>, u32, u32), String> {
    use xcap::image::imageops::FilterType;
    use xcap::image::DynamicImage;
    use xcap::Monitor;

    let monitor = if let Some((cx, cy)) = get_cursor_screen_point() {
        Monitor::from_point(cx, cy).ok()
    } else {
        None
    };

    let target_monitor = match monitor {
        Some(m) => m,
        None => {
            let all = Monitor::all().map_err(|e| format!("枚举显示器失败: {e}"))?;
            all.into_iter()
                .find(|m| m.is_primary().unwrap_or(false))
                .or_else(|| Monitor::all().ok().and_then(|v| v.into_iter().next()))
                .ok_or_else(|| "未检测到可用显示器".to_string())?
        }
    };

    let rgba = target_monitor
        .capture_image()
        .map_err(|e| format!("捕获屏幕画面失败: {e}"))?;

    let (orig_w, orig_h) = rgba.dimensions();
    if orig_w == 0 || orig_h == 0 {
        return Err("捕获到的屏幕图像为空".into());
    }

    let dyn_img = DynamicImage::ImageRgba8(rgba);
    let resized = if orig_w > MAX_LONG_EDGE_PX || orig_h > MAX_LONG_EDGE_PX {
        dyn_img.resize(MAX_LONG_EDGE_PX, MAX_LONG_EDGE_PX, FilterType::Triangle)
    } else {
        dyn_img
    };
    let rgb = resized.to_rgb8();
    let (w, h) = rgb.dimensions();
    let jpeg_bytes = encode_jpeg_within_budget(&rgb)?;
    Ok((jpeg_bytes, w, h))
}

#[tauri::command]
pub async fn capture_screen_keyframe(
    app: AppHandle,
    session_id: String,
) -> Result<CapturedKeyframeResult, String> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, session_id);
        return Err("当前抓屏分析 Beta 功能仅支持 Windows 桌面端".into());
    }

    #[cfg(target_os = "windows")]
    {
        use std::time::{Duration, SystemTime, UNIX_EPOCH};
        use tauri::Manager;

        let session_dir = session_dir_checked(&session_id)?;
        let keyframes_dir = session_dir.join("keyframes");
        fs::create_dir_all(&keyframes_dir).map_err(|e| format!("创建关键帧目录失败: {e}"))?;

        // 截屏前瞬间隐藏自身 overlay 悬浮窗，避免把悬浮胶囊截进画面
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

        let capture_res = tokio::task::spawn_blocking(capture_windows_monitor_jpeg)
            .await
            .map_err(|e| format!("抓屏线程异常: {e}"))?;

        // 无论抓屏成功与否，立刻恢复悬浮窗显示（不抢焦点）
        if was_overlay_visible {
            if let Some(ref w) = overlay {
                let _ = w.show();
            }
        }

        let (jpeg_bytes, width, height) = capture_res?;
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
