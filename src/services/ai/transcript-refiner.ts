import {
  buildGlossaryPromptBlock,
  filterRelevantGlossaryEntries,
  type GlossaryEntry,
} from '../../config/glossaries';
import { getLanguageOption } from '../../config/languages';
import type { SupportedLanguageCode, TranscriptSegment } from '../../types/domain';
import { runAiTextCompletion, type AiRunOptions } from './ai-client';

export interface RefinementItemResult {
  sourceIds: string[];
  text: string;
  translation?: string;
  pendingTail?: boolean;
}

export interface RefineTranscriptWindowParams {
  contextSegments: TranscriptSegment[];
  targetSegments: TranscriptSegment[];
  targetLanguage?: SupportedLanguageCode;
  glossaryEntries?: GlossaryEntry[];
  flushAll?: boolean;
}

function stripMarkdownJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) return fence[1].trim();
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

export function buildRefinementPrompts(params: RefineTranscriptWindowParams): {
  systemPrompt: string;
  userPrompt: string;
} {
  const translateOption = params.targetLanguage
    ? getLanguageOption(params.targetLanguage)
    : null;

  const combinedText = [
    ...params.contextSegments.map((s) => s.text),
    ...params.targetSegments.map((s) => s.text),
  ].join('\n');

  const relevantGlossary =
    params.glossaryEntries && params.glossaryEntries.length > 0
      ? filterRelevantGlossaryEntries(params.glossaryEntries, combinedText, 30)
      : [];
  const glossaryBlock = buildGlossaryPromptBlock(relevantGlossary, 30);

  const systemLines = [
    '你是实时会议逐字稿的「忠实校对编辑（Copy-Editor）」，负责把多条语音识别（STT）短草稿按真实语义重组与纠错。',
    '严格遵守以下规则：',
    '1. 仅允许合并「同一说话人（相同 speakerRole 与 speakerId）且连续」的残句碎片；绝对禁止跨说话人合并。',
    '2. STT 常在机械切片末尾误加句号「。」或逗号，请根据真实语义无视这些假标点，把被切碎的一句话拼回完整自然句。',
    '3. 结合上下文（context）与术语词库，修正同音错词（如 沃服/瓦布→WAF、艾灸→Azure）、口吃重复与口语数字/编号（如 二零二六杠幺四二七八→2026-14278）。',
    '4. 严禁总结、缩写、润色改写或遗漏任何事实细节，必须忠实保留原话信息。',
    params.flushAll
      ? '5. 本批为停录/暂停收尾，所有片段均需完成定稿输出（pendingTail 必须为 false）。'
      : '5. 句尾语义判断：如果最后一条（或最后一组）片段明显话还没说完（例如停在介词、连词、未完从句处），请将其 pendingTail 设为 true，不要强行补句号；其余已说完的句子 pendingTail 设为 false。',
    translateOption
      ? `6. 请同时为每条输出生成自然准确的「${translateOption.name}」译文（translation 字段）。`
      : '6. 本次无需翻译，不要输出 translation 字段或留空。',
    '7. 仅返回合法 JSON 对象，格式为：{"items":[{"sourceIds":["id1","id2"],"text":"精修后原文",...,"pendingTail":false}]}。不得包含任何额外解释。',
  ];

  if (glossaryBlock) {
    systemLines.push('', glossaryBlock);
  }

  const payload = {
    context: params.contextSegments.map((s) => ({
      speaker: s.speakerLabel,
      speakerRole: s.speakerRole,
      text: s.text,
    })),
    targets: params.targetSegments.map((s) => ({
      id: s.id,
      speakerId: s.speakerId,
      speakerLabel: s.speakerLabel,
      speakerRole: s.speakerRole,
      text: s.text,
    })),
  };

  return {
    systemPrompt: systemLines.join('\n'),
    userPrompt: JSON.stringify(payload),
  };
}

/**
 * 校验并清洗 LLM 返回的结构化精修结果：
 * - 只接受属于当前窗口的有效 segment ID，且每个 ID 至多使用一次；
 * - 强制防御跨说话人合并（若模型异常将不同 speakerId/speakerRole 合进同一项，自动拒绝该项保留原样）；
 * - 仅允许最后一项标记 pendingTail。
 */
export function parseRefinementResponse(
  raw: string,
  targetSegments: TranscriptSegment[],
): RefinementItemResult[] {
  const cleaned = stripMarkdownJsonFence(raw);
  const parsed = JSON.parse(cleaned) as { items?: unknown[] };
  if (!parsed || !Array.isArray(parsed.items)) {
    throw new Error('精修响应缺少 items 数组');
  }

  const byId = new Map(targetSegments.map((s) => [s.id, s]));
  const usedIds = new Set<string>();
  const results: RefinementItemResult[] = [];

  for (const entry of parsed.items) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const rawIds = Array.isArray(obj.sourceIds)
      ? obj.sourceIds.map((v) => String(v).trim()).filter(Boolean)
      : [];
    const uniqueValidIds = rawIds.filter((id) => byId.has(id) && !usedIds.has(id));
    if (uniqueValidIds.length === 0) continue;

    const firstSeg = byId.get(uniqueValidIds[0])!;
    const crossSpeaker = uniqueValidIds.some((id) => {
      const seg = byId.get(id)!;
      return seg.speakerId !== firstSeg.speakerId || seg.speakerRole !== firstSeg.speakerRole;
    });
    if (crossSpeaker) {
      continue;
    }

    const text = typeof obj.text === 'string' ? obj.text.trim() : '';
    if (!text) continue;

    const translation =
      typeof obj.translation === 'string' && obj.translation.trim()
        ? obj.translation.trim()
        : undefined;

    for (const id of uniqueValidIds) {
      usedIds.add(id);
    }

    results.push({
      sourceIds: uniqueValidIds,
      text,
      translation,
      pendingTail: Boolean(obj.pendingTail),
    });
  }

  // 仅允许末尾最后一项为 pendingTail，中间项一律视为已定稿
  for (let i = 0; i < results.length - 1; i++) {
    results[i].pendingTail = false;
  }

  return results;
}

export async function refineTranscriptWindow(
  opts: AiRunOptions,
  params: RefineTranscriptWindowParams,
): Promise<RefinementItemResult[]> {
  if (params.targetSegments.length === 0) return [];
  const { systemPrompt, userPrompt } = buildRefinementPrompts(params);
  const raw = await runAiTextCompletion(
    { ...opts, allowThinking: false },
    systemPrompt,
    userPrompt,
  );
  return parseRefinementResponse(raw, params.targetSegments);
}
