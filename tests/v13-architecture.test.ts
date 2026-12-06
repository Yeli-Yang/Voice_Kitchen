import { describe, expect, it } from 'vitest';
import { detectTextLanguage, shouldSkipTranslation } from '../src/config/languages';
import { isLikelyCompleteEndpointUrl } from '../src/components/settings/useAutoVerify';
import { executeFailoverChain } from '../src/services/failover';
import { LocalWhisperStreamSession } from '../src/services/stt/local-whisper-stream';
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
  isSttEntryFailoverEligible,
  listAllAiProviders,
  listAllSearchProviders,
  listAllSttProviders,
  resolveAiProvider,
  resolveSearchProvider,
  resolveSttProvider,
} from '../src/services/provider-registry';
import { evaluateStoreCapabilities, getDefaultSttProvider, useAppStore } from '../src/store/app-store';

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
    ).rejects.toThrow('Fallback 链路中没有可用服务商');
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
  });
});
