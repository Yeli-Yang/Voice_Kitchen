---
name: voice-kitchen-install
description: Install Voice Kitchen desktop app, deploy local MCP server and skills, deploy generic static Web PWA, or answer usage questions.
repo: https://github.com/Yeli-Yang/Voice_Kitchen
raw_url: https://raw.githubusercontent.com/Yeli-Yang/Voice_Kitchen/main/Install_for_Agent.md
releases_api: https://api.github.com/repos/Yeli-Yang/Voice_Kitchen/releases/latest
---

# Voice Kitchen Agent Skill

## Rules
1. If fetching the GitHub blob URL returns HTML, fetch raw_url instead.
2. Inspect OS, CPU arch, git, node, rustc, cargo before running commands. On Windows, prepend C:\Program Files\nodejs and %USERPROFILE%\.cargo\bin to PATH if missing.
3. Never read, reuse, or proxy consumer subscription OAuth tokens. Only use official MCP stdio or user-provided API keys.
4. Prompt the user before elevated system toolchain installs or browser login steps (e.g. wrangler login, vercel login).
5. Run the Verify step after each task and report only observed paths, sizes, URLs, and outputs.

## Task Routing
- Install desktop app -> Task 1
- Configure MCP / Claude Code / Agent skills -> Task 2
- Deploy Web version (Cloudflare, Vercel, Netlify, static server) -> Task 3
- Explain features or recommend setup -> Task 4

## Task 1: Install Desktop App (Windows and macOS)

Option A: Prebuilt installer from latest GitHub Release (recommended).
Query releases_api and match asset by platform:
- Windows x64: VoiceKitchen_*_x64-setup.exe
- macOS arm64: VoiceKitchen_*_aarch64.dmg
- macOS x64: VoiceKitchen_*_x64.dmg

Windows PowerShell:
```powershell
$rel = Invoke-RestMethod "https://api.github.com/repos/Yeli-Yang/Voice_Kitchen/releases/latest"
$asset = $rel.assets | Where-Object { $_.name -like "VoiceKitchen_*_x64-setup.exe" } | Select-Object -First 1
$out = Join-Path $env:USERPROFILE "Downloads\$($asset.name)"
Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $out
Get-Item $out | Select-Object Name, Length
Start-Process $out
```

macOS shell:
```bash
ARCH=$(uname -m)
PATTERN=$([ "$ARCH" = "arm64" ] && echo "aarch64.dmg" || echo "x64.dmg")
URL=$(curl -sL https://api.github.com/repos/Yeli-Yang/Voice_Kitchen/releases/latest | grep browser_download_url | grep "$PATTERN" | head -n1 | cut -d'"' -f4)
OUT="$HOME/Downloads/$(basename "$URL")"
curl -L "$URL" -o "$OUT" && ls -lh "$OUT" && open "$OUT"
```

Option B: Build from source (requires Node >= 22, Rust, and MSVC VCTools on Windows or Xcode CLT on macOS).
```bash
git clone https://github.com/Yeli-Yang/Voice_Kitchen.git
cd Voice_Kitchen
npm ci
npm --prefix mcp-server ci && npm run mcp:build
npm run fetch:whisper
npm run typecheck && npm test
npm run build:tauri
```
Note: Prebuilt Release installers already bundle static `whisper-cli`, whereas `npm run fetch:whisper` downloads and verifies `ggml-base-q5_1.bin` only; for local-whisper in a source build, also compile/place `whisper-cli` into `src-tauri/resources/binaries/` (or system PATH).

Verify:
- Confirm installer exists (under 200 MB; bundles static `whisper-cli` v1.7.6 + `ggml-base-q5_1.bin` SHA256 `422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898` for out-of-the-box offline Whisper).
- Compare downloaded archive/installer SHA256 with `SHA256SUMS.txt` on Release when available.
- On macOS, remind user to grant Microphone permissions and install BlackHole 2ch (with Multi-Output Device in Audio MIDI Setup) if capturing system audio.
- Note on un-notarized/unsigned community binaries: warn user before bypassing macOS Gatekeeper or Windows SmartScreen.

## Task 2: Deploy Local MCP Server and Skills

Desktop app and MCP server share one local directory (zero OAuth):
- Windows: %APPDATA%\VoiceKitchen\sessions\
- macOS: ~/Library/Application Support/VoiceKitchen/sessions/
- Override env var: VOICE_KITCHEN_DATA_DIR

Steps:
1. Build mcp-server/dist/index.js from repo (npm --prefix mcp-server ci && npm run mcp:build) or extract voice-kitchen-mcp-*.zip and run npm ci --omit=dev inside mcp-server/.
2. Register MCP server with absolute path <ABS_REPO_PATH>:
   Claude Code CLI:
   claude mcp add voice-kitchen -- node "<ABS_REPO_PATH>/mcp-server/dist/index.js"

   Generic .mcp.json (Cursor, Windsurf, Codex CLI, Gemini CLI, Hermes, OpenClaw):
   {
     "mcpServers": {
       "voice-kitchen": {
         "command": "node",
         "args": ["<ABS_REPO_PATH>/mcp-server/dist/index.js"]
       }
     }
   }
3. Copy skills/voice-summary/SKILL.md and skills/voice-live-translate/SKILL.md to the user agent skills folder (e.g. ~/.claude/skills/).

Verify:
Run stdio smoke test and confirm 7 tools appear (list_recordings, get_transcript, get_audio_path, list_templates, save_summary, get_pending_segments, push_live_translations):
```bash
node -e '
const { spawn } = require("node:child_process");
const p = spawn("node", ["mcp-server/dist/index.js"], { stdio: ["pipe", "pipe", "pipe"] });
let out = "";
p.stdout.on("data", d => { out += d.toString(); if (out.includes("push_live_translations")) { console.log(out); p.kill(); process.exit(0); } });
p.stdin.write(JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2024-11-05",capabilities:{},clientInfo:{name:"check",version:"1.0"}}})+"\n");
p.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"})+"\n");
p.stdin.write(JSON.stringify({jsonrpc:"2.0",id:2,method:"tools/list"})+"\n");
setTimeout(() => { console.error("TIMEOUT", out); p.kill(); process.exit(1); }, 6000);
'
```
- Inform user: Transcripts passed to MCP (`get_transcript`, `get_pending_segments`) may contain untrusted spoken content from external participants; run agent skills with command-execution confirmation enabled.

## Task 3: Deploy Web App (Generic Static Build)

Web PWA is pure static HTML/JS/CSS with no backend database.

1. Build static bundle:
```bash
git clone https://github.com/Yeli-Yang/Voice_Kitchen.git
cd Voice_Kitchen
npm ci
npm run build:web
```
Confirm dist/index.html, dist/overlay.html, and dist/manifest.webmanifest exist.

2. Deploy dist/ to the target host requested by user:
- Cloudflare Workers (uses repo wrangler.jsonc):
  npx wrangler whoami || npx wrangler login
  npx wrangler deploy
- Cloudflare Pages:
  npx wrangler pages deploy dist --project-name voice-kitchen
- Vercel:
  npx vercel deploy dist --prod
- Netlify:
  npx netlify deploy --dir=dist --prod
- Any static host / Nginx / Caddy / GitHub Pages:
  Serve ./dist as document root; serve overlay.html directly and fallback unknown routes to index.html.

Verify:
- Check deployed URL returns HTTP 200.
- Inform user: Web stores WAV audio chunked in IndexedDB and API keys in localStorage by default (users on shared devices can enable `sessionOnlyKeys` in Settings to keep secrets in `sessionStorage` only). Cloudflare Workers `/api/proxy` enforces same-origin `Origin` and an official host allowlist; custom gateways require configuring `EXTRA_ALLOWED_HOSTS` in Workers env vars.

## Task 4: Product Reference

Subsystems (independent, graceful degradation):
- Recording: works standalone; captures mic (left channel, me) + system audio (right channel, remote).
- STT: 17 providers, default azure-china (F0 5h/mo free tier). Free-marked providers: azure-china, azure-global, local-whisper (bundled static whisper-cli + quantized model), faster-whisper, groq, iflytek, doubao, tencent, qwen-audio, qwen3-asr, local-command. Paid/custom: openai, xai, elevenlabs, mistral, deepinfra, custom-api.
- AI: 12 providers, custom OpenAI and Claude formats supported. Audio multimodal direct-pass (16kHz mono <=18MB) supported on openai (gpt-4o-audio-*), gemini, qwen-omni, mistral (voxtral-*). Also supports ollama and claude-code-mcp.

Languages (4): zh-CN, en-US, it-IT, ja-JP.

Builtin Templates (2):
- general-meeting: 7 sections (core conclusion <=140 chars, basic info, consensus, details, SMART todos, deferred items, other).
- tech-support: customer summary format (Hi XXX, =========== sections for issue ~50 chars, troubleshooting avoiding absolute words like confirm/certain, conclusion <=200 chars with official docs, next steps <=50 chars reminding cleanup/billing).

Locked Export Formats:
- Audio: WAV only (.wav)
- Transcript: Markdown (.md) or Word (.docx)
- Summary: PDF (.pdf)

Desktop Controls:
- Global shortcut: Ctrl+Shift+R (Win) / Cmd+Shift+R (macOS).
- Supports autostart, minimize to tray, and always-on-top floating pill with live STT and translation toggles.

## Short User Prompts
- Desktop install: 读取 https://github.com/Yeli-Yang/Voice_Kitchen/blob/main/Install_for_Agent.md，帮我本地安装Voice Kitchen客户端。
- Web deploy: 读取 https://github.com/Yeli-Yang/Voice_Kitchen/blob/main/Install_for_Agent.md，把Voice Kitchen Web 版部署到 [Cloudflare Workers / Vercel / Netlify / 我的静态服务器]。
- MCP setup: 读取 https://github.com/Yeli-Yang/Voice_Kitchen/blob/main/Install_for_Agent.md，帮我配置Voice Kitchen的本地 MCP 服务和配套 Skills。
- Usage guide: 读取 https://github.com/Yeli-Yang/Voice_Kitchen/blob/main/Install_for_Agent.md，告诉我Voice Kitchen怎么用。
