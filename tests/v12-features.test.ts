import { describe, expect, it } from 'vitest';
import { compareSemver } from '../src/services/updater';
import { buildAzureStreamingHost, buildAzureStsTokenUrl } from '../src/services/stt/azure';
import { extractSpeakerIdFromJson } from '../src/services/stt/openai-compat';
import {
  OfflineVoiceprintClusterer,
  clusterVoiceprintsBatch,
  extractVoiceprintEmbedding,
} from '../src/services/audio/voiceprint-clusterer';

function synthesizeSpeakerAudio(
  f0Hz: number,
  formantHz: number,
  durationSec = 1.4,
  phaseOffset = 0,
): Float32Array {
  const sampleRate = 16000;
  const len = Math.floor(sampleRate * durationSec);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    const vibrato = Math.sin(2 * Math.PI * 3.5 * t) * 1.5;
    const f0 = f0Hz + vibrato;
    const glottal =
      Math.sin(2 * Math.PI * f0 * t + phaseOffset) +
      0.65 * Math.sin(2 * Math.PI * f0 * 2 * t + phaseOffset) +
      0.4 * Math.sin(2 * Math.PI * f0 * 3 * t) +
      0.35 * Math.sin(2 * Math.PI * formantHz * t) +
      0.22 * Math.sin(2 * Math.PI * (formantHz * 1.7) * t);
    const envelope = 0.28 + 0.08 * Math.sin(2 * Math.PI * 2.2 * t);
    out[i] = Math.max(-0.95, Math.min(0.95, (glottal / 2.6) * envelope));
  }
  return out;
}

describe('v1.2 Updater, Azure Streaming & Offline Voiceprint Clustering', () => {
  it('compares semantic versions accurately', () => {
    expect(compareSemver('1.2.0', '1.1.1')).toBe(1);
    expect(compareSemver('v1.1.1', '1.1.1')).toBe(0);
    expect(compareSemver('1.1.0', '1.1.1')).toBe(-1);
    expect(compareSemver('v2.0.0-rc.1', '1.9.9')).toBe(1);
  });

  it('builds Azure STS token and WSS streaming hosts for China and Global clouds', () => {
    expect(buildAzureStsTokenUrl('azure-china', 'chinaeast2', '')).toBe(
      'https://chinaeast2.api.cognitive.azure.cn/sts/v1.0/issueToken',
    );
    expect(buildAzureStsTokenUrl('azure-global', 'eastus', '')).toBe(
      'https://eastus.api.cognitive.microsoft.com/sts/v1.0/issueToken',
    );
    expect(
      buildAzureStsTokenUrl(
        'azure-china',
        'chinaeast2',
        'https://chinanorth3.stt.speech.azure.cn',
      ),
    ).toBe('https://chinanorth3.api.cognitive.azure.cn/sts/v1.0/issueToken');

    expect(buildAzureStreamingHost('azure-china', 'chinaeast2', '')).toBe(
      'wss://chinaeast2.stt.speech.azure.cn',
    );
    expect(buildAzureStreamingHost('azure-global', 'japaneast', '')).toBe(
      'wss://japaneast.stt.speech.microsoft.com',
    );
  });

  it('extracts voiceprints and separates two distinct speakers in both online and batch clustering', () => {
    const lowSpeakerA1 = synthesizeSpeakerAudio(115, 520, 1.5, 0.1);
    const lowSpeakerA2 = synthesizeSpeakerAudio(118, 535, 1.5, 0.4);
    const highSpeakerB1 = synthesizeSpeakerAudio(255, 1380, 1.5, 0.2);
    const highSpeakerB2 = synthesizeSpeakerAudio(250, 1350, 1.5, 0.5);

    expect(extractVoiceprintEmbedding(lowSpeakerA1)).not.toBeNull();
    expect(extractVoiceprintEmbedding(highSpeakerB1)).not.toBeNull();

    const online = new OfflineVoiceprintClusterer({ similarityThreshold: 0.78, maxSpeakers: 6 });
    const r1 = online.assignSpeaker(lowSpeakerA1, 0, 1500);
    const r2 = online.assignSpeaker(highSpeakerB1, 1800, 3300);
    const r3 = online.assignSpeaker(lowSpeakerA2, 3600, 5100);
    const r4 = online.assignSpeaker(highSpeakerB2, 5400, 6900);

    expect(r1.speakerId).toBe('remote-1');
    expect(r2.speakerId).toBe('remote-2');
    expect(r3.speakerId).toBe(r1.speakerId);
    expect(r4.speakerId).toBe(r2.speakerId);

    const batch = clusterVoiceprintsBatch([
      { samples16k: lowSpeakerA1, startMs: 0, endMs: 1500 },
      { samples16k: highSpeakerB1, startMs: 1800, endMs: 3300 },
      { samples16k: lowSpeakerA2, startMs: 3600, endMs: 5100 },
      { samples16k: highSpeakerB2, startMs: 5400, endMs: 6900 },
    ]);

    expect(batch).toHaveLength(4);
    expect(batch[0].speakerId).toBe('remote-1');
    expect(batch[1].speakerId).toBe('remote-2');
    expect(batch[2].speakerId).toBe(batch[0].speakerId);
    expect(batch[3].speakerId).toBe(batch[1].speakerId);
  });

  it('extracts speaker / speaker_id from OpenAI-compatible and faster-whisper responses', () => {
    expect(extractSpeakerIdFromJson({ text: 'hello', speaker: 'SPEAKER_01' })).toBe('SPEAKER_01');
    expect(extractSpeakerIdFromJson({ text: 'hello', speaker_id: 'Guest-2' })).toBe('Guest-2');
    expect(
      extractSpeakerIdFromJson({ text: 'hi', segments: [{ speaker: 'spk_0' }] }),
    ).toBe('spk_0');
    expect(
      extractSpeakerIdFromJson({ text: 'hi', words: [{ speaker_id: 2 }] }),
    ).toBe('2');
    expect(extractSpeakerIdFromJson({ text: 'hi', speaker: 'unknown' })).toBeUndefined();
    expect(extractSpeakerIdFromJson({ text: 'hi', speaker: '   ' })).toBeUndefined();
  });
});
