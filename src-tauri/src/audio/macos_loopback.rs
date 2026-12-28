#[cfg(target_os = "macos")]
pub fn spawn_macos_capture(
    app: tauri::AppHandle,
    mgr: std::sync::Arc<super::AudioCaptureManager>,
    generation: u64,
    mic_gen: u64,
    sys_gen: u64,
    capture_mic: bool,
    capture_system: bool,
) -> Result<(), String> {
    use super::resampler::StatefulResampler;
    use super::ring_buffer::AudioRingBuffer;
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    fn now_ms_u64() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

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

    fn query_default_output_name() -> Option<String> {
        let host = cpal::default_host();
        host.default_output_device()?.name().ok()
    }

    #[repr(C)]
    struct VkMacProcessTap {
        _private: [u8; 0],
    }

    struct TapCallbackCtx {
        ring: Arc<AudioRingBuffer>,
        sample_rate: Arc<AtomicU32>,
        last_callback_ms: Arc<AtomicU64>,
    }

    // Core Audio 实时 HAL 回调：严禁堆分配、严禁阻塞互斥锁，仅向无锁环形缓冲写入原始单声道 PCM
    extern "C" fn on_tap_audio(
        ctx: *mut std::ffi::c_void,
        mono_samples: *const f32,
        count: usize,
        sample_rate: u32,
    ) {
        if ctx.is_null() || mono_samples.is_null() || count == 0 {
            return;
        }
        let state = unsafe { &*(ctx as *const TapCallbackCtx) };
        let slice = unsafe { std::slice::from_raw_parts(mono_samples, count) };
        state
            .sample_rate
            .store(sample_rate.max(8000), Ordering::Relaxed);
        state.last_callback_ms.store(now_ms_u64(), Ordering::Relaxed);
        let _ = state.ring.push_slice(slice);
    }

    extern "C" {
        fn vk_macos_tap_start(
            callback: extern "C" fn(*mut std::ffi::c_void, *const f32, usize, u32),
            ctx: *mut std::ffi::c_void,
            err_buf: *mut std::os::raw::c_char,
            err_buf_len: usize,
        ) -> *mut VkMacProcessTap;
        fn vk_macos_tap_take_format_changed(tap: *mut VkMacProcessTap) -> u32;
        fn vk_macos_tap_stop(tap: *mut VkMacProcessTap);
    }

    // 1. macOS CoreAudio 麦克风采集（支持热插拔与蓝牙耳机切换自动重连）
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
                if is_mic_active(&mgr_mic, generation, mic_gen) {
                    reconnect_count += 1;
                    std::thread::sleep(Duration::from_millis(250));
                }
            }
        });
    }

    // 2. macOS 14.2+ 原生 Core Audio Process Tap 系统内录（零虚拟声卡、免录屏权限、保留系统音量键）
    if capture_system {
        let mgr_sys = mgr.clone();
        let app_sys = app.clone();
        std::thread::spawn(move || {
            let mut err_warned = false;
            let mut reconnect_count = 0_u32;
            while is_sys_active(&mgr_sys, generation, sys_gen) {
                let tap_ring = Arc::new(AudioRingBuffer::with_capacity_pow2(131_072));
                let tap_rate = Arc::new(AtomicU32::new(48_000));
                let last_cb_ms = Arc::new(AtomicU64::new(0));
                let ctx_box = Box::new(TapCallbackCtx {
                    ring: tap_ring.clone(),
                    sample_rate: tap_rate.clone(),
                    last_callback_ms: last_cb_ms.clone(),
                });
                let ctx_ptr = Box::into_raw(ctx_box);
                let mut err_buf = [0 as std::os::raw::c_char; 512];

                let tap_ptr = unsafe {
                    vk_macos_tap_start(
                        on_tap_audio,
                        ctx_ptr as *mut std::ffi::c_void,
                        err_buf.as_mut_ptr(),
                        err_buf.len(),
                    )
                };

                if tap_ptr.is_null() {
                    unsafe {
                        let _ = Box::from_raw(ctx_ptr);
                    }
                    let err_msg = unsafe {
                        std::ffi::CStr::from_ptr(err_buf.as_ptr())
                            .to_string_lossy()
                            .into_owned()
                    };
                    if !err_warned {
                        err_warned = true;
                        super::emit_audio_error(
                            &app_sys,
                            if err_msg.trim().is_empty() {
                                "启动 macOS 14.2+ 系统音频采集失败，请在「系统设置 → 隐私与安全性」授权 Voice Kitchen 录制系统音频。".to_string()
                            } else {
                                err_msg
                            },
                        );
                    }
                    std::thread::sleep(Duration::from_millis(1200));
                    continue;
                }

                err_warned = false;
                if reconnect_count > 0 {
                    super::emit_audio_status(&app_sys, "macOS 原生系统音频内录已恢复");
                }

                let mut last_output_name = query_default_output_name();
                if let Some(ref name) = last_output_name {
                    mgr_sys.update_echo_gate_for_output_device(&app_sys, name);
                }

                let mut resampler = StatefulResampler::new(48_000, super::RECORDING_SAMPLE_RATE);
                let mut raw_buf = Vec::with_capacity(4096);
                let mut resampled_buf = Vec::with_capacity(2048);
                let mut ticks = 0_u32;

                while is_sys_active(&mgr_sys, generation, sys_gen) {
                    std::thread::sleep(Duration::from_millis(25));
                    raw_buf.clear();
                    if tap_ring.drain_into(&mut raw_buf) > 0 {
                        let cur_rate = tap_rate.load(Ordering::Relaxed).max(8000);
                        if resampler.src_rate() != cur_rate {
                            resampler = StatefulResampler::new(cur_rate, super::RECORDING_SAMPLE_RATE);
                        }
                        resampled_buf.clear();
                        resampler.process(&raw_buf, &mut resampled_buf);
                        super::push_captured_samples(&mgr_sys, generation, false, &resampled_buf);
                    }

                    ticks = ticks.wrapping_add(1);
                    if ticks % 40 == 0 {
                        let latest_out = query_default_output_name();
                        if latest_out != last_output_name {
                            last_output_name = latest_out;
                            if let Some(ref name) = last_output_name {
                                mgr_sys.update_echo_gate_for_output_device(&app_sys, name);
                            }
                            super::emit_audio_status(
                                &app_sys,
                                "检测到 macOS 默认输出设备切换，正在平滑重建系统音频内录…",
                            );
                            break;
                        }
                        let fmt_changed = unsafe { vk_macos_tap_take_format_changed(tap_ptr) };
                        if fmt_changed != 0 {
                            super::emit_audio_status(
                                &app_sys,
                                "检测到 macOS 系统音频采样率变更，正在重建内录流…",
                            );
                            break;
                        }
                        let last_seen = last_cb_ms.load(Ordering::Relaxed);
                        if last_seen > 0 && now_ms_u64().saturating_sub(last_seen) > 3000 {
                            super::emit_audio_status(
                                &app_sys,
                                "检测到 macOS 系统音频内录流中断，正在自动重连…",
                            );
                            break;
                        }
                    }
                }

                unsafe {
                    vk_macos_tap_stop(tap_ptr);
                    let _ = Box::from_raw(ctx_ptr);
                }

                if is_sys_active(&mgr_sys, generation, sys_gen) {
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
    _mic_gen: u64,
    _sys_gen: u64,
    _capture_mic: bool,
    _capture_system: bool,
) -> Result<(), String> {
    Ok(())
}
