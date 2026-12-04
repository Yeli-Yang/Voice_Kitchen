import { useAppStore, evaluateCapabilities } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import {
  computeRms,
  encodeMono16kWav,
  inferSpeakerRole,
  mergeChannelsToMono,
} from './audio/wav-encoder';
import { getPlatformBridge } from './platform';
import type { PlatformAudioChunkEvent } from './platform/platform-bridge';
import { transcribeAudioChunk } from './stt';
import { translateAudioDirectWithAi, translateTextWithAi } from './ai/ai-client';
import type { RecordingSession, TranscriptSegment } from '../types/domain';

let mcpPollTimer: ReturnType<typeof setInterval> | null = null;
let startInFlight = false;
let currentRecordingSessionId: string | null = null;

const chunkQueue: PlatformAudioChunkEvent[] = [];
let activeWorkers = 0;
const MAX_CONCURRENT_STT = 2;
const MAX_PENDING_CHUNKS = 8;
const drainWaiters: Array<() => void> = [];
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearMcpPollTimer(): void {
  if (mcpPollTimer) {
    clearInterval(mcpPollTimer);
    mcpPollTimer = null;
  }
}

function notifyDrainIfIdle(): void {
  if (chunkQueue.length === 0 && activeWorkers === 0) {
    while (drainWaiters.length > 0) {
      drainWaiters.shift()?.();
    }
  }
}

async function waitForChunkQueueDrain(timeoutMs = 25000): Promise<void> {
  if (chunkQueue.length === 0 && activeWorkers === 0) return;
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
    void persistSessionMetadata(sessionId);
  }, 1200);
  persistTimers.set(sessionId, timer);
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
  while (activeWorkers < MAX_CONCURRENT_STT && chunkQueue.length > 0) {
    const next = chunkQueue.shift();
    if (!next) break;
    activeWorkers += 1;
    void processAudioChunk(next).finally(() => {
      activeWorkers -= 1;
      pumpChunkWorkers();
      notifyDrainIfIdle();
    });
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
  store.upsertSession(newSession);
  store.setActiveSessionId(sessionId);
  runtime.setRecordingSessionId(sessionId);
  runtime.setRecordingDurationMs(0);
  runtime.setAudioLevels(0, 0);
  runtime.setPipelineStatus(null, null);
  runtime.setRecordingStatus('recording');

  try {
    if (store.settings.showFloatingPill) {
      await bridge.setOverlayVisible(true, false);
    }

    await bridge.saveSessionData(sessionId, JSON.stringify(newSession, null, 2));

    // 如果启用了 Claude Code / MCP 联动，定期轮询 MCP 写入的实时翻译队列与回写总结
    if (bridge.isDesktop && store.aiEnabled && store.activeAiId === 'claude-code-mcp') {
      mcpPollTimer = setInterval(async () => {
        try {
          const updates = await bridge.readSessionLiveQueue(sessionId);
          if (updates.length > 0) {
            for (const item of updates) {
              useAppStore.getState().updateSegmentTranslation(sessionId, item.segmentId, item.translation);
            }
            schedulePersistSession(sessionId);
          }
          const summarySync = await bridge.readSessionSummary(sessionId);
          if (summarySync?.summaryMarkdown) {
            const cur = useAppStore.getState().sessions.find((s) => s.id === sessionId);
            if (cur && cur.summaryMarkdown !== summarySync.summaryMarkdown) {
              useAppStore
                .getState()
                .updateSessionSummary(
                  sessionId,
                  summarySync.summaryMarkdown,
                  summarySync.summaryTemplateId || 'general-meeting',
                  'mcp-agent',
                );
            }
          }
        } catch {
          // 忽略轮询瞬时读冲突
        }
      }, 1500);
    }

    await bridge.startCapture({
      sessionId,
      captureMic: store.settings.captureMicAudio,
      captureSystem: store.settings.captureSystemAudio,
      onLevels: (mic, sys, durationMs) => {
        const rt = useRuntimeStore.getState();
        rt.setAudioLevels(mic, sys);
        rt.setRecordingDurationMs(durationMs);
      },
      onChunk: (chunk) => {
        enqueueAudioChunk(chunk);
      },
    });
  } catch (err) {
    clearMcpPollTimer();
    chunkQueue.length = 0;
    currentRecordingSessionId = null;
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
  await getPlatformBridge().pauseCapture();
  runtime.setAudioLevels(0, 0);
  runtime.setPipelineStatus('录音已暂停，点击「继续录音」可无缝续录到同一文件');
  runtime.setRecordingStatus('paused');
}

export async function resumeRecordingSession(): Promise<void> {
  const runtime = useRuntimeStore.getState();
  if (runtime.recordingStatus !== 'paused') return;
  await getPlatformBridge().resumeCapture();
  runtime.setPipelineStatus(null);
  runtime.setRecordingStatus('recording');
}

export async function stopRecordingSession(): Promise<void> {
  const runtime = useRuntimeStore.getState();
  if (runtime.recordingStatus === 'idle') return;
  const bridge = getPlatformBridge();
  const targetSessionId =
    currentRecordingSessionId || runtime.recordingSessionId || useAppStore.getState().activeSessionId;

  clearMcpPollTimer();

  let captureResult: { wavBytes?: Uint8Array; wavPath?: string; wavSizeBytes?: number; durationMs: number } = {
    durationMs: runtime.recordingDurationMs,
  };

  try {
    captureResult = await bridge.stopCapture();
  } finally {
    currentRecordingSessionId = null;
    runtime.setRecordingSessionId(null);
    runtime.setRecordingStatus('idle');
    runtime.setAudioLevels(0, 0);
    if (bridge.isDesktop) {
      try {
        await bridge.setOverlayVisible(false, false);
      } catch {
        // ignore
      }
    }
  }

  // 等待已冲刷的最后一段音频及排队中的 STT/翻译任务完成
  if (chunkQueue.length > 0 || activeWorkers > 0) {
    runtime.setPipelineStatus('正在完成最后一段字幕识别与翻译…');
    await waitForChunkQueueDrain(30000);
  }
  runtime.setPipelineStatus(null);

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
}

async function processAudioChunk(chunk: PlatformAudioChunkEvent): Promise<void> {
  const state = useAppStore.getState();
  const bridge = getPlatformBridge();
  const caps = evaluateCapabilities({
    sttEnabled: state.sttEnabled,
    activeSttId: state.activeSttId,
    sttConfig: state.sttConfigs[state.activeSttId],
    aiEnabled: state.aiEnabled,
    activeAiId: state.activeAiId,
    aiConfig: state.aiConfigs[state.activeAiId],
    isDesktop: bridge.isDesktop,
  });

  const mono = mergeChannelsToMono(chunk.micSamples, chunk.sysSamples);
  const wav16k = encodeMono16kWav(mono, chunk.sampleRate);
  const role = inferSpeakerRole(chunk.micSamples, chunk.sysSamples);
  const session = state.sessions.find((s) => s.id === chunk.sessionId);

  const speakerId = role === 'remote' ? 'remote' : 'me';
  const defaultLabel = role === 'remote' ? '对方 (系统音)' : '我方 (麦克风)';
  const speakerLabel = session?.speakerNames[speakerId] ?? defaultLabel;

  // 路径 1：用户开启了实时 STT 字幕且 STT 就绪
  if (state.settings.liveSttEnabled && caps.sttReady) {
    try {
      useRuntimeStore.getState().setPipelineStatus('正在实时识别语音切片…');
      const res = await transcribeAudioChunk(
        {
          providerId: state.activeSttId,
          config: state.sttConfigs[state.activeSttId],
          language: state.settings.sourceLanguage,
          wav16kMono: wav16k,
        },
        bridge,
      );
      useRuntimeStore.getState().setPipelineStatus(null, null);
      if (!res.text) return;

      const effectiveSpeakerId = res.speakerId ? `spk-${res.speakerId}` : speakerId;
      const effectiveLabel = res.speakerId
        ? `${speakerLabel} · ${res.speakerId}`
        : speakerLabel;

      const seg: TranscriptSegment = {
        id: `seg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        speakerId: effectiveSpeakerId,
        speakerLabel: effectiveLabel,
        speakerRole: role,
        startMs: chunk.startMs,
        endMs: chunk.endMs,
        text: res.text,
        language: state.settings.sourceLanguage,
        provider: state.activeSttId,
        pendingTranslation: state.settings.liveTranslateEnabled && caps.aiReady,
      };

      useAppStore.getState().appendSegment(chunk.sessionId, seg);
      schedulePersistSession(chunk.sessionId);

      // 若同时开启了实时 AI 翻译（非 MCP 阻塞模式），附带最近上下文提升专业术语连贯性
      if (
        state.settings.liveTranslateEnabled &&
        caps.aiReady &&
        state.activeAiId !== 'claude-code-mcp'
      ) {
        try {
          useRuntimeStore.getState().setPipelineStatus('正在实时翻译字幕…');
          const recent =
            useAppStore
              .getState()
              .sessions.find((s) => s.id === chunk.sessionId)
              ?.segments.filter((s) => s.id !== seg.id && s.startMs < seg.startMs)
              .slice(-4)
              .map((s) => ({ text: s.text, translation: s.translation })) ?? [];

          const translation = await translateTextWithAi(
            {
              providerId: state.activeAiId,
              config: state.aiConfigs[state.activeAiId],
              bridge,
            },
            res.text,
            state.settings.sourceLanguage,
            state.settings.targetLanguage,
            recent,
          );
          useRuntimeStore.getState().setPipelineStatus(null, null);
          if (translation) {
            useAppStore.getState().updateSegmentTranslation(chunk.sessionId, seg.id, translation);
            schedulePersistSession(chunk.sessionId);
          }
        } catch (err) {
          useRuntimeStore
            .getState()
            .setPipelineStatus(
              null,
              `实时翻译失败：${err instanceof Error ? err.message : String(err)}`,
            );
        }
      }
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
  if (state.settings.liveTranslateEnabled && caps.aiReady && caps.aiMultimodal) {
    try {
      useRuntimeStore.getState().setPipelineStatus('正在通过多模态 AI 直接听写翻译…');
      const { originalText, translation } = await translateAudioDirectWithAi(
        {
          providerId: state.activeAiId,
          config: state.aiConfigs[state.activeAiId],
          bridge,
        },
        wav16k,
        state.settings.sourceLanguage,
        state.settings.targetLanguage,
      );
      useRuntimeStore.getState().setPipelineStatus(null, null);
      if (!originalText && !translation) return;

      const seg: TranscriptSegment = {
        id: `seg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        speakerId,
        speakerLabel,
        speakerRole: role,
        startMs: chunk.startMs,
        endMs: chunk.endMs,
        text: originalText || '（原生音频直传识别）',
        translation,
        language: state.settings.sourceLanguage,
        provider: `${state.activeAiId}-audio`,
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

/**
 * 事后全量重新转写（B9）：读取会话已落盘的音频，分片为 25s (含 0.5s 重叠) 重新通过当前 STT 转写补全逐字稿。
 */
export async function retranscribeSession(sessionId: string): Promise<number> {
  const runtime = useRuntimeStore.getState();
  if (runtime.recordingStatus !== 'idle') {
    throw new Error('请先结束当前录音，再执行重新转写');
  }
  const state = useAppStore.getState();
  const bridge = getPlatformBridge();
  const caps = evaluateCapabilities({
    sttEnabled: state.sttEnabled,
    activeSttId: state.activeSttId,
    sttConfig: state.sttConfigs[state.activeSttId],
    aiEnabled: state.aiEnabled,
    activeAiId: state.activeAiId,
    aiConfig: state.aiConfigs[state.activeAiId],
    isDesktop: bridge.isDesktop,
  });
  if (!caps.sttReady) {
    throw new Error('请先在「服务与配置」中启用并配置可用的语音转写 (STT) 服务');
  }

  const session = state.sessions.find((s) => s.id === sessionId);
  if (!session) {
    throw new Error('未找到目标录音会话');
  }

  runtime.setPipelineStatus('正在读取已保存音频准备重新转写…', null);
  try {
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

    const SLICE_SAMPLES = 16000 * 25; // 25s
    const OVERLAP_SAMPLES = 8000; // 0.5s
    const STEP_SAMPLES = SLICE_SAMPLES - OVERLAP_SAMPLES;
    const totalSlices = Math.max(1, Math.ceil(totalSamples / STEP_SAMPLES));

    const results: TranscriptSegment[] = [];
    for (let idx = 0; idx < totalSlices; idx++) {
      const startSample = idx * STEP_SAMPLES;
      if (startSample >= totalSamples) break;
      const endSample = Math.min(totalSamples, startSample + SLICE_SAMPLES);
      const sliceFloats = samples.subarray(startSample, endSample);
      if (computeRms(sliceFloats) < 0.002) continue;

      runtime.setPipelineStatus(`正在事后重新转写 (${idx + 1}/${totalSlices})…`);
      const sliceWav = encodeMono16kWav(sliceFloats, 16000);
      const res = await transcribeAudioChunk(
        {
          providerId: state.activeSttId,
          config: state.sttConfigs[state.activeSttId],
          language: session.sourceLanguage,
          wav16kMono: sliceWav,
        },
        bridge,
      );
      if (!res.text) continue;

      const seg: TranscriptSegment = {
        id: `seg-re-${Date.now()}-${idx}`,
        speakerId: res.speakerId ? `spk-${res.speakerId}` : 'me',
        speakerLabel: res.speakerId ? `说话人 ${res.speakerId}` : '录音重转写',
        speakerRole: 'me',
        startMs: Math.round((startSample / 16000) * 1000),
        endMs: Math.round((endSample / 16000) * 1000),
        text: res.text,
        language: session.sourceLanguage,
        provider: state.activeSttId,
      };
      results.push(seg);
    }

    useAppStore.getState().replaceSessionSegments(sessionId, results);
    await flushPersistSession(sessionId);
    runtime.setPipelineStatus(`重新转写完成，共生成 ${results.length} 条字幕`, null);
    return results.length;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    runtime.setPipelineStatus(null, `重新转写失败：${msg}`);
    throw err;
  }
}
