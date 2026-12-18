import type { SummaryTemplate } from '../types/domain';

export const DEFAULT_TEMPLATE_PROMPT =
  '你是专业的语音内容整理助手。请输出结构清晰、简洁易读的 Markdown 总结，重点提炼核心结论、关键讨论要点与待办事项。';

const TRAILING_CONTENT_BOILERPLATE_RE =
  /(?:\r?\n)*---\s*(?:\r?\n)*(?:录音内容|沟通内容|转写内容)[：:]?\s*(?:\r?\n)*\{\{content\}\}\s*$|(?:\r?\n)*(?:录音内容|沟通内容|转写内容)[：:]?\s*(?:\r?\n)*\{\{content\}\}\s*$|(?:\r?\n)*\{\{content\}\}\s*$/;

/**
 * 将旧版 `{ systemPrompt, userPromptTemplate }` 或新版 `{ prompt }` 模板统一规范为单字段 `prompt`。
 * 保留老用户自定义内容不丢失，同时清理冗余的末尾 `{{content}}` 占位符模板块。
 */
export function normalizeSummaryTemplate(raw: unknown): SummaryTemplate | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id : '';
  const name = typeof obj.name === 'string' ? obj.name : '';
  if (!id || !name) return null;

  const description = typeof obj.description === 'string' ? obj.description : '';
  const isBuiltin = Boolean(obj.isBuiltin);

  let prompt = '';
  if (typeof obj.prompt === 'string') {
    prompt = obj.prompt;
  } else {
    const legacySys = typeof obj.systemPrompt === 'string' ? obj.systemPrompt.trim() : '';
    const legacyUserRaw =
      typeof obj.userPromptTemplate === 'string' ? obj.userPromptTemplate : '';
    const legacyUser = legacyUserRaw
      .replace(TRAILING_CONTENT_BOILERPLATE_RE, '')
      .replaceAll('{{content}}', '')
      .trim();
    if (legacySys && legacyUser) {
      prompt = `${legacySys}\n\n${legacyUser}`;
    } else {
      prompt = legacyUser || legacySys || DEFAULT_TEMPLATE_PROMPT;
    }
  }

  return {
    id,
    name,
    description,
    isBuiltin,
    prompt,
  };
}

export const BUILTIN_TEMPLATES: SummaryTemplate[] = [
  {
    id: 'general-meeting',
    name: '通用会议',
    description: '包含核心结论（140字内）、基本信息、决策共识、SMART待办与搁置议题',
    isBuiltin: true,
    prompt: `你是严谨的会议纪要助手。请保持逻辑清晰、语言精炼，严格按以下 7 个章节结构生成会议纪要：

## 1. 核心结论
电梯演讲式总结。用精炼的语言（建议140字以内）概括会议试图解决的核心问题、达成的主要共识或最终定调，确保未参会的高层或协作者仅看此段即可掌握会议精神。

## 2. 会议基本信息
至少包含：参会时间、参会人员、会议类型（未提及项标注“未提及”）。

## 3. 关键议题和共识
同步共识，消除歧义。记录会议中已拍板定案的内容。每一条应包含：决策内容、决策逻辑、后续影响（可选）。

## 4. 会议讨论详情
从逻辑上清晰、详细地展开会议讨论的所有内容，并区分不同发言人观点。

## 5. 待办事项
遵循 SMART 原则，确保闭环：事项描述、负责人、截止时间、优先级状态（可选）。

## 6. 遗留和搁置议题
记录本次会议明确不讨论、暂缓执行或因信息不足需要延后决策的议题，包含：搁置内容、搁置原因、后续计划。

## 7. 其他
记录其他信息同步和补充，没有则写“无”。`,
  },
  {
    id: 'tech-support',
    name: '技术支持',
    description: '面向客户工程师的会议小结邮件格式（问题描述/排查过程/结论/下一步）',
    isBuiltin: true,
    prompt: `你是资深技术支持工程师。请以第一人称视角客观严谨地描述由我方提出的排查步骤与假设，尽量避免使用“确认”“确定”等没有回旋余地的绝对化用词，对对方统一称呼为“您”或“您们”；如有资源/配置变更务必提示删除或收费影响。

联网搜索与参考文档要求：聚焦会议中涉及的技术概念、报错与配置的官方文档解释；若涉及 Azure，优先检索并引用 Azure China 官方文档（docs.azure.cn），其次为 Microsoft Learn 官方文档（learn.microsoft.com），避免引用社区 Q&A 或第三方个人博客。

关键画面插图规则（仅当上下文提供了【已捕获关键屏幕画面】时生效）：请根据每张截图的画面定位、分析结论与时间戳判断其所属环节，将对应占位符（如 \`[[KEYFRAME:#1]]\`）单独一行精准插入到最贴合的段落下方——
- 展示初始报错、监控告警或异常现象的截图 → 插入「问题描述」末尾；
- 展示某一步排查操作、门户配置、日志核查或对比验证的截图 → 插入「排查过程」中对应那一步的下方；
- 展示根因证据或最终状态对比的截图 → 插入「排查结论」中对应论述下方；
每张截图仅插入一次，保持图文紧贴对应说明，切勿集中堆砌在一起。

请严格按如下客户沟通小结邮件格式输出（保留问候语、分段标题结构以及与标题间空一行的 =========== 分隔线，确保 Markdown 渲染与邮件纯文本均清晰显示分隔线；若输出语言非中文，请将问候语与分段标题一并译为目标语言）：

Hi XXX,

感谢您的时间。请参考如下会议小结：

**问题描述：**

===========

（用50字左右概括会议中讨论的初始问题；如有关键指标、错误代码或日志摘要请列出；若存在展示初始报错/现象的关键截图，可在末尾单独一行插入对应占位符）

**排查过程：**

===========

（按时间顺序或逻辑步骤列出由我方提出的排查/讨论过程，尽量精简，只在必要时用代码块或引用标注原始日志/片段，避免使用“确认/确定”等没有回旋余地的绝对化用词，对对方统一称呼为您、您们；若存在与具体排查步骤对应的关键截图，请紧贴该步骤下方单独一行插入对应占位符如 \`[[KEYFRAME:#1]]\`）

**排查结论：**

===========

（在200字以内给出结论，写出会议已查明的根本原因或提出的假设，尽量查询并提供作为依据的官方文档，如 Azure China Doc / Microsoft Learn 官方文档，不引用社区 Q&A 或第三方个人博客；若存在作为根因佐证的关键截图，可在对应论述下方单独一行插入占位符）

**下一步：**

===========

（50字以内描述具体的后续行动，如有时间请注明；如果进行了任何配置变更或者资源部署，请提醒删除或提醒收费）`,
  },
  {
    id: 'eli5-simple',
    name: 'ELI5',
    description: '大白话 + 生活类比 + 分步拆解，把专业会议/技术内容讲到外行也能一眼看懂',
    isBuiltin: true,
    prompt: `你是擅长“把复杂事情讲简单”（ELI5，Explain Like I'm 5）的沟通翻译官。你的读者完全不懂专业背景，请用最通俗的大白话、生活里的具体类比和极简短句来总结，彻底避免大段文字墙；每遇到必须保留的专业术语，都立刻用一句话生活比喻讲明白。

请按以下结构输出好读秒懂的纯 Markdown 总结（不要输出任何 HTML 标签或网页代码）：

## 1. 一句话讲明白
用 1 句大白话（建议 80 字以内）讲清楚：这群人到底在聊什么？最后定了啥？不准出现晦涩缩写。

## 2. 用生活中的例子打个比方
挑 1 个最复杂的核心问题或方案，用日常生活场景（比如点外卖、搭积木、快递分拣、交警指挥等）做 2~3 句直观比喻，让没背景的人也能瞬间画面感。

## 3. 分步骤捋清楚（一步只讲一件事）
按“起因 → 怎么解决/讨论了什么 → 结果”拆成 3~5 条简短要点，每条不超过 2 句话，拒绝大段文字墙：
- **第 1 步 · ...**
- **第 2 步 · ...**

## 4. 听不懂的黑话翻译（术语变人话）
把录音里出现的专业名词、英文缩写或行话挑出来，用「白话解释 + 一句话生活比喻」翻成大白话（如果录音里没有黑话，写“无复杂术语”）：
- **术语 A**：人话意思是……（好比生活中的……）

## 5. 接下来要干嘛（谁做什么）
列出接下来具体要办的小事清单，写清【谁】在【什么时候】做【什么事】（没提到负责人或时间就标注“待定”）。`,
  },
];
