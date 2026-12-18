use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use hound::{SampleFormat, WavSpec, WavWriter};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

static STORAGE_SEQ: AtomicU64 = AtomicU64::new(1);

fn validate_session_id(session_id: &str) -> Result<(), String> {
    let ok = session_id.len() >= 3
        && session_id.len() <= 64
        && session_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if !ok {
        return Err(format!("无效的会话 ID: {session_id}"));
    }
    Ok(())
}

fn sanitize_file_stem(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            _ if c.is_control() => '-',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "vision-kitchen-audio".to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn data_root_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("VOICE_KITCHEN_DATA_DIR") {
        return PathBuf::from(custom);
    }
    if let Some(proj) = directories::BaseDirs::new() {
        return proj.data_dir().join("VisionKitchen");
    }
    PathBuf::from("VisionKitchenData")
}

/// 专属成品导出目录（独立于应用内部数据，卸载时 100% 保留）：Documents/VisionKitchen Exports
pub fn default_export_dir() -> PathBuf {
    if let Some(user_dirs) = directories::UserDirs::new() {
        if let Some(doc) = user_dirs.document_dir() {
            return doc.join("VisionKitchen Exports");
        }
        return user_dirs
            .home_dir()
            .join("Documents")
            .join("VisionKitchen Exports");
    }
    PathBuf::from("VisionKitchen Exports")
}

#[tauri::command]
pub fn get_default_export_directory() -> String {
    let dir = default_export_dir();
    let _ = fs::create_dir_all(&dir);
    dir.to_string_lossy().to_string()
}

pub fn sessions_dir() -> PathBuf {
    data_root_dir().join("sessions")
}

pub fn session_dir_checked(session_id: &str) -> Result<PathBuf, String> {
    validate_session_id(session_id)?;
    Ok(sessions_dir().join(session_id))
}

pub fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("data.tmp");
    let seq = STORAGE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = path.with_file_name(format!(".{file_name}.tmp.{}.{seq}", std::process::id()));
    fs::write(&tmp_path, bytes).map_err(|e| e.to_string())?;
    if fs::rename(&tmp_path, path).is_err() {
        let _ = fs::remove_file(path);
        fs::rename(&tmp_path, path).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            e.to_string()
        })?;
    }
    Ok(())
}

#[tauri::command]
pub fn get_data_directory() -> String {
    let root = data_root_dir();
    let _ = fs::create_dir_all(root.join("sessions"));
    root.to_string_lossy().to_string()
}

#[tauri::command]
pub async fn list_sessions_from_disk() -> Result<Vec<serde_json::Value>, String> {
    tokio::task::spawn_blocking(move || {
        let root = sessions_dir();
        if !root.exists() {
            return Ok(Vec::new());
        }
        let mut list = Vec::new();
        let Ok(entries) = fs::read_dir(&root) else {
            return Ok(Vec::new());
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let session_file = path.join("session.json");
            let Ok(raw) = fs::read_to_string(&session_file) else {
                continue;
            };
            let Ok(mut val) = serde_json::from_str::<serde_json::Value>(&raw) else {
                continue;
            };
            let wav_file = path.join("audio.wav");
            if wav_file.exists() {
                if let Some(obj) = val.as_object_mut() {
                    obj.insert(
                        "wavPath".to_string(),
                        serde_json::Value::String(wav_file.to_string_lossy().to_string()),
                    );
                    if let Ok(meta) = fs::metadata(&wav_file) {
                        obj.insert(
                            "wavSizeBytes".to_string(),
                            serde_json::Value::Number(serde_json::Number::from(meta.len())),
                        );
                    }
                }
            }
            list.push(val);
        }

        list.sort_by(|a, b| {
            let ca = a.get("createdAt").and_then(|v| v.as_u64()).unwrap_or(0);
            let cb = b.get("createdAt").and_then(|v| v.as_u64()).unwrap_or(0);
            cb.cmp(&ca)
        });
        Ok(list)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_session_data(
    session_id: String,
    metadata_json: String,
    wav_base64: Option<String>,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let dir = session_dir_checked(&session_id)?;
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let session_file = dir.join("session.json");

        // 保留磁盘上已由 MCP Server 写入的总结字段，避免前端未拉取前将其覆盖为空
        let mut incoming: serde_json::Value =
            serde_json::from_str(&metadata_json).map_err(|e| format!("会话 JSON 格式无效: {e}"))?;
        if let Ok(existing_raw) = fs::read_to_string(&session_file) {
            if let Ok(existing) = serde_json::from_str::<serde_json::Value>(&existing_raw) {
                let incoming_empty = incoming
                    .get("summaryMarkdown")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().is_empty())
                    .unwrap_or(true);
                if incoming_empty {
                    if let Some(disk_md) = existing.get("summaryMarkdown").and_then(|v| v.as_str()) {
                        if !disk_md.trim().is_empty() {
                            if let Some(obj) = incoming.as_object_mut() {
                                obj.insert(
                                    "summaryMarkdown".to_string(),
                                    serde_json::Value::String(disk_md.to_string()),
                                );
                                for field in [
                                    "summaryTemplateId",
                                    "summaryTemplateName",
                                    "summaryMode",
                                    "summaryTargetLanguage",
                                    "summaryUpdatedAt",
                                ] {
                                    if let Some(val) = existing.get(field).cloned() {
                                        obj.insert(field.to_string(), val);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        let merged_json = serde_json::to_string_pretty(&incoming).map_err(|e| e.to_string())?;
        atomic_write_bytes(&session_file, merged_json.as_bytes())?;

        // 若桌面端非 MCP 模式生成了新总结，清理磁盘上可能残留的旧 MCP summary.json，防止焦点同步时旧总结回弹覆盖
        let incoming_summary_md = incoming
            .get("summaryMarkdown")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .unwrap_or("");
        let incoming_summary_mode = incoming
            .get("summaryMode")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !incoming_summary_md.is_empty() && incoming_summary_mode != "mcp-agent" {
            let stale_summary_json = dir.join("summary.json");
            if stale_summary_json.exists() {
                let _ = fs::remove_file(&stale_summary_json);
            }
        }

        if let Some(b64) = wav_base64 {
            let bytes = STANDARD.decode(b64).map_err(|e| e.to_string())?;
            let wav_path = dir.join("audio.wav");
            atomic_write_bytes(&wav_path, &bytes)?;
            return Ok(wav_path.to_string_lossy().to_string());
        }
        Ok(dir.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveQueueItem {
    pub segment_id: String,
    pub translation: String,
    #[serde(default)]
    pub source_text: Option<String>,
}

#[tauri::command]
pub async fn read_session_live_queue(session_id: String) -> Result<Vec<LiveQueueItem>, String> {
    tokio::task::spawn_blocking(move || {
        let dir = session_dir_checked(&session_id)?;
        if !dir.exists() {
            return Ok(Vec::new());
        }

        let mut all_items: Vec<LiveQueueItem> = Vec::new();
        let pid = std::process::id();

        // 1. 兼容旧版单一 live_queue.json
        let legacy_file = dir.join("live_queue.json");
        if legacy_file.exists() {
            let seq = STORAGE_SEQ.fetch_add(1, Ordering::Relaxed);
            let consuming = dir.join(format!("live_queue.consuming.{pid}.{seq}.json"));
            if fs::rename(&legacy_file, &consuming).is_ok() {
                let raw = fs::read_to_string(&consuming).unwrap_or_default();
                let _ = fs::remove_file(&consuming);
                if let Ok(items) = serde_json::from_str::<Vec<LiveQueueItem>>(&raw) {
                    all_items.extend(items);
                }
            }
        }

        // 2. 按文件名时序消费 MCP 写入的独立批次文件 live_queue.batch.<ts>.<pid>.<seq>.json
        let mut batch_files: Vec<PathBuf> = fs::read_dir(&dir)
            .ok()
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .map(|name| name.starts_with("live_queue.batch.") && name.ends_with(".json"))
                    .unwrap_or(false)
            })
            .collect();
        batch_files.sort();

        for batch_path in batch_files {
            let seq = STORAGE_SEQ.fetch_add(1, Ordering::Relaxed);
            let consuming = dir.join(format!("live_queue.consuming.{pid}.{seq}.json"));
            if fs::rename(&batch_path, &consuming).is_ok() {
                let raw = fs::read_to_string(&consuming).unwrap_or_default();
                let _ = fs::remove_file(&consuming);
                if let Ok(items) = serde_json::from_str::<Vec<LiveQueueItem>>(&raw) {
                    all_items.extend(items);
                }
            }
        }

        Ok(all_items)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummarySync {
    pub summary_markdown: String,
    pub summary_template_id: Option<String>,
    pub summary_template_name: Option<String>,
    pub summary_mode: Option<String>,
    pub summary_target_language: Option<String>,
    pub updated_at: Option<u64>,
}

#[tauri::command]
pub async fn read_session_summary(session_id: String) -> Result<Option<SessionSummarySync>, String> {
    tokio::task::spawn_blocking(move || {
        let dir = session_dir_checked(&session_id)?;
        let summary_json_file = dir.join("summary.json");
        let session_file = dir.join("session.json");

        let from_summary_json: Option<SessionSummarySync> = fs::read_to_string(&summary_json_file)
            .ok()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .and_then(|val| {
                let md = val.get("summaryMarkdown").and_then(|v| v.as_str())?;
                if md.trim().is_empty() {
                    return None;
                }
                Some(SessionSummarySync {
                    summary_markdown: md.to_string(),
                    summary_template_id: val
                        .get("summaryTemplateId")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    summary_template_name: val
                        .get("summaryTemplateName")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    summary_mode: Some(
                        val.get("source")
                            .and_then(|v| v.as_str())
                            .unwrap_or("mcp-agent")
                            .to_string(),
                    ),
                    summary_target_language: val
                        .get("summaryTargetLanguage")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    updated_at: val.get("updatedAt").and_then(|v| v.as_u64()),
                })
            });

        let from_session_json: Option<SessionSummarySync> = fs::read_to_string(&session_file)
            .ok()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .and_then(|val| {
                let md = val.get("summaryMarkdown").and_then(|v| v.as_str())?;
                if md.trim().is_empty() {
                    return None;
                }
                Some(SessionSummarySync {
                    summary_markdown: md.to_string(),
                    summary_template_id: val
                        .get("summaryTemplateId")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    summary_template_name: val
                        .get("summaryTemplateName")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    summary_mode: val
                        .get("summaryMode")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    summary_target_language: val
                        .get("summaryTargetLanguage")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    updated_at: val.get("summaryUpdatedAt").and_then(|v| v.as_u64()),
                })
            });

        match (from_summary_json, from_session_json) {
            (Some(mcp_sum), Some(sess_sum)) => {
                // 比较时间戳，保留最新一份（避免旧 summary.json 覆盖桌面端新总结）
                let mcp_ts = mcp_sum.updated_at.unwrap_or(0);
                let sess_ts = sess_sum.updated_at.unwrap_or(0);
                if sess_ts > mcp_ts {
                    return Ok(Some(sess_sum));
                }
                return Ok(Some(mcp_sum));
            }
            (Some(mcp_sum), None) => return Ok(Some(mcp_sum)),
            (None, Some(sess_sum)) => return Ok(Some(sess_sum)),
            (None, None) => {}
        }

        let md_file = dir.join("summary.md");
        if let Ok(md) = fs::read_to_string(&md_file) {
            if !md.trim().is_empty() {
                return Ok(Some(SessionSummarySync {
                    summary_markdown: md,
                    summary_template_id: None,
                    summary_template_name: None,
                    summary_mode: Some("mcp-agent".to_string()),
                    summary_target_language: None,
                    updated_at: None,
                }));
            }
        }
        Ok(None)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn export_session_wav(
    app: AppHandle,
    session_id: String,
    suggested_name: String,
) -> Result<bool, String> {
    let wav_path = session_dir_checked(&session_id)?.join("audio.wav");
    if !wav_path.exists() {
        return Err("本地会话音频文件 audio.wav 不存在".into());
    }

    let safe_stem = sanitize_file_stem(suggested_name.trim_end_matches(".wav"));
    let default_name = format!("{safe_stem}.wav");
    let export_dir = default_export_dir();
    let _ = fs::create_dir_all(&export_dir);

    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_directory(&export_dir)
        .set_file_name(&default_name)
        .add_filter("无损 WAV 音频", &["wav"])
        .save_file(move |picked| {
            let _ = tx.send(picked);
        });

    let picked = rx.await.map_err(|_| "保存对话框通信已取消".to_string())?;
    let Some(file_path) = picked else {
        return Ok(false);
    };
    let dest_path = file_path
        .into_path()
        .map_err(|e| format!("所选保存路径不可写: {e}"))?;

    tokio::task::spawn_blocking(move || {
        fs::copy(&wav_path, &dest_path).map_err(|e| format!("导出 WAV 文件失败: {e}"))?;
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StereoWav16kPayload {
    pub mic_i16_base64: String,
    pub sys_i16_base64: String,
    pub has_stereo: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpInstallPaths {
    pub data_dir: String,
    pub default_mcp_entry: String,
}

/// 跨分块保持小数相位与尾样本的有状态线性重采样器，消除 44.1kHz -> 16kHz 块边界爆音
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
        self.phase = pos - len as f64;
        self.prev_sample = input.last().copied();
    }
}

fn encode_f32_to_i16_base64(samples: &[f32]) -> String {
    if samples.is_empty() {
        return String::new();
    }
    let mut bytes = Vec::with_capacity(samples.len() * 2);
    for &s in samples {
        let clamped = (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
        bytes.extend_from_slice(&clamped.to_le_bytes());
    }
    STANDARD.encode(bytes)
}

#[tauri::command]
pub fn get_mcp_install_paths() -> McpInstallPaths {
    let data_dir = get_data_directory();
    let default_mcp_entry = if let Some(base_dirs) = directories::BaseDirs::new() {
        let mcp_root = if cfg!(target_os = "windows") {
            base_dirs.data_local_dir().join("VisionKitchen").join("mcp")
        } else {
            base_dirs.data_dir().join("VisionKitchen").join("mcp")
        };
        mcp_root
            .join("mcp-server")
            .join("dist")
            .join("index.js")
            .to_string_lossy()
            .to_string()
    } else {
        PathBuf::from("VisionKitchen")
            .join("mcp")
            .join("mcp-server")
            .join("dist")
            .join("index.js")
            .to_string_lossy()
            .to_string()
    };
    McpInstallPaths {
        data_dir,
        default_mcp_entry,
    }
}

fn drain_wav_sample_blocks(
    reader: &mut hound::WavReader<std::io::BufReader<std::fs::File>>,
    spec: WavSpec,
    block_frames: usize,
    mut on_block: impl FnMut(&[f32]) -> Result<(), String>,
) -> Result<(), String> {
    let channels = spec.channels.max(1) as usize;
    let block_samples = block_frames.max(1).saturating_mul(channels);
    let mut buf = Vec::with_capacity(block_samples);
    match spec.sample_format {
        SampleFormat::Int => {
            let shift = spec.bits_per_sample.clamp(1, 32).saturating_sub(1);
            let max_val = ((1_i64 << shift) - 1) as f32;
            let denom = max_val.max(1.0);
            for s in reader.samples::<i32>().filter_map(Result::ok) {
                buf.push(s as f32 / denom);
                if buf.len() >= block_samples {
                    on_block(&buf)?;
                    buf.clear();
                }
            }
        }
        SampleFormat::Float => {
            for s in reader.samples::<f32>().filter_map(Result::ok) {
                buf.push(s);
                if buf.len() >= block_samples {
                    on_block(&buf)?;
                    buf.clear();
                }
            }
        }
    }
    if !buf.is_empty() {
        on_block(&buf)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn read_session_wav_16k_stereo_base64(
    session_id: String,
) -> Result<StereoWav16kPayload, String> {
    tokio::task::spawn_blocking(move || {
        let wav_path = session_dir_checked(&session_id)?.join("audio.wav");
        if !wav_path.exists() {
            return Err("本地会话音频文件 audio.wav 不存在".into());
        }
        let mut reader = hound::WavReader::open(&wav_path)
            .map_err(|e| format!("读取本地音频失败: {e}"))?;
        let spec = reader.spec();
        let channels = spec.channels.max(1) as usize;
        let total_frames = (reader.duration() as usize) / 1;
        let est_16k_frames = ((total_frames as u64)
            .saturating_mul(16000)
            / u64::from(spec.sample_rate.max(1))) as usize;

        let mut mic_16k = Vec::with_capacity(est_16k_frames);
        let mut sys_16k = if channels >= 2 {
            Vec::with_capacity(est_16k_frames)
        } else {
            Vec::new()
        };

        let block_frames = spec.sample_rate.max(1600) as usize;
        let mut mic_block = Vec::with_capacity(block_frames);
        let mut sys_block = Vec::with_capacity(block_frames);
        let mut mic_resampler = StatefulLinearResampler::new(spec.sample_rate, 16000);
        let mut sys_resampler = StatefulLinearResampler::new(spec.sample_rate, 16000);

        drain_wav_sample_blocks(&mut reader, spec, block_frames, |interleaved| {
            mic_block.clear();
            sys_block.clear();
            for frame in interleaved.chunks_exact(channels) {
                mic_block.push(frame[0]);
                if channels >= 2 {
                    sys_block.push(frame[1]);
                }
            }
            mic_resampler.process(&mic_block, &mut mic_16k);
            if channels >= 2 {
                sys_resampler.process(&sys_block, &mut sys_16k);
            }
            Ok(())
        })?;

        Ok(StereoWav16kPayload {
            mic_i16_base64: encode_f32_to_i16_base64(&mic_16k),
            sys_i16_base64: encode_f32_to_i16_base64(&sys_16k),
            has_stereo: channels >= 2,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn read_session_wav_16k_base64(session_id: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let wav_path = session_dir_checked(&session_id)?.join("audio.wav");
        if !wav_path.exists() {
            return Err("本地会话音频文件 audio.wav 不存在".into());
        }
        let mut reader = hound::WavReader::open(&wav_path)
            .map_err(|e| format!("读取本地音频失败: {e}"))?;
        let spec = reader.spec();
        let channels = spec.channels.max(1) as usize;
        let target_rate = 16000_u32;

        let mut cursor = Cursor::new(Vec::<u8>::with_capacity(64 * 1024));
        {
            let out_spec = WavSpec {
                channels: 1,
                sample_rate: target_rate,
                bits_per_sample: 16,
                sample_format: SampleFormat::Int,
            };
            let mut writer = WavWriter::new(&mut cursor, out_spec).map_err(|e| e.to_string())?;
            let block_frames = spec.sample_rate.max(1600) as usize;
            let mut mono_block = Vec::with_capacity(block_frames);
            let mut mono_resampler = StatefulLinearResampler::new(spec.sample_rate, target_rate);
            let mut downsampled = Vec::with_capacity(16000);

            drain_wav_sample_blocks(&mut reader, spec, block_frames, |interleaved| {
                mono_block.clear();
                for frame in interleaved.chunks(channels) {
                    let sum: f32 = frame.iter().copied().sum();
                    mono_block.push(sum / frame.len() as f32);
                }
                downsampled.clear();
                mono_resampler.process(&mono_block, &mut downsampled);
                for &s in &downsampled {
                    let clamped = (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
                    writer.write_sample(clamped).map_err(|e| e.to_string())?;
                }
                Ok(())
            })?;
            writer.finalize().map_err(|e| e.to_string())?;
        }

        Ok(STANDARD.encode(cursor.into_inner()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_session_data(
    state: State<'_, crate::AppRuntimeState>,
    session_id: String,
) -> Result<(), String> {
    if state.audio_manager.active_session_id().as_deref() == Some(session_id.as_str()) {
        return Err("当前会话正在录制中，请先结束录音再删除".into());
    }
    tokio::task::spawn_blocking(move || {
        let dir = session_dir_checked(&session_id)?;
        if dir.exists() {
            fs::remove_dir_all(&dir).map_err(|e| format!("清理本地会话目录失败: {e}"))?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_templates_to_disk(templates_json: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let parsed: serde_json::Value =
            serde_json::from_str(&templates_json).map_err(|e| format!("模板 JSON 无效: {e}"))?;
        if !parsed.is_array() {
            return Err("模板数据必须是 JSON 数组".into());
        }
        let path = data_root_dir().join("templates.json");
        let formatted = serde_json::to_string_pretty(&parsed).map_err(|e| e.to_string())?;
        atomic_write_bytes(&path, formatted.as_bytes())?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Deserialize, Serialize)]
struct LocalSttCommandFile {
    command: String,
}

#[tauri::command]
pub async fn save_local_stt_command(app: AppHandle, command: String) -> Result<bool, String> {
    if !command.trim().is_empty() {
        crate::stt_local::parse_command_args(&command)?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.dialog()
            .message(format!(
                "即将授权并保存本地 STT 执行命令（不含 Shell，仅支持参数列表调用）：\n\n{command}\n\n请确认该命令来源可信。"
            ))
            .title("安全确认 · 保存本地 STT 命令")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancel)
            .show(move |confirmed| {
                let _ = tx.send(confirmed);
            });
        let confirmed = rx.await.unwrap_or(false);
        if !confirmed {
            return Ok(false);
        }
    }

    tokio::task::spawn_blocking(move || {
        let path = data_root_dir().join("local_stt.json");
        let payload = serde_json::to_string_pretty(&LocalSttCommandFile { command })
            .map_err(|e| e.to_string())?;
        atomic_write_bytes(&path, payload.as_bytes())?;
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub fn load_local_stt_command_from_disk() -> Result<String, String> {
    let path = data_root_dir().join("local_stt.json");
    let raw = fs::read_to_string(&path).map_err(|_| {
        "尚未持久化本地 CLI 命令模板，请先在「配置」页面确认并保存 本地命令行 STT 配置".to_string()
    })?;
    let parsed: LocalSttCommandFile = serde_json::from_str(&raw)
        .map_err(|e| format!("读取 local_stt.json 失败: {e}"))?;
    Ok(parsed.command)
}

/// 纯净卸载前置清理：彻底删除应用内部数据目录、WebView 缓存与自启项，不影响 Documents/VoiceKitchen Exports 中已导出的成品文件。
/// 在 macOS 上当 `move_app_to_trash == Some(true)` 时，还会自动把当前 `.app` 移入废纸篓并退出，实现一步纯净卸载。
#[tauri::command]
pub async fn purge_all_local_data(
    app: AppHandle,
    state: State<'_, crate::AppRuntimeState>,
    move_app_to_trash: Option<bool>,
) -> Result<(), String> {
    if state.audio_manager.running.load(Ordering::SeqCst) {
        return Err("正在录音中，请先停止录音后再执行清理或卸载".into());
    }
    tokio::task::spawn_blocking(move || {
        // 先关闭本地 Whisper 常驻服务与日志句柄，避免 Windows 文件句柄占用导致删除失败
        crate::stt_local::shutdown_whisper_server();
        crate::logger::close_file_handle();
        let root = data_root_dir();
        if root.exists() {
            fs::remove_dir_all(&root).map_err(|e| format!("清理应用数据目录失败: {e}"))?;
        }

        #[cfg(target_os = "macos")]
        {
            if let Some(user_dirs) = directories::UserDirs::new() {
                let lib = user_dirs.home_dir().join("Library");
                for dir in [
                    lib.join("Application Support").join("com.visionkitchen.desktop"),
                    lib.join("Caches").join("com.visionkitchen.desktop"),
                    lib.join("WebKit").join("com.visionkitchen.desktop"),
                ] {
                    if dir.exists() {
                        let _ = fs::remove_dir_all(&dir);
                    }
                }
                let launch_agents = lib.join("LaunchAgents");
                if let Ok(entries) = fs::read_dir(&launch_agents) {
                    for entry in entries.flatten() {
                        let p = entry.path();
                        let name = p
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        if name.contains("visionkitchen") && name.ends_with(".plist") {
                            let _ = fs::remove_file(&p);
                        }
                    }
                }
            }
        }

        Ok::<(), String>(())
    })
    .await
    .map_err(|e| e.to_string())??;

    #[cfg(target_os = "macos")]
    if move_app_to_trash.unwrap_or(false) {
        if let Ok(exe) = std::env::current_exe() {
            let bundle_path = exe.ancestors().find(|p| {
                p.extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.eq_ignore_ascii_case("app"))
                    .unwrap_or(false)
            });
            if let Some(app_bundle) = bundle_path {
                let bundle_str = app_bundle.to_string_lossy().to_string();
                let _ = std::process::Command::new("/bin/sh")
                    .arg("-c")
                    .arg(
                        "sleep 0.6; osascript -e 'on run argv' -e 'tell application \"Finder\" to delete POSIX file (item 1 of argv)' -e 'end run' \"$1\" >/dev/null 2>&1 || mv \"$1\" \"$HOME/.Trash/\"",
                    )
                    .arg("vk-uninstall")
                    .arg(&bundle_str)
                    .spawn();
                let app_exit = app.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                    app_exit.exit(0);
                });
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (&app, move_app_to_trash);
    }

    Ok(())
}
