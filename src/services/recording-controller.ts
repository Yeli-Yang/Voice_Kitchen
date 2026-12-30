import { useAppStore, evaluateStoreCapabilities } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import {
  buildGlossarySttHint,
  buildGlossarySttPhrases,
  resolveActiveGlossaryEntries,
} from '../config/glossaries';
import { detectTextLanguage, shouldSkipTranslation } from '../config/languages';
import { executeFailoverChain, resetFailoverCooldowns } from './failover';
import {
  getEffectiveAiChain,
  getEffectiveSttChain,
  isAiEntryFailoverEligible,
  resolveAiProvider,
} from './provider-registry';
import {
  computeRms,
  encodeMono16kWav,
  inferSpeakerRole,
  mergeChannelsToMono,
} from './audio/wav-encoder';
import { getPlatformBridge } from './platform';
import type { PlatformAudioChunkEvent } from './platform/platform-bridge';
import { computeVisionOverlayHeight } from '../utils/overlay-layout';
import { transcribeAudioChunk } from './stt';
import { filterSttFillerWords } from './stt/filler-filter';
import {
  clearLiveRefinement,
  flushLiveRefinement,
  hasAudioMultimodalRefiner,
  scheduleLiveRefinement,
  type RefinedRetranslateItem,
} from './recording/live-refiner';
import { clearRefinementPcmBuffer, pushRefinementPcmFrame } from './recording/pcm-ring-buffer';
import { AzureDualStreamSession } from './stt/azure-stream';
import {
  LocalWhisperStreamSession,
  type ActiveSttStreamSession,
} from './stt/local-whisper-stream';
import { QwenAsrStreamSession } from './stt/qwen-asr-stream';
import {
  translateAudioDirectWithAi,
  translateTextStreamWithAi,
  translateTextWithAi,
} from './ai/ai-client';
import { extractTitleFromSummary } from './summary-controller';
import { logError, logInfo, logWarn } from './logger';
import type { RecordingSession, SupportedLanguageCode, TranscriptSegment } from '../types/domain';

export { retranscribeSession } from './recording/retranscribe';

export const RECORDING_LIMIT_WARNING_MS = 2 * 60 * 60 * 1000;
export const RECORDING_LIMIT_APPROACHING_MSG =
  '已连续录音超过 2 小时（约 230 MB/小时），请留意磁盘剩余空间；若触及设备或格式上限将自动安全保存';
export const RECORDING_DEVICE_LIMIT_MSG =
  '检测到设备磁盘、内存或 WAV 格式上限，已立即自动停止录音并完整保存当前音频与字幕';

export type RecordingLimitDecision = 'none' | 'warn';

export function evaluateRecordingLimit(
  durationMs: number,
  flags: { warningShown: boolean },
): RecordingLimitDecision {
  if (durationMs >= RECORDING_LIMIT_WARNING_MS) {
    return flags.warningShown ? 'none' : 'warn';
  }
  return 'none';
}

interface TranslateJob {
  sessionId: string;
  segmentId: string;
  text: string;
  startMs: number;
  /** 允许覆盖 userEdited 片段（仅由用户手动修改原文触发重译时开启） */
  allowUserEdited?: boolean;
  /** 即使全局实时翻译开关处于关闭态也强制执行（如录后编辑已有译文的片段） */
  force?: boolean;
}

let mcpPollTimer: ReturnType<typeof setInterval> | null = null;
let mcpPollInFlight = false;
let startInFlight = false;
let stopInFlight = false;
let pauseResumeInFlight = false;
let recordingLifecycleGen = 0;
let channelSwitchInFlight = false;
let stopRequestedDuringStart = false;
let pendingStartStopPromise: Promise<void> | null = null;
let resolvePendingStartStop: (() => void) | null = null;

function settlePendingStartStop(): void {
  const done = resolvePendingStartStop;
  resolvePendingStartStop = null;
  pendingStartStopPromise = null;
  done?.();
}
let limitWarningShown = false;
let autoStopTriggered = false;
let currentRecordingSessionId: string | null = null;
let activeSttStream: ActiveSttStreamSession | null = null;

function normalizeForBleedCompare(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * 跨轨串音去重（Cross-Track Bleed Guard）：
 * 外放模式下若对方声音经扬声器漏入麦克风，±2.5s 时间窗口内出现与对方片段高度重合的文本时自动丢弃，
 * 避免同一句对方发言同时出现在「我方」与「对方」中；双方不同内容的真实插嘴不受影响。
 */
export function isLikelyCrossTrackBleed(
  candidate: {
    speakerRole: 'me' | 'remote' | 'unknown';
    text: string;
    startMs: number;
    endMs: number;
  },
  recentSegments: TranscriptSegment[],
): boolean {
  if (candidate.speakerRole !== 'me') return false;
  const candNorm = normalizeForBleedCompare(candidate.text);
  if (candNorm.length < 2) return false;

  for (let i = recentSegments.length - 1; i >= Math.max(0, recentSegments.length - 8); i--) {
    const seg = recentSegments[i];
    if (seg.speakerRole !== 'remote') continue;
    const overlapsOrNear =
      candidate.startMs <= seg.endMs + 2500 && candidate.endMs >= seg.startMs - 2500;
    if (!overlapsOrNear) continue;
    const remoteNorm = normalizeForBleedCompare(seg.text);
    if (remoteNorm.length < 2) continue;
    if (remoteNorm === candNorm) return true;
    if (candNorm.length >= 4 && remoteNorm.includes(candNorm)) return true;
    if (candNorm.length >= 4 && remoteNorm.length >= 4) {
      const remoteBigrams = new Set<string>();
      for (let j = 0; j < remoteNorm.length - 1; j++) {
        remoteBigrams.add(remoteNorm.slice(j, j + 2));
      }
      let hits = 0;
      const total = candNorm.length - 1;
      for (let j = 0; j < total; j++) {
        if (remoteBigrams.has(candNorm.slice(j, j + 2))) hits += 1;
      }
      if (hits / total >= 0.72) return true;
    }
  }
  return false;
}

function commitFinalizedSttResult(params: {
  sessionId: string;
  speakerId: string;
  speakerLabel: string;
  role: 'me' | 'remote' | 'unknown';
  startMs: number;
  endMs: number;
  text: string;
  providerId: string;
  language: SupportedLanguageCode;
  willTranslate: boolean;
  clearForMcp: boolean;
}): void {
  const latestSession = useAppStore.getState().sessions.find((s) => s.id === params.sessionId);
  const segments = latestSession?.segments ?? [];

  // 外放串音保护：拦截漏入麦克风的对方重复句，防止污染我方字幕
  if (
    isLikelyCrossTrackBleed(
      {
        speakerRole: params.role,
        text: params.text,
        startMs: params.startMs,
        endMs: params.endMs,
      },
      segments,
    )
  ) {
    return;
  }

  // 在最近 4 条片段中查找同一发言人的最近一条未结束片段，避免双方插嘴打断各自原本连续的短句拼接
  let prevSeg: TranscriptSegment | undefined;
  for (let i = segments.length - 1; i >= Math.max(0, segments.length - 4); i--) {
    if (segments[i].speakerId === params.speakerId && segments[i].speakerRole === params.role) {
      prevSeg = segments[i];
      break;
    }
  }
  const nextMeta = {
    speakerId: params.speakerId,
    speakerRole: params.role,
    startMs: params.startMs,
    endMs: params.endMs,
  };

  if (prevSeg && shouldStitchSegments(prevSeg, nextMeta)) {
    const mergedText = stitchTranscriptText(prevSeg.text, params.text);
    useAppStore
      .getState()
      .mergeLastSegment(
        params.sessionId,
        prevSeg.id,
        mergedText,
        params.endMs,
        params.willTranslate,
        params.clearForMcp,
      );
    schedulePersistSession(params.sessionId);

    if (params.willTranslate) {
      enqueueTranslateJob({
        sessionId: params.sessionId,
        segmentId: prevSeg.id,
        text: mergedText,
        startMs: prevSeg.startMs,
      });
    }
    scheduleLiveRefinement(params.sessionId, schedulePersistSession, enqueueRefinedRetranslations);
    return;
  }

  const seg: TranscriptSegment = {
    id: `seg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    speakerId: params.speakerId,
    speakerLabel: params.speakerLabel,
    speakerRole: params.role,
    startMs: params.startMs,
    endMs: params.endMs,
    text: params.text,
    language: params.language,
    provider: params.providerId,
    pendingTranslation: params.willTranslate,
  };

  useAppStore.getState().appendSegment(params.sessionId, seg);
  schedulePersistSession(params.sessionId);

  if (params.willTranslate) {
    enqueueTranslateJob({
      sessionId: params.sessionId,
      segmentId: seg.id,
      text: params.text,
      startMs: seg.startMs,
    });
  }
  scheduleLiveRefinement(params.sessionId, schedulePersistSession, enqueueRefinedRetranslations);
}

function enqueueRefinedRetranslations(
  sessionId: string,
  items: RefinedRetranslateItem[],
): void {
  const state = useAppStore.getState();
  if (!state.settings.liveTranslateEnabled) return;
  const bridge = getPlatformBridge();
  const aiChain = getEffectiveAiChain(state, bridge.isDesktop);
  const headAi = aiChain[0];
  if (!headAi || headAi.baseId === 'claude-code-mcp') return;
  const session = state.sessions.find((s) => s.id === sessionId);
  const sourceLanguage = session?.sourceLanguage ?? state.settings.sourceLanguage;
  const targetLanguage = session?.targetLanguage ?? state.settings.targetLanguage;
  for (const item of items) {
    if (
      shouldSkipTranslation({
        text: item.text,
        targetLanguage,
        sourceLanguage,
      })
    ) {
      const seg = session?.segments.find((s) => s.id === item.segmentId);
      if (seg && !seg.userEdited) {
        lastTranslatedSourceBySeg.delete(`${sessionId}:${item.segmentId}`);
        useAppStore
          .getState()
          .clearSegmentPendingTranslation(sessionId, item.segmentId, { clearTranslation: true });
        schedulePersistSession(sessionId);
      }
      continue;
    }
    enqueueTranslateJob({
      sessionId,
      segmentId: item.segmentId,
      text: item.text,
      startMs: item.startMs,
    });
  }
}

const chunkQueue: PlatformAudioChunkEvent[] = [];
let activeSttWorkers = 0;
const activeSttBySession = new Map<string, number>();
const COALESCE_TRIGGER_CHUNKS = 16;
const MAX_PENDING_CHUNKS = 48;
const MAX_COALESCED_CHUNK_MS = 25_000;

const translateQueue: TranslateJob[] = [];
const translateCoalesceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const translateCoalesceJobs = new Map<string, TranslateJob>();
const lastTranslatedSourceBySeg = new Map<string, string>();
let activeTranslateWorkers = 0;
const activeTranslateBySession = new Map<string, number>();
const MAX_CONCURRENT_TRANSLATE = 3;
const MAX_PENDING_TRANSLATIONS = 24;
const TRANSLATE_COALESCE_MS = 240;

const drainWaiters: Array<() => void> = [];
const sessionDrainWaiters = new Map<string, Array<() => void>>();
const finalizingPromises = new Map<string, Promise<void>>();
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
const persistFirstScheduledAt = new Map<string, number>();
const PERSIST_DEBOUNCE_MS = 1200;
const PERSIST_MAX_WAIT_MS = 5000;

function clearSessionQueues(sessionId: string): void {
  const prefix = `${sessionId}:`;
  for (const [key, timer] of Array.from(translateCoalesceTimers.entries())) {
    if (!key.startsWith(prefix)) continue;
    clearTimeout(timer);
    translateCoalesceTimers.delete(key);
    translateCoalesceJobs.delete(key);
  }
  for (let i = chunkQueue.length - 1; i >= 0; i--) {
    if (chunkQueue[i].sessionId === sessionId) {
      chunkQueue.splice(i, 1);
    }
  }
  for (let i = translateQueue.length - 1; i >= 0; i--) {
    if (translateQueue[i].sessionId === sessionId) {
      translateQueue.splice(i, 1);
    }
  }
  for (const key of Array.from(lastTranslatedSourceBySeg.keys())) {
    if (key.startsWith(prefix)) {
      lastTranslatedSourceBySeg.delete(key);
    }
  }
  useRuntimeStore.getState().clearSessionStreamingTranslations(sessionId);
  notifyDrainIfIdle(sessionId);
}

function clearMcpPollTimer(): void {
  if (mcpPollTimer) {
    clearInterval(mcpPollTimer);
    mcpPollTimer = null;
  }
}

function getSttConcurrency(): number {
  const state = useAppStore.getState();
  const chain = getEffectiveSttChain(state, getPlatformBridge().isDesktop);
  const primaryBase = chain[0]?.baseId ?? state.activeSttId;
  if (primaryBase === 'local-whisper' || primaryBase === 'local-command') {
    return 1;
  }
  return 4;
}

function hasPendingWorkForSession(sessionId: string): boolean {
  if ((activeSttBySession.get(sessionId) ?? 0) > 0) return true;
  if ((activeTranslateBySession.get(sessionId) ?? 0) > 0) return true;
  if (chunkQueue.some((c) => c.sessionId === sessionId)) return true;
  if (translateQueue.some((j) => j.sessionId === sessionId)) return true;
  const prefix = `${sessionId}:`;
  for (const key of translateCoalesceTimers.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function notifyDrainIfIdle(sessionId?: string): void {
  if (sessionId && !hasPendingWorkForSession(sessionId)) {
    const waiters = sessionDrainWaiters.get(sessionId);
    if (waiters) {
      sessionDrainWaiters.delete(sessionId);
      while (waiters.length > 0) {
        waiters.shift()?.();
      }
    }
  }
  if (
    chunkQueue.length === 0 &&
    activeSttWorkers === 0 &&
    translateQueue.length === 0 &&
    translateCoalesceTimers.size === 0 &&
    activeTranslateWorkers === 0
  ) {
    while (drainWaiters.length > 0) {
      drainWaiters.shift()?.();
    }
  }
}

function flushCoalescedTranslateJobs(sessionId?: string): void {
  const prefix = sessionId ? `${sessionId}:` : null;
  for (const [key, timer] of Array.from(translateCoalesceTimers.entries())) {
    if (prefix && !key.startsWith(prefix)) continue;
    clearTimeout(timer);
    translateCoalesceTimers.delete(key);
    const job = translateCoalesceJobs.get(key);
    translateCoalesceJobs.delete(key);
    if (job) {
      pushTranslateJobImmediate(job);
    }
  }
}

async function waitForSessionQueueDrain(sessionId: string, timeoutMs = 25000): Promise<void> {
  flushCoalescedTranslateJobs(sessionId);
  if (!hasPendingWorkForSession(sessionId)) {
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    const list = sessionDrainWaiters.get(sessionId) ?? [];
    list.push(done);
    sessionDrainWaiters.set(sessionId, list);
  });
}

/**
 * 等待指定会话（或所有后台收尾会话）的停录后尾句识别、慢轨精修与翻译完成。
 */
export async function waitForSessionFinalization(sessionId?: string): Promise<void> {
  if (sessionId) {
    const p = finalizingPromises.get(sessionId);
    if (p) await p;
    return;
  }
  if (finalizingPromises.size > 0) {
    await Promise.all(Array.from(finalizingPromises.values()));
  }
}

function schedulePersistSession(sessionId: string): void {
  const now = Date.now();
  const firstAt = persistFirstScheduledAt.get(sessionId) ?? now;
  if (!persistFirstScheduledAt.has(sessionId)) {
    persistFirstScheduledAt.set(sessionId, firstAt);
  }
  const remainingMaxWait = Math.max(0, PERSIST_MAX_WAIT_MS - (now - firstAt));
  const delayMs = Math.min(PERSIST_DEBOUNCE_MS, remainingMaxWait);

  const existing = persistTimers.get(sessionId);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    persistTimers.delete(sessionId);
    persistFirstScheduledAt.delete(sessionId);
    void persistSessionMetadata(sessionId).catch(() => {});
  }, delayMs);
  persistTimers.set(sessionId, timer);
}

async function pollMcpQueueOnce(sessionId: string): Promise<void> {
  if (mcpPollInFlight) return;
  mcpPollInFlight = true;
  const bridge = getPlatformBridge();
  try {
    const updates = await bridge.readSessionLiveQueue(sessionId);
    let needImmediateFlush = false;
    if (updates.length > 0) {
      const curSession = useAppStore.getState().sessions.find((s) => s.id === sessionId);
      let appliedCount = 0;
      for (const item of updates) {
        if (item.sourceText && curSession) {
          const seg = curSession.segments.find((s) => s.id === item.segmentId);
          // 若该段已被字幕拼接更新过，丢弃旧原文对应的过期译文，等待 MCP 重新拉取并翻译新句
          if (seg && seg.text !== item.sourceText) {
            continue;
          }
        }
        useAppStore.getState().updateSegmentTranslation(sessionId, item.segmentId, item.translation);
        appliedCount += 1;
      }
      if (appliedCount > 0) {
        needImmediateFlush = true;
      }
    }
    const summarySync = await bridge.readSessionSummary(sessionId);
    if (summarySync?.summaryMarkdown) {
      const cur = useAppStore.getState().sessions.find((s) => s.id === sessionId);
      if (cur && cur.summaryMarkdown !== summarySync.summaryMarkdown) {
        const tplId = summarySync.summaryTemplateId || 'general-meeting';
        const tplName =
          summarySync.summaryTemplateName ||
          useAppStore.getState().templates.find((t) => t.id === tplId)?.name;
        const targetLang = summarySync.summaryTargetLanguage as SupportedLanguageCode | undefined;
        useAppStore
          .getState()
          .updateSessionSummary(
            sessionId,
            summarySync.summaryMarkdown,
            tplId,
            summarySync.summaryMode ?? 'mcp-agent',
            targetLang,
            {
              templateName: tplName,
              autoTitle: extractTitleFromSummary(summarySync.summaryMarkdown) ?? undefined,
            },
          );
        needImmediateFlush = true;
      }
    }
    if (needImmediateFlush) {
      // MCP 译文/总结应用后立即落盘，避免 1200ms 防抖窗口内 MCP 端反复读到旧 meta.json 形成重复翻译循环
      await flushPersistSession(sessionId);
    }
  } catch {
    // 忽略轮询瞬时读冲突
  } finally {
    mcpPollInFlight = false;
  }
}

async function flushPersistSession(sessionId: string): Promise<void> {
  const existing = persistTimers.get(sessionId);
  if (existing) {
    clearTimeout(existing);
    persistTimers.delete(sessionId);
  }
  persistFirstScheduledAt.delete(sessionId);
  await persistSessionMetadata(sessionId);
}

async function persistSessionMetadata(sessionId: string): Promise<void> {
  const latest = useAppStore.getState().sessions.find((s) => s.id === sessionId);
  if (latest) {
    await getPlatformBridge().saveSessionData(sessionId, JSON.stringify(latest));
  }
}

function concatFloat32Pair(a: Float32Array, b: Float32Array): Float32Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Float32Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * 队列积压时合并最早一对同会话、同音轨的连续切片，既不丢失任何语音，又能减少上游请求次数加速消化积压。
 */
export function coalescePendingAudioChunks(
  queue: PlatformAudioChunkEvent[],
  maxMergedDurationMs = MAX_COALESCED_CHUNK_MS,
): boolean {
  for (let i = 0; i < queue.length; i++) {
    const first = queue[i];
    for (let j = i + 1; j < queue.length; j++) {
      const second = queue[j];
      if (second.channel !== first.channel || second.sessionId !== first.sessionId) {
        continue;
      }
      if (second.sampleRate !== first.sampleRate) {
        break;
      }
      const maxSamples = Math.round((maxMergedDurationMs / 1000) * first.sampleRate);
      const mergedMicLen = first.micSamples.length + second.micSamples.length;
      const mergedSysLen = first.sysSamples.length + second.sysSamples.length;
      const spanMs = Math.max(second.endMs, first.endMs) - first.startMs;
      if (
        spanMs <= maxMergedDurationMs &&
        mergedMicLen <= maxSamples &&
        mergedSysLen <= maxSamples
      ) {
        queue[i] = {
          ...first,
          micSamples: concatFloat32Pair(first.micSamples, second.micSamples),
          sysSamples: concatFloat32Pair(first.sysSamples, second.sysSamples),
          endMs: Math.max(first.endMs, second.endMs),
        };
        queue.splice(j, 1);
        return true;
      }
      // 仅尝试与同音轨紧邻的下一段合并，避免跨段乱序
      break;
    }
  }
  return false;
}

function enqueueAudioChunk(chunk: PlatformAudioChunkEvent): void {
  chunkQueue.push(chunk);

  // 积压开始出现时优先合并同轨相邻切片（零丢句、减半请求数加速消化）
  if (chunkQueue.length > COALESCE_TRIGGER_CHUNKS) {
    coalescePendingAudioChunks(chunkQueue);
  }
  while (chunkQueue.length > MAX_PENDING_CHUNKS && coalescePendingAudioChunks(chunkQueue)) {
    // 持续合并直到队列回落到安全水位或无可合并切片
  }

  // 仅当上游长期卡死、合并后仍超过内存安全上限时才作为最后兜底丢弃最旧切片
  if (chunkQueue.length > MAX_PENDING_CHUNKS) {
    const dropped = chunkQueue.shift();
    if (dropped) {
      useAppStore.getState().appendSegment(dropped.sessionId, {
        id: `seg-drop-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        speakerId: 'system',
        speakerLabel: '系统提示',
        speakerRole: 'unknown',
        startMs: dropped.startMs,
        endMs: dropped.endMs,
        text: '[此段语音因实时识别队列持续拥堵被跳过，录后可点击「重新转写」补全]',
        provider: 'queue-overflow',
      });
    }
    useRuntimeStore
      .getState()
      .setPipelineStatus('STT 识别队列持续拥堵，已跳过最旧切片（录后可点击「重新转写」补全）');
  }
  pumpChunkWorkers();
}

function pumpChunkWorkers(): void {
  const maxConcurrency = getSttConcurrency();
  while (activeSttWorkers < maxConcurrency && chunkQueue.length > 0) {
    const next = chunkQueue.shift();
    if (!next) break;
    activeSttWorkers += 1;
    activeSttBySession.set(next.sessionId, (activeSttBySession.get(next.sessionId) ?? 0) + 1);
    void processAudioChunk(next).finally(() => {
      activeSttWorkers -= 1;
      const left = (activeSttBySession.get(next.sessionId) ?? 1) - 1;
      if (left <= 0) activeSttBySession.delete(next.sessionId);
      else activeSttBySession.set(next.sessionId, left);
      pumpChunkWorkers();
      notifyDrainIfIdle(next.sessionId);
    });
  }
}

const TERMINAL_PUNCTUATION_RE = /[。！？.!?…]+["'”’）)]*\s*$/;
const PAUSE_PUNCTUATION_RE = /[，,；;：:]\s*$/;
const CJK_CHAR_RE = /[\u4e00-\u9fff\u3040-\u30ff]/;

export function stitchTranscriptText(prevText: string, nextText: string): string {
  const a = prevText.trimEnd();
  const b = nextText.trimStart();
  if (!a) return b;
  if (!b) return a;
  const lastChar = a.slice(-1);
  const firstChar = b.slice(0, 1);
  if (CJK_CHAR_RE.test(lastChar) || CJK_CHAR_RE.test(firstChar)) {
    return `${a}${b}`;
  }
  return `${a} ${b}`;
}

export function shouldStitchSegments(
  prev: TranscriptSegment | undefined,
  next: Pick<TranscriptSegment, 'speakerId' | 'speakerRole' | 'startMs' | 'endMs'>,
): boolean {
  if (!prev || prev.speakerId === 'system') return false;
  if (prev.speakerId !== next.speakerId || prev.speakerRole !== next.speakerRole) return false;
  const gapMs = next.startMs - prev.endMs;
  if (gapMs > 850) return false;
  if (next.endMs - prev.startMs > 8000) return false;
  const trimmed = prev.text.trim();
  if (!trimmed || trimmed.length >= 60) return false;
  if (TERMINAL_PUNCTUATION_RE.test(trimmed)) return false;
  if (trimmed.length >= 24 && PAUSE_PUNCTUATION_RE.test(trimmed)) return false;
  return true;
}

function pushTranslateJobImmediate(job: TranslateJob): void {
  const segKey = `${job.sessionId}:${job.segmentId}`;
  if (lastTranslatedSourceBySeg.get(segKey) === job.text.trim()) {
    useAppStore.getState().clearSegmentPendingTranslation(job.sessionId, job.segmentId);
    return;
  }
  const existingIdx = translateQueue.findIndex(
    (item) => item.sessionId === job.sessionId && item.segmentId === job.segmentId,
  );
  if (existingIdx !== -1) {
    translateQueue[existingIdx] = job;
    return;
  }
  if (translateQueue.length >= MAX_PENDING_TRANSLATIONS) {
    const dropped = translateQueue.shift();
    if (dropped) {
      useAppStore.getState().clearSegmentPendingTranslation(dropped.sessionId, dropped.segmentId);
    }
  }
  translateQueue.push(job);
  pumpTranslateWorkers();
}

/**
 * 240ms 轻量防抖合批：短时间内被 mergeLastSegment 连续拼接的同一句话合并为单次翻译请求，节省 20%-35% 额度。
 */
function enqueueTranslateJob(job: TranslateJob): void {
  const segKey = `${job.sessionId}:${job.segmentId}`;
  const prevTimer = translateCoalesceTimers.get(segKey);
  if (prevTimer) clearTimeout(prevTimer);
  translateCoalesceJobs.set(segKey, job);
  const timer = setTimeout(() => {
    translateCoalesceTimers.delete(segKey);
    const latest = translateCoalesceJobs.get(segKey);
    translateCoalesceJobs.delete(segKey);
    if (latest) {
      pushTranslateJobImmediate(latest);
    }
  }, TRANSLATE_COALESCE_MS);
  translateCoalesceTimers.set(segKey, timer);
}

function pumpTranslateWorkers(): void {
  while (activeTranslateWorkers < MAX_CONCURRENT_TRANSLATE && translateQueue.length > 0) {
    const job = translateQueue.shift();
    if (!job) break;
    activeTranslateWorkers += 1;
    activeTranslateBySession.set(
      job.sessionId,
      (activeTranslateBySession.get(job.sessionId) ?? 0) + 1,
    );
    void processTranslateJob(job).finally(() => {
      activeTranslateWorkers -= 1;
      const left = (activeTranslateBySession.get(job.sessionId) ?? 1) - 1;
      if (left <= 0) activeTranslateBySession.delete(job.sessionId);
      else activeTranslateBySession.set(job.sessionId, left);
      pumpTranslateWorkers();
      notifyDrainIfIdle(job.sessionId);
    });
  }
}

const interimTranslateLastAt: Record<'mic' | 'sys', number> = { mic: 0, sys: 0 };
const interimTranslateInFlight: Record<'mic' | 'sys', boolean> = { mic: false, sys: false };
const interimTranslateLastText: Record<'mic' | 'sys', string> = { mic: '', sys: '' };
const interimTranslateCount: Record<'mic' | 'sys', number> = { mic: 0, sys: 0 };
const interimTranslateGen: Record<'mic' | 'sys', number> = { mic: 0, sys: 0 };

function resetInterimTranslateState(channel?: 'mic' | 'sys'): void {
  const targets: Array<'mic' | 'sys'> = channel ? [channel] : ['mic', 'sys'];
  for (const ch of targets) {
    interimTranslateLastAt[ch] = 0;
    interimTranslateLastText[ch] = '';
    interimTranslateCount[ch] = 0;
    interimTranslateGen[ch] += 1;
  }
}

function getEffectiveTranslationAiChain(
  state: ReturnType<typeof useAppStore.getState>,
  isDesktop: boolean,
) {
  const baseChain = getEffectiveAiChain(state, isDesktop).filter(
    (entry) => entry.baseId !== 'claude-code-mcp',
  );
  const dedicatedKey = state.settings.translationAiProviderKey?.trim();
  if (!dedicatedKey) return baseChain;
  const dedicated = resolveAiProvider(state, dedicatedKey);
  if (
    !dedicated ||
    dedicated.baseId === 'claude-code-mcp' ||
    !isAiEntryFailoverEligible(dedicated, isDesktop)
  ) {
    return baseChain;
  }
  return [dedicated, ...baseChain.filter((e) => e.key !== dedicated.key)];
}

function maybeTriggerSpeculativeInterimTranslation(
  channel: 'mic' | 'sys',
  text: string,
  sessionId: string,
  lifecycleGen: number,
): void {
  const trimmed = text.trim();
  // 精准控频：满 22 字、较上次预览新增 >=14 字、1800ms 节流、单句最多 2 次预览，减少 ~70% 非必要 LLM 调用
  if (trimmed.length < 22 || interimTranslateCount[channel] >= 2) return;
  const prevLen = interimTranslateLastText[channel].length;
  if (prevLen > 0 && trimmed.length - prevLen < 14) return;
  if (interimTranslateInFlight[channel]) return;
  const now = Date.now();
  if (now - interimTranslateLastAt[channel] < 1800) return;

  const state = useAppStore.getState();
  const bridge = getPlatformBridge();
  const caps = evaluateStoreCapabilities(state, bridge.isDesktop);
  if (!state.settings.liveTranslateEnabled || !caps.aiReady) return;
  const session = state.sessions.find((s) => s.id === sessionId);
  const sourceLanguage = session?.sourceLanguage ?? state.settings.sourceLanguage;
  const targetLanguage = session?.targetLanguage ?? state.settings.targetLanguage;
  if (
    shouldSkipTranslation({
      text: trimmed,
      targetLanguage,
      sourceLanguage,
    })
  ) {
    return;
  }

  const aiChain = getEffectiveTranslationAiChain(state, bridge.isDesktop);
  const primary = aiChain[0];
  if (!primary) return;

  const snapInterimGen = interimTranslateGen[channel];
  interimTranslateInFlight[channel] = true;
  interimTranslateLastAt[channel] = now;
  interimTranslateLastText[channel] = trimmed;
  interimTranslateCount[channel] += 1;
  const glossaryEntries = resolveActiveGlossaryEntries({
    glossaryGroups: state.settings.glossaryGroups,
  });
  const effectiveModel = primary.config.translationModel?.trim() || primary.config.model;
  const effectiveConfig =
    effectiveModel === primary.config.model
      ? primary.config
      : { ...primary.config, model: effectiveModel };

  void translateTextWithAi(
    {
      providerId: primary.baseId,
      config: effectiveConfig,
      bridge,
      allowThinking: Boolean(primary.config.translationThinkingEnabled),
    },
    trimmed,
    sourceLanguage,
    targetLanguage,
    undefined,
    glossaryEntries,
  )
    .then((preview) => {
      if (
        lifecycleGen !== recordingLifecycleGen ||
        currentRecordingSessionId !== sessionId ||
        interimTranslateGen[channel] !== snapInterimGen
      ) {
        return;
      }
      const cur = useRuntimeStore.getState().interimSegments[channel];
      const prefixAnchor = trimmed.slice(0, Math.min(12, trimmed.length));
      if (cur && preview.trim() && cur.text.trim().startsWith(prefixAnchor)) {
        useRuntimeStore.getState().setInterimSegment(channel, {
          ...cur,
          translation: preview.trim(),
          updatedAt: Date.now(),
        });
      }
    })
    .catch(() => {
      // 预览翻译失败不影响定稿翻译
    })
    .finally(() => {
      interimTranslateInFlight[channel] = false;
    });
}

async function processTranslateJob(job: TranslateJob): Promise<void> {
  const state = useAppStore.getState();
  const bridge = getPlatformBridge();
  const caps = evaluateStoreCapabilities(state, bridge.isDesktop);
  const aiChain = getEffectiveTranslationAiChain(state, bridge.isDesktop);
  const expectedText = job.text.trim();
  const segKey = `${job.sessionId}:${job.segmentId}`;
  const isJobStillValid = (): boolean => {
    const latestSession = useAppStore.getState().sessions.find((s) => s.id === job.sessionId);
    const latestSeg = latestSession?.segments.find((s) => s.id === job.segmentId);
    if (!latestSeg) return false;
    if (latestSeg.userEdited === true && !job.allowUserEdited) return false;
    return latestSeg.text.trim() === expectedText;
  };
  const hasNewerQueued = (): boolean =>
    translateCoalesceJobs.has(segKey) ||
    translateQueue.some(
      (item) => item.sessionId === job.sessionId && item.segmentId === job.segmentId,
    );

  if (!isJobStillValid()) {
    if (!hasNewerQueued()) {
      useAppStore.getState().clearSegmentPendingTranslation(job.sessionId, job.segmentId);
    }
    return;
  }

  if ((!state.settings.liveTranslateEnabled && !job.force) || !caps.aiReady || aiChain.length === 0) {
    useAppStore.getState().clearSegmentPendingTranslation(job.sessionId, job.segmentId);
    return;
  }

  try {
    const jobSession = state.sessions.find((s) => s.id === job.sessionId);
    const sourceLanguage = jobSession?.sourceLanguage ?? state.settings.sourceLanguage;
    const targetLanguage = jobSession?.targetLanguage ?? state.settings.targetLanguage;
    const recent =
      jobSession?.segments
        .filter((s) => s.id !== job.segmentId && s.startMs < job.startMs)
        .slice(-4)
        .map((s) => ({ text: s.text, translation: s.translation })) ?? [];
    const glossaryEntries = resolveActiveGlossaryEntries({
      glossaryGroups: state.settings.glossaryGroups,
    });

    const { result: translation } = await executeFailoverChain({
      items: aiChain,
      getLabel: (item) => item.name,
      isCancelled: () => !isJobStillValid(),
      cooldownScope: 'ai-live-translate',
      getCooldownKey: (item) => `${item.key}:${item.config.translationModel?.trim() || item.config.model}`,
      run: (item) => {
        const effectiveModel = item.config.translationModel?.trim() || item.config.model;
        const effectiveConfig =
          effectiveModel === item.config.model
            ? item.config
            : { ...item.config, model: effectiveModel };
        return translateTextStreamWithAi(
          {
            providerId: item.baseId,
            config: effectiveConfig,
            bridge,
            allowThinking: Boolean(item.config.translationThinkingEnabled),
            timeoutMs: 18_000,
          },
          job.text,
          sourceLanguage,
          targetLanguage,
          recent,
          glossaryEntries,
          (partial) => {
            if (!isJobStillValid()) return;
            const trimmedPartial = partial.trim();
            if (!trimmedPartial) return;
            // 同语种回显保护：流式阶段若输出与原文一致或仅为原文前缀，不提前写入草稿防止闪烁多余译文框
            if (trimmedPartial === expectedText || expectedText.startsWith(trimmedPartial)) {
              return;
            }
            // 流式翻译草稿先写入高频 runtime-store，定稿再一次性写入 segments，彻底消除 50Hz 复制长会话数组
            useRuntimeStore
              .getState()
              .setStreamingTranslation(job.sessionId, job.segmentId, partial);
          },
        );
      },
      onFailover: (from, to) => {
        useRuntimeStore
          .getState()
          .setPipelineStatus(`实时翻译 ${from} 失败，已切换 Fallback：${to}`);
      },
    });
    useRuntimeStore.getState().clearStreamingTranslation(job.sessionId, job.segmentId);
    if (!isJobStillValid()) {
      if (!hasNewerQueued()) {
        useAppStore.getState().clearSegmentPendingTranslation(job.sessionId, job.segmentId);
      }
      return;
    }
    const trimmedTranslation = translation?.trim() ?? '';
    if (trimmedTranslation && trimmedTranslation !== expectedText) {
      lastTranslatedSourceBySeg.set(segKey, expectedText);
      useAppStore
        .getState()
        .updateSegmentTranslation(job.sessionId, job.segmentId, trimmedTranslation);
      schedulePersistSession(job.sessionId);
    } else {
      useAppStore
        .getState()
        .clearSegmentPendingTranslation(job.sessionId, job.segmentId, {
          clearTranslation: true,
        });
    }
  } catch (err) {
    useRuntimeStore.getState().clearStreamingTranslation(job.sessionId, job.segmentId);
    if (isJobStillValid() || !hasNewerQueued()) {
      useAppStore.getState().clearSegmentPendingTranslation(job.sessionId, job.segmentId);
    }
    useRuntimeStore
      .getState()
      .setPipelineStatus(
        null,
        `实时翻译失败：${err instanceof Error ? err.message : String(err)}`,
      );
  }
}

/**
 * 用户手动编辑某条字幕原文后（录音中或录后均支持），立即重新触发流式翻译并落盘。
 * 返回 true 表示已入队重新翻译，false 表示无需或无法翻译（如同语种已自动清译文，或未配置翻译模型）。
 */
export function retranslateEditedSegment(
  sessionId: string,
  segmentId: string,
  options?: { hadPreviousTranslation?: boolean },
): boolean {
  const state = useAppStore.getState();
  const bridge = getPlatformBridge();
  const session = state.sessions.find((s) => s.id === sessionId);
  const seg = session?.segments.find((s) => s.id === segmentId);
  const trimmed = seg?.text.trim() ?? '';
  if (!seg || !trimmed) return false;

  const shouldTranslate =
    state.settings.liveTranslateEnabled || Boolean(options?.hadPreviousTranslation);
  if (!shouldTranslate) return false;

  const caps = evaluateStoreCapabilities(state, bridge.isDesktop);
  const aiChain = getEffectiveTranslationAiChain(state, bridge.isDesktop);
  if (!caps.aiReady || aiChain.length === 0) return false;

  const segKey = `${sessionId}:${segmentId}`;
  const prevTimer = translateCoalesceTimers.get(segKey);
  if (prevTimer) {
    clearTimeout(prevTimer);
    translateCoalesceTimers.delete(segKey);
    translateCoalesceJobs.delete(segKey);
  }
  lastTranslatedSourceBySeg.delete(segKey);

  const sourceLanguage = session?.sourceLanguage ?? state.settings.sourceLanguage;
  const targetLanguage = session?.targetLanguage ?? state.settings.targetLanguage;
  if (
    shouldSkipTranslation({
      text: trimmed,
      targetLanguage,
      sourceLanguage,
    })
  ) {
    useAppStore
      .getState()
      .clearSegmentPendingTranslation(sessionId, segmentId, { clearTranslation: true });
    schedulePersistSession(sessionId);
    return false;
  }

  useAppStore.getState().setSegmentPendingTranslation(sessionId, segmentId, true);
  pushTranslateJobImmediate({
    sessionId,
    segmentId,
    text: trimmed,
    startMs: seg.startMs,
    allowUserEdited: true,
    force: true,
  });
  return true;
}

function formatDefaultSessionTitle(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `录音 ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
}

export async function startRecordingSession(): Promise<void> {
  const runtime = useRuntimeStore.getState();
  const store = useAppStore.getState();
  if (runtime.recordingStatus !== 'idle' || startInFlight) return;
  if (runtime.importingAudio) {
    throw new Error('正在导入音频文件，请等待完成后再开始新录音');
  }
  if (runtime.retranscribingSessionId) {
    throw new Error('正在重新转写，请等待完成后再开始新录音');
  }
  startInFlight = true;
  recordingLifecycleGen += 1;
  const myGen = recordingLifecycleGen;

  const bridge = getPlatformBridge();
  const createdAt = Date.now();
  const sessionId = `rec-${createdAt}`;
  const nowTitle = formatDefaultSessionTitle(createdAt);

  const newSession: RecordingSession = {
    id: sessionId,
    title: nowTitle,
    createdAt,
    durationMs: 0,
    sourceLanguage: store.settings.sourceLanguage,
    targetLanguage: store.settings.targetLanguage,
    sampleRate: 16000,
    channels: 2,
    hasSystemAudio: store.settings.captureSystemAudio,
    hasMicAudio: store.settings.captureMicAudio,
    segments: [],
    speakerNames: {
      me: '我方 (麦克风)',
      remote: '对方 (系统音)',
    },
  };

  currentRecordingSessionId = sessionId;
  stopRequestedDuringStart = false;
  pendingStartStopPromise = null;
  resolvePendingStartStop = null;
  limitWarningShown = false;
  autoStopTriggered = false;
  resetInterimTranslateState();
  resetFailoverCooldowns();
  useRuntimeStore.getState().clearAllInterimSegments();
  // 新录音开始时清理上一场残留的抓屏分析卡片与提示，防止展开悬浮窗时露出旧录音截图
  runtime.dismissScreenAssistant();
  runtime.setScreenToast(null);
  store.upsertSession(newSession);
  store.setActiveSessionId(sessionId);
  runtime.setRecordingSessionId(sessionId);
  runtime.setRecordingDurationMs(0);
  runtime.setAudioLevels(0, 0);
  runtime.setPipelineStatus('正在请求音频采集权限与初始化硬件…', null);
  runtime.setRecordingStatus('starting');

  try {
    if (store.settings.showFloatingPill) {
      runtime.setOverlayExpanded(false);
      await bridge.setOverlayVisible(
        true,
        false,
        computeVisionOverlayHeight(false, false, false),
      );
    }

    await bridge.saveSessionData(sessionId, JSON.stringify(newSession));

    const caps = evaluateStoreCapabilities(store, bridge.isDesktop);
    const sttChain = getEffectiveSttChain(store, bridge.isDesktop);
    const primaryStt = sttChain[0];
    logInfo('recording', 'Starting recording session', {
      event: 'recording.start',
      sessionId,
      data: {
        captureMic: store.settings.captureMicAudio,
        captureSystem: store.settings.captureSystemAudio,
        sourceLanguage: store.settings.sourceLanguage,
        targetLanguage: store.settings.targetLanguage,
        liveTranslate: store.settings.liveTranslateEnabled,
        sttChain: sttChain.map((item) => item.key),
      },
    });

    // 桌面端录音期间高频轻量轮询 MCP 写入的实时翻译队列与回写总结（350ms 极速刷新悬浮窗）
    if (bridge.isDesktop) {
      mcpPollTimer = setInterval(() => {
        void pollMcpQueueOnce(sessionId);
      }, 350);
    }

    const isAzurePrimary = Boolean(
      primaryStt && (primaryStt.baseId === 'azure-china' || primaryStt.baseId === 'azure-global'),
    );
    const isLocalWhisperPrimary = Boolean(
      bridge.isDesktop && primaryStt && primaryStt.baseId === 'local-whisper',
    );
    const isQwenAsrPrimary = Boolean(
      primaryStt &&
        (primaryStt.baseId === 'qwen3-asr' ||
          (primaryStt.baseId === 'custom-api' &&
            (/^wss?:\/\//i.test(primaryStt.config.endpoint.trim()) ||
              /qwen.*asr/i.test(primaryStt.config.model)))),
    );
    const shouldUseStreamingStt =
      store.settings.liveSttEnabled &&
      caps.sttReady &&
      (isAzurePrimary || isLocalWhisperPrimary || isQwenAsrPrimary) &&
      (store.settings.liveStreamingSttEnabled ?? true);
    const shouldEnableAudioRefinementPcm = hasAudioMultimodalRefiner(store, bridge.isDesktop);

    const initialEchoGateEnabled =
      bridge.isDesktop && store.settings.captureMicAudio && store.settings.captureSystemAudio;
    let latestEchoGateEnabled = initialEchoGateEnabled;
    let streamFailNotice: string | null = null;
    let pcmRingBufferClearedOnToggle = false;

    await bridge.startCapture({
      sessionId,
      captureMic: store.settings.captureMicAudio,
      captureSystem: store.settings.captureSystemAudio,
      echoGateEnabled: initialEchoGateEnabled,
      streamPcmEnabled: shouldUseStreamingStt || shouldEnableAudioRefinementPcm,
      onEchoGateChange: (enabled) => {
        if (myGen !== recordingLifecycleGen) return;
        latestEchoGateEnabled = enabled;
        activeSttStream?.setEchoGateEnabled(enabled);
      },
      onLevels: (mic, sys, durationMs) => {
        if (myGen !== recordingLifecycleGen) return;
        const rt = useRuntimeStore.getState();
        rt.setAudioLevels(mic, sys);
        rt.setRecordingDurationMs(durationMs);

        const decision = evaluateRecordingLimit(durationMs, {
          warningShown: limitWarningShown,
        });
        if (decision === 'warn') {
          limitWarningShown = true;
          rt.setPipelineStatus(RECORDING_LIMIT_APPROACHING_MSG);
        }
      },
      onPcmFrame: (frame) => {
        if (myGen !== recordingLifecycleGen) return;
        activeSttStream?.pushPcm(frame.micSamples, frame.sysSamples, frame.timestampMs);
        if (shouldEnableAudioRefinementPcm) {
          const liveAudioRefEnabled =
            useAppStore.getState().settings.liveRefinementAudioEnabled ?? true;
          if (liveAudioRefEnabled) {
            pcmRingBufferClearedOnToggle = false;
            pushRefinementPcmFrame(sessionId, frame.micSamples, frame.sysSamples, frame.timestampMs);
          } else if (!pcmRingBufferClearedOnToggle) {
            pcmRingBufferClearedOnToggle = true;
            clearRefinementPcmBuffer(sessionId);
          }
        }
      },
      onChunk: (chunk) => {
        const ch = chunk.channel === 'sys' ? 'sys' : chunk.channel === 'mic' ? 'mic' : null;
        const latestSettings = useAppStore.getState().settings;
        if (
          myGen === recordingLifecycleGen &&
          ch &&
          latestSettings.liveSttEnabled &&
          activeSttStream?.isTrackActive(ch)
        ) {
          return;
        }
        enqueueAudioChunk(chunk);
      },
      onStatus: (msg) => {
        if (myGen !== recordingLifecycleGen) return;
        useRuntimeStore.getState().setPipelineStatus(msg);
      },
      onError: (msg) => {
        if (myGen !== recordingLifecycleGen) return;
        useRuntimeStore.getState().setPipelineStatus(null, msg);
      },
      onFatalPressure: (msg) => {
        if (myGen !== recordingLifecycleGen || autoStopTriggered) return;
        autoStopTriggered = true;
        useRuntimeStore.getState().setPipelineStatus(null, msg);
        void stopRecordingSession({ reason: 'memory-limit', fatalMessage: msg }).catch(() => {});
      },
    });

    if (shouldUseStreamingStt && primaryStt && !stopRequestedDuringStart) {
      runtime.setPipelineStatus(
        isLocalWhisperPrimary
          ? '正在初始化本地 Whisper 流式 STT…'
          : isQwenAsrPrimary
            ? '正在连接 Qwen-ASR 流式通道…'
            : '正在连接 Azure 流式 STT 通道…',
        null,
      );
      const streamCallbacks = {
        onInterim: (channel: 'mic' | 'sys', text: string) => {
          if (myGen !== recordingLifecycleGen) return;
          const rt = useRuntimeStore.getState();
          const curState = useAppStore.getState();
          const curSettings = curState.settings;
          const curSession = curState.sessions.find((s) => s.id === sessionId);
          const sessionSourceLang = curSession?.sourceLanguage ?? curSettings.sourceLanguage;
          const displayInterim =
            (curSettings.filterFillerWords ?? true)
              ? filterSttFillerWords(text, { language: sessionSourceLang })
              : text.trim();
          if (!curSettings.liveSttEnabled || !displayInterim) {
            rt.setInterimSegment(channel, null);
            return;
          }
          const speakerId = channel === 'mic' ? 'me' : 'remote';
          const speakerLabel =
            channel === 'mic'
              ? (curSession?.speakerNames.me ?? '我方 (麦克风)')
              : (curSession?.speakerNames.remote ?? '对方 (系统音)');
          const prevInterim = rt.interimSegments[channel];
          rt.setInterimSegment(channel, {
            channel,
            speakerId,
            speakerLabel,
            speakerRole: channel === 'mic' ? 'me' : 'remote',
            startMs: rt.recordingDurationMs,
            text: displayInterim,
            translation: prevInterim?.translation,
            updatedAt: Date.now(),
          });
          maybeTriggerSpeculativeInterimTranslation(channel, displayInterim, sessionId, myGen);
        },
        onFinal: (
          channel: 'mic' | 'sys',
          text: string,
          startMs: number,
          endMs: number,
          _cloudSpeakerId?: string,
          detectedLanguage?: SupportedLanguageCode,
        ) => {
          if (myGen === recordingLifecycleGen) {
            resetInterimTranslateState(channel);
            useRuntimeStore.getState().setInterimSegment(channel, null);
          }
          const curState = useAppStore.getState();
          const curCaps = evaluateStoreCapabilities(curState, bridge.isDesktop);
          if (!curState.settings.liveSttEnabled) return;

          const curSession = curState.sessions.find((s) => s.id === sessionId);
          const sessionSourceLang = curSession?.sourceLanguage ?? curState.settings.sourceLanguage;
          const sessionTargetLang = curSession?.targetLanguage ?? curState.settings.targetLanguage;

          const cleanedText =
            (curState.settings.filterFillerWords ?? true)
              ? filterSttFillerWords(text, {
                  language: sessionSourceLang,
                  detectedLanguage,
                })
              : text.trim();
          if (!cleanedText) return;

          const role: 'me' | 'remote' = channel === 'sys' ? 'remote' : 'me';
          const speakerId = role === 'remote' ? 'remote' : 'me';
          const speakerLabel =
            role === 'remote'
              ? (curSession?.speakerNames.remote ?? '对方 (系统音)')
              : (curSession?.speakerNames.me ?? '我方 (麦克风)');

          const curAiChain = getEffectiveAiChain(curState, bridge.isDesktop);
          const dedicatedTransKey = curState.settings.translationAiProviderKey?.trim();
          const dedicatedTrans = dedicatedTransKey
            ? resolveAiProvider(curState, dedicatedTransKey)
            : null;
          const hasDedicatedHttpTrans = Boolean(
            dedicatedTrans &&
              dedicatedTrans.baseId !== 'claude-code-mcp' &&
              isAiEntryFailoverEligible(dedicatedTrans, bridge.isDesktop),
          );
          const isMcp = !hasDedicatedHttpTrans && curAiChain[0]?.baseId === 'claude-code-mcp';
          const skipTranslate = shouldSkipTranslation({
            text: cleanedText,
            targetLanguage: sessionTargetLang,
            detectedLanguage,
            sourceLanguage: sessionSourceLang,
          });
          const willTranslate =
            curState.settings.liveTranslateEnabled &&
            curCaps.aiReady &&
            !isMcp &&
            !skipTranslate;
          const clearForMcp =
            curState.settings.liveTranslateEnabled && isMcp && !skipTranslate;
          const segLanguage: SupportedLanguageCode =
            detectedLanguage ??
            detectTextLanguage(cleanedText) ??
            (sessionSourceLang === 'auto' ? sessionTargetLang : sessionSourceLang);

          commitFinalizedSttResult({
            sessionId,
            speakerId,
            speakerLabel,
            role,
            startMs,
            endMs,
            text: cleanedText,
            providerId: `${primaryStt.key}-stream`,
            language: segLanguage,
            willTranslate,
            clearForMcp,
          });
        },
        onStatus: (msg: string) => {
          if (myGen !== recordingLifecycleGen) return;
          useRuntimeStore.getState().setPipelineStatus(msg);
        },
        onFallback: (channel: 'mic' | 'sys', reason: string) => {
          if (myGen !== recordingLifecycleGen) return;
          useRuntimeStore.getState().setInterimSegment(channel, null);
          useRuntimeStore.getState().setPipelineStatus(reason);
        },
      };

      const activeGlossaryEntries = resolveActiveGlossaryEntries({
        glossaryGroups: store.settings.glossaryGroups,
      });
      const activeGlossaryHint = buildGlossarySttHint(activeGlossaryEntries);
      const activeGlossaryPhrases = buildGlossarySttPhrases(activeGlossaryEntries, 80);
      const streamSession: ActiveSttStreamSession = isLocalWhisperPrimary
        ? new LocalWhisperStreamSession({
            model: primaryStt.config.model || 'ggml-base-q5_1',
            language: store.settings.sourceLanguage,
            glossaryHint: activeGlossaryHint || undefined,
            captureMic: store.settings.captureMicAudio,
            captureSystem: store.settings.captureSystemAudio,
            echoGateEnabled: latestEchoGateEnabled,
            bridge,
            callbacks: streamCallbacks,
          })
        : isQwenAsrPrimary
          ? new QwenAsrStreamSession({
              providerId: primaryStt.baseId,
              config: primaryStt.config,
              language: store.settings.sourceLanguage,
              glossaryHint: activeGlossaryHint || undefined,
              captureMic: store.settings.captureMicAudio,
              captureSystem: store.settings.captureSystemAudio,
              echoGateEnabled: latestEchoGateEnabled,
              bridge,
              callbacks: streamCallbacks,
            })
          : new AzureDualStreamSession({
              providerId: primaryStt.baseId === 'azure-global' ? 'azure-global' : 'azure-china',
              config: primaryStt.config,
              language: store.settings.sourceLanguage,
              glossaryPhrases: activeGlossaryPhrases.length > 0 ? activeGlossaryPhrases : undefined,
              captureMic: store.settings.captureMicAudio,
              captureSystem: store.settings.captureSystemAudio,
              echoGateEnabled: latestEchoGateEnabled,
              bridge,
              callbacks: streamCallbacks,
            });

      try {
        await streamSession.start();
        activeSttStream = streamSession;
      } catch (err) {
        await streamSession.stop().catch(() => {});
        activeSttStream = null;
        const streamLabel = isLocalWhisperPrimary
          ? '本地 Whisper'
          : isQwenAsrPrimary
            ? 'Qwen-ASR'
            : 'Azure';
        streamFailNotice = `${streamLabel} 流式初始化失败（${err instanceof Error ? err.message : String(err)}），已切换为切片识别`;
      }
    }

    runtime.setPipelineStatus(
      activeSttStream
        ? isLocalWhisperPrimary
          ? '本地 Whisper 流式字幕已启用'
          : isQwenAsrPrimary
            ? 'Qwen-ASR 流式字幕已连接'
            : 'Azure 流式字幕已连接'
        : streamFailNotice,
      null,
    );
    runtime.setRecordingStatus('recording');
    if (
      bridge.isDesktop &&
      store.settings.showFloatingPill &&
      store.settings.minimizeMainOnRecord !== false &&
      !stopRequestedDuringStart
    ) {
      void bridge.minimizeMainWindow?.().catch(() => {});
    }
    if (stopRequestedDuringStart) {
      stopRequestedDuringStart = false;
      void stopRecordingSession()
        .catch(() => {})
        .finally(() => {
          settlePendingStartStop();
        });
    }
  } catch (err) {
    if (activeSttStream) {
      await activeSttStream.stop().catch(() => {});
      activeSttStream = null;
    }
    useRuntimeStore.getState().clearAllInterimSegments();
    clearMcpPollTimer();
    // 仅清理本次启动失败的 sessionId 队列与精修缓冲，绝不抹杀上一场仍在后台静默收尾的会话任务
    clearSessionQueues(sessionId);
    clearLiveRefinement(sessionId);
    currentRecordingSessionId = null;
    limitWarningShown = false;
    autoStopTriggered = false;
    settlePendingStartStop();
    try {
      useRuntimeStore.getState().setOverlayExpanded(false);
      await bridge.setOverlayVisible(false, false);
    } catch {
      // ignore
    }
    const emptySession = useAppStore.getState().sessions.find((s) => s.id === sessionId);
    if (emptySession && emptySession.segments.length === 0 && emptySession.durationMs === 0) {
      useAppStore.getState().deleteSession(sessionId);
      await bridge.deleteSessionData(sessionId).catch(() => {});
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    logError('recording', `Failed to start recording: ${errMsg}`, {
      event: 'recording.start_failed',
      sessionId,
      data: { error: errMsg },
    });
    useRuntimeStore.getState().setRecordingSessionId(null);
    useRuntimeStore.getState().setRecordingStatus('idle');
    useRuntimeStore.getState().setAudioLevels(0, 0);
    useRuntimeStore.getState().setPipelineStatus(null, `启动录音失败：${errMsg}`);
    throw err;
  } finally {
    startInFlight = false;
  }
}

export async function pauseRecordingSession(): Promise<void> {
  if (stopInFlight || pauseResumeInFlight) return;
  const runtime = useRuntimeStore.getState();
  if (runtime.recordingStatus !== 'recording') return;
  const myGen = recordingLifecycleGen;
  pauseResumeInFlight = true;
  try {
    await getPlatformBridge().pauseCapture();
    if (
      stopInFlight ||
      recordingLifecycleGen !== myGen ||
      useRuntimeStore.getState().recordingStatus !== 'recording'
    ) {
      return;
    }
    activeSttStream?.pause();
    const latestRuntime = useRuntimeStore.getState();
    latestRuntime.setAudioLevels(0, 0);
    latestRuntime.clearAllInterimSegments();
    latestRuntime.setPipelineStatus('录音已暂停，点击「继续录音」可无缝续录到同一文件');
    latestRuntime.setRecordingStatus('paused');
    const activeId = currentRecordingSessionId || latestRuntime.recordingSessionId;
    if (activeId) {
      // 暂停时做非破坏性冲刷（finalClose: false），保留精修状态、毒切片黑名单与 PCM 环形缓冲
      void flushLiveRefinement(activeId, schedulePersistSession, enqueueRefinedRetranslations, {
        finalClose: false,
      }).catch(() => {});
    }
  } finally {
    pauseResumeInFlight = false;
  }
}

export async function resumeRecordingSession(): Promise<void> {
  if (stopInFlight || pauseResumeInFlight) return;
  const runtime = useRuntimeStore.getState();
  if (runtime.recordingStatus !== 'paused') return;
  const myGen = recordingLifecycleGen;
  pauseResumeInFlight = true;
  try {
    await getPlatformBridge().resumeCapture();
    if (
      stopInFlight ||
      recordingLifecycleGen !== myGen ||
      useRuntimeStore.getState().recordingStatus !== 'paused'
    ) {
      return;
    }
    activeSttStream?.resume();
    const latestRuntime = useRuntimeStore.getState();
    latestRuntime.setPipelineStatus(limitWarningShown ? RECORDING_LIMIT_APPROACHING_MSG : null);
    latestRuntime.setRecordingStatus('recording');
  } finally {
    pauseResumeInFlight = false;
  }
}

export async function updateRecordingCaptureChannels(
  captureMic: boolean,
  captureSystem: boolean,
): Promise<string> {
  if (!captureMic && !captureSystem) {
    throw new Error('至少需要开启麦克风或系统音中的一个轨道');
  }
  const runtime = useRuntimeStore.getState();
  if (runtime.recordingStatus === 'starting') {
    throw new Error('正在初始化录音设备，请稍后再切换轨道');
  }
  if (channelSwitchInFlight) {
    throw new Error('正在切换采集轨道，请稍候');
  }
  const store = useAppStore.getState();
  const prevMic = store.settings.captureMicAudio;
  const prevSys = store.settings.captureSystemAudio;
  const modeLabel =
    captureMic && captureSystem ? '双轨采集' : captureMic ? '仅麦克风' : '仅系统音';

  if (prevMic === captureMic && prevSys === captureSystem) {
    return `当前已是${modeLabel}`;
  }

  channelSwitchInFlight = true;
  store.updateSettings({ captureMicAudio: captureMic, captureSystemAudio: captureSystem });

  try {
    if (runtime.recordingStatus === 'recording' || runtime.recordingStatus === 'paused') {
      const bridge = getPlatformBridge();
      try {
        await bridge.updateCaptureChannels?.(captureMic, captureSystem);
        if (!captureMic) runtime.setInterimSegment('mic', null);
        if (!captureSystem) runtime.setInterimSegment('sys', null);
        runtime.setAudioLevels(
          captureMic ? runtime.micLevel : 0,
          captureSystem ? runtime.sysLevel : 0,
        );
        await activeSttStream?.setCaptureChannels?.(captureMic, captureSystem);

        const activeId = currentRecordingSessionId || runtime.recordingSessionId;
        if (activeId) {
          const curSession = useAppStore.getState().sessions.find((s) => s.id === activeId);
          if (curSession) {
            useAppStore.getState().upsertSession({
              ...curSession,
              hasMicAudio: curSession.hasMicAudio || captureMic,
              hasSystemAudio: curSession.hasSystemAudio || captureSystem,
            });
            schedulePersistSession(activeId);
          }
        }
        logInfo('recording', 'Updated live capture channels', {
          event: 'recording.channels_updated',
          sessionId: activeId ?? undefined,
          data: { captureMic, captureSystem },
        });
      } catch (err) {
        // 切换失败（例如用户在浏览器取消系统音频共享弹窗）时诚实回退原设置
        useAppStore
          .getState()
          .updateSettings({ captureMicAudio: prevMic, captureSystemAudio: prevSys });
        throw err;
      }
    }
    return `已切换为${modeLabel}`;
  } finally {
    channelSwitchInFlight = false;
  }
}

export async function stopRecordingSession(options?: {
  reason?: 'user' | 'limit-reached' | 'memory-limit';
  fatalMessage?: string;
  keepOverlay?: boolean;
}): Promise<void> {
  const runtime = useRuntimeStore.getState();
  if (runtime.recordingStatus === 'starting') {
    stopRequestedDuringStart = true;
    runtime.setPipelineStatus('正在等待授权完成后立即停止录音…');
    if (!pendingStartStopPromise) {
      pendingStartStopPromise = new Promise<void>((resolve) => {
        resolvePendingStartStop = resolve;
      });
    }
    await pendingStartStopPromise;
    return;
  }
  if (runtime.recordingStatus === 'idle' || stopInFlight) return;
  stopInFlight = true;
  recordingLifecycleGen += 1;
  if (options?.reason === 'limit-reached') {
    autoStopTriggered = true;
  }

  let stopCaptureError: string | null = null;
  let targetSessionId: string | null = null;
  let streamRef: ActiveSttStreamSession | null = null;
  let captureResult: {
    wavBytes?: Uint8Array;
    wavPath?: string;
    wavSizeBytes?: number;
    durationMs: number;
  } = {
    durationMs: runtime.recordingDurationMs,
  };
  const bridge = getPlatformBridge();

  try {
    targetSessionId =
      currentRecordingSessionId || runtime.recordingSessionId || useAppStore.getState().activeSessionId;

    try {
      captureResult = await bridge.stopCapture();
      logInfo('recording', 'Stopped recording session', {
        event: 'recording.stop',
        sessionId: targetSessionId ?? undefined,
        data: {
          reason: options?.reason ?? 'user',
          durationMs: captureResult.durationMs,
          wavSizeBytes: captureResult.wavSizeBytes,
        },
      });
    } catch (err) {
      stopCaptureError = err instanceof Error ? err.message : String(err);
      logWarn('recording', `Stop capture returned error: ${stopCaptureError}`, {
        event: 'recording.stop_error',
        sessionId: targetSessionId ?? undefined,
        data: { reason: options?.reason ?? 'user', error: stopCaptureError },
      });
    } finally {
      stopRequestedDuringStart = false;
      limitWarningShown = false;
      autoStopTriggered = false;
      runtime.setAudioLevels(0, 0);
      if (bridge.isDesktop && !options?.keepOverlay) {
        try {
          const sa = useRuntimeStore.getState().screenAssistant;
          if (!sa.visible) {
            useRuntimeStore.getState().setOverlayExpanded(false);
            await bridge.setOverlayVisible(false, false);
          }
        } catch {
          // ignore
        }
      }
    }

    // 音频采集停止后第一时间把录音状态切回 idle，并立即写入音频时长与 WAV 路径，
    // 尾句 STT 冲刷、慢轨精修与重译转入后台异步收尾，界面不再长时间卡在「停止录音」态。
    streamRef = activeSttStream;
    activeSttStream = null;
    clearMcpPollTimer();
    useRuntimeStore.getState().clearAllInterimSegments();

    if (targetSessionId) {
      const latestSession = useAppStore.getState().sessions.find((s) => s.id === targetSessionId);
      if (latestSession) {
        const updated: RecordingSession = {
          ...latestSession,
          durationMs: Math.max(captureResult.durationMs, latestSession.durationMs),
          wavPath: captureResult.wavPath ?? latestSession.wavPath,
          wavSizeBytes:
            captureResult.wavSizeBytes ??
            captureResult.wavBytes?.byteLength ??
            latestSession.wavSizeBytes,
        };
        useAppStore.getState().upsertSession(updated);
        // 停录第一时间立即落盘 wavPath / wavSizeBytes / durationMs，避免 1.2s 内关闭标签页丢失元数据触发孤儿全量复制
        void flushPersistSession(targetSessionId).catch(() => {});
      }
    }

    if (stopCaptureError) {
      runtime.setPipelineStatus(null, `音频封装保存出现异常（已尽量保留转写数据）：${stopCaptureError}`);
    } else if (options?.reason === 'memory-limit' || options?.reason === 'limit-reached') {
      runtime.setPipelineStatus(
        null,
        options.fatalMessage || RECORDING_DEVICE_LIMIT_MSG,
      );
    } else {
      runtime.setPipelineStatus(null);
    }
  } finally {
    currentRecordingSessionId = null;
    runtime.setRecordingSessionId(null);
    runtime.setRecordingStatus('idle');
    stopInFlight = false;
  }

  // 后台异步收尾：不阻塞按钮立刻切回「开始录音」，也不弹跳顶部横幅
  if (targetSessionId || streamRef) {
    const sid = targetSessionId;
    const prevTask = sid ? finalizingPromises.get(sid) : undefined;
    let task!: Promise<void>;
    task = (async () => {
      if (prevTask) {
        await prevTask.catch(() => {});
      }
      if (sid) {
        useRuntimeStore.getState().addFinalizingSession(sid);
      }
      try {
        if (streamRef) {
          await streamRef.stop().catch(() => {});
          if (useRuntimeStore.getState().recordingStatus === 'idle') {
            useRuntimeStore.getState().clearAllInterimSegments();
          }
        }
        if (bridge.isDesktop && sid) {
          await pollMcpQueueOnce(sid);
        }
        if (sid) {
          await waitForSessionQueueDrain(sid, 30000);
          await flushLiveRefinement(sid, schedulePersistSession, enqueueRefinedRetranslations, {
            finalClose: true,
          }).catch(() => {});
          clearLiveRefinement(sid);
          await waitForSessionQueueDrain(sid, 15000);
          useRuntimeStore.getState().clearSessionStreamingTranslations(sid);
          await flushPersistSession(sid);
        }
      } finally {
        if (sid) {
          if (finalizingPromises.get(sid) === task) {
            finalizingPromises.delete(sid);
          }
          useRuntimeStore.getState().removeFinalizingSession(sid);
        }
      }
    })();
    if (sid) {
      finalizingPromises.set(sid, task);
    }
    void task.catch(() => {});
  }
}

async function processAudioChunk(chunk: PlatformAudioChunkEvent): Promise<void> {
  const state = useAppStore.getState();
  const bridge = getPlatformBridge();
  const caps = evaluateStoreCapabilities(state, bridge.isDesktop);
  const sttChain = getEffectiveSttChain(state, bridge.isDesktop);
  const aiChain = getEffectiveAiChain(state, bridge.isDesktop);

  let mono: Float32Array;
  let role: 'me' | 'remote' | 'unknown';
  if (chunk.channel === 'mic') {
    mono = chunk.micSamples;
    role = 'me';
  } else if (chunk.channel === 'sys') {
    mono = chunk.sysSamples;
    role = 'remote';
  } else {
    mono = mergeChannelsToMono(chunk.micSamples, chunk.sysSamples);
    role = inferSpeakerRole(chunk.micSamples, chunk.sysSamples);
  }
  if (mono.length === 0 || computeRms(mono) < 0.002) {
    return;
  }

  const wav16k = encodeMono16kWav(mono, chunk.sampleRate);
  const session = state.sessions.find((s) => s.id === chunk.sessionId);
  const sourceLanguage = session?.sourceLanguage ?? state.settings.sourceLanguage;
  const targetLanguage = session?.targetLanguage ?? state.settings.targetLanguage;

  const speakerId = role === 'remote' ? 'remote' : 'me';
  const defaultLabel = role === 'remote' ? '对方 (系统音)' : '我方 (麦克风)';
  const speakerLabel = session?.speakerNames[speakerId] ?? defaultLabel;

  // 路径 1：用户开启了实时 STT 字幕且 STT 就绪（原文立刻上屏，翻译推入独立并发队列，不阻塞后续 STT）
  if (state.settings.liveSttEnabled && caps.sttReady && sttChain.length > 0) {
    try {
      const glossaryHint = buildGlossarySttHint(
        resolveActiveGlossaryEntries({
          glossaryGroups: state.settings.glossaryGroups,
        }),
      );
      const { result: res, used: usedStt } = await executeFailoverChain({
        items: sttChain,
        getLabel: (item) => item.name,
        cooldownScope: 'stt-live',
        getCooldownKey: (item) => item.key,
        run: (item) =>
          transcribeAudioChunk(
            {
              providerId: item.baseId,
              config: item.config,
              language: sourceLanguage,
              wav16kMono: wav16k,
              glossaryHint: glossaryHint || undefined,
            },
            bridge,
          ),
        onFailover: (from, to) => {
          useRuntimeStore.getState().setPipelineStatus(`STT ${from} 失败，已切换 Fallback：${to}`, null);
        },
      });
      const rtAfterStt = useRuntimeStore.getState();
      if (rtAfterStt.pipelineError) {
        rtAfterStt.setPipelineStatus(rtAfterStt.pipelineMessage, null);
      }
      if (!res.text) return;
      const cleanedText =
        (state.settings.filterFillerWords ?? true)
          ? filterSttFillerWords(res.text, {
              language: sourceLanguage,
              detectedLanguage: res.detectedLanguage,
            })
          : res.text.trim();
      if (!cleanedText) return;

      const effectiveSpeakerId = speakerId;
      const effectiveLabel = speakerLabel;

      const dedicatedTransKey = state.settings.translationAiProviderKey?.trim();
      const dedicatedTrans = dedicatedTransKey ? resolveAiProvider(state, dedicatedTransKey) : null;
      const hasDedicatedHttpTrans = Boolean(
        dedicatedTrans &&
          dedicatedTrans.baseId !== 'claude-code-mcp' &&
          isAiEntryFailoverEligible(dedicatedTrans, bridge.isDesktop),
      );
      const isMcp = !hasDedicatedHttpTrans && aiChain[0]?.baseId === 'claude-code-mcp';
      const skipTranslate = shouldSkipTranslation({
        text: cleanedText,
        targetLanguage,
        detectedLanguage: res.detectedLanguage,
        sourceLanguage,
      });
      const willTranslate =
        state.settings.liveTranslateEnabled &&
        caps.aiReady &&
        !isMcp &&
        !skipTranslate;
      const clearForMcp =
        state.settings.liveTranslateEnabled && isMcp && !skipTranslate;
      const segLanguage: SupportedLanguageCode =
        res.detectedLanguage ??
        detectTextLanguage(cleanedText) ??
        (sourceLanguage === 'auto' ? targetLanguage : sourceLanguage);

      commitFinalizedSttResult({
        sessionId: chunk.sessionId,
        speakerId: effectiveSpeakerId,
        speakerLabel: effectiveLabel,
        role,
        startMs: chunk.startMs,
        endMs: chunk.endMs,
        text: cleanedText,
        providerId: usedStt.key,
        language: segLanguage,
        willTranslate,
        clearForMcp,
      });
    } catch (err) {
      useRuntimeStore
        .getState()
        .setPipelineStatus(
          null,
          `实时 STT 识别失败：${err instanceof Error ? err.message : String(err)}`,
        );
    }
    return;
  }

  // 路径 2：未配 STT，但配置了支持音频多模态的 Model 且开启了实时翻译 -> 直传音频切片实时翻译
  const multimodalChain = aiChain.filter((item) => item.aiMultimodal);
  if (state.settings.liveTranslateEnabled && caps.aiReady && multimodalChain.length > 0) {
    try {
      const { result: directRes, used: usedAi } = await executeFailoverChain({
        items: multimodalChain,
        getLabel: (item) => item.name,
        cooldownScope: 'ai-live-audio',
        getCooldownKey: (item) => `${item.key}:${item.config.model}`,
        run: (item) =>
          translateAudioDirectWithAi(
            {
              providerId: item.baseId,
              config: item.config,
              bridge,
              timeoutMs: 20_000,
            },
            wav16k,
            sourceLanguage,
            targetLanguage,
          ),
        onFailover: (from, to) => {
          useRuntimeStore
            .getState()
            .setPipelineStatus(`音频直传 Model ${from} 失败，已切换 Fallback：${to}`, null);
        },
      });
      const { originalText: rawOriginalText, translation } = directRes;
      const rtAfterDirect = useRuntimeStore.getState();
      if (rtAfterDirect.pipelineError) {
        rtAfterDirect.setPipelineStatus(rtAfterDirect.pipelineMessage, null);
      }
      const rawTrimmed = rawOriginalText?.trim() ?? '';
      const originalText =
        rawTrimmed && (state.settings.filterFillerWords ?? true)
          ? filterSttFillerWords(rawTrimmed, { language: sourceLanguage })
          : rawTrimmed;
      // 若原文非空但被语气词过滤清空（纯语气词切片），直接丢弃避免写入虚假占位文本
      if (rawTrimmed && !originalText) return;
      if (!originalText && !translation) return;

      const skipDirectTranslate =
        originalText
          ? shouldSkipTranslation({
              text: originalText,
              targetLanguage,
              sourceLanguage,
            })
          : false;
      const directSegLang: SupportedLanguageCode =
        (originalText ? detectTextLanguage(originalText) : null) ??
        (sourceLanguage === 'auto' ? targetLanguage : sourceLanguage);

      const seg: TranscriptSegment = {
        id: `seg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        speakerId,
        speakerLabel,
        speakerRole: role,
        startMs: chunk.startMs,
        endMs: chunk.endMs,
        text: originalText || '（音频直传识别）',
        translation: skipDirectTranslate ? undefined : translation,
        language: directSegLang,
        provider: `${usedAi.key}-audio`,
      };
      useAppStore.getState().appendSegment(chunk.sessionId, seg);
      schedulePersistSession(chunk.sessionId);
    } catch (err) {
      useRuntimeStore
        .getState()
        .setPipelineStatus(
          null,
          `音频直传实时翻译失败：${err instanceof Error ? err.message : String(err)}`,
        );
    }
  }
}


