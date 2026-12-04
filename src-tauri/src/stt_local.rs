use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use std::fs;
use std::process::Command;
use tauri::{AppHandle, Manager};

#[tauri::command]
pub fn run_local_stt(
    app: AppHandle,
    provider: String,
    wav_base64: String,
    language: String,
    model: String,
    command: String,
    prompt_hint: String,
) -> Result<String, String> {
    let wav_bytes = STANDARD.decode(wav_base64).map_err(|e| e.to_string())?;
    let temp_dir = std::env::temp_dir().join("voice_kitchen_stt");
    fs::create_dir_all(&temp_dir).map_err(|e| e.to_string())?;
    let wav_file = temp_dir.join(format!("chunk-{}.wav", std::process::id()));
    fs::write(&wav_file, wav_bytes).map_err(|e| e.to_string())?;

    let wav_str = wav_file.to_string_lossy().to_string();

    if provider == "local-command" {
        if command.trim().is_empty() {
            return Err("未配置本地命令模板".into());
        }
        let expanded = command
            .replace("{input_wav}", &wav_str)
            .replace("{language}", &language);
        let output = if cfg!(target_os = "windows") {
            Command::new("cmd").args(["/C", &expanded]).output()
        } else {
            Command::new("sh").args(["-c", &expanded]).output()
        }
        .map_err(|e| format!("执行本地命令失败: {e}"))?;

        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).to_string());
        }
        return Ok(String::from_utf8_lossy(&output.stdout).trim().to_string());
    }

    if provider == "faster-whisper" {
        let py_script = format!(
            "from faster_whisper import WhisperModel; m = WhisperModel({:?}, compute_type='int8'); segs, _ = m.transcribe({:?}, language={:?}); print(''.join(s.text for s in segs))",
            if model.is_empty() { "base" } else { &model },
            wav_str,
            language
        );
        let output = Command::new("python")
            .args(["-c", &py_script])
            .output()
            .map_err(|e| format!("调用 faster-whisper 失败: {e}"))?;
        if !output.status.success() {
            return Err(format!(
                "faster-whisper 运行失败（请确认已安装 pip install faster-whisper）: {}",
                String::from_utf8_lossy(&output.stderr)
            ));
        }
        return Ok(String::from_utf8_lossy(&output.stdout).trim().to_string());
    }

    // 内置 whisper.cpp (whisper-cli + ggml-base-q5_1.bin)
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("无法获取资源目录: {e}"))?;
    let model_name = if model.ends_with(".bin") {
        model
    } else {
        format!("{model}.bin")
    };
    let model_path = resource_dir.join("resources").join("models").join(&model_name);
    if !model_path.exists() {
        return Err(format!(
            "本地 Whisper 模型尚未就绪 ({})，请在桌面构建前运行 npm run fetch:whisper 或在设置中下载模型。",
            model_path.display()
        ));
    }

    let bin_name = if cfg!(target_os = "windows") {
        "whisper-cli.exe"
    } else {
        "whisper-cli"
    };
    let mut args = vec![
        "-m".to_string(),
        model_path.to_string_lossy().to_string(),
        "-f".to_string(),
        wav_str,
        "-l".to_string(),
        language,
        "--no-timestamps".to_string(),
    ];
    if !prompt_hint.trim().is_empty() {
        args.push("--prompt".to_string());
        args.push(prompt_hint);
    }

    let output = Command::new(bin_name)
        .args(&args)
        .output()
        .map_err(|e| format!("调用 {bin_name} 失败: {e}"))?;

    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}
