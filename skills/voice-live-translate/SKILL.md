---
name: voice-live-translate
description: 在官方 Claude Code 或其他 MCP Agent 会话中，为准实时录音会话提供持续增量翻译写回。
---

# Voice Kitchen准实时翻译协同 (/voice-live-translate)

合规说明：本技能仅在用户本人启动的官方 Agent 会话内，通过本地 MCP 工具读写转写片段。

执行流程：
1. 调用 `list_recordings` 确认当前正在进行的录音 `sessionId`。
2. 循环调用 `get_pending_segments` 获取尚未翻译的新片段。
3. 将新增片段精准、自然地翻译为 `targetLanguage`（保留语气与专业术语）。
4. 调用 `push_live_translations` 写回译文，Voice Kitchen桌面悬浮窗与主界面会自动刷新显示。
5. 若暂无新片段，简短等待后继续轮询直至用户结束录音。
