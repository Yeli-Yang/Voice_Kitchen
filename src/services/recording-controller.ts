import { useAppStore, evaluateCapabilities } from '../store/app-store';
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

export async function startRecordingSession(): Promise<void> {
  const store = useAppStore.getState();
  if (store.recordingStatus !== 'idle') return;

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
  store.setRecordingDurationMs(0);
  store.setRecordingStatus('recording');

  if (store.settings.showFloatingPill) {
    await bridge.setOverlayVisible(true, false);
  }

  await bridge.saveSessionData(sessionId, JSON.stringify(newSession, null, 2));

  // 如果启用了 Claude Code / MCP 联动，定期轮询 MCP 写入的实时翻译队列
  if (bridge.isDesktop && store.aiEnabled && store.activeAiId === 'claude-code-mcp') {
    mcpPollTimer = setInterval(async () => {
      try {
        const updates = await bridge.readSessionLiveQueue(sessionId);
        for (const item of updates) {
          useAppStore.getState().updateSegmentTranslation(sessionId, item.segmentId, item.translation);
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
      const s = useAppStore.getState();
      s.setAudioLevels(mic, sys);
      s.setRecordingDurationMs(durationMs);
    },
    onChunk: (chunk) => {
      void handleAudioChunk(chunk);
    },
  });
}

export async function pauseRecordingSession(): Promise<void> {
  const store = useAppStore.getState();
  if (store.recordingStatus !== 'recording') return;
  await getPlatformBridge().pauseCapture();
  store.setRecordingStatus('paused');
}

export async function resumeRecordingSession(): Promise<void> {
  const store = useAppStore.getState();
  if (store.recordingStatus !== 'paused') return;
  await getPlatformBridge().resumeCapture();
  store.setRecordingStatus('recording');
}

export async function stopRecordingSession(): Promise<void> {
  const store = useAppStore.getState();
  if (store.recordingStatus === 'idle') return;
  const bridge = getPlatformBridge();

  if (mcpPollTimer) {
    clearInterval(mcpPollTimer);
    mcpPollTimer = null;
  }

  const { wavBytes, wavPath, durationMs } = await bridge.stopCapture();
  store.setRecordingStatus('idle');
  store.setAudioLevels(0, 0);

  if (bridge.isDesktop) {
    await bridge.setOverlayVisible(false, false);
  }

  const currentId = store.activeSessionId;
  if (!currentId) return;

  await saveWavToBrowserDb(currentId, wavBytes);

  const latestSession = useAppStore.getState().sessions.find((s) => s.id === currentId);
  if (latestSession) {
    const updated: RecordingSession = {
      ...latestSession,
      durationMs: Math.max(durationMs, latestSession.durationMs),
      wavPath,
      wavSizeBytes: wavBytes.byteLength,
    };
    useAppStore.getState().upsertSession(updated);
    await bridge.saveSessionData(currentId, JSON.stringify(updated, null, 2), wavBytes);
  }
}

async function handleAudioChunk(chunk: PlatformAudioChunkEvent): Promise<void> {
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
      const res = await transcribeAudioChunk(
        {
          providerId: state.activeSttId,
          config: state.sttConfigs[state.activeSttId],
          language: state.settings.sourceLanguage,
          wav16kMono: wav16k,
        },
        bridge,
      );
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

      const latest = useAppStore.getState().sessions.find((s) => s.id === chunk.sessionId);
      if (latest) {
        await bridge.saveSessionData(chunk.sessionId, JSON.stringify(latest, null, 2));
      }

      // 若同时开启了实时 AI 翻译（非 MCP 阻塞模式）
      if (
        state.settings.liveTranslateEnabled &&
        caps.aiReady &&
        state.activeAiId !== 'claude-code-mcp'
      ) {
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
        if (translation) {
          useAppStore.getState().updateSegmentTranslation(chunk.sessionId, seg.id, translation);
        }
      }
    } catch {
      // 单切片瞬时失败不中断录音主流程
    }
    return;
  }

  // 路径 2：未配 STT，但配置了支持原生音频多模态的 AI 且开启了实时翻译 -> 直传音频切片实时翻译
  if (state.settings.liveTranslateEnabled && caps.aiReady && caps.aiMultimodal) {
    try {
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
    } catch {
      // 忽略单切片直传异常
    }
  }
}
