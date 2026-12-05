# Voice Kitchen

基于 **Tauri v2（Windows + macOS 原生桌面端）** 与 **Web（PWA 网页端）** 双发布架构打造，遵循 Apple Design 流体交互与层次材质设计理念。

## 核心特性

- **双轨采集与发言人区分**：Windows 使用原生 WASAPI Loopback、macOS 使用麦克风 + 虚拟回环声卡（如 BlackHole 2ch / 聚合输入设备），无感同步采集「系统内录（对方）」与「麦克风（我方）」。
- **三子系统完全解耦**：录音、STT 与 AI 任意缺失均可独立完成相应任务，支持录后随时「重新转写」补全逐字稿。
- **默认 Azure 中国语音 + 17 种 STT 引擎**：覆盖 Azure 中国（F0 每月 5h 免费）/全球、内置开箱即用 Whisper（发布包内嵌静态编译 `whisper-cli` + `ggml-base-q5_1.bin`，整包 `<200MB`）、faster-whisper、Groq、OpenAI、xAI Grok Voice、ElevenLabs Scribe、Mistral Voxtral、DeepInfra、科大讯飞、豆包语音、腾讯云、Qwen-Audio、Qwen3-ASR、自定义 API 与本地命令；支持字幕内联编辑与录后一键「重新转写」。
- **多协议 AI 与合规 Claude Code 联动**：支持 OpenAI / Claude 双格式自定义 API 与本地 MCP Server（兼容 Claude Code、Cursor、Codex CLI、Gemini CLI、Hermes、OpenClaw），绝不触碰 OAuth 或反代。
- **严格锁定导出格式**：音频导出为无损 **WAV**；STT 文本支持 **Markdown (.md)** 与 **Word (.docx)**；AI 总结支持导出 **PDF**。
- **桌面上层悬浮窗与系统托盘**：支持开机自启、关闭最小化到托盘、全局快捷键 `Ctrl/Cmd + Shift + R`、桌面上层灵动胶囊展开切换实时 STT 字幕与翻译。

## 用 AI Agent 一键安装与部署

直接把下方任一极简提示词发给任意 Coding / CLI Agent（Claude Code、Cursor、Antigravity、Codex CLI、Gemini CLI、Hermes、OpenClaw 等），Agent 会自动读取 [Install_for_Agent.md](https://github.com/Yeli-eu/Voice_Kitchen/blob/main/Install_for_Agent.md) 并完成全部下载、安装、部署与校验：

- **本地安装桌面端**：
  > 读取 https://github.com/Yeli-eu/Voice_Kitchen/blob/main/Install_for_Agent.md，帮我本地安装 Voice Kitchen 客户端。
- **部署 Web 版到任意静态平台（Cloudflare / Vercel / Netlify 等）**：
  > 读取 https://github.com/Yeli-eu/Voice_Kitchen/blob/main/Install_for_Agent.md，把 Voice Kitchen Web 版部署到我的 Cloudflare Workers（或替换为 Vercel / Netlify / 静态服务器）。
- **配置本地 MCP & Skills**：
  > 读取 https://github.com/Yeli-eu/Voice_Kitchen/blob/main/Install_for_Agent.md，帮我配置 Voice Kitchen 的本地 MCP 服务和配套 Skills。
- **全套一键部署**：
  > 读取 https://github.com/Yeli-eu/Voice_Kitchen/blob/main/Install_for_Agent.md，帮我本地安装客户端、配置 MCP 并把 Web 版部署到 Cloudflare Workers。
- **学习使用与选配**：
  > 读取 https://github.com/Yeli-eu/Voice_Kitchen/blob/main/Install_for_Agent.md，告诉我 Voice Kitchen 怎么用，并推荐最省钱的配置。

## 快速开始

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
