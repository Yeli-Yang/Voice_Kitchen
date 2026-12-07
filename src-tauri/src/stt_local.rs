use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use std::fs;
use std::io::Read;
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Child, Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

static STT_CHUNK_SEQ: AtomicU64 = AtomicU64::new(1);

struct ResidentWhisperServer {
    child: Child,
    port: u16,
    model_path: PathBuf,
}

static WHISPER_SERVER_STATE: OnceLock<Mutex<Option<ResidentWhisperServer>>> = OnceLock::new();
static WHISPER_HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn whisper_server_lock() -> &'static Mutex<Option<ResidentWhisperServer>> {
    WHISPER_SERVER_STATE.get_or_init(|| Mutex::new(None))
}

fn whisper_http_client() -> &'static reqwest::Client {
    WHISPER_HTTP_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

/// 应用退出时清理常驻本地 whisper-server 子进程，确保零残留。
pub fn shutdown_whisper_server() {
    if let Ok(mut guard) = whisper_server_lock().lock() {
        if let Some(mut srv) = guard.take() {
            let _ = srv.child.kill();
            let _ = srv.child.wait();
        }
    }
}

fn find_whisper_binary(app: &AppHandle, stem: &str) -> Option<PathBuf> {
    let bin_name = if cfg!(target_os = "windows") {
        format!("{stem}.exe")
    } else {
        stem.to_string()
    };

    if let Ok(res_dir) = app.path().resource_dir() {
        for candidate in [
            res_dir.join("resources").join("binaries").join(&bin_name),
            res_dir.join("binaries").join(&bin_name),
            res_dir.join(&bin_name),
        ] {
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }

    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(parent) = exe_path.parent() {
            for candidate in [
                parent.join("binaries").join(&bin_name),
                parent.join(&bin_name),
            ] {
                if candidate.exists() {
                    return Some(candidate);
                }
            }
        }
    }

    None
}

fn ensure_resident_whisper_server(
    app: &AppHandle,
    model_path: &PathBuf,
) -> Result<Option<u16>, String> {
    let Some(server_bin) = find_whisper_binary(app, "whisper-server") else {
        return Ok(None);
    };

    let mut guard = whisper_server_lock()
        .lock()
        .map_err(|_| "whisper-server 锁异常".to_string())?;

    if let Some(srv) = guard.as_mut() {
        let alive = matches!(srv.child.try_wait(), Ok(None));
        if alive && &srv.model_path == model_path {
            return Ok(Some(srv.port));
        }
        let _ = srv.child.kill();
        let _ = srv.child.wait();
        *guard = None;
    }

    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    drop(listener);

    let mut cmd = Command::new(&server_bin);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.args([
        "--host",
        "127.0.0.1",
        "--port",
        &port.to_string(),
        "-m",
        &model_path.to_string_lossy(),
    ])
    .stdout(Stdio::null())
    .stderr(Stdio::null());

    let child = cmd
        .spawn()
        .map_err(|e| format!("启动常驻 whisper-server 失败: {e}"))?;
    *guard = Some(ResidentWhisperServer {
        child,
        port,
        model_path: model_path.clone(),
    });
    Ok(Some(port))
}

async fn try_infer_via_whisper_server(
    port: u16,
    wav_bytes: Vec<u8>,
    language: &str,
    prompt_hint: &str,
) -> Result<String, String> {
    let client = whisper_http_client();

    // 首次冷启动时轮询等待本地 127.0.0.1 HTTP 端口就绪（最多 12 秒，进程提前退出则立即失败）
    let health_url = format!("http://127.0.0.1:{port}/");
    let start = Instant::now();
    loop {
        if client.get(&health_url).send().await.is_ok() {
            break;
        }
        if let Ok(mut guard) = whisper_server_lock().lock() {
            if let Some(srv) = guard.as_mut() {
                if srv.port == port {
                    if let Ok(Some(status)) = srv.child.try_wait() {
                        *guard = None;
                        return Err(format!("常驻 whisper-server 启动失败并提前退出 ({status})"));
                    }
                }
            }
        }
        if start.elapsed() > Duration::from_secs(12) {
            return Err("常驻 whisper-server 启动超时".into());
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }

    let file_part = reqwest::multipart::Part::bytes(wav_bytes)
        .file_name("chunk.wav")
        .mime_str("audio/wav")
        .map_err(|e| e.to_string())?;
    let mut form = reqwest::multipart::Form::new()
        .part("file", file_part)
        .text("language", language.to_string())
        .text("response_format", "json");
    if !prompt_hint.trim().is_empty() {
        form = form.text("prompt", prompt_hint.trim().to_string());
    }

    let infer_url = format!("http://127.0.0.1:{port}/inference");
    let resp = client
        .post(&infer_url)
        .multipart(form)
        .send()
        .await
        .map_err(|e| format!("whisper-server 请求失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("whisper-server 返回状态 {}", resp.status()));
    }
    let body = resp.text().await.map_err(|e| e.to_string())?;
    if let Ok(json) = serde_json::from_str::<serde_json::Value>(&body) {
        if let Some(txt) = json.get("text").and_then(|v| v.as_str()) {
            return Ok(txt.trim().to_string());
        }
    }
    Ok(body.trim().to_string())
}

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn validate_language_arg(language: &str) -> Result<(), String> {
    let l = language.trim();
    let ok = (2..=16).contains(&l.len())
        && !l.starts_with('-')
        && l.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !ok {
        return Err(format!("非法的语言参数: {language}"));
    }
    Ok(())
}

fn validate_model_name(model: &str) -> Result<String, String> {
    let m = model.trim();
    if m.is_empty() {
        return Ok(String::new());
    }
    let ok = m.len() <= 64
        && !m.starts_with('-')
        && !m.contains("..")
        && !m.contains('/')
        && !m.contains('\\')
        && m.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_');
    if !ok {
        return Err(format!("非法的模型标识: {model}"));
    }
    Ok(m.to_string())
}

/// 不经过系统 Shell（sh -c / cmd /C），将用户命令模板拆分为安全参数数组，防止命令注入与路径空格截断。
pub fn parse_command_args(template: &str) -> Result<Vec<String>, String> {
    if template.contains(['\r', '\n']) {
        return Err("本地命令模板不允许包含换行符".into());
    }
    let mut args = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut has_token = false;

    for ch in template.chars() {
        match quote {
            Some(q) if ch == q => {
                quote = None;
            }
            Some(_) => {
                current.push(ch);
                has_token = true;
            }
            None if ch == '"' || ch == '\'' => {
                quote = Some(ch);
                has_token = true;
            }
            None if ch.is_whitespace() => {
                if has_token {
                    args.push(std::mem::take(&mut current));
                    has_token = false;
                }
            }
            None => {
                current.push(ch);
                has_token = true;
            }
        }
    }
    if quote.is_some() {
        return Err("本地命令模板存在未闭合的引号".into());
    }
    if has_token {
        args.push(current);
    }
    if args.is_empty() {
        return Err("未配置有效的可执行命令".into());
    }
    Ok(args)
}

fn run_command_with_timeout(cmd: &mut Command, timeout: Duration, label: &str) -> Result<Output, String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 {label} 失败: {e}"))?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    // 并发排空 stdout / stderr 管道，彻底避免超过 OS 管道缓冲（Windows ~4KB / Unix ~64KB）时子进程阻塞死锁
    let stdout_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stdout_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let stderr_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stderr_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });

    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if started.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_handle.join();
                    let _ = stderr_handle.join();
                    return Err(format!("{label} 执行超时（>{} 秒），已安全中止", timeout.as_secs()));
                }
                std::thread::sleep(Duration::from_millis(30));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                return Err(format!("轮询 {label} 状态失败: {e}"));
            }
        }
    };

    let stdout = stdout_handle.join().unwrap_or_default();
    let stderr = stderr_handle.join().unwrap_or_default();

    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

fn whisper_model_dirs(app: &AppHandle) -> Vec<PathBuf> {
    let mut dirs = vec![crate::storage::data_root_dir().join("models")];
    if let Ok(res_dir) = app.path().resource_dir() {
        dirs.push(res_dir.join("resources").join("models"));
        dirs.push(res_dir.join("models"));
    }
    let mut unique = Vec::new();
    for dir in dirs {
        if !unique.contains(&dir) {
            unique.push(dir);
        }
    }
    unique
}

#[tauri::command]
pub fn list_local_whisper_models(app: AppHandle) -> Vec<String> {
    let mut found = std::collections::BTreeSet::new();
    for dir in whisper_model_dirs(&app) {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.eq_ignore_ascii_case("bin"))
                    .unwrap_or(false)
                {
                    if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                        found.insert(stem.to_string());
                    }
                }
            }
        }
    }
    let mut list: Vec<String> = found.into_iter().collect();
    if let Some(pos) = list.iter().position(|m| m == "ggml-base-q5_1") {
        let base = list.remove(pos);
        list.insert(0, base);
    }
    list
}

fn find_whisper_cli(app: &AppHandle) -> Option<PathBuf> {
    if let Some(found) = find_whisper_binary(app, "whisper-cli") {
        return Some(found);
    }
    let bin_name = if cfg!(target_os = "windows") {
        "whisper-cli.exe"
    } else {
        "whisper-cli"
    };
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
    validate_language_arg(&language)?;
    let safe_model = validate_model_name(&model)?;

    // 优先通过常驻本地 whisper-server（模型常驻内存，零冷启动，延迟降至 ~150-350ms）；
    // 若未内置 whisper-server 或调用失败，则自动无缝回退至 whisper-cli 子进程
    if provider == "local-whisper" {
        let raw_model = if safe_model.is_empty() {
            "ggml-base-q5_1".to_string()
        } else {
            safe_model.clone()
        };
        let model_name = if raw_model.ends_with(".bin") {
            raw_model
        } else {
            format!("{raw_model}.bin")
        };
        if let Some(model_path) = whisper_model_dirs(&app)
            .into_iter()
            .map(|dir| dir.join(&model_name))
            .find(|candidate| candidate.exists())
        {
            if let Ok(Some(port)) = ensure_resident_whisper_server(&app, &model_path) {
                if let Ok(wav_bytes) = STANDARD.decode(&wav_base64) {
                    if let Ok(text) =
                        try_infer_via_whisper_server(port, wav_bytes, &language, &prompt_hint).await
                    {
                        return Ok(text);
                    }
                }
            }
        }
    }

    tokio::task::spawn_blocking(move || {
        let wav_bytes = STANDARD.decode(wav_base64).map_err(|e| e.to_string())?;
        let temp_dir = crate::storage::data_root_dir().join("tmp_stt");
        fs::create_dir_all(&temp_dir).map_err(|e| e.to_string())?;
        let seq = STT_CHUNK_SEQ.fetch_add(1, Ordering::Relaxed);
        let wav_file = temp_dir.join(format!("chunk-{}-{seq}.wav", std::process::id()));
        fs::write(&wav_file, wav_bytes).map_err(|e| e.to_string())?;
        let _guard = TempFileGuard(wav_file.clone());

        let wav_str = wav_file.to_string_lossy().to_string();

        if provider == "local-command" {
            let saved_cmd = crate::storage::load_local_stt_command_from_disk()?;
            if saved_cmd.trim().is_empty() {
                return Err("未配置本地命令模板，请先在「配置」页面确认保存".into());
            }
            let raw_args = parse_command_args(&saved_cmd)?;
            let exe = raw_args[0].clone();
            let rest: Vec<String> = raw_args[1..]
                .iter()
                .map(|arg| {
                    arg.replace("{input_wav}", &wav_str)
                        .replace("{language}", &language)
                })
                .collect();

            let mut cmd = Command::new(&exe);
            cmd.args(&rest);
            let output = run_command_with_timeout(&mut cmd, Duration::from_secs(60), "本地 STT 命令")?;

            if !output.status.success() {
                return Err(String::from_utf8_lossy(&output.stderr).to_string());
            }
            return Ok(String::from_utf8_lossy(&output.stdout).trim().to_string());
        }

        if provider == "faster-whisper" {
            let py_script = "import sys; from faster_whisper import WhisperModel; m = WhisperModel(sys.argv[1], compute_type='int8'); lang = None if sys.argv[3] in ('', 'auto') else sys.argv[3]; segs, _ = m.transcribe(sys.argv[2], language=lang); print(''.join(s.text for s in segs))";
            let model_arg = if safe_model.is_empty() {
                "base".to_string()
            } else {
                safe_model
            };

            let mut last_err = String::new();
            for py_bin in ["python3", "python"] {
                let mut cmd = Command::new(py_bin);
                cmd.args(["-c", py_script, &model_arg, &wav_str, &language]);
                match run_command_with_timeout(&mut cmd, Duration::from_secs(60), "faster-whisper") {
                    Ok(output) => {
                        if !output.status.success() {
                            return Err(format!(
                                "faster-whisper 运行失败（请确认已安装 pip install faster-whisper）: {}",
                                String::from_utf8_lossy(&output.stderr)
                            ));
                        }
                        return Ok(String::from_utf8_lossy(&output.stdout).trim().to_string());
                    }
                    Err(err) if err.contains("启动 faster-whisper 失败") => {
                        last_err = format!("未找到或无法执行 ({py_bin}): {err}");
                    }
                    Err(err) => return Err(err),
                }
            }
            return Err(format!("调用 faster-whisper 失败: {last_err}，请确认已安装 Python 3"));
        }

        // 内置 whisper.cpp (支持用户数据目录与安装包内嵌模型目录)
        let raw_model = if safe_model.is_empty() {
            "ggml-base-q5_1".to_string()
        } else {
            safe_model
        };
        let model_name = if raw_model.ends_with(".bin") {
            raw_model
        } else {
            format!("{raw_model}.bin")
        };
        let model_dirs = whisper_model_dirs(&app);
        let model_path = model_dirs
            .iter()
            .map(|dir| dir.join(&model_name))
            .find(|candidate| candidate.exists())
            .ok_or_else(|| {
                let hint_dir = model_dirs
                    .first()
                    .map(|p| p.display().to_string())
                    .unwrap_or_default();
                format!(
                    "本地 Whisper 模型 {model_name} 尚未就绪（已检查 {hint_dir} 及安装包内置资源；内置版可在打包前运行 npm run fetch:whisper）。"
                )
            })?;

        let cli_path = find_whisper_cli(&app)
            .ok_or_else(|| "未找到 whisper-cli 可执行文件，请检查内置资源或 PATH".to_string())?;

        let mut args = vec![
            "-m".to_string(),
            model_path.to_string_lossy().to_string(),
            "-f".to_string(),
            wav_str,
            "-l".to_string(),
            language,
            "-np".to_string(),
            "--no-timestamps".to_string(),
        ];
        if !prompt_hint.trim().is_empty() {
            args.push("--prompt".to_string());
            args.push(prompt_hint);
        }

        let mut cmd = Command::new(&cli_path);
        cmd.args(&args);
        let output = run_command_with_timeout(&mut cmd, Duration::from_secs(60), "whisper-cli").map_err(|e| {
            format!(
                "{e}（当前版本需在 PATH 中提供 whisper-cli 或将其置于安装目录 binaries/ 下）"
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_command_with_timeout_does_not_deadlock_on_large_stderr() {
        #[cfg(target_os = "windows")]
        let mut cmd = {
            let mut c = Command::new("powershell");
            c.args([
                "-NoProfile",
                "-Command",
                "[Console]::Error.Write('e' * 131072); [Console]::Out.Write('ok-done')",
            ]);
            c
        };

        #[cfg(not(target_os = "windows"))]
        let mut cmd = {
            let mut c = Command::new("sh");
            c.args([
                "-c",
                "head -c 131072 /dev/zero | tr '\\0' 'e' >&2; printf 'ok-done'",
            ]);
            c
        };

        let output = run_command_with_timeout(&mut cmd, Duration::from_secs(10), "large-stderr-test")
            .expect("should finish without pipe deadlock");
        assert!(output.status.success());
        assert_eq!(String::from_utf8_lossy(&output.stdout), "ok-done");
        assert!(output.stderr.len() >= 131072);
    }
}
