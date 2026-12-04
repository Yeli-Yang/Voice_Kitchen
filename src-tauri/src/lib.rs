pub mod audio;
pub mod proxy_http;
pub mod storage;
pub mod stt_local;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, LogicalSize, Manager, Size, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

pub struct AppRuntimeState {
    pub minimize_to_tray: AtomicBool,
    pub audio_manager: Arc<audio::AudioCaptureManager>,
    pub current_shortcut: std::sync::Mutex<String>,
}

#[tauri::command]
fn set_minimize_to_tray(state: tauri::State<AppRuntimeState>, enabled: bool) {
    state.minimize_to_tray.store(enabled, Ordering::Relaxed);
}

#[tauri::command]
fn set_overlay_visible(app: tauri::AppHandle, visible: bool, expanded: bool) -> Result<(), String> {
    if let Some(overlay) = app.get_webview_window("overlay") {
        if visible {
            let (w, h) = if expanded { (420.0, 290.0) } else { (290.0, 64.0) };
            let _ = overlay.set_size(Size::Logical(LogicalSize { width: w, height: h }));
            let _ = overlay.show();
        } else {
            let _ = overlay.hide();
        }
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
    let _ = gsm.unregister_all();
    if shortcut.trim().is_empty() {
        return Ok(());
    }
    let handle = app.clone();
    gsm.on_shortcut(shortcut.as_str(), move |_app, _shortcut, event| {
        if event.state() == ShortcutState::Pressed {
            let _ = handle.emit("vk-toggle-recording-shortcut", ());
        }
    })
    .map_err(|e| format!("注册全局快捷键失败: {e}"))?;

    if let Ok(mut guard) = state.current_shortcut.lock() {
        *guard = shortcut;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let audio_manager = Arc::new(audio::AudioCaptureManager::new());

    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(AppRuntimeState {
            minimize_to_tray: AtomicBool::new(true),
            audio_manager,
            current_shortcut: std::sync::Mutex::new("CommandOrControl+Shift+R".to_string()),
        })
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let toggle_rec = MenuItem::with_id(app, "toggle_rec", "开始 / 停止录音", true, None::<&str>)?;
            let toggle_pill = MenuItem::with_id(app, "toggle_pill", "显示 / 隐藏悬浮窗", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出语音厨房", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &toggle_rec, &toggle_pill, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("语音厨房 · Voice Kitchen")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "toggle_rec" => {
                        let _ = app.emit("vk-toggle-recording-shortcut", ());
                    }
                    "toggle_pill" => {
                        if let Some(overlay) = app.get_webview_window("overlay") {
                            if overlay.is_visible().unwrap_or(false) {
                                let _ = overlay.hide();
                            } else {
                                let _ = overlay.show();
                            }
                        }
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(w) = app.get_webview_window("main") {
                            if w.is_visible().unwrap_or(false) {
                                let _ = w.hide();
                            } else {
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
                eprintln!("注册默认全局快捷键 CommandOrControl+Shift+R 失败: {err}");
                let _ = app.emit(
                    "vk-shortcut-error",
                    format!("默认快捷键 CommandOrControl+Shift+R 被占用或注册失败: {err}"),
                );
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let state = window.state::<AppRuntimeState>();
                    if state.minimize_to_tray.load(Ordering::Relaxed) {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            set_minimize_to_tray,
            set_overlay_visible,
            update_global_shortcut,
            audio::start_audio_capture,
            audio::pause_audio_capture,
            audio::resume_audio_capture,
            audio::stop_audio_capture,
            storage::get_data_directory,
            storage::save_session_data,
            storage::read_session_live_queue,
            storage::read_session_summary,
            storage::export_session_wav,
            storage::read_session_wav_16k_base64,
            storage::delete_session_data,
            storage::save_templates_to_disk,
            storage::save_local_stt_command,
            stt_local::run_local_stt,
            proxy_http::proxy_http_request,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Voice Kitchen");
}
