import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getAiProviderMeta,
  resolveAiAudioMultimodal,
  resolveAiNativeWebSearchDetail,
  supportsNativeWebSearch,
} from '../../config/ai-providers';
import { getSttProviderMeta } from '../../config/stt-providers';
import { runAiTextCompletion } from '../../services/ai/ai-client';
import {
  fetchProviderModels,
  inspectOllamaModelCapabilities,
  probeModelAudioMultimodal,
  probeModelNativeWebSearchSupport,
  probeModelVisionSupport,
} from '../../services/ai/model-discovery';
import {
  getExternalSearchProviderMeta,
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

export type ProviderVerifyKind = 'stt' | 'ai' | 'search';

const MIN_AUTO_VERIFY_API_KEY_LENGTH = 8;
const DEFAULT_AUTO_DEBOUNCE_MS = 800;
const CUSTOM_ENDPOINT_DEBOUNCE_MS = 1800;

const COMMON_TWO_LETTER_TLDS = new Set([
  'ai',
  'io',
  'cn',
  'jp',
  'uk',
  'de',
  'fr',
  'eu',
  'hk',
  'tw',
  'sg',
  'kr',
  'me',
  'tv',
  'gg',
  'cc',
  'sh',
  'so',
  'to',
  'im',
  'us',
  'ca',
  'au',
  'ch',
  'nl',
  'se',
  'ru',
  'in',
  'br',
  'it',
  'es',
  'pl',
  'cz',
  'fi',
  'no',
  'dk',
  'at',
  'be',
  'nz',
  'id',
  'my',
  'th',
  'vn',
  'ph',
]);

const sttAttemptedFingerprints = new Map<string, string>();
const sttDiscoveryFingerprints = new Map<string, string>();
const aiAttemptedFingerprints = new Map<string, string>();
const aiDiscoveryFingerprints = new Map<string, string>();
const searchAttemptedFingerprints = new Map<string, string>();

const manuallyRemovedProviders: Record<ProviderVerifyKind, Set<string>> = {
  stt: new Set<string>(),
  ai: new Set<string>(),
  search: new Set<string>(),
};

/**
 * 清空某服务商配置时同步清理自动验证与模型发现指纹缓存，确保重新粘贴同一把 Key 时能正常重拉模型与复检。
 */
export function clearProviderVerifyCache(
  kind: ProviderVerifyKind,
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
 * 记录某服务商已被用户手动移出 Fallback 链，避免后续连通性重检将其静默加回链路。
 */
export function markProviderManuallyRemoved(
  kind: ProviderVerifyKind,
  providerKey: string,
): void {
  manuallyRemovedProviders[kind].add(providerKey);
}

/**
 * 清除某服务商的「手动移出」标记（例如用户手动重新加入链路、清空或删除配置时调用）。
 */
export function clearProviderManuallyRemoved(
  kind: ProviderVerifyKind,
  providerKey: string,
): void {
  manuallyRemovedProviders[kind].delete(providerKey);
}

export function isProviderManuallyRemoved(
  kind: ProviderVerifyKind,
  providerKey: string,
): boolean {
  return manuallyRemovedProviders[kind].has(providerKey);
}

/**
 * 清空全部模块级指纹缓存与手动移出记录（用于「清理全部本地数据」等全量重置场景）。
 */
export function clearAllProviderVerifyCaches(): void {
  sttAttemptedFingerprints.clear();
  sttDiscoveryFingerprints.clear();
  aiAttemptedFingerprints.clear();
  aiDiscoveryFingerprints.clear();
  searchAttemptedFingerprints.clear();
  manuallyRemovedProviders.stt.clear();
  manuallyRemovedProviders.ai.clear();
  manuallyRemovedProviders.search.clear();
}

/**
 * 防止用户在输入端点尚未输完（例如打到 `https://api.co` 准备输 `.com` 或半截 IP）时自动带着真实密钥向错误域名发起探测请求。
 */
export function isLikelyCompleteEndpointUrl(
  raw: string,
  options?: { allowWebSocket?: boolean },
): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  try {
    const u = new URL(trimmed);
    const allowedProtocols = options?.allowWebSocket
      ? ['http:', 'https:', 'ws:', 'wss:']
      : ['http:', 'https:'];
    if (!allowedProtocols.includes(u.protocol)) return false;

    const host = u.hostname.toLowerCase();
    if (!host || host.startsWith('.') || host.endsWith('.')) return false;

    if (host === 'localhost') {
      return true;
    }

    if (host.startsWith('[') && host.endsWith(']')) {
      return host.length > 2;
    }

    // 纯数字与点号组成的主机名按 IPv4 严格校验（4 段且每段 0–255）
    if (/^[0-9.]+$/.test(host)) {
      const octets = host.split('.');
      if (octets.length !== 4) return false;
      return octets.every((seg) => {
        if (!/^\d{1,3}$/.test(seg)) return false;
        const n = Number(seg);
        return n >= 0 && n <= 255;
      });
    }

    const parts = host.split('.');
    if (parts.length < 2) return false;
    if (!parts.every((part) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(part))) {
      return false;
    }

    const tld = parts[parts.length - 1] ?? '';
    if (!/^[a-z]{2,}$/.test(tld)) return false;

    // 避免把未输完的常见前缀（如 .co 正在输 .com）当作完整裸域名放行；
    // 若不在常见两字母 TLD 白名单中，需已输入路径、端口或尾斜杠才视为完整输入。
    if (tld.length === 2 && !COMMON_TWO_LETTER_TLDS.has(tld)) {
      const hasPathOrPort = Boolean(u.port) || u.pathname.length > 1 || trimmed.endsWith('/');
      if (!hasPathOrPort) return false;
    }

    return true;
  } catch {
    return false;
  }
}

function isAuthFailureMessage(message: string): boolean {
  return /\b(401|403)\b|unauthorized|invalid[\s_-]*api[\s_-]*key|incorrect\s+api\s+key|authentication|invalid\s+token|access\s+denied/i.test(
    message,
  );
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

interface DiscoveryOutcome {
  discoveredModel: string | null;
  authError?: string;
  stale?: boolean;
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
  const autoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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

  const getLatestConfig = useCallback((): SttProviderConfig => {
    const store = useAppStore.getState();
    if (isCustom) {
      return store.customSttProviders.find((p) => p.id === providerKey)?.config ?? config;
    }
    return store.sttConfigs[baseId] ?? config;
  }, [providerKey, baseId, isCustom, config]);

  const appendToChainIfMissing = useCallback(() => {
    if (manuallyRemovedProviders.stt.has(providerKey)) return;
    const store = useAppStore.getState();
    if (!store.sttFailoverChain.includes(providerKey)) {
      store.setSttFailoverChain([...store.sttFailoverChain, providerKey]);
    }
  }, [providerKey]);

  const fp = sttFingerprint(baseId, config);
  const credFp = sttCredentialFingerprint(baseId, config);

  const isEndpointValid = useCallback(
    (cfg: SttProviderConfig, allowWebSocket: boolean): boolean => {
      const ep = cfg.endpoint.trim();
      const requiresEndpoint = isCustom || baseId === 'custom-api' || baseId === 'faster-whisper';
      if (requiresEndpoint) {
        return isLikelyCompleteEndpointUrl(ep, { allowWebSocket });
      }
      if (ep) {
        return isLikelyCompleteEndpointUrl(ep, { allowWebSocket });
      }
      return true;
    },
    [isCustom, baseId],
  );

  const hasSufficientAutoKey = useCallback(
    (cfg: SttProviderConfig): boolean => {
      if (baseId === 'tencent') {
        return (
          cfg.appId.trim().length >= MIN_AUTO_VERIFY_API_KEY_LENGTH &&
          cfg.apiSecret.trim().length >= MIN_AUTO_VERIFY_API_KEY_LENGTH
        );
      }
      if (baseId === 'iflytek') {
        return (
          cfg.appId.trim().length >= 4 &&
          cfg.apiKey.trim().length >= MIN_AUTO_VERIFY_API_KEY_LENGTH &&
          cfg.apiSecret.trim().length >= MIN_AUTO_VERIFY_API_KEY_LENGTH
        );
      }
      if (baseId === 'doubao') {
        return (
          cfg.appId.trim().length >= 4 &&
          cfg.apiKey.trim().length >= MIN_AUTO_VERIFY_API_KEY_LENGTH
        );
      }
      if (meta.requiresKey) {
        return cfg.apiKey.trim().length >= MIN_AUTO_VERIFY_API_KEY_LENGTH;
      }
      if (baseId === 'qwen3-asr') {
        const ep = cfg.endpoint.trim();
        const isDashscope = !ep || /dashscope\.aliyuncs\.com/i.test(ep);
        if (isDashscope) {
          return cfg.apiKey.trim().length >= MIN_AUTO_VERIFY_API_KEY_LENGTH;
        }
      }
      const trimmedKey = cfg.apiKey.trim();
      if (trimmedKey.length > 0 && trimmedKey.length < MIN_AUTO_VERIFY_API_KEY_LENGTH) {
        return false;
      }
      return true;
    },
    [baseId, meta.requiresKey],
  );

  const hasCustomOrNonDefaultEndpoint =
    isCustom ||
    baseId === 'custom-api' ||
    baseId === 'faster-whisper' ||
    (Boolean(config.endpoint.trim()) &&
      config.endpoint.trim() !== (meta.defaultEndpoint ?? '').trim());

  const shouldSkipQwenDiscovery = useCallback(
    (cfg: SttProviderConfig): boolean => {
      if (baseId !== 'qwen3-asr') return false;
      const ep = cfg.endpoint.trim();
      if (/^wss?:\/\//i.test(ep)) return true;
      const isDashscope = !ep || /dashscope\.aliyuncs\.com/i.test(ep);
      return isDashscope && !cfg.apiKey.trim();
    },
    [baseId],
  );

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
      if (autoTimerRef.current) {
        clearTimeout(autoTimerRef.current);
        autoTimerRef.current = null;
      }
    };
  }, [providerKey]);

  const runDiscovery = useCallback(
    async (opts?: { manual?: boolean; targetConfig?: SttProviderConfig }): Promise<DiscoveryOutcome> => {
      const cfg = opts?.targetConfig ?? config;
      const manual = Boolean(opts?.manual);
      if (!meta.supportsModelDiscovery) return { discoveredModel: null };
      if (baseId === 'local-whisper' && !bridge.isDesktop) return { discoveredModel: null };
      if (meta.requiresKey && baseId !== 'tencent' && !cfg.apiKey.trim()) {
        return { discoveredModel: null };
      }
      if (!manual && !hasSufficientAutoKey(cfg)) return { discoveredModel: null };
      if (shouldSkipQwenDiscovery(cfg)) return { discoveredModel: null };
      if (!isEndpointValid(cfg, false)) return { discoveredModel: null };

      const targetCredFp = sttCredentialFingerprint(baseId, cfg);
      const mySeq = ++discoverSeqRef.current;
      sttDiscoveryFingerprints.set(providerKey, targetCredFp);
      setDiscovering(true);
      setDiscoverNote(null);
      try {
        const models = await fetchSttProviderModels(baseId, cfg, bridge);
        if (discoverSeqRef.current !== mySeq) return { discoveredModel: null, stale: true };
        const speechPreferred = models.find((m) => m.isSpeechModel);
        const fallbackDefault = !isCustom && meta.defaultModel ? meta.defaultModel : undefined;
        const autoSelected = speechPreferred?.id ?? fallbackDefault ?? '';
        const nextModel = cfg.model.trim() || autoSelected;
        const patch: Partial<SttProviderConfig> = {
          cachedModels: models,
          ...(!cfg.model.trim() && autoSelected ? { model: autoSelected } : {}),
        };
        patchConfig(patch);
        setDiscoverNote(
          models.length > 0
            ? `已获取 ${models.length} 个模型`
            : 'Endpoint 未返回模型列表，请手动输入',
        );
        return { discoveredModel: nextModel || null };
      } catch (err) {
        if (discoverSeqRef.current !== mySeq) return { discoveredModel: null, stale: true };
        sttDiscoveryFingerprints.delete(providerKey);
        const rawMsg = err instanceof Error ? err.message : String(err);
        const shortMsg = rawMsg.length > 48 ? `${rawMsg.slice(0, 48)}…` : rawMsg;
        setDiscoverNote(`自动拉取失败（${shortMsg}），请手动输入`);
        if (isAuthFailureMessage(rawMsg)) {
          const targetFp = sttFingerprint(baseId, cfg);
          sttAttemptedFingerprints.set(providerKey, targetFp);
          patchConfig({
            verified: false,
            verifiedAt: Date.now(),
            lastCheckMessage: undefined,
            lastCheckError: rawMsg,
          });
          return { discoveredModel: null, authError: rawMsg };
        }
        return { discoveredModel: null };
      } finally {
        if (discoverSeqRef.current === mySeq) setDiscovering(false);
      }
    },
    [
      providerKey,
      baseId,
      isCustom,
      config,
      meta.supportsModelDiscovery,
      meta.requiresKey,
      meta.defaultModel,
      hasSufficientAutoKey,
      shouldSkipQwenDiscovery,
      isEndpointValid,
      bridge,
      patchConfig,
    ],
  );

  const runCheck = useCallback(
    async (opts?: { manual?: boolean; targetConfig?: SttProviderConfig }) => {
      const cfg = opts?.targetConfig ?? config;
      const manual = Boolean(opts?.manual);

      // local-command 需要系统弹窗确认，不自动后台执行任意命令
      if (baseId === 'local-command') {
        if (isSttConfigComplete(baseId, cfg, bridge.isDesktop)) {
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
        sttAttemptedFingerprints.set(providerKey, sttFingerprint(baseId, cfg));
        setChecking(true);
        try {
          const st = bridge.getLocalWhisperStatus ? await bridge.getLocalWhisperStatus() : null;
          if (reqSeqRef.current !== mySeq) return;
          if (st && st.installed && st.models.length > 0) {
            const keptModel = st.models.includes(cfg.model.trim()) ? cfg.model.trim() : st.models[0];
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

      if (!isSttConfigComplete(baseId, cfg, bridge.isDesktop)) {
        return;
      }
      if (!isEndpointValid(cfg, true)) {
        if (manual) {
          patchConfig({
            verified: false,
            verifiedAt: Date.now(),
            lastCheckMessage: undefined,
            lastCheckError: 'Endpoint 格式不完整，请填写完整的 URL（支持 http(s):// 或 ws(s)://）',
          });
        }
        return;
      }
      if (!manual && !hasSufficientAutoKey(cfg)) {
        return;
      }

      const mySeq = ++reqSeqRef.current;
      sttAttemptedFingerprints.set(providerKey, sttFingerprint(baseId, cfg));
      setChecking(true);
      try {
        const lang = useAppStore.getState().settings.sourceLanguage;
        const msg = await testSttConnection(baseId, cfg, lang, bridge);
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
    },
    [
      providerKey,
      baseId,
      config,
      isEndpointValid,
      hasSufficientAutoKey,
      bridge,
      patchConfig,
      appendToChainIfMissing,
    ],
  );

  const runSerializedAutoPipeline = useCallback(async () => {
    const startCfg = getLatestConfig();
    const startCredFp = sttCredentialFingerprint(baseId, startCfg);
    const canDiscover =
      meta.supportsModelDiscovery &&
      !(baseId === 'local-whisper' && !bridge.isDesktop) &&
      !(meta.requiresKey && baseId !== 'tencent' && !startCfg.apiKey.trim()) &&
      hasSufficientAutoKey(startCfg) &&
      !shouldSkipQwenDiscovery(startCfg) &&
      isEndpointValid(startCfg, false) &&
      sttDiscoveryFingerprints.get(providerKey) !== startCredFp;

    if (canDiscover) {
      const outcome = await runDiscovery({ targetConfig: startCfg });
      if (outcome.stale || outcome.authError) return;
    }

    const latestCfg = getLatestConfig();
    const latestFp = sttFingerprint(baseId, latestCfg);
    if (!isSttConfigComplete(baseId, latestCfg, bridge.isDesktop)) return;
    if (!isEndpointValid(latestCfg, true)) return;
    if (!hasSufficientAutoKey(latestCfg)) return;
    if (
      sttAttemptedFingerprints.get(providerKey) === latestFp &&
      typeof latestCfg.verified === 'boolean'
    ) {
      return;
    }

    await runCheck({ targetConfig: latestCfg });
  }, [
    providerKey,
    baseId,
    meta.supportsModelDiscovery,
    meta.requiresKey,
    bridge.isDesktop,
    getLatestConfig,
    hasSufficientAutoKey,
    shouldSkipQwenDiscovery,
    isEndpointValid,
    runDiscovery,
    runCheck,
  ]);

  // 统一监听不完整状态清缓存 + 串行防抖自动探测（先 discovery，完成后再 check）
  useEffect(() => {
    const complete = isSttConfigComplete(baseId, config, bridge.isDesktop);
    const missingRequiredCred =
      (meta.requiresKey && baseId !== 'tencent' && !config.apiKey.trim()) ||
      (baseId === 'tencent' && (!config.appId.trim() || !config.apiSecret.trim())) ||
      ((isCustom || baseId === 'custom-api' || baseId === 'faster-whisper') &&
        !config.endpoint.trim());

    if (missingRequiredCred) {
      clearProviderVerifyCache('stt', providerKey);
    } else if (!complete) {
      sttAttemptedFingerprints.delete(providerKey);
    }

    const canDiscover =
      meta.supportsModelDiscovery &&
      !(baseId === 'local-whisper' && !bridge.isDesktop) &&
      !(meta.requiresKey && baseId !== 'tencent' && !config.apiKey.trim()) &&
      hasSufficientAutoKey(config) &&
      !shouldSkipQwenDiscovery(config) &&
      isEndpointValid(config, false) &&
      sttDiscoveryFingerprints.get(providerKey) !== credFp;

    const canCheck =
      complete &&
      isEndpointValid(config, true) &&
      hasSufficientAutoKey(config) &&
      !(sttAttemptedFingerprints.get(providerKey) === fp && typeof config.verified === 'boolean');

    if (!canDiscover && !canCheck) {
      if (!complete || !isEndpointValid(config, true)) {
        setChecking(false);
      }
      return;
    }

    const delay = hasCustomOrNonDefaultEndpoint
      ? CUSTOM_ENDPOINT_DEBOUNCE_MS
      : DEFAULT_AUTO_DEBOUNCE_MS;
    const timer = setTimeout(() => {
      autoTimerRef.current = null;
      void runSerializedAutoPipeline();
    }, delay);
    autoTimerRef.current = timer;

    return () => {
      clearTimeout(timer);
      if (autoTimerRef.current === timer) {
        autoTimerRef.current = null;
      }
    };
  }, [
    providerKey,
    baseId,
    fp,
    credFp,
    config,
    isCustom,
    meta.supportsModelDiscovery,
    meta.requiresKey,
    hasCustomOrNonDefaultEndpoint,
    hasSufficientAutoKey,
    shouldSkipQwenDiscovery,
    isEndpointValid,
    bridge.isDesktop,
    runSerializedAutoPipeline,
  ]);

  const flushAutoVerify = useCallback(() => {
    if (autoTimerRef.current) {
      clearTimeout(autoTimerRef.current);
      autoTimerRef.current = null;
    }
    void runSerializedAutoPipeline();
  }, [runSerializedAutoPipeline]);

  const recheckNow = useCallback(() => {
    if (autoTimerRef.current) {
      clearTimeout(autoTimerRef.current);
      autoTimerRef.current = null;
    }
    clearProviderVerifyCache('stt', providerKey);

    void (async () => {
      const startCfg = getLatestConfig();
      if (startCfg.endpoint.trim() && !isEndpointValid(startCfg, true)) {
        patchConfig({
          verified: false,
          verifiedAt: Date.now(),
          lastCheckMessage: undefined,
          lastCheckError: 'Endpoint 格式不完整，请填写完整的 URL（支持 http(s):// 或 ws(s)://）',
        });
        return;
      }

      if (
        meta.supportsModelDiscovery &&
        baseId !== 'local-whisper' &&
        (!startCfg.model.trim() || !startCfg.cachedModels?.length)
      ) {
        const outcome = await runDiscovery({ manual: true, targetConfig: startCfg });
        if (outcome.stale || outcome.authError) return;
        const afterCfg = getLatestConfig();
        if (!afterCfg.model.trim()) {
          setDiscoverNote((prev) => prev || '未获取到模型，请先手动输入模型名后再检测');
          return;
        }
        await runCheck({ manual: true, targetConfig: afterCfg });
        return;
      }

      await runCheck({ manual: true, targetConfig: startCfg });
    })();
  }, [
    providerKey,
    baseId,
    meta.supportsModelDiscovery,
    getLatestConfig,
    isEndpointValid,
    patchConfig,
    runDiscovery,
    runCheck,
  ]);

  return { checking, discovering, discoverNote, recheckNow, flushAutoVerify };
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
  const autoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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

  const getLatestConfig = useCallback((): AiProviderConfig => {
    const store = useAppStore.getState();
    if (isCustom) {
      return store.customAiProviders.find((p) => p.id === providerKey)?.config ?? config;
    }
    return store.aiConfigs[baseId] ?? config;
  }, [providerKey, baseId, isCustom, config]);

  const appendToChainIfMissing = useCallback(
    (targetCfg: AiProviderConfig) => {
      const store = useAppStore.getState();
      if (
        !manuallyRemovedProviders.ai.has(providerKey) &&
        !store.aiFailoverChain.includes(providerKey)
      ) {
        store.setAiFailoverChain([...store.aiFailoverChain, providerKey]);
      }
      const nativeSearch = resolveAiNativeWebSearchDetail(baseId, {
        ...targetCfg,
        model: targetCfg.model || meta.defaultModel,
      });
      if (
        nativeSearch.supported &&
        !manuallyRemovedProviders.search.has(LLM_NATIVE_SEARCH_ID) &&
        !store.searchFailoverChain.includes(LLM_NATIVE_SEARCH_ID)
      ) {
        store.setSearchFailoverChain([...store.searchFailoverChain, LLM_NATIVE_SEARCH_ID]);
      }
    },
    [providerKey, baseId, meta.defaultModel],
  );

  const isCustomApi = baseId === 'custom-openai' || baseId === 'custom-claude';
  const fp = aiFingerprint(baseId, config);
  const credFp = aiCredentialFingerprint(baseId, config);

  const isEndpointValid = useCallback(
    (cfg: AiProviderConfig): boolean => {
      if (baseId === 'claude-code-mcp') return true;
      const ep = cfg.endpoint.trim();
      if (isCustom || isCustomApi || baseId === 'ollama') {
        return isLikelyCompleteEndpointUrl(ep);
      }
      if (ep) {
        return isLikelyCompleteEndpointUrl(ep);
      }
      return true;
    },
    [isCustom, isCustomApi, baseId],
  );

  const hasSufficientAutoKey = useCallback(
    (cfg: AiProviderConfig): boolean => {
      if (baseId === 'claude-code-mcp' || baseId === 'ollama') return true;
      const trimmedKey = cfg.apiKey.trim();
      if (isCustomApi) {
        return trimmedKey.length === 0 || trimmedKey.length >= MIN_AUTO_VERIFY_API_KEY_LENGTH;
      }
      if (meta.requiresKey) {
        return trimmedKey.length >= MIN_AUTO_VERIFY_API_KEY_LENGTH;
      }
      return trimmedKey.length === 0 || trimmedKey.length >= MIN_AUTO_VERIFY_API_KEY_LENGTH;
    },
    [baseId, isCustomApi, meta.requiresKey],
  );

  const hasCustomOrNonDefaultEndpoint =
    isCustom ||
    isCustomApi ||
    baseId === 'ollama' ||
    (Boolean(config.endpoint.trim()) &&
      config.endpoint.trim() !== (meta.defaultEndpoint ?? '').trim());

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
      if (autoTimerRef.current) {
        clearTimeout(autoTimerRef.current);
        autoTimerRef.current = null;
      }
    };
  }, [providerKey]);

  const runDiscovery = useCallback(
    async (opts?: { manual?: boolean; targetConfig?: AiProviderConfig }): Promise<DiscoveryOutcome> => {
      const cfg = opts?.targetConfig ?? config;
      const manual = Boolean(opts?.manual);
      if (baseId === 'claude-code-mcp') return { discoveredModel: null };
      if (!isEndpointValid(cfg)) return { discoveredModel: null };
      if (!isCustomApi && meta.requiresKey && !cfg.apiKey.trim()) {
        return { discoveredModel: null };
      }
      if (!manual && !hasSufficientAutoKey(cfg)) return { discoveredModel: null };

      const targetCredFp = aiCredentialFingerprint(baseId, cfg);
      const mySeq = ++discoverSeqRef.current;
      aiDiscoveryFingerprints.set(providerKey, targetCredFp);
      setDiscovering(true);
      setDiscoverNote(null);
      try {
        const models = await fetchProviderModels(baseId, cfg, bridge);
        if (discoverSeqRef.current !== mySeq) return { discoveredModel: null, stale: true };
        const nextModel = cfg.model.trim() || models[0]?.id || '';
        const matched = nextModel ? models.find((m) => m.id === nextModel) : undefined;
        const patch: Partial<AiProviderConfig> = {
          cachedModels: models,
          ...(!cfg.model.trim() && nextModel ? { model: nextModel } : {}),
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
          ...(matched && matched.source === 'endpoint' && typeof matched.supportsVision === 'boolean'
            ? {
                detectedVision: matched.supportsVision,
                detectedVisionModel: nextModel,
                detectedVisionSource: 'endpoint' as const,
                ...(meta.allowMultimodalToggle
                  ? { supportsVisionOverride: matched.supportsVision }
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
        return { discoveredModel: nextModel || null };
      } catch (err) {
        if (discoverSeqRef.current !== mySeq) return { discoveredModel: null, stale: true };
        aiDiscoveryFingerprints.delete(providerKey);
        const rawMsg = err instanceof Error ? err.message : String(err);
        const shortMsg = rawMsg.length > 48 ? `${rawMsg.slice(0, 48)}…` : rawMsg;
        setDiscoverNote(`自动拉取失败（${shortMsg}），请手动输入模型名`);
        if (isAuthFailureMessage(rawMsg)) {
          aiAttemptedFingerprints.set(providerKey, aiFingerprint(baseId, cfg));
          patchConfig({
            verified: false,
            verifiedAt: Date.now(),
            lastCheckMessage: undefined,
            lastCheckError: rawMsg,
          });
          return { discoveredModel: null, authError: rawMsg };
        }
        return { discoveredModel: null };
      } finally {
        if (discoverSeqRef.current === mySeq) setDiscovering(false);
      }
    },
    [
      providerKey,
      baseId,
      config,
      isCustomApi,
      meta.requiresKey,
      meta.allowMultimodalToggle,
      isEndpointValid,
      hasSufficientAutoKey,
      bridge,
      patchConfig,
    ],
  );

  const runCheck = useCallback(
    async (opts?: { manual?: boolean; targetConfig?: AiProviderConfig }) => {
      const cfg = opts?.targetConfig ?? config;
      const manual = Boolean(opts?.manual);

      if (!isAiConfigComplete(baseId, cfg, bridge.isDesktop)) {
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

      if (!isEndpointValid(cfg)) {
        if (manual) {
          patchConfig({
            verified: false,
            verifiedAt: Date.now(),
            lastCheckMessage: undefined,
            lastCheckError: 'Endpoint 格式不完整，请填写完整的 URL（如 https://...）',
          });
        }
        return;
      }
      if (!manual && !hasSufficientAutoKey(cfg)) {
        return;
      }

      const mySeq = ++reqSeqRef.current;
      aiAttemptedFingerprints.set(providerKey, aiFingerprint(baseId, cfg));
      setChecking(true);
      try {
        const reply = await runAiTextCompletion(
          { providerId: baseId, config: cfg, bridge },
          '你是一个连通性测试助手。',
          '请只回复：OK',
        );
        if (reqSeqRef.current !== mySeq) return;

        // 并发自动探测三项能力：音频直传 + 图片理解（1×1 PNG 轻探针）+ 原生联网参数轻校验
        const capabilityPatch: Partial<AiProviderConfig> = {};
        const modelTrimmed = cfg.model.trim();
        const hasEndpointAudio =
          !manual &&
          cfg.detectedAudioMultimodalModel?.trim() === modelTrimmed &&
          cfg.detectedAudioMultimodalSource === 'endpoint';
        const hasCachedVision =
          !manual &&
          cfg.detectedVisionModel?.trim() === modelTrimmed &&
          Boolean(cfg.detectedVisionSource);
        const hasCachedWebSearch =
          !manual &&
          cfg.detectedNativeWebSearchModel?.trim() === modelTrimmed &&
          cfg.detectedNativeWebSearchSource === 'probe';

        if (baseId === 'ollama' && modelTrimmed) {
          const ollamaCaps = await inspectOllamaModelCapabilities(cfg, modelTrimmed, bridge).catch(
            () => null,
          );
          if (ollamaCaps && typeof ollamaCaps.supportsAudio === 'boolean') {
            capabilityPatch.detectedAudioMultimodal = ollamaCaps.supportsAudio;
            capabilityPatch.detectedAudioMultimodalModel = modelTrimmed;
            capabilityPatch.detectedAudioMultimodalSource = 'endpoint';
            capabilityPatch.supportsAudioMultimodalOverride = ollamaCaps.supportsAudio;
          }
          if (ollamaCaps && typeof ollamaCaps.supportsVision === 'boolean') {
            capabilityPatch.detectedVision = ollamaCaps.supportsVision;
            capabilityPatch.detectedVisionModel = modelTrimmed;
            capabilityPatch.detectedVisionSource = 'endpoint';
            capabilityPatch.supportsVisionOverride = ollamaCaps.supportsVision;
          } else if (!hasCachedVision) {
            const visionProbe = await probeModelVisionSupport(baseId, cfg, bridge).catch(
              () => null,
            );
            if (visionProbe) {
              capabilityPatch.detectedVision = visionProbe.supported;
              capabilityPatch.detectedVisionModel = modelTrimmed;
              capabilityPatch.detectedVisionSource = 'probe';
              capabilityPatch.supportsVisionOverride = visionProbe.supported;
            }
          }
        } else if (modelTrimmed) {
          const shouldProbeAudio =
            (baseId === 'wanwu' || baseId === 'custom-openai' || baseId === 'custom-claude') &&
            !hasEndpointAudio &&
            (manual || cfg.detectedAudioMultimodalModel?.trim() !== modelTrimmed);
          const shouldProbeVision = !hasCachedVision;
          const ruleNativeSearch = supportsNativeWebSearch(baseId, modelTrimmed).supported;
          const shouldProbeWebSearch = ruleNativeSearch && !hasCachedWebSearch;

          const [audioProbe, visionProbe, webSearchProbe] = await Promise.all([
            shouldProbeAudio
              ? probeModelAudioMultimodal(baseId, cfg, bridge).catch(() => null)
              : Promise.resolve(null),
            shouldProbeVision
              ? probeModelVisionSupport(baseId, cfg, bridge).catch(() => null)
              : Promise.resolve(null),
            shouldProbeWebSearch
              ? probeModelNativeWebSearchSupport(baseId, cfg, bridge).catch(() => null)
              : Promise.resolve(null),
          ]);

          if (audioProbe) {
            capabilityPatch.detectedAudioMultimodal = audioProbe.supported;
            capabilityPatch.detectedAudioMultimodalModel = modelTrimmed;
            capabilityPatch.detectedAudioMultimodalSource = 'probe';
            capabilityPatch.supportsAudioMultimodalOverride = audioProbe.supported;
          } else if (
            baseId !== 'wanwu' &&
            baseId !== 'custom-openai' &&
            baseId !== 'custom-claude' &&
            !hasEndpointAudio
          ) {
            capabilityPatch.detectedAudioMultimodal = resolveAiAudioMultimodal(baseId, cfg);
            capabilityPatch.detectedAudioMultimodalModel = modelTrimmed;
          }

          if (visionProbe) {
            capabilityPatch.detectedVision = visionProbe.supported;
            capabilityPatch.detectedVisionModel = modelTrimmed;
            capabilityPatch.detectedVisionSource = 'probe';
            if (meta.allowMultimodalToggle) {
              capabilityPatch.supportsVisionOverride = visionProbe.supported;
            }
          }

          if (webSearchProbe) {
            capabilityPatch.detectedNativeWebSearch = webSearchProbe.supported;
            capabilityPatch.detectedNativeWebSearchModel = modelTrimmed;
            capabilityPatch.detectedNativeWebSearchSource = 'probe';
          } else if (!ruleNativeSearch && cfg.detectedNativeWebSearchModel) {
            capabilityPatch.detectedNativeWebSearch = undefined;
            capabilityPatch.detectedNativeWebSearchModel = undefined;
            capabilityPatch.detectedNativeWebSearchSource = undefined;
          }
        }

        if (reqSeqRef.current !== mySeq) return;
        const mergedCfg: AiProviderConfig = { ...cfg, ...capabilityPatch };
        patchConfig({
          ...capabilityPatch,
          verified: true,
          verifiedAt: Date.now(),
          lastCheckMessage: `连接正常（${reply.slice(0, 24)}）`,
          lastCheckError: undefined,
        });
        appendToChainIfMissing(mergedCfg);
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
    },
    [
      providerKey,
      baseId,
      config,
      isEndpointValid,
      hasSufficientAutoKey,
      bridge,
      patchConfig,
      appendToChainIfMissing,
    ],
  );

  const runSerializedAutoPipeline = useCallback(async () => {
    const startCfg = getLatestConfig();
    const startCredFp = aiCredentialFingerprint(baseId, startCfg);
    const canDiscover =
      baseId !== 'claude-code-mcp' &&
      isEndpointValid(startCfg) &&
      (isCustomApi || !meta.requiresKey || Boolean(startCfg.apiKey.trim())) &&
      hasSufficientAutoKey(startCfg) &&
      aiDiscoveryFingerprints.get(providerKey) !== startCredFp;

    if (canDiscover) {
      const outcome = await runDiscovery({ targetConfig: startCfg });
      if (outcome.stale || outcome.authError) return;
    }

    const latestCfg = getLatestConfig();
    const latestFp = aiFingerprint(baseId, latestCfg);
    if (!isAiConfigComplete(baseId, latestCfg, bridge.isDesktop)) return;
    if (!isEndpointValid(latestCfg)) return;
    if (!hasSufficientAutoKey(latestCfg)) return;
    if (
      aiAttemptedFingerprints.get(providerKey) === latestFp &&
      typeof latestCfg.verified === 'boolean'
    ) {
      return;
    }

    await runCheck({ targetConfig: latestCfg });
  }, [
    providerKey,
    baseId,
    isCustomApi,
    meta.requiresKey,
    bridge.isDesktop,
    getLatestConfig,
    isEndpointValid,
    hasSufficientAutoKey,
    runDiscovery,
    runCheck,
  ]);

  // 统一监听不完整状态清缓存 + 串行防抖自动探测（先 discovery，完成后再 check）
  useEffect(() => {
    const complete = isAiConfigComplete(baseId, config, bridge.isDesktop);
    const missingRequiredCred =
      (!isCustomApi && meta.requiresKey && !config.apiKey.trim()) ||
      ((isCustom || isCustomApi || baseId === 'ollama') && !config.endpoint.trim());

    if (missingRequiredCred) {
      clearProviderVerifyCache('ai', providerKey);
    } else if (!complete) {
      aiAttemptedFingerprints.delete(providerKey);
    }

    const canDiscover =
      baseId !== 'claude-code-mcp' &&
      isEndpointValid(config) &&
      (isCustomApi || !meta.requiresKey || Boolean(config.apiKey.trim())) &&
      hasSufficientAutoKey(config) &&
      aiDiscoveryFingerprints.get(providerKey) !== credFp;

    const canCheck =
      complete &&
      isEndpointValid(config) &&
      hasSufficientAutoKey(config) &&
      !(aiAttemptedFingerprints.get(providerKey) === fp && typeof config.verified === 'boolean');

    if (!canDiscover && !canCheck) {
      if (!complete || !isEndpointValid(config)) {
        setChecking(false);
      }
      return;
    }

    const delay = hasCustomOrNonDefaultEndpoint
      ? CUSTOM_ENDPOINT_DEBOUNCE_MS
      : DEFAULT_AUTO_DEBOUNCE_MS;
    const timer = setTimeout(() => {
      autoTimerRef.current = null;
      void runSerializedAutoPipeline();
    }, delay);
    autoTimerRef.current = timer;

    return () => {
      clearTimeout(timer);
      if (autoTimerRef.current === timer) {
        autoTimerRef.current = null;
      }
    };
  }, [
    providerKey,
    baseId,
    fp,
    credFp,
    config,
    isCustom,
    isCustomApi,
    meta.requiresKey,
    hasCustomOrNonDefaultEndpoint,
    isEndpointValid,
    hasSufficientAutoKey,
    bridge.isDesktop,
    runSerializedAutoPipeline,
  ]);

  const flushAutoVerify = useCallback(() => {
    if (autoTimerRef.current) {
      clearTimeout(autoTimerRef.current);
      autoTimerRef.current = null;
    }
    void runSerializedAutoPipeline();
  }, [runSerializedAutoPipeline]);

  const recheckNow = useCallback(() => {
    if (autoTimerRef.current) {
      clearTimeout(autoTimerRef.current);
      autoTimerRef.current = null;
    }
    clearProviderVerifyCache('ai', providerKey);

    void (async () => {
      const startCfg = getLatestConfig();
      if (baseId !== 'claude-code-mcp' && startCfg.endpoint.trim() && !isEndpointValid(startCfg)) {
        patchConfig({
          verified: false,
          verifiedAt: Date.now(),
          lastCheckMessage: undefined,
          lastCheckError: 'Endpoint 格式不完整，请填写完整的 URL（如 https://...）',
        });
        return;
      }

      if (baseId !== 'claude-code-mcp' && (!startCfg.model.trim() || !startCfg.cachedModels?.length)) {
        const outcome = await runDiscovery({ manual: true, targetConfig: startCfg });
        if (outcome.stale || outcome.authError) return;
        const afterCfg = getLatestConfig();
        if (!afterCfg.model.trim()) {
          setDiscoverNote((prev) => prev || '未获取到模型，请先手动输入总结模型后再检测');
          return;
        }
        await runCheck({ manual: true, targetConfig: afterCfg });
        return;
      }

      await runCheck({ manual: true, targetConfig: startCfg });
    })();
  }, [
    providerKey,
    baseId,
    getLatestConfig,
    isEndpointValid,
    patchConfig,
    runDiscovery,
    runCheck,
  ]);

  return { checking, discovering, discoverNote, recheckNow, flushAutoVerify };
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
  const autoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const searchMeta =
    baseType === LLM_NATIVE_SEARCH_ID
      ? null
      : getExternalSearchProviderMeta(baseType as ExternalSearchProviderId);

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

  const getLatestConfig = useCallback((): SearchProviderConfig => {
    if (baseType === LLM_NATIVE_SEARCH_ID) return config;
    const store = useAppStore.getState();
    if (isCustom) {
      return store.customSearchProviders.find((p) => p.id === providerKey)?.config ?? config;
    }
    return store.searchConfigs[baseType as ExternalSearchProviderId] ?? config;
  }, [providerKey, baseType, isCustom, config]);

  const appendToChainIfMissing = useCallback(() => {
    if (manuallyRemovedProviders.search.has(providerKey)) return;
    const store = useAppStore.getState();
    if (!store.searchFailoverChain.includes(providerKey)) {
      store.setSearchFailoverChain([...store.searchFailoverChain, providerKey]);
    }
  }, [providerKey]);

  const fp = searchFingerprint(baseType, config);

  const isEndpointValid = useCallback(
    (cfg: SearchProviderConfig): boolean => {
      if (baseType === LLM_NATIVE_SEARCH_ID) return true;
      const ep = cfg.endpoint.trim();
      if (isCustom || baseType === 'searxng') {
        return isLikelyCompleteEndpointUrl(ep);
      }
      if (ep) {
        return isLikelyCompleteEndpointUrl(ep);
      }
      return true;
    },
    [isCustom, baseType],
  );

  const hasSufficientAutoKey = useCallback(
    (cfg: SearchProviderConfig): boolean => {
      if (baseType === LLM_NATIVE_SEARCH_ID) return true;
      const trimmedKey = cfg.apiKey.trim();
      if (!isCustom && searchMeta?.requiresKey) {
        return trimmedKey.length >= MIN_AUTO_VERIFY_API_KEY_LENGTH;
      }
      return trimmedKey.length === 0 || trimmedKey.length >= MIN_AUTO_VERIFY_API_KEY_LENGTH;
    },
    [baseType, isCustom, searchMeta?.requiresKey],
  );

  const hasCustomOrNonDefaultEndpoint =
    isCustom ||
    baseType === 'searxng' ||
    (Boolean(config.endpoint.trim()) &&
      config.endpoint.trim() !== (searchMeta?.defaultEndpoint ?? '').trim());

  useEffect(() => {
    setChecking(false);
    if (baseType === LLM_NATIVE_SEARCH_ID) return;
    if (!searchAttemptedFingerprints.has(providerKey) && typeof config.verified === 'boolean') {
      searchAttemptedFingerprints.set(providerKey, fp);
    }
    return () => {
      reqSeqRef.current += 1;
      if (autoTimerRef.current) {
        clearTimeout(autoTimerRef.current);
        autoTimerRef.current = null;
      }
    };
  }, [providerKey, baseType]);

  const runCheck = useCallback(
    async (opts?: { manual?: boolean; targetConfig?: SearchProviderConfig }) => {
      if (baseType === LLM_NATIVE_SEARCH_ID) return;
      const cfg = opts?.targetConfig ?? config;
      const manual = Boolean(opts?.manual);

      if (!isSearchConfigComplete(baseType, cfg)) {
        return;
      }
      if (!isEndpointValid(cfg)) {
        if (manual) {
          patchConfig({
            verified: false,
            verifiedAt: Date.now(),
            lastCheckMessage: undefined,
            lastCheckError: 'Endpoint 格式不完整，请填写完整的 URL（如 https://...）',
          });
        }
        return;
      }
      if (!manual && !hasSufficientAutoKey(cfg)) {
        return;
      }

      const mySeq = ++reqSeqRef.current;
      searchAttemptedFingerprints.set(providerKey, searchFingerprint(baseType, cfg));
      setChecking(true);
      try {
        const msg = await testExternalSearchConnection(
          {
            mode: 'external-only',
            externalProvider: baseType as ExternalSearchProviderId,
            apiKey: cfg.apiKey,
            endpoint: cfg.endpoint,
            maxResults: cfg.maxResults || 5,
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
    },
    [
      providerKey,
      baseType,
      config,
      isEndpointValid,
      hasSufficientAutoKey,
      bridge,
      patchConfig,
      appendToChainIfMissing,
    ],
  );

  useEffect(() => {
    if (baseType === LLM_NATIVE_SEARCH_ID) {
      setChecking(false);
      return;
    }
    const complete = isSearchConfigComplete(baseType, config);
    const missingKey = !isCustom && Boolean(searchMeta?.requiresKey) && !config.apiKey.trim();
    if (!complete || missingKey) {
      clearProviderVerifyCache('search', providerKey);
      setChecking(false);
      return;
    }
    if (!isEndpointValid(config) || !hasSufficientAutoKey(config)) {
      setChecking(false);
      return;
    }
    if (
      searchAttemptedFingerprints.get(providerKey) === fp &&
      typeof config.verified === 'boolean'
    ) {
      return;
    }
    const delay = hasCustomOrNonDefaultEndpoint
      ? CUSTOM_ENDPOINT_DEBOUNCE_MS
      : DEFAULT_AUTO_DEBOUNCE_MS;
    const timer = setTimeout(() => {
      autoTimerRef.current = null;
      void runCheck({ targetConfig: getLatestConfig() });
    }, delay);
    autoTimerRef.current = timer;

    return () => {
      clearTimeout(timer);
      if (autoTimerRef.current === timer) {
        autoTimerRef.current = null;
      }
    };
  }, [
    providerKey,
    baseType,
    fp,
    config,
    isCustom,
    searchMeta?.requiresKey,
    hasCustomOrNonDefaultEndpoint,
    isEndpointValid,
    hasSufficientAutoKey,
    getLatestConfig,
    runCheck,
  ]);

  const flushAutoVerify = useCallback(() => {
    if (autoTimerRef.current) {
      clearTimeout(autoTimerRef.current);
      autoTimerRef.current = null;
    }
    if (baseType === LLM_NATIVE_SEARCH_ID) return;
    const latestCfg = getLatestConfig();
    if (!isSearchConfigComplete(baseType, latestCfg)) return;
    if (!isEndpointValid(latestCfg) || !hasSufficientAutoKey(latestCfg)) return;
    if (
      searchAttemptedFingerprints.get(providerKey) === searchFingerprint(baseType, latestCfg) &&
      typeof latestCfg.verified === 'boolean'
    ) {
      return;
    }
    void runCheck({ targetConfig: latestCfg });
  }, [
    providerKey,
    baseType,
    getLatestConfig,
    isEndpointValid,
    hasSufficientAutoKey,
    runCheck,
  ]);

  const recheckNow = useCallback(() => {
    if (autoTimerRef.current) {
      clearTimeout(autoTimerRef.current);
      autoTimerRef.current = null;
    }
    clearProviderVerifyCache('search', providerKey);
    void runCheck({ manual: true, targetConfig: getLatestConfig() });
  }, [providerKey, getLatestConfig, runCheck]);

  return { checking, recheckNow, flushAutoVerify };
}
