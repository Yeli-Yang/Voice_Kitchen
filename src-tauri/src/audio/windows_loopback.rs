#[cfg(target_os = "windows")]
pub fn spawn_windows_capture(
    app: tauri::AppHandle,
    mgr: std::sync::Arc<super::AudioCaptureManager>,
    generation: u64,
    capture_mic: bool,
    capture_system: bool,
) -> Result<(), String> {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    // 1. 麦克风线程
    if capture_mic {
        let mgr_mic = mgr.clone();
        let app_mic = app.clone();
        std::thread::spawn(move || {
            let host = cpal::default_host();
            let Some(device) = host.default_input_device() else {
                super::emit_audio_error(&app_mic, "未检测到可用的 Windows 麦克风输入设备");
                return;
            };
            let supported = match device.default_input_config() {
                Ok(c) => c,
                Err(e) => {
                    super::emit_audio_error(&app_mic, format!("读取麦克风配置失败: {e}"));
                    return;
                }
            };
            match super::build_input_stream_for_format(
                &device,
                supported,
                mgr_mic.clone(),
                app_mic.clone(),
                generation,
                true,
                "麦克风",
            ) {
                Ok(s) => {
                    if let Err(e) = s.play() {
                        super::emit_audio_error(&app_mic, format!("启动麦克风采集失败: {e}"));
                        return;
                    }
                    while mgr_mic.running.load(Ordering::Relaxed)
                        && mgr_mic.generation.load(Ordering::Relaxed) == generation
                    {
                        std::thread::sleep(Duration::from_millis(100));
                    }
                }
                Err(e) => super::emit_audio_error(&app_mic, e),
            }
        });
    }

    // 2. Windows WASAPI 系统输出 Loopback 线程
    if capture_system {
        let mgr_sys = mgr.clone();
        let app_sys = app.clone();
        std::thread::spawn(move || {
            let host = cpal::default_host();
            let Some(device) = host.default_output_device() else {
                super::emit_audio_error(&app_sys, "未检测到可用的 Windows 系统播放设备（WASAPI Loopback）");
                return;
            };
            let supported = match device.default_output_config() {
                Ok(c) => c,
                Err(e) => {
                    super::emit_audio_error(&app_sys, format!("读取系统播放设备配置失败: {e}"));
                    return;
                }
            };
            match super::build_input_stream_for_format(
                &device,
                supported,
                mgr_sys.clone(),
                app_sys.clone(),
                generation,
                false,
                "系统 Loopback",
            ) {
                Ok(s) => {
                    if let Err(e) = s.play() {
                        super::emit_audio_error(&app_sys, format!("启动系统 Loopback 失败: {e}"));
                        return;
                    }
                    while mgr_sys.running.load(Ordering::Relaxed)
                        && mgr_sys.generation.load(Ordering::Relaxed) == generation
                    {
                        std::thread::sleep(Duration::from_millis(100));
                    }
                }
                Err(e) => super::emit_audio_error(&app_sys, e),
            }
        });
    }

    Ok(())
}

#[cfg(not(target_os = "windows"))]
pub fn spawn_windows_capture(
    _app: tauri::AppHandle,
    _mgr: std::sync::Arc<super::AudioCaptureManager>,
    _generation: u64,
    _capture_mic: bool,
    _capture_system: bool,
) -> Result<(), String> {
    Ok(())
}
