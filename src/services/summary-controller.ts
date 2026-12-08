import { supportsNativeWebSearch } from '../config/ai-providers';
import { resolveActiveGlossaryEntries } from '../config/glossaries';
import { summarizeSessionWithAi } from './ai/ai-client';
import { executeExternalWebSearch, LLM_NATIVE_SEARCH_ID } from './ai/web-search';
import { executeFailoverChain } from './failover';
import { getPlatformBridge } from './platform';
import {
  getEffectiveAiChain,
  getEffectiveSearchChain,
  toWebSearchSettings,
} from './provider-registry';
import { evaluateStoreCapabilities, useAppStore } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import { logError, logInfo } from './logger';
import type { SupportedLanguageCode } from '../types/domain';

const GENERIC_SUMMARY_TITLE_RE =
  /^(?:会议纪要|会议总结|总结|会议小结|技术支持会议小结|核心结论|一句话讲明白|会议基本信息|关键议题和共识|会议讨论详情|待办事项|遗留和搁置议题|其他|问题描述|排查过程|排查结论|下一步|Summary|Meeting Summary|Overview|Conclusion)$/i;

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
      /^#{1,3}\s*(?:\d+[.、]\s*)?(?:核心结论|一句话讲明白|摘要|概述|Summary|Overview)\s*$/i.test(line);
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
  if (runtime.recordingStatus !== 'idle') {
    throw new Error('录音尚未结束，请先停止录音后再生成总结');
  }
  const session = store.sessions.find((s) => s.id === params.sessionId);
  if (!session) {
    throw new Error('未找到目标录音会话');
  }
  const template = store.templates.find((t) => t.id === params.templateId) ?? store.templates[0];
  if (!template) {
    throw new Error('当前没有可用的总结模板，请先在「模板管理」中创建或恢复默认模板');
  }

  const caps = evaluateStoreCapabilities(store, bridge.isDesktop);
  const aiChain = getEffectiveAiChain(store, bridge.isDesktop).filter(
    (item) => item.baseId !== 'claude-code-mcp',
  );
  const searchChain = getEffectiveSearchChain(store, bridge.isDesktop);

  if (!caps.aiReady || aiChain.length === 0) {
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

  const summaryStartedAt = Date.now();
  logInfo('summary', 'Starting session summary', {
    event: 'summary.start',
    sessionId: session.id,
    data: {
      templateId: template.id,
      targetLanguage: params.targetLanguage,
      preferMultimodal: params.preferMultimodal,
      useAudioMultimodal,
      enableWebSearch: Boolean(params.enableWebSearch),
      aiChain: aiChain.map((item) => item.key),
      segmentCount: session.segments.length,
    },
  });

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

    const activeGlossary = resolveActiveGlossaryEntries({
      enabledPresetIds: store.settings.enabledGlossaryPresets,
      customGlossaryText: store.settings.customGlossaryText,
    });
    const allowSummaryThinking = Boolean(store.settings.summaryThinkingEnabled);

    const { result } = await executeFailoverChain({
      items: aiChain,
      getLabel: (item) => item.name,
      run: async (item) => {
        const allowAudioForEntry = useAudioMultimodal && item.aiMultimodal;
        const entryAllowThinking =
          item.config.summaryThinkingEnabled ?? allowSummaryThinking;
        if (!params.enableWebSearch) {
          return summarizeSessionWithAi({
            opts: {
              providerId: item.baseId,
              config: item.config,
              bridge,
              allowThinking: entryAllowThinking,
            },
            template,
            sourceLang: session.sourceLanguage,
            targetLang: params.targetLanguage,
            segments: session.segments,
            wavBytes: allowAudioForEntry ? wavBytes : undefined,
            preferMultimodalAudio: allowAudioForEntry,
            glossaryEntries: activeGlossary,
            webSearch: {
              enabled: false,
              settings: store.settings.webSearch,
            },
          });
        }

        if (searchChain.length === 0) {
          throw new Error(
            '当前联网搜索 Fallback 链为空或尚无可用搜索节点，请先在「服务与配置 → 联网搜索」完成设置',
          );
        }

        // 跨外置搜索 Fallback 节点复用同一份提词结果，避免每切一个搜索引擎重复调用一次 LLM 提词
        let cachedSearchQueries: string[] | undefined;

        const { result: searchBacked } = await executeFailoverChain({
          items: searchChain,
          getLabel: (s) => s.name,
          run: (searchNode) => {
            if (searchNode.baseType === LLM_NATIVE_SEARCH_ID) {
              const cap = supportsNativeWebSearch(item.baseId, item.config.model);
              if (!cap.supported) {
                throw new Error(`${item.name} 当前模型不支持原生联网检索`);
              }
              return summarizeSessionWithAi({
                opts: {
                  providerId: item.baseId,
                  config: item.config,
                  bridge,
                  allowThinking: entryAllowThinking,
                },
                template,
                sourceLang: session.sourceLanguage,
                targetLang: params.targetLanguage,
                segments: session.segments,
                wavBytes: allowAudioForEntry ? wavBytes : undefined,
                preferMultimodalAudio: allowAudioForEntry,
                glossaryEntries: activeGlossary,
                webSearch: {
                  enabled: true,
                  settings: { ...store.settings.webSearch, mode: 'native-only' },
                },
              });
            }

            const wsCfg = toWebSearchSettings(searchNode, 'external-only');
            return summarizeSessionWithAi({
              opts: {
                providerId: item.baseId,
                config: item.config,
                bridge,
                allowThinking: entryAllowThinking,
              },
              template,
              sourceLang: session.sourceLanguage,
              targetLang: params.targetLanguage,
              segments: session.segments,
              wavBytes: allowAudioForEntry ? wavBytes : undefined,
              preferMultimodalAudio: allowAudioForEntry,
              glossaryEntries: activeGlossary,
              webSearch: {
                enabled: true,
                settings: wsCfg,
                externalSearchReadyOverride: true,
                externalSearchRunner: (q) => executeExternalWebSearch(q, wsCfg, bridge),
                precomputedSearchQueries: cachedSearchQueries,
                onQueriesExtracted: (qs) => {
                  cachedSearchQueries = qs;
                },
              },
            });
          },
        });
        return searchBacked;
      },
    });

    const autoTitle =
      (result.title ? sanitizeAutoTitle(result.title) : null) ??
      extractTitleFromSummary(result.markdown);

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
    logInfo('summary', 'Session summary completed', {
      event: 'summary.completed',
      sessionId: session.id,
      data: {
        mode: result.mode,
        webSearchUsed: result.webSearchUsed ?? false,
        durationMs: Date.now() - summaryStartedAt,
        summaryChars: result.markdown.length,
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '生成总结失败';
    logError('summary', `Session summary failed: ${msg}`, {
      event: 'summary.failed',
      sessionId: session.id,
      data: {
        durationMs: Date.now() - summaryStartedAt,
        error: msg,
      },
    });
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
