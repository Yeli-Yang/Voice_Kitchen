<div align="center">

<img src="public/icons/voice-kitchen.svg" alt="Voice Kitchen Logo" width="84" height="84" />

# Voice Kitchen

**跨平台双轨录音、实时流式字幕、AI 翻译与会议纪要工具**

桌面端零密钥内置离线 Whisper · Windows & macOS 14.2+ 原生免虚拟声卡内录 · 录音 / 转写 / AI 三模块完全解耦

[![Latest Release](https://img.shields.io/github/v/release/Yeli-Yang/Voice_Kitchen?style=flat-square&color=007aff&label=Release)](https://github.com/Yeli-Yang/Voice_Kitchen/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/Yeli-Yang/Voice_Kitchen/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/Yeli-Yang/Voice_Kitchen/actions/workflows/ci.yml)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%2014.2%2B%20%7C%20Web-5856d6?style=flat-square)](#平台能力对比)
[![License: MIT](https://img.shields.io/github/license/Yeli-Yang/Voice_Kitchen?style=flat-square&color=34c759)](LICENSE)

[三步上手](#普通用户三步上手无需编程环境) · [核心特性](#核心特性) · [平台对比](#平台能力对比) · [AI Agent 一键安装](#用-ai-agent-一键安装与部署) · [纯净卸载](#极致纯净卸载保留已导出成品文件) · [源码构建](#开发者快速开始源码构建) · [更新日志](CHANGELOG.md)

</div>

---

## 普通用户三步上手（无需编程环境）

1. **下载安装包**：前往 [GitHub Releases 最新版本页](https://github.com/Yeli-Yang/Voice_Kitchen/releases/latest) 下载对应系统的安装包（所有发布包与安装包均提供 `SHA256SUMS.txt` 校验）：
   - **Windows**：下载 `VoiceKitchen_*_x64-setup.exe`（原生 WASAPI Loopback 双轨内录，无需虚拟声卡）。
   - **macOS（需 macOS 14.2+）**：Apple 芯片选 `VoiceKitchen_*_aarch64.dmg`，Intel 芯片选 `VoiceKitchen_*_x64.dmg`（原生 Core Audio Process Tap 双轨内录，**无需安装 BlackHole 虚拟声卡、无需录屏权限、保留系统音量键**；首次录音按提示授权「仅系统音频录制」即可）。
2. **首次打开放行系统提示**（当前开源构建尚未购买商业代码签名证书）：
   - **Windows**：如弹出「Windows 已保护你的电脑」，点击 **更多信息 → 仍要运行**。
   - **macOS**：如提示「无法验证开发者」，打开 **系统设置 → 隐私与安全性**，点击 **仍要打开**。
3. **零密钥开箱使用**：
   - 桌面端默认已启用 **内置离线 Whisper**，首次打开会展示 9 步交互式新手指引（可随时跳过或在「关于与更新」重看），无需申请任何 API 密钥即可直接双轨录音与本地流式转写。
   - 如需更快的云端转写、实时翻译或 AI 总结，进入 **「服务与配置」**，每个云端服务右侧均提供 **「获取密钥」** 官方控制台入口；填好后自动保存、自动检测连通性并按配置顺序自动加入 Fallback 链。

> [!WARNING]
> **Web 演示站点隐私提示**：浏览器端无法直接跨域请求部分 AI / 语音接口，因此 Web 端会经站点自身的 `/api/proxy` 转发请求。请勿在他人托管的公共演示站点填写正式付费密钥（建议仅用限额测试密钥，并在「服务与配置 → 系统」中开启「仅当前会话保存密钥」）；正式使用推荐下载桌面端或自行部署。

---

## 核心特性

- **双轨采集与自动发言人区分**：Windows 使用原生 WASAPI Loopback、macOS（14.2+）使用原生 Core Audio Process Tap，**双端均免虚拟声卡**无感同步采集「系统内录（对方）」与「麦克风（我方）」，并自动识别耳机/外放切换回声门限；支持中 / 英 / 意 / 日 4 种语言与离线声纹多人聚类。
- **三子系统完全解耦与自动 Fallback**：录音、语音转写 (STT)、AI 大模型与联网搜索相互独立，零配置也能先无损录音，录后可随时「重新转写」或更换 AI 重新总结；完成配置并验证通过的服务商按配置顺序自动加入 Fallback 链（`main` / `fallback：N`）。
- **内置离线 Whisper 流式逐字上屏 + 多云端 STT**：桌面端默认内嵌静态编译 `whisper-cli` 与 `ggml-base-q5_1.bin`（整包 `<200MB`），支持**本地离线流式逐字上屏**；同时支持 Azure 中国/全球（双轨真流式）、faster-whisper、Groq、OpenAI、xAI Grok Voice、ElevenLabs、Mistral、DeepInfra、科大讯飞、豆包、腾讯云、Qwen-Audio、Qwen3-ASR 与多自定义端点。
- **多协议 AI、联网核查与合规本地 MCP**：支持 OpenAI / Claude / Gemini / DeepSeek / 通义 / 智谱 / Ollama 本地及自定义 OpenAI/Claude 兼容端点，列表直观标注「联网搜索」与「音频多模态」能力；内置「AI 大模型原生联网」与博查 / Tavily / Brave / Exa / SearXNG 外置搜索 Fallback 链；提供本地 stdio MCP Server（兼容 Claude Code、Cursor、Codex CLI、Gemini CLI 等），不联网、不触碰 OAuth 或反代。
- **严格锁定导出格式与专属成品目录**：音频导出为无损 **WAV**；转写文本支持 **Markdown (.md)**；AI 总结支持导出 **PDF**；桌面端导出默认落入独立的 **`文档/VoiceKitchen Exports/`** 专属目录，卸载应用时 100% 保留。
- **Apple 风格流体界面与安全自动更新**：基于 Tauri v2 + React 19 + Tailwind CSS + Motion 构建，提供毛玻璃圆角下拉菜单、临界阻尼弹簧开关、桌面上层悬浮字幕胶囊、开机自启、最小化到托盘、全局快捷键 `Ctrl/Cmd + Shift + R` 及带 SHA-256 指纹校验的应用内更新。

---

## 平台能力对比

| 能力维度 | Windows 桌面端 | macOS 桌面端 (14.2+) | Web / PWA 网页端 |
| :--- | :--- | :--- | :--- |
| **系统内录 + 麦克风双轨** | 原生 WASAPI Loopback（免虚拟声卡） | 原生 Core Audio Process Tap（免虚拟声卡/录屏权限） | 浏览器标签页/屏幕共享音频 + 麦克风 |
| **默认语音转写 (STT)** | 内置离线 Whisper（零密钥，支持本地流式逐字） | 内置离线 Whisper（零密钥，支持本地流式逐字） | Azure 中国语音（需填密钥，支持真流式） |
| **置顶悬浮字幕窗** | 原生透明置顶窗口 | 原生透明置顶窗口 | Document PiP 置顶窗 / 页内可拖拽胶囊 |
| **本地 MCP / Agent 联动** | 支持（stdio 本地桥接） | 支持（stdio 本地桥接） | 不支持 |
| **成品默认导出位置** | `文档\VoiceKitchen Exports\` | `~/Documents/VoiceKitchen Exports/` | 浏览器默认下载目录 |
| **纯净卸载方式** | 系统「已安装的应用」全自动清理 | 应用内「服务与配置 → 系统 → 一键纯净卸载」 | 无需安装，清理站点数据即可 |

---

## 用 AI Agent 一键安装与部署

将下方任一提示词发给任意 Coding / CLI Agent（Claude Code、Cursor、Antigravity、Codex CLI、Gemini CLI 等），Agent 会读取固定版本的 [Install_for_Agent.md](https://github.com/Yeli-Yang/Voice_Kitchen/blob/v1.4.3/Install_for_Agent.md) 完成下载、校验与安装：

- **本地安装**：
  > 读取 <https://raw.githubusercontent.com/Yeli-Yang/Voice_Kitchen/v1.4.3/Install_for_Agent.md> ，帮我本地安装 Voice Kitchen 客户端。
- **部署 Web 版到任意静态平台（Cloudflare / Vercel / Netlify 等）**：
  > 读取 <https://raw.githubusercontent.com/Yeli-Yang/Voice_Kitchen/v1.4.3/Install_for_Agent.md> ，把 Voice Kitchen Web 版部署到我的 Cloudflare Workers（或替换为 Vercel / Netlify / 静态服务器）。
- **配置本地客户端、MCP & Skills**：
  > 读取 <https://raw.githubusercontent.com/Yeli-Yang/Voice_Kitchen/v1.4.3/Install_for_Agent.md> ，安装本地 Voice Kitchen 客户端并配置本地 MCP 服务和配套 Skills。
- **全套一键部署**：
  > 读取 <https://raw.githubusercontent.com/Yeli-Yang/Voice_Kitchen/v1.4.3/Install_for_Agent.md> ，帮我本地安装客户端、配置 MCP 并把 Web 版部署到 Cloudflare Workers。

---

## 卸载（保留已导出成品文件）

Voice Kitchen 希望做到**卸载零残留**：除专属导出目录 **`文档/VoiceKitchen Exports/`**（以及你自己另存到任意位置的 **WAV 录音、Markdown (.md) 与总结 PDF** 成品文件）外，程序本体、内置模型、应用内缓存录音、模板、配置、API 密钥与开机自启项都会彻底清理干净。

### Windows（纯净卸载）

直接通过 Windows「系统设置 → 应用 → 已安装的应用」卸载 **VoiceKitchen** 即可，卸载脚本（`NSIS_HOOK_POSTUNINSTALL`）会自动完成以下全部清理，无需手动删文件或注册表：
- 自动删除程序本体及内置 `whisper-cli` / 离线模型；
- 自动删除 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 中的 `VoiceKitchen` 开机自启动注册表项；
- 自动清空 `%APPDATA%\VoiceKitchen`、`%LOCALAPPDATA%\com.voicekitchen.desktop` 与 `%APPDATA%\com.voicekitchen.desktop`（内部缓存、配置与保存的 API 密钥）。

### macOS（应用内纯净卸载）

打开应用进入 **`服务与配置 → 系统`**，点击 **「一键纯净卸载」** 即可一步完成：
- 自动关闭开机自启（删除 `~/Library/LaunchAgents/` 下的 `.plist`）；
- 自动清空 `~/Library/Application Support/VoiceKitchen`、`com.voicekitchen.desktop` 配置、WebKit 缓存与保存的 API 密钥；
- 自动将 `/Applications/VoiceKitchen.app` 移入废纸篓并退出（`~/Documents/VoiceKitchen Exports/` 内的成品文件完全保留）。

> [!TIP]
> 如果你已经直接把 `VoiceKitchen.app` 拖进了废纸篓，可在终端执行这一行命令补清全部残留（不影响已导出的 WAV / MD / PDF）：
> ```bash
> rm -rf ~/Library/Application\ Support/VoiceKitchen ~/Library/Application\ Support/com.voicekitchen.desktop ~/Library/Caches/com.voicekitchen.desktop ~/Library/WebKit/com.voicekitchen.desktop ~/Library/LaunchAgents/*VoiceKitchen*.plist
> ```

> [!NOTE]
> 如曾配置过本地 MCP，可运行 `claude mcp remove voice-kitchen` 并删除 `~/.claude/skills/voice-summary` 与 `~/.claude/skills/voice-live-translate`；最后建议在云服务商控制台吊销曾填过的 API 密钥。

---

## 开发者快速开始（源码构建）

### 环境前置要求

- **通用（Web / MCP / 桌面端）**：[Node.js](https://nodejs.org/) `20+`（含 `npm`）
- **仅桌面端构建（Tauri v2）**：
  - [Rust & Cargo](https://rustup.rs/)（stable 工具链）
  - **Windows**：Visual Studio C++ Build Tools（MSVC）与 WebView2 Runtime（Win10/11 通常已内置）
  - **macOS**：Xcode Command Line Tools（含 macOS `14.2+` SDK，用于编译 Core Audio Process Tap）

### 构建与验证命令

```bash
# 1. 克隆仓库并安装前端与 MCP Server 依赖
git clone https://github.com/Yeli-Yang/Voice_Kitchen.git
cd Voice_Kitchen
npm install
npm --prefix mcp-server install

# 2. 运行类型检查、前端单元测试与 Rust 单元测试
npm run typecheck
npm test
cargo test --manifest-path src-tauri/Cargo.toml --lib

# 3. 作为网页端 (Web/PWA) 构建发布
npm run build:web

# 4. 构建合规本地 MCP Server
npm run mcp:build

# 5. (可选) 拉取 ~57MB 轻量量化 Whisper 模型用于 <200MB 桌面端打包
npm run fetch:whisper

# 6. 编译并打包桌面端 (Windows NSIS/MSI 或 macOS DMG/APP)
npm run build:tauri
```

---

## 更新日志、问题反馈与贡献

- **更新日志**：各正式版本详细变更记录见 [CHANGELOG.md](CHANGELOG.md)。
- **问题反馈与建议**：如遇到 Bug、音频设备兼容问题或有新功能建议，欢迎在 [GitHub Issues](https://github.com/Yeli-Yang/Voice_Kitchen/issues) 提交反馈。
- **参与贡献**：欢迎 Fork 本仓库并提交 Pull Request；提交前请确保 `npm run typecheck`、`npm test` 与 `cargo test --lib` 均全部通过。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
