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

const GITHUB_RELEASES_API_BASE: &str =
    "https://api.github.com/repos/Yeli-Yang/Voice_Kitchen/releases";
const GITHUB_RELEASES_PER_PAGE: usize = 100;
const GITHUB_RELEASES_MAX_PAGES: u32 = 5;
const MAX_INSTALLER_BYTES: u64 = 400 * 1024 * 1024;

#[derive(Clone, Debug, serde::Deserialize)]
pub struct ReleaseAsset {
    pub name: String,
    pub browser_download_url: String,
    pub size: u64,
}

#[derive(Clone, Debug, serde::Deserialize)]
struct GithubReleaseResponse {
    tag_name: String,
    html_url: String,
    body: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    assets: Vec<ReleaseAsset>,
}

fn is_vision_kitchen_release(release: &GithubReleaseResponse) -> bool {
    if release.draft {
        return false;
    }
    let tag_lower = release.tag_name.trim().to_ascii_lowercase();
    let is_branch_tag = tag_lower.starts_with("v0.") || tag_lower.starts_with("0.");
    if !is_branch_tag {
        return false;
    }
    release.assets.iter().any(|a| {
        let name = a.name.to_ascii_lowercase();
        name.starts_with("visionkitchen") && name.ends_with(".exe")
    })
}

fn select_vision_kitchen_release(
    releases: &[GithubReleaseResponse],
) -> Option<&GithubReleaseResponse> {
    releases
        .iter()
        .filter(|r| is_vision_kitchen_release(r))
        .max_by(|a, b| compare_versions(&a.tag_name, &b.tag_name))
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
    if host == "github.com" {
        let path_lower = url.path().to_ascii_lowercase();
        return path_lower.starts_with("/yeli-yang/voice_kitchen/releases/download/");
    }
    host == "objects.githubusercontent.com" || host == "release-assets.githubusercontent.com"
}

/// 零依赖 FIPS 180-4 流式 SHA-256 实现，用于校验下载的安装包完整性。
struct Sha256 {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_bits: u64,
}

impl Sha256 {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];

    fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_bits: 0,
        }
    }

    fn compress(&mut self, block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(Self::K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        self.state[0] = self.state[0].wrapping_add(a);
        self.state[1] = self.state[1].wrapping_add(b);
        self.state[2] = self.state[2].wrapping_add(c);
        self.state[3] = self.state[3].wrapping_add(d);
        self.state[4] = self.state[4].wrapping_add(e);
        self.state[5] = self.state[5].wrapping_add(f);
        self.state[6] = self.state[6].wrapping_add(g);
        self.state[7] = self.state[7].wrapping_add(h);
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_bits = self.total_bits.wrapping_add((data.len() as u64) * 8);
        if self.buf_len > 0 {
            let need = 64 - self.buf_len;
            let take = need.min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                self.compress(&block);
                self.buf_len = 0;
            }
        }
        while data.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[..64]);
            self.compress(&block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    fn finalize_hex(mut self) -> String {
        let total_bits = self.total_bits;
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            for b in &mut self.buf[self.buf_len..64] {
                *b = 0;
            }
            let block = self.buf;
            self.compress(&block);
            self.buf = [0u8; 64];
            self.buf_len = 0;
        } else {
            for b in &mut self.buf[self.buf_len..56] {
                *b = 0;
            }
        }
        self.buf[56..64].copy_from_slice(&total_bits.to_be_bytes());
        let block = self.buf;
        self.compress(&block);

        let mut out = String::with_capacity(64);
        for word in self.state {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "{word:08x}");
        }
        out
    }
}

pub fn parse_sha256sums_for_asset(sums_text: &str, asset_name: &str) -> Option<String> {
    let target = asset_name.trim();
    for line in sums_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash) = parts.next() else {
            continue;
        };
        let Some(name_raw) = parts.next() else {
            continue;
        };
        let clean_name = name_raw.trim_start_matches('*');
        let base_name = clean_name.rsplit(['/', '\\']).next().unwrap_or(clean_name);
        if base_name == target && hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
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
            .find(|a| {
                let lower = a.name.to_ascii_lowercase();
                lower.starts_with("visionkitchen") && lower.ends_with("x64-setup.exe")
            })
            .or_else(|| {
                assets
                    .iter()
                    .find(|a| a.name.to_ascii_lowercase().ends_with("x64-setup.exe"))
            })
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
        .user_agent(format!("VisionKitchen/{}", current_version.trim()))
        .build()
        .map_err(|e| format!("创建更新检查客户端失败: {e}"))?;

    let mut matched_release: Option<GithubReleaseResponse> = None;
    for page in 1..=GITHUB_RELEASES_MAX_PAGES {
        let url = format!(
            "{GITHUB_RELEASES_API_BASE}?per_page={GITHUB_RELEASES_PER_PAGE}&page={page}"
        );
        let resp = client
            .get(&url)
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
        let releases: Vec<GithubReleaseResponse> = serde_json::from_str(&body_text)
            .map_err(|e| format!("解析发布信息失败: {e}"))?;

        if let Some(found) = select_vision_kitchen_release(&releases) {
            matched_release = Some(found.clone());
            break;
        }
        if releases.len() < GITHUB_RELEASES_PER_PAGE {
            break;
        }
    }

    let current_clean = current_version.trim().trim_start_matches(['v', 'V']).to_string();
    let Some(release) = matched_release else {
        logger::info(
            "updater",
            "update.checked",
            "No Vision Kitchen channel release found yet",
            Some(serde_json::json!({
                "current": current_clean,
                "channel": "vision-kitchen"
            })),
        );
        return Ok(UpdateCheckResult {
            has_update: false,
            current_version: current_clean.clone(),
            latest_version: current_clean,
            release_url: "https://github.com/Yeli-Yang/Voice_Kitchen/releases".to_string(),
            release_notes: String::new(),
            asset_name: None,
            download_url: None,
            asset_size_bytes: None,
            checksum_url: None,
        });
    };

    let latest_clean = release.tag_name.trim().trim_start_matches(['v', 'V']).to_string();
    let has_update = compare_versions(&latest_clean, &current_clean) == Ordering::Greater;
    logger::info(
        "updater",
        "update.checked",
        "Checked Vision Kitchen GitHub release channel",
        Some(serde_json::json!({
            "channel": "vision-kitchen",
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
        release_url: release.html_url.clone(),
        release_notes: release.body.clone().unwrap_or_default(),
        asset_name: selected.as_ref().map(|x| x.0.clone()),
        download_url: selected.as_ref().map(|x| x.1.clone()),
        asset_size_bytes: selected.as_ref().map(|x| x.2),
        checksum_url,
    })
}

#[cfg(target_os = "windows")]
fn encode_powershell_utf16le_base64(script: &str) -> String {
    use base64::Engine as _;
    let utf16_bytes: Vec<u8> = script
        .encode_utf16()
        .flat_map(|unit| unit.to_le_bytes())
        .collect();
    base64::engine::general_purpose::STANDARD.encode(utf16_bytes)
}

/// 生成 Windows 静默更新完成后的非提权自动拉起脚本：
/// 轮询等待提权安装进程与卸载子进程全部退出、且新主程序落盘后，以当前普通用户身份重新打开 Vision Kitchen。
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
    candidates.push("(Join-Path $env:ProgramFiles 'VisionKitchen\\vision-kitchen.exe')".to_string());
    candidates.push("(Join-Path $env:ProgramFiles 'VisionKitchen\\VisionKitchen.exe')".to_string());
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
  $busy = Get-Process -ErrorAction SilentlyContinue | Where-Object {{ $_.ProcessName -match '(?i)(VisionKitchen.*setup|VisionKitchen.*uninstall|^Au_$)' }}; \
  if (-not $busy) {{ \
    foreach ($exe in $candidates) {{ \
      if ($exe -and (Test-Path -LiteralPath $exe)) {{ \
        $mtimeSec = [int64]([DateTimeOffset](Get-Item -LiteralPath $exe).LastWriteTimeUtc).ToUnixTimeSeconds(); \
        $elapsed = ((Get-Date) - $postWaitAt).TotalSeconds; \
        if ($preMtimeSec -eq 0 -or $mtimeSec -gt $preMtimeSec -or $elapsed -ge 6) {{ \
          Start-Sleep -Milliseconds 800; \
          if (-not (Get-Process -Name 'vision-kitchen' -ErrorAction SilentlyContinue)) {{ \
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
    }

    #[test]
    fn builds_windows_relaunch_watcher_script_with_escaped_path_and_fallbacks() {
        let script = build_windows_relaunch_watcher_script(
            4242,
            Some(Path::new("C:\\Users\\O'Neil\\VisionKitchen\\vision-kitchen.exe")),
            Some(1_700_000_000),
        );
        assert!(script.contains("$pidToWait = 4242;"));
        assert!(script.contains("$preMtimeSec = 1700000000;"));
        assert!(script.contains("Get-Process -Id $pidToWait"));
        assert!(script.contains("VisionKitchen.*setup|VisionKitchen.*uninstall|^Au_$"));
        assert!(script.contains("C:\\Users\\O''Neil\\VisionKitchen\\vision-kitchen.exe"));
        assert!(script.contains("VisionKitchen\\vision-kitchen.exe"));
        assert!(script.contains("Start-Process -FilePath $exe"));
    }

    #[test]
    fn isolates_vision_kitchen_release_channel_from_mainline() {
        let releases = vec![
            GithubReleaseResponse {
                tag_name: "v1.4.10".into(),
                html_url: "https://github.com/Yeli-Yang/Voice_Kitchen/releases/tag/v1.4.10".into(),
                body: Some("mainline".into()),
                draft: false,
                assets: vec![ReleaseAsset {
                    name: "VoiceKitchen_1.4.10_x64-setup.exe".into(),
                    browser_download_url: "https://github.com/org/repo/vk1410.exe".into(),
                    size: 100,
                }],
            },
            GithubReleaseResponse {
                tag_name: "v0.0.2".into(),
                html_url: "https://github.com/Yeli-Yang/Voice_Kitchen/releases/tag/v0.0.2".into(),
                body: Some("legacy pre-rebrand".into()),
                draft: false,
                assets: vec![ReleaseAsset {
                    name: "VoiceKitchen_0.0.2_x64-setup.exe".into(),
                    browser_download_url: "https://github.com/org/repo/vk002.exe".into(),
                    size: 100,
                }],
            },
            GithubReleaseResponse {
                tag_name: "v0.0.3".into(),
                html_url: "https://github.com/Yeli-Yang/Voice_Kitchen/releases/tag/v0.0.3".into(),
                body: Some("vision kitchen".into()),
                draft: false,
                assets: vec![ReleaseAsset {
                    name: "VisionKitchen_0.0.3_x64-setup.exe".into(),
                    browser_download_url: "https://github.com/org/repo/vision003.exe".into(),
                    size: 100,
                }],
            },
            GithubReleaseResponse {
                tag_name: "v0.0.4".into(),
                html_url: "https://github.com/Yeli-Yang/Voice_Kitchen/releases/tag/v0.0.4".into(),
                body: Some("draft".into()),
                draft: true,
                assets: vec![ReleaseAsset {
                    name: "VisionKitchen_0.0.4_x64-setup.exe".into(),
                    browser_download_url: "https://github.com/org/repo/vision004.exe".into(),
                    size: 100,
                }],
            },
        ];

        let picked = select_vision_kitchen_release(&releases).expect("should pick v0.0.3");
        assert_eq!(picked.tag_name, "v0.0.3");
    }
}
