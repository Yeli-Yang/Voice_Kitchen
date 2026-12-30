import {
  buildGlossaryPromptBlock,
  filterRelevantGlossaryEntries,
  type GlossaryEntry,
} from '../../config/glossaries';
import { getLanguageOption } from '../../config/languages';
import type { SupportedLanguageCode, TranscriptSegment } from '../../types/domain';
import { logWarn } from '../logger';
import { runAiAudioCompletion, runAiTextCompletion, type AiRunOptions } from './ai-client';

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
  /** 可选：附带该批片段对应的原始短录音，用于多模态模型靠真实发音救回听岔的生僻词 */
  audio?: {
    bytes: Uint8Array;
    format: 'mp3' | 'wav';
    trackLabel: string;
  };
  /** 内部编排标记：设为 true 时仅执行当前单步音频请求，由调用方负责独立超时与第一层纯文本降级 */
  disableAudioTextFallback?: boolean;
}

function stripMarkdownJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) return fence[1].trim();
  const firstBrace = trimmed.indexOf('{');
  const firstBracket = trimmed.indexOf('[');
  if (firstBracket !== -1 && (firstBrace === -1 || firstBracket < firstBrace)) {
    const lastBracket = trimmed.lastIndexOf(']');
    if (lastBracket > firstBracket) {
      return trimmed.slice(firstBracket, lastBracket + 1);
    }
  }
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

  // systemPrompt 保持 100% 静态（不含动态词库），以最大化命中 Gemini / OpenAI / DeepSeek 自动前缀 Prompt Cache
  const systemLines = [
    '你是实时会议逐字稿校对编辑，负责把多条 STT 短草稿按真实语义重组纠错。',
    '规则：',
    '1. 仅可合并同说话人（spk 相同）的物理相邻残句，严禁跨说话人或跨句合并。',
    '2. 无视机械切片末尾的假标点，把切碎的一句话拼回完整自然句。',
    '3. 结合 context 与 glossary 修正同音错词、口吃重复与口语数字/编号；严禁总结、改写或遗漏事实。',
    ...(params.audio
      ? [
          '3b. 【原声校准】本次已附带对应原始语音，请以真实人声发音为准，纠正快轨听岔/听碎的生僻词、专有名词、英文缩写与数字；局部模糊时结合上下文。',
        ]
      : []),
    params.flushAll
      ? '4. 本批为收尾，全部定稿（不要输出 pendingTail）。'
      : '4. 仅当最后一项明显话未说完（停在介词/连词/未完从句）时加 "pendingTail":true，已说完的项省略该字段。',
    '5. 必须按顺序覆盖 targets 中的全部编号 i（1..N），无需修改的句子也必须原样输出并保留编号，严禁漏掉任何编号。',
    translateOption
      ? `6. 为每项输出自然准确的「${translateOption.name}」译文（translation 字段）。`
      : '6. 无需翻译，不要输出 translation 字段。',
    '7. 仅返回合法 JSON：{"items":[{"ids":[1,2],"text":"精修后原文"}]}（按需附 translation / pendingTail）。',
  ];

  // 使用短整数编号 i=1..N 替代长随机 seg-xxx 字符串，大幅减少输出 Token 提速并消除 ID 拼写错误导致的漏句
  const payload: Record<string, unknown> = {
    targets: params.targetSegments.map((s, idx) => ({
      i: idx + 1,
      spk: s.speakerId === s.speakerRole ? s.speakerRole : `${s.speakerRole}:${s.speakerId}`,
      text: s.text,
    })),
  };
  if (params.contextSegments.length > 0) {
    payload.context = params.contextSegments.map((s) => `[${s.speakerLabel}] ${s.text}`);
  }
  if (params.audio?.trackLabel) {
    payload.audioTrack = params.audio.trackLabel;
  }
  if (glossaryBlock) {
    payload.glossary = glossaryBlock;
  }

  return {
    systemPrompt: systemLines.join('\n'),
    userPrompt: JSON.stringify(payload),
  };
}

function resolveRefinementSegmentId(
  rawValue: unknown,
  byId: ReadonlyMap<string, TranscriptSegment>,
  targetSegments: TranscriptSegment[],
): string | null {
  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (!trimmed) return null;
    if (byId.has(trimmed)) return trimmed;
    const numMatch = trimmed.match(/^#?(\d+)$/);
    if (numMatch) {
      const idx = Number.parseInt(numMatch[1], 10) - 1;
      if (idx >= 0 && idx < targetSegments.length) {
        return targetSegments[idx].id;
      }
    }
    return null;
  }
  if (typeof rawValue === 'number' && Number.isInteger(rawValue)) {
    const idx = rawValue - 1;
    if (idx >= 0 && idx < targetSegments.length) {
      return targetSegments[idx].id;
    }
    const asStr = String(rawValue);
    if (byId.has(asStr)) return asStr;
  }
  return null;
}

/**
 * 校验并清洗 LLM 返回的结构化精修结果：
 * - 同时兼容紧凑短编号 ids:[1,2] 与原始 sourceIds:["seg-..."]，且每个 ID 至多使用一次；
 * - 强制防御跨说话人合并与跨句乱序合并（若模型异常合并，自动拒绝该项保留原样）；
 * - 仅允许最后一项标记 pendingTail。
 */
export function parseRefinementResponse(
  raw: string,
  targetSegments: TranscriptSegment[],
): RefinementItemResult[] {
  const cleaned = stripMarkdownJsonFence(raw);
  const parsed = JSON.parse(cleaned) as unknown;
  const rawItems = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object'
      ? Array.isArray((parsed as { items?: unknown[] }).items)
        ? (parsed as { items: unknown[] }).items
        : Array.isArray((parsed as { results?: unknown[] }).results)
          ? (parsed as { results: unknown[] }).results
          : Array.isArray((parsed as { segments?: unknown[] }).segments)
            ? (parsed as { segments: unknown[] }).segments
            : null
      : null;
  if (!rawItems) {
    throw new Error('精修响应缺少 items 数组');
  }

  const byId = new Map(targetSegments.map((s) => [s.id, s]));
  const indexById = new Map(targetSegments.map((s, idx) => [s.id, idx]));
  const usedIds = new Set<string>();
  const results: RefinementItemResult[] = [];

  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const rawList: unknown[] =
      obj.ids !== undefined
        ? Array.isArray(obj.ids)
          ? obj.ids
          : [obj.ids]
        : obj.sourceIds !== undefined
          ? Array.isArray(obj.sourceIds)
            ? obj.sourceIds
            : [obj.sourceIds]
          : obj.i !== undefined
            ? [obj.i]
            : obj.id !== undefined
              ? [obj.id]
              : [];

    const seenInItem = new Set<string>();
    const uniqueValidIds: string[] = [];
    for (const rawId of rawList) {
      const resolved = resolveRefinementSegmentId(rawId, byId, targetSegments);
      if (!resolved || usedIds.has(resolved) || seenInItem.has(resolved)) continue;
      seenInItem.add(resolved);
      uniqueValidIds.push(resolved);
    }
    if (uniqueValidIds.length === 0) continue;

    // 强制防御跨说话人合并 + 强制防御跨过中间发言人合并（必须物理相邻，杜绝说话顺序错乱）
    const sortedIndices = uniqueValidIds
      .map((id) => indexById.get(id)!)
      .sort((a, b) => a - b);
    const isContiguous = sortedIndices.every(
      (idx, pos) => pos === 0 || idx === sortedIndices[pos - 1] + 1,
    );
    if (!isContiguous) {
      continue;
    }

    const orderedIds = sortedIndices.map((idx) => targetSegments[idx].id);
    const firstSeg = byId.get(orderedIds[0])!;
    const crossSpeaker = orderedIds.some((id) => {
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

    for (const id of orderedIds) {
      usedIds.add(id);
    }

    results.push({
      sourceIds: orderedIds,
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

function parseNonEmptyRefinementResponse(
  raw: string,
  targetSegments: TranscriptSegment[],
  modeLabel: string,
): RefinementItemResult[] {
  const items = parseRefinementResponse(raw, targetSegments);
  if (items.length === 0) {
    throw new Error(`${modeLabel}响应未包含任何有效校准项`);
  }
  return items;
}

export async function refineTranscriptWindow(
  opts: AiRunOptions,
  params: RefineTranscriptWindowParams,
): Promise<RefinementItemResult[]> {
  if (params.targetSegments.length === 0) return [];
  const { systemPrompt, userPrompt } = buildRefinementPrompts(params);
  if (params.audio && params.audio.bytes.byteLength > 0) {
    try {
      const rawAudio = await runAiAudioCompletion(
        { ...opts, allowThinking: false, temperature: 0.1, maxTokens: 2048 },
        systemPrompt,
        userPrompt,
        params.audio.bytes,
        params.audio.format,
      );
      return parseNonEmptyRefinementResponse(rawAudio, params.targetSegments, '原声精修');
    } catch (audioErr) {
      if (params.disableAudioTextFallback) {
        throw audioErr;
      }
      logWarn(
        'summary',
        `Audio transcript refinement failed, falling back to text-only refinement: ${
          audioErr instanceof Error ? audioErr.message : String(audioErr)
        }`,
        { event: 'stt.refine_audio_fallback_text' },
      );
      // 音频多模态单次异常或空结果时无缝退回纯文本精修，并优先切换至快捷翻译模型
      const fallbackModel = opts.config.translationModel?.trim() || opts.config.model;
      const fallbackOpts: AiRunOptions =
        fallbackModel === opts.config.model
          ? { ...opts, allowThinking: false, temperature: 0.1, maxTokens: 2048 }
          : {
              ...opts,
              config: { ...opts.config, model: fallbackModel },
              allowThinking: false,
              temperature: 0.1,
              maxTokens: 2048,
            };
      const fallbackPrompts = buildRefinementPrompts({ ...params, audio: undefined });
      const rawFallback = await runAiTextCompletion(
        fallbackOpts,
        fallbackPrompts.systemPrompt,
        fallbackPrompts.userPrompt,
      );
      return parseNonEmptyRefinementResponse(rawFallback, params.targetSegments, '纯文本精修');
    }
  }
  const raw = await runAiTextCompletion(
    { ...opts, allowThinking: false, temperature: 0.1, maxTokens: 2048 },
    systemPrompt,
    userPrompt,
  );
  return parseNonEmptyRefinementResponse(raw, params.targetSegments, '纯文本精修');
}
