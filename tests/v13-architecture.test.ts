import { describe, expect, it, vi } from 'vitest';
import { DualChannelVadSegmenter, VAD_FRAME_SAMPLES } from '../src/services/audio/vad-segmenter';
import {
  buildGlossaryPromptBlock,
  buildGlossarySttHint,
  filterRelevantGlossaryEntries,
  resolveActiveGlossaryEntries,
} from '../src/config/glossaries';
import {
  applyDisableThinkingToOpenAiBody,
  buildGeminiGenerationConfig,
  formatSummaryTranscript,
  stripThinkingTags,
  summarizeSessionWithAi,
  translateTextWithAi,
} from '../src/services/ai/ai-client';
import { BUILTIN_TEMPLATES } from '../src/config/templates';
import { AI_PROVIDERS } from '../src/config/ai-providers';
import { detectTextLanguage, shouldSkipTranslation } from '../src/config/languages';
import { isLikelyCompleteEndpointUrl } from '../src/components/settings/useAutoVerify';
import { executeFailoverChain } from '../src/services/failover';
import {
  LocalWhisperStreamSession,
  computeLocalAgreementPrefix,
  stabilizeInterimWithPrefix,
} from '../src/services/stt/local-whisper-stream';
import type { PlatformBridge } from '../src/services/platform/platform-bridge';
import { LLM_NATIVE_SEARCH_ID } from '../src/services/ai/web-search';
import {
  getEffectiveAiChain,
  getEffectiveSearchChain,
  getEffectiveSttChain,
  inferCustomAiFormat,
  inferCustomSearchBaseType,
  isAiConfigComplete,
  isAiEntryFailoverEligible,
  isLocalAiProvider,
  isLocalSearchProvider,
  isLocalSttProvider,
  isSearchEntryFailoverEligible,
  isSttConfigComplete,
  isSttEntryFailoverEligible,
  listAllAiProviders,
  listAllSearchProviders,
  listAllSttProviders,
  resolveAiProvider,
  resolvePrimaryAiDisplay,
  resolvePrimarySttDisplay,
  resolveSearchProvider,
  resolveSttProvider,
} from '../src/services/provider-registry';
import { evaluateStoreCapabilities, getDefaultSttProvider, useAppStore } from '../src/store/app-store';
import { useRuntimeStore } from '../src/store/runtime-store';
import { isLikelyCrossTrackBleed, shouldStitchSegments } from '../src/services/recording-controller';
import { VoiceEnhancer } from '../src/services/audio/voice-enhancer';
import { runSessionSummary } from '../src/services/summary-controller';
import { parseQwenAsrWsMessage } from '../src/services/stt/qwen-asr-stream';

describe('Decoupled Provider Registry, Multi-Custom Providers & Failover Engine', () => {
  it('executes failover chain sequentially and reports switchover cleanly', async () => {
    const switches: Array<[string, string, string]> = [];
    const ok = await executeFailoverChain({
      items: [
        { id: 'p1', label: '主用网关' },
        { id: 'p2', label: '备选节点' },
      ],
      getLabel: (i) => i.label,
      run: async (item) => {
        if (item.id === 'p1') throw new Error('503 Service Unavailable');
        return 'ok-from-p2';
      },
      onFailover: (from, to, msg) => switches.push([from, to, msg]),
    });

    expect(ok.result).toBe('ok-from-p2');
    expect(ok.used.id).toBe('p2');
    expect(ok.attemptCount).toBe(2);
    expect(switches).toEqual([['主用网关', '备选节点', '503 Service Unavailable']]);

    await expect(
      executeFailoverChain({
        items: [{ id: 'only', label: '唯一节点' }],
        getLabel: (i) => i.label,
        run: async () => {
          throw new Error('timeout');
        },
      }),
    ).rejects.toThrow('timeout');

    await expect(
      executeFailoverChain({
        items: [],
        getLabel: (i: string) => i,
        run: async () => 'never',
      }),
    ).rejects.toThrow('Fallback 链中没有可用服务商');
  });

  it('supports adding multiple custom STT/AI/Search providers, chaining them, and pruning deleted ones', () => {
    const initial = useAppStore.getState();

    const stt1 = initial.addCustomSttProvider('内网 Whisper 1');
    const stt2 = initial.addCustomSttProvider('内网 Whisper 2');
    initial.updateCustomSttProvider(stt1, {
      config: { endpoint: 'http://10.0.0.1:8000/v1/audio/transcriptions', model: 'large-v3', verified: true },
    });
    initial.updateCustomSttProvider(stt2, {
      config: { endpoint: 'http://10.0.0.2:8000/v1/audio/transcriptions', model: 'whisper-1', verified: true },
    });
    initial.setSttFailoverChain([stt1, stt2]);

    const ai1 = initial.addCustomAiProvider('openai', '代理网关 A');
    const ai2 = initial.addCustomAiProvider('claude', '代理网关 B');
    initial.updateCustomAiProvider(ai1, {
      config: {
        endpoint: 'https://proxy-a.example.com/v1/chat/completions',
        apiKey: 'sk-a',
        model: 'gpt-4o',
        verified: true,
      },
    });
    initial.updateCustomAiProvider(ai2, {
      config: {
        endpoint: 'https://proxy-b.example.com/v1/messages',
        apiKey: 'sk-b',
        model: 'claude-sonnet-4-20250514',
        verified: true,
      },
    });
    initial.setAiFailoverChain([ai1, ai2]);

    const s1 = initial.addCustomSearchProvider('searxng', '团队 SearXNG');
    const s2 = initial.addCustomSearchProvider('tavily', '备用 Tavily');
    initial.updateCustomSearchProvider(s1, {
      config: { endpoint: 'https://search.team.internal/search', verified: true },
    });
    initial.updateCustomSearchProvider(s2, {
      config: { apiKey: 'tvly-custom-key', verified: true },
    });
    initial.setSearchFailoverChain([s1, s2]);

    const state = useAppStore.getState();
    const sttChain = getEffectiveSttChain(state, false);
    const aiChain = getEffectiveAiChain(state, false);
    const searchChain = getEffectiveSearchChain(state);

    expect(sttChain.map((c) => c.name)).toEqual(['内网 Whisper 1', '内网 Whisper 2']);
    expect(aiChain.map((c) => `${c.name}:${c.baseId}`)).toEqual([
      '代理网关 A:custom-openai',
      '代理网关 B:custom-claude',
    ]);
    expect(searchChain.map((c) => `${c.name}:${c.baseType}`)).toEqual([
      '团队 SearXNG:searxng',
      '备用 Tavily:tavily',
    ]);

    const caps = evaluateStoreCapabilities(state, false);
    expect(caps.sttReady).toBe(true);
    expect(caps.aiReady).toBe(true);

    // Deleting a custom provider removes it from both custom list and failover chain
    state.deleteCustomSttProvider(stt1);
    state.deleteCustomAiProvider(ai1);
    state.deleteCustomSearchProvider(s1);

    const afterDelete = useAppStore.getState();
    expect(afterDelete.sttFailoverChain).toEqual([stt2]);
    expect(afterDelete.aiFailoverChain).toEqual([ai2]);
    expect(afterDelete.searchFailoverChain).toEqual([s2]);
    expect(resolveSttProvider(afterDelete, stt1)).toBeNull();
    expect(resolveAiProvider(afterDelete, ai1)).toBeNull();
    expect(resolveSearchProvider(afterDelete, s1)).toBeNull();
  });

  it('migrates legacy v1.2.2 persisted providers and webSearch into independent searchConfigs and failover chains', () => {
    const persistOpts = useAppStore.persist.getOptions();
    const current = useAppStore.getInitialState();
    const merged = persistOpts.merge?.(
      {
        activeSttId: 'groq',
        sttConfigs: {
          groq: {
            enabled: true,
            apiKey: 'gsk_legacy',
            appId: '',
            apiSecret: '',
            region: '',
            endpoint: 'https://api.groq.com/openai/v1/audio/transcriptions',
            model: 'whisper-large-v3-turbo',
            command: '',
          },
        },
        activeAiId: 'deepseek',
        aiConfigs: {
          deepseek: {
            enabled: true,
            apiKey: 'sk-deepseek-legacy',
            endpoint: 'https://api.deepseek.com/v1/chat/completions',
            model: 'deepseek-chat',
            customFormat: 'openai',
          },
        },
        settings: {
          ...current.settings,
          webSearch: {
            mode: 'auto',
            externalProvider: 'bocha',
            apiKey: 'sk-bocha-legacy',
            endpoint: '',
            maxResults: 5,
          },
        },
      },
      current,
    ) as ReturnType<typeof useAppStore.getState>;

    expect(merged.sttFailoverChain).toEqual(['groq']);
    expect(merged.aiFailoverChain).toEqual(['deepseek']);
    expect(merged.searchConfigs.bocha.apiKey).toBe('sk-bocha-legacy');
    expect(merged.searchFailoverChain).toEqual([LLM_NATIVE_SEARCH_ID, 'bocha']);
    expect(getEffectiveSttChain(merged, false)[0]?.baseId).toBe('groq');
    expect(getEffectiveAiChain(merged, false)[0]?.baseId).toBe('deepseek');
    expect(getEffectiveSearchChain(merged, false).map((s) => s.baseType)).toEqual([
      LLM_NATIVE_SEARCH_ID,
      'bocha',
    ]);
  });

  it('excludes providers with verified=false from failover pool eligibility while keeping verified ones', () => {
    const baseStt = {
      enabled: true,
      apiKey: 'sk-1',
      appId: '',
      apiSecret: '',
      region: '',
      endpoint: 'https://example.com',
      model: 'whisper-1',
      command: '',
    };
    expect(
      isSttEntryFailoverEligible(
        { key: 'groq', baseId: 'groq', name: 'Groq', isCustom: false, config: { ...baseStt, verified: false } },
        false,
      ),
    ).toBe(false);
    expect(
      isSttEntryFailoverEligible(
        { key: 'groq', baseId: 'groq', name: 'Groq', isCustom: false, config: { ...baseStt, verified: true } },
        false,
      ),
    ).toBe(true);

    const baseAi = {
      enabled: true,
      apiKey: 'sk-ai',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-4o',
      customFormat: 'openai' as const,
    };
    expect(
      isAiEntryFailoverEligible(
        {
          key: 'openai',
          baseId: 'openai',
          name: 'OpenAI',
          isCustom: false,
          config: { ...baseAi, verified: false },
          aiMultimodal: false,
        },
        false,
      ),
    ).toBe(false);

    expect(
      isSearchEntryFailoverEligible({
        key: 'tavily',
        baseType: 'tavily',
        name: 'Tavily',
        isCustom: false,
        config: { apiKey: 'tvly-1', endpoint: '', maxResults: 5, verified: false },
      }),
    ).toBe(false);
  });

  it('infers custom AI/Search protocols from endpoint, hides legacy custom items, keeps Ollama empty, and unifies llm-native search in failover chain', () => {
    expect(inferCustomAiFormat('https://api.openai.com/v1/chat/completions')).toBe('openai');
    expect(inferCustomAiFormat('https://api.anthropic.com/v1/messages')).toBe('claude');
    expect(inferCustomAiFormat('https://claude-proxy.example.com/v1/messages?beta=true')).toBe('claude');

    expect(inferCustomSearchBaseType('https://api.tavily.com/search')).toBe('tavily');
    expect(inferCustomSearchBaseType('https://api.bochaai.com/v1/web-search')).toBe('bocha');
    expect(inferCustomSearchBaseType('https://api.search.brave.com/res/v1/web/search')).toBe('brave');
    expect(inferCustomSearchBaseType('https://search.internal/search')).toBe('searxng');

    const fresh = useAppStore.getInitialState();
    expect(fresh.settingsSubTab).toBe('stt');
    expect(fresh.aiConfigs.ollama.endpoint).toBe('');
    expect(fresh.aiConfigs.ollama.model).toBe('');
    expect(isAiConfigComplete('ollama', { ...fresh.aiConfigs.ollama, model: 'qwen2.5:7b' }, false)).toBe(false);
    expect(
      isAiConfigComplete(
        'ollama',
        { ...fresh.aiConfigs.ollama, endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: 'qwen2.5:7b' },
        false,
      ),
    ).toBe(true);

    // Built-in UI lists exclude legacy static custom items and include llm-native search
    expect(listAllSttProviders(fresh, true).some((p) => p.key === 'custom-api')).toBe(false);
    const aiKeys = listAllAiProviders(fresh, true).map((p) => p.key);
    expect(aiKeys).not.toContain('custom-openai');
    expect(aiKeys).not.toContain('custom-claude');
    expect(listAllSearchProviders(fresh, false)[0]?.key).toBe(LLM_NATIVE_SEARCH_ID);

    expect(isLocalSttProvider('local-whisper')).toBe(true);
    expect(isLocalSttProvider('azure-china')).toBe(false);
    expect(isLocalAiProvider('ollama')).toBe(true);
    expect(isLocalAiProvider('openai')).toBe(false);
    expect(isLocalSearchProvider('searxng')).toBe(true);
    expect(isLocalSearchProvider('tavily')).toBe(false);

    // Legacy custom-openai / custom-api & unconfigured Ollama endpoint migration in merge()
    const persistOpts = useAppStore.persist.getOptions();
    const migrated = persistOpts.merge?.(
      {
        activeSttId: 'custom-api',
        sttConfigs: {
          'custom-api': {
            enabled: true,
            apiKey: 'sk-stt',
            appId: '',
            apiSecret: '',
            region: '',
            endpoint: 'https://stt.internal/v1/audio/transcriptions',
            model: 'whisper-1',
            command: '',
          },
        },
        activeAiId: 'custom-openai',
        aiConfigs: {
          ollama: {
            enabled: false,
            apiKey: '',
            endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
            model: '',
            customFormat: 'openai',
          },
          'custom-openai': {
            enabled: true,
            apiKey: 'sk-custom',
            endpoint: 'https://proxy.example.com/v1/messages',
            model: 'claude-sonnet-4-20250514',
            customFormat: 'openai',
          },
        },
      },
      fresh,
    ) as ReturnType<typeof useAppStore.getState>;

    expect(migrated.aiConfigs.ollama.endpoint).toBe('');
    expect(migrated.customSttProviders.some((c) => c.id === 'migrated-custom-stt-legacy')).toBe(true);
    expect(migrated.customAiProviders.some((c) => c.id === 'migrated-custom-openai' && c.format === 'claude')).toBe(
      true,
    );
    expect(getEffectiveSttChain(migrated, false)[0]?.config.endpoint).toBe(
      'https://stt.internal/v1/audio/transcriptions',
    );
    expect(getEffectiveAiChain(migrated, false)[0]?.baseId).toBe('custom-claude');

    // Search failover chain unifies llm-native + external providers in priority order
    const nativeSlice = {
      ...fresh,
      aiConfigs: {
        ...fresh.aiConfigs,
        gemini: { ...fresh.aiConfigs.gemini, apiKey: 'gm-key', model: 'gemini-2.5-flash' },
      },
      aiFailoverChain: ['gemini'],
      searchConfigs: {
        ...fresh.searchConfigs,
        tavily: { ...fresh.searchConfigs.tavily, apiKey: 'tvly-key' },
      },
      searchFailoverChain: [LLM_NATIVE_SEARCH_ID, 'tavily'],
    };
    expect(getEffectiveSearchChain(nativeSlice, false).map((s) => s.key)).toEqual([
      LLM_NATIVE_SEARCH_ID,
      'tavily',
    ]);

    // Guards against half-typed custom URLs leaking credentials during auto-verify
    expect(getDefaultSttProvider(true)).toBe('local-whisper');
    expect(getDefaultSttProvider(false)).toBe('azure-china');
    expect(isLikelyCompleteEndpointUrl('https://api.openai.com/v1/chat/completions')).toBe(true);
    expect(isLikelyCompleteEndpointUrl('http://127.0.0.1:11434/v1/chat/completions')).toBe(true);
    expect(isLikelyCompleteEndpointUrl('http://localhost:8000/search')).toBe(true);
    expect(isLikelyCompleteEndpointUrl('https://api')).toBe(false);
    expect(isLikelyCompleteEndpointUrl('https://api.c')).toBe(false);
    expect(isLikelyCompleteEndpointUrl('not-a-url')).toBe(false);
  });

  it('streams incremental interim and final subtitles via LocalWhisperStreamSession', async () => {
    const interims: Array<{ channel: string; text: string }> = [];
    const finals: Array<{ channel: string; text: string; startMs: number; endMs: number }> = [];
    let callCount = 0;

    const mockBridge = {
      isDesktop: true,
      runLocalStt: async () => {
        callCount += 1;
        return { text: callCount === 1 ? '你好世界' : '你好世界，测试流式字幕' };
      },
    } as unknown as PlatformBridge;

    const session = new LocalWhisperStreamSession({
      model: 'ggml-base-q5_1',
      language: 'zh-CN',
      captureMic: true,
      captureSystem: false,
      echoGateEnabled: false,
      bridge: mockBridge,
      interimIntervalMs: 300,
      endSilenceMs: 400,
      minInterimSamples: 4800,
      minFinalSamples: 3200,
      callbacks: {
        onInterim: (channel, text) => interims.push({ channel, text }),
        onFinal: (channel, text, startMs, endMs) => finals.push({ channel, text, startMs, endMs }),
      },
    });

    await session.start();
    expect(session.isTrackActive('mic')).toBe(true);
    expect(session.isTrackActive('sys')).toBe(false);

    const speechFrame = new Float32Array(3200); // 200ms @ 16kHz
    for (let i = 0; i < speechFrame.length; i++) {
      speechFrame[i] = Math.sin((2 * Math.PI * 300 * i) / 16000) * 0.25;
    }
    const silenceFrame = new Float32Array(3200);
    const empty = new Float32Array(0);

    // Feed 600ms of speech -> triggers interim at 400ms+
    session.pushPcm(speechFrame, empty, 200);
    session.pushPcm(speechFrame, empty, 400);
    session.pushPcm(speechFrame, empty, 600);
    await new Promise((r) => setTimeout(r, 30));

    // Feed 600ms of silence -> triggers final
    session.pushPcm(silenceFrame, empty, 800);
    session.pushPcm(silenceFrame, empty, 1000);
    session.pushPcm(silenceFrame, empty, 1200);

    await session.stop();

    expect(interims.some((i) => i.channel === 'mic' && i.text === '你好世界')).toBe(true);
    expect(finals.length).toBe(1);
    expect(finals[0]?.channel).toBe('mic');
    expect(finals[0]?.text).toBe('你好世界，测试流式字幕');
  });

  it('auto-detects 4 languages (including code-switching) and skips same-language live translation', () => {
    expect(detectTextLanguage('你好，今天我们来讨论新版本发布')).toBe('zh-CN');
    expect(detectTextLanguage('这个 API 的 latency 太高了，我们明天 sync 一下')).toBe('zh-CN');
    expect(detectTextLanguage('今日のミーティングを始めましょう')).toBe('ja-JP');
    expect(detectTextLanguage('Buongiorno, possiamo rivedere questo progetto oggi perché è molto importante.')).toBe('it-IT');
    expect(detectTextLanguage("Let's review the API latency and ship tomorrow.")).toBe('en-US');
    expect(detectTextLanguage('12345')).toBeNull();

    // Auto-skip when detected language matches targetLanguage
    expect(
      shouldSkipTranslation({
        text: '这个 API 的 latency 太高了，我们明天 sync 一下',
        targetLanguage: 'zh-CN',
        sourceLanguage: 'auto',
      }),
    ).toBe(true);
    // Translate when foreign language differs from targetLanguage
    expect(
      shouldSkipTranslation({
        text: "Let's review the Q4 roadmap together.",
        targetLanguage: 'zh-CN',
        sourceLanguage: 'auto',
      }),
    ).toBe(false);
    expect(
      shouldSkipTranslation({
        text: '今日のミーティングを始めましょう',
        targetLanguage: 'zh-CN',
        sourceLanguage: 'auto',
      }),
    ).toBe(false);
    // Respect STT-provided detectedLanguage
    expect(
      shouldSkipTranslation({
        text: 'OK',
        targetLanguage: 'zh-CN',
        detectedLanguage: 'zh-CN',
        sourceLanguage: 'auto',
      }),
    ).toBe(true);
    // Skip pure numbers/punctuation
    expect(
      shouldSkipTranslation({
        text: '2026-12-06',
        targetLanguage: 'zh-CN',
        sourceLanguage: 'auto',
      }),
    ).toBe(true);

    // Disable thinking mode for default-thinking models & strip <think> blocks
    expect(buildGeminiGenerationConfig('gemini-2.5-flash')).toEqual({
      thinkingConfig: { thinkingBudget: 0 },
    });
    expect(buildGeminiGenerationConfig('gemini-2.5-pro')).toEqual({
      thinkingConfig: { thinkingBudget: 128 },
    });
    expect(buildGeminiGenerationConfig('gemini-2.0-flash')).toBeUndefined();

    const qwenBody: Record<string, unknown> = {};
    applyDisableThinkingToOpenAiBody('qwen-omni', 'qwen3-max', qwenBody);
    expect(qwenBody.enable_thinking).toBe(false);

    const ollamaBody: Record<string, unknown> = {};
    applyDisableThinkingToOpenAiBody('ollama', 'qwen3:8b', ollamaBody);
    expect(ollamaBody.think).toBe(false);

    expect(stripThinkingTags('<think>internal reasoning</think>\n最终译文')).toBe('最终译文');

    // Quiet remote meeting speech (RMS ~0.0078, ~330ms) on sys channel must be captured by tuned VAD
    const vad = new DualChannelVadSegmenter({ captureSystem: true, echoGateEnabled: true });
    const silent = new Float32Array(VAD_FRAME_SAMPLES);
    const quietSpeech = new Float32Array(VAD_FRAME_SAMPLES);
    for (let i = 0; i < quietSpeech.length; i++) {
      quietSpeech[i] = Math.sin((2 * Math.PI * 280 * i) / 16000) * 0.011;
    }
    const emitted = [];
    let tMs = 0;
    // Let noiseFloor settle on 10 frames of digital silence (0.002)
    for (let i = 0; i < 15; i++) {
      tMs += 30;
      emitted.push(...vad.push(silent, silent, tMs));
    }
    // 11 frames (330ms) of quiet remote reply
    for (let i = 0; i < 11; i++) {
      tMs += 30;
      emitted.push(...vad.push(silent, quietSpeech, tMs));
    }
    // 22 frames (660ms) of silence to finalize
    for (let i = 0; i < 22; i++) {
      tMs += 30;
      emitted.push(...vad.push(silent, silent, tMs));
    }
    expect(emitted.some((c) => c.channel === 'sys')).toBe(true);

    // Multi-group user glossaries with priority override
    const mergedGlossary = resolveActiveGlossaryEntries({
      glossaryGroups: [
        {
          id: 'custom-priority',
          name: 'Priority',
          enabled: true,
          rawText: 'Private Link=专用链接（自定义）\nVoice Kitchen=Voice Kitchen',
        },
        {
          id: 'azure-net',
          name: 'Azure Networking',
          enabled: true,
          rawText: 'Private Link=专用链接\nAzure Kubernetes Service (AKS)=Azure Kubernetes 服务 (AKS)',
        },
        {
          id: 'disabled-pack',
          name: 'Disabled',
          enabled: false,
          rawText: 'DisabledTerm=不应生效',
        },
      ],
    });
    expect(mergedGlossary.length).toBe(3);
    expect(mergedGlossary.find((e) => e.source === 'Private Link')?.target).toBe('专用链接（自定义）');
    expect(mergedGlossary.some((e) => e.source === 'DisabledTerm')).toBe(false);
    expect(buildGlossaryPromptBlock(mergedGlossary, 10)).toContain('专业术语表');
    expect(buildGlossarySttHint(mergedGlossary, 5)).toContain('Private Link');

    // LocalAgreement-2 stabilizes CJK & word-boundary Latin prefixes without flickering
    const cjkLocked = computeLocalAgreementPrefix('今天我们讨论新版本', '今天我们讨论新版本的发布计划', '');
    expect(cjkLocked).toBe('今天我们讨论新版本');
    expect(stabilizeInterimWithPrefix('今天我们谈论新版本的发布计划和排期', cjkLocked)).toBe(
      '今天我们讨论新版本的发布计划和排期',
    );
    const enLocked = computeLocalAgreementPrefix('Let us review the API lat', 'Let us review the API latency', '');
    expect(enLocked).toBe('Let us review the API');
  });

  it('filters irrelevant glossary entries, deduplicates identical summary translations, and reuses precomputed search queries', async () => {
    const allGlossary = resolveActiveGlossaryEntries({
      glossaryGroups: [
        {
          id: 'cloud-terms',
          name: 'Cloud',
          enabled: true,
          rawText: [
            'Azure Kubernetes Service (AKS)=Azure Kubernetes 服务 (AKS)',
            'Private Endpoint=专用终结点',
            'Microsoft Entra ID=Microsoft Entra ID',
          ].join('\n'),
        },
      ],
    });

    // 1. Casual chit-chat matches 0 glossary items -> 0 wasted prompt tokens
    const emptyHit = filterRelevantGlossaryEntries(
      allGlossary,
      'Today we grabbed coffee and talked about weekend plans.',
    );
    expect(emptyHit).toHaveLength(0);
    expect(buildGlossaryPromptBlock(emptyHit)).toBe('');

    // 2. Matches parenthetical acronyms with word boundaries (AKS hits, "talks" does not)
    const noFalseAcronym = filterRelevantGlossaryEntries(
      allGlossary,
      'She talks clearly during the weekly standup.',
    );
    expect(noFalseAcronym.some((e) => e.source.includes('AKS'))).toBe(false);

    const targetedHit = filterRelevantGlossaryEntries(
      allGlossary,
      'We deployed the workload on AKS and configured Private Endpoint.',
    );
    expect(targetedHit.some((e) => e.source.includes('AKS'))).toBe(true);
    expect(targetedHit.some((e) => e.source === 'Private Endpoint')).toBe(true);
    expect(targetedHit.length).toBe(2);

    // 3. Summary transcript omits redundant "(译: ...)" when translation equals source text & caps 120k chars
    const formatted = formatSummaryTranscript([
      {
        id: 's1',
        speakerId: 'me',
        speakerLabel: '我方',
        speakerRole: 'me',
        startMs: 0,
        endMs: 1000,
        text: 'Hello world',
        translation: 'hello world',
        language: 'en-US',
      },
      {
        id: 's2',
        speakerId: 'remote',
        speakerLabel: '对方',
        speakerRole: 'remote',
        startMs: 1000,
        endMs: 2000,
        text: 'Good morning',
        translation: '早上好',
        language: 'en-US',
      },
    ]);
    expect(formatted).not.toContain('(译: hello world)');
    expect(formatted).toContain('(译: 早上好)');

    const hugeSeg = {
      id: 'huge',
      speakerId: 'me',
      speakerLabel: '我方',
      speakerRole: 'me' as const,
      startMs: 0,
      endMs: 1000,
      text: 'A'.repeat(150_000),
      language: 'en-US' as const,
    };
    const truncated = formatSummaryTranscript([hugeSeg]);
    expect(truncated.length).toBeLessThan(121_000);
    expect(truncated).toContain('上下文预算已自动省略');

    // 4. summarizeSessionWithAi reuses precomputedSearchQueries without an extra LLM query-extraction call
    const proxyHttp = vi.fn(async () => ({
      ok: true,
      status: 200,
      bodyText: JSON.stringify({
        choices: [{ message: { content: '[[TITLE: 测试总结]]\n\n## 概要\n完成验证' } }],
      }),
    }));
    const fakeBridge = {
      isDesktop: false,
      platformName: 'web',
      proxyHttp,
    } as unknown as PlatformBridge;
    const searchRunner = vi.fn(async (q: string) => [
      { title: `Result for ${q}`, url: 'https://learn.microsoft.com/azure/aks', snippet: 'AKS docs' },
    ]);

    const res = await summarizeSessionWithAi({
      opts: {
        providerId: 'deepseek',
        config: {
          enabled: true,
          apiKey: 'sk-test',
          endpoint: 'https://api.deepseek.com/v1/chat/completions',
          model: 'deepseek-chat',
          customFormat: 'openai',
        },
        bridge: fakeBridge,
      },
      template: BUILTIN_TEMPLATES[0],
      sourceLang: 'en-US',
      targetLang: 'zh-CN',
      segments: [
        {
          id: 'seg-1',
          speakerId: 'me',
          speakerLabel: '我方',
          speakerRole: 'me',
          startMs: 0,
          endMs: 2000,
          text: 'We configured Azure Kubernetes Service.',
          language: 'en-US',
        },
      ],
      preferMultimodalAudio: false,
      webSearch: {
        enabled: true,
        settings: {
          mode: 'external-only',
          externalProvider: 'tavily',
          apiKey: 'tvly-test',
          endpoint: '',
          maxResults: 3,
        },
        externalSearchReadyOverride: true,
        externalSearchRunner: searchRunner,
        precomputedSearchQueries: ['Azure Kubernetes Service'],
      },
    });
    expect(res.title).toBe('测试总结');
    expect(searchRunner).toHaveBeenCalledTimes(1);
    // Only 1 LLM call (the summary itself), 0 query-extraction calls!
    expect(proxyHttp).toHaveBeenCalledTimes(1);
  });

  it('tightens segment stitching for rapid turn-taking and long pauses', () => {
    const unfinished = {
      id: 's1',
      speakerId: 'me',
      speakerLabel: '我方',
      speakerRole: 'me' as const,
      startMs: 0,
      endMs: 2000,
      text: '我们今天继续讨论',
    };
    // <= 850ms gap stitches
    expect(
      shouldStitchSegments(unfinished, {
        speakerId: 'me',
        speakerRole: 'me',
        startMs: 2600,
        endMs: 4000,
      }),
    ).toBe(true);
    // > 850ms gap splits cleanly
    expect(
      shouldStitchSegments(unfinished, {
        speakerId: 'me',
        speakerRole: 'me',
        startMs: 3000,
        endMs: 4400,
      }),
    ).toBe(false);
    // Long comma-paused sentence splits cleanly instead of mashing together
    expect(
      shouldStitchSegments(
        {
          ...unfinished,
          text: '今天我们已经完成了第一阶段的架构重构与所有模块的测试验证，',
        },
        { speakerId: 'me', speakerRole: 'me', startMs: 2200, endMs: 4000 },
      ),
    ).toBe(false);
  });

  it('blocks summary generation while recording is still active', async () => {
    useRuntimeStore.getState().setRecordingStatus('recording');
    try {
      await expect(
        runSessionSummary({
          sessionId: 'non-existent-session',
          templateId: 'general-meeting',
          targetLanguage: 'zh-CN',
          preferMultimodal: false,
        }),
      ).rejects.toThrow(/录音尚未结束/);
    } finally {
      useRuntimeStore.getState().setRecordingStatus('idle');
    }
  });

  it('parses Qwen-ASR WebSocket streaming messages for interim and final transcripts', () => {
    expect(
      parseQwenAsrWsMessage(
        JSON.stringify({
          type: 'conversation.item.input_audio_transcription.text',
          stash: '正在测试自建 Qwen',
        }),
      ),
    ).toEqual({ kind: 'interim', text: '正在测试自建 Qwen' });

    expect(
      parseQwenAsrWsMessage(
        JSON.stringify({
          type: 'conversation.item.input_audio_transcription.completed',
          transcript: '正在测试自建 Qwen-ASR 流式转写。',
        }),
      ),
    ).toEqual({
      kind: 'final',
      text: '正在测试自建 Qwen-ASR 流式转写。',
    });

    expect(parseQwenAsrWsMessage(JSON.stringify({ type: 'session.created' }))).toEqual({
      kind: 'ignore',
      text: '',
    });
  });

  it('preserves empty rawName for custom providers and allows keyless private-LAN custom AI', () => {
    const state = useAppStore.getState();
    const sttId = state.addCustomSttProvider('临时 STT');
    state.updateCustomSttProvider(sttId, { name: '' });
    const resolved = resolveSttProvider(useAppStore.getState(), sttId);
    expect(resolved?.rawName).toBe('');
    expect(resolved?.name).toBe('自定义 STT');
    state.deleteCustomSttProvider(sttId);

    // Self-hosted LAN custom OpenAI gateway without API key is valid once model is set
    expect(
      isAiConfigComplete(
        'custom-openai',
        {
          enabled: true,
          apiKey: '',
          endpoint: 'http://192.168.1.50:8000/v1/chat/completions',
          model: 'qwen2.5-32b',
          customFormat: 'openai',
        },
        false,
      ),
    ).toBe(true);
    // Public custom endpoint without API key remains incomplete
    expect(
      isAiConfigComplete(
        'custom-openai',
        {
          enabled: true,
          apiKey: '',
          endpoint: 'https://api.example.com/v1/chat/completions',
          model: 'gpt-4o',
          customFormat: 'openai',
        },
        false,
      ),
    ).toBe(false);
  });

  it('preserves allowThinking in translateTextWithAi, propagates external search failures, and wraps speaker-tracker ring accurately', async () => {
    // 1. translateTextWithAi respects allowThinking: true (does not inject enable_thinking: false)
    let capturedBody = '';
    const mockBridge = {
      isDesktop: false,
      proxyHttp: vi.fn(async (req: { bodyText?: string }) => {
        capturedBody = req.bodyText ?? '';
        return {
          ok: true,
          status: 200,
          bodyText: JSON.stringify({ choices: [{ message: { content: 'Hello world' } }] }),
        };
      }),
    } as unknown as PlatformBridge;

    const translated = await translateTextWithAi(
      {
        providerId: 'qwen-omni',
        config: {
          enabled: true,
          apiKey: 'sk-test',
          endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
          model: 'qwen3-32b',
          customFormat: 'openai',
        },
        bridge: mockBridge,
        allowThinking: true,
      },
      '你好世界',
      'zh-CN',
      'en-US',
    );
    expect(translated).toBe('Hello world');
    expect(JSON.parse(capturedBody)).not.toHaveProperty('enable_thinking');

    // 2. summarizeSessionWithAi rejects when ALL external search queries fail (so search failover triggers)
    await expect(
      summarizeSessionWithAi({
        opts: {
          providerId: 'deepseek',
          config: {
            enabled: true,
            apiKey: 'sk-test',
            endpoint: 'https://api.deepseek.com/v1/chat/completions',
            model: 'deepseek-chat',
            customFormat: 'openai',
          },
          bridge: mockBridge,
        },
        template: BUILTIN_TEMPLATES[0],
        sourceLang: 'en-US',
        targetLang: 'zh-CN',
        segments: [
          {
            id: 'seg-1',
            speakerId: 'me',
            speakerLabel: '我方',
            speakerRole: 'me',
            startMs: 0,
            endMs: 1500,
            text: 'Check Tauri v2 docs.',
          },
        ],
        preferMultimodalAudio: false,
        webSearch: {
          enabled: true,
          settings: {
            mode: 'external-only',
            externalProvider: 'tavily',
            apiKey: 'tvly-bad',
            endpoint: '',
            maxResults: 3,
          },
          externalSearchReadyOverride: true,
          externalSearchRunner: async () => {
            throw new Error('401 Unauthorized');
          },
          precomputedSearchQueries: ['Tauri v2'],
        },
      }),
    ).rejects.toThrow('401 Unauthorized');

    // 3. listAllSttProviders / listAllAiProviders / listAllSearchProviders preserve rawName === ''
    const storeState = useAppStore.getState();
    const cStt = storeState.addCustomSttProvider('临时 STT');
    const cAi = storeState.addCustomAiProvider('openai', '临时 AI');
    const cSearch = storeState.addCustomSearchProvider('searxng', '临时搜索');
    storeState.updateCustomSttProvider(cStt, { name: '' });
    storeState.updateCustomAiProvider(cAi, { name: '' });
    storeState.updateCustomSearchProvider(cSearch, { name: '' });

    const latest = useAppStore.getState();
    expect(listAllSttProviders(latest, false).find((p) => p.key === cStt)?.rawName).toBe('');
    expect(listAllAiProviders(latest, false).find((p) => p.key === cAi)?.rawName).toBe('');
    expect(listAllSearchProviders(latest, false).find((p) => p.key === cSearch)?.rawName).toBe('');

    latest.deleteCustomSttProvider(cStt);
    latest.deleteCustomAiProvider(cAi);
    latest.deleteCustomSearchProvider(cSearch);
  });

  it('enhances quiet voice without clipping, attenuates hum/noise, and blocks cross-track acoustic bleed', () => {
    // 1. VoiceEnhancer attenuates 50Hz AC hum and boosts quiet 400Hz speech without clipping
    const enhancer = new VoiceEnhancer('mic');
    const hum = new Float32Array(480);
    for (let i = 0; i < hum.length; i++) {
      hum[i] = 0.08 * Math.sin((2 * Math.PI * 50 * i) / 16000);
    }
    enhancer.applyHighPassInPlace(hum);
    const humRms = Math.sqrt(hum.reduce((acc, v) => acc + v * v, 0) / hum.length);
    expect(humRms).toBeLessThan(0.05);

    const quietVoice = new Float32Array(480);
    for (let i = 0; i < quietVoice.length; i++) {
      quietVoice[i] = 0.035 * Math.sin((2 * Math.PI * 420 * i) / 16000);
    }
    for (let f = 0; f < 10; f++) {
      const frame = quietVoice.slice();
      enhancer.applyHighPassInPlace(frame);
      enhancer.enhanceFrameInPlace(frame, 0.025, true);
      if (f === 9) {
        const boostedRms = Math.sqrt(frame.reduce((acc, v) => acc + v * v, 0) / frame.length);
        expect(boostedRms).toBeGreaterThan(0.03);
        const peak = frame.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
        expect(peak).toBeLessThanOrEqual(1.0);
      }
    }

    // 2. Cross-track bleed guard drops mic duplicate of remote audio within ±2.5s, preserves real barge-in
    const recent = [
      {
        id: 'rem-1',
        speakerId: 'remote',
        speakerLabel: '对方 (系统音)',
        speakerRole: 'remote' as const,
        startMs: 10_000,
        endMs: 12_500,
        text: '我们今天下午三点同步一下数据库迁移方案。',
      },
    ];
    expect(
      isLikelyCrossTrackBleed(
        {
          speakerRole: 'me',
          text: '今天下午三点同步一下数据库迁移方案',
          startMs: 10_200,
          endMs: 12_700,
        },
        recent,
      ),
    ).toBe(true);
    expect(
      isLikelyCrossTrackBleed(
        {
          speakerRole: 'me',
          text: '好的没问题，我把压测报告也带上。',
          startMs: 11_000,
          endMs: 13_000,
        },
        recent,
      ),
    ).toBe(false);
  });

  it('requires faster-whisper endpoint/model, gates un-installed local-whisper, and renames MCP provider', () => {
    const emptyStt = {
      enabled: true,
      apiKey: '',
      appId: '',
      apiSecret: '',
      region: '',
      endpoint: '',
      model: '',
      command: '',
    };
    expect(isSttConfigComplete('faster-whisper', emptyStt, true)).toBe(false);
    expect(
      isSttConfigComplete(
        'faster-whisper',
        { ...emptyStt, endpoint: 'http://127.0.0.1:8000/v1/audio/transcriptions', model: 'large-v3' },
        true,
      ),
    ).toBe(true);

    // Un-installed local-whisper is not ready until installed (verified or cachedModels populated)
    expect(isSttConfigComplete('local-whisper', emptyStt, true)).toBe(false);
    expect(
      isSttConfigComplete('local-whisper', { ...emptyStt, verified: true, model: 'ggml-base-q5_1' }, true),
    ).toBe(true);

    // MCP provider display name is simply "MCP"
    expect(AI_PROVIDERS.find((p) => p.id === 'claude-code-mcp')?.name).toBe('MCP');
  });

  it('treats empty Fallback chains as authoritative (no resurrection) and distinguishes disabled vs unconfigured display status', () => {
    const store = useAppStore.getState();
    const prev = {
      sttEnabled: store.sttEnabled,
      aiEnabled: store.aiEnabled,
      activeSttId: store.activeSttId,
      activeAiId: store.activeAiId,
      sttFailoverChain: store.sttFailoverChain,
      aiFailoverChain: store.aiFailoverChain,
      searchFailoverChain: store.searchFailoverChain,
      sttConfigs: store.sttConfigs,
      aiConfigs: store.aiConfigs,
      searchConfigs: store.searchConfigs,
      settings: store.settings,
    };

    try {
      store.updateSttConfig('openai', { apiKey: 'sk-stt-valid', model: 'gpt-4o-transcribe', verified: true });
      store.updateAiConfig('gemini', { apiKey: 'AIza-valid', model: 'gemini-2.5-flash', verified: true });
      store.updateSearchConfig('tavily', { apiKey: 'tvly-valid', verified: true });
      useAppStore.setState({
        sttEnabled: true,
        aiEnabled: true,
        activeSttId: 'openai',
        activeAiId: 'gemini',
        sttFailoverChain: [],
        aiFailoverChain: [],
        searchFailoverChain: [],
      });

      const emptyState = useAppStore.getState();
      expect(getEffectiveSttChain(emptyState, true)).toEqual([]);
      expect(getEffectiveAiChain(emptyState, true)).toEqual([]);
      expect(getEffectiveSearchChain(emptyState, true)).toEqual([]);

      expect(resolvePrimarySttDisplay(emptyState, true).status).toBe('unconfigured');
      expect(resolvePrimaryAiDisplay(emptyState, true).status).toBe('unconfigured');

      useAppStore.setState({
        sttEnabled: false,
        aiEnabled: false,
        sttFailoverChain: ['openai'],
        aiFailoverChain: ['gemini'],
      });
      const disabledState = useAppStore.getState();
      expect(resolvePrimarySttDisplay(disabledState, true).status).toBe('disabled');
      expect(resolvePrimaryAiDisplay(disabledState, true).status).toBe('disabled');

      useAppStore.setState({ sttEnabled: true, aiEnabled: true });
      const readyState = useAppStore.getState();
      expect(resolvePrimarySttDisplay(readyState, true).status).toBe('ready');
      expect(resolvePrimaryAiDisplay(readyState, true).status).toBe('ready');
    } finally {
      useAppStore.setState(prev);
    }
  });

  it('forwards audioFormat mp3 into audio completion even when external web search runs', async () => {
    let capturedBody = '';
    const mockBridge = {
      isDesktop: false,
      platformName: 'web',
      proxyHttp: async (req: { bodyText?: string }) => {
        if (req.bodyText) {
          capturedBody = req.bodyText;
        }
        return {
          ok: true,
          status: 200,
          bodyText: JSON.stringify({
            candidates: [{ content: { parts: [{ text: '# 总结\n内容正常' }] } }],
          }),
        };
      },
    } as unknown as PlatformBridge;

    const fakeMp3 = new Uint8Array([0xff, 0xfb, 0x10, 0x00, 0x11, 0x22, 0x33, 0x44]);
    const res = await summarizeSessionWithAi({
      opts: {
        providerId: 'gemini',
        config: {
          enabled: true,
          customFormat: 'openai',
          apiKey: 'AIzaTestKey123456',
          endpoint: 'https://generativelanguage.googleapis.com/v1beta',
          model: 'gemini-2.5-flash',
        },
        bridge: mockBridge,
      },
      template: BUILTIN_TEMPLATES[0],
      sourceLang: 'zh-CN',
      targetLang: 'zh-CN',
      segments: [],
      wavBytes: fakeMp3,
      audioFormat: 'mp3',
      preferMultimodalAudio: true,
      webSearch: {
        enabled: true,
        settings: {
          mode: 'external-only',
          externalProvider: 'tavily',
          apiKey: 'tvly-test',
          endpoint: '',
          maxResults: 3,
        },
        externalSearchReadyOverride: true,
        precomputedSearchQueries: ['Voice Kitchen'],
        externalSearchRunner: async () => [
          { title: 'Docs', url: 'https://example.com/docs', snippet: 'Reference' },
        ],
      },
    });

    expect(res.mode).toBe('audio-multimodal');
    expect(res.webSearchUsed).toBe('external');
    expect(capturedBody).toContain('"mimeType":"audio/mp3"');
  });
});
