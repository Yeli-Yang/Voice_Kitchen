import { motion } from 'motion/react';
import { Cpu, Globe, Route, Sliders, Sparkles } from 'lucide-react';
import { useAppStore, type SettingsSubTab } from '../store/app-store';
import { RoutingFailoverPanel } from './settings/RoutingFailoverPanel';
import { SttProvidersPanel } from './settings/SttProvidersPanel';
import { AiProvidersPanel } from './settings/AiProvidersPanel';
import { SearchProvidersPanel } from './settings/SearchProvidersPanel';
import { SystemSettingsPanel } from './settings/SystemSettingsPanel';

const SETTINGS_TABS: Array<{ id: SettingsSubTab; label: string; icon: typeof Route }> = [
  { id: 'routing', label: '路由与容灾', icon: Route },
  { id: 'stt', label: '语音转写', icon: Cpu },
  { id: 'ai', label: 'AI 大模型', icon: Sparkles },
  { id: 'search', label: '联网搜索', icon: Globe },
  { id: 'system', label: '系统', icon: Sliders },
];

export function SettingsView() {
  const settingsSubTab = useAppStore((s) => s.settingsSubTab);
  const setSettingsSubTab = useAppStore((s) => s.setSettingsSubTab);

  return (
    <div className="flex flex-col h-full gap-4 min-h-0">
      {/* Apple 半透明分段标签栏 */}
      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
        <div
          className="inline-flex flex-wrap items-center p-1 rounded-2xl border gap-1"
          style={{
            background: 'var(--vk-surface-subtle)',
            borderColor: 'var(--vk-border)',
          }}
        >
          {SETTINGS_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = settingsSubTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSettingsSubTab(tab.id)}
                className="relative vk-pressable px-3.5 py-1.5 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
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

      <div className="flex-1 overflow-y-auto space-y-4 pr-1 pb-4">
        {settingsSubTab === 'routing' && (
          <RoutingFailoverPanel onNavigateTab={setSettingsSubTab} />
        )}
        {settingsSubTab === 'stt' && <SttProvidersPanel />}
        {settingsSubTab === 'ai' && <AiProvidersPanel />}
        {settingsSubTab === 'search' && <SearchProvidersPanel />}
        {settingsSubTab === 'system' && <SystemSettingsPanel />}
      </div>
    </div>
  );
}
