import { describe, expect, it } from 'vitest';
import {
  chooseVoiceMp3BitrateKbps,
  encodeWavBlobToAdaptiveMonoMp3,
  encodeWavToAdaptiveMonoMp3,
  estimateAdaptiveMp3Bytes,
  MAX_INLINE_MP3_BYTES,
} from './mp3-encoder';
import { encodeStereoWav, parseWavDataHeader } from './wav-encoder';
import {
  resolvePrimaryAiDisplay,
  resolvePrimarySttDisplay,
} from '../provider-registry';
import {
  createInitialAiConfigs,
  createInitialSearchConfigs,
  createInitialSttConfigs,
  DEFAULT_WEB_SEARCH_SETTINGS,
  getDefaultSttProvider,
} from '../../store/persistence';
import { DEFAULT_AI_PROVIDER } from '../../config/ai-providers';

describe('adaptive mono MP3 encoder for 2-hour inline summaries', () => {
  it('selects 32/24/16 kbps tiers and stays below Gemini/OpenAI inline limit at 2 hours', () => {
    expect(chooseVoiceMp3BitrateKbps(10 * 60)).toBe(32);
    expect(chooseVoiceMp3BitrateKbps(60 * 60)).toBe(32);
    expect(chooseVoiceMp3BitrateKbps(70 * 60)).toBe(24);
    expect(chooseVoiceMp3BitrateKbps(80 * 60)).toBe(24);
    expect(chooseVoiceMp3BitrateKbps(90 * 60)).toBe(16);
    expect(chooseVoiceMp3BitrateKbps(120 * 60)).toBe(16);

    const twoHourEst = estimateAdaptiveMp3Bytes(2 * 60 * 60 * 1000);
    expect(twoHourEst).toBeLessThan(MAX_INLINE_MP3_BYTES);
    // Base64 inflation (4/3) must remain under Gemini 20MB inlineData hard cap
    expect(Math.ceil((twoHourEst * 4) / 3)).toBeLessThan(20 * 1024 * 1024);
  });

  it('encodes 16kHz stereo WAV into valid compact mono MP3 frames', async () => {
    const sampleRate = 16000;
    const frames = sampleRate * 2; // 2 seconds
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      left[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.4;
      right[i] = Math.sin((2 * Math.PI * 660 * i) / sampleRate) * 0.2;
    }
    const stereoWav = encodeStereoWav(left, right, sampleRate);
    const result = await encodeWavToAdaptiveMonoMp3(stereoWav);

    expect(result.bitrateKbps).toBe(32);
    expect(result.durationSec).toBeCloseTo(2, 1);
    expect(result.bytes.byteLength).toBeGreaterThan(2000);
    // 2s 16kHz stereo WAV is ~128KB; 2s 32kbps mono MP3 is ~8KB (< 1/10th)
    expect(result.bytes.byteLength).toBeLessThan(stereoWav.byteLength / 8);
    // Valid MPEG Layer III frame sync (0xFF followed by 0xE0..0xFF)
    expect(result.bytes[0]).toBe(0xff);
    expect((result.bytes[1] & 0xe0) === 0xe0).toBe(true);
  });

  it('streams Blob WAV encoding for both 16kHz and legacy 48kHz stereo recordings and parses extended WAV headers', async () => {
    const sampleRate = 48000;
    const frames = sampleRate; // 1 second at legacy 48kHz
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      left[i] = Math.sin((2 * Math.PI * 500 * i) / sampleRate) * 0.35;
      right[i] = Math.sin((2 * Math.PI * 750 * i) / sampleRate) * 0.25;
    }
    const wav48k = encodeStereoWav(left, right, sampleRate);
    const header = parseWavDataHeader(wav48k);
    expect(header).not.toBeNull();
    expect(header!.sampleRate).toBe(48000);
    expect(header!.channels).toBe(2);
    expect(header!.dataOffset).toBe(44);

    const blob = new Blob([wav48k.buffer as ArrayBuffer], { type: 'audio/wav' });
    const streamed = await encodeWavBlobToAdaptiveMonoMp3(blob);
    expect(streamed.bitrateKbps).toBe(32);
    expect(streamed.durationSec).toBeCloseTo(1, 1);
    expect(streamed.bytes[0]).toBe(0xff);
    expect((streamed.bytes[1] & 0xe0) === 0xe0).toBe(true);
  });
});

describe('Studio initial unconfigured STT & Model display state', () => {
  it('shows 未配置 with no local/multimodal badges when initial chains are empty', () => {
    const freshDesktopSlice = {
      sttEnabled: true,
      activeSttId: getDefaultSttProvider(true),
      sttConfigs: createInitialSttConfigs(true),
      customSttProviders: [],
      sttFailoverChain: [],
      aiEnabled: true,
      activeAiId: DEFAULT_AI_PROVIDER,
      aiConfigs: createInitialAiConfigs(),
      customAiProviders: [],
      aiFailoverChain: [],
      searchConfigs: createInitialSearchConfigs(),
      customSearchProviders: [],
      searchFailoverChain: [],
      settings: { webSearch: DEFAULT_WEB_SEARCH_SETTINGS },
    };

    const sttDisp = resolvePrimarySttDisplay(freshDesktopSlice, true);
    expect(sttDisp.ready).toBe(false);
    expect(sttDisp.name).toBe('未配置');
    expect(sttDisp.isLocal).toBe(false);
    expect(sttDisp.backupCount).toBe(0);

    const aiDisp = resolvePrimaryAiDisplay(freshDesktopSlice, true);
    expect(aiDisp.ready).toBe(false);
    expect(aiDisp.name).toBe('未配置');
    expect(aiDisp.isLocal).toBe(false);
    expect(aiDisp.aiMultimodal).toBe(false);
    expect(aiDisp.backupCount).toBe(0);
  });
});
