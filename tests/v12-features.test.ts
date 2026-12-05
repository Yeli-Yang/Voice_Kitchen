import { describe, expect, it } from 'vitest';
import { compareSemver } from '../src/services/updater';
import {
  buildAzureStreamingHost,
  buildAzureStsTokenUrl,
  resolveAzureStreamingTarget,
} from '../src/services/stt/azure';
import { extractSpeakerIdFromJson } from '../src/services/stt/openai-compat';
import { BUILTIN_TEMPLATES } from '../src/config/templates';
import { parseSummaryTitleTag, summarizeSessionWithAi } from '../src/services/ai/ai-client';
import {
  deriveSttModelsEndpoint,
  parseSttDiscoveredModels,
} from '../src/services/stt/model-discovery';
import { extractTitleFromSummary } from '../src/services/summary-controller';
import type { PlatformBridge } from '../src/services/platform/platform-bridge';
import { mergePersistedTemplates, useAppStore } from '../src/store/app-store';
import { formatHttpProviderError } from '../src/utils/http-error';
import type { RecordingSession, SttProviderConfig } from '../src/types/domain';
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
    expect(resolveAzureStreamingTarget('azure-china', 'chinaeast2', '')).toEqual({
      region: 'chinaeast2',
      wssHost: 'wss://chinaeast2.stt.speech.azure.cn',
      isStandardCloudHost: true,
    });
    expect(resolveAzureStreamingTarget('azure-global', 'japaneast', '')).toEqual({
      region: 'japaneast',
      wssHost: 'wss://japaneast.stt.speech.microsoft.com',
      isStandardCloudHost: true,
    });
    expect(
      resolveAzureStreamingTarget('azure-china', 'chinaeast2', 'https://stt-proxy.internal:8443'),
    ).toEqual({
      region: 'chinaeast2',
      wssHost: 'wss://stt-proxy.internal:8443',
      isStandardCloudHost: false,
    });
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

  it('derives STT /models endpoints, prioritizes speech models, and unifies HTTP error formatting', () => {
    const baseCfg: SttProviderConfig = {
      enabled: true,
      apiKey: 'sk-test',
      appId: '',
      apiSecret: '',
      region: '',
      endpoint: '',
      model: '',
      command: '',
    };

    expect(deriveSttModelsEndpoint('openai', baseCfg)?.url).toBe('https://api.openai.com/v1/models');
    expect(deriveSttModelsEndpoint('groq', baseCfg)?.url).toBe('https://api.groq.com/openai/v1/models');
    expect(deriveSttModelsEndpoint('qwen3-asr', baseCfg)?.url).toBe(
      'https://dashscope.aliyuncs.com/compatible-mode/v1/models',
    );
    expect(deriveSttModelsEndpoint('elevenlabs', baseCfg)).toEqual({
      url: 'https://api.elevenlabs.io/v1/models',
      headers: { 'xi-api-key': 'sk-test' },
      kind: 'elevenlabs',
    });
    expect(
      deriveSttModelsEndpoint('faster-whisper', {
        ...baseCfg,
        apiKey: '',
        endpoint: 'http://127.0.0.1:8000/v1/audio/transcriptions',
      })?.url,
    ).toBe('http://127.0.0.1:8000/v1/models');

    const openaiParsed = parseSttDiscoveredModels(
      'openai',
      JSON.stringify({
        data: [
          { id: 'gpt-4o-mini' },
          { id: 'whisper-1' },
          { id: 'gpt-4o-transcribe' },
          { id: 'custom-proxy-model' },
        ],
      }),
      'openai',
    );
    expect(openaiParsed[0].id).toBe('gpt-4o-transcribe');
    expect(openaiParsed[1].id).toBe('whisper-1');
    expect(openaiParsed.some((m) => m.id === 'custom-proxy-model')).toBe(true);

    const elevenParsed = parseSttDiscoveredModels(
      'elevenlabs',
      JSON.stringify([
        { model_id: 'eleven_multilingual_v2', can_do_speech_to_text: false },
        { model_id: 'scribe_v2', can_do_speech_to_text: true },
      ]),
      'elevenlabs',
    );
    expect(elevenParsed[0]).toMatchObject({ id: 'scribe_v2', isSpeechModel: true });

    expect(formatHttpProviderError('Groq Whisper', 401, 'bad key')).toContain('鉴权失败 (401)');
    expect(formatHttpProviderError('OpenAI STT', 429, 'rate limit')).toContain('请求受限 (429)');
    expect(formatHttpProviderError('Azure STT', 500, 'err')).toContain('请求失败 (500)');
  });

  it('extracts concise recording titles from summaries and manages template tags / clearSessions', () => {
    expect(
      extractTitleFromSummary('**主题**：Q4 云架构降本评审\n\n## 1. 核心结论\n同意下周切换。'),
    ).toBe('Q4 云架构降本评审');

    expect(
      extractTitleFromSummary(
        'Hi XXX,\n\n感谢您的时间。请参考如下会议小结：\n\n问题描述：\n===========\nAzure Speech SDK 流式识别返回 1006 断连。',
      ),
    ).toBe('Azure Speech SDK 流式识别返回 1006 断连');

    expect(
      extractTitleFromSummary(
        '## 1. 核心结论\n本次会议主要讨论了客户端跨平台自动更新上线计划，并确定周五发布。',
      ),
    ).toBe('客户端跨平台自动更新上线计划');

    expect(
      extractTitleFromSummary(
        '## 1. 一句话讲明白\n大家决定给录音软件加上手机蓝牙耳机自动重连，不用再重启录音了。',
      ),
    ).toBe('大家决定给录音软件加上手机蓝牙耳机自动重连');

    const prevSessions = useAppStore.getState().sessions;
    const prevActive = useAppStore.getState().activeSessionId;

    const makeSession = (id: string, title: string): RecordingSession => ({
      id,
      title,
      createdAt: Date.now(),
      durationMs: 10000,
      sourceLanguage: 'zh-CN',
      targetLanguage: 'zh-CN',
      sampleRate: 48000,
      channels: 2,
      hasSystemAudio: true,
      hasMicAudio: true,
      segments: [],
      speakerNames: { me: '我方', remote: '对方' },
    });

    try {
      useAppStore.getState().setSessions([
        makeSession('rec-auto-1', '录音 2026-12-05 16.30'),
        makeSession('rec-manual-2', '我的自定义重要会议'),
      ]);
      useAppStore.getState().setActiveSessionId('rec-auto-1');

      useAppStore.getState().updateSessionSummary(
        'rec-auto-1',
        '## 1. 核心结论\n确定下周部署新版语音模块。',
        'general-meeting',
        'transcript-text',
        'zh-CN',
        { templateName: '通用会议', autoTitle: '新版语音模块部署规划' },
      );

      useAppStore.getState().updateSessionSummary(
        'rec-manual-2',
        'Hi XXX',
        'tech-support',
        'transcript-text',
        'zh-CN',
        { templateName: '技术支持', autoTitle: '不应覆盖手工标题' },
      );

      const s1 = useAppStore.getState().sessions.find((s) => s.id === 'rec-auto-1')!;
      const s2 = useAppStore.getState().sessions.find((s) => s.id === 'rec-manual-2')!;
      expect(s1.title).toBe('新版语音模块部署规划');
      expect(s1.summaryTemplateName).toBe('通用会议');
      expect(s2.title).toBe('我的自定义重要会议');
      expect(s2.summaryTemplateName).toBe('技术支持');

      // 再次生成总结时，若曾为自动标题可更新；若用户后续手工重命名则锁定不再覆盖
      useAppStore.getState().updateSessionSummary(
        'rec-auto-1',
        '新总结',
        'tech-support',
        'transcript-text',
        'zh-CN',
        { templateName: '技术支持', autoTitle: '技术排查总结标题' },
      );
      expect(useAppStore.getState().sessions.find((s) => s.id === 'rec-auto-1')?.title).toBe(
        '技术排查总结标题',
      );

      useAppStore.getState().renameSession('rec-auto-1', '用户锁定标题');
      useAppStore.getState().updateSessionSummary(
        'rec-auto-1',
        '第三次总结',
        'general-meeting',
        'transcript-text',
        'zh-CN',
        { templateName: '通用会议', autoTitle: '再次自动命名' },
      );
      expect(useAppStore.getState().sessions.find((s) => s.id === 'rec-auto-1')?.title).toBe(
        '用户锁定标题',
      );

      // clearSessions 保留受保护会话并清除其余全部历史
      useAppStore.getState().clearSessions(['rec-manual-2']);
      const afterClear = useAppStore.getState().sessions;
      expect(afterClear.map((s) => s.id)).toEqual(['rec-manual-2']);
      expect(useAppStore.getState().activeSessionId).toBe('rec-manual-2');
    } finally {
      useAppStore.setState({ sessions: prevSessions, activeSessionId: prevActive });
    }
  });

  it('parses and strips [[TITLE: ...]] marker cleanly in single-pass summary generation', async () => {
    expect(
      parseSummaryTitleTag('[[TITLE: 蓝牙耳机重连方案]]\n\n## 1. 核心结论\n已上线。'),
    ).toEqual({
      title: '蓝牙耳机重连方案',
      body: '## 1. 核心结论\n已上线。',
    });

    expect(
      parseSummaryTitleTag('**[[TITLE：Azure 401 排查]]**\n\nHi XXX,\n感谢您的时间。'),
    ).toEqual({
      title: 'Azure 401 排查',
      body: 'Hi XXX,\n感谢您的时间。',
    });

    expect(parseSummaryTitleTag('Hi XXX,\n正文无标题标记。')).toEqual({
      body: 'Hi XXX,\n正文无标题标记。',
    });

    let proxyCallCount = 0;
    const mockBridge = {
      isDesktop: false,
      proxyHttp: async () => {
        proxyCallCount += 1;
        return {
          ok: true,
          status: 200,
          bodyText: JSON.stringify({
            choices: [
              {
                message: {
                  content: '[[TITLE: v1.2 蓝牙重连验收]]\n\n## 1. 一句话讲明白\n蓝牙耳机断线会自动接上。',
                },
                finish_reason: 'stop',
              },
            ],
          }),
        };
      },
    } as unknown as PlatformBridge;

    const summaryRes = await summarizeSessionWithAi({
      opts: {
        providerId: 'openai',
        config: {
          enabled: true,
          apiKey: 'sk-test',
          endpoint: 'https://api.openai.com/v1/chat/completions',
          model: 'gpt-4o',
          customFormat: 'openai',
        },
        bridge: mockBridge,
      },
      template: BUILTIN_TEMPLATES[2],
      sourceLang: 'zh-CN',
      targetLang: 'zh-CN',
      segments: [
        {
          id: 's1',
          speakerId: 'me',
          speakerLabel: '我方',
          speakerRole: 'me',
          startMs: 0,
          endMs: 2000,
          text: '确认一下蓝牙热插拔功能。',
        },
      ],
      preferMultimodalAudio: false,
    });

    expect(proxyCallCount).toBe(1);
    expect(summaryRes.title).toBe('v1.2 蓝牙重连验收');
    expect(summaryRes.markdown).toBe('## 1. 一句话讲明白\n蓝牙耳机断线会自动接上。');
    expect(summaryRes.markdown).not.toContain('[[TITLE:');
  });

  it('additively merges new builtin templates without overwriting customized or deleted user templates', () => {
    const editedMeeting = {
      ...BUILTIN_TEMPLATES[0],
      name: '用户改过的会议模板',
      userPromptTemplate: 'custom {{content}}',
    };
    const customTpl = {
      id: 'custom-123',
      name: '周报模板',
      description: 'desc',
      isBuiltin: false,
      systemPrompt: 'sys',
      userPromptTemplate: '{{content}}',
    };

    const merged = mergePersistedTemplates([editedMeeting, BUILTIN_TEMPLATES[1], customTpl], true, []);
    expect(merged.map((t) => t.id)).toEqual([
      'general-meeting',
      'tech-support',
      'custom-123',
      'eli5-simple',
    ]);
    expect(merged.find((t) => t.id === 'general-meeting')?.name).toBe('用户改过的会议模板');
    expect(merged.find((t) => t.id === 'eli5-simple')?.name).toBe('Eli5');

    const mergedWithDeleted = mergePersistedTemplates([editedMeeting], true, ['tech-support']);
    expect(mergedWithDeleted.map((t) => t.id)).toEqual(['general-meeting', 'eli5-simple']);
  });
});
