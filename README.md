<div align="center">

<img src="public/icons/voice-kitchen.svg" alt="Voice Kitchen Logo" width="84" height="84" />

# Voice Kitchen

**跨平台双轨录音、实时流式字幕、AI 翻译、屏幕视觉分析与图文战报工具**

桌面端按需一键下载离线 Whisper · Windows & macOS 14.2+ 原生免虚拟声卡内录 · 全平台一键抓屏视觉解读与图文总结 · 录音 / STT / Model 三模块完全解耦

[![Latest Release](https://img.shields.io/github/v/release/Yeli-Yang/Voice_Kitchen?style=flat-square&color=007aff&label=Release)](https://github.com/Yeli-Yang/Voice_Kitchen/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/Yeli-Yang/Voice_Kitchen/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/Yeli-Yang/Voice_Kitchen/actions/workflows/ci.yml)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%2014.2%2B%20%7C%20Web-5856d6?style=flat-square)](#平台能力对比)
[![License: MIT](https://img.shields.io/github/license/Yeli-Yang/Voice_Kitchen?style=flat-square&color=34c759)](LICENSE)

在线演示：[vk.yeliyang.cn](https://vk.yeliyang.cn)

[三步上手](#普通用户三步上手无需编程环境) · [核心特性](#核心特性) · [平台对比](#平台能力对比) · [AI Agent 一键安装](#用-ai-agent-一键安装与部署) · [卸载](#卸载保留已导出成品文件) · [源码构建](#开发者快速开始源码构建) · [更新日志](CHANGELOG.md)

</div>

---

## 普通用户三步上手（无需编程环境）

1. **下载安装包**：前往 [GitHub Releases 最新版本页](https://github.com/Yeli-Yang/Voice_Kitchen/releases/latest) 下载对应系统的安装包（所有发布包与安装包均提供 `SHA256SUMS.txt` 校验）：
   - **Windows**：下载 `VoiceKitchen_*_x64-setup.exe`（原生 WASAPI Loopback 双轨内录，无需虚拟声卡）。
   - **macOS（需 macOS 14.2+）**：Apple 芯片选 `VoiceKitchen_*_aarch64.dmg`，Intel 芯片选 `VoiceKitchen_*_x64.dmg`（原生 Core Audio Process Tap 双轨内录，**无需安装 BlackHole 虚拟声卡、无需录屏权限、保留系统音量键**；首次录音按提示授权「仅系统音频录制」即可）。
2. **首次打开放行系统提示**（当前开源构建尚未购买商业代码签名证书）：
   - **Windows**：如弹出「Windows 已保护你的电脑」，点击 **更多信息 → 仍要运行**。
   - **macOS**：如提示「无法验证开发者」，打开 **系统设置 → 隐私与安全性**，点击 **仍要打开**。
3. **零门槛开箱使用**：
   - 无需任何 API Key 即可直接双轨录制 16kHz WAV 音频，或拖拽/导入本地 `WAV / MP3` 录音文件；首次打开会展示交互式新手指引（可随时跳过或在左下角「关于」重看）。
   - 如需本地离线转写，可在 **「服务配置 → 语音转文字 → 本地 Whisper」** 一键下载安装引擎与模型；如需云端转写、实时翻译或生成 AI 总结，可在 **「服务配置」** 中通过右侧 **「获取 API Key」** 直达控制台，填好后自动保存、自动校验连通性并按配置顺序加入 Fallback 链。

> [!WARNING]
> **Web 演示站点隐私提示**：浏览器端无法直接跨域请求部分 Model / 语音接口，因此 Web 端会经站点自身的 `/api/proxy` 转发请求。请勿在他人托管的公共演示站点填写正式付费密钥（建议仅用限额测试密钥，并在左下角「设置」中开启「仅本次会话保存 API Key」）；正式使用推荐下载桌面端或自行部署。

---

## 核心特性

- **全平台屏幕视觉分析与图文战报（Windows / macOS 14.2+ / Web 全适配）**：会议或演示中随时触发一键抓屏（Windows 默认 `Alt+A`、macOS 默认 `Option+A`、Web 支持 `Alt+A` 或点击「抓屏」按钮）：Windows 基于 Win32 DWM + UI Automation 自动识别窗口及子控件元素（滚轮可逐层切换父/子区域，自定义 1:1 `➕` 准星拖拽裁剪）；macOS 基于 CoreGraphics + AppKit 识别可见窗口与自由拖拽裁剪（按需懒请求录屏权限，纯语音录音仍免录屏权限）；Web 端基于 `getDisplayMedia` 单帧抓取并自动呼出页内裁剪弹窗（移动端自动回落系统图片/截图选择器）。抓屏自动携带最近 30 秒双轨实时字幕流式调用视觉多模态模型（支持在设置中指定专属视觉 Model），实时沉淀关键帧列表，并在会后 AI 总结中通过 `[[KEYFRAME:#N]]` 智能内联渲染截图，支持导出内嵌 Base64 图片的独立图文 HTML 与图文 PDF。
- **全链路 16kHz 双声道录音、录音中热切换与外部音频导入**：Windows 使用原生 WASAPI Loopback、macOS（14.2+）使用原生 Core Audio Process Tap，**双端均免虚拟声卡**无感同步采集「系统内录（对方）」与「麦克风（我方）」为 16kHz 双声道 WAV（兼容历史 48kHz 回放与重转），自动识别耳机/外放切换回声门限；支持**录音进行中实时切换「双轨 / 仅麦克风 / 仅系统音」**（关闭轨道即时释放系统设备与蓝牙 HFP，WAV 时间轴不断裂）；支持点击或拖拽导入本地 **`WAV / MP3`** 录音文件（自动识别独立双轨 WAV 或混为单声道避免重复转写，已配 STT 时导入后自动转写）。
- **多语言 STT 语气词过滤、慢轨原声 AI 实时精修与智能语种识别**：支持中 / 英 / 意 / 日 4 种语言与自动语种识别；内置多语言 STT 语气词过滤器（默认开启，可在左下角「设置」随时关闭），精准过滤中/英/日/意语及中英混说中的「嗯、额、um、えーと、ehm」等口头填充词而不误伤实词；内置**双阶段 AI 实时精修 + 慢轨原声校准**（默认开启），在保留 1 秒级实时字幕与同传快译的同时，后台每 4–5 句自动合并机械断句、切取对应 10–30 秒独立声道短 MP3 喂给音频多模态模型靠真实发音救回听岔生僻词与数字、原地校准译文（非音频多模态模型自动静默退回纯文本精修）；支持**点击停止录音即时切回空闲态并在后台静默收尾翻译**，以及**录中与录后修改字幕自动触发重译**，并严格锁定跳过用户手动编辑的句子。
- **三子系统完全解耦与自动 Fallback**：录音、STT、Model 与联网搜索相互独立，零配置也能先录音，录后可随时「重新转写」或更换 Model 重新总结；`*FailoverChain` 作为唯一运行时数据源，验证通过的服务商按顺序加入 Fallback 链（`main` / `fallback：N`）。
- **轻量主包 + 按需一键安装离线 Whisper & 多云端 STT**：桌面端主包轻量纯净，支持在「服务配置 → 语音转文字 → 本地 Whisper」一键下载引擎与模型实现离线流式字幕；同时支持 Azure 中国/全球（双轨真流式 + `PhraseListGrammar` 热词）、faster-whisper（HTTP Endpoint）、Groq、OpenAI、xAI Grok Voice、ElevenLabs、Mistral、DeepInfra、科大讯飞、豆包、腾讯云、Qwen-Audio、Qwen3-ASR、Wanwu-STT、本地命令行与多自定义端点。
- **轻快转写稿总结、4 套内置模板、官方文档导向联网搜索与合规本地 MCP**：支持 OpenAI / Claude / Gemini / DeepSeek / 通义 Qwen-Omni / Groq / xAI Grok / Mistral / Wanwu / Ollama 本地及自定义 OpenAI/Claude 兼容端点；会后总结直接基于已原声校准的高质量转写稿生成，秒级响应且无超大音频上传体积限制；内置 **通用会议 / 技术支持 / ELI5 / 疑难排查 Prompt** 4 套单提示词模板（其中「疑难排查 Prompt」自动提取会上未解决疑问并输出可直接投喂内部数据库大模型的排查指令，联网检索到的公开官方文档网址直接附在对应问题下；外置联网搜索词提取自动读取模板中的官方来源偏好，如 Azure 优先 `docs.azure.cn`）；内置「Model 原生联网」与博查 / Tavily / Brave / Querit / SearXNG 外置搜索 Fallback 链；提供本地 stdio MCP Server（8 项工具，兼容 Claude Code、Cursor、Codex CLI、Gemini CLI 等），不联网、不触碰 OAuth 或反代。
- **严格锁定导出格式与专属成品目录**：音频导出为 **WAV**；转写文本支持 **Markdown (.md)**；AI 总结支持导出 **PDF** 与内嵌 Base64 关键帧截图的独立 **图文 HTML (.html)**；桌面端导出默认落入独立的 **`文档/VoiceKitchen Exports/`** 专属目录，卸载应用时 100% 保留。
- **Apple 风格流体界面、安全静默更新与自动重启**：基于 Tauri v2 + React 19 + Tailwind CSS + Motion 构建，提供毛玻璃下拉菜单、临界阻尼弹簧开关、统一 `AppleConfirmDialog`、编辑字幕时自动暂停「回到最新」倒计时圆环、桌面上层悬浮字幕胶囊、开机自启、最小化到托盘、全局快捷键 `Ctrl/Cmd + Shift + R`、单文件结构化 `logfmt` 日志，以及带 `SHA256SUMS.txt` 强制校验、保留配置并安装完成后自动重启提示的应用内更新。

---

## 平台能力对比

| 能力维度 | Windows 桌面端 | macOS 桌面端 (14.2+) | Web / PWA 网页端 |
| :--- | :--- | :--- | :--- |
| **系统内录 + 麦克风双轨** | 原生 WASAPI Loopback（免虚拟声卡，支持录中热切） | 原生 Core Audio Process Tap（免虚拟声卡/录屏权限，支持录中热切） | 浏览器标签页/屏幕共享音频 + 麦克风（支持录中热切） |
| **外部录音导入 (WAV / MP3)** | 支持（Rust `symphonia` 流式解码 + 拖拽导入） | 支持（Rust `symphonia` 流式解码 + 拖拽导入） | 支持（Web `AudioContext` 解码 + 拖拽导入） |
| **本地离线转写 (STT)** | 支持（应用内按需一键下载 Whisper） | 支持（应用内按需一键下载 Whisper） | 不支持（使用云端 STT） |
| **置顶悬浮字幕窗** | 原生透明置顶窗口（含视觉分析卡片，抓屏自动避让隐藏） | 原生透明置顶窗口（支持跨 Space / 全屏应用置顶，抓屏自动避让） | Document PiP 置顶窗 / 页内可拖拽胶囊（抓屏自动避让、无重复卡片）+ 响应式移动布局 |
| **一键抓屏视觉分析 & 图文战报** | `Alt+A` 定屏抓屏 + Win32/UIA 元素自动框选 + 滚轮切层级 + 图文 HTML/PDF | `Option+A` 定屏抓屏 + CoreGraphics 窗口框选（按需授权，纯录音免权限）+ 图文 HTML/PDF | `Alt+A` / 按钮屏幕单帧裁剪（移动端选图）+ IndexedDB 关键帧 + 图文 HTML/PDF |
| **本地 MCP / Agent 联动** | 支持（stdio 本地桥接，8 项工具） | 支持（stdio 本地桥接，8 项工具） | 不支持 |
| **成品默认导出位置** | `文档\VoiceKitchen Exports\` | `~/Documents/VoiceKitchen Exports/` | 浏览器默认下载目录 |
| **纯净卸载方式** | 系统「已安装的应用」全自动清理 | 应用内左下角「设置 → 一键纯净卸载」 | 无需安装，清理站点数据即可 |

---

## 用 AI Agent 一键安装与部署

将下方任一提示词发给任意 Coding / CLI Agent（Claude Code、Cursor、Antigravity、Codex CLI、Gemini CLI 等），Agent 会读取固定版本的 [Install_for_Agent.md](https://github.com/Yeli-Yang/Voice_Kitchen/blob/v1.6.2/Install_for_Agent.md) 完成下载、校验与安装：

- **本地安装**：
  > 读取 <https://raw.githubusercontent.com/Yeli-Yang/Voice_Kitchen/v1.6.2/Install_for_Agent.md> ，帮我本地安装 Voice Kitchen 客户端。
- **部署 Web 版到任意静态平台（Cloudflare / Vercel / Netlify 等）**：
  > 读取 <https://raw.githubusercontent.com/Yeli-Yang/Voice_Kitchen/v1.6.2/Install_for_Agent.md> ，把 Voice Kitchen Web 版部署到我的 Cloudflare Workers（或替换为 Vercel / Netlify / 静态服务器）。
- **配置本地客户端、MCP & Skills**：
  > 读取 <https://raw.githubusercontent.com/Yeli-Yang/Voice_Kitchen/v1.6.2/Install_for_Agent.md> ，安装本地 Voice Kitchen 客户端并配置本地 MCP 服务和配套 Skills。
- **全套一键部署**：
  > 读取 <https://raw.githubusercontent.com/Yeli-Yang/Voice_Kitchen/v1.6.2/Install_for_Agent.md> ，帮我本地安装客户端、配置 MCP 并把 Web 版部署到 Cloudflare Workers。

---

## 卸载（保留已导出成品文件）

Voice Kitchen 希望做到**卸载零残留**：除专属导出目录 **`文档/VoiceKitchen Exports/`**（以及你自己另存到任意位置的 **WAV 录音、Markdown (.md) 与总结 PDF** 成品文件）外，程序本体、已下载离线模型、应用内缓存录音、模板、配置、API 密钥与开机自启项都会彻底清理干净。

### Windows（纯净卸载）

直接通过 Windows「系统设置 → 应用 → 已安装的应用」卸载 **VoiceKitchen** 即可，卸载脚本（`NSIS_HOOK_POSTUNINSTALL`）在手动卸载时会自动完成以下清理（覆盖升级时自动保留全部用户数据）：
- 自动彻底清空安装目录（`C:\Program Files\VoiceKitchen`，含程序本体与日志）；
- 自动删除 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 中的 `VoiceKitchen` 开机自启动注册表项；
- 经弹窗确认后清空 `%APPDATA%\VoiceKitchen`、`%LOCALAPPDATA%\VoiceKitchen`（含 MCP 安装目录）、`%LOCALAPPDATA%\com.voicekitchen.desktop` 与 `%APPDATA%\com.voicekitchen.desktop`（内部缓存、已下载 Whisper 模型、配置与保存的 API 密钥）。

### macOS（应用内纯净卸载）

打开应用点击左下角 **「设置」** 图标，点击 **「一键纯净卸载」** 即可一步完成：
- 自动关闭开机自启（删除 `~/Library/LaunchAgents/` 下的 `.plist`）；
- 自动清空 `~/Library/Application Support/VoiceKitchen`、`com.voicekitchen.desktop` 配置、WebKit 缓存与保存的 API 密钥；
- 自动将 `/Applications/VoiceKitchen.app` 移入废纸篓并退出（`~/Documents/VoiceKitchen Exports/` 内的成品文件完全保留）。

> [!TIP]
> 如果你已经直接把 `VoiceKitchen.app` 拖进了废纸篓，可在终端执行这一行命令补清全部残留（不影响已导出的 WAV / MD / PDF）：
> ```bash
> rm -rf ~/Library/Application\ Support/VoiceKitchen ~/Library/Application\ Support/com.voicekitchen.desktop ~/Library/Caches/com.voicekitchen.desktop ~/Library/WebKit/com.voicekitchen.desktop ~/Library/LaunchAgents/*VoiceKitchen*.plist
> ```

> [!NOTE]
> 如曾配置过本地 MCP，可运行 `claude mcp remove voice-kitchen` 并删除 `~/.claude/skills/voice-kitchen`、`~/.claude/skills/voice-summary` 与 `~/.claude/skills/voice-live-translate`；最后建议在云服务商控制台吊销曾填过的 API 密钥。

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

# 5. 编译并打包桌面端 (Windows NSIS 或 macOS DMG；离线 Whisper 引擎与模型在应用内按需一键下载)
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
