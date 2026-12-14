pub mod macos_loopback;
pub mod vad;
pub mod windows_loopback;

use crate::storage::{atomic_write_bytes, data_root_dir, session_dir_checked};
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
use vad::{DualChannelVad, VadChannel, VadEmittedChunk};

pub const RECORDING_SAMPLE_RATE: u32 = 16000;
/// 标准 32-bit RIFF WAV 数据区安全上限（3.95 GB，约 17.1 小时 16kHz 立体声 16-bit PCM），留出充足头部与对齐余量防溢出
pub const MAX_WAV_DATA_BYTES: u64 = 3_950_000_000;
pub const MAX_WAV_FRAMES_16K: u64 = MAX_WAV_DATA_BYTES / 4;

fn write_active_recording_marker(session_id: &str) {
    let started_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let payload = serde_json::json!({
        "sessionId": session_id,
        "pid": std::process::id(),
        "startedAt": started_at
    });
    if let Ok(text) = serde_json::to_string(&payload) {
        let _ = atomic_write_bytes(&data_root_dir().join("active_recording.json"), text.as_bytes());
    }
}

fn clear_active_recording_marker() {
    let _ = fs::remove_file(data_root_dir().join("active_recording.json"));
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkPayload {
    pub session_id: String,
    pub channel: String,
    pub mic_i16_base64: String,
    pub sys_i16_base64: String,
    pub sample_rate: u32,
    pub start_ms: u64,
    pub end_ms: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LevelPayload {
    mic_level: f32,
    sys_level: f32,
    duration_ms: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PcmFramePayload {
    session_id: String,
    mic_i16_base64: String,
    sys_i16_base64: String,
    timestamp_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceSignature {
    pub name: String,
    pub sample_rate: u32,
    pub channels: u16,
}

pub fn should_reconnect_device(
    current: &DeviceSignature,
    latest: Option<&DeviceSignature>,
    stream_errored: bool,
) -> bool {
    if stream_errored {
        return true;
    }
    match latest {
        Some(sig) => sig != current,
        None => false,
    }
}

pub fn is_headphone_device_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    const KEYWORDS: &[&str] = &[
        "headphone",
        "headset",
        "earphone",
        "earbud",
        "earpod",
        "airpod",
        "freebuds",
        "buds",
        "beats",
        "wh-1000",
        "wf-1000",
        "qc35",
        "qc45",
        "quietcomfort",
        "hands-free",
        "sennheiser",
        "jabra",
        "shokz",
        "aftershokz",
        "耳机",
        "耳麦",
        "头戴",
        "入耳",
    ];
    KEYWORDS.iter().any(|kw| lower.contains(kw))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StopCaptureResult {
    pub wav_path: String,
    pub wav_size_bytes: u64,
    pub duration_ms: u64,
    pub trailing_chunks: Vec<ChunkPayload>,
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
    pub vad: DualChannelVad,
    pub started_at: Instant,
    pub paused_accum_ms: u64,
    pub pause_started_at: Option<Instant>,
    pub last_chunk_ms: u64,
    pub limit_reached: bool,
    pub mic_frames_seen: u64,
    pub sys_frames_seen: u64,
    pub stream_pcm_enabled: bool,
    pub stream_accum_mic: Vec<f32>,
    pub stream_accum_sys: Vec<f32>,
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

    /// 将 16kHz 环形采集队列流式写入磁盘 WAV；当双路速率不均衡超过 200ms 时对短轨道自动补静音帧，避免错位与内存累积。
    /// 返回 `Ok(true)` 表示已安全触达标准 WAV 4GB 格式上限并截断写入，`Ok(false)` 为正常写入，`Err(e)` 为磁盘 I/O 失败。
    pub fn flush_audio_frames(&mut self, flush_all: bool) -> Result<bool, String> {
        let mut count = if flush_all {
            self.write_mic.len().max(self.write_sys.len())
        } else if !self.capture_mic || (self.mic_frames_seen == 0 && self.write_sys.len() > 16000) {
            self.write_sys.len()
        } else if !self.capture_system || (self.sys_frames_seen == 0 && self.write_mic.len() > 16000) {
            self.write_mic.len()
        } else {
            let common = self.write_mic.len().min(self.write_sys.len());
            let max_len = self.write_mic.len().max(self.write_sys.len());
            if max_len > common + 3200 {
                max_len - 1600
            } else {
                common
            }
        };

        if count == 0 {
            return Ok(false);
        }

        let remaining_capacity = MAX_WAV_FRAMES_16K.saturating_sub(self.frames_written);
        let mut hit_wav_limit = false;
        if remaining_capacity == 0 {
            self.write_mic.clear();
            self.write_sys.clear();
            return Ok(true);
        }
        if (count as u64) >= remaining_capacity {
            count = remaining_capacity as usize;
            hit_wav_limit = true;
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
        if hit_wav_limit {
            self.write_mic.clear();
            self.write_sys.clear();
        }
        Ok(hit_wav_limit)
    }
}

pub struct AudioCaptureManager {
    pub running: Arc<AtomicBool>,
    pub paused: Arc<AtomicBool>,
    pub generation: Arc<AtomicU64>,
    pub mic_generation: Arc<AtomicU64>,
    pub sys_generation: Arc<AtomicU64>,
    pub capture_mic_enabled: Arc<AtomicBool>,
    pub capture_system_enabled: Arc<AtomicBool>,
    pub last_output_device_name: Arc<Mutex<Option<String>>>,
    pub buffer: Arc<Mutex<Option<ActiveSessionBuffer>>>,
    pub incoming_mic: Arc<Mutex<Vec<f32>>>,
    pub incoming_sys: Arc<Mutex<Vec<f32>>>,
}

impl AudioCaptureManager {
    pub fn new() -> Self {
        Self {
            running: Arc::new(AtomicBool::new(false)),
            paused: Arc::new(AtomicBool::new(false)),
            generation: Arc::new(AtomicU64::new(0)),
            mic_generation: Arc::new(AtomicU64::new(0)),
            sys_generation: Arc::new(AtomicU64::new(0)),
            capture_mic_enabled: Arc::new(AtomicBool::new(true)),
            capture_system_enabled: Arc::new(AtomicBool::new(true)),
            last_output_device_name: Arc::new(Mutex::new(None)),
            buffer: Arc::new(Mutex::new(None)),
            incoming_mic: Arc::new(Mutex::new(Vec::new())),
            incoming_sys: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub fn drain_incoming_samples(&self) -> (Vec<f32>, Vec<f32>) {
        let mic = self
            .incoming_mic
            .lock()
            .map(|mut g| std::mem::take(&mut *g))
            .unwrap_or_default();
        let sys = self
            .incoming_sys
            .lock()
            .map(|mut g| std::mem::take(&mut *g))
            .unwrap_or_default();
        (mic, sys)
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

    pub fn update_echo_gate_for_output_device(&self, app: &AppHandle, device_name: &str) {
        if let Ok(mut name_guard) = self.last_output_device_name.lock() {
            *name_guard = Some(device_name.to_string());
        }
        let capture_mic = self.capture_mic_enabled.load(Ordering::Relaxed);
        let capture_system = self.capture_system_enabled.load(Ordering::Relaxed);
        let enabled = capture_mic && capture_system && !is_headphone_device_name(device_name);
        if let Ok(mut guard) = self.buffer.lock() {
            if let Some(buf) = guard.as_mut() {
                buf.vad.set_echo_gate_enabled(enabled);
            }
        }
        emit_echo_gate_state(app, enabled);
    }

    pub fn refresh_echo_gate_for_current_channels(&self, app: &AppHandle) {
        let capture_mic = self.capture_mic_enabled.load(Ordering::Relaxed);
        let capture_system = self.capture_system_enabled.load(Ordering::Relaxed);
        let is_headphone = self
            .last_output_device_name
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .map(|name| is_headphone_device_name(&name))
            .unwrap_or(false);
        let enabled = capture_mic && capture_system && !is_headphone;
        if let Ok(mut guard) = self.buffer.lock() {
            if let Some(buf) = guard.as_mut() {
                buf.vad.set_echo_gate_enabled(enabled);
            }
        }
        emit_echo_gate_state(app, enabled);
    }

    /// 原子停止录音：先冲刷尾部未满 3.5s 的最后语音切片（若传入 app），再写入剩余帧并回填 WAV 文件头
    pub fn finalize_active_capture_sync(
        &self,
        app: Option<&AppHandle>,
    ) -> Result<Option<StopCaptureResult>, String> {
        let was_paused = self.paused.load(Ordering::SeqCst);
        self.running.store(false, Ordering::SeqCst);
        self.capture_mic_enabled.store(false, Ordering::SeqCst);
        self.capture_system_enabled.store(false, Ordering::SeqCst);
        self.mic_generation.fetch_add(1, Ordering::SeqCst);
        self.sys_generation.fetch_add(1, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
        clear_active_recording_marker();
        let (tail_in_mic, tail_in_sys) = self.drain_incoming_samples();

        let mut session_buf = {
            let mut guard = self.buffer.lock().map_err(|e| e.to_string())?;
            guard.take()
        };

        let Some(ref mut buf) = session_buf else {
            return Ok(None);
        };

        if !buf.limit_reached {
            if !tail_in_mic.is_empty() {
                buf.mic_frames_seen = buf.mic_frames_seen.saturating_add(tail_in_mic.len() as u64);
                buf.write_mic.extend_from_slice(&tail_in_mic);
                buf.pending_mic.extend_from_slice(&tail_in_mic);
            }
            if !tail_in_sys.is_empty() {
                buf.sys_frames_seen = buf.sys_frames_seen.saturating_add(tail_in_sys.len() as u64);
                buf.write_sys.extend_from_slice(&tail_in_sys);
                buf.pending_sys.extend_from_slice(&tail_in_sys);
            }
        }

        let duration_ms = buf.active_duration_ms(was_paused);

        let mut emitted_chunks: Vec<VadEmittedChunk> = Vec::new();
        if app.is_some() {
            let mic_16k: Vec<f32> = std::mem::take(&mut buf.pending_mic);
            let sys_16k: Vec<f32> = std::mem::take(&mut buf.pending_sys);
            if !mic_16k.is_empty() || !sys_16k.is_empty() {
                emitted_chunks.extend(buf.vad.push(&mic_16k, &sys_16k, duration_ms));
            }
            emitted_chunks.extend(buf.vad.flush(duration_ms));
        }

        // 将尾部片段直接随 invoke 响应返回给前端，避免在解除事件监听瞬间丢失末尾语音
        let trailing_chunks: Vec<ChunkPayload> = if app.is_some() {
            emitted_chunks
                .into_iter()
                .map(|chunk| vad_chunk_to_payload(&buf.session_id, chunk))
                .collect()
        } else {
            Vec::new()
        };

        if !buf.limit_reached {
            // 若尾帧写入时刚好磁盘已满，忽略该次写入失败并继续 finalize，确保已写入的录音完整可用
            let _ = buf.flush_audio_frames(true);
            if buf.frames_written == 0 {
                for _ in 0..480 {
                    let _ = buf.wav_writer.write_sample(0_i16);
                    let _ = buf.wav_writer.write_sample(0_i16);
                }
            }
        }
        let session_buf = session_buf.unwrap();
        let wav_path = session_buf.wav_path;
        // finalize 仅原地回写 8 字节 RIFF/data 长度头，不额外分配磁盘块，最大限度保住已录音频
        let _ = session_buf.wav_writer.finalize();
        let wav_size_bytes = fs::metadata(&wav_path).map(|m| m.len()).unwrap_or(0);

        Ok(Some(StopCaptureResult {
            wav_path: wav_path.to_string_lossy().to_string(),
            wav_size_bytes,
            duration_ms,
            trailing_chunks,
        }))
    }
}

/// 将任意输入采样率与声道数的 PCM 采样抗混叠降采样为统一 16kHz 单声道 f32：
/// - 16kHz 输入（如蓝牙 HFP）：零重采样直通
/// - 48kHz 输入（最常见系统/麦克风采集）：3-tap 低通加权 [0.25, 0.5, 0.25] 抽取防混叠
/// - 其余高采样率（如 44.1kHz / 96kHz）：按目标步长做窗口均值抗混叠重采样
pub fn resample_to_16k_mono(samples: &[f32], src_rate: u32, src_channels: usize) -> Vec<f32> {
    if samples.is_empty() || src_channels == 0 || src_rate == 0 {
        return Vec::new();
    }
    let mono_len = samples.len() / src_channels;
    let mut mono = Vec::with_capacity(mono_len);
    for frame in samples.chunks_exact(src_channels) {
        let sum: f32 = frame.iter().copied().sum();
        mono.push(sum / src_channels as f32);
    }
    if src_rate == RECORDING_SAMPLE_RATE || mono.is_empty() {
        return mono;
    }
    if src_rate == 48000 {
        let out_len = mono.len() / 3;
        let mut out = Vec::with_capacity(out_len);
        for i in 0..out_len {
            let base = i * 3;
            let s = mono[base] * 0.25 + mono[base + 1] * 0.5 + mono[base + 2] * 0.25;
            out.push(s);
        }
        return out;
    }
    let ratio = src_rate as f64 / RECORDING_SAMPLE_RATE as f64;
    let out_len = ((mono.len() as f64) / ratio).max(1.0) as usize;
    let mut out = Vec::with_capacity(out_len);
    if ratio > 1.0 {
        // 降采样：窗口均值低通抗混叠，防止 44.1kHz / 96kHz 抽点产生高频混叠杂音
        for i in 0..out_len {
            let start = (i as f64 * ratio).floor() as usize;
            let end = (((i + 1) as f64 * ratio).ceil() as usize).min(mono.len());
            if start >= mono.len() {
                out.push(*mono.last().unwrap_or(&0.0));
                continue;
            }
            let slice_end = end.max(start + 1).min(mono.len());
            let slice = &mono[start..slice_end];
            let sum: f32 = slice.iter().copied().sum();
            out.push(sum / slice.len() as f32);
        }
    } else {
        for i in 0..out_len {
            let pos = i as f64 * ratio;
            let idx = (pos.floor() as usize).min(mono.len() - 1);
            let next = (idx + 1).min(mono.len() - 1);
            let frac = (pos - idx as f64) as f32;
            out.push(mono[idx] * (1.0 - frac) + mono[next] * frac);
        }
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
    let channel_enabled = if is_mic {
        mgr.capture_mic_enabled.load(Ordering::Relaxed)
    } else {
        mgr.capture_system_enabled.load(Ordering::Relaxed)
    };
    if !channel_enabled {
        return;
    }
    let target = if is_mic {
        &mgr.incoming_mic
    } else {
        &mgr.incoming_sys
    };
    if let Ok(mut guard) = target.try_lock() {
        guard.extend_from_slice(resampled);
    } else if let Ok(mut guard) = target.lock() {
        guard.extend_from_slice(resampled);
    }
}

pub fn emit_audio_error(app: &AppHandle, message: impl Into<String>) {
    let msg = message.into();
    crate::logger::error(
        "audio",
        "audio.error",
        &msg,
        None,
    );
    let _ = app.emit("vk-audio-error", msg);
}

pub fn emit_audio_status(app: &AppHandle, message: impl Into<String>) {
    let msg = message.into();
    crate::logger::info(
        "audio",
        "audio.status",
        &msg,
        None,
    );
    let _ = app.emit("vk-audio-status", msg);
}

fn emit_echo_gate_state(app: &AppHandle, enabled: bool) {
    let _ = app.emit("vk-audio-echo-gate", enabled);
}

/// 跨回调保留 48kHz -> 16kHz 的 0~2 帧余数，防止 macOS 512 帧回调每次丢弃 2 帧导致每小时 ~14s 漂移与爆音
fn resample_callback_to_16k_mono(
    samples: &[f32],
    src_rate: u32,
    src_channels: usize,
    rem_48k: &mut Vec<f32>,
) -> Vec<f32> {
    if src_rate == 48000 && src_channels > 0 {
        let mono_len = samples.len() / src_channels;
        if mono_len == 0 {
            return Vec::new();
        }
        let mut combined = Vec::with_capacity(rem_48k.len() + mono_len);
        combined.extend_from_slice(rem_48k);
        for frame in samples.chunks_exact(src_channels) {
            let sum: f32 = frame.iter().copied().sum();
            combined.push(sum / src_channels as f32);
        }
        let out_len = combined.len() / 3;
        let used = out_len * 3;
        rem_48k.clear();
        rem_48k.extend_from_slice(&combined[used..]);
        let mut out = Vec::with_capacity(out_len);
        for i in 0..out_len {
            let base = i * 3;
            out.push(combined[base] * 0.25 + combined[base + 1] * 0.5 + combined[base + 2] * 0.25);
        }
        return out;
    }
    resample_to_16k_mono(samples, src_rate, src_channels)
}

pub fn build_input_stream_for_format(
    device: &Device,
    supported: SupportedStreamConfig,
    mgr: Arc<AudioCaptureManager>,
    app: AppHandle,
    generation: u64,
    is_mic: bool,
    channel_label: &'static str,
    stream_errored: Arc<AtomicBool>,
) -> Result<Stream, String> {
    let rate = supported.sample_rate().0;
    let channels = supported.channels() as usize;
    let fmt = supported.sample_format();
    let cfg: cpal::StreamConfig = supported.into();

    let app_err = app.clone();
    let err_flag = stream_errored.clone();
    let err_cb = move |err: cpal::StreamError| {
        if !err_flag.swap(true, Ordering::SeqCst) {
            emit_audio_status(
                &app_err,
                format!("{channel_label}检测到设备切换或中断 ({err})，正在自动重连…"),
            );
        }
    };

    let stream = match fmt {
        CpalSampleFormat::F32 => {
            let mgr_cb = mgr.clone();
            let mut rem_48k = Vec::with_capacity(3);
            device.build_input_stream(
                &cfg,
                move |data: &[f32], _| {
                    let resampled = resample_callback_to_16k_mono(data, rate, channels, &mut rem_48k);
                    push_captured_samples(&mgr_cb, generation, is_mic, &resampled);
                },
                err_cb,
                None,
            )
        }
        CpalSampleFormat::I16 => {
            let mgr_cb = mgr.clone();
            let mut rem_48k = Vec::with_capacity(3);
            device.build_input_stream(
                &cfg,
                move |data: &[i16], _| {
                    let floats: Vec<f32> = data
                        .iter()
                        .map(|&s| s as f32 / i16::MAX as f32)
                        .collect();
                    let resampled =
                        resample_callback_to_16k_mono(&floats, rate, channels, &mut rem_48k);
                    push_captured_samples(&mgr_cb, generation, is_mic, &resampled);
                },
                err_cb,
                None,
            )
        }
        CpalSampleFormat::U16 => {
            let mgr_cb = mgr.clone();
            let mut rem_48k = Vec::with_capacity(3);
            device.build_input_stream(
                &cfg,
                move |data: &[u16], _| {
                    let floats: Vec<f32> = data
                        .iter()
                        .map(|&s| (s as f32 / u16::MAX as f32) * 2.0 - 1.0)
                        .collect();
                    let resampled =
                        resample_callback_to_16k_mono(&floats, rate, channels, &mut rem_48k);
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

/// 将 16kHz f32 单轨切片编码为 Int16 little-endian Base64，仅传输单一轨道，不混音。
fn encode_16k_f32_to_i16_base64(samples_16k: &[f32]) -> String {
    if samples_16k.is_empty() {
        return String::new();
    }
    let mut bytes = Vec::with_capacity(samples_16k.len() * 2);
    for &s in samples_16k {
        let clamped = (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
        bytes.extend_from_slice(&clamped.to_le_bytes());
    }
    STANDARD.encode(bytes)
}

fn vad_chunk_to_payload(session_id: &str, chunk: VadEmittedChunk) -> ChunkPayload {
    let encoded = encode_16k_f32_to_i16_base64(&chunk.samples_16k);
    let (mic_i16_base64, sys_i16_base64) = match chunk.channel {
        VadChannel::Mic => (encoded, String::new()),
        VadChannel::Sys => (String::new(), encoded),
    };
    ChunkPayload {
        session_id: session_id.to_string(),
        channel: chunk.channel.as_str().to_string(),
        mic_i16_base64,
        sys_i16_base64,
        sample_rate: 16000,
        start_ms: chunk.start_ms,
        end_ms: chunk.end_ms,
    }
}

fn emit_vad_chunk(app: &AppHandle, session_id: &str, chunk: VadEmittedChunk) {
    let payload = vad_chunk_to_payload(session_id, chunk);
    let _ = app.emit("vk-audio-chunk", payload);
}

fn compute_rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum: f32 = samples.iter().map(|v| v * v).sum();
    (sum / samples.len() as f32).sqrt()
}

#[tauri::command]
pub async fn start_audio_capture(
    app: AppHandle,
    state: State<'_, AppRuntimeState>,
    session_id: String,
    capture_mic: bool,
    capture_system: bool,
    echo_gate_enabled: Option<bool>,
    stream_pcm_enabled: Option<bool>,
) -> Result<(), String> {
    if !capture_mic && !capture_system {
        return Err("至少需要开启麦克风或系统音中的一个轨道".into());
    }
    let enable_pcm_stream = stream_pcm_enabled.unwrap_or(false);
    crate::logger::info(
        "audio",
        "audio.capture_start",
        "Starting native audio capture",
        Some(serde_json::json!({
            "sessionId": session_id,
            "captureMic": capture_mic,
            "captureSystem": capture_system,
            "echoGateEnabled": echo_gate_enabled.unwrap_or(true),
            "streamPcmEnabled": enable_pcm_stream
        })),
    );
    let mgr = state.audio_manager.clone();
    tokio::task::spawn_blocking(move || {
        if mgr
            .running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("已有正在进行的录音会话".into());
        }

        let init_res: Result<(u64, u64, u64), String> = (|| {
            let session_dir = session_dir_checked(&session_id)?;
            fs::create_dir_all(&session_dir).map_err(|e| e.to_string())?;
            let wav_path = session_dir.join("audio.wav");
            let spec = WavSpec {
                channels: 2,
                sample_rate: RECORDING_SAMPLE_RATE,
                bits_per_sample: 16,
                sample_format: SampleFormat::Int,
            };
            let file = File::create(&wav_path).map_err(|e| format!("创建录音文件失败: {e}"))?;
            let wav_writer = WavWriter::new(BufWriter::new(file), spec)
                .map_err(|e| format!("初始化 WAV 写入器失败: {e}"))?;

            let _ = mgr.drain_incoming_samples();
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
                    vad: DualChannelVad::new(echo_gate_enabled.unwrap_or(capture_system)),
                    started_at: Instant::now(),
                    paused_accum_ms: 0,
                    pause_started_at: None,
                    last_chunk_ms: 0,
                    limit_reached: false,
                    mic_frames_seen: 0,
                    sys_frames_seen: 0,
                    stream_pcm_enabled: enable_pcm_stream,
                    stream_accum_mic: Vec::new(),
                    stream_accum_sys: Vec::new(),
                });
            }
            mgr.paused.store(false, Ordering::SeqCst);
            mgr.capture_mic_enabled.store(capture_mic, Ordering::SeqCst);
            mgr.capture_system_enabled
                .store(capture_system, Ordering::SeqCst);
            let mic_gen = mgr.mic_generation.fetch_add(1, Ordering::SeqCst) + 1;
            let sys_gen = mgr.sys_generation.fetch_add(1, Ordering::SeqCst) + 1;
            if let Ok(mut name_guard) = mgr.last_output_device_name.lock() {
                *name_guard = None;
            }
            Ok((my_gen, mic_gen, sys_gen))
        })();

        #[allow(unused_variables)]
        let (my_gen, mic_gen, sys_gen) = match init_res {
            Ok(g) => g,
            Err(e) => {
                mgr.running.store(false, Ordering::SeqCst);
                mgr.capture_mic_enabled.store(false, Ordering::SeqCst);
                mgr.capture_system_enabled.store(false, Ordering::SeqCst);
                return Err(e);
            }
        };

        #[cfg(target_os = "windows")]
        if let Err(e) = windows_loopback::spawn_windows_capture(
            app.clone(),
            mgr.clone(),
            my_gen,
            mic_gen,
            sys_gen,
            capture_mic,
            capture_system,
        ) {
            mgr.running.store(false, Ordering::SeqCst);
            mgr.capture_mic_enabled.store(false, Ordering::SeqCst);
            mgr.capture_system_enabled.store(false, Ordering::SeqCst);
            let orphan_wav = mgr
                .buffer
                .lock()
                .ok()
                .and_then(|mut guard| guard.take().map(|b| b.wav_path));
            if let Some(p) = orphan_wav {
                let _ = fs::remove_file(p);
            }
            return Err(e);
        }

        #[cfg(target_os = "macos")]
        if let Err(e) = macos_loopback::spawn_macos_capture(
            app.clone(),
            mgr.clone(),
            my_gen,
            mic_gen,
            sys_gen,
            capture_mic,
            capture_system,
        ) {
            mgr.running.store(false, Ordering::SeqCst);
            mgr.capture_mic_enabled.store(false, Ordering::SeqCst);
            mgr.capture_system_enabled.store(false, Ordering::SeqCst);
            let orphan_wav = mgr
                .buffer
                .lock()
                .ok()
                .and_then(|mut guard| guard.take().map(|b| b.wav_path));
            if let Some(p) = orphan_wav {
                let _ = fs::remove_file(p);
            }
            return Err(e);
        }

        write_active_recording_marker(&session_id);

        // 定期将无锁前置缓冲搬运至落盘 WAV、刷新文件头、发射实时电平并通过双轨独立 VAD 按句封片发送
        let mgr_tick = mgr.clone();
        std::thread::spawn(move || {
            let mut last_header_flush = Instant::now();
            let mut was_paused_loop = false;
            let mut limit_emitted = false;
            while mgr_tick.running.load(Ordering::SeqCst)
                && mgr_tick.generation.load(Ordering::SeqCst) == my_gen
            {
                std::thread::sleep(Duration::from_millis(60));
                let (in_mic, in_sys) = mgr_tick.drain_incoming_samples();
                let is_paused_now = mgr_tick.paused.load(Ordering::SeqCst);
                if is_paused_now {
                    if !was_paused_loop {
                        was_paused_loop = true;
                        let mut pause_flush: Option<(String, Vec<VadEmittedChunk>)> = None;
                        if let Ok(mut guard) = mgr_tick.buffer.lock() {
                            if let Some(buf) = guard.as_mut() {
                                let dur = buf.active_duration_ms(true);
                                let mic_16k: Vec<f32> = std::mem::take(&mut buf.pending_mic);
                                let sys_16k: Vec<f32> = std::mem::take(&mut buf.pending_sys);
                                let mut chunks = Vec::new();
                                if !mic_16k.is_empty() || !sys_16k.is_empty() {
                                    chunks.extend(buf.vad.push(&mic_16k, &sys_16k, dur));
                                }
                                chunks.extend(buf.vad.flush(dur));
                                if !chunks.is_empty() {
                                    pause_flush = Some((buf.session_id.clone(), chunks));
                                }
                            }
                        }
                        if let Some((sid, chunks)) = pause_flush {
                            for chunk in chunks {
                                emit_vad_chunk(&app, &sid, chunk);
                            }
                        }
                    }
                    continue;
                }
                was_paused_loop = false;

                let mut maybe_level: Option<LevelPayload> = None;
                let mut pcm_frame_payload: Option<PcmFramePayload> = None;
                let mut vad_chunks: Option<(String, Vec<VadEmittedChunk>)> = None;
                let mut fatal_limit_msg: Option<String> = None;

                if let Ok(mut guard) = mgr_tick.buffer.lock() {
                    if let Some(buf) = guard.as_mut() {
                        if !buf.limit_reached {
                            if !in_mic.is_empty() {
                                buf.mic_frames_seen =
                                    buf.mic_frames_seen.saturating_add(in_mic.len() as u64);
                                buf.write_mic.extend_from_slice(&in_mic);
                                buf.pending_mic.extend_from_slice(&in_mic);
                            }
                            if !in_sys.is_empty() {
                                buf.sys_frames_seen =
                                    buf.sys_frames_seen.saturating_add(in_sys.len() as u64);
                                buf.write_sys.extend_from_slice(&in_sys);
                                buf.pending_sys.extend_from_slice(&in_sys);
                            }

                            match buf.flush_audio_frames(false) {
                                Ok(true) => {
                                    buf.limit_reached = true;
                                    let _ = buf.wav_writer.flush();
                                    if !limit_emitted {
                                        fatal_limit_msg = Some(
                                            "已接近标准 WAV 单文件 4GB 格式上限（约 17 小时），为保护本次录音完整无损，已自动停止录音并保存全部音频与字幕".into(),
                                        );
                                    }
                                }
                                Ok(false) => {
                                    // 每 2.5s 刷新一次 WAV 文件头，防止托盘退出/崩溃导致长度字段为 0
                                    if last_header_flush.elapsed() >= Duration::from_millis(2500) {
                                        if let Err(e) = buf.wav_writer.flush() {
                                            buf.limit_reached = true;
                                            buf.write_mic.clear();
                                            buf.write_sys.clear();
                                            if !limit_emitted {
                                                fatal_limit_msg = Some(format!(
                                                    "磁盘空间不足或写入受限（{e}），为保护本次录音不被损坏，已立即自动停止录音并保存已录制的全部音频与字幕"
                                                ));
                                            }
                                        }
                                        last_header_flush = Instant::now();
                                    }
                                }
                                Err(e) => {
                                    buf.limit_reached = true;
                                    buf.write_mic.clear();
                                    buf.write_sys.clear();
                                    let _ = buf.wav_writer.flush();
                                    if !limit_emitted {
                                        fatal_limit_msg = Some(format!(
                                            "磁盘空间不足或写入失败（{e}），为保护本次录音不被损坏，已立即自动停止录音并保存已录制的全部音频与字幕"
                                        ));
                                    }
                                }
                            }
                        }

                        let duration_ms = buf.active_duration_ms(false);
                        if !buf.pending_mic.is_empty() {
                            let tail_mic = &buf.pending_mic[buf.pending_mic.len().saturating_sub(800)..];
                            buf.last_mic_rms = (compute_rms(tail_mic) * 5.0).min(1.0);
                        } else {
                            buf.last_mic_rms *= 0.72;
                        }
                        if !buf.pending_sys.is_empty() {
                            let tail_sys = &buf.pending_sys[buf.pending_sys.len().saturating_sub(800)..];
                            buf.last_sys_rms = (compute_rms(tail_sys) * 5.0).min(1.0);
                        } else {
                            buf.last_sys_rms *= 0.72;
                        }

                        maybe_level = Some(LevelPayload {
                            mic_level: buf.last_mic_rms,
                            sys_level: buf.last_sys_rms,
                            duration_ms,
                        });

                        if !buf.pending_mic.is_empty() || !buf.pending_sys.is_empty() {
                            let mic_16k: Vec<f32> = std::mem::take(&mut buf.pending_mic);
                            let sys_16k: Vec<f32> = std::mem::take(&mut buf.pending_sys);

                            if buf.stream_pcm_enabled && !buf.limit_reached {
                                if !mic_16k.is_empty() {
                                    buf.stream_accum_mic.extend_from_slice(&mic_16k);
                                }
                                if !sys_16k.is_empty() {
                                    buf.stream_accum_sys.extend_from_slice(&sys_16k);
                                }
                                // 每约 120ms (1920 samples @ 16kHz) 推送一次实时流式 PCM 帧
                                if buf.stream_accum_mic.len() >= 1920
                                    || buf.stream_accum_sys.len() >= 1920
                                {
                                    let mic_pcm = std::mem::take(&mut buf.stream_accum_mic);
                                    let sys_pcm = std::mem::take(&mut buf.stream_accum_sys);
                                    pcm_frame_payload = Some(PcmFramePayload {
                                        session_id: buf.session_id.clone(),
                                        mic_i16_base64: encode_16k_f32_to_i16_base64(&mic_pcm),
                                        sys_i16_base64: encode_16k_f32_to_i16_base64(&sys_pcm),
                                        timestamp_ms: duration_ms,
                                    });
                                }
                            }

                            let emitted = buf.vad.push(&mic_16k, &sys_16k, duration_ms);
                            if !emitted.is_empty() {
                                vad_chunks = Some((buf.session_id.clone(), emitted));
                            }
                        }
                    }
                }

                if let Some(lvl) = maybe_level {
                    let _ = app.emit("vk-audio-levels", lvl);
                }
                if let Some(frame) = pcm_frame_payload {
                    let _ = app.emit("vk-audio-pcm", frame);
                }
                if let Some(msg) = fatal_limit_msg {
                    limit_emitted = true;
                    let _ = app.emit("vk-audio-fatal-pressure", msg);
                }
                if let Some((sid, chunks)) = vad_chunks {
                    for chunk in chunks {
                        emit_vad_chunk(&app, &sid, chunk);
                    }
                }
            }
        });

        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn update_capture_channels(
    app: AppHandle,
    state: State<'_, AppRuntimeState>,
    capture_mic: bool,
    capture_system: bool,
) -> Result<(), String> {
    if !capture_mic && !capture_system {
        return Err("至少需要开启麦克风或系统音中的一个轨道".into());
    }
    let mgr = state.audio_manager.clone();
    tokio::task::spawn_blocking(move || {
        let mut flushed_chunks: Option<(String, Vec<VadEmittedChunk>)> = None;
        let is_paused = mgr.paused.load(Ordering::SeqCst);

        // 在 buffer 锁内原子校验 running + generation、先冲刷残留 WAV 帧，再更新通道门控与每轨 generation
        #[allow(unused_variables)]
        let spawn_plan: Option<(u64, u64, u64, bool, bool)> = {
            let mut guard = mgr.buffer.lock().map_err(|e| e.to_string())?;
            if !mgr.running.load(Ordering::SeqCst) {
                return Ok(());
            }
            let Some(buf) = guard.as_mut() else {
                return Ok(());
            };
            let my_gen = mgr.generation.load(Ordering::SeqCst);
            let was_mic = buf.capture_mic;
            let was_sys = buf.capture_system;
            if was_mic == capture_mic && was_sys == capture_system {
                return Ok(());
            }

            // 先把切换前队列中的双轨采样完整落盘对齐，防止残留帧与新切入轨错位
            let (in_mic, in_sys) = mgr.drain_incoming_samples();
            if !buf.limit_reached {
                if was_mic && !in_mic.is_empty() {
                    buf.mic_frames_seen = buf.mic_frames_seen.saturating_add(in_mic.len() as u64);
                    buf.write_mic.extend_from_slice(&in_mic);
                    buf.pending_mic.extend_from_slice(&in_mic);
                }
                if was_sys && !in_sys.is_empty() {
                    buf.sys_frames_seen = buf.sys_frames_seen.saturating_add(in_sys.len() as u64);
                    buf.write_sys.extend_from_slice(&in_sys);
                    buf.pending_sys.extend_from_slice(&in_sys);
                }
            }
            let _ = buf.flush_audio_frames(true);

            let dur = buf.active_duration_ms(is_paused);
            let mut chunks = Vec::new();
            let mut next_mic_gen = mgr.mic_generation.load(Ordering::SeqCst);
            let mut next_sys_gen = mgr.sys_generation.load(Ordering::SeqCst);
            let mut need_spawn_mic = false;
            let mut need_spawn_sys = false;

            if was_mic && !capture_mic {
                mgr.capture_mic_enabled.store(false, Ordering::SeqCst);
                // 递增 mic_generation 让麦克风采集线程立即退出并释放 OS 麦克风 / 蓝牙 HFP
                next_mic_gen = mgr.mic_generation.fetch_add(1, Ordering::SeqCst) + 1;
                let tail_mic = std::mem::take(&mut buf.pending_mic);
                if !tail_mic.is_empty() {
                    chunks.extend(buf.vad.push(&tail_mic, &[], dur));
                }
                if let Some(c) = buf.vad.flush_channel(VadChannel::Mic, dur) {
                    chunks.push(c);
                }
                buf.stream_accum_mic.clear();
                buf.last_mic_rms = 0.0;
            } else if !was_mic && capture_mic {
                next_mic_gen = mgr.mic_generation.fetch_add(1, Ordering::SeqCst) + 1;
                mgr.capture_mic_enabled.store(true, Ordering::SeqCst);
                need_spawn_mic = true;
            }

            if was_sys && !capture_system {
                mgr.capture_system_enabled.store(false, Ordering::SeqCst);
                next_sys_gen = mgr.sys_generation.fetch_add(1, Ordering::SeqCst) + 1;
                let tail_sys = std::mem::take(&mut buf.pending_sys);
                if !tail_sys.is_empty() {
                    chunks.extend(buf.vad.push(&[], &tail_sys, dur));
                }
                if let Some(c) = buf.vad.flush_channel(VadChannel::Sys, dur) {
                    chunks.push(c);
                }
                buf.stream_accum_sys.clear();
                buf.last_sys_rms = 0.0;
            } else if !was_sys && capture_system {
                next_sys_gen = mgr.sys_generation.fetch_add(1, Ordering::SeqCst) + 1;
                mgr.capture_system_enabled.store(true, Ordering::SeqCst);
                need_spawn_sys = true;
            }

            buf.capture_mic = capture_mic;
            buf.capture_system = capture_system;
            if !chunks.is_empty() {
                flushed_chunks = Some((buf.session_id.clone(), chunks));
            }
            if need_spawn_mic || need_spawn_sys {
                Some((my_gen, next_mic_gen, next_sys_gen, need_spawn_mic, need_spawn_sys))
            } else {
                None
            }
        };

        if let Some((my_gen, mic_gen, sys_gen, need_spawn_mic, need_spawn_sys)) = spawn_plan {
            #[cfg(target_os = "windows")]
            windows_loopback::spawn_windows_capture(
                app.clone(),
                mgr.clone(),
                my_gen,
                mic_gen,
                sys_gen,
                need_spawn_mic,
                need_spawn_sys,
            )?;

            #[cfg(target_os = "macos")]
            macos_loopback::spawn_macos_capture(
                app.clone(),
                mgr.clone(),
                my_gen,
                mic_gen,
                sys_gen,
                need_spawn_mic,
                need_spawn_sys,
            )?;
        }

        mgr.refresh_echo_gate_for_current_channels(&app);

        if let Some((sid, chunks)) = flushed_chunks {
            for chunk in chunks {
                emit_vad_chunk(&app, &sid, chunk);
            }
        }

        crate::logger::info(
            "audio",
            "audio.channels_updated",
            "Updated active capture channels",
            Some(serde_json::json!({
                "captureMic": capture_mic,
                "captureSystem": capture_system
            })),
        );
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pause_audio_capture(state: State<'_, AppRuntimeState>) -> Result<(), String> {
    let mgr = state.audio_manager.clone();
    tokio::task::spawn_blocking(move || {
        let was_paused = mgr.paused.swap(true, Ordering::SeqCst);
        if !was_paused {
            if let Ok(mut guard) = mgr.buffer.lock() {
                if let Some(buf) = guard.as_mut() {
                    buf.pause_started_at = Some(Instant::now());
                }
            }
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn resume_audio_capture(state: State<'_, AppRuntimeState>) -> Result<(), String> {
    let mgr = state.audio_manager.clone();
    tokio::task::spawn_blocking(move || {
        let was_paused = mgr.paused.swap(false, Ordering::SeqCst);
        if was_paused {
            let _ = mgr.drain_incoming_samples();
            if let Ok(mut guard) = mgr.buffer.lock() {
                if let Some(buf) = guard.as_mut() {
                    if let Some(p) = buf.pause_started_at.take() {
                        buf.paused_accum_ms = buf
                            .paused_accum_ms
                            .saturating_add(p.elapsed().as_millis() as u64);
                    }
                }
            }
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn stop_audio_capture(
    app: AppHandle,
    state: State<'_, AppRuntimeState>,
) -> Result<StopCaptureResult, String> {
    let mgr = state.audio_manager.clone();
    let res = tokio::task::spawn_blocking(move || {
        mgr.finalize_active_capture_sync(Some(&app))?
            .ok_or_else(|| "当前没有活动的录音会话".to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    if let Ok(ref summary) = res {
        crate::logger::info(
            "audio",
            "audio.capture_stop",
            "Stopped native audio capture",
            Some(serde_json::json!({
                "durationMs": summary.duration_ms,
                "wavSizeBytes": summary.wav_size_bytes
            })),
        );
    }
    res
}

#[cfg(test)]
mod tests {
    use super::{
        is_headphone_device_name, resample_to_16k_mono, should_reconnect_device, DeviceSignature,
        MAX_WAV_DATA_BYTES, MAX_WAV_FRAMES_16K,
    };

    #[test]
    fn wav_format_safety_cap_is_safely_below_4gb() {
        assert!(MAX_WAV_DATA_BYTES < u32::MAX as u64 - 1024);
        assert_eq!(MAX_WAV_FRAMES_16K, MAX_WAV_DATA_BYTES / 4);
    }

    #[test]
    fn reconnects_when_device_changes_or_bluetooth_profile_switches() {
        let a2dp = DeviceSignature {
            name: "AirPods Pro".into(),
            sample_rate: 48000,
            channels: 2,
        };
        let hfp = DeviceSignature {
            name: "AirPods Pro".into(),
            sample_rate: 16000,
            channels: 1,
        };
        let wired = DeviceSignature {
            name: "Realtek USB Mic".into(),
            sample_rate: 48000,
            channels: 1,
        };
        assert!(!should_reconnect_device(&a2dp, Some(&a2dp), false));
        assert!(should_reconnect_device(&a2dp, Some(&hfp), false));
        assert!(should_reconnect_device(&a2dp, Some(&wired), false));
        assert!(should_reconnect_device(&a2dp, None, true));
    }

    #[test]
    fn resamples_to_16k_mono_across_rates() {
        // 16kHz Bluetooth HFP passthrough
        let hfp = vec![0.25_f32; 160];
        let out_hfp = resample_to_16k_mono(&hfp, 16000, 1);
        assert_eq!(out_hfp.len(), 160);

        // 48kHz stereo -> 16kHz mono (3:1 anti-aliased decimation)
        let stereo_48k = vec![0.5_f32; 480 * 2];
        let out_48k = resample_to_16k_mono(&stereo_48k, 48000, 2);
        assert_eq!(out_48k.len(), 160);
        assert!((out_48k[0] - 0.5).abs() < 1e-5);

        // 44.1kHz mono -> ~16kHz mono
        let mono_44k = vec![0.3_f32; 4410];
        let out_44k = resample_to_16k_mono(&mono_44k, 44100, 1);
        assert!((out_44k.len() as i32 - 1600).abs() <= 2);
    }

    #[test]
    fn detects_headphone_and_headset_device_names() {
        assert!(is_headphone_device_name("AirPods Pro"));
        assert!(is_headphone_device_name("Headphones (WH-1000XM5 Stereo)"));
        assert!(is_headphone_device_name("Headset (Jabra Evolve2 65 Hands-Free)"));
        assert!(is_headphone_device_name("华为 FreeBuds Pro 蓝牙耳机"));
        assert!(is_headphone_device_name("头戴式耳麦"));

        assert!(!is_headphone_device_name("Speakers (Realtek(R) Audio)"));
        assert!(!is_headphone_device_name("扬声器 (High Definition Audio)"));
        assert!(!is_headphone_device_name("DELL U2720Q (Display Audio)"));
        assert!(!is_headphone_device_name("MacBook Pro Speakers"));
    }
}
