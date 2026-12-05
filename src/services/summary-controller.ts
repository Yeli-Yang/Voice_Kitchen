import { runAiTextCompletion, summarizeSessionWithAi } from './ai/ai-client';
import { getLanguageOption } from '../config/languages';
import { getPlatformBridge } from './platform';
import { evaluateCapabilities, useAppStore } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import type { SupportedLanguageCode } from '../types/domain';

const GENERIC_SUMMARY_TITLE_RE =
  /^(?:会议纪要|会议总结|总结|会议小结|技术支持会议小结|核心结论|会议基本信息|关键议题和共识|会议讨论详情|待办事项|遗留和搁置议题|其他|问题描述|排查过程|排查结论|下一步|Summary|Meeting Summary|Overview|Conclusion)$/i;

export function sanitizeAutoTitle(raw: string): string | null {
  const firstLine =
    raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? '';
  if (!firstLine) return null;

  const cleaned = firstLine
    .replace(/^#{1,6}\s*/, '')
    .replace(/^[-*•]\s*/, '')
    .replace(/^(?:\d+[.、)]\s*|[一二三四五六七八九十]+、\s*)/, '')
    .replace(/^(?:会议主题|主题|标题|议题|Topic|Title)\s*[:：]\s*/i, '')
    .replace(/^["'“”‘’「」『』《》【】`*_]+/, '')
    .replace(/["'“”‘’「」『』《》【】`*_。！？:：；;]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length < 2 || GENERIC_SUMMARY_TITLE_RE.test(cleaned)) {
    return null;
  }

  return cleaned.length > 32 ? `${cleaned.slice(0, 30).trimEnd()}…` : cleaned;
}

export function extractTitleFromSummary(summaryMarkdown: string): string | null {
  const lines = summaryMarkdown.split(/\r?\n/).map((l) => l.trim());
  const nonEmpty = lines.filter(Boolean);
  if (nonEmpty.length === 0) return null;

  // 1. 优先匹配前 15 行内的显式「主题 / 标题 / Topic / Title」字段
  for (const line of nonEmpty.slice(0, 15)) {
    const topicMatch = line.match(
      /^(?:[-*]\s*)?(?:\*\*|__)?(?:会议主题|主题|标题|议题|项目名称|Topic|Title)(?:\*\*|__)?\s*[:：]\s*(.+)$/i,
    );
    if (topicMatch?.[1]) {
      const candidate = sanitizeAutoTitle(topicMatch[1]);
      if (candidate && !/^(?:未提及|未知|暂无|无|N\/A)$/i.test(candidate)) {
        return candidate;
      }
    }
  }

  // 2. 匹配非泛化的一级标题
  for (const line of nonEmpty.slice(0, 8)) {
    const h1 = line.match(/^#\s+(.+)$/);
    if (h1?.[1]) {
      const candidate = sanitizeAutoTitle(h1[1]);
      if (candidate) return candidate;
    }
  }

  // 3. 适配技术支持模板（问题描述 + ===========）与通用模板（核心结论）正文提炼
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isTechIssueHeading = /^问题描述\s*[:：]?$/.test(line);
    const isCoreConclusionHeading =
      /^#{1,3}\s*(?:\d+[.、]\s*)?(?:核心结论|摘要|概述|Summary|Overview)\s*$/i.test(line);
    if (!isTechIssueHeading && !isCoreConclusionHeading) continue;

    for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
      const nextLine = lines[j];
      if (!nextLine || /^[=\-*_]{3,}$/.test(nextLine) || /^#/.test(nextLine)) continue;
      const normalized = nextLine
        .replace(/^(?:本次会议主要讨论了|本次会议围绕|本次会议聚焦|本会议主要|会议主要讨论了|会议就)/, '')
        .split(/[。！？\n]/)[0] ?? nextLine;
      const clause = normalized.split(/[，,;；]/)[0] ?? normalized;
      const cand = sanitizeAutoTitle(clause.length >= 6 ? clause : normalized);
      if (cand) return cand;
      break;
    }
  }

  // 4. 兜底提取第一条有意义的实质性文本行
  for (const line of nonEmpty) {
    if (
      /^[=\-*_]{3,}$/.test(line) ||
      /^#{1,6}\s/.test(line) ||
      /^(?:Hi\b|Hello\b|您好|感谢您的时间|请参考)/i.test(line)
    ) {
      continue;
    }
    const firstClause = (line.split(/[。！？]/)[0] ?? line)
      .replace(/^(?:本次会议主要讨论了|本次会议围绕|本次会议聚焦|本会议主要|会议主要讨论了|会议就)/, '');
    const cand = sanitizeAutoTitle(firstClause);
    if (cand) return cand;
  }

  return null;
}

async function generateAutoTitleFromSummary(params: {
  providerId: ReturnType<typeof useAppStore.getState>['activeAiId'];
  config: ReturnType<typeof useAppStore.getState>['aiConfigs'][keyof ReturnType<typeof useAppStore.getState>['aiConfigs']];
  bridge: ReturnType<typeof getPlatformBridge>;
  summaryMarkdown: string;
  targetLanguage: SupportedLanguageCode;
}): Promise<string | null> {
  try {
    const langName = getLanguageOption(params.targetLanguage).name;
    const raw = await runAiTextCompletion(
      {
        providerId: params.providerId,
        config: params.config,
        bridge: params.bridge,
      },
      `你是精准的会议标题提炼助手。请根据给定的总结内容提炼一个简短清晰的录音标题（使用${langName}，中文建议 6~18 个字，英文等 3~8 个词），只输出标题正文，不要加引号、书名号、Markdown 标记、日期或句号。`,
      `请为以下总结内容生成标题：\n\n${params.summaryMarkdown.slice(0, 900)}`,
    );
    const aiTitle = sanitizeAutoTitle(raw);
    if (aiTitle) return aiTitle;
  } catch {
    // 标题生成失败不影响主总结流程，自动回落至正文抽取
  }
  return extractTitleFromSummary(params.summaryMarkdown);
}

export async function runSessionSummary(params: {
  sessionId: string;
  templateId: string;
  targetLanguage: SupportedLanguageCode;
  preferMultimodal: boolean;
  enableWebSearch?: boolean;
}): Promise<void> {
  const runtime = useRuntimeStore.getState();
  if (runtime.summarizingSessionId) {
    throw new Error('已有另一条录音正在执行总结，请等待其完成后再试');
  }

  const store = useAppStore.getState();
  store.updateSettings({ summaryTargetLanguage: params.targetLanguage });
  const bridge = getPlatformBridge();
  const session = store.sessions.find((s) => s.id === params.sessionId);
  if (!session) {
    throw new Error('未找到目标录音会话');
  }
  const template = store.templates.find((t) => t.id === params.templateId) ?? store.templates[0];
  if (!template) {
    throw new Error('当前没有可用的总结模板，请先在「模板管理」中创建或恢复默认模板');
  }

  const caps = evaluateCapabilities({
    sttEnabled: store.sttEnabled,
    activeSttId: store.activeSttId,
    sttConfig: store.sttConfigs[store.activeSttId],
    aiEnabled: store.aiEnabled,
    activeAiId: store.activeAiId,
    aiConfig: store.aiConfigs[store.activeAiId],
    isDesktop: bridge.isDesktop,
  });

  if (!caps.aiReady) {
    throw new Error('尚未配置可用的 AI 大模型服务，请先在「服务与配置」完成设置');
  }

  let useAudioMultimodal = caps.aiMultimodal && params.preferMultimodal;
  const estWav16kBytes = Math.round((session.durationMs / 1000) * 32000) + 44;
  const hasTranscriptText = session.segments.some(
    (s) => s.speakerId !== 'system' && Boolean(s.text.trim()),
  );
  if (useAudioMultimodal && estWav16kBytes > 18 * 1024 * 1024) {
    if (!hasTranscriptText) {
      throw new Error(
        `当前录音预估 16kHz 音频约 ${(estWav16kBytes / (1024 * 1024)).toFixed(1)}MB（超过 18MB 内联多模态上限），请先在「录音室」或「历史记录」点击「重新转写」生成逐字稿后再总结。`,
      );
    }
    useAudioMultimodal = false;
  }

  runtime.setSummarizingState({
    sessionId: session.id,
    templateId: template.id,
    targetLanguage: params.targetLanguage,
    webSearch: Boolean(params.enableWebSearch),
    error: null,
  });

  try {
    const wavBytes = useAudioMultimodal
      ? (await bridge.readSessionWav16k(session.id)) ?? undefined
      : undefined;

    const result = await summarizeSessionWithAi({
      opts: {
        providerId: store.activeAiId,
        config: store.aiConfigs[store.activeAiId],
        bridge,
      },
      template,
      sourceLang: session.sourceLanguage,
      targetLang: params.targetLanguage,
      segments: session.segments,
      wavBytes,
      preferMultimodalAudio: useAudioMultimodal,
      webSearch: {
        enabled: Boolean(params.enableWebSearch),
        settings: store.settings.webSearch,
      },
    });

    const autoTitle = await generateAutoTitleFromSummary({
      providerId: store.activeAiId,
      config: store.aiConfigs[store.activeAiId],
      bridge,
      summaryMarkdown: result.markdown,
      targetLanguage: params.targetLanguage,
    });

    useAppStore
      .getState()
      .updateSessionSummary(
        session.id,
        result.markdown,
        template.id,
        result.mode,
        params.targetLanguage,
        {
          webSearchUsed: Boolean(result.webSearchUsed),
          webSearchMode: result.webSearchUsed,
          citations: result.citations,
          templateName: template.name,
          autoTitle: autoTitle ?? undefined,
        },
      );

    const updated = useAppStore.getState().sessions.find((s) => s.id === session.id);
    if (updated) {
      await bridge.saveSessionData(session.id, JSON.stringify(updated, null, 2));
    }

    useRuntimeStore.getState().setSummarizingState({
      sessionId: null,
      templateId: null,
      targetLanguage: null,
      webSearch: false,
      error: null,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '生成总结失败';
    useRuntimeStore.getState().setSummarizingState({
      sessionId: null,
      templateId: null,
      targetLanguage: null,
      webSearch: false,
      error: msg,
    });
    throw err;
  }
}
