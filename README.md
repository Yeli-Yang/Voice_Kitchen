# Voice Kitchen

基于 **Tauri v2（Windows + macOS 原生桌面端）** 与 **Web（PWA 网页端）** 双发布架构打造，遵循 Apple Design 流体交互与层次材质设计理念。

## 普通用户三步上手（无需编程环境）

1. **下载安装包**：前往 [GitHub Releases 最新版本页](https://github.com/Yeli-Yang/Voice_Kitchen/releases/latest) 下载对应系统的安装包（所有发布包与安装包均提供 `SHA256SUMS.txt` 校验）：
   - **Windows**：下载 `VoiceKitchen_*_x64-setup.exe`（原生 WASAPI Loopback 双轨内录，无需虚拟声卡）。
   - **macOS（需 macOS 14.2+）**：Apple 芯片选 `VoiceKitchen_*_aarch64.dmg`，Intel 芯片选 `VoiceKitchen_*_x64.dmg`（原生 Core Audio Process Tap 双轨内录，**无需安装 BlackHole 虚拟声卡、无需录屏权限、保留系统音量键**；首次录音按提示授权「仅系统音频录制」即可）。
2. **首次打开放行系统提示**（当前开源构建尚未购买商业代码签名证书）：
   - **Windows**：如弹出「Windows 已保护你的电脑」，点击 **更多信息 → 仍要运行**。
   - **macOS**：如提示「无法验证开发者」，打开 **系统设置 → 隐私与安全性**，点击 **仍要打开**。
3. **零密钥开箱使用**：
   - 桌面端默认已启用 **内置离线 Whisper**，安装打开后无需申请任何 API 密钥即可直接开始双轨录音与本地转写。
   - 如需更快的云端转写、实时翻译或 AI 总结，进入 **「服务与配置」**，每个服务右侧均提供 **「获取密钥」** 官方控制台入口；所有修改自动保存并自动检测连通性。

> **Web 演示站点隐私提示**：浏览器端无法直接跨域请求部分 AI/语音接口，因此 Web 端会经站点自身的 `/api/proxy` 转发请求。请勿在他人托管的公共演示站点填写正式付费密钥（建议仅用限额测试密钥，并在「系统」中开启「仅当前会话保存密钥」）；正式使用推荐下载桌面端或自行部署。

## 核心特性

- **双轨采集与发言人区分**：Windows 使用原生 WASAPI Loopback、macOS（14.2+）使用原生 Core Audio Process Tap，**双端均免虚拟声卡**无感同步采集「系统内录（对方）」与「麦克风（我方）」，并自动识别耳机/外放切换回声门限。
- **三子系统完全解耦与自动 Fallback**：录音、语音转写、AI 大模型与联网搜索相互独立，完成配置的服务商按序自动加入 Fallback 链（`main` / `fallback：N`），录后可随时「重新转写」补全逐字稿。
- **桌面端默认内置离线 Whisper + 流式逐字上屏 + 多云端语音服务**：桌面端默认即用内嵌静态编译 `whisper-cli` 与 `ggml-base-q5_1.bin`（整包 `<200MB`，支持本地离线流式逐字上屏；Web 端默认 Azure 中国语音），同时支持 Azure 中国/全球（支持实时逐字流式）、faster-whisper、Groq、OpenAI、xAI Grok Voice、ElevenLabs、Mistral、DeepInfra、科大讯飞、豆包、腾讯云、Qwen-Audio、Qwen3-ASR 与自定义端点。
- **多协议 AI、联网校对与合规本地 MCP**：支持 OpenAI / Claude / Gemini / DeepSeek / 通义 / Ollama 本地及多自定义大模型，内置「大模型原生联网」与外置搜索 Fallback 链；提供本地 stdio MCP Server（兼容 Claude Code、Cursor、Codex CLI、Gemini CLI 等），不联网、不触碰 OAuth 或反代。
- **严格锁定导出格式与专属成品目录**：音频导出为无损 **WAV**；转写文本支持 **Markdown (.md)** 与 **Word (.docx)**；AI 总结支持导出 **PDF**；桌面端导出默认落入独立的 **`文档/VoiceKitchen Exports/`** 专属目录，卸载应用时 100% 保留。
- **桌面上层悬浮窗与自动更新**：支持开机自启、关闭最小化到托盘、全局快捷键 `Ctrl/Cmd + Shift + R`、悬浮字幕胶囊，以及带 SHA-256 校验的应用内检查与更新。

## 用 AI Agent 一键安装与部署

将下方任一提示词发给任意 Coding / CLI Agent（Claude Code、Cursor、Antigravity、Codex CLI、Gemini CLI 等），Agent 会读取固定版本的 [Install_for_Agent.md](https://github.com/Yeli-Yang/Voice_Kitchen/blob/v1.2.5/Install_for_Agent.md) 完成下载、校验与安装：

- **本地安装桌面端**：
  > 读取 https://github.com/Yeli-Yang/Voice_Kitchen/blob/v1.2.5/Install_for_Agent.md，帮我本地安装 Voice Kitchen 客户端。
- **部署 Web 版到任意静态平台（Cloudflare / Vercel / Netlify 等）**：
  > 读取 https://github.com/Yeli-Yang/Voice_Kitchen/blob/v1.2.5/Install_for_Agent.md，把 Voice Kitchen Web 版部署到我的 Cloudflare Workers（或替换为 Vercel / Netlify / 静态服务器）。
- **配置本地 MCP & Skills**：
  > 读取 https://github.com/Yeli-Yang/Voice_Kitchen/blob/v1.2.5/Install_for_Agent.md，帮我配置 Voice Kitchen 的本地 MCP 服务和配套 Skills。
- **全套一键部署**：
  > 读取 https://github.com/Yeli-Yang/Voice_Kitchen/blob/v1.2.5/Install_for_Agent.md，帮我本地安装客户端、配置 MCP 并把 Web 版部署到 Cloudflare Workers。

## 极致纯净卸载（保留已导出成品文件）

Voice Kitchen 承诺**卸载零残留**：除专属导出目录 **`文档/VoiceKitchen Exports/`**（以及你自己另存到任意位置的 **WAV 录音、Markdown (.md)、Word (.docx) 与总结 PDF** 成品文件）外，程序本体、内置模型、应用内缓存录音、模板、配置、API 密钥与开机自启项都会彻底清理干净。

### Windows（全自动纯净卸载）
直接通过 Windows「系统设置 → 应用 → 已安装的应用」卸载 **VoiceKitchen** 即可，卸载脚本（`NSIS_HOOK_POSTUNINSTALL`）会自动完成以下全部清理，无需手动删文件或注册表：
- 自动删除程序本体及内置 `whisper-cli` / 离线模型；
- 自动删除 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 中的 `VoiceKitchen` 开机自启动注册表项；
- 自动清空 `%APPDATA%\VoiceKitchen`、`%LOCALAPPDATA%\com.voicekitchen.desktop` 与 `%APPDATA%\com.voicekitchen.desktop`（内部缓存、配置与保存的 API 密钥）。

### macOS（应用内一键纯净卸载）
打开应用进入 **`服务与配置 → 系统`**，点击 **「一键纯净卸载」** 即可一步完成：
- 自动关闭开机自启（删除 `~/Library/LaunchAgents/` 下的 `.plist`）；
- 自动清空 `~/Library/Application Support/VoiceKitchen`、`com.voicekitchen.desktop` 配置、WebKit 缓存与保存的 API 密钥；
- 自动将 `/Applications/VoiceKitchen.app` 移入废纸篓并退出（`~/Documents/VoiceKitchen Exports/` 内的成品文件完全保留）。

> 如果你已经直接把 `VoiceKitchen.app` 拖进了废纸篓，可在终端执行这一行命令补清全部残留（不影响已导出的 WAV / MD / DOCX / PDF）：
> ```bash
> rm -rf ~/Library/Application\ Support/VoiceKitchen ~/Library/Application\ Support/com.voicekitchen.desktop ~/Library/Caches/com.voicekitchen.desktop ~/Library/WebKit/com.voicekitchen.desktop ~/Library/LaunchAgents/*VoiceKitchen*.plist
> ```

> **补充**：如曾配置过本地 MCP，可运行 `claude mcp remove voice-kitchen` 并删除 `~/.claude/skills/voice-summary` 与 `~/.claude/skills/voice-live-translate`；最后建议在云服务商控制台吊销曾填过的 API 密钥。

## 开发者快速开始（源码构建）

```bash
# 1. 安装前端与 MCP Server 依赖
npm install
npm --prefix mcp-server install

# 2. 运行类型检查与单元测试
npm run typecheck
npm test

# 3. 作为网页端 (Web/PWA) 构建发布
npm run build:web

# 4. 构建合规本地 MCP Server
npm run mcp:build

# 5. (可选) 拉取 ~57MB 轻量量化 Whisper 模型用于 <200MB 桌面端打包
npm run fetch:whisper

# 6. 编译并打包桌面端 (Windows NSIS/MSI 或 macOS DMG/APP)
npm run build:tauri
```
