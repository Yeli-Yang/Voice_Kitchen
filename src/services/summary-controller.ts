import { supportsNativeWebSearch } from '../config/ai-providers';
import { resolveActiveGlossaryEntries } from '../config/glossaries';
import { summarizeSessionWithAi } from './ai/ai-client';
import { executeExternalWebSearch, LLM_NATIVE_SEARCH_ID } from './ai/web-search';
import {
  encodeWavBlobToAdaptiveMonoMp3,
  encodeWavToAdaptiveMonoMp3,
  estimateAdaptiveMp3Bytes,
  MAX_INLINE_MP3_BYTES,
} from './audio/mp3-encoder';
import { downsampleWavTo16kMono } from './audio/wav-encoder';
import { executeFailoverChain } from './failover';
import { getPlatformBridge } from './platform';
import {
  getEffectiveAiChain,
  getEffectiveSearchChain,
  toWebSearchSettings,
} from './provider-registry';
import { evaluateStoreCapabilities, useAppStore } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import { logError, logInfo, logWarn } from './logger';
import type { SupportedLanguageCode } from '../types/domain';

const GENERIC_SUMMARY_TITLE_RE =
  /^(?:会议纪要|会议总结|总结|会议小结|技术支持会议小结|核心结论|一句话讲明白|会议基本信息|关键议题和共识|会议讨论详情|待办事项|遗留和搁置议题|其他|问题描述|排查过程|排查结论|下一步|Summary|Meeting Summary|Overview|Conclusion)$/i;

class SearchLayerError extends Error {
  readonly isSearchError = true;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SearchLayerError';
  }
}

function isSearchLayerError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      (err as { isSearchError?: unknown }).isSearchError === true,
  );
}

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
  if (runtime.importingAudio) {
    throw new Error('正在导入音频文件，请等待完成后再生成总结');
  }
  if (runtime.retranscribingSessionId === params.sessionId) {
    throw new Error('当前录音正在重新转写，请等待完成后再生成总结');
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
    throw new Error('尚未配置可用 Model，请前往「服务与配置 → Model」完成配置');
  }

  const anyMultimodalInChain = aiChain.some((item) => item.aiMultimodal);
  let useAudioMultimodal = anyMultimodalInChain && params.preferMultimodal;
  const estMp3Bytes = estimateAdaptiveMp3Bytes(session.durationMs);
  const hasTranscriptText = session.segments.some(
    (s) => s.speakerId !== 'system' && Boolean(s.text.trim()),
  );
  if (useAudioMultimodal && estMp3Bytes > MAX_INLINE_MP3_BYTES) {
    if (!hasTranscriptText) {
      throw new Error(
        `当前录音压缩后预估体积约 ${(estMp3Bytes / (1024 * 1024)).toFixed(1)}MB（超过单次内联多模态上限），请先在「录音室」或「历史记录」点击「重新转写」生成转写稿后再总结。`,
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
    let summaryAudioBytes: Uint8Array | undefined;
    let summaryAudioFormat: 'mp3' | 'wav' = 'wav';
    if (useAudioMultimodal) {
      // 优先经 Blob 分块流式编码（桌面端通过 asset:// fetch、Web 端直读 IndexedDB Blob），避免 2 小时录音堆内存峰值 OOM
      let wavBlob: Blob | null = null;
      if (bridge.readSessionWavBlob) {
        wavBlob = await bridge.readSessionWavBlob(session.id).catch(() => null);
      } else if (bridge.isDesktop) {
        try {
          const playbackUrl = await bridge.getPlaybackAudioUrl(session.id, session.wavPath);
          if (playbackUrl) {
            const resp = await fetch(playbackUrl);
            if (resp.ok) {
              wavBlob = await resp.blob();
            }
          }
        } catch {
          wavBlob = null;
        }
      }

      if (wavBlob && wavBlob.size > 44) {
        try {
          const encoded = await encodeWavBlobToAdaptiveMonoMp3(wavBlob);
          summaryAudioBytes = encoded.bytes;
          summaryAudioFormat = 'mp3';
          logInfo('summary', 'Stream-encoded WAV blob to adaptive mono MP3', {
            event: 'summary.audio_encoded',
            sessionId: session.id,
            data: {
              rawWavBytes: wavBlob.size,
              mp3Bytes: encoded.bytes.byteLength,
              bitrateKbps: encoded.bitrateKbps,
              durationSec: Math.round(encoded.durationSec),
            },
          });
        } catch (encErr) {
          const errMsg = encErr instanceof Error ? encErr.message : String(encErr);
          logWarn('summary', 'Stream MP3 encoding failed; falling back to 16kHz mono WAV', {
            event: 'summary.audio_encode_fallback',
            sessionId: session.id,
            data: { error: errMsg, rawWavBytes: wavBlob.size },
          });
          const wav16kFallback = await bridge.readSessionWav16k(session.id).catch(() => null);
          if (wav16kFallback) {
            summaryAudioBytes = wav16kFallback;
            summaryAudioFormat = 'wav';
          }
        }
      } else {
        const rawWavBytes = await bridge.readSessionWav16k(session.id);
        if (rawWavBytes && rawWavBytes.byteLength > 44) {
          try {
            const encoded = await encodeWavToAdaptiveMonoMp3(rawWavBytes);
            summaryAudioBytes = encoded.bytes;
            summaryAudioFormat = 'mp3';
            logInfo('summary', 'Encoded audio to adaptive mono MP3 for multimodal summary', {
              event: 'summary.audio_encoded',
              sessionId: session.id,
              data: {
                rawWavBytes: rawWavBytes.byteLength,
                mp3Bytes: encoded.bytes.byteLength,
                bitrateKbps: encoded.bitrateKbps,
                durationSec: Math.round(encoded.durationSec),
              },
            });
          } catch (encErr) {
            const errMsg = encErr instanceof Error ? encErr.message : String(encErr);
            logWarn('summary', 'MP3 encoding failed; falling back to 16kHz mono WAV', {
              event: 'summary.audio_encode_fallback',
              sessionId: session.id,
              data: { error: errMsg, rawWavBytes: rawWavBytes.byteLength },
            });
            summaryAudioBytes = downsampleWavTo16kMono(rawWavBytes);
            summaryAudioFormat = 'wav';
          }
        }
      }
    }

    const activeGlossary = resolveActiveGlossaryEntries({
      glossaryGroups: store.settings.glossaryGroups,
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
            keyframes: session.keyframes,
            wavBytes: allowAudioForEntry ? summaryAudioBytes : undefined,
            audioFormat: summaryAudioFormat,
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

        // 跨外置搜索 Fallback 节点复用同一份提词结果，避免每切一个搜索引擎重复调用一次 LLM 提词；
        // 仅搜索层错误（外置搜索请求失败或模型不支持原生联网检索）才切换下一个搜索节点，
        // LLM 本身在提词/生成阶段的错误直接中止 searchChain 交由外层 aiChain 切换 AI 节点。
        let cachedSearchQueries: string[] | undefined;
        const searchFailures: string[] = [];
        let lastSearchError: unknown;

        for (let i = 0; i < searchChain.length; i++) {
          const searchNode = searchChain[i];
          try {
            if (searchNode.baseType === LLM_NATIVE_SEARCH_ID) {
              const cap = supportsNativeWebSearch(item.baseId, item.config.model);
              if (!cap.supported) {
                throw new SearchLayerError(`${item.name} 当前模型不支持原生联网检索`);
              }
              return await summarizeSessionWithAi({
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
                keyframes: session.keyframes,
                wavBytes: allowAudioForEntry ? summaryAudioBytes : undefined,
                audioFormat: summaryAudioFormat,
                preferMultimodalAudio: allowAudioForEntry,
                glossaryEntries: activeGlossary,
                webSearch: {
                  enabled: true,
                  settings: { ...store.settings.webSearch, mode: 'native-only' },
                },
              });
            }

            const wsCfg = toWebSearchSettings(searchNode, 'external-only');
            return await summarizeSessionWithAi({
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
              keyframes: session.keyframes,
              wavBytes: allowAudioForEntry ? summaryAudioBytes : undefined,
              audioFormat: summaryAudioFormat,
              preferMultimodalAudio: allowAudioForEntry,
              glossaryEntries: activeGlossary,
              webSearch: {
                enabled: true,
                settings: wsCfg,
                externalSearchReadyOverride: true,
                externalSearchRunner: async (q) => {
                  try {
                    return await executeExternalWebSearch(q, wsCfg, bridge);
                  } catch (searchErr) {
                    const msg =
                      searchErr instanceof Error ? searchErr.message : String(searchErr);
                    throw new SearchLayerError(msg, { cause: searchErr });
                  }
                },
                precomputedSearchQueries: cachedSearchQueries,
                onQueriesExtracted: (qs) => {
                  cachedSearchQueries = qs;
                },
              },
            });
          } catch (err) {
            if (!isSearchLayerError(err)) {
              throw err;
            }
            lastSearchError = err;
            const msg = err instanceof Error ? err.message : String(err);
            searchFailures.push(`${searchNode.name}：${msg}`);
            if (i + 1 < searchChain.length) {
              const nextLabel = searchChain[i + 1].name;
              logWarn('failover', `Provider failover: ${searchNode.name} -> ${nextLabel}`, {
                event: 'failover.switch',
                data: { from: searchNode.name, to: nextLabel, attempt: i + 1, error: msg },
              });
            } else {
              logWarn('failover', `Provider failed without remaining fallback: ${searchNode.name}`, {
                event: 'failover.exhausted',
                data: { provider: searchNode.name, attempts: searchChain.length, error: msg },
              });
            }
          }
        }

        if (searchFailures.length === 1 && lastSearchError instanceof Error) {
          throw lastSearchError;
        }
        throw new Error(`所有候选服务均调用失败（${searchFailures.join('；')}）`);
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
