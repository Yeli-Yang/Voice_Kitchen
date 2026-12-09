import { motion } from 'motion/react';
import { BookMarked, LayoutTemplate } from 'lucide-react';
import { useAppStore, type TemplatesSubTab } from '../store/app-store';
import { TemplatesView } from './TemplatesView';
import { GlossaryPanel } from './settings/GlossaryPanel';

const TEMPLATES_TABS: Array<{ id: TemplatesSubTab; label: string; icon: typeof LayoutTemplate }> = [
  { id: 'templates', label: '总结模板', icon: LayoutTemplate },
  { id: 'glossary', label: '词库', icon: BookMarked },
];

export function TemplatesHubView() {
  const templatesSubTab = useAppStore((s) => s.templatesSubTab);
  const setTemplatesSubTab = useAppStore((s) => s.setTemplatesSubTab);

  return (
    <div className="flex flex-col h-full gap-4 min-h-0">
      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
        <div
          role="tablist"
          aria-label="模板与词库分页"
          className="inline-flex flex-wrap items-center p-1 rounded-2xl border gap-1"
          style={{
            background: 'var(--vk-surface-subtle)',
            borderColor: 'var(--vk-border)',
          }}
        >
          {TEMPLATES_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = templatesSubTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-tour={`templates-tab-${tab.id}`}
                onClick={() => setTemplatesSubTab(tab.id)}
                className="relative vk-pressable px-3.5 py-1.5 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
                style={{
                  color: active ? 'var(--vk-text-primary)' : 'var(--vk-text-secondary)',
                }}
              >
                {active && (
                  <motion.span
                    layoutId="templates-subtab-pill"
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

      <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
        {templatesSubTab === 'templates' ? (
          <div className="flex-1 min-h-0">
            <TemplatesView />
          </div>
        ) : (
          <div className="flex-1 min-h-0 overflow-y-auto pr-1 pb-4">
            <GlossaryPanel />
          </div>
        )}
      </div>
    </div>
  );
}
