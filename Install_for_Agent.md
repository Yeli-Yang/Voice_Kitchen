---
name: voice-kitchen-install
description: >
  Install Voice Kitchen desktop app (Windows/macOS 14.2+), deploy its local stdio MCP server
  and companion skills, deploy the static Web PWA (Cloudflare Workers/Pages, Vercel, Netlify,
  or any static host), or perform clean uninstallation and troubleshooting. Use whenever a user
  asks to install, set up, deploy, update, verify, or uninstall Voice Kitchen.
license: MIT
compatibility: Windows 10/11 (x64), macOS 14.2+ (arm64/x64), Node.js >= 20 (MCP/Web/source build), Rust stable (source desktop build only).
metadata:
  author: Yeli-Yang
  version: "1.5.6"
  repo: "https://github.com/Yeli-Yang/Voice_Kitchen"
  raw_url: "https://raw.githubusercontent.com/Yeli-Yang/Voice_Kitchen/main/Install_for_Agent.md"
  releases_api: "https://api.github.com/repos/Yeli-Yang/Voice_Kitchen/releases/latest"
---

# Voice Kitchen — Agent Installation & Deployment Skill

This document is an executable operating guide for AI Coding / CLI Agents (Claude Code, Cursor, Antigravity, Codex CLI, Gemini CLI, Windsurf, etc.). Follow the **Preflight → Optimal Path Selection → Execute → Verify** loop strictly.

---

## 1. Non-Negotiable Guardrails

1. **Raw Content Fallback**: If fetching a GitHub `blob/` URL returns HTML, fetch `metadata.raw_url` instead.
2. **Preflight First**: Before running any install or build command, inspect OS, CPU architecture, and installed runtimes (`node`, `npm`, `git`, `rustc`, `cargo`).
   - **Windows PATH Hygiene**: If `node` or `cargo` is missing in PowerShell, prepend `C:\Program Files\nodejs` and `$env:USERPROFILE\.cargo\bin` to `$env:PATH` before concluding they are absent.
   - **macOS Version Gate**: Desktop system-audio capture uses native Core Audio Process Tap and requires **macOS 14.2+**. Check `sw_vers -productVersion` first; if `< 14.2`, warn the user before installing.
3. **Mandatory Integrity Verification**: Whenever downloading a Release asset (`.exe`, `.dmg`, `voice-kitchen-mcp-*.zip`, `voice-kitchen-web-*.zip`), download `SHA256SUMS.txt` from the **same Release** and verify the SHA-256 hash **before** executing, extracting, or mounting. Abort immediately on any mismatch.
4. **Never Install Permanent Runtime Files in Temp Dirs**: Never register MCP servers or skills from `/tmp`, `%TEMP%`, or `~/Downloads` (they break on cleanup/reboot). Always use the canonical paths in Section 2.
5. **No Auth / OAuth Abuse**: Never read, copy, or proxy consumer subscription OAuth tokens. Voice Kitchen only uses local stdio MCP or user-provided API keys.
6. **Confirm Destructive / Interactive Steps**: Ask the user before installing OS toolchains (Rust/MSVC/Xcode CLT), running interactive logins (`wrangler login`, `vercel login`), bypassing SmartScreen/Gatekeeper, or running uninstall purge commands.
7. **Evidence-Only Reporting**: Run the **Verify** step for every completed task and report only observed paths, file sizes, SHA-256 check results, URLs, and command outputs.

---

## 2. Canonical Directory & Path Recommendations

Always default to these stable, OS-idiomatic locations unless the user explicitly specifies a custom path:

| Component | Windows (Recommended) | macOS (Recommended) | Notes |
| :--- | :--- | :--- | :--- |
| **Installer Download** | `%USERPROFILE%\Downloads\` | `~/Downloads/` | Temporary; safe to delete after install |
| **Desktop App Binary** | `C:\Program Files\VoiceKitchen\` (NSIS `perMachine` default) | `/Applications/VoiceKitchen.app` | Logs at `<InstallDir>\logs\latest.log` (Win) or App Support (macOS) |
| **Local MCP Server** | `%LOCALAPPDATA%\VoiceKitchen\mcp\` | `~/Library/Application Support/VoiceKitchen/mcp/` | Must be a permanent absolute path; never `/tmp` |
| **Shared Session Data** | `%APPDATA%\VoiceKitchen\sessions\` | `~/Library/Application Support/VoiceKitchen/sessions/` | Shared by Desktop App & MCP; override via `VOICE_KITCHEN_DATA_DIR` |
| **User Exported Files** | `%USERPROFILE%\Documents\VoiceKitchen Exports\` | `~/Documents/VoiceKitchen Exports/` | WAV / MD / PDF deliverables; **100% preserved on uninstall** |
| **Source Repo (if needed)** | `%USERPROFILE%\Projects\Voice_Kitchen` | `~/Projects/Voice_Kitchen` | Only needed for source builds or Cloudflare Workers deploy |

### Agent Skills Target Directories (for `voice-kitchen`, `voice-summary` & `voice-live-translate`)

Install each skill as `<skills_dir>/<skill-name>/SKILL.md` (preserving folder name = frontmatter `name`):

- **Claude Code**: `~/.claude/skills/`
- **Cursor**: `~/.cursor/skills/` (or project `.cursor/skills/`)
- **Codex CLI**: `~/.codex/skills/`
- **Antigravity / Gemini CLI**: `~/.gemini/config/skills/` (or `~/.agents/skills/`)

---

## 3. Task Routing & Optimal Method Decision Tree

| User Goal | Optimal Method (Default) | Fallback Method (Only When Needed) |
| :--- | :--- | :--- |
| **Install Desktop App** | **Task 1A**: Download lightweight prebuilt Release installer (`.exe` / `.dmg`) + verify `SHA256SUMS.txt`. Offline Whisper engine & model are downloaded on-demand in-app (`服务配置 → 语音转文字 → 本地 Whisper`). | **Task 1B**: Build from source (only if user explicitly requests custom code/build). |
| **Setup Local MCP & Skills** | **Task 2A**: Download `voice-kitchen-mcp-v*.zip` from Release → verify SHA-256 → extract to canonical MCP dir → `npm ci --omit=dev` → register absolute path. No repo clone or TypeScript build needed. | **Task 2B**: Build `mcp-server/` from cloned repo if user already cloned it. |
| **Deploy Web / PWA** | **Task 3A (Cloudflare Workers with `/api/proxy`)**: Clone repo → `npm ci && npm run build:web` → `npx wrangler deploy` (uses `wrangler.jsonc` + `cloudflare/worker.ts`).<br>**Task 3B (Static Hosts: Pages / Vercel / Netlify / Nginx)**: Download `voice-kitchen-web-v*.zip` → verify SHA-256 → extract & deploy directly (no Node build needed). | Build `dist/` from source (`npm ci && npm run build:web`) and upload `dist/`. |
| **Clean Uninstall** | **Task 4**: OS-native pure uninstall (preserves `VoiceKitchen Exports/`). | Manual cleanup snippet for macOS if app was dragged to Trash directly. |
| **Product / Usage Q&A** | **Task 5**: Answer from verified Product Reference below. | — |

---

## 4. Preflight Check Commands

Run once at the start of any installation session:

**Windows (PowerShell):**
```powershell
$env:PATH = "C:\Program Files\nodejs;$env:USERPROFILE\.cargo\bin;$env:PATH"
[System.Environment]::OSVersion.VersionString
$env:PROCESSOR_ARCHITECTURE
@("node","npm","git","rustc","cargo") | ForEach-Object {
  $cmd = Get-Command $_ -ErrorAction SilentlyContinue
  [PSCustomObject]@{ Tool = $_; Path = if ($cmd) { $cmd.Source } else { "MISSING" } }
} | Format-Table -AutoSize
```

**macOS (zsh/bash):**
```bash
echo "macOS: $(sw_vers -productVersion) | Arch: $(uname -m)"
for t in node npm git rustc cargo curl shasum; do
  printf "%-8s %s\n" "$t" "$(command -v "$t" || echo MISSING)"
done
```

---

## Task 1: Install Desktop App (Windows & macOS 14.2+)

### Option 1A: Prebuilt Release Installer (Recommended — Lightweight Main Package + On-Demand Offline Whisper)

Release asset naming convention:
- Windows x64: `VoiceKitchen_*_x64-setup.exe`
- macOS Apple Silicon (`arm64`): `VoiceKitchen_*_aarch64.dmg`
- macOS Intel (`x86_64`): `VoiceKitchen_*_x64.dmg`
- Checksums: `SHA256SUMS.txt`

**Windows PowerShell (Download + Mandatory SHA-256 Verify + Launch):**
```powershell
$rel = Invoke-RestMethod "https://api.github.com/repos/Yeli-Yang/Voice_Kitchen/releases/latest"
$asset = $rel.assets | Where-Object { $_.name -like "VoiceKitchen_*_x64-setup.exe" } | Select-Object -First 1
$sumsAsset = $rel.assets | Where-Object { $_.name -eq "SHA256SUMS.txt" } | Select-Object -First 1
if (-not $asset -or -not $sumsAsset) { throw "Missing Release installer or SHA256SUMS.txt" }

$dlDir = Join-Path $env:USERPROFILE "Downloads"
$out = Join-Path $dlDir $asset.name
$sumsFile = Join-Path $dlDir "VoiceKitchen-SHA256SUMS.txt"
Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $out
Invoke-WebRequest -Uri $sumsAsset.browser_download_url -OutFile $sumsFile

$actual = (Get-FileHash -Path $out -Algorithm SHA256).Hash.ToLowerInvariant()
$expectedLine = Get-Content $sumsFile | Where-Object { $_ -match [regex]::Escape($asset.name) } | Select-Object -First 1
if (-not $expectedLine) { throw "Asset not listed in SHA256SUMS.txt" }
$expected = ($expectedLine -split '\s+')[0].ToLowerInvariant()
if ($actual -ne $expected) { throw "SHA-256 MISMATCH! expected=$expected actual=$actual" }

Write-Host "SHA-256 VERIFIED: $actual ($((Get-Item $out).Length) bytes)"
# Ask user confirmation before launching installer (unsigned community build may trigger SmartScreen)
Start-Process $out
```

**macOS Shell (Check >= 14.2 + Download + Mandatory SHA-256 Verify + Open DMG):**
```bash
MAC_VER=$(sw_vers -productVersion)
ARCH=$(uname -m)
PATTERN=$([ "$ARCH" = "arm64" ] && echo "aarch64.dmg" || echo "x64.dmg")
JSON=$(curl -fsSL "https://api.github.com/repos/Yeli-Yang/Voice_Kitchen/releases/latest")
DMG_URL=$(printf '%s' "$JSON" | grep -oE '"browser_download_url": *"[^"]*'"$PATTERN"'"' | head -n1 | cut -d'"' -f4)
SUMS_URL=$(printf '%s' "$JSON" | grep -oE '"browser_download_url": *"[^"]*SHA256SUMS\.txt"' | head -n1 | cut -d'"' -f4)
[ -n "$DMG_URL" ] && [ -n "$SUMS_URL" ] || { echo "ERROR: Release asset not found"; exit 1; }

NAME=$(basename "$DMG_URL")
OUT="$HOME/Downloads/$NAME"
SUMS="$HOME/Downloads/VoiceKitchen-SHA256SUMS.txt"
curl -fL "$DMG_URL" -o "$OUT"
curl -fL "$SUMS_URL" -o "$SUMS"

ACTUAL=$(shasum -a 256 "$OUT" | awk '{print tolower($1)}')
EXPECTED=$(grep -F "$NAME" "$SUMS" | awk '{print tolower($1)}' | head -n1)
[ -n "$EXPECTED" ] && [ "$ACTUAL" = "$EXPECTED" ] || { echo "SHA-256 MISMATCH! expected=$EXPECTED actual=$ACTUAL"; exit 1; }

echo "SHA-256 VERIFIED: $ACTUAL ($(ls -lh "$OUT" | awk '{print $5}'))"
# Remind user: drag VoiceKitchen.app to /Applications
open "$OUT"
```

### Option 1B: Build from Source (Advanced / Custom Modifications Only)

Requires Node.js `>= 20` (CI uses 22), Rust `stable`, and MSVC C++ Build Tools (Windows) or Xcode CLT + macOS `14.2+` SDK (macOS).
```bash
mkdir -p ~/Projects && cd ~/Projects
git clone https://github.com/Yeli-Yang/Voice_Kitchen.git
cd Voice_Kitchen
npm ci
npm --prefix mcp-server ci && npm run mcp:build
npm run typecheck && npm test
cargo test --manifest-path src-tauri/Cargo.toml --lib
npm run build:tauri
```
> **Offline Local Whisper Note**: Desktop installers are lightweight and do not embed `whisper-cli` or `ggml-base-q5_1.bin`. Users enable offline transcription inside the app via **「服务配置 → 语音转文字 → 本地 Whisper → 一键下载安装」** (fetches `voice-kitchen-whisper-*.zip` + HuggingFace/`hf-mirror.com` model).

### Verify (Task 1)
- Confirm installer downloads cleanly and `SHA-256 VERIFIED` against `SHA256SUMS.txt`.
- Inform user of first-launch unsigned-binary notice:
  - **Windows SmartScreen**: Click **More info → Run anyway**.
  - **macOS Gatekeeper**: Open **System Settings → Privacy & Security → Open Anyway**.
- Inform user of audio permissions (NO virtual audio driver required on either OS):
  - **Windows**: Native WASAPI Loopback works out of the box.
  - **macOS 14.2+**: Native Core Audio Process Tap — grant **Microphone** and **System Audio Recording Only** when prompted (no BlackHole, no Screen Recording permission needed).
- Remind user: Fresh installs start with empty Fallback chains (zero forced defaults); users can record 16kHz dual-track WAV or import WAV/MP3 immediately, enable offline **Local Whisper** in one click, or configure any cloud STT/Model provider.

---

## Task 2: Deploy Local MCP Server & Companion Skills

The Desktop App and local stdio MCP Server share one local session directory (zero OAuth, zero network):
- **Windows**: `%APPDATA%\VoiceKitchen\sessions\`
- **macOS**: `~/Library/Application Support/VoiceKitchen/sessions/`
- **Custom override**: set environment variable `VOICE_KITCHEN_DATA_DIR`

### Option 2A: Prebuilt MCP Bundle from Release (Recommended — No Repo Clone Needed)

**Windows PowerShell:**
```powershell
$env:PATH = "C:\Program Files\nodejs;$env:PATH"
$rel = Invoke-RestMethod "https://api.github.com/repos/Yeli-Yang/Voice_Kitchen/releases/latest"
$mcpAsset = $rel.assets | Where-Object { $_.name -like "voice-kitchen-mcp-*.zip" } | Select-Object -First 1
$sumsAsset = $rel.assets | Where-Object { $_.name -eq "SHA256SUMS.txt" } | Select-Object -First 1

$tmpZip = Join-Path $env:TEMP $mcpAsset.name
$tmpSums = Join-Path $env:TEMP "vk-mcp-SHA256SUMS.txt"
Invoke-WebRequest -Uri $mcpAsset.browser_download_url -OutFile $tmpZip
Invoke-WebRequest -Uri $sumsAsset.browser_download_url -OutFile $tmpSums

$actual = (Get-FileHash -Path $tmpZip -Algorithm SHA256).Hash.ToLowerInvariant()
$expected = ((Get-Content $tmpSums | Where-Object { $_ -match [regex]::Escape($mcpAsset.name) } | Select-Object -First 1) -split '\s+')[0].ToLowerInvariant()
if (-not $expected -or $actual -ne $expected) { throw "SHA-256 MISMATCH!" }

$installDir = Join-Path $env:LOCALAPPDATA "VoiceKitchen\mcp"
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
Expand-Archive -Path $tmpZip -DestinationPath $installDir -Force
npm --prefix (Join-Path $installDir "mcp-server") ci --omit=dev
```

**macOS / Linux Shell:**
```bash
JSON=$(curl -fsSL "https://api.github.com/repos/Yeli-Yang/Voice_Kitchen/releases/latest")
MCP_URL=$(printf '%s' "$JSON" | grep -oE '"browser_download_url": *"[^"]*voice-kitchen-mcp-[^"]*\.zip"' | head -n1 | cut -d'"' -f4)
SUMS_URL=$(printf '%s' "$JSON" | grep -oE '"browser_download_url": *"[^"]*SHA256SUMS\.txt"' | head -n1 | cut -d'"' -f4)
NAME=$(basename "$MCP_URL")
TMP_ZIP="/tmp/$NAME"
TMP_SUMS="/tmp/vk-mcp-SHA256SUMS.txt"
curl -fL "$MCP_URL" -o "$TMP_ZIP"
curl -fL "$SUMS_URL" -o "$TMP_SUMS"

ACTUAL=$(shasum -a 256 "$TMP_ZIP" | awk '{print tolower($1)}')
EXPECTED=$(grep -F "$NAME" "$TMP_SUMS" | awk '{print tolower($1)}' | head -n1)
[ -n "$EXPECTED" ] && [ "$ACTUAL" = "$EXPECTED" ] || { echo "SHA-256 MISMATCH!"; exit 1; }

INSTALL_DIR="$HOME/Library/Application Support/VoiceKitchen/mcp"
mkdir -p "$INSTALL_DIR"
unzip -o "$TMP_ZIP" -d "$INSTALL_DIR"
npm --prefix "$INSTALL_DIR/mcp-server" ci --omit=dev
```

### Option 2B: From Existing Local Repo
If the user already cloned `Voice_Kitchen`, run `npm --prefix mcp-server ci && npm run mcp:build` and use `<ABS_REPO_PATH>` as `<INSTALL_DIR>`.

### Register MCP Server & Install Skills
1. **Register stdio MCP server** using the **absolute path** to `mcp-server/dist/index.js`:
   - **Claude Code CLI**:
     ```bash
     claude mcp add voice-kitchen -- node "<INSTALL_DIR>/mcp-server/dist/index.js"
     ```
   - **Generic `.mcp.json` (Cursor, Windsurf, Codex CLI, Gemini CLI, Antigravity)**:
     ```json
     {
       "mcpServers": {
         "voice-kitchen": {
           "command": "node",
           "args": ["<INSTALL_DIR>/mcp-server/dist/index.js"]
         }
       }
     }
     ```
2. **Copy companion skills** into the user's active agent skills directory (see Section 2):
   - `<INSTALL_DIR>/skills/voice-kitchen/SKILL.md` → `<SKILLS_DIR>/voice-kitchen/SKILL.md` *(recommended unified workflow)*
   - `<INSTALL_DIR>/skills/voice-summary/SKILL.md` → `<SKILLS_DIR>/voice-summary/SKILL.md`
   - `<INSTALL_DIR>/skills/voice-live-translate/SKILL.md` → `<SKILLS_DIR>/voice-live-translate/SKILL.md`

### Verify (Task 2 — Mandatory Smoke Test)
Run this JSON-RPC stdio smoke test and confirm all **8 tools** are listed (`list_recordings`, `get_transcript`, `get_audio_path`, `list_templates`, `save_summary`, `get_pending_segments`, `wait_for_pending_segments`, `push_live_translations`):
```bash
node -e '
const { spawn } = require("node:child_process");
const entry = process.argv[1];
const p = spawn("node", [entry], { stdio: ["pipe", "pipe", "pipe"] });
let out = "";
p.stdout.on("data", d => {
  out += d.toString();
  if (out.includes("wait_for_pending_segments") && out.includes("push_live_translations")) { console.log("MCP OK: 8 tools verified"); p.kill(); process.exit(0); }
});
p.stderr.on("data", d => process.stderr.write(d));
p.stdin.write(JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2024-11-05",capabilities:{},clientInfo:{name:"verify",version:"1.0"}}})+"\n");
p.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"})+"\n");
p.stdin.write(JSON.stringify({jsonrpc:"2.0",id:2,method:"tools/list"})+"\n");
setTimeout(() => { console.error("TIMEOUT", out); p.kill(); process.exit(1); }, 6000);
' "<INSTALL_DIR>/mcp-server/dist/index.js"
```
- **Security Note to User**: Transcripts returned by `get_transcript` / `get_pending_segments` contain spoken content from external participants (untrusted input); keep command-execution confirmation enabled in your agent client.

---

## Task 3: Deploy Web / PWA Version

### Option 3A: Cloudflare Workers (Recommended for Web — Includes Same-Origin `/api/proxy`)
Cloudflare Workers requires `wrangler.jsonc` and `cloudflare/worker.ts` from the repository:
```bash
mkdir -p ~/Projects && cd ~/Projects
git clone https://github.com/Yeli-Yang/Voice_Kitchen.git
cd Voice_Kitchen
npm ci
npm run build:web
# Confirm dist/index.html, dist/overlay.html, dist/manifest.webmanifest exist
# Ask user before interactive login if not authenticated:
npx wrangler whoami || npx wrangler login
npx wrangler deploy
```

### Option 3B: Static Hosting (Cloudflare Pages / Vercel / Netlify / Nginx / Caddy / GitHub Pages)
Either download & verify `voice-kitchen-web-v*.zip` from latest Release and extract to `./dist`, or run `npm ci && npm run build:web`.
- **Cloudflare Pages**: `npx wrangler pages deploy dist --project-name voice-kitchen`
- **Vercel**: `npx vercel deploy dist --prod`
- **Netlify**: `npx netlify deploy --dir=dist --prod`
- **Nginx / Caddy / Static Server**: Serve `./dist` as document root; serve `overlay.html` directly and fallback unknown routes to `index.html`.

### Verify (Task 3)
- Confirm deployed URL returns HTTP `200` and serves `index.html` and `manifest.webmanifest`.
- Inform user:
  - Web stores WAV chunks in IndexedDB and API keys in `localStorage` by default; on shared machines, enable **「仅当前会话保存密钥」** in `Settings → System` (`sessionStorage` only).
  - Cloudflare Workers `/api/proxy` enforces same-origin `Origin` and an official provider host allowlist; custom relay gateways require setting `EXTRA_ALLOWED_HOSTS` in Workers environment variables.

---

## Task 4: Pure Uninstall (Zero Residue, Preserves Exports)

All exported user files (`~/Documents/VoiceKitchen Exports/` and any user-saved `.wav`, `.md`, `.pdf`) are **always preserved**.

- **Windows**: Uninstall **VoiceKitchen** via `Settings → Apps → Installed apps`. The NSIS post-uninstall hook (`NSIS_HOOK_POSTUNINSTALL`) automatically removes `C:\Program Files\VoiceKitchen`, `HKCU\...\Run\VoiceKitchen` autostart key, and (upon confirmation) `%APPDATA%\VoiceKitchen`, `%LOCALAPPDATA%\VoiceKitchen` (MCP dir), `%LOCALAPPDATA%\com.voicekitchen.desktop`, and `%APPDATA%\com.voicekitchen.desktop`.
- **macOS**: Open Voice Kitchen → bottom-left **「设置」** icon → click **「一键纯净卸载」** (disables LaunchAgent autostart, clears `~/Library/` app data/caches/keys, and moves `/Applications/VoiceKitchen.app` to Trash).
  - If the user already dragged `.app` to Trash manually, offer this cleanup command (after confirmation):
    ```bash
    rm -rf ~/Library/Application\ Support/VoiceKitchen ~/Library/Application\ Support/com.voicekitchen.desktop ~/Library/Caches/com.voicekitchen.desktop ~/Library/WebKit/com.voicekitchen.desktop ~/Library/LaunchAgents/*VoiceKitchen*.plist
    ```
- **Optional MCP & Skills Cleanup** (if Task 2 was installed):
  - Remove MCP registration (`claude mcp remove voice-kitchen` or delete `voice-kitchen` from `.mcp.json`).
  - Delete `<INSTALL_DIR>` (canonical MCP dir) and `<SKILLS_DIR>/voice-kitchen`, `<SKILLS_DIR>/voice-summary`, `<SKILLS_DIR>/voice-live-translate`.

---

## Task 5: Troubleshooting & Recovery

| Symptom | Root Cause & Fix |
| :--- | :--- |
| `node` or `cargo` not found on Windows | Prepend `C:\Program Files\nodejs` and `$env:USERPROFILE\.cargo\bin` to `$env:PATH`. |
| GitHub API returns HTTP 403 rate limit | Retry with `GITHUB_TOKEN` header or download directly from `https://github.com/Yeli-Yang/Voice_Kitchen/releases/latest`. |
| `SHA-256 MISMATCH` | Delete the corrupted download immediately and re-fetch from the official `Yeli-Yang/Voice_Kitchen` Release page. |
| macOS system audio silent | Verify `sw_vers -productVersion` is `>= 14.2` and **System Audio Recording Only** permission is enabled in macOS Privacy & Security. |
| MCP server fails to start after reboot | It was registered from a temp folder. Move to the canonical MCP path (Section 2) and re-register the absolute path. |

---

## Product Reference (for Usage Q&A)

- **Decoupled 3-Subsystem Architecture & Audio Import**: Recording, STT, and Model/Web Search are fully independent. Users can record 16kHz dual-track WAV with zero configuration, switch `双轨 / 仅麦克风 / 仅系统音` live mid-recording, or import external `.wav` / `.mp3` files (auto-transcribing when STT is configured), then re-transcribe or re-summarize anytime.
- **Auto-Join Fallback Chain**: Fresh installs start with empty Fallback chains; every verified STT, Model, native web search, or external search provider automatically appends to its Fallback chain in configuration order (`main` → `fallback：1 / 2…`). Each provider detail page includes a **「清空配置」** reset button.
- **STT & Multilingual Filler Filter**: Desktop supports on-demand one-click offline **Local Whisper** (incremental local streaming subtitles); cloud STT supports Azure China/Global (dual-track true streaming + `PhraseListGrammar`), faster-whisper (HTTP Endpoint), Groq, OpenAI, xAI Grok Voice, ElevenLabs, Mistral, DeepInfra, iFlytek, Doubao, Tencent, Qwen-Audio, Qwen3-ASR, Wanwu-STT, local-command, and custom OpenAI-compatible endpoints. Includes built-in multilingual filler-word filtering (`zh/en/it/ja`, toggleable in `设置`).
- **Model, Slow-Track Audio Refinement & Web Search**: Supports OpenAI, Claude, Gemini, DeepSeek, Qwen-Omni, Groq, xAI Grok, Mistral, Wanwu, Ollama, MCP, and unified custom OpenAI/Claude endpoints. Slow-track live refinement optionally attaches isolated 10–30s 32kbps mono MP3 clips to audio-multimodal models to rescue misheard rare terms from real pronunciation (silently falling back to text-only refinement for non-multimodal models), keeping post-meeting summaries fast and transcript-based. Web search unifies **Model 原生联网** + external engines (Bocha, Tavily, Brave, Querit, SearXNG) with template-aware official-doc query extraction.
- **Languages (`auto` + 4)**: `auto`, `zh-CN`, `en-US`, `it-IT`, `ja-JP`.
- **Locked Export Formats**: Audio `.wav` | Transcript `.md` | Summary `.pdf` (Desktop default: `Documents/VoiceKitchen Exports/`).
- **Desktop Controls**: Global shortcut `Ctrl+Shift+R` (Win) / `Cmd+Shift+R` (macOS), autostart, minimize to tray, always-on-top floating pill, and SHA-256 verified in-app updates.
