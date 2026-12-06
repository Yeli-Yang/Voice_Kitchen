import { useAppStore, evaluateStoreCapabilities } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import { detectTextLanguage, shouldSkipTranslation } from '../config/languages';
import { executeFailoverChain } from './failover';
import { getEffectiveAiChain, getEffectiveSttChain } from './provider-registry';
import {
  DualChannelVadSegmenter,
  VAD_FRAME_MS,
  VAD_FRAME_SAMPLES,
  type VadEmittedChunk,
} from './audio/vad-segmenter';
import {
  computeRms,
  encodeMono16kWav,
  inferSpeakerRole,
  mergeChannelsToMono,
} from './audio/wav-encoder';
import { getPlatformBridge } from './platform';
import type { PlatformAudioChunkEvent } from './platform/platform-bridge';
import { transcribeAudioChunk } from './stt';
import { AzureDualStreamSession } from './stt/azure-stream';
import {
  LocalWhisperStreamSession,
  type ActiveSttStreamSession,
} from './stt/local-whisper-stream';
import {
  OfflineVoiceprintClusterer,
  clusterVoiceprintsBatch,
} from './audio/voiceprint-clusterer';
import { translateAudioDirectWithAi, translateTextWithAi } from './ai/ai-client';
import { extractTitleFromSummary } from './summary-controller';
import type { RecordingSession, SupportedLanguageCode, TranscriptSegment } from '../types/domain';

export const MAX_RECORDING_DURATION_MS = 2 * 60 * 60 * 1000;
export const RECORDING_LIMIT_WARNING_MS = 115 * 60 * 1000;
export const RECORDING_LIMIT_APPROACHING_MSG =
  '录音即将达到 2 小时单次上限（剩余不足 5 分钟），届时将自动停止并保存';
export const RECORDING_LIMIT_REACHED_MSG =
  '已达到单次录音 2 小时上限，系统已自动停止录音并保存当前音频与字幕';

export type RecordingLimitDecision = 'none' | 'warn' | 'stop';

export function evaluateRecordingLimit(
  durationMs: number,
  flags: { warningShown: boolean; autoStopTriggered: boolean },
): RecordingLimitDecision {
  if (durationMs >= MAX_RECORDING_DURATION_MS) {
    return flags.autoStopTriggered ? 'none' : 'stop';
  }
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
}

let mcpPollTimer: ReturnType<typeof setInterval> | null = null;
let mcpPollInFlight = false;
let startInFlight = false;
let stopInFlight = false;
let stopRequestedDuringStart = false;
let limitWarningShown = false;
let autoStopTriggered = false;
let currentRecordingSessionId: string | null = null;
let activeSttStream: ActiveSttStreamSession | null = null;
const remoteVoiceprintClusterer = new OfflineVoiceprintClusterer({
  similarityThreshold: 0.78,
  maxSpeakers: 6,
  labelPrefix: '对方',
});
const cloudSpeakerMap = new Map<string, { speakerId: string; speakerLabel: string }>();

const SYS_RING_MAX_SAMPLES = 16000 * 16;
let sysStreamingRing = new Float32Array(0);
let sysStreamingRingEndMs = 0;

function resetSpeakerTracking(): void {
  remoteVoiceprintClusterer.reset();
  cloudSpeakerMap.clear();
  sysStreamingRing = new Float32Array(0);
  sysStreamingRingEndMs = 0;
}

function appendSysRingSamples(samples: Float32Array, timestampMs: number): void {
  if (samples.length === 0) return;
  sysStreamingRingEndMs = Math.max(sysStreamingRingEndMs, timestampMs);
  if (samples.length >= SYS_RING_MAX_SAMPLES) {
    sysStreamingRing = samples.slice(samples.length - SYS_RING_MAX_SAMPLES);
    return;
  }
  const combinedLen = sysStreamingRing.length + samples.length;
  if (combinedLen <= SYS_RING_MAX_SAMPLES) {
    const next = new Float32Array(combinedLen);
    next.set(sysStreamingRing, 0);
    next.set(samples, sysStreamingRing.length);
    sysStreamingRing = next;
  } else {
    const overflow = combinedLen - SYS_RING_MAX_SAMPLES;
    const next = new Float32Array(SYS_RING_MAX_SAMPLES);
    next.set(sysStreamingRing.subarray(overflow), 0);
    next.set(samples, sysStreamingRing.length - overflow);
    sysStreamingRing = next;
  }
}

function sliceRecentSysRing(durationMs: number): Float32Array {
  if (sysStreamingRing.length === 0) return sysStreamingRing;
  const wantSamples = Math.min(
    sysStreamingRing.length,
    Math.max(16000, Math.round((Math.max(1000, durationMs) / 1000) * 16000)),
  );
  return sysStreamingRing.subarray(sysStreamingRing.length - wantSamples);
}

function resolveRemoteSpeakerIdentity(params: {
  sessionId: string;
  cloudSpeakerId?: string;
  samples16k?: Float32Array;
  startMs: number;
  endMs: number;
  useVoiceprint: boolean;
}): { speakerId: string; speakerLabel: string } {
  const session = useAppStore.getState().sessions.find((s) => s.id === params.sessionId);
  if (params.cloudSpeakerId) {
    let mapped = cloudSpeakerMap.get(params.cloudSpeakerId);
    if (!mapped) {
      const idx = cloudSpeakerMap.size + 1;
      mapped = { speakerId: `remote-${idx}`, speakerLabel: `对方 ${idx}` };
      cloudSpeakerMap.set(params.cloudSpeakerId, mapped);
      useAppStore.getState().registerSpeakerName(params.sessionId, mapped.speakerId, mapped.speakerLabel);
    }
    return {
      speakerId: mapped.speakerId,
      speakerLabel: session?.speakerNames[mapped.speakerId] ?? mapped.speakerLabel,
    };
  }

  if (params.useVoiceprint && params.samples16k && params.samples16k.length >= 8000) {
    const assigned = remoteVoiceprintClusterer.assignSpeaker(
      params.samples16k,
      params.startMs,
      params.endMs,
    );
    useAppStore
      .getState()
      .registerSpeakerName(params.sessionId, assigned.speakerId, assigned.speakerLabel);
    return {
      speakerId: assigned.speakerId,
      speakerLabel: session?.speakerNames[assigned.speakerId] ?? assigned.speakerLabel,
    };
  }

  return {
    speakerId: 'remote',
    speakerLabel: session?.speakerNames.remote ?? '对方 (系统音)',
  };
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
  const prevSeg = latestSession?.segments[latestSession.segments.length - 1];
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
}

const chunkQueue: PlatformAudioChunkEvent[] = [];
let activeSttWorkers = 0;
const MAX_PENDING_CHUNKS = 12;

const translateQueue: TranslateJob[] = [];
let activeTranslateWorkers = 0;
const MAX_CONCURRENT_TRANSLATE = 3;
const MAX_PENDING_TRANSLATIONS = 24;

const drainWaiters: Array<() => void> = [];
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();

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
  return 3;
}

function notifyDrainIfIdle(): void {
  if (
    chunkQueue.length === 0 &&
    activeSttWorkers === 0 &&
    translateQueue.length === 0 &&
    activeTranslateWorkers === 0
  ) {
    while (drainWaiters.length > 0) {
      drainWaiters.shift()?.();
    }
  }
}

async function waitForChunkQueueDrain(timeoutMs = 25000): Promise<void> {
  if (
    chunkQueue.length === 0 &&
    activeSttWorkers === 0 &&
    translateQueue.length === 0 &&
    activeTranslateWorkers === 0
  ) {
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
    drainWaiters.push(done);
  });
}

function schedulePersistSession(sessionId: string): void {
  const existing = persistTimers.get(sessionId);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    persistTimers.delete(sessionId);
    void persistSessionMetadata(sessionId).catch(() => {});
  }, 1200);
  persistTimers.set(sessionId, timer);
}

async function pollMcpQueueOnce(sessionId: string): Promise<void> {
  if (mcpPollInFlight) return;
  mcpPollInFlight = true;
  const bridge = getPlatformBridge();
  try {
    const updates = await bridge.readSessionLiveQueue(sessionId);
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
        schedulePersistSession(sessionId);
      }
    }
    const summarySync = await bridge.readSessionSummary(sessionId);
    if (summarySync?.summaryMarkdown) {
      const cur = useAppStore.getState().sessions.find((s) => s.id === sessionId);
      if (cur && cur.summaryMarkdown !== summarySync.summaryMarkdown) {
        const tplId = summarySync.summaryTemplateId || 'general-meeting';
        const tplName = useAppStore.getState().templates.find((t) => t.id === tplId)?.name;
        const targetLang = summarySync.summaryTargetLanguage as SupportedLanguageCode | undefined;
        useAppStore
          .getState()
          .updateSessionSummary(
            sessionId,
            summarySync.summaryMarkdown,
            tplId,
            'mcp-agent',
            targetLang,
            {
              templateName: tplName,
              autoTitle: extractTitleFromSummary(summarySync.summaryMarkdown) ?? undefined,
            },
          );
        schedulePersistSession(sessionId);
      }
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
  await persistSessionMetadata(sessionId);
}

async function persistSessionMetadata(sessionId: string): Promise<void> {
  const latest = useAppStore.getState().sessions.find((s) => s.id === sessionId);
  if (latest) {
    await getPlatformBridge().saveSessionData(sessionId, JSON.stringify(latest, null, 2));
  }
}

function enqueueAudioChunk(chunk: PlatformAudioChunkEvent): void {
  if (chunkQueue.length >= MAX_PENDING_CHUNKS) {
    const dropped = chunkQueue.shift();
    if (dropped) {
      useAppStore.getState().appendSegment(dropped.sessionId, {
        id: `seg-drop-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        speakerId: 'system',
        speakerLabel: '系统提示',
        speakerRole: 'unknown',
        startMs: dropped.startMs,
        endMs: dropped.endMs,
        text: '[此段语音因实时识别队列繁忙被跳过，录后可点击「重新转写」补全]',
        provider: 'queue-overflow',
      });
    }
    useRuntimeStore
      .getState()
      .setPipelineStatus('STT 识别排队较慢，已跳过最旧切片（录后支持一键补全）');
  }
  chunkQueue.push(chunk);
  pumpChunkWorkers();
}

function pumpChunkWorkers(): void {
  const maxConcurrency = getSttConcurrency();
  while (activeSttWorkers < maxConcurrency && chunkQueue.length > 0) {
    const next = chunkQueue.shift();
    if (!next) break;
    activeSttWorkers += 1;
    void processAudioChunk(next).finally(() => {
      activeSttWorkers -= 1;
      pumpChunkWorkers();
      notifyDrainIfIdle();
    });
  }
}

const TERMINAL_PUNCTUATION_RE = /[。！？.!?…]+["'”’）)]*\s*$/;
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
  if (gapMs > 1800) return false;
  if (next.endMs - prev.startMs > 25000) return false;
  const trimmed = prev.text.trim();
  if (!trimmed || trimmed.length >= 180) return false;
  return !TERMINAL_PUNCTUATION_RE.test(trimmed);
}

function enqueueTranslateJob(job: TranslateJob): void {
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

function pumpTranslateWorkers(): void {
  while (activeTranslateWorkers < MAX_CONCURRENT_TRANSLATE && translateQueue.length > 0) {
    const job = translateQueue.shift();
    if (!job) break;
    activeTranslateWorkers += 1;
    void processTranslateJob(job).finally(() => {
      activeTranslateWorkers -= 1;
      pumpTranslateWorkers();
      notifyDrainIfIdle();
    });
  }
}

async function processTranslateJob(job: TranslateJob): Promise<void> {
  const state = useAppStore.getState();
  const bridge = getPlatformBridge();
  const caps = evaluateStoreCapabilities(state, bridge.isDesktop);
  const aiChain = getEffectiveAiChain(state, bridge.isDesktop).filter(
    (entry) => entry.baseId !== 'claude-code-mcp',
  );
  if (!state.settings.liveTranslateEnabled || !caps.aiReady || aiChain.length === 0) {
    useAppStore.getState().clearSegmentPendingTranslation(job.sessionId, job.segmentId);
    return;
  }

  try {
    const recent =
      state.sessions
        .find((s) => s.id === job.sessionId)
        ?.segments.filter((s) => s.id !== job.segmentId && s.startMs < job.startMs)
        .slice(-4)
        .map((s) => ({ text: s.text, translation: s.translation })) ?? [];

    const { result: translation } = await executeFailoverChain({
      items: aiChain,
      getLabel: (item) => item.name,
      run: (item) =>
        translateTextWithAi(
          {
            providerId: item.baseId,
            config: item.config,
            bridge,
          },
          job.text,
          state.settings.sourceLanguage,
          state.settings.targetLanguage,
          recent,
        ),
      onFailover: (from, to) => {
        useRuntimeStore
          .getState()
          .setPipelineStatus(`实时翻译 ${from} 异常，已切换备选 ${to}`);
      },
    });
    if (translation) {
      useAppStore.getState().updateSegmentTranslation(job.sessionId, job.segmentId, translation);
      schedulePersistSession(job.sessionId);
    } else {
      useAppStore.getState().clearSegmentPendingTranslation(job.sessionId, job.segmentId);
    }
  } catch (err) {
    useAppStore.getState().clearSegmentPendingTranslation(job.sessionId, job.segmentId);
    useRuntimeStore
      .getState()
      .setPipelineStatus(
        null,
        `实时翻译失败：${err instanceof Error ? err.message : String(err)}`,
      );
  }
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
  if (runtime.retranscribingSessionId) {
    throw new Error('正在执行事后重新转写，请等待完成后再开始新录音');
  }
  startInFlight = true;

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
    sampleRate: 48000,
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
  limitWarningShown = false;
  autoStopTriggered = false;
  resetSpeakerTracking();
  useRuntimeStore.getState().clearAllInterimSegments();
  store.upsertSession(newSession);
  store.setActiveSessionId(sessionId);
  runtime.setRecordingSessionId(sessionId);
  runtime.setRecordingDurationMs(0);
  runtime.setAudioLevels(0, 0);
  runtime.setPipelineStatus('正在请求音频采集权限与初始化硬件…', null);
  runtime.setRecordingStatus('starting');

  try {
    if (store.settings.showFloatingPill) {
      await bridge.setOverlayVisible(true, false);
    }

    await bridge.saveSessionData(sessionId, JSON.stringify(newSession, null, 2));

    const caps = evaluateStoreCapabilities(store, bridge.isDesktop);
    const sttChain = getEffectiveSttChain(store, bridge.isDesktop);
    const primaryStt = sttChain[0];

    // 桌面端录音期间轻量轮询 MCP 写入的实时翻译队列与回写总结（无论主 AI 是否为 MCP，均支持随时接入 Claude Code 协同）
    if (bridge.isDesktop) {
      mcpPollTimer = setInterval(() => {
        void pollMcpQueueOnce(sessionId);
      }, 1500);
    }

    const isAzurePrimary = Boolean(
      primaryStt && (primaryStt.baseId === 'azure-china' || primaryStt.baseId === 'azure-global'),
    );
    const isLocalWhisperPrimary = Boolean(
      bridge.isDesktop && primaryStt && primaryStt.baseId === 'local-whisper',
    );
    const shouldUseStreamingStt =
      store.settings.liveSttEnabled &&
      caps.sttReady &&
      (isAzurePrimary || isLocalWhisperPrimary) &&
      (store.settings.liveStreamingSttEnabled ?? true);

    const initialEchoGateEnabled =
      bridge.isDesktop && store.settings.captureMicAudio && store.settings.captureSystemAudio;
    let latestEchoGateEnabled = initialEchoGateEnabled;
    let streamFailNotice: string | null = null;

    await bridge.startCapture({
      sessionId,
      captureMic: store.settings.captureMicAudio,
      captureSystem: store.settings.captureSystemAudio,
      echoGateEnabled: initialEchoGateEnabled,
      streamPcmEnabled: shouldUseStreamingStt,
      onEchoGateChange: (enabled) => {
        latestEchoGateEnabled = enabled;
        activeSttStream?.setEchoGateEnabled(enabled);
      },
      onLevels: (mic, sys, durationMs) => {
        const rt = useRuntimeStore.getState();
        const clampedDurationMs = Math.min(durationMs, MAX_RECORDING_DURATION_MS);
        rt.setAudioLevels(mic, sys);
        rt.setRecordingDurationMs(clampedDurationMs);

        const decision = evaluateRecordingLimit(durationMs, {
          warningShown: limitWarningShown,
          autoStopTriggered,
        });
        if (decision === 'warn') {
          limitWarningShown = true;
          rt.setPipelineStatus(RECORDING_LIMIT_APPROACHING_MSG);
        } else if (decision === 'stop') {
          limitWarningShown = true;
          autoStopTriggered = true;
          rt.setPipelineStatus('已达到单次录音 2 小时上限，正在自动停止并保存…');
          void stopRecordingSession({ reason: 'limit-reached' }).catch(() => {});
        }
      },
      onPcmFrame: (frame) => {
        if (frame.sysSamples.length > 0) {
          appendSysRingSamples(frame.sysSamples, frame.timestampMs);
        }
        activeSttStream?.pushPcm(frame.micSamples, frame.sysSamples, frame.timestampMs);
      },
      onChunk: (chunk) => {
        const ch = chunk.channel === 'sys' ? 'sys' : chunk.channel === 'mic' ? 'mic' : null;
        const latestSettings = useAppStore.getState().settings;
        if (
          ch &&
          latestSettings.liveSttEnabled &&
          activeSttStream?.isTrackActive(ch)
        ) {
          return;
        }
        enqueueAudioChunk(chunk);
      },
      onStatus: (msg) => {
        useRuntimeStore.getState().setPipelineStatus(msg);
      },
      onError: (msg) => {
        useRuntimeStore.getState().setPipelineStatus(null, msg);
      },
    });

    if (shouldUseStreamingStt && primaryStt && !stopRequestedDuringStart) {
      runtime.setPipelineStatus(
        isLocalWhisperPrimary
          ? '正在初始化本地内置 Whisper 流式逐字字幕…'
          : '正在连接 Azure 实时逐字流式字幕通道…',
        null,
      );
      const streamCallbacks = {
        onInterim: (channel: 'mic' | 'sys', text: string, cloudSpeakerId?: string) => {
          const rt = useRuntimeStore.getState();
          if (!useAppStore.getState().settings.liveSttEnabled || !text.trim()) {
            rt.setInterimSegment(channel, null);
            return;
          }
          const curSession = useAppStore.getState().sessions.find((s) => s.id === sessionId);
          let speakerId = channel === 'mic' ? 'me' : 'remote';
          let speakerLabel =
            channel === 'mic'
              ? (curSession?.speakerNames.me ?? '我方 (麦克风)')
              : (curSession?.speakerNames.remote ?? '对方 (系统音)');
          if (channel === 'sys' && cloudSpeakerId) {
            const resolved = resolveRemoteSpeakerIdentity({
              sessionId,
              cloudSpeakerId,
              startMs: rt.recordingDurationMs,
              endMs: rt.recordingDurationMs,
              useVoiceprint: false,
            });
            speakerId = resolved.speakerId;
            speakerLabel = resolved.speakerLabel;
          }
          rt.setInterimSegment(channel, {
            channel,
            speakerId,
            speakerLabel,
            speakerRole: channel === 'mic' ? 'me' : 'remote',
            startMs: rt.recordingDurationMs,
            text: text.trim(),
            updatedAt: Date.now(),
          });
        },
        onFinal: (
          channel: 'mic' | 'sys',
          text: string,
          startMs: number,
          endMs: number,
          cloudSpeakerId?: string,
          detectedLanguage?: SupportedLanguageCode,
        ) => {
          useRuntimeStore.getState().setInterimSegment(channel, null);
          const curState = useAppStore.getState();
          const curCaps = evaluateStoreCapabilities(curState, bridge.isDesktop);
          if (!curState.settings.liveSttEnabled) return;

          const curSession = curState.sessions.find((s) => s.id === sessionId);
          let speakerId = 'me';
          let speakerLabel = curSession?.speakerNames.me ?? '我方 (麦克风)';
          const role: 'me' | 'remote' = channel === 'sys' ? 'remote' : 'me';

          if (channel === 'sys') {
            const useVp = curState.settings.offlineVoiceprintEnabled ?? true;
            const resolved = resolveRemoteSpeakerIdentity({
              sessionId,
              cloudSpeakerId,
              samples16k: !cloudSpeakerId && useVp ? sliceRecentSysRing(endMs - startMs) : undefined,
              startMs,
              endMs,
              useVoiceprint: useVp,
            });
            speakerId = resolved.speakerId;
            speakerLabel = resolved.speakerLabel;
          }

          const curAiChain = getEffectiveAiChain(curState, bridge.isDesktop);
          const isMcp = curAiChain[0]?.baseId === 'claude-code-mcp';
          const skipTranslate = shouldSkipTranslation({
            text,
            targetLanguage: curState.settings.targetLanguage,
            detectedLanguage,
            sourceLanguage: curState.settings.sourceLanguage,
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
            detectTextLanguage(text) ??
            (curState.settings.sourceLanguage === 'auto'
              ? curState.settings.targetLanguage
              : curState.settings.sourceLanguage);

          commitFinalizedSttResult({
            sessionId,
            speakerId,
            speakerLabel,
            role,
            startMs,
            endMs,
            text,
            providerId: `${primaryStt.key}-stream`,
            language: segLanguage,
            willTranslate,
            clearForMcp,
          });
        },
        onStatus: (msg: string) => {
          useRuntimeStore.getState().setPipelineStatus(msg);
        },
        onFallback: (channel: 'mic' | 'sys', reason: string) => {
          useRuntimeStore.getState().setInterimSegment(channel, null);
          useRuntimeStore.getState().setPipelineStatus(reason);
        },
      };

      const streamSession: ActiveSttStreamSession = isLocalWhisperPrimary
        ? new LocalWhisperStreamSession({
            model: primaryStt.config.model || 'ggml-base-q5_1',
            language: store.settings.sourceLanguage,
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
        streamFailNotice = `${isLocalWhisperPrimary ? '本地 Whisper' : 'Azure'} 流式通道初始化失败（${err instanceof Error ? err.message : String(err)}），已自动使用精准整句切片识别`;
      }
    }

    runtime.setPipelineStatus(
      activeSttStream
        ? isLocalWhisperPrimary
          ? '本地内置 Whisper 流式逐字字幕已启用'
          : 'Azure 真流式逐字字幕已连接'
        : streamFailNotice,
      null,
    );
    runtime.setRecordingStatus('recording');
    if (stopRequestedDuringStart) {
      stopRequestedDuringStart = false;
      void stopRecordingSession().catch(() => {});
    }
  } catch (err) {
    if (activeSttStream) {
      await activeSttStream.stop().catch(() => {});
      activeSttStream = null;
    }
    useRuntimeStore.getState().clearAllInterimSegments();
    clearMcpPollTimer();
    chunkQueue.length = 0;
    translateQueue.length = 0;
    currentRecordingSessionId = null;
    limitWarningShown = false;
    autoStopTriggered = false;
    try {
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
  const runtime = useRuntimeStore.getState();
  if (runtime.recordingStatus !== 'recording') return;
  activeSttStream?.pause();
  await getPlatformBridge().pauseCapture();
  runtime.setAudioLevels(0, 0);
  runtime.clearAllInterimSegments();
  runtime.setPipelineStatus('录音已暂停，点击「继续录音」可无缝续录到同一文件');
  runtime.setRecordingStatus('paused');
}

export async function resumeRecordingSession(): Promise<void> {
  const runtime = useRuntimeStore.getState();
  if (runtime.recordingStatus !== 'paused') return;
  await getPlatformBridge().resumeCapture();
  activeSttStream?.resume();
  runtime.setPipelineStatus(limitWarningShown ? RECORDING_LIMIT_APPROACHING_MSG : null);
  runtime.setRecordingStatus('recording');
}

export async function stopRecordingSession(options?: {
  reason?: 'user' | 'limit-reached';
  keepOverlay?: boolean;
}): Promise<void> {
  const runtime = useRuntimeStore.getState();
  if (runtime.recordingStatus === 'starting') {
    stopRequestedDuringStart = true;
    runtime.setPipelineStatus('正在等待授权完成后立即停止录音…');
    return;
  }
  if (runtime.recordingStatus === 'idle' || stopInFlight) return;
  stopInFlight = true;
  if (options?.reason === 'limit-reached') {
    autoStopTriggered = true;
  }

  let stopCaptureError: string | null = null;
  try {
    const bridge = getPlatformBridge();
    const targetSessionId =
      currentRecordingSessionId || runtime.recordingSessionId || useAppStore.getState().activeSessionId;

    let captureResult: { wavBytes?: Uint8Array; wavPath?: string; wavSizeBytes?: number; durationMs: number } = {
      durationMs: runtime.recordingDurationMs,
    };

    try {
      captureResult = await bridge.stopCapture();
    } catch (err) {
      stopCaptureError = err instanceof Error ? err.message : String(err);
    } finally {
      currentRecordingSessionId = null;
      stopRequestedDuringStart = false;
      limitWarningShown = false;
      autoStopTriggered = false;
      runtime.setRecordingSessionId(null);
      runtime.setRecordingStatus('idle');
      runtime.setAudioLevels(0, 0);
      if (bridge.isDesktop && !options?.keepOverlay) {
        try {
          await bridge.setOverlayVisible(false, false);
        } catch {
          // ignore
        }
      }
    }

    // 停录时先结束流式 STT（冲刷尾句定稿）并完成最后一次 MCP 增量拉取
    if (activeSttStream) {
      const streamRef = activeSttStream;
      activeSttStream = null;
      await streamRef.stop().catch(() => {});
    }
    useRuntimeStore.getState().clearAllInterimSegments();

    if (bridge.isDesktop && targetSessionId) {
      await pollMcpQueueOnce(targetSessionId);
    }
    clearMcpPollTimer();

    // 等待已冲刷的最后一段音频及排队中的 STT / 翻译任务完成
    if (
      chunkQueue.length > 0 ||
      activeSttWorkers > 0 ||
      translateQueue.length > 0 ||
      activeTranslateWorkers > 0
    ) {
      runtime.setPipelineStatus('正在完成最后一段字幕识别与翻译…');
      await waitForChunkQueueDrain(30000);
    }
    if (stopCaptureError) {
      runtime.setPipelineStatus(null, `音频封装保存出现异常（已尽量保留转写数据）：${stopCaptureError}`);
    } else if (options?.reason === 'limit-reached') {
      runtime.setPipelineStatus(null, RECORDING_LIMIT_REACHED_MSG);
    } else {
      runtime.setPipelineStatus(null);
    }

    if (!targetSessionId) return;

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
      await flushPersistSession(targetSessionId);
    }
  } finally {
    stopInFlight = false;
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

  const speakerId = role === 'remote' ? 'remote' : 'me';
  const defaultLabel = role === 'remote' ? '对方 (系统音)' : '我方 (麦克风)';
  const speakerLabel = session?.speakerNames[speakerId] ?? defaultLabel;

  // 路径 1：用户开启了实时 STT 字幕且 STT 就绪（原文立刻上屏，翻译推入独立并发队列，不阻塞后续 STT）
  if (state.settings.liveSttEnabled && caps.sttReady && sttChain.length > 0) {
    try {
      useRuntimeStore.getState().setPipelineStatus('正在实时识别整句语音…');
      const { result: res, used: usedStt } = await executeFailoverChain({
        items: sttChain,
        getLabel: (item) => item.name,
        run: (item) =>
          transcribeAudioChunk(
            {
              providerId: item.baseId,
              config: item.config,
              language: state.settings.sourceLanguage,
              wav16kMono: wav16k,
            },
            bridge,
          ),
        onFailover: (from, to) => {
          useRuntimeStore.getState().setPipelineStatus(`STT ${from} 失败，已切换备选 ${to}`, null);
        },
      });
      useRuntimeStore.getState().setPipelineStatus(null, null);
      if (!res.text) return;

      let effectiveSpeakerId = res.speakerId ? `spk-${res.speakerId}` : speakerId;
      let effectiveLabel = res.speakerId
        ? `${speakerLabel} · ${res.speakerId}`
        : speakerLabel;

      if (role === 'remote') {
        const useVp = state.settings.offlineVoiceprintEnabled ?? true;
        const resolved = resolveRemoteSpeakerIdentity({
          sessionId: chunk.sessionId,
          cloudSpeakerId: res.speakerId,
          samples16k: !res.speakerId && useVp ? mono : undefined,
          startMs: chunk.startMs,
          endMs: chunk.endMs,
          useVoiceprint: useVp,
        });
        effectiveSpeakerId = resolved.speakerId;
        effectiveLabel = resolved.speakerLabel;
      }

      const isMcp = aiChain[0]?.baseId === 'claude-code-mcp';
      const skipTranslate = shouldSkipTranslation({
        text: res.text,
        targetLanguage: state.settings.targetLanguage,
        detectedLanguage: res.detectedLanguage,
        sourceLanguage: state.settings.sourceLanguage,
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
        detectTextLanguage(res.text) ??
        (state.settings.sourceLanguage === 'auto'
          ? state.settings.targetLanguage
          : state.settings.sourceLanguage);

      commitFinalizedSttResult({
        sessionId: chunk.sessionId,
        speakerId: effectiveSpeakerId,
        speakerLabel: effectiveLabel,
        role,
        startMs: chunk.startMs,
        endMs: chunk.endMs,
        text: res.text,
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

  // 路径 2：未配 STT，但配置了支持原生音频多模态的 AI 且开启了实时翻译 -> 直传音频切片实时翻译
  const multimodalChain = aiChain.filter((item) => item.aiMultimodal);
  if (state.settings.liveTranslateEnabled && caps.aiReady && multimodalChain.length > 0) {
    try {
      useRuntimeStore.getState().setPipelineStatus('正在通过多模态 AI 直接听写翻译…');
      const { result: directRes, used: usedAi } = await executeFailoverChain({
        items: multimodalChain,
        getLabel: (item) => item.name,
        run: (item) =>
          translateAudioDirectWithAi(
            {
              providerId: item.baseId,
              config: item.config,
              bridge,
            },
            wav16k,
            state.settings.sourceLanguage,
            state.settings.targetLanguage,
          ),
        onFailover: (from, to) => {
          useRuntimeStore.getState().setPipelineStatus(`多模态 AI ${from} 失败，已切换备选 ${to}`, null);
        },
      });
      const { originalText, translation } = directRes;
      useRuntimeStore.getState().setPipelineStatus(null, null);
      if (!originalText && !translation) return;

      const skipDirectTranslate =
        originalText
          ? shouldSkipTranslation({
              text: originalText,
              targetLanguage: state.settings.targetLanguage,
              sourceLanguage: state.settings.sourceLanguage,
            })
          : false;
      const directSegLang: SupportedLanguageCode =
        (originalText ? detectTextLanguage(originalText) : null) ??
        (state.settings.sourceLanguage === 'auto'
          ? state.settings.targetLanguage
          : state.settings.sourceLanguage);

      const seg: TranscriptSegment = {
        id: `seg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        speakerId,
        speakerLabel,
        speakerRole: role,
        startMs: chunk.startMs,
        endMs: chunk.endMs,
        text: originalText || '（原生音频直传识别）',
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
          `多模态音频直译失败：${err instanceof Error ? err.message : String(err)}`,
        );
    }
  }
}

function sliceTrackFallback(
  channel: 'mic' | 'sys',
  track: Float32Array,
): VadEmittedChunk[] {
  const out: VadEmittedChunk[] = [];
  const SLICE = 16000 * 15;
  for (let start = 0; start < track.length; start += SLICE) {
    const end = Math.min(track.length, start + SLICE);
    const seg = track.subarray(start, end);
    if (computeRms(seg) >= 0.002) {
      out.push({
        channel,
        samples: seg,
        startMs: Math.round((start / 16000) * 1000),
        endMs: Math.round((end / 16000) * 1000),
      });
    }
  }
  return out;
}

/**
 * 事后全量重新转写（B9 + N2 修复）：
 * 1. 按左右声道独立读取并运行双轨 VAD 按句切分，完整保留我方（麦克风）与对方（系统音）说话人角色；
 * 2. 若某轨持续响亮未触发停顿切分，回退至无重叠 15s 分片；
 * 3. 与实时录音互斥、并发执行，且空结果绝不清空现有逐字稿；覆盖前保留一份历史备份。
 */
export async function retranscribeSession(sessionId: string): Promise<number> {
  const runtime = useRuntimeStore.getState();
  if (runtime.recordingStatus !== 'idle') {
    throw new Error('请先结束当前录音，再执行重新转写');
  }
  if (runtime.retranscribingSessionId) {
    throw new Error('已有会话正在重新转写，请稍候完成');
  }
  const state = useAppStore.getState();
  const bridge = getPlatformBridge();
  const caps = evaluateStoreCapabilities(state, bridge.isDesktop);
  const sttChain = getEffectiveSttChain(state, bridge.isDesktop);
  if (!caps.sttReady || sttChain.length === 0) {
    throw new Error('请先在「服务与配置」中启用并配置可用的语音转写 (STT) 服务');
  }

  const session = state.sessions.find((s) => s.id === sessionId);
  if (!session) {
    throw new Error('未找到目标录音会话');
  }

  runtime.setRetranscribingSessionId(sessionId);
  runtime.setPipelineStatus('正在读取本地双轨音频准备重新转写…', null);
  try {
    let micTrack: Float32Array = new Float32Array(0);
    let sysTrack: Float32Array = new Float32Array(0);
    let hasStereo = false;

    const stereo = await bridge.readSessionWav16kStereo(sessionId).catch(() => null);
    if (stereo && (stereo.micSamples.length > 0 || stereo.sysSamples.length > 0)) {
      micTrack = stereo.micSamples;
      sysTrack = stereo.sysSamples;
      hasStereo = stereo.hasStereo;
    } else {
      const wav16k = await bridge.readSessionWav16k(sessionId);
      if (!wav16k || wav16k.byteLength <= 44) {
        throw new Error('未找到有效的本地录音音频文件');
      }
      const pcmBytes = wav16k.subarray(44);
      const totalSamples = Math.floor(pcmBytes.byteLength / 2);
      const samples = new Float32Array(totalSamples);
      const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength);
      for (let i = 0; i < totalSamples; i++) {
        samples[i] = view.getInt16(i * 2, true) / 32768;
      }
      micTrack = samples;
    }

    const totalLen = Math.max(micTrack.length, sysTrack.length);
    if (totalLen === 0) {
      throw new Error('本地录音音频内容为空');
    }

    // 使用关闭回声门限的双轨 VAD 独立切句，保留同时说话与完整发言边界
    const vad = new DualChannelVadSegmenter({ captureSystem: hasStereo, echoGateEnabled: false });
    const utterances: VadEmittedChunk[] = [];
    const STEP = VAD_FRAME_SAMPLES * 10; // 300ms 步进喂入
    for (let off = 0; off < totalLen; off += STEP) {
      const end = Math.min(totalLen, off + STEP);
      const micSlice =
        off < micTrack.length
          ? micTrack.subarray(off, Math.min(micTrack.length, end))
          : new Float32Array(0);
      const sysSlice =
        off < sysTrack.length
          ? sysTrack.subarray(off, Math.min(sysTrack.length, end))
          : new Float32Array(0);
      const tMs = Math.round((end / 16000) * 1000) + VAD_FRAME_MS;
      utterances.push(...vad.push(micSlice, sysSlice, tMs));
    }
    utterances.push(...vad.flush(Math.round((totalLen / 16000) * 1000) + VAD_FRAME_MS));

    let micChunks = utterances.filter((u) => u.channel === 'mic');
    let sysChunks = utterances.filter((u) => u.channel === 'sys');
    if (micChunks.length === 0 && computeRms(micTrack) >= 0.002) {
      micChunks = sliceTrackFallback('mic', micTrack);
    }
    if (hasStereo && sysChunks.length === 0 && computeRms(sysTrack) >= 0.002) {
      sysChunks = sliceTrackFallback('sys', sysTrack);
    }

    const useVoiceprint = state.settings.offlineVoiceprintEnabled ?? true;
    const sysVoiceprintMap = new Map<VadEmittedChunk, { speakerId: string; speakerLabel: string }>();
    if (hasStereo && sysChunks.length > 0 && useVoiceprint) {
      runtime.setPipelineStatus('正在对系统音轨执行离线声纹说话人聚类…');
      const assigned = clusterVoiceprintsBatch(
        sysChunks.map((u) => ({
          samples16k: u.samples,
          startMs: u.startMs,
          endMs: u.endMs,
        })),
        { similarityThreshold: 0.78, maxSpeakers: 6, labelPrefix: '对方' },
      );
      sysChunks.forEach((chunk, i) => {
        if (assigned[i]) {
          sysVoiceprintMap.set(chunk, assigned[i]);
          useAppStore
            .getState()
            .registerSpeakerName(sessionId, assigned[i].speakerId, assigned[i].speakerLabel);
        }
      });
    }

    const allJobs = [...micChunks, ...sysChunks].sort((a, b) => a.startMs - b.startMs);
    if (allJobs.length === 0) {
      throw new Error('音频中未检测到有效人声，已保留原有逐字稿');
    }

    const concurrency = Math.min(2, getSttConcurrency());
    const results: TranscriptSegment[] = [];
    let nextIdx = 0;
    let doneCount = 0;
    const batchCloudSpeakers = new Map<string, { speakerId: string; speakerLabel: string }>();

    const worker = async () => {
      while (nextIdx < allJobs.length) {
        const myIdx = nextIdx++;
        const item = allJobs[myIdx];
        if (computeRms(item.samples) < 0.002) {
          doneCount += 1;
          continue;
        }
        runtime.setPipelineStatus(`正在双轨重新转写 (${doneCount + 1}/${allJobs.length})…`);
        const sliceWav = encodeMono16kWav(item.samples, 16000);
        const { result: res, used: usedStt } = await executeFailoverChain({
          items: sttChain,
          getLabel: (p) => p.name,
          run: (p) =>
            transcribeAudioChunk(
              {
                providerId: p.baseId,
                config: p.config,
                language: session.sourceLanguage,
                wav16kMono: sliceWav,
              },
              bridge,
            ),
          onFailover: (from, to) => {
            runtime.setPipelineStatus(`STT ${from} 失败，已自动切换至备选 ${to}`, null);
          },
        });
        doneCount += 1;
        if (!res.text) continue;

        const role: 'me' | 'remote' = item.channel === 'sys' ? 'remote' : 'me';
        let finalSpeakerId = role === 'remote' ? 'remote' : 'me';
        const defaultLabel = role === 'remote' ? '对方 (系统音)' : '我方 (麦克风)';
        let finalSpeakerLabel = session.speakerNames[finalSpeakerId] ?? defaultLabel;

        if (role === 'remote') {
          if (res.speakerId) {
            let mapped = batchCloudSpeakers.get(res.speakerId);
            if (!mapped) {
              const idx = batchCloudSpeakers.size + 1;
              mapped = { speakerId: `remote-${idx}`, speakerLabel: `对方 ${idx}` };
              batchCloudSpeakers.set(res.speakerId, mapped);
              useAppStore.getState().registerSpeakerName(sessionId, mapped.speakerId, mapped.speakerLabel);
            }
            finalSpeakerId = mapped.speakerId;
            finalSpeakerLabel = session.speakerNames[mapped.speakerId] ?? mapped.speakerLabel;
          } else {
            const vp = sysVoiceprintMap.get(item);
            if (vp) {
              finalSpeakerId = vp.speakerId;
              finalSpeakerLabel = session.speakerNames[vp.speakerId] ?? vp.speakerLabel;
            }
          }
        }

        const reSegLang: SupportedLanguageCode =
          res.detectedLanguage ??
          detectTextLanguage(res.text) ??
          (session.sourceLanguage === 'auto' ? session.targetLanguage : session.sourceLanguage);
        results.push({
          id: `seg-re-${Date.now()}-${myIdx}`,
          speakerId: finalSpeakerId,
          speakerLabel: finalSpeakerLabel,
          speakerRole: role,
          startMs: item.startMs,
          endMs: item.endMs,
          text: res.text,
          language: reSegLang,
          provider: usedStt.key,
        });
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    if (results.length === 0 && session.segments.length > 0) {
      throw new Error('重新转写未识别出有效文字，已自动保留原有逐字稿');
    }

    useAppStore.getState().replaceSessionSegments(sessionId, results, true);
    await flushPersistSession(sessionId);
    runtime.setPipelineStatus(`双轨重新转写完成，共生成 ${results.length} 条字幕`, null);
    return results.length;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    runtime.setPipelineStatus(null, `重新转写失败：${msg}`);
    throw err;
  } finally {
    useRuntimeStore.getState().setRetranscribingSessionId(null);
  }
}
