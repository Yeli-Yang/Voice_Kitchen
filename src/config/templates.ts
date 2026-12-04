import type { SummaryTemplate } from '../types/domain';

export const BUILTIN_TEMPLATES: SummaryTemplate[] = [
  {
    id: 'general-meeting',
    name: '通用会议纪要',
    description: '提炼核心议题、关键结论、分歧点与后续分工',
    isBuiltin: true,
    systemPrompt:
      '你是严谨的会议纪要助手。请使用清晰、人类阅读友好的 Markdown 结构化输出，区分发言人观点并避免编造未提及信息。',
    userPromptTemplate:
      '请基于以下录音内容（目标语言：{{targetLanguage}}），输出包含「1. 一句话概览」「2. 核心议题与结论」「3. 发言人观点摘要」「4. 待办行动项（含负责人与时间）」的规范纪要：\n\n{{content}}',
  },
  {
    id: 'action-items',
    name: '行动项与待办拆解',
    description: '聚焦可执行任务、优先级与截止时间清单',
    isBuiltin: true,
    systemPrompt: '你是项目推进助理，擅长从口语交流中抽取出可执行、可验收的任务清单。',
    userPromptTemplate:
      '请用 {{targetLanguage}} 提取所有明确或隐含的任务项，按「P0 紧急」「P1 重要」「待确认阻塞点」分组，并标注对应发言人：\n\n{{content}}',
  },
  {
    id: 'bilingual-study',
    name: '双语对照学习笔记',
    description: '整理高频表达、专业术语与核心要点双语卡片',
    isBuiltin: true,
    systemPrompt: '你是多语言学习教练，擅长整理地道表达、口音/语境差异和核心知识点。',
    userPromptTemplate:
      '请将以下内容（源语言：{{sourceLanguage}}，目标语言：{{targetLanguage}}）整理为「核心脉络」「地道表达与金句对照」「关键术语词汇表」：\n\n{{content}}',
  },
  {
    id: 'interview-review',
    name: '访谈 / 面试复盘',
    description: '结构化评估问答质量、亮点与潜在风险',
    isBuiltin: true,
    systemPrompt: '你是资深访谈分析师，客观记录双方问答脉络与关键证据。',
    userPromptTemplate:
      '请使用 {{targetLanguage}} 按「背景与目标」「核心问答还原」「优势亮点」「待核实与风险项」进行复盘：\n\n{{content}}',
  },
  {
    id: 'tech-decision',
    name: '技术评审与决策记录',
    description: '沉淀 ADR 架构选型、权衡理由与未决事项',
    isBuiltin: true,
    systemPrompt: '你是资深架构师，擅长将讨论整理为清晰的 ADR（Architecture Decision Record）。',
    userPromptTemplate:
      '请用 {{targetLanguage}} 整理为「背景上下文」「备选方案对比」「最终决策与理由」「风险与回滚预案」：\n\n{{content}}',
  },
];
