import { useShallow } from 'zustand/react/shallow';
import type { ProviderStoreSlice } from '../services/provider-registry';
import { useAppStore } from './app-store';

/**
 * 统一读取服务商与 Fallback 路由所需的 Store 切片，使用 useShallow 避免无关字段触发重渲染。
 */
export function useProviderSlice(): ProviderStoreSlice {
  return useAppStore(
    useShallow((s) => ({
      sttEnabled: s.sttEnabled,
      activeSttId: s.activeSttId,
      sttConfigs: s.sttConfigs,
      customSttProviders: s.customSttProviders,
      sttFailoverChain: s.sttFailoverChain,
      aiEnabled: s.aiEnabled,
      activeAiId: s.activeAiId,
      aiConfigs: s.aiConfigs,
      customAiProviders: s.customAiProviders,
      aiFailoverChain: s.aiFailoverChain,
      searchConfigs: s.searchConfigs,
      customSearchProviders: s.customSearchProviders,
      searchFailoverChain: s.searchFailoverChain,
      settings: s.settings,
    })),
  );
}
