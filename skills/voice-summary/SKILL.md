---
name: voice-summary
description: 读取Voice Kitchen最新或指定录音转写稿，按指定模板生成结构化总结并写回应用以便导出 PDF。
---

# Voice Kitchen总结助手 (/voice-summary)

当用户调用本技能时，按以下步骤通过本地 `voice-kitchen` MCP 工具协作：

1. 调用 `list_recordings` 获取最近的录音会话列表，如用户未指定 ID 则选用最新一条。
2. 调用 `get_transcript` 读取完整的带发言人与时间戳转写稿；同时调用 `list_templates` 查看可选模板。
3. 严格依据转写事实与用户目标语言生成结构清晰、可读性强的 Markdown 总结（保留发言人观点区分，不臆造事实）。
4. 调用 `save_summary` 将结果写回Voice Kitchen，并提示用户可在应用内点击「导出 PDF」。
