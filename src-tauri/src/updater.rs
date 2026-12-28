use crate::integrity::{parse_sha256sums_for_asset, Sha256};
use crate::logger;
use crate::storage;
use crate::AppRuntimeState;
use serde::Serialize;
use std::cmp::Ordering;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering as AtomicOrdering;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

const GITHUB_LATEST_RELEASE_URL: &str =
    "https://api.github.com/repos/Yeli-Yang/Voice_Kitchen/releases/latest";
const MAX_INSTALLER_BYTES: u64 = 400 * 1024 * 1024;

#[derive(Clone, Debug, serde::Deserialize)]
pub struct ReleaseAsset {
    pub name: String,
    pub browser_download_url: String,
    pub size: u64,
}

#[derive(Debug, serde::Deserialize)]
struct GithubLatestReleaseResponse {
    tag_name: String,
    html_url: String,
    body: Option<String>,
    assets: Vec<ReleaseAsset>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub has_update: bool,
    pub current_version: String,
    pub latest_version: String,
    pub release_url: String,
    pub release_notes: String,
    pub asset_name: Option<String>,
    pub download_url: Option<String>,
    pub asset_size_bytes: Option<u64>,
    pub checksum_url: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ParsedSemver {
    major: u64,
    minor: u64,
    patch: u64,
    prerelease: Vec<String>,
}

fn parse_semver(raw: &str) -> ParsedSemver {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let without_build = trimmed.split('+').next().unwrap_or(trimmed);
    let (main_part, pre_part) = match without_build.split_once('-') {
        Some((m, p)) => (m, Some(p)),
        None => (without_build, None),
    };
    let mut nums = main_part
        .split('.')
        .map(|part| part.trim().parse::<u64>().unwrap_or(0));
    let prerelease = pre_part
        .map(|p| {
            p.split('.')
                .map(|id| id.trim().to_string())
                .filter(|id| !id.is_empty())
                .collect()
        })
        .unwrap_or_default();
    ParsedSemver {
        major: nums.next().unwrap_or(0),
        minor: nums.next().unwrap_or(0),
        patch: nums.next().unwrap_or(0),
        prerelease,
    }
}

fn compare_prerelease_id(a: &str, b: &str) -> Ordering {
    match (a.parse::<u64>(), b.parse::<u64>()) {
        (Ok(na), Ok(nb)) => na.cmp(&nb),
        (Ok(_), Err(_)) => Ordering::Less,
        (Err(_), Ok(_)) => Ordering::Greater,
        (Err(_), Err(_)) => a.cmp(b),
    }
}

pub fn compare_versions(a: &str, b: &str) -> Ordering {
    let va = parse_semver(a);
    let vb = parse_semver(b);
    let core_cmp = (va.major, va.minor, va.patch).cmp(&(vb.major, vb.minor, vb.patch));
    if core_cmp != Ordering::Equal {
        return core_cmp;
    }
    match (va.prerelease.is_empty(), vb.prerelease.is_empty()) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Greater,
        (false, true) => Ordering::Less,
        (false, false) => {
            for (ia, ib) in va.prerelease.iter().zip(vb.prerelease.iter()) {
                let c = compare_prerelease_id(ia, ib);
                if c != Ordering::Equal {
                    return c;
                }
            }
            va.prerelease.len().cmp(&vb.prerelease.len())
        }
    }
}

pub fn is_allowed_update_url(raw: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw.trim()) else {
        return false;
    };
    if url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host_str().map(|h| h.to_ascii_lowercase()) else {
        return false;
    };
    if host == "github.com" {
        let path_lower = url.path().to_ascii_lowercase();
        return path_lower.starts_with("/yeli-yang/voice_kitchen/releases/download/");
    }
    host == "objects.githubusercontent.com" || host == "release-assets.githubusercontent.com"
}

fn is_voicekitchen_installer_asset(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    lower.starts_with("voicekitchen") || lower.starts_with("voice-kitchen")
}

fn sanitize_installer_filename(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    {
        return Err("无效的安装包文件名".into());
    }
    if !is_voicekitchen_installer_asset(name) {
        return Err("安装包文件名必须以 VoiceKitchen 开头，已拒绝非本产品安装包".into());
    }
    let lower = name.to_ascii_lowercase();
    if !lower.ends_with(".exe") && !lower.ends_with(".dmg") {
        return Err("仅支持下载 .exe 或 .dmg 安装包".into());
    }
    Ok(name.to_string())
}

pub fn select_release_asset(
    assets: &[ReleaseAsset],
    target_os: &str,
    target_arch: &str,
) -> Option<(String, String, u64)> {
    let vk_assets: Vec<&ReleaseAsset> = assets
        .iter()
        .filter(|a| is_voicekitchen_installer_asset(&a.name))
        .collect();

    if target_os == "windows" {
        let picked = vk_assets
            .iter()
            .copied()
            .find(|a| a.name.to_ascii_lowercase().ends_with("x64-setup.exe"))
            .or_else(|| {
                vk_assets
                    .iter()
                    .copied()
                    .find(|a| a.name.to_ascii_lowercase().ends_with(".exe"))
            });
        return picked.map(|a| (a.name.clone(), a.browser_download_url.clone(), a.size));
    }

    if target_os == "macos" {
        let dmgs: Vec<&ReleaseAsset> = vk_assets
            .into_iter()
            .filter(|a| a.name.to_ascii_lowercase().ends_with(".dmg"))
            .collect();
        let picked = if target_arch == "aarch64" {
            dmgs.iter()
                .copied()
                .find(|a| {
                    let lower = a.name.to_ascii_lowercase();
                    lower.contains("aarch64") || lower.contains("arm64")
                })
                .or_else(|| dmgs.first().copied())
        } else {
            dmgs.iter()
                .copied()
                .find(|a| {
                    let lower = a.name.to_ascii_lowercase();
                    lower.contains("x64") || lower.contains("x86_64")
                })
                .or_else(|| dmgs.first().copied())
        };
        return picked.map(|a| (a.name.clone(), a.browser_download_url.clone(), a.size));
    }

    None
}

#[tauri::command]
pub async fn check_github_release_update(
    current_version: String,
) -> Result<UpdateCheckResult, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent(format!("VoiceKitchen/{}", current_version.trim()))
        .build()
        .map_err(|e| format!("创建更新检查客户端失败: {e}"))?;

    let resp = client
        .get(GITHUB_LATEST_RELEASE_URL)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("检查更新网络请求失败: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("GitHub Releases 返回状态码 {}", resp.status().as_u16()));
    }

    let body_text = resp
        .text()
        .await
        .map_err(|e| format!("读取更新响应失败: {e}"))?;
    let release: GithubLatestReleaseResponse = serde_json::from_str(&body_text)
        .map_err(|e| format!("解析发布信息失败: {e}"))?;

    let latest_clean = release.tag_name.trim().trim_start_matches(['v', 'V']).to_string();
    let current_clean = current_version.trim().trim_start_matches(['v', 'V']).to_string();
    let has_update = compare_versions(&latest_clean, &current_clean) == Ordering::Greater;
    logger::info(
        "updater",
        "update.checked",
        "Checked GitHub latest release",
        Some(serde_json::json!({
            "current": current_clean,
            "latest": latest_clean,
            "hasUpdate": has_update
        })),
    );
    let selected = select_release_asset(
        &release.assets,
        std::env::consts::OS,
        std::env::consts::ARCH,
    );
    let checksum_url = release
        .assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case("SHA256SUMS.txt"))
        .map(|a| a.browser_download_url.clone());

    Ok(UpdateCheckResult {
        has_update,
        current_version: current_clean,
        latest_version: latest_clean,
        release_url: release.html_url,
        release_notes: release.body.unwrap_or_default(),
        asset_name: selected.as_ref().map(|x| x.0.clone()),
        download_url: selected.as_ref().map(|x| x.1.clone()),
        asset_size_bytes: selected.as_ref().map(|x| x.2),
        checksum_url,
    })
}

/// 生成 Windows 静默更新完成后的非提权自动拉起脚本：
/// 轮询等待提权安装进程退出后，以当前普通用户身份重新打开 Voice Kitchen。
#[cfg(target_os = "windows")]
fn encode_powershell_utf16le_base64(script: &str) -> String {
    use base64::Engine as _;
    let utf16_bytes: Vec<u8> = script
        .encode_utf16()
        .flat_map(|unit| unit.to_le_bytes())
        .collect();
    base64::engine::general_purpose::STANDARD.encode(utf16_bytes)
}

pub fn build_windows_relaunch_watcher_script(
    installer_pid: u32,
    current_exe: Option<&Path>,
    pre_update_mtime_secs: Option<u64>,
) -> String {
    let mut candidates: Vec<String> = Vec::new();
    if let Some(exe) = current_exe {
        let escaped = exe.to_string_lossy().replace('\'', "''");
        if !escaped.is_empty() {
            candidates.push(format!("'{escaped}'"));
        }
    }
    candidates.push("(Join-Path $env:ProgramFiles 'VoiceKitchen\\voice-kitchen.exe')".to_string());
    candidates.push("(Join-Path $env:ProgramFiles 'VoiceKitchen\\VoiceKitchen.exe')".to_string());
    let pre_mtime = pre_update_mtime_secs.unwrap_or(0);

    format!(
        "$pidToWait = {installer_pid}; \
$preMtimeSec = {pre_mtime}; \
$deadline = (Get-Date).AddSeconds(240); \
while ($pidToWait -gt 0 -and (Get-Date) -lt $deadline) {{ \
  if (-not (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue)) {{ break }}; \
  Start-Sleep -Milliseconds 500 \
}}; \
$postWaitAt = Get-Date; \
$candidates = @({candidates}); \
$launched = $false; \
while ((Get-Date) -lt $deadline) {{ \
  $postElapsed = ((Get-Date) - $postWaitAt).TotalSeconds; \
  $busy = Get-Process -ErrorAction SilentlyContinue | Where-Object {{ $_.ProcessName -match '(?i)(VoiceKitchen.*setup|VoiceKitchen.*uninstall)' -or ($postElapsed -lt 15 -and $_.ProcessName -match '(?i)^Au_$') }}; \
  if (-not $busy) {{ \
    foreach ($exe in $candidates) {{ \
      if ($exe -and (Test-Path -LiteralPath $exe)) {{ \
        $mtimeSec = [int64]([DateTimeOffset](Get-Item -LiteralPath $exe).LastWriteTimeUtc).ToUnixTimeSeconds(); \
        if ($preMtimeSec -eq 0 -or $mtimeSec -gt $preMtimeSec -or $postElapsed -ge 6) {{ \
          Start-Sleep -Milliseconds 800; \
          $alreadyRunning = Get-Process -ErrorAction SilentlyContinue | Where-Object {{ $_.ProcessName -match '(?i)^(voice-kitchen|VoiceKitchen)$' }}; \
          if (-not $alreadyRunning) {{ \
            Start-Process -FilePath $exe \
          }}; \
          $launched = $true; \
          break \
        }} \
      }} \
    }}; \
    if ($launched) {{ break }} \
  }}; \
  Start-Sleep -Milliseconds 500 \
}}",
        candidates = candidates.join(", ")
    )
}

#[tauri::command]
pub async fn download_and_install_update(
    app: AppHandle,
    state: State<'_, AppRuntimeState>,
    download_url: String,
    asset_name: String,
    checksum_url: Option<String>,
) -> Result<String, String> {
    if state.audio_manager.running.load(AtomicOrdering::SeqCst) {
        return Err("正在录音中，请先停止录音后再安装更新".into());
    }
    if !is_allowed_update_url(&download_url) {
        return Err("更新下载地址不在本仓库可信 GitHub 域名白名单内".into());
    }
    let safe_name = sanitize_installer_filename(&asset_name)?;
    logger::info(
        "updater",
        "update.download_start",
        "Starting update download",
        Some(serde_json::json!({ "asset": safe_name })),
    );

    let updates_dir = storage::data_root_dir().join("updates");
    fs::create_dir_all(&updates_dir).map_err(|e| format!("创建更新缓存目录失败: {e}"))?;
    let final_path: PathBuf = updates_dir.join(&safe_name);
    let part_path: PathBuf = updates_dir.join(format!("{safe_name}.part"));

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(300))
        .user_agent("VoiceKitchen-Updater")
        .build()
        .map_err(|e| format!("创建下载客户端失败: {e}"))?;

    let mut expected_sha256: Option<String> = None;
    if let Some(ref c_url) = checksum_url {
        if is_allowed_update_url(c_url) {
            if let Ok(sum_resp) = client.get(c_url.trim()).send().await {
                if sum_resp.status().is_success() && is_allowed_update_url(sum_resp.url().as_str()) {
                    if let Ok(text) = sum_resp.text().await {
                        expected_sha256 = parse_sha256sums_for_asset(&text, &safe_name);
                    }
                }
            }
        }
    }
    let expected = match expected_sha256 {
        Some(hash) => hash,
        None => {
            return Err(
                "未获取到可信的 SHA256SUMS.txt 校验指纹，出于安全策略已中止自动安装，请前往 GitHub Releases 手动核验后下载"
                    .into(),
            );
        }
    };

    let mut resp = client
        .get(download_url.trim())
        .send()
        .await
        .map_err(|e| format!("下载更新包失败: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("下载安装包失败 (HTTP {})", resp.status().as_u16()));
    }
    if !is_allowed_update_url(resp.url().as_str()) {
        return Err("更新重定向目标不在可信 GitHub 域名内".into());
    }

    let total_bytes = resp.content_length().unwrap_or(0);
    if total_bytes > MAX_INSTALLER_BYTES {
        return Err("更新安装包体积超出 400MB 安全限制".into());
    }

    let mut file = File::create(&part_path).map_err(|e| format!("创建更新临时文件失败: {e}"))?;
    let mut hasher = Sha256::new();
    let mut downloaded_bytes: u64 = 0;
    let mut last_emit = Instant::now();

    let _ = app.emit(
        "vk-update-progress",
        UpdateDownloadProgress {
            downloaded_bytes: 0,
            total_bytes,
            percent: 0,
        },
    );

    while let Some(chunk) = resp.chunk().await.map_err(|e| {
        let _ = fs::remove_file(&part_path);
        format!("读取更新流失败: {e}")
    })? {
        downloaded_bytes = downloaded_bytes.saturating_add(chunk.len() as u64);
        if downloaded_bytes > MAX_INSTALLER_BYTES {
            let _ = fs::remove_file(&part_path);
            return Err("更新安装包体积超出 400MB 安全限制".into());
        }
        hasher.update(&chunk);
        file.write_all(&chunk).map_err(|e| {
            let _ = fs::remove_file(&part_path);
            format!("写入更新包失败: {e}")
        })?;

        if last_emit.elapsed() >= Duration::from_millis(150) {
            let percent = if total_bytes > 0 {
                ((downloaded_bytes.saturating_mul(100)) / total_bytes).min(99) as u8
            } else {
                0
            };
            let _ = app.emit(
                "vk-update-progress",
                UpdateDownloadProgress {
                    downloaded_bytes,
                    total_bytes,
                    percent,
                },
            );
            last_emit = Instant::now();
        }
    }

    file.flush().map_err(|e| {
        let _ = fs::remove_file(&part_path);
        e.to_string()
    })?;
    drop(file);

    let computed_sha256 = hasher.finalize_hex();
    if computed_sha256 != expected {
        let _ = fs::remove_file(&part_path);
        logger::error(
            "updater",
            "update.sha256_mismatch",
            "Installer SHA-256 verification failed",
            Some(serde_json::json!({
                "asset": safe_name,
                "expectedPrefix": &expected[..12],
                "actualPrefix": &computed_sha256[..12]
            })),
        );
        return Err(format!(
            "安装包 SHA-256 指纹校验失败（预期 {}…，实际 {}…），已终止安装",
            &expected[..12],
            &computed_sha256[..12]
        ));
    }
    logger::info(
        "updater",
        "update.verified",
        "Installer downloaded and SHA-256 verified",
        Some(serde_json::json!({ "asset": safe_name, "bytes": downloaded_bytes })),
    );

    if final_path.exists() {
        let _ = fs::remove_file(&final_path);
    }
    fs::rename(&part_path, &final_path).map_err(|e| format!("保存更新包失败: {e}"))?;

    let _ = app.emit(
        "vk-update-progress",
        UpdateDownloadProgress {
            downloaded_bytes,
            total_bytes: total_bytes.max(downloaded_bytes),
            percent: 100,
        },
    );

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        const DETACHED_PROCESS: u32 = 0x00000008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x00000200;
        let current_exe = std::env::current_exe().ok();
        let pre_update_mtime_secs = current_exe
            .as_deref()
            .and_then(|p| fs::metadata(p).ok())
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs());
        // Windows perMachine 安装包要求 UAC 管理员提权，直接 Command::new 会报 os error 740；
        // 使用 Start-Process -Verb RunAs -PassThru 传入 /S /UPDATE 静默更新并获取安装进程 PID：
        // /S 静默无弹窗覆盖安装，/UPDATE 激活 Tauri NSIS 的 $UpdateMode=1 保留全部 API Key/配置/录音。
        let escaped = final_path.to_string_lossy().replace('\'', "''");
        let ps_cmd = format!(
            "$p = Start-Process -FilePath '{escaped}' -ArgumentList '/S', '/UPDATE' -Verb RunAs -PassThru; if ($null -eq $p) {{ exit 1 }}; Write-Output $p.Id"
        );
        let output = tokio::task::spawn_blocking(move || {
            std::process::Command::new("powershell")
                .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &ps_cmd])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .map_err(|e| format!("启动安装程序失败: {e}"))
        })
        .await
        .map_err(|e| format!("启动安装程序失败: {e}"))??;
        if !output.status.success() {
            logger::warn(
                "updater",
                "update.launch_failed",
                "Elevated Windows installer launch failed or cancelled by user",
                Some(serde_json::json!({ "asset": safe_name, "exitCode": output.status.code() })),
            );
            return Err("用户取消了管理员权限授权或安装程序启动失败".into());
        }
        let installer_pid = String::from_utf8_lossy(&output.stdout)
            .lines()
            .find_map(|line| line.trim().parse::<u32>().ok())
            .unwrap_or(0);
        let watcher_script = build_windows_relaunch_watcher_script(
            installer_pid,
            current_exe.as_deref(),
            pre_update_mtime_secs,
        );
        let encoded_watcher = encode_powershell_utf16le_base64(&watcher_script);
        if let Err(err) = std::process::Command::new("powershell")
            .args([
                "-NoProfile",
                "-WindowStyle",
                "Hidden",
                "-EncodedCommand",
                &encoded_watcher,
            ])
            .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP)
            .spawn()
        {
            logger::warn(
                "updater",
                "update.relaunch_watcher_failed",
                "Failed to spawn post-update relaunch watcher",
                Some(serde_json::json!({ "error": err.to_string() })),
            );
        }
        logger::info(
            "updater",
            "update.launched",
            "Launched elevated silent updater with auto-relaunch watcher; scheduling app exit",
            Some(serde_json::json!({ "asset": safe_name, "installerPid": installer_pid })),
        );
        let app_exit = app.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(600)).await;
            app_exit.exit(0);
        });
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&final_path)
            .spawn()
            .map_err(|e| format!("打开 DMG 镜像失败: {e}"))?;
    }

    Ok(final_path.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_semver_strings() {
        assert_eq!(compare_versions("1.2.0", "1.1.1"), Ordering::Greater);
        assert_eq!(compare_versions("v1.1.1", "1.1.1"), Ordering::Equal);
        assert_eq!(compare_versions("1.1.0", "1.1.1"), Ordering::Less);
        assert_eq!(compare_versions("v2.0.0-beta.1", "1.9.9"), Ordering::Greater);
        // SemVer pre-release ordering: stable > pre-release, numeric prerelease identifiers compared numerically
        assert_eq!(compare_versions("1.5.6", "1.5.6-beta.1"), Ordering::Greater);
        assert_eq!(compare_versions("1.5.6-beta.1", "1.5.6"), Ordering::Less);
        assert_eq!(compare_versions("1.5.6-beta.10", "1.5.6-beta.2"), Ordering::Greater);
        assert_eq!(compare_versions("1.5.6-rc.1", "1.5.6-beta.9"), Ordering::Greater);
        assert_eq!(compare_versions("1.5.6+build.1", "1.5.6+build.2"), Ordering::Equal);
    }

    #[test]
    fn enforces_github_https_allowlist() {
        assert!(is_allowed_update_url(
            "https://github.com/Yeli-Yang/Voice_Kitchen/releases/download/v1.2.0/setup.exe"
        ));
        assert!(is_allowed_update_url(
            "https://objects.githubusercontent.com/github-production-release-asset/foo.dmg"
        ));
        assert!(is_allowed_update_url(
            "https://release-assets.githubusercontent.com/github-production-release-asset/foo.exe"
        ));
        assert!(!is_allowed_update_url(
            "https://github.com/other-org/other-repo/releases/download/v1.0.0/setup.exe"
        ));
        assert!(!is_allowed_update_url("http://github.com/Yeli-Yang/Voice_Kitchen/releases/download/v1.2.0/foo.exe"));
        assert!(!is_allowed_update_url("https://evil.example.com/setup.exe"));
    }

    #[test]
    fn computes_sha256_and_parses_checksum_file() {
        let mut h = Sha256::new();
        h.update(b"abc");
        assert_eq!(
            h.finalize_hex(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );

        let sums = "\
ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  VoiceKitchen_1.2.4_x64-setup.exe\n\
0000000000000000000000000000000000000000000000000000000000000000 *VoiceKitchen_1.2.4_aarch64.dmg\n";
        assert_eq!(
            parse_sha256sums_for_asset(sums, "VoiceKitchen_1.2.4_x64-setup.exe").as_deref(),
            Some("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        );
        assert_eq!(
            parse_sha256sums_for_asset(sums, "VoiceKitchen_1.2.4_aarch64.dmg").as_deref(),
            Some("0000000000000000000000000000000000000000000000000000000000000000")
        );
        assert_eq!(parse_sha256sums_for_asset(sums, "missing.exe"), None);
    }

    #[test]
    fn selects_platform_specific_installer_asset() {
        let assets = vec![
            ReleaseAsset {
                name: "VoiceKitchen_1.2.0_x64-setup.exe".into(),
                browser_download_url: "https://github.com/org/repo/win.exe".into(),
                size: 100,
            },
            ReleaseAsset {
                name: "VoiceKitchen_1.2.0_aarch64.dmg".into(),
                browser_download_url: "https://github.com/org/repo/arm.dmg".into(),
                size: 200,
            },
            ReleaseAsset {
                name: "VoiceKitchen_1.2.0_x64.dmg".into(),
                browser_download_url: "https://github.com/org/repo/x64.dmg".into(),
                size: 300,
            },
        ];

        assert_eq!(
            select_release_asset(&assets, "windows", "x86_64").map(|a| a.0),
            Some("VoiceKitchen_1.2.0_x64-setup.exe".into())
        );
        assert_eq!(
            select_release_asset(&assets, "macos", "aarch64").map(|a| a.0),
            Some("VoiceKitchen_1.2.0_aarch64.dmg".into())
        );
        assert_eq!(
            select_release_asset(&assets, "macos", "x86_64").map(|a| a.0),
            Some("VoiceKitchen_1.2.0_x64.dmg".into())
        );

        // Must reject unrelated VisionKitchen installer assets
        let foreign_assets = vec![ReleaseAsset {
            name: "VisionKitchen_1.0.0_x64-setup.exe".into(),
            browser_download_url: "https://github.com/org/repo/vision.exe".into(),
            size: 100,
        }];
        assert_eq!(select_release_asset(&foreign_assets, "windows", "x86_64"), None);
        assert!(sanitize_installer_filename("VisionKitchen_1.0.0_x64-setup.exe").is_err());
        assert!(sanitize_installer_filename("VoiceKitchen_1.5.6_x64-setup.exe").is_ok());
    }

    #[test]
    fn builds_windows_relaunch_watcher_script_with_escaped_path_and_fallbacks() {
        let script = build_windows_relaunch_watcher_script(
            4242,
            Some(Path::new("C:\\Users\\O'Neil\\VoiceKitchen\\voice-kitchen.exe")),
            Some(1_700_000_000),
        );
        assert!(script.contains("$pidToWait = 4242;"));
        assert!(script.contains("$preMtimeSec = 1700000000;"));
        assert!(script.contains("Get-Process -Id $pidToWait"));
        assert!(script.contains("VoiceKitchen.*setup|VoiceKitchen.*uninstall"));
        assert!(script.contains("$postElapsed -lt 15 -and $_.ProcessName -match '(?i)^Au_$'"));
        assert!(script.contains("^(voice-kitchen|VoiceKitchen)$"));
        assert!(script.contains("C:\\Users\\O''Neil\\VoiceKitchen\\voice-kitchen.exe"));
        assert!(script.contains("VoiceKitchen\\voice-kitchen.exe"));
        assert!(script.contains("Start-Process -FilePath $exe"));
    }
}
