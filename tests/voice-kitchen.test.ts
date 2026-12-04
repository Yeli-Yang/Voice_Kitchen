import { describe, expect, it } from 'vitest';
import { AI_PROVIDERS } from '../src/config/ai-providers';
import { SUPPORTED_LANGUAGES } from '../src/config/languages';
import { DEFAULT_STT_PROVIDER, STT_PROVIDERS } from '../src/config/stt-providers';
import { encodeMono16kWav, encodeStereoWav, inferSpeakerRole } from '../src/services/audio/wav-encoder';
import { buildDocxTranscript, buildMarkdownTranscript } from '../src/services/export/text-export';
import { evaluateCapabilities } from '../src/store/app-store';
import type { RecordingSession } from '../src/types/domain';

describe('Voice Kitchen Domain & Registry Guarantees', () => {
  it('defaults STT provider to azure-china and includes all 17 required providers', () => {
    expect(DEFAULT_STT_PROVIDER).toBe('azure-china');
    const ids = STT_PROVIDERS.map((p) => p.id);
    expect(ids).toEqual([
      'azure-china',
      'azure-global',
      'local-whisper',
      'faster-whisper',
      'groq',
      'openai',
      'xai',
      'elevenlabs',
      'mistral',
      'deepinfra',
      'iflytek',
      'doubao',
      'tencent',
      'qwen-audio',
      'qwen3-asr',
      'custom-api',
      'local-command',
    ]);
  });

  it('enforces <= 10 character shortDesc and explicit isFree flag on every STT and AI provider', () => {
    for (const p of STT_PROVIDERS) {
      expect([...p.shortDesc].length).toBeLessThanOrEqual(10);
      expect(typeof p.isFree).toBe('boolean');
    }
    for (const p of AI_PROVIDERS) {
      expect([...p.shortDesc].length).toBeLessThanOrEqual(10);
      expect(typeof p.isFree).toBe('boolean');
    }
  });

  it('supports all 5 required languages (zh-CN, en-US, en-GB, en-IN, it-IT)', () => {
    expect(SUPPORTED_LANGUAGES.map((l) => l.code)).toEqual([
      'zh-CN',
      'en-US',
      'en-GB',
      'en-IN',
      'it-IT',
    ]);
  });

  it('gracefully degrades across the 3 independent subsystems', () => {
    const emptyCfg = {
      enabled: false,
      apiKey: '',
      appId: '',
      apiSecret: '',
      region: '',
      endpoint: '',
      model: '',
      command: '',
    };
    const emptyAiCfg = {
      enabled: false,
      apiKey: '',
      endpoint: '',
      model: '',
      customFormat: 'openai' as const,
    };

    // 1. 仅录音
    const recOnly = evaluateCapabilities({
      sttEnabled: false,
      activeSttId: 'azure-china',
      sttConfig: emptyCfg,
      aiEnabled: false,
      activeAiId: 'claude',
      aiConfig: emptyAiCfg,
      isDesktop: true,
    });
    expect(recOnly.recordingReady).toBe(true);
    expect(recOnly.sttReady).toBe(false);
    expect(recOnly.aiReady).toBe(false);

    // 2. 仅 AI（多模态）无 STT
    const aiMultimodalOnly = evaluateCapabilities({
      sttEnabled: false,
      activeSttId: 'azure-china',
      sttConfig: emptyCfg,
      aiEnabled: true,
      activeAiId: 'gemini',
      aiConfig: { ...emptyAiCfg, apiKey: 'test-key' },
      isDesktop: false,
    });
    expect(aiMultimodalOnly.sttReady).toBe(false);
    expect(aiMultimodalOnly.aiReady).toBe(true);
    expect(aiMultimodalOnly.aiMultimodal).toBe(true);

    // 3. 仅 STT 无 AI
    const sttOnly = evaluateCapabilities({
      sttEnabled: true,
      activeSttId: 'groq',
      sttConfig: { ...emptyCfg, apiKey: 'gsk_123' },
      aiEnabled: false,
      activeAiId: 'openai',
      aiConfig: emptyAiCfg,
      isDesktop: false,
    });
    expect(sttOnly.sttReady).toBe(true);
    expect(sttOnly.aiReady).toBe(false);
  });

  it('encodes valid RIFF/WAVE stereo & mono16k WAV files and infers speaker roles', () => {
    const mic = new Float32Array(4800).fill(0.25);
    const sys = new Float32Array(4800).fill(0.01);
    const wavStereo = encodeStereoWav(mic, sys, 48000);
    expect(String.fromCharCode(...wavStereo.subarray(0, 4))).toBe('RIFF');
    expect(String.fromCharCode(...wavStereo.subarray(8, 12))).toBe('WAVE');
    expect(wavStereo.byteLength).toBe(44 + 4800 * 4);

    const wavMono = encodeMono16kWav(mic, 48000);
    expect(String.fromCharCode(...wavMono.subarray(0, 4))).toBe('RIFF');
    expect(inferSpeakerRole(mic, sys)).toBe('me');
    expect(inferSpeakerRole(sys, mic)).toBe('remote');
  });

  it('exports STT transcript to Markdown (.md) and Word (.docx)', async () => {
    const sampleSession: RecordingSession = {
      id: 'rec-test',
      title: '测试双语会议',
      createdAt: 1733280000000,
      durationMs: 12000,
      sourceLanguage: 'zh-CN',
      targetLanguage: 'en-US',
      sampleRate: 48000,
      channels: 2,
      hasSystemAudio: true,
      hasMicAudio: true,
      speakerNames: { me: '我方', remote: '对方' },
      segments: [
        {
          id: 'seg-1',
          speakerId: 'me',
          speakerLabel: '我方',
          speakerRole: 'me',
          startMs: 0,
          endMs: 4000,
          text: '今天确认一下双端发布进度。',
          translation: 'Let us confirm the cross-platform release progress today.',
        },
      ],
    };

    const md = buildMarkdownTranscript(sampleSession);
    expect(md).toContain('# 测试双语会议');
    expect(md).toContain('我方');

    const docxBytes = await buildDocxTranscript(sampleSession);
    // DOCX is a ZIP container starting with 'PK'
    expect(docxBytes[0]).toBe(0x50);
    expect(docxBytes[1]).toBe(0x4b);
    expect(docxBytes.byteLength).toBeGreaterThan(500);
  });
});
