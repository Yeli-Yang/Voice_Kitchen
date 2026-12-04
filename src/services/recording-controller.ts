import { useAppStore, evaluateCapabilities } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import {
  encodeMono16kWav,
  inferSpeakerRole,
  mergeChannelsToMono,
} from './audio/wav-encoder';
import { getPlatformBridge } from './platform';
import { saveWavToBrowserDb, type PlatformAudioChunkEvent } from './platform/platform-bridge';
import { transcribeAudioChunk } from './stt';
import { translateAudioDirectWithAi, translateTextWithAi } from './ai/ai-client';
import type { RecordingSession, TranscriptSegment } from '../types/domain';

let mcpPollTimer: ReturnType<typeof setInterval> | null = null;
let startInFlight = false;
const chunkQueue: PlatformAudioChunkEvent[] = [];
let drainingQueue = false;
const MAX_PENDING_CHUNKS = 6;

function clearMcpPollTimer(): void {
  if (mcpPollTimer) {
    clearInterval(mcpPollTimer);
    mcpPollTimer = null;
  }
}

function enqueueAudioChunk(chunk: PlatformAudioChunkEvent): void {
  if (chunkQueue.length >= MAX_PENDING_CHUNKS) {
    chunkQueue.shift();
    useRuntimeStore
      .getState()
      .setPipelineStatus('STT 处理队列较慢，已自动跳过最旧切片以保持低延迟');
  }
  chunkQueue.push(chunk);
  if (!drainingQueue) {
    void drainChunkQueue();
  }
}

async function drainChunkQueue(): Promise<void> {
  drainingQueue = true;
  try {
    while (chunkQueue.length > 0) {
      const next = chunkQueue.shift();
      if (!next) continue;
      await processAudioChunk(next);
    }
  } finally {
    drainingQueue = false;
  }
}

export async function startRecordingSession(): Promise<void> {
  const runtime = useRuntimeStore.getState();
  const store = useAppStore.getState();
  if (runtime.recordingStatus !== 'idle' || startInFlight) return;
  startInFlight = true;

  const bridge = getPlatformBridge();
  const sessionId = `rec-${Date.now()}`;
  const nowTitle = `录音 ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;

  const newSession: RecordingSession = {
    id: sessionId,
    title: nowTitle,
    createdAt: Date.now(),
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

  store.upsertSession(newSession);
  store.setActiveSessionId(sessionId);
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
          for (const item of updates) {
            useAppStore.getState().updateSegmentTranslation(sessionId, item.segmentId, item.translation);
          }
          const summarySync = await bridge.readSessionSummary(sessionId);
          if (summarySync?.summaryMarkdown) {
            useAppStore
              .getState()
              .updateSessionSummary(
                sessionId,
                summarySync.summaryMarkdown,
                summarySync.summaryTemplateId || 'general-meeting',
                'mcp-agent',
              );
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
    // 严格状态回滚：避免采集启动失败后应用卡死在 recording 状态
    clearMcpPollTimer();
    chunkQueue.length = 0;
    try {
      await bridge.setOverlayVisible(false, false);
    } catch {
      // ignore
    }
    const emptySession = useAppStore.getState().sessions.find((s) => s.id === sessionId);
    if (emptySession && emptySession.segments.length === 0 && emptySession.durationMs === 0) {
      useAppStore.getState().deleteSession(sessionId);
    }
    const errMsg = err instanceof Error ? err.message : String(err);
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

  clearMcpPollTimer();
  chunkQueue.length = 0;

  let captureResult: { wavBytes?: Uint8Array; wavPath?: string; wavSizeBytes?: number; durationMs: number } = {
    durationMs: runtime.recordingDurationMs,
  };

  try {
    captureResult = await bridge.stopCapture();
  } finally {
    runtime.setRecordingStatus('idle');
    runtime.setAudioLevels(0, 0);
    runtime.setPipelineStatus(null);
    if (bridge.isDesktop) {
      try {
        await bridge.setOverlayVisible(false, false);
      } catch {
        // ignore
      }
    }
  }

  const currentId = useAppStore.getState().activeSessionId;
  if (!currentId) return;

  // Web 端写入 IndexedDB；桌面端已流式落盘 audio.wav，不再复制全量 WAV 到内存/IndexedDB
  if (!bridge.isDesktop && captureResult.wavBytes) {
    await saveWavToBrowserDb(currentId, captureResult.wavBytes);
  }

  const latestSession = useAppStore.getState().sessions.find((s) => s.id === currentId);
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
    await bridge.saveSessionData(
      currentId,
      JSON.stringify(updated, null, 2),
      bridge.isDesktop ? undefined : captureResult.wavBytes,
    );
  }
}

async function persistSessionMetadata(sessionId: string, bridge: ReturnType<typeof getPlatformBridge>): Promise<void> {
  const latest = useAppStore.getState().sessions.find((s) => s.id === sessionId);
  if (latest) {
    await bridge.saveSessionData(sessionId, JSON.stringify(latest, null, 2));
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
      await persistSessionMetadata(chunk.sessionId, bridge);

      // 若同时开启了实时 AI 翻译（非 MCP 阻塞模式）
      if (
        state.settings.liveTranslateEnabled &&
        caps.aiReady &&
        state.activeAiId !== 'claude-code-mcp'
      ) {
        try {
          useRuntimeStore.getState().setPipelineStatus('正在实时翻译字幕…');
          const translation = await translateTextWithAi(
            {
              providerId: state.activeAiId,
              config: state.aiConfigs[state.activeAiId],
              bridge,
            },
            res.text,
            state.settings.sourceLanguage,
            state.settings.targetLanguage,
          );
          useRuntimeStore.getState().setPipelineStatus(null, null);
          if (translation) {
            useAppStore.getState().updateSegmentTranslation(chunk.sessionId, seg.id, translation);
            await persistSessionMetadata(chunk.sessionId, bridge);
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
      await persistSessionMetadata(chunk.sessionId, bridge);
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
