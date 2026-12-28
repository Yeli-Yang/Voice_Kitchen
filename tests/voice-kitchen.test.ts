import { describe, expect, it } from 'vitest';
import { AI_PROVIDERS, resolveAiAudioMultimodal } from '../src/config/ai-providers';
import {
  SUPPORTED_LANGUAGES,
  getLanguageOption,
  normalizeLanguageCode,
} from '../src/config/languages';
import { DEFAULT_STT_PROVIDER, STT_PROVIDERS } from '../src/config/stt-providers';
import { BUILTIN_TEMPLATES } from '../src/config/templates';
import { parseSseChatContent } from '../src/services/ai/ai-client';
import { encodeMono16kWav, encodeStereoWav, inferSpeakerRole } from '../src/services/audio/wav-encoder';
import { buildMarkdownTranscript } from '../src/services/export/text-export';
import { buildAzureSttUrl } from '../src/services/stt/azure';
import { evaluateStoreCapabilities, useAppStore } from '../src/store/app-store';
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
      'wanwu-stt',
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

  it('provides complete natural phrase descriptions on every STT and AI provider', () => {
    for (const p of STT_PROVIDERS) {
      expect([...p.shortDesc].length).toBeGreaterThanOrEqual(6);
      expect([...p.shortDesc].length).toBeLessThanOrEqual(24);
    }
    for (const p of AI_PROVIDERS) {
      expect([...p.shortDesc].length).toBeGreaterThanOrEqual(6);
      expect([...p.shortDesc].length).toBeLessThanOrEqual(24);
    }
  });

  it('supports all 4 required languages (zh-CN, en-US, it-IT, ja-JP) and normalizes legacy accents', () => {
    expect(SUPPORTED_LANGUAGES.map((l) => l.code)).toEqual([
      'zh-CN',
      'en-US',
      'it-IT',
      'ja-JP',
    ]);
    expect(SUPPORTED_LANGUAGES.map((l) => l.name)).toEqual([
      '中文',
      '英语',
      '意大利语',
      '日语',
    ]);
    expect(normalizeLanguageCode('en-GB')).toBe('en-US');
    expect(normalizeLanguageCode('en-IN')).toBe('en-US');
    expect(getLanguageOption('en-IN').code).toBe('en-US');
    expect(getLanguageOption('en-GB').name).toBe('英语');
  });

  it('gracefully degrades across the 3 independent subsystems', () => {
    const baseState = useAppStore.getState();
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

    const makeSlice = (overrides: Partial<typeof baseState>) => ({
      ...baseState,
      customSttProviders: [],
      customAiProviders: [],
      customSearchProviders: [],
      sttFailoverChain: [],
      aiFailoverChain: [],
      searchFailoverChain: [],
      ...overrides,
    });

    // 1. 仅录音
    const recOnly = evaluateStoreCapabilities(
      makeSlice({
        sttEnabled: false,
        activeSttId: 'azure-china',
        sttConfigs: { ...baseState.sttConfigs, 'azure-china': emptyCfg },
        aiEnabled: false,
        activeAiId: 'claude',
        aiConfigs: { ...baseState.aiConfigs, claude: emptyAiCfg },
      }),
      true,
    );
    expect(recOnly.recordingReady).toBe(true);
    expect(recOnly.sttReady).toBe(false);
    expect(recOnly.aiReady).toBe(false);

    // 2. 仅 AI（未填模型名 -> 未就绪；填入具体模型 -> 多模态就绪）
    const aiNoModel = evaluateStoreCapabilities(
      makeSlice({
        sttEnabled: false,
        activeSttId: 'azure-china',
        sttConfigs: { ...baseState.sttConfigs, 'azure-china': emptyCfg },
        aiEnabled: true,
        activeAiId: 'gemini',
        aiConfigs: { ...baseState.aiConfigs, gemini: { ...emptyAiCfg, apiKey: 'test-key' } },
      }),
      false,
    );
    expect(aiNoModel.aiReady).toBe(false);
    expect(aiNoModel.aiMultimodal).toBe(false);

    const aiMultimodalOnly = evaluateStoreCapabilities(
      makeSlice({
        sttEnabled: false,
        activeSttId: 'azure-china',
        sttConfigs: { ...baseState.sttConfigs, 'azure-china': emptyCfg },
        aiEnabled: true,
        activeAiId: 'gemini',
        aiFailoverChain: ['gemini'],
        aiConfigs: {
          ...baseState.aiConfigs,
          gemini: { ...emptyAiCfg, apiKey: 'test-key', model: 'gemini-2.5-flash' },
        },
      }),
      false,
    );
    expect(aiMultimodalOnly.sttReady).toBe(false);
    expect(aiMultimodalOnly.aiReady).toBe(true);
    expect(aiMultimodalOnly.aiMultimodal).toBe(true);

    // 2b. 默认目标语言均初始化为中文，且云端 AI/STT 模型名均置空（内置 local-whisper 保留离线模型名）
    const initialState = useAppStore.getState();
    expect(initialState.settings.targetLanguage).toBe('zh-CN');
    expect(initialState.settings.summaryTargetLanguage).toBe('zh-CN');
    expect(initialState.aiConfigs.openai.model).toBe('');
    expect(initialState.aiConfigs.gemini.model).toBe('');
    expect(initialState.sttConfigs.groq.model).toBe('');
    expect(initialState.sttConfigs.openai.model).toBe('');
    expect(initialState.sttConfigs['local-whisper'].model).toBe('ggml-base-q5_1');

    // 3. 仅 STT 无 AI（要求云端模型名非空才就绪）
    const sttMissingModel = evaluateStoreCapabilities(
      makeSlice({
        sttEnabled: true,
        activeSttId: 'groq',
        sttFailoverChain: ['groq'],
        sttConfigs: { ...baseState.sttConfigs, groq: { ...emptyCfg, apiKey: 'gsk_123', model: '' } },
        aiEnabled: false,
        activeAiId: 'openai',
        aiConfigs: { ...baseState.aiConfigs, openai: emptyAiCfg },
      }),
      false,
    );
    expect(sttMissingModel.sttReady).toBe(false);

    const sttOnly = evaluateStoreCapabilities(
      makeSlice({
        sttEnabled: true,
        activeSttId: 'groq',
        sttFailoverChain: ['groq'],
        sttConfigs: {
          ...baseState.sttConfigs,
          groq: { ...emptyCfg, apiKey: 'gsk_123', model: 'whisper-large-v3-turbo' },
        },
        aiEnabled: false,
        activeAiId: 'openai',
        aiConfigs: { ...baseState.aiConfigs, openai: emptyAiCfg },
      }),
      false,
    );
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

  it('exports STT transcript to Markdown (.md)', () => {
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
    expect(md).toContain('Let us confirm the cross-platform release progress today.');
  });

  it('includes the 4 builtin templates (通用会议, 技术支持, ELI5 & 疑难排查 Prompt) with exact required sections', () => {
    expect(BUILTIN_TEMPLATES.map((t) => t.id)).toEqual([
      'general-meeting',
      'tech-support',
      'eli5-simple',
      'unresolved-investigate-prompt',
    ]);
    const [meeting, support, eli5, investigate] = BUILTIN_TEMPLATES;

    expect(meeting.name).toBe('通用会议');
    expect(meeting.prompt).toContain('1. 核心结论');
    expect(meeting.prompt).toContain('140字以内');
    expect(meeting.prompt).toContain('2. 会议基本信息');
    expect(meeting.prompt).toContain('3. 关键议题和共识');
    expect(meeting.prompt).toContain('4. 会议讨论详情');
    expect(meeting.prompt).toContain('5. 待办事项');
    expect(meeting.prompt).toContain('SMART 原则');
    expect(meeting.prompt).toContain('6. 遗留和搁置议题');
    expect(meeting.prompt).toContain('7. 其他');

    expect(support.name).toBe('技术支持');
    expect(support.prompt).toContain('Hi XXX,');
    expect(support.prompt).toContain('问题描述：');
    expect(support.prompt).toContain('排查过程：');
    expect(support.prompt).toContain('排查结论：');
    expect(support.prompt).toContain('下一步：');
    expect(support.prompt).toContain('===========');
    expect(support.prompt).toContain('由我方提出的排查/讨论过程');
    expect(support.prompt).toContain('避免使用“确认/确定”');
    expect(support.prompt).toContain('对对方统一称呼为您、您们');
    expect(support.prompt).toContain('docs.azure.cn');
    expect(support.prompt).toContain('[[KEYFRAME:#1]]');
    expect(support.prompt).toContain('官方文档');
    expect(support.prompt).toContain('提醒删除或提醒收费');

    expect(eli5.name).toBe('ELI5');
    expect(eli5.isBuiltin).toBe(true);
    expect(eli5.prompt).toContain('1. 一句话讲明白');
    expect(eli5.prompt).toContain('2. 用生活中的例子打个比方');
    expect(eli5.prompt).toContain('3. 分步骤捋清楚');
    expect(eli5.prompt).toContain('4. 听不懂的黑话翻译');
    expect(eli5.prompt).toContain('5. 接下来要干嘛');
    expect(eli5.prompt).not.toContain('{{content}}');

    expect(investigate.name).toBe('疑难排查 Prompt');
    expect(investigate.isBuiltin).toBe(true);
    expect(investigate.prompt).toContain('一、会议背景与已知线索');
    expect(investigate.prompt).toContain('二、待排查的未解决问题清单');
    expect(investigate.prompt).toContain('公开参考资料（联网检索）');
    expect(investigate.prompt).toContain('需要内部数据库重点核查');
    expect(investigate.prompt).toContain('[[KEYFRAME:#1]]');
    expect(investigate.prompt).toContain('三、请你按以下格式输出排查结果');
    expect(investigate.prompt).not.toContain('{{content}}');
  });

  it('provides azure-china metadata, builds dynamic region URLs, and detects quiet mic audio', () => {
    const azureCn = STT_PROVIDERS.find((p) => p.id === 'azure-china')!;
    expect(azureCn.shortDesc).toContain('免费');
    expect(buildAzureSttUrl('azure-china', 'chinanorth3', '', 'zh-CN')).toBe(
      'https://chinanorth3.stt.speech.azure.cn/speech/recognition/conversation/cognitiveservices/v1?language=zh-CN&format=detailed',
    );
    expect(
      buildAzureSttUrl('azure-china', 'chinanorth3', 'https://mycustom.cognitiveservices.azure.cn', 'en-US'),
    ).toBe(
      'https://mycustom.cognitiveservices.azure.cn/speech/recognition/conversation/cognitiveservices/v1?language=en-US&format=detailed',
    );

    const quietMic = new Float32Array(1600).fill(0.002);
    const silence = new Float32Array(1600).fill(0);
    expect(inferSpeakerRole(quietMic, silence)).toBe('me');
  });

  it('accurately resolves AI audio multimodal support by official model specs and parses Qwen-Omni SSE', () => {
    expect(resolveAiAudioMultimodal('gemini', { model: 'gemini-2.5-flash' })).toBe(true);
    expect(resolveAiAudioMultimodal('openai', { model: 'gpt-4o-audio-preview' })).toBe(true);
    expect(resolveAiAudioMultimodal('openai', { model: 'gpt-4o' })).toBe(false);
    expect(resolveAiAudioMultimodal('mistral', { model: 'voxtral-small-latest' })).toBe(true);
    expect(resolveAiAudioMultimodal('mistral', { model: 'mistral-large-latest' })).toBe(false);
    expect(resolveAiAudioMultimodal('qwen-omni', { model: 'qwen-omni-turbo' })).toBe(true);
    expect(resolveAiAudioMultimodal('claude', { model: 'claude-sonnet-4-20250514' })).toBe(false);
    expect(resolveAiAudioMultimodal('deepseek', { model: 'deepseek-chat' })).toBe(false);
    expect(resolveAiAudioMultimodal('groq', { model: 'llama-3.3-70b-versatile' })).toBe(false);
    expect(resolveAiAudioMultimodal('xai', { model: 'grok-3-fast' })).toBe(false);
    expect(
      resolveAiAudioMultimodal('ollama', { model: 'qwen2.5:7b', supportsAudioMultimodalOverride: false }),
    ).toBe(false);
    expect(
      resolveAiAudioMultimodal('custom-openai', { model: 'custom-audio', supportsAudioMultimodalOverride: true }),
    ).toBe(true);

    const ssePayload = [
      'data: {"choices":[{"delta":{"content":"你好，"}}]}',
      'data: {"choices":[{"delta":{"content":"测试成功"}}]}',
      'data: [DONE]',
    ].join('\n');
    expect(parseSseChatContent(ssePayload)).toBe('你好，测试成功');
  });
});
