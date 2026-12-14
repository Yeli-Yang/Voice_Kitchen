use crate::audio::{MAX_RECORDING_DURATION_MS, RECORDING_SAMPLE_RATE};
use crate::storage::session_dir_checked;
use crate::AppRuntimeState;
use hound::{SampleFormat, WavSpec, WavWriter};
use serde::Serialize;
use std::fs::{self, File};
use std::io::BufWriter;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

static IMPORT_TMP_SEQ: AtomicU64 = AtomicU64::new(1);
const MAX_IMPORT_FRAMES_16K: u64 = (MAX_RECORDING_DURATION_MS / 1000) * RECORDING_SAMPLE_RATE as u64;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedAudioResult {
    pub wav_path: String,
    pub wav_size_bytes: u64,
    pub duration_ms: u64,
    pub channels: u16,
    pub file_name: String,
}

struct StatefulLinearResampler {
    ratio: f64,
    phase: f64,
    prev_sample: Option<f32>,
}

impl StatefulLinearResampler {
    fn new(src_rate: u32, target_rate: u32) -> Self {
        let ratio = if src_rate == 0 || target_rate == 0 || src_rate == target_rate {
            1.0
        } else {
            src_rate as f64 / target_rate as f64
        };
        Self {
            ratio,
            phase: 0.0,
            prev_sample: None,
        }
    }

    fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        if input.is_empty() {
            return;
        }
        if (self.ratio - 1.0).abs() < 1e-9 {
            out.extend_from_slice(input);
            self.prev_sample = input.last().copied();
            return;
        }
        let len = input.len();
        let mut pos = self.phase;
        if self.ratio > 1.0 {
            // 降采样：跨块窗口均值低通抗混叠，防止 44.1kHz/48kHz/96kHz 抽点产生高频混叠杂音
            while pos < len as f64 {
                let win_start = (pos.floor() as isize).max(0) as usize;
                let win_end = ((pos + self.ratio).ceil() as usize).clamp(win_start + 1, len);
                let slice = &input[win_start..win_end];
                let sum: f32 = slice.iter().copied().sum();
                out.push(sum / slice.len() as f32);
                pos += self.ratio;
            }
        } else {
            while pos < len as f64 {
                if pos < 0.0 {
                    let s0 = self.prev_sample.unwrap_or(input[0]);
                    let s1 = input[0];
                    let frac = (pos + 1.0) as f32;
                    out.push(s0 * (1.0 - frac) + s1 * frac);
                } else {
                    let idx = (pos.floor() as usize).min(len - 1);
                    let next = (idx + 1).min(len - 1);
                    let frac = (pos - idx as f64) as f32;
                    out.push(input[idx] * (1.0 - frac) + input[next] * frac);
                }
                pos += self.ratio;
            }
        }
        self.phase = pos - len as f64;
        self.prev_sample = input.last().copied();
    }
}

/// 快速抽样判定外部立体声 WAV 是否为真正独立的双轨音频（如 Voice Kitchen 导出的左=我方、右=对方录音）：
/// - 在整段音频均匀抽取最多 12 段窗口做左右声道归一化相关性计算（O(1) seek，< 5ms）；
/// - 普通立体声/单声道复制轨相关性较高（>= 0.30），返回 false 并合并为单声道，避免重转时双倍重复识别；
/// - 左右声道均有人声能量且相关性 < 0.30 时保留双轨。
fn probe_independent_stereo_wav(path: &Path) -> bool {
    let Ok(mut reader) = hound::WavReader::open(path) else {
        return false;
    };
    let spec = reader.spec();
    if spec.channels != 2 {
        return false;
    }
    let total_frames = reader.duration();
    if total_frames < spec.sample_rate / 4 {
        return false;
    }

    let windows: u32 = 12;
    let window_frames = (spec.sample_rate / 2).max(1000).min(total_frames);

    let mut e_l: f64 = 0.0;
    let mut e_r: f64 = 0.0;
    let mut dot: f64 = 0.0;
    let mut count: u64 = 0;

    for w in 0..windows {
        let start = if windows <= 1 || total_frames <= window_frames {
            0
        } else {
            (((total_frames - window_frames) as u64 * w as u64) / (windows as u64 - 1)) as u32
        };
        if reader.seek(start).is_err() {
            break;
        }
        let samples_to_read = (window_frames as usize) * 2;
        match spec.sample_format {
            SampleFormat::Int => {
                let shift = spec.bits_per_sample.clamp(1, 32).saturating_sub(1);
                let denom = (((1_i64 << shift) - 1) as f32).max(1.0);
                let mut iter = reader.samples::<i32>().take(samples_to_read);
                while let (Some(Ok(l_raw)), Some(Ok(r_raw))) = (iter.next(), iter.next()) {
                    let l = (l_raw as f32 / denom) as f64;
                    let r = (r_raw as f32 / denom) as f64;
                    e_l += l * l;
                    e_r += r * r;
                    dot += l * r;
                    count += 1;
                }
            }
            SampleFormat::Float => {
                let mut iter = reader.samples::<f32>().take(samples_to_read);
                while let (Some(Ok(l_raw)), Some(Ok(r_raw))) = (iter.next(), iter.next()) {
                    let l = l_raw as f64;
                    let r = r_raw as f64;
                    e_l += l * l;
                    e_r += r * r;
                    dot += l * r;
                    count += 1;
                }
            }
        }
        if total_frames <= window_frames {
            break;
        }
    }

    if count == 0 {
        return false;
    }
    let rms_l = (e_l / count as f64).sqrt();
    let rms_r = (e_r / count as f64).sqrt();
    if rms_l < 0.003 || rms_r < 0.003 {
        return false;
    }
    let corr = dot.abs() / (e_l * e_r).sqrt().max(1e-12);
    corr < 0.30
}

fn validate_import_extension(path: &Path) -> Result<String, String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if ext != "wav" && ext != "mp3" {
        return Err("仅支持导入 WAV 或 MP3 音频文件".into());
    }
    Ok(ext)
}

/// 流式解码外部 WAV / MP3 文件并规范化写入目标 16kHz 16-bit WAV 文件。
pub fn transcode_audio_file_to_16k_wav(
    src_path: &Path,
    dest_wav_path: &Path,
) -> Result<ImportedAudioResult, String> {
    let ext = validate_import_extension(src_path)?;
    if !src_path.exists() {
        return Err("指定的音频文件不存在".into());
    }
    let file_name = src_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("imported-audio")
        .to_string();

    let preserve_dual_stereo = ext == "wav" && probe_independent_stereo_wav(src_path);
    let out_channels: u16 = if preserve_dual_stereo { 2 } else { 1 };

    let file = File::open(src_path).map_err(|e| format!("无法打开音频文件: {e}"))?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    hint.with_extension(&ext);

    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| format!("无法解析音频文件（请确认是有效的 WAV / MP3）: {e}"))?;

    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| "音频文件中未找到有效音轨".to_string())?;
    let track_id = track.id;

    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("初始化音频解码器失败: {e}"))?;

    if let Some(parent) = dest_wav_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let seq = IMPORT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path =
        dest_wav_path.with_file_name(format!(".import.{}.{seq}.wav.tmp", std::process::id()));

    let write_res: Result<u64, String> = (|| {
        let out_file =
            File::create(&tmp_path).map_err(|e| format!("创建目标音频文件失败: {e}"))?;
        let spec = WavSpec {
            channels: out_channels,
            sample_rate: RECORDING_SAMPLE_RATE,
            bits_per_sample: 16,
            sample_format: SampleFormat::Int,
        };
        let mut writer = WavWriter::new(BufWriter::new(out_file), spec)
            .map_err(|e| format!("初始化 WAV 写入器失败: {e}"))?;

        let mut sample_buf: Option<SampleBuffer<f32>> = None;
        let mut resampler_l: Option<StatefulLinearResampler> = None;
        let mut resampler_r: Option<StatefulLinearResampler> = None;
        let mut last_rate: u32 = 0;

        let mut ch_l_buf: Vec<f32> = Vec::new();
        let mut ch_r_buf: Vec<f32> = Vec::new();
        let mut out_l: Vec<f32> = Vec::new();
        let mut out_r: Vec<f32> = Vec::new();
        let mut frames_written: u64 = 0;

        loop {
            let packet = match format.next_packet() {
                Ok(p) => p,
                Err(SymphoniaError::IoError(ref err))
                    if err.kind() == std::io::ErrorKind::UnexpectedEof =>
                {
                    break;
                }
                Err(SymphoniaError::ResetRequired) => {
                    decoder.reset();
                    continue;
                }
                Err(e) => return Err(format!("读取音频数据包失败: {e}")),
            };

            if packet.track_id() != track_id {
                continue;
            }

            let decoded = match decoder.decode(&packet) {
                Ok(d) => d,
                Err(SymphoniaError::DecodeError(_)) => continue,
                Err(SymphoniaError::ResetRequired) => {
                    decoder.reset();
                    continue;
                }
                Err(SymphoniaError::IoError(ref err))
                    if err.kind() == std::io::ErrorKind::UnexpectedEof =>
                {
                    break;
                }
                Err(e) => return Err(format!("音频解码失败: {e}")),
            };

            if decoded.frames() == 0 {
                continue;
            }

            let sig_spec = *decoded.spec();
            if sig_spec.rate == 0 {
                return Err("音频采样率无效（0 Hz）".into());
            }
            let src_rate = sig_spec.rate;
            let src_ch = sig_spec.channels.count().max(1);

            if last_rate != src_rate {
                last_rate = src_rate;
                resampler_l = Some(StatefulLinearResampler::new(
                    src_rate,
                    RECORDING_SAMPLE_RATE,
                ));
                if out_channels == 2 {
                    resampler_r = Some(StatefulLinearResampler::new(
                        src_rate,
                        RECORDING_SAMPLE_RATE,
                    ));
                }
            }

            // decoded.capacity() 为帧数，SampleBuffer::capacity() 为总采样数（帧数 × 声道数）
            let needed_samples = decoded.capacity().saturating_mul(src_ch);
            let needs_new_buf = match sample_buf {
                Some(ref buf) => buf.capacity() < needed_samples,
                None => true,
            };
            if needs_new_buf {
                sample_buf = Some(SampleBuffer::<f32>::new(decoded.capacity() as u64, sig_spec));
            }
            let buf = sample_buf.as_mut().unwrap();
            buf.copy_interleaved_ref(decoded);
            let interleaved = buf.samples();

            ch_l_buf.clear();
            ch_r_buf.clear();
            out_l.clear();
            out_r.clear();

            if out_channels == 2 {
                if src_ch >= 2 {
                    for frame in interleaved.chunks_exact(src_ch) {
                        ch_l_buf.push(frame[0]);
                        ch_r_buf.push(frame[1]);
                    }
                } else {
                    for &s in interleaved {
                        ch_l_buf.push(s);
                        ch_r_buf.push(s);
                    }
                }
                resampler_l.as_mut().unwrap().process(&ch_l_buf, &mut out_l);
                resampler_r.as_mut().unwrap().process(&ch_r_buf, &mut out_r);
                let n = out_l.len().min(out_r.len());
                frames_written = frames_written.saturating_add(n as u64);
                if frames_written > MAX_IMPORT_FRAMES_16K {
                    return Err("导入失败：音频时长超过 2 小时单次上限，请分段后导入".into());
                }
                for i in 0..n {
                    let l = (out_l[i].clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
                    let r = (out_r[i].clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
                    writer.write_sample(l).map_err(|e| e.to_string())?;
                    writer.write_sample(r).map_err(|e| e.to_string())?;
                }
            } else {
                for frame in interleaved.chunks_exact(src_ch) {
                    let sum: f32 = frame.iter().copied().sum();
                    ch_l_buf.push(sum / src_ch as f32);
                }
                resampler_l.as_mut().unwrap().process(&ch_l_buf, &mut out_l);
                frames_written = frames_written.saturating_add(out_l.len() as u64);
                if frames_written > MAX_IMPORT_FRAMES_16K {
                    return Err("导入失败：音频时长超过 2 小时单次上限，请分段后导入".into());
                }
                for &s in &out_l {
                    let v = (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
                    writer.write_sample(v).map_err(|e| e.to_string())?;
                }
            }
        }

        if frames_written == 0 {
            return Err("音频文件内容为空或无法解码有效采样".into());
        }
        writer.finalize().map_err(|e| e.to_string())?;
        Ok(frames_written)
    })();

    let frames_written = match write_res {
        Ok(n) => n,
        Err(e) => {
            let _ = fs::remove_file(&tmp_path);
            return Err(e);
        }
    };

    if fs::rename(&tmp_path, dest_wav_path).is_err() {
        let _ = fs::remove_file(dest_wav_path);
        fs::rename(&tmp_path, dest_wav_path).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            format!("保存导入音频失败: {e}")
        })?;
    }

    let wav_size_bytes = fs::metadata(dest_wav_path).map(|m| m.len()).unwrap_or(0);
    let duration_ms = frames_written
        .saturating_mul(1000)
        / u64::from(RECORDING_SAMPLE_RATE);

    Ok(ImportedAudioResult {
        wav_path: dest_wav_path.to_string_lossy().to_string(),
        wav_size_bytes,
        duration_ms,
        channels: out_channels,
        file_name,
    })
}

#[tauri::command]
pub async fn import_audio_file_to_session(
    app: AppHandle,
    state: State<'_, AppRuntimeState>,
    session_id: String,
    file_path: Option<String>,
) -> Result<Option<ImportedAudioResult>, String> {
    if state.audio_manager.running.load(Ordering::SeqCst) {
        return Err("当前正在录音中，请先停止录音后再导入音频文件".into());
    }
    let src_path: PathBuf = match file_path {
        Some(p) if !p.trim().is_empty() => PathBuf::from(p),
        _ => {
            let (tx, rx) = tokio::sync::oneshot::channel();
            app.dialog()
                .file()
                .set_title("选择要导入的录音文件（WAV / MP3）")
                .add_filter("音频文件 (WAV / MP3)", &["wav", "mp3"])
                .pick_file(move |picked| {
                    let _ = tx.send(picked);
                });
            let picked = rx.await.map_err(|_| "文件选择对话框通信已取消".to_string())?;
            let Some(fp) = picked else {
                return Ok(None);
            };
            fp.into_path()
                .map_err(|e| format!("无法读取所选音频路径: {e}"))?
        }
    };

    let dest_wav_path = session_dir_checked(&session_id)?.join("audio.wav");
    let res = tokio::task::spawn_blocking(move || {
        transcode_audio_file_to_16k_wav(&src_path, &dest_wav_path)
    })
    .await
    .map_err(|e| e.to_string())??;

    crate::logger::info(
        "audio",
        "audio.import_file",
        "Imported external audio file into session",
        Some(serde_json::json!({
            "sessionId": session_id,
            "fileName": res.file_name,
            "channels": res.channels,
            "durationMs": res.duration_ms,
            "wavSizeBytes": res.wav_size_bytes
        })),
    );

    Ok(Some(res))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::PI;

    fn write_test_wav(path: &Path, sample_rate: u32, channels: u16, frames: usize, gen: impl Fn(usize, u16) -> f32) {
        let spec = WavSpec {
            channels,
            sample_rate,
            bits_per_sample: 16,
            sample_format: SampleFormat::Int,
        };
        let mut writer = WavWriter::create(path, spec).unwrap();
        for i in 0..frames {
            for ch in 0..channels {
                let s = (gen(i, ch).clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
                writer.write_sample(s).unwrap();
            }
        }
        writer.finalize().unwrap();
    }

    #[test]
    fn transcodes_mono_44k_wav_to_16k_mono_wav() {
        let tmp_dir = std::env::temp_dir().join(format!("vk-import-test-1-{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp_dir);
        let src = tmp_dir.join("sample_44k.wav");
        let dst = tmp_dir.join("out.wav");

        write_test_wav(&src, 44100, 1, 44100, |i, _| {
            (2.0 * PI * 440.0 * i as f32 / 44100.0).sin() * 0.4
        });

        let res = transcode_audio_file_to_16k_wav(&src, &dst).unwrap();
        assert_eq!(res.channels, 1);
        assert!((res.duration_ms as i64 - 1000).abs() <= 20);
        let reader = hound::WavReader::open(&dst).unwrap();
        assert_eq!(reader.spec().sample_rate, 16000);
        assert_eq!(reader.spec().channels, 1);
        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn mixes_correlated_stereo_wav_to_mono_and_preserves_independent_dual_track_wav() {
        let tmp_dir = std::env::temp_dir().join(format!("vk-import-test-2-{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp_dir);

        // 1. Correlated stereo (same voice on L/R) -> mixed to mono (channels = 1)
        let corr_src = tmp_dir.join("stereo_normal.wav");
        let corr_dst = tmp_dir.join("stereo_normal_out.wav");
        write_test_wav(&corr_src, 16000, 2, 16000, |i, _| {
            (2.0 * PI * 300.0 * i as f32 / 16000.0).sin() * 0.35
        });
        let res_corr = transcode_audio_file_to_16k_wav(&corr_src, &corr_dst).unwrap();
        assert_eq!(res_corr.channels, 1);

        // 2. Independent dual-track (L speaks first half, R speaks second half) -> preserved stereo (channels = 2)
        let dual_src = tmp_dir.join("dual_track.wav");
        let dual_dst = tmp_dir.join("dual_track_out.wav");
        write_test_wav(&dual_src, 16000, 2, 32000, |i, ch| {
            if ch == 0 && i < 16000 {
                (2.0 * PI * 300.0 * i as f32 / 16000.0).sin() * 0.35
            } else if ch == 1 && i >= 16000 {
                (2.0 * PI * 520.0 * i as f32 / 16000.0).sin() * 0.35
            } else {
                0.0
            }
        });
        let res_dual = transcode_audio_file_to_16k_wav(&dual_src, &dual_dst).unwrap();
        assert_eq!(res_dual.channels, 2);

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn rejects_unsupported_extension() {
        let err = validate_import_extension(Path::new("notes.txt")).unwrap_err();
        assert!(err.contains("WAV") && err.contains("MP3"));
    }
}
