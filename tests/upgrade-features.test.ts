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

import {
  resolveAiAudioMultimodalDetail,
  supportsNativeWebSearch,
} from '../src/config/ai-providers';
import { BUILTIN_TEMPLATES } from '../src/config/templates';
import {
  parseOpenAiResponsesOutput,
  summarizeSessionWithAi,
} from '../src/services/ai/ai-client';
import {
  deriveModelsEndpoints,
  parseDiscoveredModels,
} from '../src/services/ai/model-discovery';
import {
  buildExternalSearchRequest,
  parseExternalSearchResponse,
  sanitizeCitationUrl,
} from '../src/services/ai/web-search';
import { DualChannelVadSegmenter, VAD_FRAME_SAMPLES } from '../src/services/audio/vad-segmenter';
import type { PlatformBridge } from '../src/services/platform/platform-bridge';
import { buildAzureSttUrl, normalizeAzureEndpoint } from '../src/services/stt/azure';
import { useAppStore } from '../src/store/app-store';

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
      systemPrompt: 'sys',
      userPromptTemplate: '{{content}}',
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
          enabled: true,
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
    expect(calls[0].body?.tools).toEqual([{ type: 'deepseek_web_search' }]);

    // 2. Gemini native search appends groundingMetadata citations
    calls.length = 0;
    const gemRes = await summarizeSessionWithAi({
      opts: {
        providerId: 'gemini',
        config: {
          enabled: true,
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
          enabled: true,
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
          enabled: true,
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
});
