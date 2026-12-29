pub mod audio;
pub mod audio_import;
pub mod integrity;
pub mod logger;
pub mod proxy_http;
pub mod screen_capture;
pub mod storage;
pub mod stt_local;
pub mod updater;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, LogicalSize, Manager, Size, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

pub struct AppRuntimeState {
    pub minimize_to_tray: AtomicBool,
    pub main_shown: AtomicBool,
    pub overlay_desired_visible: AtomicBool,
    pub snip_in_progress: AtomicBool,
    pub overlay_lock: tokio::sync::Mutex<()>,
    pub audio_manager: Arc<audio::AudioCaptureManager>,
    pub current_shortcut: std::sync::Mutex<String>,
    pub current_capture_shortcut: std::sync::Mutex<String>,
}

/// 按需懒创建独立透明悬浮窗，避免冷启动瞬间与主窗口并发初始化双 WebView2 触发 Win11 GPU 合成黑屏。
fn ensure_overlay_window(app: &tauri::AppHandle) -> Result<tauri::WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window("overlay") {
        return Ok(existing);
    }
    let win = WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("overlay.html".into()))
        .title("Voice Kitchen 悬浮窗")
        .inner_size(520.0, 96.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .shadow(false)
        .build()
        .map_err(|e| format!("创建悬浮窗失败: {e}"))?;
    screen_capture::configure_overlay_window_platform(&win);
    Ok(win)
}

#[tauri::command]
fn show_main_window(app: tauri::AppHandle, state: tauri::State<AppRuntimeState>) {
    if std::env::args().any(|arg| arg == "--minimized") && !state.main_shown.load(Ordering::Relaxed) {
        return;
    }
    state.main_shown.store(true, Ordering::Relaxed);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

#[tauri::command]
fn minimize_main_window(app: tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.minimize();
    }
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url.trim()).map_err(|e| format!("无效链接: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        _ => return Err("出于安全考虑，仅允许在系统浏览器中打开 HTTP/HTTPS 链接".into()),
    }
    let clean = parsed.to_string();

    #[cfg(target_os = "windows")]
    let status = std::process::Command::new("explorer.exe")
        .arg(&clean)
        .spawn();
    #[cfg(target_os = "macos")]
    let status = std::process::Command::new("open").arg(&clean).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let status = std::process::Command::new("xdg-open").arg(&clean).spawn();

    status.map_err(|e| format!("无法拉起系统浏览器: {e}"))?;
    Ok(())
}

#[tauri::command]
fn set_minimize_to_tray(state: tauri::State<AppRuntimeState>, enabled: bool) {
    state.minimize_to_tray.store(enabled, Ordering::Relaxed);
}

#[tauri::command]
async fn set_overlay_visible(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppRuntimeState>,
    visible: bool,
    expanded: bool,
    height_override: Option<f64>,
) -> Result<(), String> {
    state.overlay_desired_visible.store(visible, Ordering::SeqCst);
    let _guard = state.overlay_lock.lock().await;
    if visible {
        let overlay = ensure_overlay_window(&app)?;
        if !state.overlay_desired_visible.load(Ordering::SeqCst) {
            let _ = overlay.emit("vk-overlay-expanded", false);
            let _ = overlay.hide();
            return Ok(());
        }
        let default_h = if expanded { 360.0 } else { 96.0 };
        let h = height_override.unwrap_or(default_h).clamp(96.0, 640.0);
        let _ = overlay.set_size(Size::Logical(LogicalSize { width: 520.0, height: h }));
        let _ = overlay.set_always_on_top(true);
        screen_capture::configure_overlay_window_platform(&overlay);
        let _ = overlay.emit("vk-overlay-expanded", expanded);
        if state.snip_in_progress.load(Ordering::SeqCst) {
            let _ = overlay.hide();
            return Ok(());
        }
        let _ = overlay.show();
    } else if let Some(overlay) = app.get_webview_window("overlay") {
        let _ = overlay.emit("vk-overlay-expanded", false);
        let _ = overlay.hide();
    }
    Ok(())
}

#[tauri::command]
fn update_capture_shortcut(
    app: tauri::AppHandle,
    state: tauri::State<AppRuntimeState>,
    shortcut: String,
) -> Result<(), String> {
    let gsm = app.global_shortcut();
    let prev_shortcut = state
        .current_capture_shortcut
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();

    let next_trimmed = shortcut.trim().to_string();
    if next_trimmed == prev_shortcut {
        return Ok(());
    }

    if !prev_shortcut.is_empty() {
        let _ = gsm.unregister(prev_shortcut.as_str());
    }

    if next_trimmed.is_empty() {
        if let Ok(mut guard) = state.current_capture_shortcut.lock() {
            *guard = String::new();
        }
        return Ok(());
    }

    let handle = app.clone();
    if let Err(err) = gsm.on_shortcut(next_trimmed.as_str(), move |_app, _shortcut, event| {
        if event.state() == ShortcutState::Pressed {
            let _ = handle.emit("vk-capture-screen-shortcut", ());
        }
    }) {
        if !prev_shortcut.is_empty() {
            let rollback_handle = app.clone();
            let _ = gsm.on_shortcut(prev_shortcut.as_str(), move |_app, _shortcut, event| {
                if event.state() == ShortcutState::Pressed {
                    let _ = rollback_handle.emit("vk-capture-screen-shortcut", ());
                }
            });
        }
        return Err(format!("注册抓屏分析快捷键失败: {err}"));
    }

    if let Ok(mut guard) = state.current_capture_shortcut.lock() {
        *guard = next_trimmed;
    }
    Ok(())
}

#[tauri::command]
fn update_global_shortcut(
    app: tauri::AppHandle,
    state: tauri::State<AppRuntimeState>,
    shortcut: String,
) -> Result<(), String> {
    let gsm = app.global_shortcut();
    let prev_shortcut = state
        .current_shortcut
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();

    let next_trimmed = shortcut.trim().to_string();
    if next_trimmed == prev_shortcut {
        return Ok(());
    }

    if !prev_shortcut.is_empty() {
        let _ = gsm.unregister(prev_shortcut.as_str());
    }

    if next_trimmed.is_empty() {
        if let Ok(mut guard) = state.current_shortcut.lock() {
            *guard = String::new();
        }
        return Ok(());
    }

    let handle = app.clone();
    if let Err(err) = gsm.on_shortcut(next_trimmed.as_str(), move |_app, _shortcut, event| {
        if event.state() == ShortcutState::Pressed {
            let _ = handle.emit("vk-toggle-recording-shortcut", ());
        }
    }) {
        // 注册新快捷键失败时恢复旧快捷键，避免快捷键彻底丢失
        if !prev_shortcut.is_empty() {
            let rollback_handle = app.clone();
            let _ = gsm.on_shortcut(prev_shortcut.as_str(), move |_app, _shortcut, event| {
                if event.state() == ShortcutState::Pressed {
                    let _ = rollback_handle.emit("vk-toggle-recording-shortcut", ());
                }
            });
        }
        return Err(format!("注册全局快捷键失败: {err}"));
    }

    if let Ok(mut guard) = state.current_shortcut.lock() {
        *guard = next_trimmed;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    logger::init(env!("CARGO_PKG_VERSION"));
    let audio_manager = Arc::new(audio::AudioCaptureManager::new());

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            logger::info(
                "app",
                "app.single_instance_focus",
                "Second instance blocked; focusing existing window",
                None,
            );
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(AppRuntimeState {
            minimize_to_tray: AtomicBool::new(true),
            main_shown: AtomicBool::new(false),
            overlay_desired_visible: AtomicBool::new(false),
            snip_in_progress: AtomicBool::new(false),
            overlay_lock: tokio::sync::Mutex::new(()),
            audio_manager,
            current_shortcut: std::sync::Mutex::new("CommandOrControl+Shift+R".to_string()),
            current_capture_shortcut: std::sync::Mutex::new(
                if cfg!(any(target_os = "windows", target_os = "macos")) {
                    "Alt+A".to_string()
                } else {
                    String::new()
                },
            ),
        })
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let toggle_rec = MenuItem::with_id(app, "toggle_rec", "开始 / 停止录音", true, None::<&str>)?;
            let toggle_pill = MenuItem::with_id(app, "toggle_pill", "显示 / 隐藏悬浮窗", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出 Voice Kitchen", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &toggle_rec, &toggle_pill, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Voice Kitchen")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.unminimize();
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "toggle_rec" => {
                        let _ = app.emit("vk-toggle-recording-shortcut", ());
                    }
                    "toggle_pill" => {
                        let app_handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            let state = app_handle.state::<AppRuntimeState>();
                            let _guard = state.overlay_lock.lock().await;
                            let currently_visible = app_handle
                                .get_webview_window("overlay")
                                .and_then(|w| w.is_visible().ok())
                                .unwrap_or(false);
                            let next_visible = !currently_visible;
                            state
                                .overlay_desired_visible
                                .store(next_visible, Ordering::SeqCst);
                            if next_visible {
                                if let Ok(overlay) = ensure_overlay_window(&app_handle) {
                                    if !state.overlay_desired_visible.load(Ordering::SeqCst)
                                        || state.snip_in_progress.load(Ordering::SeqCst)
                                    {
                                        let _ = overlay.emit("vk-overlay-expanded", false);
                                        let _ = overlay.hide();
                                        return;
                                    }
                                    let _ = overlay.set_always_on_top(true);
                                    screen_capture::configure_overlay_window_platform(&overlay);
                                    let _ = overlay.show();
                                }
                            } else if let Some(overlay) = app_handle.get_webview_window("overlay") {
                                let _ = overlay.emit("vk-overlay-expanded", false);
                                let _ = overlay.hide();
                            }
                        });
                    }
                    "quit" => {
                        logger::info("app", "app.tray_quit", "Quit requested from system tray", None);
                        let _ = app
                            .state::<AppRuntimeState>()
                            .audio_manager
                            .finalize_active_capture_sync(None);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(w) = app.get_webview_window("main") {
                            let is_visible = w.is_visible().unwrap_or(false);
                            let is_minimized = w.is_minimized().unwrap_or(false);
                            if is_visible && !is_minimized {
                                let _ = w.hide();
                            } else {
                                let _ = w.unminimize();
                                let _ = w.show();
                                let _ = w.set_focus();
                            }
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            tray_builder.build(app)?;

            // 运行时放行自定义 VOICE_KITCHEN_DATA_DIR 与默认数据目录以支持 asset:// / http://asset.localhost 本地 WAV 回放
            let _ = app
                .asset_protocol_scope()
                .allow_directory(storage::data_root_dir(), true);

            // 自启传参 --minimized 时保持主窗口隐藏驻留系统托盘；
            // 否则等待前端首帧渲染完成后主动调用 show_main_window，并设置 2 秒兜底强制显示避免永久不可见。
            if !std::env::args().any(|arg| arg == "--minimized") {
                let fallback_app = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(2));
                    let state = fallback_app.state::<AppRuntimeState>();
                    if !state.main_shown.swap(true, Ordering::Relaxed) {
                        if let Some(w) = fallback_app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                });
            }

            // 注册默认全局快捷键 CommandOrControl+Shift+R
            let app_handle = app.handle().clone();
            if let Err(err) = app.global_shortcut().on_shortcut(
                "CommandOrControl+Shift+R",
                move |_app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        let _ = app_handle.emit("vk-toggle-recording-shortcut", ());
                    }
                },
            ) {
                if let Ok(mut guard) = app.state::<AppRuntimeState>().current_shortcut.lock() {
                    guard.clear();
                }
                eprintln!("注册默认全局快捷键 CommandOrControl+Shift+R 失败: {err}");
                logger::warn(
                    "shortcut",
                    "shortcut.register_failed",
                    "Failed to register default global shortcut",
                    Some(serde_json::json!({ "shortcut": "CommandOrControl+Shift+R", "error": err.to_string() })),
                );
                let _ = app.emit(
                    "vk-shortcut-error",
                    format!("默认快捷键 CommandOrControl+Shift+R 被占用或注册失败: {err}"),
                );
            }

            // Windows & macOS：注册默认抓屏分析全局快捷键 Alt+A（macOS 为 Option+A；冲突时优雅降级不崩溃）
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            {
                let capture_handle = app.handle().clone();
                if let Err(err) = app.global_shortcut().on_shortcut(
                    "Alt+A",
                    move |_app, _shortcut, event| {
                        if event.state() == ShortcutState::Pressed {
                            let _ = capture_handle.emit("vk-capture-screen-shortcut", ());
                        }
                    },
                ) {
                    if let Ok(mut guard) = app.state::<AppRuntimeState>().current_capture_shortcut.lock() {
                        guard.clear();
                    }
                    logger::warn(
                        "shortcut",
                        "shortcut.capture_register_failed",
                        "Failed to register default screen capture shortcut",
                        Some(serde_json::json!({ "shortcut": "Alt+A", "error": err.to_string() })),
                    );
                    let _ = app.emit(
                        "vk-shortcut-error",
                        format!("抓屏分析快捷键 Alt+A 被其他程序占用，请在设置中修改或点击界面抓屏按钮: {err}"),
                    );
                }
            }

            Ok(())
        })
        .on_window_event(|window, event| match window.label() {
            "main" => {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let state = window.state::<AppRuntimeState>();
                    if state.minimize_to_tray.load(Ordering::Relaxed) {
                        api.prevent_close();
                        let _ = window.hide();
                    } else {
                        let _ = state.audio_manager.finalize_active_capture_sync(None);
                        window.app_handle().exit(0);
                    }
                }
            }
            "snipper" => match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let app_handle = window.app_handle().clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = screen_capture::cleanup_pending_snip_and_restore(&app_handle, true);
                    });
                }
                WindowEvent::Destroyed => {
                    let _ = screen_capture::cleanup_pending_snip_and_restore(
                        window.app_handle(),
                        false,
                    );
                }
                _ => {}
            },
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            open_external_url,
            set_minimize_to_tray,
            show_main_window,
            minimize_main_window,
            set_overlay_visible,
            update_global_shortcut,
            update_capture_shortcut,
            screen_capture::capture_screen_keyframe,
            screen_capture::start_interactive_snip,
            screen_capture::get_pending_snip_payload,
            screen_capture::confirm_interactive_snip,
            screen_capture::cancel_interactive_snip,
            screen_capture::read_keyframe_base64,
            screen_capture::delete_keyframe_file,
            audio::start_audio_capture,
            audio::update_capture_channels,
            audio::pause_audio_capture,
            audio::resume_audio_capture,
            audio::stop_audio_capture,
            storage::get_data_directory,
            storage::get_default_export_directory,
            storage::get_mcp_install_paths,
            storage::list_sessions_from_disk,
            storage::save_session_data,
            storage::read_session_live_queue,
            storage::read_session_summary,
            storage::export_session_wav,
            audio_import::import_audio_file_to_session,
            storage::read_session_wav_chunk_16k_stereo,
            storage::read_session_wav_16k_stereo_base64,
            storage::read_session_wav_16k_base64,
            storage::delete_session_data,
            storage::save_templates_to_disk,
            storage::save_local_stt_command,
            storage::purge_all_local_data,
            stt_local::run_local_stt,
            stt_local::list_local_whisper_models,
            stt_local::get_local_whisper_status,
            stt_local::install_local_whisper,
            stt_local::uninstall_local_whisper,
            proxy_http::proxy_http_request,
            updater::check_github_release_update,
            updater::download_and_install_update,
            logger::write_log_entries,
            logger::get_log_directory,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Voice Kitchen")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                logger::info("app", "app.exit", "Voice Kitchen exiting", None);
                let _ = app_handle
                    .state::<AppRuntimeState>()
                    .audio_manager
                    .finalize_active_capture_sync(None);
                stt_local::shutdown_whisper_server();
            }
        });
}
