use crate::storage;
use crate::AppRuntimeState;
use serde::Serialize;
use std::cmp::Ordering;
use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::Ordering as AtomicOrdering;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

const GITHUB_LATEST_RELEASE_URL: &str =
    "https://api.github.com/repos/Yeli-eu/Voice_Kitchen/releases/latest";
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
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
}

fn parse_semver_tuple(raw: &str) -> (u64, u64, u64) {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let main_part = trimmed.split('-').next().unwrap_or(trimmed);
    let mut nums = main_part
        .split('.')
        .map(|part| part.trim().parse::<u64>().unwrap_or(0));
    (
        nums.next().unwrap_or(0),
        nums.next().unwrap_or(0),
        nums.next().unwrap_or(0),
    )
}

pub fn compare_versions(a: &str, b: &str) -> Ordering {
    parse_semver_tuple(a).cmp(&parse_semver_tuple(b))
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
    host == "github.com" || host.ends_with(".githubusercontent.com")
}

pub fn sanitize_installer_filename(raw: &str) -> Result<String, String> {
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
    if target_os == "windows" {
        let picked = assets
            .iter()
            .find(|a| a.name.to_ascii_lowercase().ends_with("x64-setup.exe"))
            .or_else(|| {
                assets
                    .iter()
                    .find(|a| a.name.to_ascii_lowercase().ends_with(".exe"))
            });
        return picked.map(|a| (a.name.clone(), a.browser_download_url.clone(), a.size));
    }

    if target_os == "macos" {
        let dmgs: Vec<&ReleaseAsset> = assets
            .iter()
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
    let selected = select_release_asset(
        &release.assets,
        std::env::consts::OS,
        std::env::consts::ARCH,
    );

    Ok(UpdateCheckResult {
        has_update,
        current_version: current_clean,
        latest_version: latest_clean,
        release_url: release.html_url,
        release_notes: release.body.unwrap_or_default(),
        asset_name: selected.as_ref().map(|x| x.0.clone()),
        download_url: selected.as_ref().map(|x| x.1.clone()),
        asset_size_bytes: selected.as_ref().map(|x| x.2),
    })
}

#[tauri::command]
pub async fn download_and_install_update(
    app: AppHandle,
    state: State<'_, AppRuntimeState>,
    download_url: String,
    asset_name: String,
) -> Result<String, String> {
    if state.audio_manager.running.load(AtomicOrdering::SeqCst) {
        return Err("正在录音中，请先停止录音后再安装更新".into());
    }
    if !is_allowed_update_url(&download_url) {
        return Err("更新下载地址不在可信 GitHub 域名白名单内".into());
    }
    let safe_name = sanitize_installer_filename(&asset_name)?;

    let updates_dir = storage::data_root_dir().join("updates");
    fs::create_dir_all(&updates_dir).map_err(|e| format!("创建更新缓存目录失败: {e}"))?;
    let final_path: PathBuf = updates_dir.join(&safe_name);
    let part_path: PathBuf = updates_dir.join(format!("{safe_name}.part"));

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(300))
        .user_agent("VoiceKitchen-Updater")
        .build()
        .map_err(|e| format!("创建下载客户端失败: {e}"))?;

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

    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("读取更新流失败: {e}"))?
    {
        downloaded_bytes = downloaded_bytes.saturating_add(chunk.len() as u64);
        if downloaded_bytes > MAX_INSTALLER_BYTES {
            let _ = fs::remove_file(&part_path);
            return Err("更新安装包体积超出 400MB 安全限制".into());
        }
        file.write_all(&chunk)
            .map_err(|e| format!("写入更新包失败: {e}"))?;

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

    file.flush().map_err(|e| e.to_string())?;
    drop(file);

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
        std::process::Command::new(&final_path)
            .spawn()
            .map_err(|e| format!("启动安装程序失败: {e}"))?;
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
    }

    #[test]
    fn enforces_github_https_allowlist() {
        assert!(is_allowed_update_url(
            "https://github.com/Yeli-eu/Voice_Kitchen/releases/download/v1.2.0/setup.exe"
        ));
        assert!(is_allowed_update_url(
            "https://objects.githubusercontent.com/github-production-release-asset/foo.dmg"
        ));
        assert!(!is_allowed_update_url("http://github.com/foo.exe"));
        assert!(!is_allowed_update_url("https://evil.example.com/setup.exe"));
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
    }
}
