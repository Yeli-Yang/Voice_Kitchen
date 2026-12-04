use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use hound::{SampleFormat, WavSpec, WavWriter};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};

pub fn validate_session_id(session_id: &str) -> Result<(), String> {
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

pub fn data_root_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("VOICE_KITCHEN_DATA_DIR") {
        return PathBuf::from(custom);
    }
    if let Some(proj) = directories::BaseDirs::new() {
        return proj.data_dir().join("VoiceKitchen");
    }
    PathBuf::from("VoiceKitchenData")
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
    let tmp_path = path.with_file_name(format!(".{file_name}.tmp.{}", std::process::id()));
    fs::write(&tmp_path, bytes).map_err(|e| e.to_string())?;
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp_path, path).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn get_data_directory() -> String {
    let root = data_root_dir();
    let _ = fs::create_dir_all(root.join("sessions"));
    root.to_string_lossy().to_string()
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
                                if let Some(tpl) = existing.get("summaryTemplateId").cloned() {
                                    obj.insert("summaryTemplateId".to_string(), tpl);
                                }
                            }
                        }
                    }
                }
            }
        }

        let merged_json = serde_json::to_string_pretty(&incoming).map_err(|e| e.to_string())?;
        atomic_write_bytes(&session_file, merged_json.as_bytes())?;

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
}

#[tauri::command]
pub async fn read_session_live_queue(session_id: String) -> Result<Vec<LiveQueueItem>, String> {
    tokio::task::spawn_blocking(move || {
        let dir = session_dir_checked(&session_id)?;
        let queue_file = dir.join("live_queue.json");
        if !queue_file.exists() {
            return Ok(Vec::new());
        }
        let consuming_file = dir.join(format!("live_queue.consuming.{}.json", std::process::id()));
        if consuming_file.exists() {
            let _ = fs::remove_file(&consuming_file);
        }
        if fs::rename(&queue_file, &consuming_file).is_err() {
            return Ok(Vec::new());
        }
        let raw = fs::read_to_string(&consuming_file).unwrap_or_default();
        let _ = fs::remove_file(&consuming_file);
        let items = serde_json::from_str::<Vec<LiveQueueItem>>(&raw).unwrap_or_default();
        Ok(items)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummarySync {
    pub summary_markdown: String,
    pub summary_template_id: Option<String>,
}

#[tauri::command]
pub async fn read_session_summary(session_id: String) -> Result<Option<SessionSummarySync>, String> {
    tokio::task::spawn_blocking(move || {
        let dir = session_dir_checked(&session_id)?;
        let session_file = dir.join("session.json");
        if let Ok(raw) = fs::read_to_string(&session_file) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(md) = val.get("summaryMarkdown").and_then(|v| v.as_str()) {
                    if !md.trim().is_empty() {
                        return Ok(Some(SessionSummarySync {
                            summary_markdown: md.to_string(),
                            summary_template_id: val
                                .get("summaryTemplateId")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string()),
                        }));
                    }
                }
            }
        }
        let md_file = dir.join("summary.md");
        if let Ok(md) = fs::read_to_string(&md_file) {
            if !md.trim().is_empty() {
                return Ok(Some(SessionSummarySync {
                    summary_markdown: md,
                    summary_template_id: None,
                }));
            }
        }
        Ok(None)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn export_session_wav(session_id: String, dest_path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let wav_path = session_dir_checked(&session_id)?.join("audio.wav");
        if !wav_path.exists() {
            return Err("本地会话音频文件 audio.wav 不存在".into());
        }
        fs::copy(&wav_path, PathBuf::from(&dest_path))
            .map_err(|e| format!("导出 WAV 文件失败: {e}"))?;
        Ok(())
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

        let floats: Vec<f32> = match spec.sample_format {
            SampleFormat::Int => {
                let max_val = ((1_i64 << (spec.bits_per_sample.saturating_sub(1))) - 1) as f32;
                reader
                    .samples::<i32>()
                    .filter_map(Result::ok)
                    .map(|s| s as f32 / max_val.max(1.0))
                    .collect()
            }
            SampleFormat::Float => reader.samples::<f32>().filter_map(Result::ok).collect(),
        };

        let mut mono = Vec::with_capacity(floats.len() / channels + 1);
        for frame in floats.chunks(channels) {
            let sum: f32 = frame.iter().copied().sum();
            mono.push(sum / frame.len() as f32);
        }

        // 降至 16kHz 单声道 16-bit WAV 供多模态 AI 总结直传（大幅缩减载荷）
        let target_rate = 16000_u32;
        let resampled: Vec<f32> = if spec.sample_rate == target_rate || mono.is_empty() {
            mono
        } else {
            let ratio = spec.sample_rate as f64 / target_rate as f64;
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
        };

        let mut cursor = Cursor::new(Vec::<u8>::with_capacity(resampled.len() * 2 + 64));
        {
            let out_spec = WavSpec {
                channels: 1,
                sample_rate: target_rate,
                bits_per_sample: 16,
                sample_format: SampleFormat::Int,
            };
            let mut writer = WavWriter::new(&mut cursor, out_spec).map_err(|e| e.to_string())?;
            for s in resampled {
                let clamped = (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
                writer.write_sample(clamped).map_err(|e| e.to_string())?;
            }
            writer.finalize().map_err(|e| e.to_string())?;
        }

        Ok(STANDARD.encode(cursor.into_inner()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_session_data(session_id: String) -> Result<(), String> {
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
pub async fn save_local_stt_command(command: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let path = data_root_dir().join("local_stt.json");
        let payload = serde_json::to_string_pretty(&LocalSttCommandFile { command })
            .map_err(|e| e.to_string())?;
        atomic_write_bytes(&path, payload.as_bytes())?;
        Ok(())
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
