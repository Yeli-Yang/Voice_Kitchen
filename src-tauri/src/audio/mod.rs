pub mod macos_loopback;
pub mod windows_loopback;

use crate::storage::session_dir_checked;
use crate::AppRuntimeState;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use cpal::traits::DeviceTrait;
use cpal::{Device, SampleFormat as CpalSampleFormat, Stream, SupportedStreamConfig};
use hound::{SampleFormat, WavSpec, WavWriter};
use serde::Serialize;
use std::fs::{self, File};
use std::io::BufWriter;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ChunkPayload {
    session_id: String,
    mic_i16_base64: String,
    sys_i16_base64: String,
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
    pub wav_size_bytes: u64,
    pub duration_ms: u64,
}

pub struct ActiveSessionBuffer {
    pub session_id: String,
    pub wav_path: PathBuf,
    pub wav_writer: WavWriter<BufWriter<File>>,
    pub frames_written: u64,
    pub write_mic: Vec<f32>,
    pub write_sys: Vec<f32>,
    pub pending_mic: Vec<f32>,
    pub pending_sys: Vec<f32>,
    pub last_mic_rms: f32,
    pub last_sys_rms: f32,
    pub capture_mic: bool,
    pub capture_system: bool,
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

    /// 将环形采集队列流式写入磁盘 WAV；当双路速率不均衡超过 200ms 时对短轨道自动补静音帧，避免错位与内存累积
    pub fn flush_audio_frames(&mut self, flush_all: bool) -> Result<(), String> {
        let count = if flush_all {
            self.write_mic.len().max(self.write_sys.len())
        } else if !self.capture_mic {
            self.write_sys.len()
        } else if !self.capture_system {
            self.write_mic.len()
        } else {
            let common = self.write_mic.len().min(self.write_sys.len());
            let max_len = self.write_mic.len().max(self.write_sys.len());
            if max_len > common + 9600 {
                max_len - 4800
            } else {
                common
            }
        };

        if count == 0 {
            return Ok(());
        }

        let mic_take = count.min(self.write_mic.len());
        let sys_take = count.min(self.write_sys.len());
        let mic_slice: Vec<f32> = self.write_mic.drain(..mic_take).collect();
        let sys_slice: Vec<f32> = self.write_sys.drain(..sys_take).collect();

        for i in 0..count {
            let l = mic_slice.get(i).copied().unwrap_or(0.0).clamp(-1.0, 1.0);
            let r = sys_slice.get(i).copied().unwrap_or(0.0).clamp(-1.0, 1.0);
            self.wav_writer
                .write_sample((l * i16::MAX as f32) as i16)
                .map_err(|e| e.to_string())?;
            self.wav_writer
                .write_sample((r * i16::MAX as f32) as i16)
                .map_err(|e| e.to_string())?;
        }
        self.frames_written = self.frames_written.saturating_add(count as u64);
        Ok(())
    }
}

pub struct AudioCaptureManager {
    pub running: Arc<AtomicBool>,
    pub paused: Arc<AtomicBool>,
    pub generation: Arc<AtomicU64>,
    pub buffer: Arc<Mutex<Option<ActiveSessionBuffer>>>,
}

impl AudioCaptureManager {
    pub fn new() -> Self {
        Self {
            running: Arc::new(AtomicBool::new(false)),
            paused: Arc::new(AtomicBool::new(false)),
            generation: Arc::new(AtomicU64::new(0)),
            buffer: Arc::new(Mutex::new(None)),
        }
    }

    pub fn active_session_id(&self) -> Option<String> {
        if !self.running.load(Ordering::Relaxed) {
            return None;
        }
        self.buffer
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|b| b.session_id.clone()))
    }

    /// 原子停止录音：先冲刷尾部未满 3.5s 的最后语音切片（若传入 app），再写入剩余帧并回填 WAV 文件头
    pub fn finalize_active_capture_sync(
        &self,
        app: Option<&AppHandle>,
    ) -> Result<Option<StopCaptureResult>, String> {
        let was_paused = self.paused.load(Ordering::SeqCst);
        self.running.store(false, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);

        let mut session_buf = {
            let mut guard = self.buffer.lock().map_err(|e| e.to_string())?;
            guard.take()
        };

        let Some(ref mut buf) = session_buf else {
            return Ok(None);
        };

        let duration_ms = buf.active_duration_ms(was_paused);

        if let Some(app_handle) = app {
            if !buf.pending_mic.is_empty() || !buf.pending_sys.is_empty() {
                let mic_chunk = std::mem::take(&mut buf.pending_mic);
                let sys_chunk = std::mem::take(&mut buf.pending_sys);
                if compute_rms(&mic_chunk) > 0.002 || compute_rms(&sys_chunk) > 0.002 {
                    let payload = ChunkPayload {
                        session_id: buf.session_id.clone(),
                        mic_i16_base64: encode_48k_to_16k_i16_base64(&mic_chunk),
                        sys_i16_base64: encode_48k_to_16k_i16_base64(&sys_chunk),
                        sample_rate: 16000,
                        start_ms: buf.last_chunk_ms,
                        end_ms: duration_ms,
                    };
                    let _ = app_handle.emit("vk-audio-chunk", payload);
                }
            }
        }

        buf.flush_audio_frames(true)?;
        if buf.frames_written == 0 {
            for _ in 0..480 {
                buf.wav_writer.write_sample(0_i16).map_err(|e| e.to_string())?;
                buf.wav_writer.write_sample(0_i16).map_err(|e| e.to_string())?;
            }
        }
        let session_buf = session_buf.unwrap();
        let wav_path = session_buf.wav_path;
        session_buf.wav_writer.finalize().map_err(|e| e.to_string())?;
        let wav_size_bytes = fs::metadata(&wav_path).map(|m| m.len()).unwrap_or(0);

        Ok(Some(StopCaptureResult {
            wav_path: wav_path.to_string_lossy().to_string(),
            wav_size_bytes,
            duration_ms,
        }))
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
    if src_rate == 48000 || mono.is_empty() {
        return mono;
    }
    let ratio = src_rate as f64 / 48000.0;
    let out_len = ((mono.len() as f64) / ratio).max(1.0) as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let pos = i as f64 * ratio;
        let idx = (pos.floor() as usize).min(mono.len() - 1);
        let next = (idx + 1).min(mono.len() - 1);
        let frac = (pos - idx as f64) as f32;
        out.push(mono[idx] * (1.0 - frac) + mono[next] * frac);
    }
    out
}

pub fn push_captured_samples(
    mgr: &Arc<AudioCaptureManager>,
    generation: u64,
    is_mic: bool,
    resampled: &[f32],
) {
    if !mgr.running.load(Ordering::Relaxed)
        || mgr.paused.load(Ordering::Relaxed)
        || mgr.generation.load(Ordering::Relaxed) != generation
        || resampled.is_empty()
    {
        return;
    }
    if let Ok(mut guard) = mgr.buffer.lock() {
        if let Some(buf) = guard.as_mut() {
            if is_mic {
                buf.write_mic.extend_from_slice(resampled);
                buf.pending_mic.extend_from_slice(resampled);
            } else {
                buf.write_sys.extend_from_slice(resampled);
                buf.pending_sys.extend_from_slice(resampled);
            }
        }
    }
}

pub fn emit_audio_error(app: &AppHandle, message: impl Into<String>) {
    let _ = app.emit("vk-audio-error", message.into());
}

pub fn build_input_stream_for_format(
    device: &Device,
    supported: SupportedStreamConfig,
    mgr: Arc<AudioCaptureManager>,
    app: AppHandle,
    generation: u64,
    is_mic: bool,
    channel_label: &'static str,
) -> Result<Stream, String> {
    let rate = supported.sample_rate().0;
    let channels = supported.channels() as usize;
    let fmt = supported.sample_format();
    let cfg: cpal::StreamConfig = supported.into();

    let app_err = app.clone();
    let err_cb = move |err: cpal::StreamError| {
        emit_audio_error(&app_err, format!("{channel_label}音频流异常中断: {err}"));
    };

    let stream = match fmt {
        CpalSampleFormat::F32 => {
            let mgr_cb = mgr.clone();
            device.build_input_stream(
                &cfg,
                move |data: &[f32], _| {
                    let resampled = resample_to_48k_mono(data, rate, channels);
                    push_captured_samples(&mgr_cb, generation, is_mic, &resampled);
                },
                err_cb,
                None,
            )
        }
        CpalSampleFormat::I16 => {
            let mgr_cb = mgr.clone();
            device.build_input_stream(
                &cfg,
                move |data: &[i16], _| {
                    let floats: Vec<f32> = data
                        .iter()
                        .map(|&s| s as f32 / i16::MAX as f32)
                        .collect();
                    let resampled = resample_to_48k_mono(&floats, rate, channels);
                    push_captured_samples(&mgr_cb, generation, is_mic, &resampled);
                },
                err_cb,
                None,
            )
        }
        CpalSampleFormat::U16 => {
            let mgr_cb = mgr.clone();
            device.build_input_stream(
                &cfg,
                move |data: &[u16], _| {
                    let floats: Vec<f32> = data
                        .iter()
                        .map(|&s| (s as f32 / u16::MAX as f32) * 2.0 - 1.0)
                        .collect();
                    let resampled = resample_to_48k_mono(&floats, rate, channels);
                    push_captured_samples(&mgr_cb, generation, is_mic, &resampled);
                },
                err_cb,
                None,
            )
        }
        other => {
            return Err(format!("{channel_label}采样格式不受支持: {other:?}"));
        }
    };

    stream.map_err(|e| format!("创建{channel_label}采集流失败: {e}"))
}

/// 在 Rust 侧使用 3:1 盒式滤波抗混叠降采样至 16kHz Int16 并 base64 编码，减少约 12x IPC 载荷
fn encode_48k_to_16k_i16_base64(samples_48k: &[f32]) -> String {
    if samples_48k.is_empty() {
        return String::new();
    }
    let out_len = (samples_48k.len() / 3).max(1);
    let mut bytes = Vec::with_capacity(out_len * 2);
    for chunk in samples_48k.chunks(3) {
        let avg = chunk.iter().copied().sum::<f32>() / chunk.len() as f32;
        let clamped = (avg.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
        bytes.extend_from_slice(&clamped.to_le_bytes());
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

    let session_dir = session_dir_checked(&session_id)?;
    fs::create_dir_all(&session_dir).map_err(|e| e.to_string())?;
    let wav_path = session_dir.join("audio.wav");
    let spec = WavSpec {
        channels: 2,
        sample_rate: 48000,
        bits_per_sample: 16,
        sample_format: SampleFormat::Int,
    };
    let file = File::create(&wav_path).map_err(|e| format!("创建录音文件失败: {e}"))?;
    let wav_writer =
        WavWriter::new(BufWriter::new(file), spec).map_err(|e| format!("初始化 WAV 写入器失败: {e}"))?;

    let my_gen = mgr.generation.fetch_add(1, Ordering::SeqCst) + 1;

    {
        let mut guard = mgr.buffer.lock().map_err(|e| e.to_string())?;
        *guard = Some(ActiveSessionBuffer {
            session_id: session_id.clone(),
            wav_path,
            wav_writer,
            frames_written: 0,
            write_mic: Vec::new(),
            write_sys: Vec::new(),
            pending_mic: Vec::new(),
            pending_sys: Vec::new(),
            last_mic_rms: 0.0,
            last_sys_rms: 0.0,
            capture_mic,
            capture_system,
            started_at: Instant::now(),
            paused_accum_ms: 0,
            pause_started_at: None,
            last_chunk_ms: 0,
        });
    }

    mgr.paused.store(false, Ordering::SeqCst);
    mgr.running.store(true, Ordering::SeqCst);

    #[cfg(target_os = "windows")]
    if let Err(e) = windows_loopback::spawn_windows_capture(
        app.clone(),
        mgr.clone(),
        my_gen,
        capture_mic,
        capture_system,
    ) {
        mgr.running.store(false, Ordering::SeqCst);
        if let Ok(mut guard) = mgr.buffer.lock() {
            *guard = None;
        }
        return Err(e);
    }

    #[cfg(target_os = "macos")]
    if let Err(e) = macos_loopback::spawn_macos_capture(
        app.clone(),
        mgr.clone(),
        my_gen,
        capture_mic,
        capture_system,
    ) {
        mgr.running.store(false, Ordering::SeqCst);
        if let Ok(mut guard) = mgr.buffer.lock() {
            *guard = None;
        }
        return Err(e);
    }

    // 定期流式落盘 WAV、刷新文件头、发射电平与 16kHz Int16 语音切片给前端
    let mgr_tick = mgr.clone();
    std::thread::spawn(move || {
        let mut last_emit = Instant::now();
        let mut last_header_flush = Instant::now();
        while mgr_tick.running.load(Ordering::SeqCst)
            && mgr_tick.generation.load(Ordering::SeqCst) == my_gen
        {
            std::thread::sleep(Duration::from_millis(120));
            if mgr_tick.paused.load(Ordering::SeqCst) {
                continue;
            }

            let mut maybe_level: Option<LevelPayload> = None;
            let mut raw_chunk: Option<(String, Vec<f32>, Vec<f32>, u64, u64)> = None;
            let mut flush_err: Option<String> = None;

            if let Ok(mut guard) = mgr_tick.buffer.lock() {
                if let Some(buf) = guard.as_mut() {
                    if let Err(e) = buf.flush_audio_frames(false) {
                        flush_err = Some(e);
                    }
                    // 每 2.5s 刷新一次 WAV 文件头，防止托盘退出/崩溃导致长度字段为 0
                    if last_header_flush.elapsed() >= Duration::from_millis(2500) {
                        let _ = buf.wav_writer.flush();
                        last_header_flush = Instant::now();
                    }

                    let duration_ms = buf.active_duration_ms(false);
                    if !buf.pending_mic.is_empty() {
                        let tail_mic = &buf.pending_mic[buf.pending_mic.len().saturating_sub(2400)..];
                        buf.last_mic_rms = (compute_rms(tail_mic) * 5.0).min(1.0);
                    } else {
                        buf.last_mic_rms *= 0.65;
                    }
                    if !buf.pending_sys.is_empty() {
                        let tail_sys = &buf.pending_sys[buf.pending_sys.len().saturating_sub(2400)..];
                        buf.last_sys_rms = (compute_rms(tail_sys) * 5.0).min(1.0);
                    } else {
                        buf.last_sys_rms *= 0.65;
                    }

                    maybe_level = Some(LevelPayload {
                        mic_level: buf.last_mic_rms,
                        sys_level: buf.last_sys_rms,
                        duration_ms,
                    });

                    if last_emit.elapsed() >= Duration::from_millis(3500)
                        && (!buf.pending_mic.is_empty() || !buf.pending_sys.is_empty())
                    {
                        let mic_chunk = std::mem::take(&mut buf.pending_mic);
                        let sys_chunk = std::mem::take(&mut buf.pending_sys);
                        let start_ms = buf.last_chunk_ms;
                        buf.last_chunk_ms = duration_ms;
                        last_emit = Instant::now();
                        raw_chunk = Some((
                            buf.session_id.clone(),
                            mic_chunk,
                            sys_chunk,
                            start_ms,
                            duration_ms,
                        ));
                    }
                }
            }

            if let Some(err) = flush_err {
                emit_audio_error(&app, format!("写入磁盘音频失败: {err}"));
            }
            if let Some(lvl) = maybe_level {
                let _ = app.emit("vk-audio-levels", lvl);
            }
            if let Some((sid, mic_chunk, sys_chunk, start_ms, end_ms)) = raw_chunk {
                if compute_rms(&mic_chunk) > 0.002 || compute_rms(&sys_chunk) > 0.002 {
                    let payload = ChunkPayload {
                        session_id: sid,
                        mic_i16_base64: encode_48k_to_16k_i16_base64(&mic_chunk),
                        sys_i16_base64: encode_48k_to_16k_i16_base64(&sys_chunk),
                        sample_rate: 16000,
                        start_ms,
                        end_ms,
                    };
                    let _ = app.emit("vk-audio-chunk", payload);
                }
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
pub async fn stop_audio_capture(
    app: AppHandle,
    state: State<'_, AppRuntimeState>,
) -> Result<StopCaptureResult, String> {
    let mgr = state.audio_manager.clone();
    tokio::task::spawn_blocking(move || {
        mgr.finalize_active_capture_sync(Some(&app))?
            .ok_or_else(|| "当前没有活动的录音会话".to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
