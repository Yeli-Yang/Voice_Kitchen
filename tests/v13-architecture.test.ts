import { describe, expect, it } from 'vitest';
import { executeFailoverChain } from '../src/services/failover';
import {
  getEffectiveAiChain,
  getEffectiveSearchChain,
  getEffectiveSttChain,
  isAiEntryFailoverEligible,
  isSearchEntryFailoverEligible,
  isSttEntryFailoverEligible,
  resolveAiProvider,
  resolveSearchProvider,
  resolveSttProvider,
} from '../src/services/provider-registry';
import { evaluateStoreCapabilities, useAppStore } from '../src/store/app-store';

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
    ).rejects.toThrow('容灾链路中没有可用服务商');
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
    expect(merged.searchFailoverChain).toEqual(['bocha']);
    expect(getEffectiveSttChain(merged, false)[0]?.baseId).toBe('groq');
    expect(getEffectiveAiChain(merged, false)[0]?.baseId).toBe('deepseek');
    expect(getEffectiveSearchChain(merged)[0]?.baseType).toBe('bocha');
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
});
