#[cfg(target_os = "windows")]
pub fn spawn_windows_capture(
    mgr: std::sync::Arc<super::AudioCaptureManager>,
    capture_mic: bool,
    capture_system: bool,
) -> Result<(), String> {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    // 1. 麦克风线程
    if capture_mic {
        let mgr_mic = mgr.clone();
        std::thread::spawn(move || {
            let host = cpal::default_host();
            let Some(device) = host.default_input_device() else {
                return;
            };
            let Ok(supported) = device.default_input_config() else {
                return;
            };
            let rate = supported.sample_rate().0;
            let channels = supported.channels() as usize;
            let mgr_cb = mgr_mic.clone();
            let stream = device.build_input_stream(
                &supported.into(),
                move |data: &[f32], _| {
                    if !mgr_cb.running.load(Ordering::Relaxed)
                        || mgr_cb.paused.load(Ordering::Relaxed)
                    {
                        return;
                    }
                    let resampled = super::resample_to_48k_mono(data, rate, channels);
                    if let Ok(mut guard) = mgr_cb.buffer.lock() {
                        if let Some(buf) = guard.as_mut() {
                            buf.mic_samples.extend_from_slice(&resampled);
                            buf.pending_mic.extend_from_slice(&resampled);
                        }
                    }
                },
                |_err| {},
                None,
            );
            if let Ok(s) = stream {
                let _ = s.play();
                while mgr_mic.running.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        });
    }

    // 2. Windows WASAPI 系统输出 Loopback 线程
    if capture_system {
        let mgr_sys = mgr.clone();
        std::thread::spawn(move || {
            let host = cpal::default_host();
            let Some(device) = host.default_output_device() else {
                return;
            };
            let Ok(supported) = device.default_output_config() else {
                return;
            };
            let rate = supported.sample_rate().0;
            let channels = supported.channels() as usize;
            let mgr_cb = mgr_sys.clone();
            let stream = device.build_input_stream(
                &supported.into(),
                move |data: &[f32], _| {
                    if !mgr_cb.running.load(Ordering::Relaxed)
                        || mgr_cb.paused.load(Ordering::Relaxed)
                    {
                        return;
                    }
                    let resampled = super::resample_to_48k_mono(data, rate, channels);
                    if let Ok(mut guard) = mgr_cb.buffer.lock() {
                        if let Some(buf) = guard.as_mut() {
                            buf.sys_samples.extend_from_slice(&resampled);
                            buf.pending_sys.extend_from_slice(&resampled);
                        }
                    }
                },
                |_err| {},
                None,
            );
            if let Ok(s) = stream {
                let _ = s.play();
                while mgr_sys.running.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        });
    }

    Ok(())
}

#[cfg(not(target_os = "windows"))]
pub fn spawn_windows_capture(
    _mgr: std::sync::Arc<super::AudioCaptureManager>,
    _capture_mic: bool,
    _capture_system: bool,
) -> Result<(), String> {
    Ok(())
}
