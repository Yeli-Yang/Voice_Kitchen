use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{AppHandle, Manager};

static STT_CHUNK_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn find_whisper_cli(app: &AppHandle) -> Option<PathBuf> {
    let bin_name = if cfg!(target_os = "windows") {
        "whisper-cli.exe"
    } else {
        "whisper-cli"
    };

    if let Ok(res_dir) = app.path().resource_dir() {
        for candidate in [
            res_dir.join("resources").join("binaries").join(bin_name),
            res_dir.join("binaries").join(bin_name),
            res_dir.join(bin_name),
        ] {
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }

    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(parent) = exe_path.parent() {
            for candidate in [
                parent.join("binaries").join(bin_name),
                parent.join(bin_name),
            ] {
                if candidate.exists() {
                    return Some(candidate);
                }
            }
        }
    }

    Some(PathBuf::from(bin_name))
}

#[tauri::command]
pub async fn run_local_stt(
    app: AppHandle,
    provider: String,
    wav_base64: String,
    language: String,
    model: String,
    _command: String,
    prompt_hint: String,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let wav_bytes = STANDARD.decode(wav_base64).map_err(|e| e.to_string())?;
        let temp_dir = std::env::temp_dir().join("voice_kitchen_stt");
        fs::create_dir_all(&temp_dir).map_err(|e| e.to_string())?;
        let seq = STT_CHUNK_SEQ.fetch_add(1, Ordering::Relaxed);
        let wav_file = temp_dir.join(format!("chunk-{}-{seq}.wav", std::process::id()));
        fs::write(&wav_file, wav_bytes).map_err(|e| e.to_string())?;
        let _guard = TempFileGuard(wav_file.clone());

        let wav_str = wav_file.to_string_lossy().to_string();

        if provider == "local-command" {
            // 安全修复：仅读取磁盘上用户显式保存确认后的命令模板，不直接执行来自渲染层参数的命令
            let saved_cmd = crate::storage::load_local_stt_command_from_disk()?;
            if saved_cmd.trim().is_empty() {
                return Err("未配置本地命令模板，请先在「配置」页面保存".into());
            }
            let expanded = saved_cmd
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
            let py_script = "import sys; from faster_whisper import WhisperModel; m = WhisperModel(sys.argv[1], compute_type='int8'); segs, _ = m.transcribe(sys.argv[2], language=sys.argv[3]); print(''.join(s.text for s in segs))";
            let model_arg = if model.trim().is_empty() {
                "base".to_string()
            } else {
                model.trim().to_string()
            };

            let mut last_err = String::new();
            for py_bin in ["python3", "python"] {
                match Command::new(py_bin)
                    .args(["-c", py_script, &model_arg, &wav_str, &language])
                    .output()
                {
                    Ok(output) => {
                        if !output.status.success() {
                            return Err(format!(
                                "faster-whisper 运行失败（请确认已安装 pip install faster-whisper）: {}",
                                String::from_utf8_lossy(&output.stderr)
                            ));
                        }
                        return Ok(String::from_utf8_lossy(&output.stdout).trim().to_string());
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        last_err = format!("未找到 Python 解释器 ({py_bin})");
                    }
                    Err(e) => {
                        return Err(format!("调用 faster-whisper ({py_bin}) 失败: {e}"));
                    }
                }
            }
            return Err(format!("调用 faster-whisper 失败: {last_err}，请确认已安装 Python 3"));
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
                "本地 Whisper 模型尚未就绪 ({})，请在桌面构建前运行 npm run fetch:whisper。",
                model_path.display()
            ));
        }

        let cli_path = find_whisper_cli(&app)
            .ok_or_else(|| "未找到 whisper-cli 可执行文件，请检查内置资源或 PATH".to_string())?;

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

        let output = Command::new(&cli_path).args(&args).output().map_err(|e| {
            format!(
                "调用 whisper-cli ({}) 失败: {e}（请运行 npm run fetch:whisper 或将 whisper-cli 加入系统 PATH）",
                cli_path.display()
            )
        })?;

        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).to_string());
        }
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
