// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const mem = new Map<string, string>();
  const mockStorage = {
    get length() {
      return mem.size;
    },
    clear: () => mem.clear(),
    getItem: (k: string) => mem.get(k) ?? null,
    key: (idx: number) => Array.from(mem.keys())[idx] ?? null,
    removeItem: (k: string) => {
      mem.delete(k);
    },
    setItem: (k: string, v: string) => {
      mem.set(k, String(v));
    },
  };
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: mockStorage,
  });
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: mockStorage,
    });
  }
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  resolveAiAudioMultimodalDetail,
  supportsNativeWebSearch,
} from '../src/config/ai-providers';
import { BUILTIN_TEMPLATES } from '../src/config/templates';
import { inferCustomSearchBaseType } from '../src/services/provider-registry';
import { consumeCompletedUpdateNotice } from '../src/services/updater';
import {
  parseOpenAiResponsesOutput,
  summarizeSessionWithAi,
} from '../src/services/ai/ai-client';
import {
  deriveModelsEndpoints,
  parseDiscoveredModels,
} from '../src/services/ai/model-discovery';
import {
  appendCitationsSectionIfMissing,
  buildExternalSearchRequest,
  parseExternalSearchResponse,
  sanitizeCitationUrl,
  testExternalSearchConnection,
} from '../src/services/ai/web-search';
import { DualChannelVadSegmenter, VAD_FRAME_SAMPLES } from '../src/services/audio/vad-segmenter';
import { decodeWavTo16kStereo, encodeStereoWav } from '../src/services/audio/wav-encoder';
import { buildMarkdownTranscript } from '../src/services/export/text-export';
import type { PlatformBridge } from '../src/services/platform/platform-bridge';
import * as platformIndex from '../src/services/platform';
import {
  RECORDING_DEVICE_LIMIT_MSG,
  RECORDING_LIMIT_APPROACHING_MSG,
  RECORDING_LIMIT_WARNING_MS,
  evaluateRecordingLimit,
  shouldStitchSegments,
  startRecordingSession,
  stitchTranscriptText,
  stopRecordingSession,
} from '../src/services/recording-controller';
import { buildAzureSttUrl, normalizeAzureEndpoint } from '../src/services/stt/azure';
import { useAppStore } from '../src/store/app-store';
import { useRuntimeStore } from '../src/store/runtime-store';

function makeTone(frames: number, amp: number): Float32Array {
  const n = frames * VAD_FRAME_SAMPLES;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = Math.sin((2 * Math.PI * 300 * i) / 16000) * amp;
  }
  return out;
}

describe('Voice Kitchen v1.0.5 Upgrade Verification', () => {
  it('auto-corrects Azure STS issuetoken URLs to regional STT REST endpoints', () => {
    const cn = normalizeAzureEndpoint(
      'azure-china',
      'chinaeast2',
      'https://chinanorth3.api.cognitive.azure.cn/sts/v1.0/issuetoken',
    );
    expect(cn.baseUrl).toBe('https://chinanorth3.stt.speech.azure.cn');
    expect(cn.autoCorrectedFrom).toBe('sts-issuetoken');

    const fullCn = buildAzureSttUrl(
      'azure-china',
      'chinaeast2',
      'https://chinanorth3.api.cognitive.azure.cn/sts/v1.0/issuetoken',
      'zh-CN',
    );
    expect(fullCn).toBe(
      'https://chinanorth3.stt.speech.azure.cn/speech/recognition/conversation/cognitiveservices/v1?language=zh-CN&format=detailed',
    );

    const global = buildAzureSttUrl(
      'azure-global',
      'eastus',
      'https://westus2.api.cognitive.microsoft.com/sts/v1.0/issuetoken',
      'en-US',
    );
    expect(global).toBe(
      'https://westus2.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=en-US&format=detailed',
    );
  });

  it('derives /models endpoints cleanly across OpenAI, Gemini, Claude, xAI, Ollama', () => {
    const baseCfg = {
      enabled: true,
      apiKey: 'sk-test',
      endpoint: '',
      model: '',
      customFormat: 'openai' as const,
    };

    expect(
      deriveModelsEndpoints('openai', {
        ...baseCfg,
        endpoint: 'https://api.openai.com/v1/chat/completions',
      })[0].url,
    ).toBe('https://api.openai.com/v1/models');

    expect(
      deriveModelsEndpoints('gemini', {
        ...baseCfg,
        endpoint: 'https://generativelanguage.googleapis.com/v1beta',
      })[0],
    ).toMatchObject({
      url: 'https://generativelanguage.googleapis.com/v1beta/models',
      kind: 'gemini',
      headers: { 'x-goog-api-key': 'sk-test' },
    });

    expect(
      deriveModelsEndpoints('claude', {
        ...baseCfg,
        endpoint: 'https://api.anthropic.com/v1/messages',
      })[0].url,
    ).toBe('https://api.anthropic.com/v1/models');

    expect(
      deriveModelsEndpoints('xai', {
        ...baseCfg,
        endpoint: 'https://api.x.ai/v1/chat/completions',
      }).map((e) => e.url),
    ).toEqual([
      'https://api.x.ai/v1/language-models',
      'https://api.x.ai/v1/models',
    ]);

    expect(
      deriveModelsEndpoints('ollama', {
        ...baseCfg,
        apiKey: '',
        endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
      })[0].url,
    ).toBe('http://127.0.0.1:11434/api/tags');
  });

  it('parses endpoint modality metadata and resolves 3-tier multimodal priority', () => {
    const openRouterModels = parseDiscoveredModels(
      'custom-openai',
      JSON.stringify({
        data: [
          {
            id: 'google/gemini-2.5-flash',
            architecture: { input_modalities: ['text', 'image', 'audio'] },
          },
          {
            id: 'openai/gpt-4o-mini',
            architecture: { input_modalities: ['text', 'image'] },
          },
          {
            id: 'text-embedding-3-large',
          },
        ],
      }),
      'openai',
    );
    expect(openRouterModels.map((m) => m.id)).toEqual([
      'google/gemini-2.5-flash',
      'openai/gpt-4o-mini',
    ]);
    expect(openRouterModels[0]).toMatchObject({ supportsAudio: true, source: 'endpoint' });
    expect(openRouterModels[1]).toMatchObject({ supportsAudio: false, source: 'endpoint' });

    const xaiModels = parseDiscoveredModels(
      'xai',
      JSON.stringify({
        models: [
          { id: 'grok-3-fast', modalities: ['text', 'image'] },
        ],
      }),
      'xai-lang',
    );
    expect(xaiModels[0]).toMatchObject({ id: 'grok-3-fast', supportsAudio: false, source: 'endpoint' });

    const geminiModels = parseDiscoveredModels(
      'gemini',
      JSON.stringify({
        models: [
          {
            name: 'models/gemini-2.5-flash',
            supportedGenerationMethods: ['generateContent', 'countTokens'],
          },
          {
            name: 'models/text-embedding-004',
            supportedGenerationMethods: ['embedContent'],
          },
        ],
      }),
      'gemini',
    );
    expect(geminiModels.map((m) => m.id)).toEqual(['gemini-2.5-flash']);

    // Tier priority: endpoint/probe match > override > rule; stale detection ignored after model change
    expect(
      resolveAiAudioMultimodalDetail('custom-openai', {
        model: 'google/gemini-2.5-flash',
        supportsAudioMultimodalOverride: false,
        detectedAudioMultimodal: true,
        detectedAudioMultimodalModel: 'google/gemini-2.5-flash',
        detectedAudioMultimodalSource: 'endpoint',
      }),
    ).toEqual({ supported: true, source: 'endpoint' });

    expect(
      resolveAiAudioMultimodalDetail('custom-openai', {
        model: 'another-model',
        supportsAudioMultimodalOverride: false,
        detectedAudioMultimodal: true,
        detectedAudioMultimodalModel: 'google/gemini-2.5-flash',
        detectedAudioMultimodalSource: 'probe',
      }),
    ).toEqual({ supported: false, source: 'override' });

    expect(
      resolveAiAudioMultimodalDetail('openai', {
        model: 'gpt-4o-mini',
      }),
    ).toEqual({ supported: false, source: 'rule' });
  });

  it('segments sentences by VAD end-of-utterance, separates mic/sys, and applies echo gate', () => {
    const vad = new DualChannelVadSegmenter({ captureSystem: true });
    const sysSpeech = makeTone(25, 0.22); // 750ms loud system speaker
    const micBleed = makeTone(25, 0.03); // < 0.45 * 0.22 bleed
    const silence = new Float32Array(22 * VAD_FRAME_SAMPLES); // 660ms

    // During speech no premature emission
    expect(vad.push(micBleed, sysSpeech, 750)).toHaveLength(0);

    // On 660ms silence, only sys emits (mic bleed suppressed)
    const afterPause = vad.push(silence, silence, 1410);
    expect(afterPause).toHaveLength(1);
    expect(afterPause[0].channel).toBe('sys');

    // Simultaneous real barge-in on mic + sys emits two separate independent tracks
    const micBarge = makeTone(25, 0.25);
    expect(vad.push(micBarge, sysSpeech, 2200)).toHaveLength(0);
    const dual = vad.push(silence, silence, 2900);
    expect(dual).toHaveLength(2);
    expect(dual.map((c) => c.channel).sort()).toEqual(['mic', 'sys']);

    // Flush active trailing speech on stop
    const tail = makeTone(15, 0.2);
    vad.push(tail, new Float32Array(0), 3400);
    const flushed = vad.flush(3400);
    expect(flushed).toHaveLength(1);
    expect(flushed[0].channel).toBe('mic');
  });

  it('allows full template CRUD including builtin edit/delete + restore, and stores summary targetLanguage', () => {
    const store = useAppStore.getState();
    store.resetBuiltinTemplates();
    expect(useAppStore.getState().templates.map((t) => t.id)).toEqual([
      'general-meeting',
      'tech-support',
      'eli5-simple',
      'unresolved-investigate-prompt',
    ]);

    // Modify builtin template
    store.updateTemplate('general-meeting', { name: '我方会议纪要 v2' });
    expect(
      useAppStore.getState().templates.find((t) => t.id === 'general-meeting')?.name,
    ).toBe('我方会议纪要 v2');
    expect(useAppStore.getState().templatesCustomized).toBe(true);

    // Add custom template & delete builtin template
    const customId = store.addTemplate({
      name: '个人闪念',
      description: '快速整理灵感',
      prompt: '请提炼核心灵感与行动项。',
    });
    store.deleteTemplate('tech-support');
    expect(useAppStore.getState().templates.some((t) => t.id === 'tech-support')).toBe(false);

    // Restore defaults brings builtins back while keeping custom template
    store.resetBuiltinTemplates();
    const restored = useAppStore.getState().templates;
    expect(restored.map((t) => t.id)).toContain('general-meeting');
    expect(restored.map((t) => t.id)).toContain('tech-support');
    expect(restored.find((t) => t.id === 'general-meeting')?.name).toBe(BUILTIN_TEMPLATES[0].name);
    expect(restored.some((t) => t.id === customId)).toBe(true);

    // Summary metadata records summaryTargetLanguage
    store.upsertSession({
      id: 'rec-sum-lang',
      title: '总结语言测试',
      createdAt: Date.now(),
      durationMs: 1000,
      sourceLanguage: 'zh-CN',
      targetLanguage: 'en-US',
      sampleRate: 48000,
      channels: 2,
      hasSystemAudio: false,
      hasMicAudio: true,
      segments: [],
      speakerNames: { me: '我方', remote: '对方' },
    });
    store.updateSessionSummary('rec-sum-lang', '# Summary', 'general-meeting', 'transcript-text', 'it-IT');
    const saved = useAppStore.getState().sessions.find((s) => s.id === 'rec-sum-lang');
    expect(saved?.summaryTargetLanguage).toBe('it-IT');
    expect(typeof saved?.summaryUpdatedAt).toBe('number');
  });

  it('evaluates native web search capability across all provider families', () => {
    expect(supportsNativeWebSearch('gemini').supported).toBe(true);
    expect(supportsNativeWebSearch('claude').supported).toBe(true);
    expect(supportsNativeWebSearch('openai', 'gpt-4o-mini').supported).toBe(true);
    expect(supportsNativeWebSearch('deepseek', 'deepseek-flash').supported).toBe(true);
    expect(supportsNativeWebSearch('deepseek', 'deepseek-chat').supported).toBe(false);
    expect(supportsNativeWebSearch('qwen-omni').supported).toBe(true);
    expect(supportsNativeWebSearch('xai').supported).toBe(true);
    expect(supportsNativeWebSearch('groq', 'openai/gpt-oss-20b').supported).toBe(true);
    expect(supportsNativeWebSearch('groq', 'groq/compound').supported).toBe(true);
    expect(supportsNativeWebSearch('groq', 'llama-3.3-70b-versatile').supported).toBe(false);
    expect(supportsNativeWebSearch('mistral').supported).toBe(false);
    expect(supportsNativeWebSearch('ollama').supported).toBe(false);
  });

  it('builds and parses Tavily, Bocha, Brave, and SearXNG requests safely', () => {
    expect(sanitizeCitationUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeCitationUrl('https://learn.microsoft.com/en-us/azure')).toBe(
      'https://learn.microsoft.com/en-us/azure',
    );

    const tavilyReq = buildExternalSearchRequest('Azure STT endpoint', {
      mode: 'auto',
      externalProvider: 'tavily',
      apiKey: 'tvly-123',
      endpoint: '',
      maxResults: 5,
    });
    expect(tavilyReq.method).toBe('POST');
    expect(tavilyReq.headers.Authorization).toBe('Bearer tvly-123');
    expect(
      parseExternalSearchResponse(
        'tavily',
        JSON.stringify({
          results: [
            { title: 'Azure Docs', url: 'https://learn.microsoft.com/azure', content: 'Speech API' },
            { title: 'XSS', url: 'javascript:alert(1)', content: 'bad' },
          ],
        }),
      ),
    ).toEqual([{ title: 'Azure Docs', url: 'https://learn.microsoft.com/azure', snippet: 'Speech API' }]);

    const bochaReq = buildExternalSearchRequest('通义听悟', {
      mode: 'auto',
      externalProvider: 'bocha',
      apiKey: 'bocha-key',
      endpoint: '',
      maxResults: 3,
    });
    expect(bochaReq.url).toBe('https://api.bochaai.com/v1/web-search');
    expect(
      parseExternalSearchResponse(
        'bocha',
        JSON.stringify({
          data: {
            webPages: {
              value: [{ name: '阿里云文档', url: 'https://help.aliyun.com/qwen', summary: '说明' }],
            },
          },
        }),
      ),
    ).toEqual([{ title: '阿里云文档', url: 'https://help.aliyun.com/qwen', snippet: '说明' }]);

    const braveReq = buildExternalSearchRequest('Tauri v2', {
      mode: 'auto',
      externalProvider: 'brave',
      apiKey: 'brave-tok',
      endpoint: '',
      maxResults: 4,
    });
    expect(braveReq.method).toBe('GET');
    expect(braveReq.headers['X-Subscription-Token']).toBe('brave-tok');
    expect(braveReq.bodyText).toBeUndefined();
    expect(
      parseExternalSearchResponse(
        'brave',
        JSON.stringify({
          web: { results: [{ title: 'Tauri', url: 'https://v2.tauri.app', description: 'Docs' }] },
        }),
      ),
    ).toEqual([{ title: 'Tauri', url: 'https://v2.tauri.app/', snippet: 'Docs' }]);

    const searxReq = buildExternalSearchRequest('whisper.cpp', {
      mode: 'auto',
      externalProvider: 'searxng',
      apiKey: '',
      endpoint: 'http://127.0.0.1:8888/',
      maxResults: 5,
    });
    expect(searxReq.method).toBe('GET');
    expect(searxReq.url).toBe('http://127.0.0.1:8888/search?q=whisper.cpp&format=json');
  });

  it('parses OpenAI Responses API text & url_citation annotations and runs dual-mode summaries', async () => {
    const parsedOpenAi = parseOpenAiResponsesOutput(
      JSON.stringify({
        output: [
          {
            type: 'message',
            content: [
              {
                type: 'output_text',
                text: 'Corrected Azure Speech endpoint info.',
                annotations: [
                  {
                    type: 'url_citation',
                    title: 'Azure Speech Docs',
                    url: 'https://learn.microsoft.com/azure/ai-services/speech-service',
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    expect(parsedOpenAi.text).toBe('Corrected Azure Speech endpoint info.');
    expect(parsedOpenAi.citations).toEqual([
      {
        title: 'Azure Speech Docs',
        url: 'https://learn.microsoft.com/azure/ai-services/speech-service',
      },
    ]);

    const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const makeBridge = (
      handler: (url: string, body?: Record<string, unknown>) => {
        ok: boolean;
        status: number;
        bodyText: string;
      },
    ): PlatformBridge =>
      ({
        isDesktop: false,
        platformName: 'web',
        proxyHttp: async (params: { url: string; bodyText?: string }) => {
          const parsedBody = params.bodyText
            ? (JSON.parse(params.bodyText) as Record<string, unknown>)
            : undefined;
          calls.push({ url: params.url, body: parsedBody });
          return handler(params.url, parsedBody);
        },
      }) as unknown as PlatformBridge;

    const sampleSegments = [
      {
        id: 's1',
        speakerId: 'me',
        speakerLabel: '我方',
        speakerRole: 'me' as const,
        startMs: 0,
        endMs: 2000,
        text: '请检查 chinanorth3 api cognitive issuetoken 与 DeepSeek 模型说明',
      },
    ];

    // 1. DeepSeek native web search passes deepseek_web_search tool
    calls.length = 0;
    const dsRes = await summarizeSessionWithAi({
      opts: {
        providerId: 'deepseek',
        config: {
          apiKey: 'ds-key',
          endpoint: 'https://api.deepseek.com/v1/chat/completions',
          model: 'deepseek-flash',
          customFormat: 'openai',
        },
        bridge: makeBridge(() => ({
          ok: true,
          status: 200,
          bodyText: JSON.stringify({
            choices: [{ message: { content: '# 会议结论\n已通过 DeepSeek 原生联网核查。' } }],
          }),
        })),
      },
      template: BUILTIN_TEMPLATES[0],
      sourceLang: 'zh-CN',
      targetLang: 'zh-CN',
      segments: sampleSegments,
      preferMultimodalAudio: false,
      webSearch: {
        enabled: true,
        settings: {
          mode: 'auto',
          externalProvider: 'tavily',
          apiKey: '',
          endpoint: '',
          maxResults: 5,
        },
      },
    });
    expect(dsRes.webSearchUsed).toBe('native');
    expect(calls[0].body?.tools).toEqual([
      { type: 'deepseek_web_search', name: 'deepseek_web_search' },
    ]);

    // 1b. xAI native web search uses Responses API (/v1/responses + tools: web_search), not deprecated search_parameters
    calls.length = 0;
    const xaiRes = await summarizeSessionWithAi({
      opts: {
        providerId: 'xai',
        config: {
          apiKey: 'xai-key',
          endpoint: 'https://api.x.ai/v1/chat/completions',
          model: 'grok-3-fast',
          customFormat: 'openai',
        },
        bridge: makeBridge(() => ({
          ok: true,
          status: 200,
          bodyText: JSON.stringify({
            status: 'completed',
            output: [
              {
                type: 'message',
                content: [
                  {
                    type: 'output_text',
                    text: '# xAI 结论\n通过 Responses API 联网核查完成。',
                    annotations: [
                      { type: 'url_citation', url: 'https://docs.x.ai/', title: 'xAI Docs' },
                    ],
                  },
                ],
              },
            ],
          }),
        })),
      },
      template: BUILTIN_TEMPLATES[0],
      sourceLang: 'zh-CN',
      targetLang: 'zh-CN',
      segments: sampleSegments,
      preferMultimodalAudio: false,
      webSearch: {
        enabled: true,
        settings: {
          mode: 'auto',
          externalProvider: 'tavily',
          apiKey: '',
          endpoint: '',
          maxResults: 5,
        },
      },
    });
    expect(xaiRes.webSearchUsed).toBe('native');
    expect(calls[0].url).toBe('https://api.x.ai/v1/responses');
    expect(calls[0].body?.tools).toEqual([{ type: 'web_search' }]);
    expect(calls[0].body?.search_parameters).toBeUndefined();
    expect(xaiRes.markdown).toContain('https://docs.x.ai/');

    // 2. Gemini native search appends groundingMetadata citations
    calls.length = 0;
    const gemRes = await summarizeSessionWithAi({
      opts: {
        providerId: 'gemini',
        config: {
          apiKey: 'gem-key',
          endpoint: 'https://generativelanguage.googleapis.com/v1beta',
          model: 'gemini-2.5-flash',
          customFormat: 'openai',
        },
        bridge: makeBridge(() => ({
          ok: true,
          status: 200,
          bodyText: JSON.stringify({
            candidates: [
              {
                content: { parts: [{ text: '# Gemini 总结' }] },
                groundingMetadata: {
                  groundingChunks: [
                    { web: { uri: 'https://ai.google.dev/gemini-api/docs', title: 'Gemini Docs' } },
                  ],
                },
              },
            ],
          }),
        })),
      },
      template: BUILTIN_TEMPLATES[0],
      sourceLang: 'zh-CN',
      targetLang: 'zh-CN',
      segments: sampleSegments,
      preferMultimodalAudio: false,
      webSearch: {
        enabled: true,
        settings: {
          mode: 'auto',
          externalProvider: 'tavily',
          apiKey: '',
          endpoint: '',
          maxResults: 5,
        },
      },
    });
    expect(gemRes.webSearchUsed).toBe('native');
    expect(calls[0].body?.tools).toEqual([{ google_search: {} }]);
    expect(gemRes.markdown).toContain('https://ai.google.dev/gemini-api/docs');

    // 3. Claude joins multiple text blocks + web_search_20250305
    calls.length = 0;
    const claudeRes = await summarizeSessionWithAi({
      opts: {
        providerId: 'claude',
        config: {
          apiKey: 'sk-ant',
          endpoint: 'https://api.anthropic.com/v1/messages',
          model: 'claude-sonnet-4-20250514',
          customFormat: 'claude',
        },
        bridge: makeBridge(() => ({
          ok: true,
          status: 200,
          bodyText: JSON.stringify({
            content: [
              { type: 'text', text: '正在核对…\n' },
              {
                type: 'text',
                text: '已完成校对。',
                citations: [{ url: 'https://docs.anthropic.com/web-search', title: 'Claude Search' }],
              },
            ],
          }),
        })),
      },
      template: BUILTIN_TEMPLATES[0],
      sourceLang: 'zh-CN',
      targetLang: 'zh-CN',
      segments: sampleSegments,
      preferMultimodalAudio: false,
      webSearch: {
        enabled: true,
        settings: {
          mode: 'native-only',
          externalProvider: 'tavily',
          apiKey: '',
          endpoint: '',
          maxResults: 5,
        },
      },
    });
    expect(claudeRes.webSearchUsed).toBe('native');
    expect(claudeRes.markdown).toContain('正在核对…');
    expect(claudeRes.markdown).toContain('已完成校对。');
    expect(claudeRes.markdown).toContain('https://docs.anthropic.com/web-search');

    // 4. Auto mode falls back to external Tavily search when native tool returns 400 unsupported
    calls.length = 0;
    const fallbackRes = await summarizeSessionWithAi({
      opts: {
        providerId: 'deepseek',
        config: {
          apiKey: 'ds-key',
          endpoint: 'https://api.deepseek.com/v1/chat/completions',
          model: 'deepseek-chat',
          customFormat: 'openai',
        },
        bridge: makeBridge((url, body) => {
          if (url.includes('tavily.com')) {
            return {
              ok: true,
              status: 200,
              bodyText: JSON.stringify({
                results: [
                  {
                    title: 'Azure Speech STT',
                    url: 'https://learn.microsoft.com/azure/stt',
                    content: 'Use *.stt.speech.azure.cn',
                  },
                ],
              }),
            };
          }
          if (body?.tools) {
            return {
              ok: false,
              status: 400,
              bodyText: '{"error":{"message":"deepseek_web_search tool not supported on deepseek-chat"}}',
            };
          }
          const messages = body?.messages as Array<{ content?: string }> | undefined;
          const userMsg = messages?.[1]?.content ?? '';
          if (!userMsg.includes('<external_web_search_results>')) {
            return {
              ok: true,
              status: 200,
              bodyText: JSON.stringify({
                choices: [{ message: { content: '["Azure Speech STT endpoint"]' } }],
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            bodyText: JSON.stringify({
              choices: [{ message: { content: '# 最终校对总结\n已纠正为 *.stt.speech.azure.cn' } }],
            }),
          };
        }),
      },
      template: BUILTIN_TEMPLATES[0],
      sourceLang: 'zh-CN',
      targetLang: 'zh-CN',
      segments: sampleSegments,
      preferMultimodalAudio: false,
      webSearch: {
        enabled: true,
        settings: {
          mode: 'auto',
          externalProvider: 'tavily',
          apiKey: 'tvly-fallback',
          endpoint: '',
          maxResults: 5,
        },
      },
    });
    expect(fallbackRes.webSearchUsed).toBe('external');
    expect(fallbackRes.markdown).toContain('https://learn.microsoft.com/azure/stt');
  });

  it('guards against system/user template separation, truncation, false 400 fallback, and system-segment pollution', async () => {
    const promptsSeen: string[] = [];
    const makeBridge = (
      handler: (url: string, body?: Record<string, unknown>) => {
        ok: boolean;
        status: number;
        bodyText: string;
      },
    ): PlatformBridge =>
      ({
        isDesktop: false,
        platformName: 'web',
        proxyHttp: async (params: { url: string; bodyText?: string }) => {
          const parsedBody = params.bodyText
            ? (JSON.parse(params.bodyText) as Record<string, unknown>)
            : undefined;
          return handler(params.url, parsedBody);
        },
      }) as unknown as PlatformBridge;

    const segmentsWithSystem = [
      {
        id: 'sys-1',
        speakerId: 'system',
        speakerLabel: '系统提示',
        speakerRole: 'unknown' as const,
        startMs: 0,
        endMs: 1000,
        text: '[此段语音因实时识别队列繁忙被跳过]',
      },
      {
        id: 'u-1',
        speakerId: 'me',
        speakerLabel: '我方',
        speakerRole: 'me' as const,
        startMs: 1000,
        endMs: 3000,
        text: '请重点确认生产环境发布检查清单。',
      },
    ];

    // N8 + N9 + N15: missing {{content}}, finish_reason: length, system segments filtered
    const summaryRes = await summarizeSessionWithAi({
      opts: {
        providerId: 'openai',
        config: {
          apiKey: 'sk-test',
          endpoint: 'https://api.openai.com/v1/chat/completions',
          model: 'gpt-4o-mini',
          customFormat: 'openai',
        },
        bridge: makeBridge((_url, body) => {
          const msgs = body?.messages as Array<{ content?: string }> | undefined;
          promptsSeen.push(msgs?.[1]?.content ?? '');
          return {
            ok: true,
            status: 200,
            bodyText: JSON.stringify({
              choices: [
                {
                  finish_reason: 'length',
                  message: { content: '# 截断总结\n要点一' },
                },
              ],
            }),
          };
        }),
      },
      template: {
        id: 'no-placeholder',
        name: '无占位符模板',
        description: 'test',
        isBuiltin: false,
        prompt: '请使用 {{targetLanguage}} 生成精简摘要。',
      },
      sourceLang: 'zh-CN',
      targetLang: 'zh-CN',
      segments: segmentsWithSystem,
      preferMultimodalAudio: false,
    });
    expect(promptsSeen[0]).toContain('请重点确认生产环境发布检查清单。');
    expect(promptsSeen[0]).not.toContain('实时识别队列繁忙被跳过');
    expect(promptsSeen[0]).not.toContain('请使用 简体中文 生成精简摘要。');
    expect(summaryRes.markdown).toContain('输出长度上限');

    // N10: unrelated HTTP 400 (context_length_exceeded) must NOT silently invoke external search
    let externalCalled = false;
    await expect(
      summarizeSessionWithAi({
        opts: {
          providerId: 'deepseek',
          config: {
            apiKey: 'ds-key',
            endpoint: 'https://api.deepseek.com/v1/chat/completions',
            model: 'deepseek-flash',
            customFormat: 'openai',
          },
          bridge: makeBridge((url) => {
            if (url.includes('tavily.com')) {
              externalCalled = true;
            }
            return {
              ok: false,
              status: 400,
              bodyText: '{"error":{"code":"context_length_exceeded","message":"maximum context length"}}',
            };
          }),
        },
        template: BUILTIN_TEMPLATES[0],
        sourceLang: 'zh-CN',
        targetLang: 'zh-CN',
        segments: segmentsWithSystem,
        preferMultimodalAudio: false,
        webSearch: {
          enabled: true,
          settings: {
            mode: 'auto',
            externalProvider: 'tavily',
            apiKey: 'tvly-key',
            endpoint: '',
            maxResults: 5,
          },
        },
      }),
    ).rejects.toThrow(/context_length_exceeded/);
    expect(externalCalled).toBe(false);

    // N15: Markdown export excludes speakerId === 'system' from dialogue turns
    const sessionForExport = {
      id: 'rec-sys-filter',
      title: '系统过滤测试',
      createdAt: Date.now(),
      durationMs: 3000,
      sourceLanguage: 'zh-CN' as const,
      targetLanguage: 'en-US' as const,
      sampleRate: 48000,
      channels: 2,
      hasSystemAudio: false,
      hasMicAudio: true,
      segments: segmentsWithSystem,
      speakerNames: { me: '我方', remote: '对方' },
    };
    const md = buildMarkdownTranscript(sessionForExport);
    expect(md).toContain('请重点确认生产环境发布检查清单。');
    expect(md).not.toContain('系统提示');
  });

  it('keeps stereo channels discrete for retranscription, backs up segments, clears pendingTranslation, and serves static AudioWorklet', () => {
    // N2: decodeWavTo16kStereo preserves discrete L/R channels
    const left48k = new Float32Array(4800).fill(0.35);
    const right48k = new Float32Array(4800).fill(-0.2);
    const wavBytes = encodeStereoWav(left48k, right48k, 48000);
    const decoded = decodeWavTo16kStereo(wavBytes);
    expect(decoded).not.toBeNull();
    expect(decoded!.hasStereo).toBe(true);
    expect(decoded!.micSamples[100]).toBeCloseTo(0.35, 2);
    expect(decoded!.sysSamples[100]).toBeCloseTo(-0.2, 2);

    // N7: DualChannelVadSegmenter headphone mode preserves quiet mic during loud sys
    const vadHeadphones = new DualChannelVadSegmenter({
      captureSystem: true,
      echoGateEnabled: false,
    });
    const sysLoud = makeTone(25, 0.25);
    const micQuiet = makeTone(25, 0.04);
    const silence = new Float32Array(22 * VAD_FRAME_SAMPLES);
    vadHeadphones.push(micQuiet, sysLoud, 750);
    const emitted = vadHeadphones.push(silence, silence, 1410);
    expect(emitted.map((c) => c.channel).sort()).toEqual(['mic', 'sys']);

    // N2 + N14: store backup/restore and clearSegmentPendingTranslation
    const store = useAppStore.getState();
    store.upsertSession({
      id: 'rec-backup-test',
      title: '备份测试',
      createdAt: Date.now(),
      durationMs: 2000,
      sourceLanguage: 'zh-CN',
      targetLanguage: 'en-US',
      sampleRate: 48000,
      channels: 2,
      hasSystemAudio: true,
      hasMicAudio: true,
      segments: [
        {
          id: 'orig-1',
          speakerId: 'me',
          speakerLabel: '我方',
          speakerRole: 'me',
          startMs: 0,
          endMs: 1000,
          text: '手工修正过的原始句子',
          pendingTranslation: true,
        },
      ],
      speakerNames: { me: '我方', remote: '对方' },
    });
    store.clearSegmentPendingTranslation('rec-backup-test', 'orig-1');
    expect(
      useAppStore.getState().sessions.find((s) => s.id === 'rec-backup-test')?.segments[0]
        .pendingTranslation,
    ).toBe(false);

    store.replaceSessionSegments(
      'rec-backup-test',
      [
        {
          id: 'new-1',
          speakerId: 'me',
          speakerLabel: '我方',
          speakerRole: 'me',
          startMs: 0,
          endMs: 1000,
          text: '重转写新文本',
        },
      ],
      true,
    );
    expect(
      useAppStore.getState().sessions.find((s) => s.id === 'rec-backup-test')?.segments[0].text,
    ).toBe('重转写新文本');
    expect(store.restorePreviousSegments('rec-backup-test')).toBe(true);
    expect(
      useAppStore.getState().sessions.find((s) => s.id === 'rec-backup-test')?.segments[0].text,
    ).toBe('手工修正过的原始句子');

    // N3: static worklet exists under public/worklets/ for script-src 'self'
    const workletSrc = readFileSync(
      join(process.cwd(), 'public', 'worklets', 'audio-capture-processor.js'),
      'utf8',
    );
    expect(workletSrc).toContain('voice-kitchen-capture-processor');
  });

  it('warns at 2h without forced stop and safely auto-stops on device limit', async () => {
    expect(RECORDING_LIMIT_WARNING_MS).toBe(7_200_000);

    // Pure decision checks: warns once at 2h, never forces stop on duration
    expect(
      evaluateRecordingLimit(RECORDING_LIMIT_WARNING_MS - 1, {
        warningShown: false,
      }),
    ).toBe('none');
    expect(
      evaluateRecordingLimit(RECORDING_LIMIT_WARNING_MS, {
        warningShown: false,
      }),
    ).toBe('warn');
    expect(
      evaluateRecordingLimit(RECORDING_LIMIT_WARNING_MS + 600_000, {
        warningShown: true,
      }),
    ).toBe('none');

    let capturedOnLevels: ((mic: number, sys: number, durationMs: number) => void) | null = null;
    let capturedOnFatalPressure: ((message: string) => void) | null = null;
    const stopCaptureMock = vi.fn(async () => ({
      durationMs: RECORDING_LIMIT_WARNING_MS + 600_000,
      wavSizeBytes: 123456,
    }));
    const saveSessionDataMock = vi.fn(async () => undefined);

    const mockBridge = {
      isDesktop: false,
      platformName: 'web' as const,
      startCapture: vi.fn(async (opts) => {
        capturedOnLevels = opts.onLevels;
        capturedOnFatalPressure = opts.onFatalPressure ?? null;
      }),
      stopCapture: stopCaptureMock,
      saveSessionData: saveSessionDataMock,
      setOverlayVisible: vi.fn(async () => {}),
    } as unknown as PlatformBridge;

    useRuntimeStore.getState().resetRuntime();
    useRuntimeStore.getState().setPipelineStatus(null, null);
    vi.spyOn(platformIndex, 'getPlatformBridge').mockReturnValue(mockBridge);

    try {
      await startRecordingSession();
      expect(useRuntimeStore.getState().recordingStatus).toBe('recording');
      expect(capturedOnLevels).toBeTypeOf('function');
      expect(capturedOnFatalPressure).toBeTypeOf('function');

      // 2h00m -> non-blocking warning once, recording continues past 2h
      capturedOnLevels!(0.1, 0.1, RECORDING_LIMIT_WARNING_MS);
      capturedOnLevels!(0.1, 0.1, RECORDING_LIMIT_WARNING_MS + 600_000);
      expect(useRuntimeStore.getState().pipelineMessage).toBe(RECORDING_LIMIT_APPROACHING_MSG);
      expect(useRuntimeStore.getState().recordingDurationMs).toBe(
        RECORDING_LIMIT_WARNING_MS + 600_000,
      );
      expect(useRuntimeStore.getState().recordingStatus).toBe('recording');
      expect(stopCaptureMock).not.toHaveBeenCalled();

      // Real device limit (disk/memory/WAV 4GB) -> clean single auto-stop & save
      capturedOnFatalPressure!(RECORDING_DEVICE_LIMIT_MSG);
      capturedOnFatalPressure!(RECORDING_DEVICE_LIMIT_MSG);

      await vi.waitFor(() => {
        expect(useRuntimeStore.getState().recordingStatus).toBe('idle');
        expect(useRuntimeStore.getState().pipelineError).toBe(RECORDING_DEVICE_LIMIT_MSG);
      });

      expect(stopCaptureMock).toHaveBeenCalledTimes(1);
      // Calling stopRecordingSession again after auto-stop should be a no-op
      await stopRecordingSession({ reason: 'memory-limit' });
      expect(stopCaptureMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
      useRuntimeStore.getState().resetRuntime();
      useRuntimeStore.getState().setPipelineStatus(null, null);
    }
  });

  it('supports v1.1.1 improvements: energy-trough VAD split, punctuation stitching, and unified search test', async () => {
    // 1. Punctuation-aware sentence stitching
    expect(stitchTranscriptText('我觉得这个方案', '可以先灰度发布')).toBe('我觉得这个方案可以先灰度发布');
    expect(stitchTranscriptText('We should deploy', 'this change today.')).toBe(
      'We should deploy this change today.',
    );

    const unfinishedPrev = {
      id: 'seg-a',
      speakerId: 'me',
      speakerLabel: '我方',
      speakerRole: 'me' as const,
      startMs: 0,
      endMs: 2000,
      text: '这个需求我们计划明天',
    };
    expect(
      shouldStitchSegments(unfinishedPrev, {
        speakerId: 'me',
        speakerRole: 'me',
        startMs: 2600,
        endMs: 4200,
      }),
    ).toBe(true);
    expect(
      shouldStitchSegments(
        { ...unfinishedPrev, text: '这个需求明天上线。' },
        { speakerId: 'me', speakerRole: 'me', startMs: 2400, endMs: 4000 },
      ),
    ).toBe(false);
    expect(
      shouldStitchSegments(unfinishedPrev, {
        speakerId: 'remote',
        speakerRole: 'remote',
        startMs: 2400,
        endMs: 4000,
      }),
    ).toBe(false);
    expect(
      shouldStitchSegments(unfinishedPrev, {
        speakerId: 'me',
        speakerRole: 'me',
        startMs: 4500,
        endMs: 6000,
      }),
    ).toBe(false);

    // 2. Hard-cap energy-trough overlap split retains trailing speech without dropping frames (10.8s / 360 frames)
    const vad = new DualChannelVadSegmenter({ captureSystem: false });
    const first330 = makeTone(330, 0.2);
    const quietDip = makeTone(5, 0.02); // low-energy trough inside the last 1.2s window
    const tail25 = makeTone(25, 0.22); // pushes activeFrames to 360 -> triggers split
    expect(vad.push(first330, new Float32Array(0), 9900)).toHaveLength(0);
    expect(vad.push(quietDip, new Float32Array(0), 10050)).toHaveLength(0);
    const splitChunks = vad.push(tail25, new Float32Array(0), 10800);
    expect(splitChunks).toHaveLength(1);
    const flushed = vad.flush(10800);
    expect(flushed).toHaveLength(1); // tail frames were retained into next active utterance

    // 3. External search connectivity test + native search detection
    const fakeBridge = {
      isDesktop: false,
      platformName: 'web',
      proxyHttp: vi.fn(async ({ url }) => {
        if (url.includes('tavily.com')) {
          return {
            ok: true,
            status: 200,
            bodyText: JSON.stringify({
              results: [{ title: 'Tauri Docs', url: 'https://v2.tauri.app', content: 'v2' }],
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          bodyText: JSON.stringify({
            choices: [{ message: { content: 'Tauri v2' } }],
          }),
        };
      }),
    } as unknown as PlatformBridge;

    const tavilyMsg = await testExternalSearchConnection(
      {
        mode: 'external-only',
        externalProvider: 'tavily',
        apiKey: 'tvly-test',
        endpoint: '',
        maxResults: 5,
      },
      fakeBridge,
    );
    expect(tavilyMsg).toContain('Tavily');
    expect(supportsNativeWebSearch('gemini', 'gemini-2.5-flash').supported).toBe(true);
    expect(supportsNativeWebSearch('ollama', 'qwen2.5:7b').supported).toBe(false);

    // 4. Persist migrate preserves legacy keys/templates & strips cachedModels on partialize
    const persistOpts = useAppStore.persist.getOptions();
    const migrated = (await persistOpts.migrate?.(
      { activeAiId: 'openai', sttConfigs: { openai: { apiKey: 'sk-legacy' } } },
      0,
    )) as Record<string, unknown>;
    expect(migrated.activeAiId).toBe('openai');
    useAppStore.getState().updateAiConfig('openai', {
      cachedModels: [{ id: 'gpt-4o', supportsAudio: false, source: 'endpoint' }],
    });
    const partial = persistOpts.partialize?.(useAppStore.getState()) as {
      aiConfigs?: Record<string, { cachedModels?: unknown }>;
    };
    expect(partial.aiConfigs?.openai?.cachedModels).toBeUndefined();

    // 6. Emits a one-time completed update notice only when launching a newer version
    window.localStorage.removeItem('voice-kitchen-last-seen-version-v1');
    // First run records version without showing notice
    expect(consumeCompletedUpdateNotice('1.4.4')).toBeNull();
    // Same version run shows nothing
    expect(consumeCompletedUpdateNotice('1.4.4')).toBeNull();
    // Upgraded version shows notice once
    expect(consumeCompletedUpdateNotice('1.4.5')).toEqual({
      previousVersion: '1.4.4',
      currentVersion: '1.4.5',
    });
    // Subsequent launch on the same upgraded version clears notice
    expect(consumeCompletedUpdateNotice('1.4.5')).toBeNull();
  });

  it('includes built-in Wanwu-STT and Wanwu AI provider with correct endpoints', () => {
    const wanwuStt = useAppStore.getState().sttConfigs['wanwu-stt'];
    expect(wanwuStt).toBeDefined();
    expect(wanwuStt.endpoint).toBe('https://wan.vnet.com/v1/audio/transcriptions');

    const wanwuAi = useAppStore.getState().aiConfigs['wanwu'];
    expect(wanwuAi).toBeDefined();
    expect(wanwuAi.endpoint).toBe('https://wan.vnet.com/v1/chat/completions');
    expect(useAppStore.getState().templatesSubTab).toBe('templates');
    expect(useAppStore.getState().settingsSubTab).toBe('stt');
  });

  it('instructs model to translate template headings when target summary language is non-Chinese', async () => {
    let capturedSys = '';
    let capturedUser = '';
    await summarizeSessionWithAi({
      opts: {
        providerId: 'openai',
        config: {
          apiKey: 'sk-test',
          endpoint: 'https://api.openai.com/v1/chat/completions',
          model: 'gpt-4o-mini',
          customFormat: 'openai',
        },
        bridge: {
          proxyHttp: async (req: { bodyText?: string }) => {
            const parsed = JSON.parse(req.bodyText ?? '{}') as {
              messages?: Array<{ role: string; content: string }>;
            };
            capturedSys = parsed.messages?.find((m) => m.role === 'system')?.content ?? '';
            capturedUser = parsed.messages?.find((m) => m.role === 'user')?.content ?? '';
            return {
              ok: true,
              status: 200,
              bodyText: JSON.stringify({
                choices: [{ message: { content: '[[TITLE: Weekly Sync]]\n\n## 1. Core Conclusion\nDone.' } }],
              }),
            };
          },
        } as unknown as PlatformBridge,
      },
      template: BUILTIN_TEMPLATES[0],
      sourceLang: 'zh-CN',
      targetLang: 'en-US',
      segments: [
        {
          id: 's1',
          speakerId: 'mic',
          speakerLabel: '我方',
          speakerRole: 'me',
          startMs: 0,
          endMs: 1000,
          text: '今天主要确认上线计划。',
        },
      ],
      preferMultimodalAudio: false,
    });
    expect(capturedSys).toContain('英语（English）');
    expect(capturedSys).toContain('包括所有章节标题');
    expect(capturedSys).toContain('严禁在最终输出中直接保留中文标题');
    expect(capturedUser).toContain('英语（English）');
  });

  it('infers and executes Querit POST JSON search requests properly', () => {
    expect(inferCustomSearchBaseType('https://api.querit.ai/v1/search')).toBe('querit');
    const req = buildExternalSearchRequest('Azure Speech REST API', {
      mode: 'external-only',
      externalProvider: 'querit',
      apiKey: 'qr-test-key',
      endpoint: 'https://api.querit.ai/v1/search',
      maxResults: 5,
    });
    expect(req.method).toBe('POST');
    expect(req.url).toBe('https://api.querit.ai/v1/search');
    expect(req.headers.Authorization).toBe('Bearer qr-test-key');
    expect(JSON.parse(req.bodyText ?? '{}')).toEqual({
      query: 'Azure Speech REST API',
      count: 5,
    });
    const parsed = parseExternalSearchResponse(
      'querit',
      JSON.stringify({
        error_code: 200,
        error_msg: '',
        search_id: 8842013,
        results: {
          result: [
            {
              title: 'Azure Speech Docs',
              url: 'https://learn.microsoft.com/azure/ai-services/speech-service/',
              snippet: 'Official REST API guide',
            },
          ],
        },
      }),
      5,
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0].snippet).toBe('Official REST API guide');

    expect(() =>
      parseExternalSearchResponse(
        'querit',
        JSON.stringify({ error_code: '400', error_msg: 'Missing request body' }),
        5,
      ),
    ).toThrow(/Querit 搜索请求失败 \(400\)/);

    const enWithRefs = appendCitationsSectionIfMissing('# Summary\nDone.', parsed, 'en-US');
    expect(enWithRefs).toContain('## References');
    expect(enWithRefs).not.toContain('## 参考来源');

    const jaWithRefs = appendCitationsSectionIfMissing('# 要約\n完了。', parsed, 'ja-JP');
    expect(jaWithRefs).toContain('## 参考資料');

    const customSearchId = useAppStore.getState().addCustomSearchProvider('querit', 'My Gateway');
    useAppStore.getState().updateCustomSearchProvider(customSearchId, {
      config: { endpoint: 'https://my-gateway.example.com/custom-endpoint' },
    });
    const updatedCustom = useAppStore
      .getState()
      .customSearchProviders.find((c) => c.id === customSearchId);
    expect(updatedCustom?.baseType).toBe('querit');
    useAppStore.getState().deleteCustomSearchProvider(customSearchId);
  });
});
