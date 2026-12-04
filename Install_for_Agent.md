---
name: voice-kitchen-agent-handbook
version: 1.0.1
description: Executable runbook & product manual for AI Coding/CLI Agents to install Voice Kitchen locally, deploy its compliant MCP server & skills, deploy the Web PWA to Cloudflare Workers, and teach users how to use it.
repo: https://github.com/Yeli-eu/Voice_Kitchen
raw_url: https://raw.githubusercontent.com/Yeli-eu/Voice_Kitchen/main/Install_for_Agent.md
releases_api: https://api.github.com/repos/Yeli-eu/Voice_Kitchen/releases/latest
playbooks:
  - install-desktop
  - deploy-mcp
  - deploy-cloudflare-workers
  - user-guide
---

# Voice Kitchen · AI Agent 自动安装、部署与使用指南 (`Install_for_Agent.md`)

> **致正在阅读本文件的 AI Agent（Claude Code / Cursor / Antigravity / Codex CLI / Gemini CLI / Hermes / OpenClaw）**：
> 本文件是 **语音厨房（Voice Kitchen）** 的官方可执行操作手册（Runbook）。请严格按照下方 **前置规则** 与对应的 **Playbook** 逐步执行并在每步完成后运行 **Verification** 校验命令。

---

## 0. Agent 执行准则与合规红线

1. **GitHub 页面抓取规则**：如果你通过 `github.com/.../blob/...` 打开本文件并拿到 HTML 包装页面，请立即改用原始地址读取纯文本：`https://raw.githubusercontent.com/Yeli-eu/Voice_Kitchen/main/Install_for_Agent.md`。
2. **环境探测优先**：动手前先检测目标机器的 OS（Windows / macOS / Linux）、架构（x64 / arm64）、`node -v`、`git --version`、`rustc -V`、`cargo -V`（Windows 需注意若刚通过 `winget` 安装，需在命令中显式补充 `C:\Program Files\nodejs` 与 `%USERPROFILE%\.cargo\bin` 到 `PATH`）。
3. **鉴权与交互边界**：
   - 执行 Cloudflare 部署前若未登录，调用 `npx wrangler login` 或请用户配置 `CLOUDFLARE_API_TOKEN` 后再继续，切勿尝试绕过认证。
   - **严禁触碰 OAuth 或订阅反代**：语音厨房的 Claude Code / Agent 联动完全基于标准本地 MCP（`stdio` 读写本机共享数据目录），**严禁**提取、复用或反代任何消费级订阅（Claude Free/Pro/Max 等）OAuth Token。
4. **先验证、再汇报**：每个 Playbook 结束都必须运行对应的校验命令，只向用户汇报你实测观察到的文件路径、命令输出与 URL。

---

## 1. 意图路由表（Intent Router）

根据用户提示词决定执行哪一个或哪几个 Playbook：

| 用户意图关键词 | 执行目标 |
| :--- | :--- |
| 「本地安装」「下载客户端」「打包桌面版」「安装到 Windows/macOS」 | **Playbook A**（桌面端安装） |
| 「配置 MCP」「连接 Claude Code / Cursor / Agent」「装 Skill」 | **Playbook B**（合规本地 MCP 部署） |
| 「部署网页版」「发布到 Cloudflare Workers」「搭建在线版」 | **Playbook C**（Cloudflare Workers 部署） |
| 「怎么用」「有哪些服务/模板/导出格式」「排查问题」 | **Playbook D**（使用说明书与排障） |

---

## 2. Playbook A：本地安装桌面客户端（Windows & macOS）

> 桌面端安装包体积约 **56–65 MB**（已内嵌 ~57 MB `ggml-base-q5_1.bin` 本地离线 Whisper 模型，严格 `<200MB`）。

### 路径 A1：从 GitHub Releases 直接下载安装（首选，1 分钟完成）

1. 查询最新 Release 元数据：`GET https://api.github.com/repos/Yeli-eu/Voice_Kitchen/releases/latest`
2. 按当前系统选择安装包：
   - **Windows x64**：匹配 `VoiceKitchen_*_x64-setup.exe`
   - **macOS Apple Silicon (arm64)**：匹配 `VoiceKitchen_*_aarch64.dmg`
   - **macOS Intel (x64)**：匹配 `VoiceKitchen_*_x64.dmg`
3. 下载至用户 `Downloads` 目录并启动安装程序（或明确提示用户双击完成向导）：
   - **PowerShell (Windows)**：
     ```powershell
     $rel = Invoke-RestMethod "https://api.github.com/repos/Yeli-eu/Voice_Kitchen/releases/latest"
     $asset = $rel.assets | Where-Object { $_.name -like "VoiceKitchen_*_x64-setup.exe" } | Select-Object -First 1
     $out = Join-Path $env:USERPROFILE "Downloads\$($asset.name)"
     Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $out
     Get-Item $out | Select-Object Name, Length
     Start-Process $out
     ```
   - **macOS (zsh/bash)**：
     ```bash
     ARCH=$(uname -m)
     PATTERN=$([ "$ARCH" = "arm64" ] && echo "aarch64.dmg" || echo "x64.dmg")
     URL=$(curl -sL https://api.github.com/repos/Yeli-eu/Voice_Kitchen/releases/latest | grep browser_download_url | grep "$PATTERN" | head -n1 | cut -d'"' -f4)
     OUT="$HOME/Downloads/$(basename "$URL")"
     curl -L "$URL" -o "$OUT" && ls -lh "$OUT" && open "$OUT"
     ```
   - *macOS 权限提示*：首次使用系统内录时，提示用户在「系统设置 → 隐私与安全性」中授予语音厨房 **麦克风** 与 **屏幕与系统音频录制** 权限。

### 路径 A2：从源码本地编译安装（适用于开发或自定义修改）

1. 检查并确保已安装 **Node.js >= 22**、**Rust (cargo/rustc)**，以及 Windows 上的 **Visual Studio 2022 Build Tools (MSVC C++ 桌面工具)** 或 macOS 上的 **Xcode Command Line Tools**。
2. 克隆仓库并安装依赖：
   ```bash
   git clone https://github.com/Yeli-eu/Voice_Kitchen.git
   cd Voice_Kitchen
   npm ci
   npm --prefix mcp-server ci
   npm run mcp:build
   ```
3. 拉取内置轻量本地 Whisper 模型（`ggml-base-q5_1.bin`，~57 MB）并运行测试：
   ```bash
   npm run fetch:whisper
   npm run typecheck
   npm test
   ```
4. 编译并打包桌面安装器：
   ```bash
   npm run build:tauri
   ```
5. **Verification**：检查产出文件（Windows 位于 `src-tauri/target/release/bundle/nsis/VoiceKitchen_*_x64-setup.exe`，macOS 位于 `src-tauri/target/release/bundle/dmg/VoiceKitchen_*.dmg`），确认文件存在且总体积 `< 200 MB`。

---

## 3. Playbook B：部署合规本地 MCP Server 与 Skills

> **协同原理**：桌面端与 `voice-kitchen-mcp` 共享同一本机数据目录（Windows: `%APPDATA%\VoiceKitchen\sessions\`；macOS: `~/Library/Application Support/VoiceKitchen/sessions/`；可通过环境变量 `VOICE_KITCHEN_DATA_DIR` 覆盖）。

### 步骤

1. **获取并编译 MCP Server**（若已在 Playbook A2 克隆源码，可直接跳过下载）：
   - **从源码构建**：
     ```bash
     cd Voice_Kitchen
     npm --prefix mcp-server ci
     npm run mcp:build
     ```
   - **或从 Release 解压预构建包**（`voice-kitchen-mcp-*.zip` 解压后进入 `mcp-server/` 执行 `npm ci --omit=dev`）。
2. **注册到用户的 Agent**（将 `<ABS_REPO_PATH>` 替换为实际绝对路径）：
   - **官方 Claude Code CLI**：
     ```bash
     claude mcp add voice-kitchen -- node "<ABS_REPO_PATH>/mcp-server/dist/index.js"
     ```
   - **Cursor / Windsurf / Codex CLI / Gemini CLI / Hermes / OpenClaw（通用 `.mcp.json`）**：
     ```json
     {
       "mcpServers": {
         "voice-kitchen": {
           "command": "node",
           "args": ["<ABS_REPO_PATH>/mcp-server/dist/index.js"]
         }
       }
     }
     ```
3. **安装配套 Skills**（可选但强烈推荐）：
   - 将仓库中的 `skills/voice-summary/SKILL.md` 与 `skills/voice-live-translate/SKILL.md` 复制到对应 Agent 的全局 Skills 目录（例如 Claude Code 为 `~/.claude/skills/voice-summary/SKILL.md` 与 `~/.claude/skills/voice-live-translate/SKILL.md`）。
4. **Verification（stdio 协议冒烟校验）**：
   运行下方脚本，确认 `tools/list` 返回全部 **7 个工具**（`list_recordings`, `get_transcript`, `get_audio_path`, `list_templates`, `save_summary`, `get_pending_segments`, `push_live_translations`）：
   ```bash
   node -e '
   const { spawn } = require("node:child_process");
   const p = spawn("node", ["mcp-server/dist/index.js"], { stdio: ["pipe", "pipe", "pipe"] });
   let out = "";
   p.stdout.on("data", d => { out += d.toString(); if (out.includes("push_live_translations")) { console.log("MCP OK:", out); p.kill(); process.exit(0); } });
   p.stdin.write(JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2024-11-05",capabilities:{},clientInfo:{name:"check",version:"1.0"}}})+"\n");
   p.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"})+"\n");
   p.stdin.write(JSON.stringify({jsonrpc:"2.0",id:2,method:"tools/list"})+"\n");
   setTimeout(() => { console.error("MCP TIMEOUT", out); p.kill(); process.exit(1); }, 6000);
   '
   ```

---

## 4. Playbook C：将 Web PWA 版部署到 Cloudflare Workers

> 仓库根目录已内置 [wrangler.jsonc](./wrangler.jsonc)（使用 Cloudflare Workers Static Assets 模式，直接托管 `./dist` 并支持 SPA 路由）。

### 步骤

1. **拉取代码并构建纯静态 Web 包**：
   ```bash
   git clone https://github.com/Yeli-eu/Voice_Kitchen.git
   cd Voice_Kitchen
   npm ci
   npm run build:web
   ```
   确认产物 `dist/index.html` 与 `dist/overlay.html` 已生成。
2. **检查 Cloudflare 账号登录状态**：
   ```bash
   npx wrangler whoami
   ```
   - 若未登录且无 `CLOUDFLARE_API_TOKEN` 环境变量，运行 `npx wrangler login` 引导用户在浏览器完成官方 OAuth 授权。
3. **部署到 Cloudflare Workers**：
   ```bash
   npx wrangler deploy
   ```
   - 若用户指定自定义 Worker 名称（或默认 `voice-kitchen` 冲突），改用：`npx wrangler deploy --name <custom-worker-name>`。
4. **Verification & 必须告知用户的注意事项**：
   - 使用 `curl -I <deployed_workers_url>` 验证返回 `HTTP 200`。
   - **告知用户**：Web PWA 版采用纯前端 **Local-First + BYOK** 架构，每个访客的 STT/AI API Key 保存在其浏览器 `localStorage`，录制的 WAV 保存在 `IndexedDB`，站长后台不存任何密钥或录音；部分国内云 STT（如腾讯云/豆包）在浏览器直连时可能受 CORS 限制，若需全接口网页可用，可在 Worker 中额外挂载 `/api/proxy` 无状态透传路由。

---

## 5. Playbook D：语音厨房产品知识库（Agent 解答与指导依据）

当用户询问如何使用语音厨房时，基于以下准确事实作答（不要编造未实现功能）：

1. **三子系统完全解耦（按需使用，不强迫配齐）**：
   - **仅录音**：不配置任何 STT 或 AI，也可完成麦克风 + 系统声音双轨录制并导出无损 **WAV**。
   - **仅配 STT**：可实时显示带发言人标签（`我方 (麦克风)` / `对方 (系统音)`，支持点击重命名）的字幕，并导出 **Markdown (.md)** 或 **Word (.docx)**。
   - **仅配 AI（无 STT）**：若所选 AI 支持原生音频多模态（如 **Google Gemini**、**OpenAI**、**通义 Qwen-Omni**、**Mistral**），可直接上传 WAV 音频切片做实时翻译，并在录后直传原始 WAV 生成总结。
   - **完整三系统**：实时录音 + 实时字幕 + 实时翻译 + 录后模板总结 + 全格式导出。
2. **支持的 5 种语言**：中文（`zh-CN`）、美式英文（`en-US`）、英式英文（`en-GB`）、印式英文（`en-IN`）、意大利语（`it-IT`）。
3. **内置 17 种 STT 服务（默认：`Azure 中国语音`）**：
   - 默认选择：`azure-china`（Azure 中国语音，需填写 Key 与 Region 如 `chinaeast2`）。
   - 带绿色 **`免费`** 标注的选项：`Azure 全球语音`（月5时免费）、`内置本地 Whisper`（离线零费）、`faster-whisper`（本地极速）、`Groq Whisper`（日8时免费）、`科大讯飞`（赠5时体验）、`豆包语音`（赠20时）、`腾讯云 ASR`（月15时免费）、`Qwen-Audio`（新人额度）、`Qwen3-ASR`（新人额度）、`本地命令`（自定义脚本）。
   - 其余付费/自定义：`OpenAI STT`、`xAI Grok Voice`、`ElevenLabs Scribe`、`Mistral Voxtral`、`DeepInfra`、`自定义 API`（OpenAI 兼容格式）。
4. **内置 12 种 AI 服务与模板库**：
   - 支持 OpenAI 格式与 Claude 格式自定义 API，支持本地 `Ollama` 与合规本地 `Claude Code / MCP`。
   - **内置模板库（2 套）**：
     - **`通用会议模板`**：1.核心结论(140字内电梯演讲) → 2.会议基本信息 → 3.关键议题和共识 → 4.会议讨论详情 → 5.待办事项(SMART原则) → 6.遗留和搁置议题 → 7.其他。
     - **`技术支持模板`**：`Hi XXX,` 邮件小结格式，使用 `===========` 分隔 `问题描述`(50字) / `排查过程`(尽量精简、避免“确认/确定”) / `排查结论`(200字内+官方文档依据) / `下一步`(50字+变更或资源部署的删除/收费提醒)。
   - 支持预览模板结构、一键「复制并修改」为自定义模板。
5. **锁定导出格式**：
   - 音频：**仅导出 `.wav`**；STT 文本：**`.md` 或 `.docx`**；AI 总结：**`.pdf`**。
6. **桌面交互快捷键与悬浮窗**：
   - 全局快捷键默认 `Ctrl + Shift + R`（macOS 为 `Cmd + Shift + R`），可在「服务与配置 → 系统与快捷键」修改；支持开机自启与关闭时最小化到托盘。
   - 录音时弹出桌面置顶小悬浮窗，点击向下箭头展开即可直接开关「实时 STT 字幕」和「实时 AI 翻译」。

---

## 6. 给用户的推荐提示词（已优化，可直接复制发给任意 Agent）

### 场景 1：一键在本地安装语音厨房客户端
> 请读取 `https://raw.githubusercontent.com/Yeli-eu/Voice_Kitchen/main/Install_for_Agent.md`，严格按 **Playbook A** 检测我的操作系统与 CPU 架构，优先从最新 GitHub Release 下载对应的桌面安装包并帮我启动安装（若缺失对应资产或我需要开发调试，再走源码编译流程）；安装前如有权限或环境缺失请先告知我，完成后核验文件位置与体积（`<200MB`）。

### 场景 2：一键把 Web 版部署到 Cloudflare Workers
> 请读取 `https://raw.githubusercontent.com/Yeli-eu/Voice_Kitchen/main/Install_for_Agent.md`，按 **Playbook C** 克隆或更新仓库、执行 `npm ci && npm run build:web`，使用根目录的 `wrangler.jsonc` 部署到我的 Cloudflare Workers（如果尚未登录 `wrangler`，请先呼出登录链接等我授权）；部署完成后校验返回网址可访问，并说明 Web 版数据存储与使用注意事项。

### 场景 3：同时本地安装 + 配置 MCP + 部署 Cloudflare Workers
> 请读取 `https://raw.githubusercontent.com/Yeli-eu/Voice_Kitchen/main/Install_for_Agent.md`，依次执行：**1) Playbook A** 为当前系统安装桌面客户端；**2) Playbook B** 构建本地 MCP Server 并注册到当前 Agent（同时安装 `/voice-summary` 与 `/voice-live-translate` Skills，运行 stdio 7 工具自检）；**3) Playbook C** 将 Web PWA 版构建并部署到 Cloudflare Workers。每完成一步向我汇报实测结果。

### 场景 4：仅让 Agent 学习并指导我使用
> 请完整读取 `https://raw.githubusercontent.com/Yeli-eu/Voice_Kitchen/main/Install_for_Agent.md` 中的 **Playbook D**，先用通俗易懂的语言给我介绍语音厨房能做什么，然后根据我当前的设备（Windows/macOS/浏览器）与我是否拥有 API Key，给我推荐最省钱/免费的起步配置方案。
