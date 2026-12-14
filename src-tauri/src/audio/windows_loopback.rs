#[cfg(target_os = "windows")]
pub fn spawn_windows_capture(
    app: tauri::AppHandle,
    mgr: std::sync::Arc<super::AudioCaptureManager>,
    generation: u64,
    mic_gen: u64,
    sys_gen: u64,
    capture_mic: bool,
    capture_system: bool,
) -> Result<(), String> {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    fn is_mic_active(mgr: &super::AudioCaptureManager, generation: u64, mic_gen: u64) -> bool {
        mgr.running.load(Ordering::Relaxed)
            && mgr.generation.load(Ordering::Relaxed) == generation
            && mgr.capture_mic_enabled.load(Ordering::Relaxed)
            && mgr.mic_generation.load(Ordering::Relaxed) == mic_gen
    }

    fn is_sys_active(mgr: &super::AudioCaptureManager, generation: u64, sys_gen: u64) -> bool {
        mgr.running.load(Ordering::Relaxed)
            && mgr.generation.load(Ordering::Relaxed) == generation
            && mgr.capture_system_enabled.load(Ordering::Relaxed)
            && mgr.sys_generation.load(Ordering::Relaxed) == sys_gen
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

    fn query_default_output_sig() -> Option<(cpal::Device, cpal::SupportedStreamConfig, super::DeviceSignature)> {
        let host = cpal::default_host();
        let device = host.default_output_device()?;
        let supported = device.default_output_config().ok()?;
        let sig = super::DeviceSignature {
            name: device.name().unwrap_or_else(|_| "默认播放设备".into()),
            sample_rate: supported.sample_rate().0,
            channels: supported.channels(),
        };
        Some((device, supported, sig))
    }

    // 1. 麦克风线程（支持热插拔与蓝牙 HFP 切换无感自动重连）
    if capture_mic {
        let mgr_mic = mgr.clone();
        let app_mic = app.clone();
        std::thread::spawn(move || {
            let mut reconnect_count = 0_u32;
            let mut missing_warned = false;
            while is_mic_active(&mgr_mic, generation, mic_gen) {
                let Some((device, supported, current_sig)) = query_default_input_sig() else {
                    if !missing_warned {
                        missing_warned = true;
                        super::emit_audio_status(
                            &app_mic,
                            "未检测到可用麦克风，等待设备接入后自动恢复…",
                        );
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
                            super::emit_audio_status(&app_mic, format!("麦克风启动失败，重试中: {e}"));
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
                        while is_mic_active(&mgr_mic, generation, mic_gen) {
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
                                        "检测到默认麦克风或耳机配置切换，正在无缝重连…",
                                    );
                                    break;
                                }
                            }
                        }
                        drop(stream);
                    }
                    Err(e) => {
                        super::emit_audio_status(&app_mic, format!("麦克风重连等待中: {e}"));
                    }
                }

                if is_mic_active(&mgr_mic, generation, mic_gen) {
                    reconnect_count += 1;
                    std::thread::sleep(Duration::from_millis(250));
                }
            }
        });
    }

    // 2. Windows WASAPI 系统输出 Loopback 线程（支持蓝牙耳机/扬声器切换自动重连）
    if capture_system {
        let mgr_sys = mgr.clone();
        let app_sys = app.clone();
        std::thread::spawn(move || {
            let mut reconnect_count = 0_u32;
            let mut missing_warned = false;
            while is_sys_active(&mgr_sys, generation, sys_gen) {
                let Some((device, supported, current_sig)) = query_default_output_sig() else {
                    if !missing_warned {
                        missing_warned = true;
                        super::emit_audio_status(
                            &app_sys,
                            "未检测到系统播放设备，等待输出设备恢复后自动续录…",
                        );
                    }
                    std::thread::sleep(Duration::from_millis(500));
                    continue;
                };
                missing_warned = false;
                mgr_sys.update_echo_gate_for_output_device(&app_sys, &current_sig.name);

                let stream_errored = Arc::new(AtomicBool::new(false));
                match super::build_input_stream_for_format(
                    &device,
                    supported,
                    mgr_sys.clone(),
                    app_sys.clone(),
                    generation,
                    false,
                    "系统 Loopback",
                    stream_errored.clone(),
                ) {
                    Ok(stream) => {
                        if let Err(e) = stream.play() {
                            super::emit_audio_status(&app_sys, format!("系统内录启动失败，重试中: {e}"));
                            std::thread::sleep(Duration::from_millis(400));
                            reconnect_count += 1;
                            continue;
                        }
                        if reconnect_count > 0 {
                            super::emit_audio_status(
                                &app_sys,
                                format!("系统音频内录已无缝切换至 {}（录音未中断）", current_sig.name),
                            );
                        }

                        let mut ticks = 0_u32;
                        while is_sys_active(&mgr_sys, generation, sys_gen) {
                            std::thread::sleep(Duration::from_millis(100));
                            if stream_errored.load(Ordering::SeqCst) {
                                break;
                            }
                            ticks = ticks.wrapping_add(1);
                            if ticks % 10 == 0 {
                                let latest = query_default_output_sig().map(|(_, _, sig)| sig);
                                if super::should_reconnect_device(&current_sig, latest.as_ref(), false) {
                                    super::emit_audio_status(
                                        &app_sys,
                                        "检测到系统播放设备（耳机/扬声器）切换，正在无缝重连内录…",
                                    );
                                    break;
                                }
                            }
                        }
                        drop(stream);
                    }
                    Err(e) => {
                        super::emit_audio_status(&app_sys, format!("系统内录重连等待中: {e}"));
                    }
                }

                if is_sys_active(&mgr_sys, generation, sys_gen) {
                    reconnect_count += 1;
                    std::thread::sleep(Duration::from_millis(250));
                }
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
    _mic_gen: u64,
    _sys_gen: u64,
    _capture_mic: bool,
    _capture_system: bool,
) -> Result<(), String> {
    Ok(())
}
