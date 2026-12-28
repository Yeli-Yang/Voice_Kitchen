use crate::audio::resampler::StatefulResampler;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use hound::{SampleFormat, WavSpec, WavWriter};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, State};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

static STORAGE_SEQ: AtomicU64 = AtomicU64::new(1);
static SESSION_LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();

fn session_write_lock(session_id: &str) -> Arc<Mutex<()>> {
    let map = SESSION_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .entry(session_id.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

fn release_session_lock_entry(session_id: &str) {
    if let Some(map) = SESSION_LOCKS.get() {
        if let Ok(mut guard) = map.lock() {
            if let Some(lock) = guard.get(session_id) {
                if Arc::strong_count(lock) <= 1 {
                    guard.remove(session_id);
                }
            }
        }
    }
}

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
        "voice-kitchen-audio".to_string()
    } else {
        trimmed.to_string()
    }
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

/// 专属成品导出目录（独立于应用内部数据，卸载时 100% 保留）：Documents/VoiceKitchen Exports
pub fn default_export_dir() -> PathBuf {
    if let Some(user_dirs) = directories::UserDirs::new() {
        if let Some(doc) = user_dirs.document_dir() {
            return doc.join("VoiceKitchen Exports");
        }
        return user_dirs
            .home_dir()
            .join("Documents")
            .join("VoiceKitchen Exports");
    }
    PathBuf::from("VoiceKitchen Exports")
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

#[cfg(target_os = "windows")]
fn win32_replace_file(src: &Path, dst: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;

    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(
            lpExistingFileName: *const u16,
            lpNewFileName: *const u16,
            dwFlags: u32,
        ) -> i32;
    }

    let src_w: Vec<u16> = src.as_os_str().encode_wide().chain(Some(0)).collect();
    let dst_w: Vec<u16> = dst.as_os_str().encode_wide().chain(Some(0)).collect();
    let ok = unsafe {
        MoveFileExW(
            src_w.as_ptr(),
            dst_w.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

/// 原子替换目标文件（Windows 使用 MoveFileExW + 短退避重试，严禁先删旧文件制造真空窗口）。
pub fn atomic_replace_file(tmp_path: &Path, dest_path: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        const RETRY_CODES: [i32; 3] = [5, 32, 33]; // ACCESS_DENIED, SHARING_VIOLATION, LOCK_VIOLATION
        let mut last_err = None;
        for attempt in 0..5_u64 {
            match win32_replace_file(tmp_path, dest_path) {
                Ok(()) => return Ok(()),
                Err(err) => {
                    let retryable = err
                        .raw_os_error()
                        .map(|code| RETRY_CODES.contains(&code))
                        .unwrap_or(false);
                    last_err = Some(err);
                    if retryable && attempt < 4 {
                        std::thread::sleep(std::time::Duration::from_millis(20 * (attempt + 1)));
                        continue;
                    }
                    break;
                }
            }
        }
        let _ = fs::remove_file(tmp_path);
        return Err(last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "原子替换文件失败".to_string()));
    }

    #[cfg(not(target_os = "windows"))]
    {
        fs::rename(tmp_path, dest_path).map_err(|e| {
            let _ = fs::remove_file(tmp_path);
            e.to_string()
        })
    }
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
    atomic_replace_file(&tmp_path, path)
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
        let session_lock = session_write_lock(&session_id);
        let _write_guard = session_lock.lock().unwrap_or_else(|e| e.into_inner());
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
pub struct WavChunk16kResult {
    pub sample_rate: u32,
    pub channels: u16,
    pub total_frames: u64,
    pub offset_frames: u64,
    pub frame_count: usize,
    pub eof: bool,
    pub mic_i16_base64: String,
    pub sys_i16_base64: String,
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

fn push_f32_as_i16_le(samples: &[f32], out_bytes: &mut Vec<u8>) {
    out_bytes.reserve(samples.len().saturating_mul(2));
    for &s in samples {
        let clamped = (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
        out_bytes.extend_from_slice(&clamped.to_le_bytes());
    }
}

fn push_f32_as_i16_le_capped(samples: &[f32], out_bytes: &mut Vec<u8>, max_frames: usize) {
    let cur_frames = out_bytes.len() / 2;
    let rem = max_frames.saturating_sub(cur_frames);
    if rem == 0 {
        return;
    }
    push_f32_as_i16_le(&samples[..samples.len().min(rem)], out_bytes);
}

fn read_wav_chunk_16k_stereo_from_path(
    wav_path: &Path,
    offset_frames: u64,
    max_frames: usize,
) -> Result<WavChunk16kResult, String> {
    const DEFAULT_CHUNK_FRAMES: usize = 960_000; // 60s @ 16kHz
    const MAX_CHUNK_FRAMES: usize = 960_000;
    const TARGET_RATE: u32 = 16_000;

    if !wav_path.exists() {
        return Err("本地会话音频文件 audio.wav 不存在".into());
    }
    let clamped_max = if max_frames == 0 {
        DEFAULT_CHUNK_FRAMES
    } else {
        max_frames.clamp(1, MAX_CHUNK_FRAMES)
    };

    let mut reader =
        hound::WavReader::open(wav_path).map_err(|e| format!("读取本地音频失败: {e}"))?;
    let spec = reader.spec();
    let channels = spec.channels.max(1);
    let ch_usize = channels as usize;
    let src_rate = spec.sample_rate.max(1);
    let src_total_frames = u64::from(reader.duration());

    let total_frames: u64 = if src_rate == TARGET_RATE {
        src_total_frames
    } else if src_rate == 48_000 {
        src_total_frames / 3
    } else {
        ((src_total_frames as u128).saturating_mul(u128::from(TARGET_RATE)) / u128::from(src_rate))
            as u64
    };

    if total_frames == 0 || offset_frames >= total_frames {
        return Ok(WavChunk16kResult {
            sample_rate: TARGET_RATE,
            channels,
            total_frames,
            offset_frames,
            frame_count: 0,
            eof: true,
            mic_i16_base64: String::new(),
            sys_i16_base64: String::new(),
        });
    }

    let want_frames = (total_frames - offset_frames).min(clamped_max as u64) as usize;
    let mut mic_bytes: Vec<u8> = Vec::with_capacity(want_frames.saturating_mul(2));
    let mut sys_bytes: Vec<u8> = if ch_usize >= 2 {
        Vec::with_capacity(want_frames.saturating_mul(2))
    } else {
        Vec::new()
    };

    if src_rate == TARGET_RATE {
        let seek_pos = u32::try_from(offset_frames)
            .map_err(|_| "音频帧偏移超出 32 位 WAV 索引范围".to_string())?;
        reader
            .seek(seek_pos)
            .map_err(|e| format!("定位 WAV 偏移失败: {e}"))?;
        let samples_to_read = want_frames.saturating_mul(ch_usize);
        match spec.sample_format {
            SampleFormat::Int if spec.bits_per_sample == 16 => {
                let mut iter = reader.samples::<i16>().take(samples_to_read);
                let mut frame_buf = [0_i16; 8];
                'outer_i16: loop {
                    for slot in frame_buf.iter_mut().take(ch_usize.min(8)) {
                        match iter.next() {
                            Some(Ok(v)) => *slot = v,
                            _ => break 'outer_i16,
                        }
                    }
                    for _ in 8..ch_usize {
                        if iter.next().is_none() {
                            break 'outer_i16;
                        }
                    }
                    mic_bytes.extend_from_slice(&frame_buf[0].to_le_bytes());
                    if ch_usize >= 2 {
                        sys_bytes.extend_from_slice(&frame_buf[1].to_le_bytes());
                    }
                }
            }
            SampleFormat::Int => {
                let shift = spec.bits_per_sample.clamp(1, 32).saturating_sub(1);
                let denom = (((1_i64 << shift) - 1) as f32).max(1.0);
                let mut iter = reader.samples::<i32>().take(samples_to_read);
                let mut frame_buf = [0.0_f32; 8];
                'outer_i32: loop {
                    for slot in frame_buf.iter_mut().take(ch_usize.min(8)) {
                        match iter.next() {
                            Some(Ok(v)) => *slot = v as f32 / denom,
                            _ => break 'outer_i32,
                        }
                    }
                    for _ in 8..ch_usize {
                        if iter.next().is_none() {
                            break 'outer_i32;
                        }
                    }
                    let l = (frame_buf[0].clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
                    mic_bytes.extend_from_slice(&l.to_le_bytes());
                    if ch_usize >= 2 {
                        let r = (frame_buf[1].clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
                        sys_bytes.extend_from_slice(&r.to_le_bytes());
                    }
                }
            }
            SampleFormat::Float => {
                let mut iter = reader.samples::<f32>().take(samples_to_read);
                let mut frame_buf = [0.0_f32; 8];
                'outer_f32: loop {
                    for slot in frame_buf.iter_mut().take(ch_usize.min(8)) {
                        match iter.next() {
                            Some(Ok(v)) => *slot = v,
                            _ => break 'outer_f32,
                        }
                    }
                    for _ in 8..ch_usize {
                        if iter.next().is_none() {
                            break 'outer_f32;
                        }
                    }
                    let l = (frame_buf[0].clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
                    mic_bytes.extend_from_slice(&l.to_le_bytes());
                    if ch_usize >= 2 {
                        let r = (frame_buf[1].clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
                        sys_bytes.extend_from_slice(&r.to_le_bytes());
                    }
                }
            }
        }
    } else {
        // 历史 48kHz 按精确 3 倍帧偏移 seek，其他采样率按比例 seek，统一走有状态抗混叠重采样器
        let src_offset: u64 = if src_rate == 48_000 {
            offset_frames.saturating_mul(3)
        } else {
            ((offset_frames as u128).saturating_mul(u128::from(src_rate)) / u128::from(TARGET_RATE))
                as u64
        };
        if src_offset >= src_total_frames {
            return Ok(WavChunk16kResult {
                sample_rate: TARGET_RATE,
                channels,
                total_frames,
                offset_frames,
                frame_count: 0,
                eof: true,
                mic_i16_base64: String::new(),
                sys_i16_base64: String::new(),
            });
        }
        let seek_pos = u32::try_from(src_offset)
            .map_err(|_| "源音频帧偏移超出 32 位 WAV 索引范围".to_string())?;
        reader
            .seek(seek_pos)
            .map_err(|e| format!("定位源 WAV 偏移失败: {e}"))?;

        let src_margin = ((src_rate as f64 / TARGET_RATE as f64).ceil() as u64).saturating_add(4);
        let src_limit: u64 = if src_rate == 48_000 {
            (want_frames as u64).saturating_mul(3)
        } else {
            (((want_frames as u128).saturating_mul(u128::from(src_rate)))
                .div_ceil(u128::from(TARGET_RATE)) as u64)
                .saturating_add(src_margin)
        }
        .min(src_total_frames.saturating_sub(src_offset));

        let block_frames: usize = 16_384;
        let mut mic_block = Vec::with_capacity(block_frames);
        let mut sys_block = Vec::with_capacity(if ch_usize >= 2 { block_frames } else { 0 });
        let mut mic_out = Vec::with_capacity(block_frames);
        let mut sys_out = Vec::with_capacity(if ch_usize >= 2 { block_frames } else { 0 });
        let mut mic_resampler = StatefulResampler::new(src_rate, TARGET_RATE);
        let mut sys_resampler = StatefulResampler::new(src_rate, TARGET_RATE);
        let mut src_frames_read: u64 = 0;

        let mut flush_block = |mic_blk: &mut Vec<f32>,
                               sys_blk: &mut Vec<f32>,
                               mic_dst: &mut Vec<u8>,
                               sys_dst: &mut Vec<u8>| {
            if mic_blk.is_empty() {
                return;
            }
            mic_out.clear();
            mic_resampler.process(mic_blk, &mut mic_out);
            push_f32_as_i16_le_capped(&mic_out, mic_dst, want_frames);
            if ch_usize >= 2 {
                sys_out.clear();
                sys_resampler.process(sys_blk, &mut sys_out);
                push_f32_as_i16_le_capped(&sys_out, sys_dst, want_frames);
            }
            mic_blk.clear();
            sys_blk.clear();
        };

        let samples_cap = src_limit.saturating_mul(ch_usize as u64) as usize;
        match spec.sample_format {
            SampleFormat::Int => {
                let shift = spec.bits_per_sample.clamp(1, 32).saturating_sub(1);
                let denom = (((1_i64 << shift) - 1) as f32).max(1.0);
                let mut iter = reader.samples::<i32>().take(samples_cap);
                let mut frame_buf = [0.0_f32; 8];
                'res_i32: while src_frames_read < src_limit && mic_bytes.len() / 2 < want_frames {
                    for slot in frame_buf.iter_mut().take(ch_usize.min(8)) {
                        match iter.next() {
                            Some(Ok(v)) => *slot = v as f32 / denom,
                            _ => break 'res_i32,
                        }
                    }
                    for _ in 8..ch_usize {
                        if iter.next().is_none() {
                            break 'res_i32;
                        }
                    }
                    src_frames_read += 1;
                    mic_block.push(frame_buf[0]);
                    if ch_usize >= 2 {
                        sys_block.push(frame_buf[1]);
                    }
                    if mic_block.len() >= block_frames {
                        flush_block(&mut mic_block, &mut sys_block, &mut mic_bytes, &mut sys_bytes);
                    }
                }
            }
            SampleFormat::Float => {
                let mut iter = reader.samples::<f32>().take(samples_cap);
                let mut frame_buf = [0.0_f32; 8];
                'res_f32: while src_frames_read < src_limit && mic_bytes.len() / 2 < want_frames {
                    for slot in frame_buf.iter_mut().take(ch_usize.min(8)) {
                        match iter.next() {
                            Some(Ok(v)) => *slot = v,
                            _ => break 'res_f32,
                        }
                    }
                    for _ in 8..ch_usize {
                        if iter.next().is_none() {
                            break 'res_f32;
                        }
                    }
                    src_frames_read += 1;
                    mic_block.push(frame_buf[0]);
                    if ch_usize >= 2 {
                        sys_block.push(frame_buf[1]);
                    }
                    if mic_block.len() >= block_frames {
                        flush_block(&mut mic_block, &mut sys_block, &mut mic_bytes, &mut sys_bytes);
                    }
                }
            }
        }
        flush_block(&mut mic_block, &mut sys_block, &mut mic_bytes, &mut sys_bytes);

        if src_offset + src_frames_read >= src_total_frames && mic_bytes.len() / 2 < want_frames {
            mic_out.clear();
            mic_resampler.flush(&mut mic_out);
            push_f32_as_i16_le_capped(&mic_out, &mut mic_bytes, want_frames);
            if ch_usize >= 2 {
                sys_out.clear();
                sys_resampler.flush(&mut sys_out);
                push_f32_as_i16_le_capped(&sys_out, &mut sys_bytes, want_frames);
            }
        }
    }

    let frame_count = if ch_usize >= 2 {
        (mic_bytes.len() / 2).min(sys_bytes.len() / 2)
    } else {
        mic_bytes.len() / 2
    };
    mic_bytes.truncate(frame_count * 2);
    if ch_usize >= 2 {
        sys_bytes.truncate(frame_count * 2);
    }

    let mic_i16_base64 = if mic_bytes.is_empty() {
        String::new()
    } else {
        STANDARD.encode(&mic_bytes)
    };
    drop(mic_bytes);

    let sys_i16_base64 = if sys_bytes.is_empty() {
        String::new()
    } else {
        STANDARD.encode(&sys_bytes)
    };
    drop(sys_bytes);

    let eof = frame_count == 0 || offset_frames.saturating_add(frame_count as u64) >= total_frames;

    Ok(WavChunk16kResult {
        sample_rate: TARGET_RATE,
        channels,
        total_frames,
        offset_frames,
        frame_count,
        eof,
        mic_i16_base64,
        sys_i16_base64,
    })
}

#[tauri::command]
pub async fn read_session_wav_chunk_16k_stereo(
    session_id: String,
    offset_frames: u64,
    max_frames: usize,
) -> Result<WavChunk16kResult, String> {
    tokio::task::spawn_blocking(move || {
        let wav_path = session_dir_checked(&session_id)?.join("audio.wav");
        read_wav_chunk_16k_stereo_from_path(&wav_path, offset_frames, max_frames)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn get_mcp_install_paths() -> McpInstallPaths {
    let data_dir = get_data_directory();
    let default_mcp_entry = if let Some(base_dirs) = directories::BaseDirs::new() {
        let mcp_root = if cfg!(target_os = "windows") {
            base_dirs.data_local_dir().join("VoiceKitchen").join("mcp")
        } else {
            base_dirs.data_dir().join("VoiceKitchen").join("mcp")
        };
        mcp_root
            .join("mcp-server")
            .join("dist")
            .join("index.js")
            .to_string_lossy()
            .to_string()
    } else {
        PathBuf::from("VoiceKitchen")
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
        let total_frames = reader.duration() as usize;
        let est_16k_frames = ((total_frames as u64)
            .saturating_mul(16000)
            / u64::from(spec.sample_rate.max(1))) as usize;

        // 直接量化为 i16 LE 字节并在编码单轨后立即 drop，避免 f32 与双轨缓冲同时驻留内存
        let mut mic_bytes = Vec::with_capacity(est_16k_frames.saturating_mul(2));
        let mut sys_bytes = if channels >= 2 {
            Vec::with_capacity(est_16k_frames.saturating_mul(2))
        } else {
            Vec::new()
        };

        let block_frames = spec.sample_rate.max(1600) as usize;
        let mut mic_block = Vec::with_capacity(block_frames);
        let mut sys_block = Vec::with_capacity(if channels >= 2 { block_frames } else { 0 });
        let mut mic_out = Vec::with_capacity(16000);
        let mut sys_out = Vec::with_capacity(if channels >= 2 { 16000 } else { 0 });
        let mut mic_resampler = StatefulResampler::new(spec.sample_rate, 16000);
        let mut sys_resampler = StatefulResampler::new(spec.sample_rate, 16000);

        drain_wav_sample_blocks(&mut reader, spec, block_frames, |interleaved| {
            mic_block.clear();
            sys_block.clear();
            for frame in interleaved.chunks_exact(channels) {
                mic_block.push(frame[0]);
                if channels >= 2 {
                    sys_block.push(frame[1]);
                }
            }
            mic_out.clear();
            mic_resampler.process(&mic_block, &mut mic_out);
            push_f32_as_i16_le(&mic_out, &mut mic_bytes);
            if channels >= 2 {
                sys_out.clear();
                sys_resampler.process(&sys_block, &mut sys_out);
                push_f32_as_i16_le(&sys_out, &mut sys_bytes);
            }
            Ok(())
        })?;

        mic_out.clear();
        mic_resampler.flush(&mut mic_out);
        push_f32_as_i16_le(&mic_out, &mut mic_bytes);
        if channels >= 2 {
            sys_out.clear();
            sys_resampler.flush(&mut sys_out);
            push_f32_as_i16_le(&sys_out, &mut sys_bytes);
        }
        drop(mic_block);
        drop(sys_block);
        drop(mic_out);
        drop(sys_out);

        let mic_i16_base64 = if mic_bytes.is_empty() {
            String::new()
        } else {
            STANDARD.encode(&mic_bytes)
        };
        drop(mic_bytes);

        let sys_i16_base64 = if sys_bytes.is_empty() {
            String::new()
        } else {
            STANDARD.encode(&sys_bytes)
        };
        drop(sys_bytes);

        Ok(StereoWav16kPayload {
            mic_i16_base64,
            sys_i16_base64,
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
            let mut mono_resampler = StatefulResampler::new(spec.sample_rate, target_rate);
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
            downsampled.clear();
            mono_resampler.flush(&mut downsampled);
            for &s in &downsampled {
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
pub async fn delete_session_data(
    state: State<'_, crate::AppRuntimeState>,
    session_id: String,
) -> Result<(), String> {
    if state.audio_manager.active_session_id().as_deref() == Some(session_id.as_str()) {
        return Err("当前会话正在录制中，请先结束录音再删除".into());
    }
    tokio::task::spawn_blocking(move || {
        let dir = session_dir_checked(&session_id)?;
        let session_lock = session_write_lock(&session_id);
        let _write_guard = session_lock.lock().unwrap_or_else(|e| e.into_inner());
        if dir.exists() {
            fs::remove_dir_all(&dir).map_err(|e| format!("清理本地会话目录失败: {e}"))?;
        }
        drop(_write_guard);
        drop(session_lock);
        release_session_lock_entry(&session_id);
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
    let _ = app.autolaunch().disable();
    tokio::task::spawn_blocking(move || {
        // 先关闭本地 Whisper 常驻服务与日志句柄，避免 Windows 文件句柄占用导致删除失败
        crate::stt_local::shutdown_whisper_server();
        crate::logger::close_file_handle();
        let root = data_root_dir();
        if root.exists() {
            fs::remove_dir_all(&root).map_err(|e| format!("清理应用数据目录失败: {e}"))?;
        }

        #[cfg(target_os = "windows")]
        {
            if let Some(base_dirs) = directories::BaseDirs::new() {
                let local_vk = base_dirs.data_local_dir().join("VoiceKitchen");
                let local_mcp = local_vk.join("mcp");
                if local_mcp.exists() {
                    let _ = fs::remove_dir_all(&local_mcp);
                }
                // 若 %LOCALAPPDATA%\VoiceKitchen 下已无其他文件则顺手清理空目录
                if local_vk.exists() {
                    let _ = fs::remove_dir(&local_vk);
                }
            }
            // 兜底删除 HKCU Run 自启注册表项，避免插件未命中键名时遗留
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            let _ = std::process::Command::new("reg")
                .args([
                    "delete",
                    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                    "/v",
                    "VoiceKitchen",
                    "/f",
                ])
                .creation_flags(CREATE_NO_WINDOW)
                .status();
        }

        #[cfg(target_os = "macos")]
        {
            if let Some(user_dirs) = directories::UserDirs::new() {
                let lib = user_dirs.home_dir().join("Library");
                for dir in [
                    lib.join("Application Support").join("com.voicekitchen.desktop"),
                    lib.join("Caches").join("com.voicekitchen.desktop"),
                    lib.join("WebKit").join("com.voicekitchen.desktop"),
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
                        if name.contains("voicekitchen") && name.ends_with(".plist") {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn write_sample_wav(
        path: &Path,
        sample_rate: u32,
        channels: u16,
        frames: usize,
        gen: impl Fn(usize, u16) -> i16,
    ) {
        let spec = WavSpec {
            channels,
            sample_rate,
            bits_per_sample: 16,
            sample_format: SampleFormat::Int,
        };
        let mut writer = WavWriter::create(path, spec).unwrap();
        for f in 0..frames {
            for ch in 0..channels {
                writer.write_sample(gen(f, ch)).unwrap();
            }
        }
        writer.finalize().unwrap();
    }

    #[test]
    fn streams_16k_stereo_wav_in_exact_chunks_with_eof() {
        let tmp = std::env::temp_dir().join(format!("vk_chunk16k_test_{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp);
        let wav_path = tmp.join("stereo16k.wav");
        let total = 35_000_usize;
        write_sample_wav(&wav_path, 16_000, 2, total, |f, ch| {
            if ch == 0 {
                (f % 1000) as i16
            } else {
                -((f % 1000) as i16)
            }
        });

        let c1 = read_wav_chunk_16k_stereo_from_path(&wav_path, 0, 16_000).unwrap();
        assert_eq!(c1.sample_rate, 16_000);
        assert_eq!(c1.channels, 2);
        assert_eq!(c1.total_frames, 35_000);
        assert_eq!(c1.offset_frames, 0);
        assert_eq!(c1.frame_count, 16_000);
        assert!(!c1.eof);
        let mic1 = STANDARD.decode(&c1.mic_i16_base64).unwrap();
        let sys1 = STANDARD.decode(&c1.sys_i16_base64).unwrap();
        assert_eq!(mic1.len(), 16_000 * 2);
        assert_eq!(sys1.len(), 16_000 * 2);
        assert_eq!(i16::from_le_bytes([mic1[0], mic1[1]]), 0);
        assert_eq!(i16::from_le_bytes([mic1[2], mic1[3]]), 1);
        assert_eq!(i16::from_le_bytes([sys1[2], sys1[3]]), -1);

        let c2 = read_wav_chunk_16k_stereo_from_path(&wav_path, 16_000, 16_000).unwrap();
        assert_eq!(c2.frame_count, 16_000);
        assert!(!c2.eof);

        let c3 = read_wav_chunk_16k_stereo_from_path(&wav_path, 32_000, 16_000).unwrap();
        assert_eq!(c3.frame_count, 3_000);
        assert!(c3.eof);

        let c4 = read_wav_chunk_16k_stereo_from_path(&wav_path, 35_000, 16_000).unwrap();
        assert_eq!(c4.frame_count, 0);
        assert!(c4.eof);
        assert!(c4.mic_i16_base64.is_empty());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn streams_legacy_48k_stereo_wav_with_3x_seek_and_resampling() {
        let tmp = std::env::temp_dir().join(format!("vk_chunk48k_test_{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp);
        let wav_path = tmp.join("stereo48k.wav");
        // 1.5s @ 48kHz = 72,000 source frames -> 24,000 frames @ 16kHz
        write_sample_wav(&wav_path, 48_000, 2, 72_000, |_, ch| {
            if ch == 0 {
                12_000
            } else {
                -8_000
            }
        });

        let c1 = read_wav_chunk_16k_stereo_from_path(&wav_path, 0, 16_000).unwrap();
        assert_eq!(c1.total_frames, 24_000);
        assert_eq!(c1.frame_count, 16_000);
        assert!(!c1.eof);
        let mic1 = STANDARD.decode(&c1.mic_i16_base64).unwrap();
        let sys1 = STANDARD.decode(&c1.sys_i16_base64).unwrap();
        let l0 = i16::from_le_bytes([mic1[0], mic1[1]]);
        let r0 = i16::from_le_bytes([sys1[0], sys1[1]]);
        assert!((l0 - 12_000).abs() <= 4);
        assert!((r0 - (-8_000)).abs() <= 4);

        let c2 = read_wav_chunk_16k_stereo_from_path(&wav_path, 16_000, 16_000).unwrap();
        assert_eq!(c2.frame_count, 8_000);
        assert!(c2.eof);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn atomic_write_bytes_replaces_existing_file_without_vanishing() {
        let tmp = std::env::temp_dir().join(format!("vk_atomic_write_{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp);
        let target = tmp.join("session.json");
        atomic_write_bytes(&target, br#"{"v":1}"#).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), r#"{"v":1}"#);
        atomic_write_bytes(&target, br#"{"v":2}"#).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), r#"{"v":2}"#);
        let _ = fs::remove_dir_all(&tmp);
    }
}
