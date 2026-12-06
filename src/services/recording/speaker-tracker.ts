import { useAppStore } from '../../store/app-store';
import { OfflineVoiceprintClusterer } from '../audio/voiceprint-clusterer';

const SYS_RING_MAX_SAMPLES = 16000 * 16;

export interface SpeakerTracker {
  reset: () => void;
  appendSysSamples: (samples: Float32Array, timestampMs: number) => void;
  sliceRecentSys: (durationMs: number) => Float32Array;
  resolveRemoteSpeakerIdentity: (params: {
    sessionId: string;
    cloudSpeakerId?: string;
    samples16k?: Float32Array;
    startMs: number;
    endMs: number;
    useVoiceprint: boolean;
  }) => { speakerId: string; speakerLabel: string };
}

/**
 * 封装系统音轨环形声纹缓冲、云端 Diarization 映射与离线声纹聚类状态。
 */
export function createSpeakerTracker(): SpeakerTracker {
  const remoteVoiceprintClusterer = new OfflineVoiceprintClusterer({
    similarityThreshold: 0.78,
    maxSpeakers: 6,
    labelPrefix: '对方',
  });
  const cloudSpeakerMap = new Map<string, { speakerId: string; speakerLabel: string }>();
  let sysStreamingRing = new Float32Array(0);
  let sysStreamingRingEndMs = 0;

  return {
    reset() {
      remoteVoiceprintClusterer.reset();
      cloudSpeakerMap.clear();
      sysStreamingRing = new Float32Array(0);
      sysStreamingRingEndMs = 0;
    },

    appendSysSamples(samples: Float32Array, timestampMs: number) {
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
    },

    sliceRecentSys(durationMs: number): Float32Array {
      if (sysStreamingRing.length === 0) return sysStreamingRing;
      const wantSamples = Math.min(
        sysStreamingRing.length,
        Math.max(16000, Math.round((Math.max(1000, durationMs) / 1000) * 16000)),
      );
      return sysStreamingRing.subarray(sysStreamingRing.length - wantSamples);
    },

    resolveRemoteSpeakerIdentity(params) {
      const session = useAppStore.getState().sessions.find((s) => s.id === params.sessionId);
      if (params.cloudSpeakerId) {
        let mapped = cloudSpeakerMap.get(params.cloudSpeakerId);
        if (!mapped) {
          const idx = cloudSpeakerMap.size + 1;
          mapped = { speakerId: `remote-${idx}`, speakerLabel: `对方 ${idx}` };
          cloudSpeakerMap.set(params.cloudSpeakerId, mapped);
          useAppStore
            .getState()
            .registerSpeakerName(params.sessionId, mapped.speakerId, mapped.speakerLabel);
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
    },
  };
}
