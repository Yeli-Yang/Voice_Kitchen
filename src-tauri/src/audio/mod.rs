pub mod macos_loopback;
pub mod windows_loopback;

use crate::storage::sessions_dir;
use crate::AppRuntimeState;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use hound::{SampleFormat, WavSpec, WavWriter};
use serde::Serialize;
use std::fs::{self, File};
use std::io::BufWriter;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ChunkPayload {
    session_id: String,
    mic_base64: String,
    sys_base64: String,
    sample_rate: u32,
    start_ms: u64,
    end_ms: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LevelPayload {
    mic_level: f32,
    sys_level: f32,
    duration_ms: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StopCaptureResult {
    pub wav_path: String,
    pub wav_base64: Option<String>,
    pub duration_ms: u64,
}

pub struct ActiveSessionBuffer {
    pub session_id: String,
    pub mic_samples: Vec<f32>,
    pub sys_samples: Vec<f32>,
    pub pending_mic: Vec<f32>,
    pub pending_sys: Vec<f32>,
    pub started_at: Instant,
    pub paused_accum_ms: u64,
    pub pause_started_at: Option<Instant>,
    pub last_chunk_ms: u64,
}

impl ActiveSessionBuffer {
    fn active_duration_ms(&self, is_paused: bool) -> u64 {
        let total = self.started_at.elapsed().as_millis() as u64;
        let current_pause = if is_paused {
            self.pause_started_at
                .map(|p| p.elapsed().as_millis() as u64)
                .unwrap_or(0)
        } else {
            0
        };
        total.saturating_sub(self.paused_accum_ms.saturating_add(current_pause))
    }
}

pub struct AudioCaptureManager {
    pub running: Arc<AtomicBool>,
    pub paused: Arc<AtomicBool>,
    pub buffer: Arc<Mutex<Option<ActiveSessionBuffer>>>,
}

impl AudioCaptureManager {
    pub fn new() -> Self {
        Self {
            running: Arc::new(AtomicBool::new(false)),
            paused: Arc::new(AtomicBool::new(false)),
            buffer: Arc::new(Mutex::new(None)),
        }
    }
}

pub fn resample_to_48k_mono(samples: &[f32], src_rate: u32, src_channels: usize) -> Vec<f32> {
    if samples.is_empty() || src_channels == 0 {
        return Vec::new();
    }
    let mono_len = samples.len() / src_channels;
    let mut mono = Vec::with_capacity(mono_len);
    for frame in samples.chunks_exact(src_channels) {
        let sum: f32 = frame.iter().copied().sum();
        mono.push(sum / src_channels as f32);
    }
    if src_rate == 48000 {
        return mono;
    }
    let ratio = src_rate as f64 / 48000.0;
    let out_len = ((mono.len() as f64) / ratio).max(1.0) as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let pos = i as f64 * ratio;
        let idx = pos.floor() as usize;
        let next = (idx + 1).min(mono.len() - 1);
        let frac = (pos - idx as f64) as f32;
        out.push(mono[idx] * (1.0 - frac) + mono[next] * frac);
    }
    out
}

fn encode_f32_slice_base64(samples: &[f32]) -> String {
    let mut bytes = Vec::with_capacity(samples.len() * 4);
    for &s in samples {
        bytes.extend_from_slice(&s.to_le_bytes());
    }
    STANDARD.encode(bytes)
}

fn compute_rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum: f32 = samples.iter().map(|v| v * v).sum();
    (sum / samples.len() as f32).sqrt()
}

#[tauri::command]
pub fn start_audio_capture(
    app: AppHandle,
    state: State<AppRuntimeState>,
    session_id: String,
    capture_mic: bool,
    capture_system: bool,
) -> Result<(), String> {
    let mgr = state.audio_manager.clone();
    if mgr.running.load(Ordering::SeqCst) {
        return Err("已有正在进行的录音会话".into());
    }

    {
        let mut guard = mgr.buffer.lock().map_err(|e| e.to_string())?;
        *guard = Some(ActiveSessionBuffer {
            session_id: session_id.clone(),
            mic_samples: Vec::new(),
            sys_samples: Vec::new(),
            pending_mic: Vec::new(),
            pending_sys: Vec::new(),
            started_at: Instant::now(),
            paused_accum_ms: 0,
            pause_started_at: None,
            last_chunk_ms: 0,
        });
    }

    mgr.paused.store(false, Ordering::SeqCst);
    mgr.running.store(true, Ordering::SeqCst);

    #[cfg(target_os = "windows")]
    windows_loopback::spawn_windows_capture(mgr.clone(), capture_mic, capture_system)?;

    #[cfg(target_os = "macos")]
    macos_loopback::spawn_macos_capture(mgr.clone(), capture_mic, capture_system)?;

    // 定期发射电平与 3.5s VAD 切片给前端
    let mgr_tick = mgr.clone();
    std::thread::spawn(move || {
        let mut last_emit = Instant::now();
        while mgr_tick.running.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(120));
            if mgr_tick.paused.load(Ordering::SeqCst) {
                continue;
            }
            let mut maybe_chunk: Option<ChunkPayload> = None;
            let mut maybe_level: Option<LevelPayload> = None;

            if let Ok(mut guard) = mgr_tick.buffer.lock() {
                if let Some(buf) = guard.as_mut() {
                    let duration_ms = buf.active_duration_ms(false);
                    let tail_mic = &buf.pending_mic[buf.pending_mic.len().saturating_sub(2400)..];
                    let tail_sys = &buf.pending_sys[buf.pending_sys.len().saturating_sub(2400)..];
                    maybe_level = Some(LevelPayload {
                        mic_level: (compute_rms(tail_mic) * 5.0).min(1.0),
                        sys_level: (compute_rms(tail_sys) * 5.0).min(1.0),
                        duration_ms,
                    });

                    if last_emit.elapsed() >= Duration::from_millis(3500)
                        && (!buf.pending_mic.is_empty() || !buf.pending_sys.is_empty())
                    {
                        let mic_chunk = std::mem::take(&mut buf.pending_mic);
                        let sys_chunk = std::mem::take(&mut buf.pending_sys);
                        if compute_rms(&mic_chunk) > 0.003 || compute_rms(&sys_chunk) > 0.003 {
                            maybe_chunk = Some(ChunkPayload {
                                session_id: buf.session_id.clone(),
                                mic_base64: encode_f32_slice_base64(&mic_chunk),
                                sys_base64: encode_f32_slice_base64(&sys_chunk),
                                sample_rate: 48000,
                                start_ms: buf.last_chunk_ms,
                                end_ms: duration_ms,
                            });
                        }
                        buf.last_chunk_ms = duration_ms;
                        last_emit = Instant::now();
                    }
                }
            }

            if let Some(lvl) = maybe_level {
                let _ = app.emit("vk-audio-levels", lvl);
            }
            if let Some(chunk) = maybe_chunk {
                let _ = app.emit("vk-audio-chunk", chunk);
            }
        }
    });

    Ok(())
}

#[tauri::command]
pub fn pause_audio_capture(state: State<AppRuntimeState>) {
    let was_paused = state.audio_manager.paused.swap(true, Ordering::SeqCst);
    if !was_paused {
        if let Ok(mut guard) = state.audio_manager.buffer.lock() {
            if let Some(buf) = guard.as_mut() {
                buf.pause_started_at = Some(Instant::now());
            }
        }
    }
}

#[tauri::command]
pub fn resume_audio_capture(state: State<AppRuntimeState>) {
    let was_paused = state.audio_manager.paused.swap(false, Ordering::SeqCst);
    if was_paused {
        if let Ok(mut guard) = state.audio_manager.buffer.lock() {
            if let Some(buf) = guard.as_mut() {
                if let Some(p) = buf.pause_started_at.take() {
                    buf.paused_accum_ms = buf
                        .paused_accum_ms
                        .saturating_add(p.elapsed().as_millis() as u64);
                }
            }
        }
    }
}

#[tauri::command]
pub fn stop_audio_capture(state: State<AppRuntimeState>) -> Result<StopCaptureResult, String> {
    let mgr = state.audio_manager.clone();
    let was_paused = mgr.paused.load(Ordering::SeqCst);
    mgr.running.store(false, Ordering::SeqCst);

    let session_buf = {
        let mut guard = mgr.buffer.lock().map_err(|e| e.to_string())?;
        guard.take()
    }
    .ok_or_else(|| "当前没有活动的录音会话".to_string())?;

    let duration_ms = session_buf.active_duration_ms(was_paused);
    let session_dir = sessions_dir().join(&session_buf.session_id);
    fs::create_dir_all(&session_dir).map_err(|e| e.to_string())?;
    let wav_path = session_dir.join("audio.wav");

    let spec = WavSpec {
        channels: 2,
        sample_rate: 48000,
        bits_per_sample: 16,
        sample_format: SampleFormat::Int,
    };

    {
        let file = File::create(&wav_path).map_err(|e| e.to_string())?;
        let mut writer = WavWriter::new(BufWriter::new(file), spec).map_err(|e| e.to_string())?;
        let total = session_buf
            .mic_samples
            .len()
            .max(session_buf.sys_samples.len())
            .max(480);
        for i in 0..total {
            let l = session_buf
                .mic_samples
                .get(i)
                .copied()
                .unwrap_or(0.0)
                .clamp(-1.0, 1.0);
            let r = session_buf
                .sys_samples
                .get(i)
                .copied()
                .unwrap_or(0.0)
                .clamp(-1.0, 1.0);
            writer
                .write_sample((l * i16::MAX as f32) as i16)
                .map_err(|e| e.to_string())?;
            writer
                .write_sample((r * i16::MAX as f32) as i16)
                .map_err(|e| e.to_string())?;
        }
        writer.finalize().map_err(|e| e.to_string())?;
    }

    let wav_bytes = fs::read(&wav_path).ok();
    let wav_base64 = wav_bytes.as_ref().map(|b| STANDARD.encode(b));

    Ok(StopCaptureResult {
        wav_path: wav_path.to_string_lossy().to_string(),
        wav_base64,
        duration_ms,
    })
}
