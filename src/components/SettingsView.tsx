import { useEffect } from 'react';
import { motion } from 'motion/react';
import { Cable, Cpu, Globe, Route, ShieldAlert, Sparkles } from 'lucide-react';
import { getPlatformBridge } from '../services/platform';
import { useAppStore, type SettingsSubTab } from '../store/app-store';
import { RoutingFailoverPanel } from './settings/RoutingFailoverPanel';
import { SttProvidersPanel } from './settings/SttProvidersPanel';
import { AiProvidersPanel } from './settings/AiProvidersPanel';
import { SearchProvidersPanel } from './settings/SearchProvidersPanel';
import { McpConnectView } from './McpConnectView';

const SETTINGS_TABS: Array<{ id: SettingsSubTab; label: string; icon: typeof Route; desktopOnly?: boolean }> = [
  { id: 'stt', label: '语音转文字', icon: Cpu },
  { id: 'ai', label: '大模型', icon: Sparkles },
  { id: 'search', label: '联网搜索', icon: Globe },
  { id: 'routing', label: 'Fallback', icon: Route },
  { id: 'mcp', label: 'Agent 联动', icon: Cable, desktopOnly: true },
];

export function SettingsView() {
  const bridge = getPlatformBridge();
  const settingsSubTab = useAppStore((s) => s.settingsSubTab);
  const setSettingsSubTab = useAppStore((s) => s.setSettingsSubTab);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const sessionOnlyKeys = useAppStore((s) => Boolean(s.settings.sessionOnlyKeys));
  const visibleTabs = bridge.isDesktop
    ? SETTINGS_TABS
    : SETTINGS_TABS.filter((tab) => !tab.desktopOnly);

  useEffect(() => {
    if (!bridge.isDesktop && settingsSubTab === 'mcp') {
      setSettingsSubTab('stt');
    }
  }, [bridge.isDesktop, settingsSubTab, setSettingsSubTab]);

  const isPublicWebHost =
    !bridge.isDesktop &&
    typeof window !== 'undefined' &&
    !['localhost', '127.0.0.1', '::1'].includes(window.location.hostname.toLowerCase());

  return (
    <div className="flex flex-col h-full gap-4 min-h-0">
      {/* Apple 半透明分段标签栏 */}
      <div className="flex items-center gap-1.5 shrink-0">
        <div
          role="tablist"
          aria-label="服务配置分页"
          className="flex sm:inline-flex items-center w-full sm:w-auto overflow-x-auto vk-no-scrollbar p-1 rounded-2xl border gap-0.5 sm:gap-1"
          style={{
            background: 'var(--vk-surface-subtle)',
            borderColor: 'var(--vk-border)',
          }}
        >
          {visibleTabs.map((tab) => {
            const Icon = tab.icon;
            const active = settingsSubTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-tour={`settings-tab-${tab.id}`}
                onClick={() => setSettingsSubTab(tab.id)}
                className="relative vk-pressable flex-1 sm:flex-none justify-center px-2.5 sm:px-3.5 py-1.5 rounded-xl text-[11px] sm:text-xs font-semibold inline-flex items-center gap-1 sm:gap-1.5 transition-colors whitespace-nowrap shrink-0"
                style={{
                  color: active ? 'var(--vk-text-primary)' : 'var(--vk-text-secondary)',
                }}
              >
                {active && (
                  <motion.span
                    layoutId="settings-subtab-pill"
                    transition={{ type: 'spring', bounce: 0, duration: 0.3 }}
                    className="absolute inset-0 rounded-xl shadow-sm"
                    style={{
                      background: 'var(--vk-surface-solid)',
                      border: '1px solid var(--vk-border)',
                    }}
                  />
                )}
                <Icon
                  className="w-3.5 h-3.5 relative z-10"
                  style={active ? { color: 'var(--vk-accent)' } : undefined}
                />
                <span className="relative z-10">{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {isPublicWebHost && (settingsSubTab === 'stt' || settingsSubTab === 'ai' || settingsSubTab === 'search') && (
        <div
          className="px-3.5 py-2 rounded-xl border text-[11px] flex flex-wrap items-center justify-between gap-2 shrink-0"
          style={{
            background: 'var(--vk-orange-soft)',
            borderColor: 'var(--vk-orange)',
            color: 'var(--vk-orange)',
          }}
        >
          <span className="inline-flex items-center gap-1.5">
            <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
            Web 演示站会经本站 /api/proxy 转发请求；建议仅填限额测试 API Key，日常使用请下载桌面端或自行部署。
          </span>
          {!sessionOnlyKeys && (
            <button
              type="button"
              onClick={() => setActiveTab('system')}
              className="underline font-semibold shrink-0"
            >
              仅本次会话保存 API Key
            </button>
          )}
        </div>
      )}

      <div className="flex-1 overflow-y-auto space-y-4 pr-1 pb-4">
        {settingsSubTab === 'routing' && (
          <RoutingFailoverPanel onNavigateTab={setSettingsSubTab} />
        )}
        {settingsSubTab === 'stt' && <SttProvidersPanel />}
        {settingsSubTab === 'ai' && <AiProvidersPanel />}
        {settingsSubTab === 'search' && <SearchProvidersPanel />}
        {settingsSubTab === 'mcp' && bridge.isDesktop && <McpConnectView />}
      </div>
    </div>
  );
}
