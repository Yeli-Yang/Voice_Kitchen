---
description: Voice Kitchen 项目专属架构边界、数据契约、文案锁定与构建发布约定
---

# Voice Kitchen 项目守则

## 1. 模块与 Store 边界
- **四层结构**：React 19 + Vite + Zustand 前端（`src/`）、Tauri v2 Rust 后端（`src-tauri/`）、独立 stdio MCP Server（`mcp-server/`）、Cloudflare Worker 静态托管（`cloudflare/`）。
- **Store 分离**：持久化配置与历史放 `src/store/app-store.ts`；20fps 波形、实时字幕、录音/重转/总结互斥锁与更新进度放 `src/store/runtime-store.ts`。
- **迁移键锁定**：禁止改动既有 `localStorage` key 与 `src/store/migrations.ts` 迁移入口，保障老用户的 API Key、词库分组与自定义模板无损升级。

## 2. 本项目核心契约
- **全链路音频规格**：桌面端（Windows WASAPI / macOS 14.2+ Core Audio Process Tap）与 Web 端统一录制 16kHz 双声道 16-bit WAV（左=我方麦克风，右=系统远端），通过 `parseWavDataHeader()` 兼容老版 48kHz 与非标准 WAV 头。
- **慢轨原声多模态校准与轻快文字稿总结**：录音期间通过 `src/services/recording/pcm-ring-buffer.ts` 维护最近 75 秒 16kHz 双轨 Int16 PCM 滚动缓冲（上限 ~4.8MB），慢轨精修（`live-refiner.ts` + `transcript-refiner.ts`）按单说话人独立声道切片并经 `encodeMono16kPcmToMp3` 压为 32kbps 短 MP3 发给音频多模态模型靠真实发音救回听岔生僻词（非多模态模型静默退回纯文本精修）；会后总结统一基于已校准转写稿，不再在 UI 提供超大音频直传。
- **全平台屏幕视觉分析与关键帧图文战报**：桌面端（Windows Win32/DWM/UIA + macOS 14.2+ CoreGraphics/AppKit `macos_screen_capture.m` & `screencapture`）通过 `src-tauri/src/screen_capture.rs` + `snipper.html` 透明选区窗实现定屏框选与裁剪，macOS 仅在主动抓屏时懒检 `CGPreflightScreenCaptureAccess`（纯语音录音仍免录屏权限）；Web 端通过 `src/services/platform/web-snipper.ts` + `WebSnipperModal.tsx`（`getDisplayMedia` 单帧抓屏 / 移动端图片选择器）+ IndexedDB v3 `keyframes` 存储闭环；关键帧使用稳定递增 `index` 与 `[[KEYFRAME:#N]]` 占位符，支持总结页内联预览、独立 Base64 图文 HTML 与图文 PDF 导出。
- **Fallback 与提供商**：`*FailoverChain` 为唯一运行时源，清空后绝不静默复活 `activeSttId`/`activeAiId`/`settings.webSearch`；`faster-whisper` 仅保留 HTTP `Endpoint`；已移除离线声纹与 DOCX 导出，勿重新引入。
- **单提示词总结模板**：`SummaryTemplate` 仅保留 `prompt` 字段；`src/services/ai/summarizer.ts` 自动将全局底线、语言要求、模板提示词、联网核查、术语表与 `[[TITLE: ...]]` 拼入 `system`，纯录音材料拼入 `user`；旧版双字段由 `normalizeSummaryTemplate()` 自动迁移。
- **MCP 联动隔离**：桌面端录音期间通过 `active_recording.json` 心跳标识活跃态，待翻译段跳过 `speakerId === 'system'`；MCP 写回总结仅写独立 `summary.json`/`summary.md`，不改 `session.json`。
- **更新、日志与卸载**：
  - 更新前先校验 `SHA256SUMS.txt`；Windows 使用 `/S /UPDATE` 提权安装并通过非提权后台守护自动重启，首次启动展示更新完成提示条。
  - 日志以 `logfmt` 落盘至 `<InstallDir>\logs\latest.log`，前端零展示；清空数据前先调用 `logger::close_file_handle()`。
  - `src-tauri/nsis/hooks.nsh` 仅在 `$UpdateMode <> 1` 且非静默手动卸载时清理自启、数据目录与 MCP 安装目录。

## 3. 文案与交互锁定
- **交互组件**：全站二次确认统一使用 `AppleConfirmDialog`（`src/components/SpringPrimitives.tsx`），禁止 `window.confirm()`。
- **术语锁定**：
  - 完整保留「生成 AI 总结」「正在生成 AI 总结…」「尚未生成 AI 总结」不变；
  - 其余 AI/大模型描述统一用 `Model`；
  - 保留标准技术英文词：`STT`、`Model`、`Fallback`、`MCP`、`API Key`、`Endpoint`、`WAV`、`MP3`、`PDF`、`Markdown`、`Skill`、`Agent`、`Whisper`、`VAD`、`CLI`、`CSV / TSV / TXT`、`ELI5` 及官方品牌名。

## 4. 构建、验证与版本同步
- **Windows PATH**：Shell 找不到 `npm`/`cargo` 时，前置 `C:\Program Files\nodejs` 与 `$env:USERPROFILE\.cargo\bin`。
- **验证并发**：同时跑 Vite 与 Cargo 重编译时，控制 `concurrency: 2`、`timeoutSec: 120`；完整校验覆盖 `npm run typecheck`、`npm run mcp:build && npm test`、`npm run build:web`、`cargo test --manifest-path src-tauri/Cargo.toml --lib`。
- **发版前文档与打包信息必查**：每次功能大改或打包发版前，必须同步核查并更新：
  1. GitHub `README.md`（功能列表、使用说明、架构与安装/卸载指引、演示链接与限制说明，杜绝过时描述）；
  2. 打包配置与元数据（`package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`src-tauri/Info.plist`、`src-tauri/nsis/hooks.nsh`、构建脚本与产物命名）；
  3. 更新日志与配套文档（`CHANGELOG.md`、`Install_for_Agent.md`、`skills/`），确保未发布提交与新增功能完整归档。
- **发版纪律**：未经用户明确要求不改版本号、不提交、不推送。发版需同步全部 12 处版本号：`package.json`、`package-lock.json`、`mcp-server/package.json`、`mcp-server/package-lock.json`、`mcp-server/src/index.ts`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`src-tauri/tauri.conf.json`、`src/services/updater.ts`、`Install_for_Agent.md`、`README.md`、`CHANGELOG.md`。
