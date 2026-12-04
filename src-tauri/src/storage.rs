use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::Deserialize;
use std::fs;
use std::path::PathBuf;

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

#[tauri::command]
pub fn get_data_directory() -> String {
    let root = data_root_dir();
    let _ = fs::create_dir_all(root.join("sessions"));
    root.to_string_lossy().to_string()
}

#[tauri::command]
pub fn save_session_data(
    session_id: String,
    metadata_json: String,
    wav_base64: Option<String>,
) -> Result<String, String> {
    let dir = sessions_dir().join(&session_id);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    fs::write(dir.join("session.json"), metadata_json).map_err(|e| e.to_string())?;

    if let Some(b64) = wav_base64 {
        let bytes = STANDARD.decode(b64).map_err(|e| e.to_string())?;
        let wav_path = dir.join("audio.wav");
        fs::write(&wav_path, bytes).map_err(|e| e.to_string())?;
        return Ok(wav_path.to_string_lossy().to_string());
    }
    Ok(dir.to_string_lossy().to_string())
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveQueueItem {
    pub segment_id: String,
    pub translation: String,
}

#[tauri::command]
pub fn read_session_live_queue(session_id: String) -> Vec<LiveQueueItem> {
    let queue_file = sessions_dir().join(session_id).join("live_queue.json");
    if let Ok(raw) = fs::read_to_string(queue_file) {
        if let Ok(items) = serde_json::from_str::<Vec<LiveQueueItem>>(&raw) {
            return items;
        }
    }
    Vec::new()
}
