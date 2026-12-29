// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  buildStandaloneSummaryHtml,
  ensureKeyframesReferencedInMarkdown,
  formatKeyframesForSummaryPrompt,
  getKeyframeDisplayNumber,
  resolveKeyframePlaceholdersInMarkdown,
} from '../src/services/export/keyframe-report';
import { buildSummaryPrintableHtml } from '../src/services/export/pdf-export';
import {
  buildScreenAssistantPrompts,
  extractRecentTranscriptSnippet,
  getEffectiveVisionAiChain,
  parseVisionAnalysisOutput,
} from '../src/services/screen-assistant';
import {
  resolveAiNativeWebSearchDetail,
  resolveAiVisionDetail,
} from '../src/config/ai-providers';
import {
  inspectOllamaModelCapabilities,
  parseDiscoveredModels,
  probeModelNativeWebSearchSupport,
  probeModelVisionSupport,
} from '../src/services/ai/model-discovery';
import { useAppStore } from '../src/store/app-store';
import {
  runAiTextCompletionStream,
  runAiVisionCompletionStream,
} from '../src/services/ai/ai-client';
import { estimateDataUrlByteSize } from '../src/services/platform/web-snipper';
import {
  computeVisionOverlayHeight,
  OVERLAY_MAX_HEIGHT,
} from '../src/utils/overlay-layout';
import type { PlatformBridge } from '../src/services/platform/platform-bridge';
import { useRuntimeStore } from '../src/store/runtime-store';
import { renderSafeMarkdown } from '../src/services/security/sanitize';
import type { RecordingSession, SessionKeyframe } from '../src/types/domain';

describe('Cross-Platform Screen Assistant & Keyframe Report (Windows / macOS / Web)', () => {
  const sampleKeyframes: SessionKeyframe[] = [
    {
      id: 'kf-1',
      timestamp: 135_000,
      capturedAt: 1700000135000,
      imagePath: 'C:\\Users\\Test\\AppData\\Roaming\\VoiceKitchen\\sessions\\s1\\keyframes\\kf-1.jpg',
      transcriptSnippet: '[02:10] 对方 (系统音): 这里返回了 403 报错',
      aiAnalysis: '📍 画面定位：Azure WAF 日志页\n🔍 核心问题：规则 942100 触发拦截\n💡 建议动作：添加排除规则',
      caption: 'Azure WAF 403 拦截日志',
    },
    {
      id: 'kf-2',
      timestamp: 240_000,
      capturedAt: 1700000240000,
      imagePath: 'web-kf://s1/kf-2.jpg',
      transcriptSnippet: '',
      aiAnalysis: '📍 画面定位：Application Gateway 后端池\n🔍 核心问题：健康探测超时\n💡 建议动作：检查 443 端口',
      caption: '后端池健康探测超时',
    },
  ];

  it('parses caption and structured vision analysis cleanly', () => {
    const raw = [
      '图注：Azure WAF 403 拦截报错',
      '💡 内容解读：Azure Portal WAF 策略规则 942100 拦截了正常 API 请求',
      '🎯 关注要点：对特定 Header 添加排除项并复测',
    ].join('\n');

    const parsed = parseVisionAnalysisOutput(raw);
    expect(parsed.caption).toBe('Azure WAF 403 拦截报错');
    expect(parsed.analysis).toContain('💡 内容解读');
    expect(parsed.analysis).not.toContain('图注：');
  });

  it('extracts recent 30s transcript snippet strictly by time window', () => {
    const session: RecordingSession = {
      id: 'sess-kf',
      title: '测试会议',
      createdAt: Date.now(),
      durationMs: 180_000,
      sourceLanguage: 'auto',
      targetLanguage: 'zh-CN',
      sampleRate: 16000,
      channels: 2,
      hasSystemAudio: true,
      hasMicAudio: true,
      speakerNames: { me: '我方', remote: '对方' },
      segments: [
        {
          id: 's1',
          speakerId: 'me',
          speakerLabel: '我方 (麦克风)',
          speakerRole: 'me',
          startMs: 100_000,
          endMs: 130_000,
          text: '较早的发言（超出 30 秒窗口）',
        },
        {
          id: 's2',
          speakerId: 'remote',
          speakerLabel: '对方 (系统音)',
          speakerRole: 'remote',
          startMs: 155_000,
          endMs: 175_000,
          text: '你看屏幕上这个 403 报错',
        },
      ],
    };

    const snippet = extractRecentTranscriptSnippet(session);
    expect(snippet).not.toContain('较早的发言');
    expect(snippet).toContain('对方 (系统音): 你看屏幕上这个 403 报错');
  });

  it('does not pull stale segments outside 30s window during silent recording gap', () => {
    const session: RecordingSession = {
      id: 'sess-silent-gap',
      title: '测试会议',
      createdAt: Date.now(),
      durationMs: 240_000,
      sourceLanguage: 'auto',
      targetLanguage: 'zh-CN',
      sampleRate: 16000,
      channels: 2,
      hasSystemAudio: true,
      hasMicAudio: true,
      speakerNames: { me: '我方', remote: '对方' },
      segments: [
        {
          id: 's1',
          speakerId: 'me',
          speakerLabel: '我方 (麦克风)',
          speakerRole: 'me',
          startMs: 30_000,
          endMs: 45_000,
          text: '三分钟前讨论的旧话题',
        },
      ],
    };

    useRuntimeStore.setState({
      recordingStatus: 'recording',
      recordingSessionId: 'sess-silent-gap',
      recordingDurationMs: 220_000,
      interimSegments: {},
    });
    try {
      const snippet = extractRecentTranscriptSnippet(session);
      expect(snippet).toBe('');
    } finally {
      useRuntimeStore.setState({
        recordingStatus: 'idle',
        recordingSessionId: null,
        recordingDurationMs: 0,
        interimSegments: {},
      });
    }
  });

  it('builds content-explanation prompts that prominently inject transcript context', () => {
    const { systemPrompt, userText } = buildScreenAssistantPrompts(
      '[01:10] 对方 (系统音): 这个架构里前面要加一层原生 WAF',
      '',
    );
    expect(systemPrompt).toContain('内容解释');
    expect(systemPrompt).toContain('不要流水账式罗列');
    expect(userText).toContain('最近语音转写上下文');
    expect(userText).toContain('原生 WAF');
  });

  it('formats keyframe prompt, appends unreferenced keyframes, renders data:image safely, and exports standalone HTML', () => {
    const promptBlock = formatKeyframesForSummaryPrompt(sampleKeyframes);
    expect(promptBlock).toContain('关键帧 #1 [02:15]');
    expect(promptBlock).toContain('[[KEYFRAME:#1]]');

    const withMissing = ensureKeyframesReferencedInMarkdown(
      '排查过程：\n[[KEYFRAME:#1]]\n结论：需要放行规则。',
      sampleKeyframes,
    );
    expect(withMissing).toContain('## 关键画面佐证');
    expect(withMissing).toContain('[[KEYFRAME:#2]]');

    const fakeDataUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD=';
    const resolved = resolveKeyframePlaceholdersInMarkdown(withMissing, sampleKeyframes, {
      'kf-1': fakeDataUrl,
      'kf-2': fakeDataUrl,
    });

    const safeHtml = renderSafeMarkdown(`${resolved}\n\n![leak](https://evil.example.com/pixel.png)`);
    expect(safeHtml).toContain(`src="${fakeDataUrl}"`);
    expect(safeHtml).not.toContain('https://evil.example.com/pixel.png');

    const htmlDoc = buildStandaloneSummaryHtml(
      {
        id: 'sess-kf',
        title: 'Azure WAF 排查战报',
        createdAt: 1700000000000,
        durationMs: 300_000,
        sourceLanguage: 'auto',
        targetLanguage: 'zh-CN',
        sampleRate: 16000,
        channels: 2,
        hasSystemAudio: true,
        hasMicAudio: true,
        speakerNames: {},
        segments: [],
        keyframes: sampleKeyframes,
      },
      resolved,
    );
    expect(htmlDoc).toContain('<!DOCTYPE html>');
    expect(htmlDoc).toContain('Voice Kitchen 图文战报');
    expect(htmlDoc).toContain('Azure WAF 排查战报');
    expect(htmlDoc).toContain('含 2 张关键帧截图');
    expect(htmlDoc).toContain(`src="${fakeDataUrl}"`);
  });

  it('uses stable keyframe index after deleting middle frame without shifting #3 to #2', () => {
    const remaining: SessionKeyframe[] = [
      { ...sampleKeyframes[0], id: 'kf-1', index: 1, caption: '第一张' },
      { ...sampleKeyframes[1], id: 'kf-3', index: 3, caption: '第三张' },
    ];
    expect(getKeyframeDisplayNumber(remaining[0], 0)).toBe(1);
    expect(getKeyframeDisplayNumber(remaining[1], 1)).toBe(3);

    const promptBlock = formatKeyframesForSummaryPrompt(remaining);
    expect(promptBlock).toContain('关键帧 #1');
    expect(promptBlock).toContain('关键帧 #3');
    expect(promptBlock).not.toContain('关键帧 #2');

    const withMissing = ensureKeyframesReferencedInMarkdown('[[KEYFRAME:#3]]', remaining);
    expect(withMissing).toContain('[[KEYFRAME:#1]]');
    expect(withMissing).not.toContain('[[KEYFRAME:#2]]');

    const resolved = resolveKeyframePlaceholdersInMarkdown(
      '旧占位：[[KEYFRAME:#2]] 新占位：[[KEYFRAME:#3]]',
      remaining,
      {
        'kf-1': 'data:image/jpeg;base64,AAA=',
        'kf-3': 'data:image/jpeg;base64,CCC=',
      },
    );
    expect(resolved).not.toContain('关键帧 #2');
    expect(resolved).toContain('关键帧 #3');
    expect(resolved).toContain('data:image/jpeg;base64,CCC=');

    const printable = buildSummaryPrintableHtml(
      {
        id: 'sess-pdf',
        title: 'PDF 测试',
        createdAt: 1700000000000,
        durationMs: 120_000,
        sourceLanguage: 'auto',
        targetLanguage: 'zh-CN',
        sampleRate: 16000,
        channels: 2,
        hasSystemAudio: true,
        hasMicAudio: true,
        speakerNames: {},
        segments: [],
        keyframes: remaining,
      },
      resolved,
    );
    expect(printable).toContain('break-inside: avoid;');
    expect(printable).toContain('data:image/jpeg;base64,CCC=');
    expect(printable).toContain('Voice Kitchen');
  });

  it('computes overlay heights within clamp and estimates web dataUrl byte size accurately', () => {
    expect(computeVisionOverlayHeight(false, false, false)).toBe(96);
    expect(computeVisionOverlayHeight(false, true, true)).toBe(154);
    expect(computeVisionOverlayHeight(false, true, false)).toBe(356);
    expect(computeVisionOverlayHeight(true, true, false)).toBeLessThanOrEqual(OVERLAY_MAX_HEIGHT);
    // "Hello" in base64 is "SGVsbG8=" (5 bytes)
    expect(estimateDataUrlByteSize('data:image/jpeg;base64,SGVsbG8=')).toBe(5);
    expect(estimateDataUrlByteSize('data:image/jpeg;base64,SGk=')).toBe(2);

    // Web snip capture flag hides in-page FloatingPill and resets cleanly
    useRuntimeStore.getState().setWebSnipCapturing(true);
    expect(useRuntimeStore.getState().webSnipCapturing).toBe(true);
    useRuntimeStore.getState().resetRuntime();
    expect(useRuntimeStore.getState().webSnipCapturing).toBe(false);
  });

  it('does not silently fall back to proxyHttp on 429/500 or empty stream', async () => {
    const proxyHttp = vi.fn();
    const fakeBridge = {
      isDesktop: true,
      platformName: 'macos',
      proxyHttp,
    } as unknown as PlatformBridge;

    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response('rate limited', { status: 429 }),
      ) as unknown as typeof fetch;

      await expect(
        runAiVisionCompletionStream(
          {
            providerId: 'openai',
            config: {
              apiKey: 'sk-test',
              endpoint: 'https://api.openai.com/v1/chat/completions',
              model: 'gpt-4o',
              customFormat: 'openai',
            },
            bridge: fakeBridge,
          },
          'sys',
          'user',
          'data:image/jpeg;base64,/9j/4AAQ=',
        ),
      ).rejects.toThrow(/429/);
      expect(proxyHttp).not.toHaveBeenCalled();

      const emptyStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response(emptyStream, { status: 200 }),
      ) as unknown as typeof fetch;

      await expect(
        runAiTextCompletionStream(
          {
            providerId: 'openai',
            config: {
              apiKey: 'sk-test',
              endpoint: 'https://api.openai.com/v1/chat/completions',
              model: 'gpt-4o',
              customFormat: 'openai',
            },
            bridge: fakeBridge,
          },
          'sys',
          'hello',
        ),
      ).rejects.toThrow(/空内容/);
      expect(proxyHttp).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('resolves vision & native web search capabilities with endpoint/probe/override/rule priority', () => {
    expect(resolveAiVisionDetail('gemini', { model: 'gemini-2.5-flash' })).toEqual({
      supported: true,
      source: 'rule',
    });
    expect(resolveAiVisionDetail('deepseek', { model: 'deepseek-chat' })).toEqual({
      supported: false,
      source: 'rule',
    });
    expect(resolveAiVisionDetail('openai', { model: 'gpt-4o-audio-preview' })).toEqual({
      supported: false,
      source: 'rule',
    });
    expect(resolveAiVisionDetail('openai', { model: 'gpt-4o-mini' })).toEqual({
      supported: true,
      source: 'rule',
    });
    // Probe result overrides rule for exact model, and invalidates when model changes
    expect(
      resolveAiVisionDetail('wanwu', {
        model: 'my-custom-text-model',
        detectedVision: false,
        detectedVisionModel: 'my-custom-text-model',
        detectedVisionSource: 'probe',
        supportsVisionOverride: true,
      }),
    ).toEqual({ supported: false, source: 'probe' });
    expect(
      resolveAiVisionDetail('wanwu', {
        model: 'another-model',
        detectedVision: false,
        detectedVisionModel: 'my-custom-text-model',
        detectedVisionSource: 'probe',
        supportsVisionOverride: true,
      }),
    ).toEqual({ supported: true, source: 'override' });

    // Native web search probe overrides static rule when gateway rejects search params
    const probedOff = resolveAiNativeWebSearchDetail('openai', {
      model: 'gpt-4o',
      detectedNativeWebSearch: false,
      detectedNativeWebSearchModel: 'gpt-4o',
      detectedNativeWebSearchSource: 'probe',
    });
    expect(probedOff.supported).toBe(false);
    expect(probedOff.source).toBe('probe');
  });

  it('parses both vision and audio modalities from /models and Ollama /api/show, and runs lightweight vision/web-search probes safely', async () => {
    const discovered = parseDiscoveredModels(
      'custom-openai',
      JSON.stringify({
        data: [
          { id: 'omni-pro', input_modalities: ['text', 'image', 'audio'] },
          { id: 'vl-fast', capabilities: { vision: true, audio: false } },
          { id: 'text-only', input_modalities: ['text'] },
        ],
      }),
      'openai',
    );
    expect(discovered.find((m) => m.id === 'omni-pro')).toMatchObject({
      supportsVision: true,
      supportsAudio: true,
      source: 'endpoint',
    });
    expect(discovered.find((m) => m.id === 'vl-fast')).toMatchObject({
      supportsVision: true,
      supportsAudio: false,
      source: 'endpoint',
    });
    expect(discovered.find((m) => m.id === 'text-only')).toMatchObject({
      supportsVision: false,
      supportsAudio: false,
      source: 'endpoint',
    });

    const proxyHttp = vi.fn();
    const fakeBridge = {
      isDesktop: true,
      platformName: 'windows',
      proxyHttp,
    } as unknown as PlatformBridge;

    // Ollama /api/show returns vision + no audio
    proxyHttp.mockResolvedValueOnce({
      ok: true,
      status: 200,
      bodyText: JSON.stringify({ capabilities: ['completion', 'vision'] }),
    });
    const ollamaCaps = await inspectOllamaModelCapabilities(
      {
        apiKey: '',
        endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
        model: 'qwen2.5vl:7b',
        customFormat: 'openai',
      },
      'qwen2.5vl:7b',
      fakeBridge,
    );
    expect(ollamaCaps).toEqual({ supportsAudio: false, supportsVision: true });

    // Vision probe: 200 OK -> supported: true
    proxyHttp.mockResolvedValueOnce({
      ok: true,
      status: 200,
      bodyText: JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
    });
    const visOk = await probeModelVisionSupport(
      'wanwu',
      {
        apiKey: 'sk-test',
        endpoint: 'https://wan.vnet.com/v1/chat/completions',
        model: 'gpt-4o',
        customFormat: 'openai',
      },
      fakeBridge,
    );
    expect(visOk.supported).toBe(true);

    // Vision probe: 400 image_url unsupported -> supported: false
    proxyHttp.mockResolvedValueOnce({
      ok: false,
      status: 400,
      bodyText: '{"error":{"message":"image_url is not supported by this model"}}',
    });
    const visNo = await probeModelVisionSupport(
      'deepseek',
      {
        apiKey: 'sk-test',
        endpoint: 'https://api.deepseek.com/v1/chat/completions',
        model: 'deepseek-chat',
        customFormat: 'openai',
      },
      fakeBridge,
    );
    expect(visNo.supported).toBe(false);

    // Native web search probe: gateway rejects tool param -> supported: false
    proxyHttp.mockResolvedValueOnce({
      ok: false,
      status: 400,
      bodyText: '{"error":{"message":"unknown tool type: deepseek_web_search"}}',
    });
    const wsNo = await probeModelNativeWebSearchSupport(
      'deepseek',
      {
        apiKey: 'sk-test',
        endpoint: 'https://api.deepseek.com/v1/chat/completions',
        model: 'deepseek-flash',
        customFormat: 'openai',
      },
      fakeBridge,
    );
    expect(wsNo?.supported).toBe(false);

    // Native web search probe: 429 rate limit -> returns null instead of false negative
    proxyHttp.mockResolvedValueOnce({
      ok: false,
      status: 429,
      bodyText: 'rate limited',
    });
    const wsRateLimited = await probeModelNativeWebSearchSupport(
      'gemini',
      {
        apiKey: 'gm-test',
        endpoint: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-2.5-flash',
        customFormat: 'openai',
      },
      fakeBridge,
    );
    expect(wsRateLimited).toBeNull();
  });

  it('prioritizes vision-capable providers ahead of text-only providers in screen capture chain', () => {
    const snap = useAppStore.getState();
    const state = {
      ...snap,
      aiEnabled: true,
      aiFailoverChain: ['deepseek', 'gemini'],
      aiConfigs: {
        ...snap.aiConfigs,
        deepseek: {
          ...snap.aiConfigs.deepseek,
          apiKey: 'sk-deepseek',
          model: 'deepseek-chat',
          detectedVision: false,
          detectedVisionModel: 'deepseek-chat',
          detectedVisionSource: 'probe' as const,
        },
        gemini: {
          ...snap.aiConfigs.gemini,
          apiKey: 'gm-key',
          model: 'gemini-2.5-flash',
          detectedVision: true,
          detectedVisionModel: 'gemini-2.5-flash',
          detectedVisionSource: 'probe' as const,
        },
      },
      settings: {
        ...snap.settings,
        visionAiProviderKey: '',
      },
    };
    const chain = getEffectiveVisionAiChain(state, true);
    expect(chain.map((e) => e.key)).toEqual(['gemini', 'deepseek']);
  });
});
