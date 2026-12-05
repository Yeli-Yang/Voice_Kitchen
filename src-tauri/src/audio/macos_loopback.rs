#[cfg(target_os = "macos")]
pub fn spawn_macos_capture(
    app: tauri::AppHandle,
    mgr: std::sync::Arc<super::AudioCaptureManager>,
    generation: u64,
    capture_mic: bool,
    capture_system: bool,
) -> Result<(), String> {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    fn is_active(mgr: &super::AudioCaptureManager, generation: u64) -> bool {
        mgr.running.load(Ordering::Relaxed) && mgr.generation.load(Ordering::Relaxed) == generation
    }

    fn query_default_input_sig() -> Option<(cpal::Device, cpal::SupportedStreamConfig, super::DeviceSignature)> {
        let host = cpal::default_host();
        let device = host.default_input_device()?;
        let supported = device.default_input_config().ok()?;
        let sig = super::DeviceSignature {
            name: device.name().unwrap_or_else(|_| "默认麦克风".into()),
            sample_rate: supported.sample_rate().0,
            channels: supported.channels(),
        };
        Some((device, supported, sig))
    }

    fn query_loopback_sig() -> Option<(cpal::Device, cpal::SupportedStreamConfig, super::DeviceSignature)> {
        let host = cpal::default_host();
        let device = host.input_devices().ok().and_then(|mut devs| {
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
        })?;
        let supported = device.default_input_config().ok()?;
        let sig = super::DeviceSignature {
            name: device.name().unwrap_or_else(|_| "系统回环设备".into()),
            sample_rate: supported.sample_rate().0,
            channels: supported.channels(),
        };
        Some((device, supported, sig))
    }

    fn query_default_output_name() -> Option<String> {
        let host = cpal::default_host();
        host.default_output_device()?.name().ok()
    }

    // 1. macOS CoreAudio 麦克风采集（支持热插拔与蓝牙耳机切换自动重连）
    if capture_mic {
        let mgr_mic = mgr.clone();
        let app_mic = app.clone();
        std::thread::spawn(move || {
            let mut reconnect_count = 0_u32;
            let mut missing_warned = false;
            while is_active(&mgr_mic, generation) {
                let Some((device, supported, current_sig)) = query_default_input_sig() else {
                    if !missing_warned {
                        missing_warned = true;
                        super::emit_audio_status(&app_mic, "未检测到 macOS 麦克风，等待设备接入后自动恢复…");
                    }
                    std::thread::sleep(Duration::from_millis(500));
                    continue;
                };
                missing_warned = false;

                let stream_errored = Arc::new(AtomicBool::new(false));
                match super::build_input_stream_for_format(
                    &device,
                    supported,
                    mgr_mic.clone(),
                    app_mic.clone(),
                    generation,
                    true,
                    "麦克风",
                    stream_errored.clone(),
                ) {
                    Ok(stream) => {
                        if let Err(e) = stream.play() {
                            super::emit_audio_status(&app_mic, format!("macOS 麦克风启动失败，重试中: {e}"));
                            std::thread::sleep(Duration::from_millis(400));
                            reconnect_count += 1;
                            continue;
                        }
                        if reconnect_count > 0 {
                            super::emit_audio_status(
                                &app_mic,
                                format!("麦克风已无缝切换至 {}（录音未中断）", current_sig.name),
                            );
                        }
                        let mut ticks = 0_u32;
                        while is_active(&mgr_mic, generation) {
                            std::thread::sleep(Duration::from_millis(100));
                            if stream_errored.load(Ordering::SeqCst) {
                                break;
                            }
                            ticks = ticks.wrapping_add(1);
                            if ticks % 10 == 0 {
                                let latest = query_default_input_sig().map(|(_, _, sig)| sig);
                                if super::should_reconnect_device(&current_sig, latest.as_ref(), false) {
                                    super::emit_audio_status(
                                        &app_mic,
                                        "检测到 macOS 默认输入设备切换，正在无缝重连…",
                                    );
                                    break;
                                }
                            }
                        }
                        drop(stream);
                    }
                    Err(e) => {
                        super::emit_audio_status(&app_mic, format!("macOS 麦克风重连等待中: {e}"));
                    }
                }
                if is_active(&mgr_mic, generation) {
                    reconnect_count += 1;
                    std::thread::sleep(Duration::from_millis(250));
                }
            }
        });
    }

    // 2. macOS 系统音频虚拟回环设备检测与断流恢复（BlackHole / Loopback / Soundflower / Aggregate）
    if capture_system {
        let mgr_sys = mgr.clone();
        let app_sys = app.clone();
        std::thread::spawn(move || {
            let mut missing_warned = false;
            let mut reconnect_count = 0_u32;
            while is_active(&mgr_sys, generation) {
                let Some((device, supported, current_sig)) = query_loopback_sig() else {
                    if !missing_warned {
                        missing_warned = true;
                        super::emit_audio_error(
                            &app_sys,
                            "未检测到 macOS 系统音频回环输入设备（如 BlackHole 2ch）。当前已继续录制麦克风；如需同时录电脑播放声，请安装 BlackHole 并在系统音频设置中启用多输出设备。",
                        );
                    }
                    std::thread::sleep(Duration::from_millis(1000));
                    continue;
                };
                missing_warned = false;

                let stream_errored = Arc::new(AtomicBool::new(false));
                match super::build_input_stream_for_format(
                    &device,
                    supported,
                    mgr_sys.clone(),
                    app_sys.clone(),
                    generation,
                    false,
                    "macOS 系统回环",
                    stream_errored.clone(),
                ) {
                    Ok(stream) => {
                        if let Err(e) = stream.play() {
                            super::emit_audio_status(&app_sys, format!("macOS 回环启动失败，重试中: {e}"));
                            std::thread::sleep(Duration::from_millis(500));
                            reconnect_count += 1;
                            continue;
                        }
                        if reconnect_count > 0 {
                            super::emit_audio_status(
                                &app_sys,
                                format!("macOS 系统回环已恢复：{}", current_sig.name),
                            );
                        }
                        let mut last_output_name = query_default_output_name();
                        if let Some(ref name) = last_output_name {
                            mgr_sys.update_echo_gate_for_output_device(
                                &app_sys,
                                name,
                                capture_mic,
                                capture_system,
                            );
                        }
                        let mut ticks = 0_u32;
                        while is_active(&mgr_sys, generation) {
                            std::thread::sleep(Duration::from_millis(100));
                            if stream_errored.load(Ordering::SeqCst) {
                                break;
                            }
                            ticks = ticks.wrapping_add(1);
                            if ticks % 10 == 0 {
                                let latest_out = query_default_output_name();
                                if latest_out != last_output_name {
                                    last_output_name = latest_out;
                                    if let Some(ref name) = last_output_name {
                                        mgr_sys.update_echo_gate_for_output_device(
                                            &app_sys,
                                            name,
                                            capture_mic,
                                            capture_system,
                                        );
                                    }
                                }
                            }
                        }
                        drop(stream);
                    }
                    Err(e) => {
                        super::emit_audio_status(&app_sys, format!("macOS 系统回环重连等待中: {e}"));
                    }
                }
                if is_active(&mgr_sys, generation) {
                    reconnect_count += 1;
                    std::thread::sleep(Duration::from_millis(300));
                }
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
