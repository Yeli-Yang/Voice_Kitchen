#[cfg(target_os = "macos")]
pub fn spawn_macos_capture(
    app: tauri::AppHandle,
    mgr: std::sync::Arc<super::AudioCaptureManager>,
    generation: u64,
    capture_mic: bool,
    capture_system: bool,
) -> Result<(), String> {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    // 1. macOS CoreAudio 麦克风采集
    if capture_mic {
        let mgr_mic = mgr.clone();
        let app_mic = app.clone();
        std::thread::spawn(move || {
            let host = cpal::default_host();
            let Some(device) = host.default_input_device() else {
                super::emit_audio_error(&app_mic, "未检测到可用的 macOS 麦克风设备");
                return;
            };
            let supported = match device.default_input_config() {
                Ok(c) => c,
                Err(e) => {
                    super::emit_audio_error(&app_mic, format!("读取 macOS 麦克风配置失败: {e}"));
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
                        super::emit_audio_error(&app_mic, format!("启动 macOS 麦克风采集失败: {e}"));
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

    // 2. macOS 系统音频虚拟回环设备检测（BlackHole / Loopback / Soundflower / Aggregate）
    if capture_system {
        let mgr_sys = mgr.clone();
        let app_sys = app.clone();
        std::thread::spawn(move || {
            let host = cpal::default_host();
            let loopback_device = host.input_devices().ok().and_then(|mut devs| {
                devs.find(|d| {
                    d.name()
                        .map(|n| {
                            let lower = n.to_lowercase();
                            lower.contains("blackhole")
                                || lower.contains("loopback")
                                || lower.contains("soundflower")
                                || lower.contains("aggregate")
                                || lower.contains("screencapture")
                                || lower.contains("voicekitchen")
                        })
                        .unwrap_or(false)
                })
            });

            let Some(device) = loopback_device else {
                super::emit_audio_error(
                    &app_sys,
                    "未检测到 macOS 系统音频回环输入设备（如 BlackHole 2ch）。当前已继续录制麦克风；如需同时录电脑播放声，请安装 BlackHole 并在系统音频设置中启用多输出设备。",
                );
                return;
            };

            let supported = match device.default_input_config() {
                Ok(c) => c,
                Err(e) => {
                    super::emit_audio_error(&app_sys, format!("读取 macOS 回环设备配置失败: {e}"));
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
                "macOS 系统回环",
            ) {
                Ok(s) => {
                    if let Err(e) = s.play() {
                        super::emit_audio_error(&app_sys, format!("启动 macOS 回环采集失败: {e}"));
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

#[cfg(not(target_os = "macos"))]
pub fn spawn_macos_capture(
    _app: tauri::AppHandle,
    _mgr: std::sync::Arc<super::AudioCaptureManager>,
    _generation: u64,
    _capture_mic: bool,
    _capture_system: bool,
) -> Result<(), String> {
    Ok(())
}
