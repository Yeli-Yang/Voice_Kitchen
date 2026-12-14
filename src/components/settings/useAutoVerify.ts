import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getAiProviderMeta,
  resolveAiAudioMultimodal,
  supportsNativeWebSearch,
} from '../../config/ai-providers';
import { getSttProviderMeta } from '../../config/stt-providers';
import { runAiTextCompletion } from '../../services/ai/ai-client';
import {
  fetchProviderModels,
  inspectOllamaModelAudioSupport,
  probeModelAudioMultimodal,
} from '../../services/ai/model-discovery';
import {
  LLM_NATIVE_SEARCH_ID,
  testExternalSearchConnection,
  type BuiltinSearchProviderId,
} from '../../services/ai/web-search';
import { getPlatformBridge } from '../../services/platform';
import {
  isAiConfigComplete,
  isSearchConfigComplete,
  isSttConfigComplete,
} from '../../services/provider-registry';
import { testSttConnection } from '../../services/stt';
import { fetchSttProviderModels } from '../../services/stt/model-discovery';
import { useAppStore } from '../../store/app-store';
import type {
  AiProviderConfig,
  AiProviderId,
  ExternalSearchProviderId,
  SearchProviderConfig,
  SttProviderConfig,
  SttProviderId,
} from '../../types/domain';

const sttAttemptedFingerprints = new Map<string, string>();
const sttDiscoveryFingerprints = new Map<string, string>();
const aiAttemptedFingerprints = new Map<string, string>();
const aiDiscoveryFingerprints = new Map<string, string>();
const searchAttemptedFingerprints = new Map<string, string>();

/**
 * 清空某服务商配置时同步清理自动验证与模型发现指纹缓存，确保重新粘贴同一把 Key 时能正常重拉模型与复检。
 */
export function clearProviderVerifyCache(
  kind: 'stt' | 'ai' | 'search',
  providerKey: string,
): void {
  if (kind === 'stt') {
    sttAttemptedFingerprints.delete(providerKey);
    sttDiscoveryFingerprints.delete(providerKey);
  } else if (kind === 'ai') {
    aiAttemptedFingerprints.delete(providerKey);
    aiDiscoveryFingerprints.delete(providerKey);
  } else {
    searchAttemptedFingerprints.delete(providerKey);
  }
}

/**
 * 防止用户在输入自定义端点尚未输完（例如少打顶级域名）时自动带着密钥向错误域名发起探测请求。
 */
export function isLikelyCompleteEndpointUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (!host) return false;
    if (host === 'localhost' || /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.startsWith('[')) {
      return true;
    }
    const parts = host.split('.');
    return parts.length >= 2 && (parts[parts.length - 1]?.length ?? 0) >= 2;
  } catch {
    return false;
  }
}

function sttFingerprint(baseId: SttProviderId, cfg: SttProviderConfig): string {
  return JSON.stringify([
    baseId,
    cfg.apiKey.trim(),
    cfg.appId.trim(),
    cfg.apiSecret.trim(),
    cfg.region.trim(),
    cfg.endpoint.trim(),
    cfg.model.trim(),
    cfg.command.trim(),
  ]);
}

function sttCredentialFingerprint(baseId: SttProviderId, cfg: SttProviderConfig): string {
  return JSON.stringify([baseId, cfg.apiKey.trim(), cfg.endpoint.trim()]);
}

function aiFingerprint(baseId: AiProviderId, cfg: AiProviderConfig): string {
  return JSON.stringify([
    baseId,
    cfg.customFormat,
    cfg.apiKey.trim(),
    cfg.endpoint.trim(),
    cfg.model.trim(),
  ]);
}

function aiCredentialFingerprint(baseId: AiProviderId, cfg: AiProviderConfig): string {
  return JSON.stringify([baseId, cfg.customFormat, cfg.apiKey.trim(), cfg.endpoint.trim()]);
}

function searchFingerprint(baseType: BuiltinSearchProviderId, cfg: SearchProviderConfig): string {
  return JSON.stringify([baseType, cfg.apiKey.trim(), cfg.endpoint.trim()]);
}

export function useSttAutoVerify(params: {
  providerKey: string;
  baseId: SttProviderId;
  config: SttProviderConfig;
  isCustom: boolean;
}) {
  const { providerKey, baseId, config, isCustom } = params;
  const bridge = getPlatformBridge();
  const meta = getSttProviderMeta(baseId);
  const [checking, setChecking] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discoverNote, setDiscoverNote] = useState<string | null>(null);
  const reqSeqRef = useRef(0);
  const discoverSeqRef = useRef(0);

  const patchConfig = useCallback(
    (patch: Partial<SttProviderConfig>) => {
      const store = useAppStore.getState();
      if (isCustom) {
        store.updateCustomSttProvider(providerKey, { config: patch });
      } else {
        store.updateSttConfig(baseId, patch);
      }
    },
    [providerKey, baseId, isCustom],
  );

  const appendToChainIfMissing = useCallback(() => {
    const store = useAppStore.getState();
    if (!store.sttFailoverChain.includes(providerKey)) {
      store.setSttFailoverChain([...store.sttFailoverChain, providerKey]);
    }
  }, [providerKey]);

  const fp = sttFingerprint(baseId, config);
  const credFp = sttCredentialFingerprint(baseId, config);

  useEffect(() => {
    setDiscoverNote(null);
    setChecking(false);
    setDiscovering(false);
    if (!sttAttemptedFingerprints.has(providerKey) && typeof config.verified === 'boolean') {
      sttAttemptedFingerprints.set(providerKey, fp);
    }
    if (
      !sttDiscoveryFingerprints.has(providerKey) &&
      Array.isArray(config.cachedModels) &&
      config.cachedModels.length > 0
    ) {
      sttDiscoveryFingerprints.set(providerKey, credFp);
    }
    return () => {
      reqSeqRef.current += 1;
      discoverSeqRef.current += 1;
    };
  }, [providerKey]);

  const shouldSkipQwenDiscovery = (() => {
    if (baseId !== 'qwen3-asr') return false;
    const ep = config.endpoint.trim();
    if (/^wss?:\/\//i.test(ep)) return true;
    const isDashscope = !ep || /dashscope\.aliyuncs\.com/i.test(ep);
    return isDashscope && !config.apiKey.trim();
  })();

  const runDiscovery = useCallback(async (): Promise<string | null> => {
    if (!meta.supportsModelDiscovery) return null;
    if (baseId === 'local-whisper' && !bridge.isDesktop) return null;
    if (meta.requiresKey && !config.apiKey.trim()) return null;
    if (shouldSkipQwenDiscovery) return null;
    if (baseId === 'custom-api' && !isLikelyCompleteEndpointUrl(config.endpoint)) return null;
    if (baseId === 'faster-whisper' && !isLikelyCompleteEndpointUrl(config.endpoint)) return null;

    const mySeq = ++discoverSeqRef.current;
    sttDiscoveryFingerprints.set(providerKey, credFp);
    setDiscovering(true);
    setDiscoverNote(null);
    try {
      const models = await fetchSttProviderModels(baseId, config, bridge);
      if (discoverSeqRef.current !== mySeq) return null;
      const preferred = models.find((m) => m.isSpeechModel) ?? models[0];
      const nextModel = config.model.trim() || preferred?.id || '';
      const patch: Partial<SttProviderConfig> = {
        cachedModels: models,
        ...(!config.model.trim() && preferred ? { model: preferred.id } : {}),
      };
      patchConfig(patch);
      setDiscoverNote(
        models.length > 0
          ? `已获取 ${models.length} 个模型`
          : 'Endpoint 未返回模型列表，请手动输入',
      );
      return nextModel || null;
    } catch (err) {
      if (discoverSeqRef.current !== mySeq) return null;
      sttDiscoveryFingerprints.delete(providerKey);
      const rawMsg = err instanceof Error ? err.message : String(err);
      const shortMsg = rawMsg.length > 48 ? `${rawMsg.slice(0, 48)}…` : rawMsg;
      setDiscoverNote(`自动拉取失败（${shortMsg}），请手动输入`);
      return null;
    } finally {
      if (discoverSeqRef.current === mySeq) setDiscovering(false);
    }
  }, [providerKey, baseId, config, credFp, meta.supportsModelDiscovery, meta.requiresKey, shouldSkipQwenDiscovery, bridge, patchConfig]);

  // 自动拉取可用语音模型列表
  useEffect(() => {
    if (!meta.supportsModelDiscovery) return;
    if (baseId === 'local-whisper' && !bridge.isDesktop) return;
    if (meta.requiresKey && !config.apiKey.trim()) return;
    if (shouldSkipQwenDiscovery) return;
    if (baseId === 'custom-api' && !isLikelyCompleteEndpointUrl(config.endpoint)) return;
    if (baseId === 'faster-whisper' && !isLikelyCompleteEndpointUrl(config.endpoint)) return;
    if (sttDiscoveryFingerprints.get(providerKey) === credFp) return;

    const timer = setTimeout(() => {
      void runDiscovery();
    }, 650);

    return () => clearTimeout(timer);
  }, [providerKey, baseId, credFp, config.apiKey, config.endpoint, meta.supportsModelDiscovery, meta.requiresKey, shouldSkipQwenDiscovery, bridge.isDesktop, runDiscovery]);

  const runCheck = useCallback(async () => {
    // local-command 需要系统弹窗确认，不自动后台执行任意命令
    if (baseId === 'local-command') {
      if (isSttConfigComplete(baseId, config, bridge.isDesktop)) {
        patchConfig({
          verified: true,
          verifiedAt: Date.now(),
          lastCheckMessage: '本地命令已就绪（需点击授权后执行）',
          lastCheckError: undefined,
        });
        appendToChainIfMissing();
      }
      return;
    }

    if (baseId === 'local-whisper' && bridge.isDesktop) {
      const mySeq = ++reqSeqRef.current;
      sttAttemptedFingerprints.set(providerKey, fp);
      setChecking(true);
      try {
        const st = bridge.getLocalWhisperStatus ? await bridge.getLocalWhisperStatus() : null;
        if (reqSeqRef.current !== mySeq) return;
        if (st && st.installed && st.models.length > 0) {
          const keptModel = st.models.includes(config.model.trim()) ? config.model.trim() : st.models[0];
          patchConfig({
            model: keptModel,
            cachedModels: st.models.map((m) => ({ id: m, source: 'local', isSpeechModel: true })),
            verified: true,
            verifiedAt: Date.now(),
            lastCheckMessage: '本地 Whisper 已就绪（离线可用）',
            lastCheckError: undefined,
          });
          appendToChainIfMissing();
        } else {
          patchConfig({
            cachedModels: undefined,
            verified: undefined,
            verifiedAt: Date.now(),
            lastCheckMessage: undefined,
            lastCheckError: '本地 Whisper 尚未安装，请先点击「一键下载安装」',
          });
        }
      } catch (err) {
        if (reqSeqRef.current !== mySeq) return;
        patchConfig({
          verified: false,
          verifiedAt: Date.now(),
          lastCheckMessage: undefined,
          lastCheckError: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (reqSeqRef.current === mySeq) setChecking(false);
      }
      return;
    }

    if (!isSttConfigComplete(baseId, config, bridge.isDesktop)) {
      return;
    }

    const mySeq = ++reqSeqRef.current;
    sttAttemptedFingerprints.set(providerKey, fp);
    setChecking(true);
    try {
      const lang = useAppStore.getState().settings.sourceLanguage;
      const msg = await testSttConnection(baseId, config, lang, bridge);
      if (reqSeqRef.current !== mySeq) return;
      patchConfig({
        verified: true,
        verifiedAt: Date.now(),
        lastCheckMessage: msg,
        lastCheckError: undefined,
      });
      appendToChainIfMissing();
    } catch (err) {
      if (reqSeqRef.current !== mySeq) return;
      patchConfig({
        verified: false,
        verifiedAt: Date.now(),
        lastCheckMessage: undefined,
        lastCheckError: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (reqSeqRef.current === mySeq) setChecking(false);
    }
  }, [providerKey, baseId, config, fp, bridge, patchConfig, appendToChainIfMissing]);

  useEffect(() => {
    if (!isSttConfigComplete(baseId, config, bridge.isDesktop)) {
      setChecking(false);
      return;
    }
    if ((isCustom || baseId === 'custom-api') && !isLikelyCompleteEndpointUrl(config.endpoint)) {
      setChecking(false);
      return;
    }
    if (sttAttemptedFingerprints.get(providerKey) === fp && typeof config.verified === 'boolean') {
      return;
    }
    const timer = setTimeout(() => {
      void runCheck();
    }, isCustom ? 1400 : 800);
    return () => clearTimeout(timer);
  }, [providerKey, baseId, fp, config.verified, config.endpoint, isCustom, bridge.isDesktop, runCheck]);

  const recheckNow = useCallback(() => {
    sttAttemptedFingerprints.delete(providerKey);
    sttDiscoveryFingerprints.delete(providerKey);
    if (meta.supportsModelDiscovery && baseId !== 'local-whisper' && !config.model.trim()) {
      void runDiscovery().then((discoveredModel) => {
        if (!discoveredModel) {
          setDiscoverNote((prev) => prev || '未获取到模型，请先手动输入模型名后再检测');
        }
      });
      return;
    }
    if (meta.supportsModelDiscovery && baseId !== 'local-whisper' && !config.cachedModels?.length) {
      void runDiscovery();
    }
    void runCheck();
  }, [providerKey, baseId, config.model, config.cachedModels?.length, meta.supportsModelDiscovery, runDiscovery, runCheck]);

  return { checking, discovering, discoverNote, recheckNow };
}

export function useAiAutoVerify(params: {
  providerKey: string;
  baseId: AiProviderId;
  config: AiProviderConfig;
  isCustom: boolean;
}) {
  const { providerKey, baseId, config, isCustom } = params;
  const bridge = getPlatformBridge();
  const meta = getAiProviderMeta(baseId);
  const [checking, setChecking] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discoverNote, setDiscoverNote] = useState<string | null>(null);
  const reqSeqRef = useRef(0);
  const discoverSeqRef = useRef(0);

  const patchConfig = useCallback(
    (patch: Partial<AiProviderConfig>) => {
      const store = useAppStore.getState();
      if (isCustom) {
        store.updateCustomAiProvider(providerKey, { config: patch });
      } else {
        store.updateAiConfig(baseId, patch);
      }
    },
    [providerKey, baseId, isCustom],
  );

  const appendToChainIfMissing = useCallback(() => {
    const store = useAppStore.getState();
    if (!store.aiFailoverChain.includes(providerKey)) {
      store.setAiFailoverChain([...store.aiFailoverChain, providerKey]);
    }
    const nativeSearch = supportsNativeWebSearch(baseId, config.model || meta.defaultModel);
    if (nativeSearch.supported && !store.searchFailoverChain.includes(LLM_NATIVE_SEARCH_ID)) {
      store.setSearchFailoverChain([...store.searchFailoverChain, LLM_NATIVE_SEARCH_ID]);
    }
  }, [providerKey, baseId, config.model, meta.defaultModel]);

  const fp = aiFingerprint(baseId, config);
  const credFp = aiCredentialFingerprint(baseId, config);

  useEffect(() => {
    setDiscoverNote(null);
    setChecking(false);
    setDiscovering(false);
    if (!aiAttemptedFingerprints.has(providerKey) && typeof config.verified === 'boolean') {
      aiAttemptedFingerprints.set(providerKey, fp);
    }
    if (
      !aiDiscoveryFingerprints.has(providerKey) &&
      Array.isArray(config.cachedModels) &&
      config.cachedModels.length > 0
    ) {
      aiDiscoveryFingerprints.set(providerKey, credFp);
    }
    return () => {
      reqSeqRef.current += 1;
      discoverSeqRef.current += 1;
    };
  }, [providerKey]);

  const runDiscovery = useCallback(async (): Promise<string | null> => {
    if (baseId === 'claude-code-mcp') return null;
    if (baseId === 'ollama' && !isLikelyCompleteEndpointUrl(config.endpoint)) return null;
    const isCustomApi = baseId === 'custom-openai' || baseId === 'custom-claude';
    if (isCustomApi && !isLikelyCompleteEndpointUrl(config.endpoint)) return null;
    if (!isCustomApi && meta.requiresKey && !config.apiKey.trim()) return null;

    const mySeq = ++discoverSeqRef.current;
    aiDiscoveryFingerprints.set(providerKey, credFp);
    setDiscovering(true);
    setDiscoverNote(null);
    try {
      const models = await fetchProviderModels(baseId, config, bridge);
      if (discoverSeqRef.current !== mySeq) return null;
      const nextModel = config.model.trim() || models[0]?.id || '';
      const matched = nextModel ? models.find((m) => m.id === nextModel) : undefined;
      const patch: Partial<AiProviderConfig> = {
        cachedModels: models,
        ...(!config.model.trim() && nextModel ? { model: nextModel } : {}),
        ...(matched && matched.source === 'endpoint' && typeof matched.supportsAudio === 'boolean'
          ? {
              detectedAudioMultimodal: matched.supportsAudio,
              detectedAudioMultimodalModel: nextModel,
              detectedAudioMultimodalSource: 'endpoint' as const,
              ...(meta.allowMultimodalToggle
                ? { supportsAudioMultimodalOverride: matched.supportsAudio }
                : {}),
            }
          : {}),
      };
      patchConfig(patch);
      setDiscoverNote(
        models.length > 0
          ? `已获取 ${models.length} 个模型`
          : 'Endpoint 未返回模型列表，请手动输入模型名',
      );
      return nextModel || null;
    } catch (err) {
      if (discoverSeqRef.current !== mySeq) return null;
      aiDiscoveryFingerprints.delete(providerKey);
      const rawMsg = err instanceof Error ? err.message : String(err);
      const shortMsg = rawMsg.length > 48 ? `${rawMsg.slice(0, 48)}…` : rawMsg;
      setDiscoverNote(`自动拉取失败（${shortMsg}），请手动输入模型名`);
      return null;
    } finally {
      if (discoverSeqRef.current === mySeq) setDiscovering(false);
    }
  }, [providerKey, baseId, config, credFp, meta.requiresKey, meta.allowMultimodalToggle, bridge, patchConfig]);

  // 自动拉取可用模型列表（自定义 AI 填好有效端点即可探测，不要求先填模型名或密钥）
  useEffect(() => {
    if (baseId === 'claude-code-mcp') return;
    if (baseId === 'ollama' && !isLikelyCompleteEndpointUrl(config.endpoint)) return;
    const isCustomApi = baseId === 'custom-openai' || baseId === 'custom-claude';
    if (isCustomApi && !isLikelyCompleteEndpointUrl(config.endpoint)) return;
    if (!isCustomApi && meta.requiresKey && !config.apiKey.trim()) return;
    if (aiDiscoveryFingerprints.get(providerKey) === credFp) return;

    const timer = setTimeout(() => {
      void runDiscovery();
    }, 650);

    return () => clearTimeout(timer);
  }, [providerKey, baseId, credFp, config.endpoint, config.apiKey, meta.requiresKey, runDiscovery]);

  const runCheck = useCallback(async () => {
    if (!isAiConfigComplete(baseId, config, bridge.isDesktop)) {
      return;
    }

    if (baseId === 'claude-code-mcp') {
      if (bridge.isDesktop) {
        patchConfig({
          verified: true,
          verifiedAt: Date.now(),
          lastCheckMessage: '桌面端本地 MCP 联动已就绪',
          lastCheckError: undefined,
        });
      }
      return;
    }

    const mySeq = ++reqSeqRef.current;
    aiAttemptedFingerprints.set(providerKey, fp);
    setChecking(true);
    try {
      const reply = await runAiTextCompletion(
        { providerId: baseId, config, bridge },
        '你是一个连通性测试助手。',
        '请只回复：OK',
      );
      if (reqSeqRef.current !== mySeq) return;

      // 自动探测多模态音频支持情况
      let multimodalPatch: Partial<AiProviderConfig> = {};
      const modelTrimmed = config.model.trim();
      if (baseId === 'ollama' && modelTrimmed) {
        const ollamaAudio = await inspectOllamaModelAudioSupport(config, modelTrimmed, bridge).catch(
          () => null,
        );
        if (typeof ollamaAudio === 'boolean') {
          multimodalPatch = {
            detectedAudioMultimodal: ollamaAudio,
            detectedAudioMultimodalModel: modelTrimmed,
            detectedAudioMultimodalSource: 'endpoint',
            supportsAudioMultimodalOverride: ollamaAudio,
          };
        }
      } else if (
        (baseId === 'custom-openai' || baseId === 'custom-claude') &&
        config.detectedAudioMultimodalModel !== modelTrimmed
      ) {
        const probe = await probeModelAudioMultimodal(baseId, config, bridge).catch(() => null);
        if (probe) {
          multimodalPatch = {
            detectedAudioMultimodal: probe.supported,
            detectedAudioMultimodalModel: modelTrimmed,
            detectedAudioMultimodalSource: 'probe',
            supportsAudioMultimodalOverride: probe.supported,
          };
        }
      } else {
        const ruleSupported = resolveAiAudioMultimodal(baseId, config);
        multimodalPatch = {
          detectedAudioMultimodal: ruleSupported,
          detectedAudioMultimodalModel: modelTrimmed,
        };
      }

      if (reqSeqRef.current !== mySeq) return;
      patchConfig({
        ...multimodalPatch,
        verified: true,
        verifiedAt: Date.now(),
        lastCheckMessage: `连接正常（${reply.slice(0, 24)}）`,
        lastCheckError: undefined,
      });
      appendToChainIfMissing();
    } catch (err) {
      if (reqSeqRef.current !== mySeq) return;
      patchConfig({
        verified: false,
        verifiedAt: Date.now(),
        lastCheckMessage: undefined,
        lastCheckError: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (reqSeqRef.current === mySeq) setChecking(false);
    }
  }, [providerKey, baseId, config, fp, bridge, patchConfig, appendToChainIfMissing]);

  useEffect(() => {
    if (!isAiConfigComplete(baseId, config, bridge.isDesktop)) {
      setChecking(false);
      return;
    }
    if (
      (isCustom || baseId === 'ollama' || baseId === 'custom-openai' || baseId === 'custom-claude') &&
      !isLikelyCompleteEndpointUrl(config.endpoint)
    ) {
      setChecking(false);
      return;
    }
    if (aiAttemptedFingerprints.get(providerKey) === fp && typeof config.verified === 'boolean') {
      return;
    }
    const timer = setTimeout(() => {
      void runCheck();
    }, isCustom ? 1400 : 800);
    return () => clearTimeout(timer);
  }, [providerKey, baseId, fp, config.verified, config.endpoint, isCustom, bridge.isDesktop, runCheck]);

  const recheckNow = useCallback(() => {
    aiAttemptedFingerprints.delete(providerKey);
    aiDiscoveryFingerprints.delete(providerKey);
    if (!config.model.trim()) {
      void runDiscovery().then((discoveredModel) => {
        if (!discoveredModel) {
          setDiscoverNote((prev) => prev || '未获取到模型，请先手动输入总结模型后再检测');
        }
      });
      return;
    }
    void runCheck();
  }, [providerKey, config.model, runDiscovery, runCheck]);

  return { checking, discovering, discoverNote, recheckNow };
}

export function useSearchAutoVerify(params: {
  providerKey: string;
  baseType: BuiltinSearchProviderId;
  config: SearchProviderConfig;
  isCustom: boolean;
}) {
  const { providerKey, baseType, config, isCustom } = params;
  const bridge = getPlatformBridge();
  const [checking, setChecking] = useState(false);
  const reqSeqRef = useRef(0);

  const patchConfig = useCallback(
    (patch: Partial<SearchProviderConfig>) => {
      if (baseType === LLM_NATIVE_SEARCH_ID) return;
      const store = useAppStore.getState();
      if (isCustom) {
        store.updateCustomSearchProvider(providerKey, { config: patch });
      } else {
        store.updateSearchConfig(baseType as ExternalSearchProviderId, patch);
      }
    },
    [providerKey, baseType, isCustom],
  );

  const appendToChainIfMissing = useCallback(() => {
    const store = useAppStore.getState();
    if (!store.searchFailoverChain.includes(providerKey)) {
      store.setSearchFailoverChain([...store.searchFailoverChain, providerKey]);
    }
  }, [providerKey]);

  const fp = searchFingerprint(baseType, config);

  useEffect(() => {
    setChecking(false);
    if (baseType === LLM_NATIVE_SEARCH_ID) return;
    if (!searchAttemptedFingerprints.has(providerKey) && typeof config.verified === 'boolean') {
      searchAttemptedFingerprints.set(providerKey, fp);
    }
    return () => {
      reqSeqRef.current += 1;
    };
  }, [providerKey, baseType]);

  const runCheck = useCallback(async () => {
    if (baseType === LLM_NATIVE_SEARCH_ID) return;
    if (!isSearchConfigComplete(baseType, config)) {
      return;
    }
    const mySeq = ++reqSeqRef.current;
    searchAttemptedFingerprints.set(providerKey, fp);
    setChecking(true);
    try {
      const msg = await testExternalSearchConnection(
        {
          mode: 'external-only',
          externalProvider: baseType as ExternalSearchProviderId,
          apiKey: config.apiKey,
          endpoint: config.endpoint,
          maxResults: config.maxResults || 5,
        },
        bridge,
      );
      if (reqSeqRef.current !== mySeq) return;
      patchConfig({
        verified: true,
        verifiedAt: Date.now(),
        lastCheckMessage: msg,
        lastCheckError: undefined,
      });
      appendToChainIfMissing();
    } catch (err) {
      if (reqSeqRef.current !== mySeq) return;
      patchConfig({
        verified: false,
        verifiedAt: Date.now(),
        lastCheckMessage: undefined,
        lastCheckError: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (reqSeqRef.current === mySeq) setChecking(false);
    }
  }, [providerKey, baseType, config, fp, bridge, patchConfig, appendToChainIfMissing]);

  useEffect(() => {
    if (baseType === LLM_NATIVE_SEARCH_ID || !isSearchConfigComplete(baseType, config)) {
      setChecking(false);
      return;
    }
    if ((isCustom || baseType === 'searxng') && !isLikelyCompleteEndpointUrl(config.endpoint)) {
      setChecking(false);
      return;
    }
    if (searchAttemptedFingerprints.get(providerKey) === fp && typeof config.verified === 'boolean') {
      return;
    }
    const timer = setTimeout(() => {
      void runCheck();
    }, isCustom ? 1400 : 800);
    return () => clearTimeout(timer);
  }, [providerKey, baseType, fp, config.verified, config.endpoint, isCustom, runCheck]);

  const recheckNow = useCallback(() => {
    searchAttemptedFingerprints.delete(providerKey);
    void runCheck();
  }, [providerKey, runCheck]);

  return { checking, recheckNow };
}
