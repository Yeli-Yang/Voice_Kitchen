import { useRef } from 'react';
import { motion } from 'motion/react';
import { BookMarked, Upload } from 'lucide-react';
import {
  BUILTIN_GLOSSARY_PRESETS,
  resolveActiveGlossaryEntries,
} from '../../config/glossaries';
import { useAppStore } from '../../store/app-store';
import { APPLE_SPRING_CRISP, AppleSwitch } from '../SpringPrimitives';

export function GlossaryPanel() {
  const glossaryFileInputRef = useRef<HTMLInputElement | null>(null);
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);

  const enabledPresets = settings.enabledGlossaryPresets ?? [];
  const customText = settings.customGlossaryText ?? '';
  const activeEntries = resolveActiveGlossaryEntries({
    enabledPresetIds: enabledPresets,
    customGlossaryText: customText,
  });

  const togglePreset = (presetId: string) => {
    const next = enabledPresets.includes(presetId)
      ? enabledPresets.filter((id) => id !== presetId)
      : [...enabledPresets, presetId];
    updateSettings({ enabledGlossaryPresets: next });
  };

  const handleImportGlossary = async (file: File | null) => {
    if (!file) return;
    const text = await file.text();
    const merged = customText.trim()
      ? `${customText.trimEnd()}\n${text.trim()}`
      : text.trim();
    updateSettings({ customGlossaryText: merged });
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={APPLE_SPRING_CRISP}
      className="vk-card p-5 space-y-4 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span
            className="w-7 h-7 rounded-xl inline-flex items-center justify-center shrink-0"
            style={{ background: 'var(--vk-orange-soft)', color: 'var(--vk-orange)' }}
          >
            <BookMarked className="w-4 h-4" />
          </span>
          <div>
            <h3 className="vk-section-title text-sm">术语与热词</h3>
            <p className="vk-text-tertiary text-[11px]">
              生效 {activeEntries.length} 条 · 用于 STT 热词、翻译与总结
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <input
            ref={glossaryFileInputRef}
            type="file"
            accept=".txt,.csv"
            className="hidden"
            onChange={(e) => {
              void handleImportGlossary(e.target.files?.[0] ?? null);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => glossaryFileInputRef.current?.click()}
            className="vk-pressable vk-btn-secondary px-2.5 py-1.5 rounded-xl text-xs font-medium inline-flex items-center gap-1"
            style={{ background: 'var(--vk-surface-subtle)' }}
          >
            <Upload className="w-3.5 h-3.5" />
            导入 TXT / CSV
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
        {BUILTIN_GLOSSARY_PRESETS.map((preset) => {
          const active = enabledPresets.includes(preset.id);
          return (
            <div
              key={preset.id}
              onClick={() => togglePreset(preset.id)}
              className="p-3 rounded-xl border flex items-center justify-between gap-3 cursor-pointer select-none transition-colors"
              style={{
                borderColor: active ? 'var(--vk-accent)' : 'var(--vk-border)',
                background: active ? 'var(--vk-accent-soft)' : 'var(--vk-surface-subtle)',
              }}
            >
              <div className="min-w-0">
                <div className="font-semibold truncate">{preset.name}</div>
                <div className="vk-text-secondary text-[11px] truncate mt-0.5">
                  {preset.description}
                </div>
              </div>
              <AppleSwitch
                size="sm"
                ariaLabel={`启用 ${preset.name}`}
                checked={active}
                onChange={() => togglePreset(preset.id)}
              />
            </div>
          );
        })}
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <span className="vk-text-secondary font-medium">
            自定义词条（每行 `原文=译文` 或 `原文,译文`）
          </span>
          {customText.trim() && (
            <button
              type="button"
              onClick={() => updateSettings({ customGlossaryText: '' })}
              className="vk-pressable vk-text-tertiary text-[11px] font-medium hover:underline"
            >
              清空
            </button>
          )}
        </div>
        <textarea
          rows={5}
          value={customText}
          onChange={(e) => updateSettings({ customGlossaryText: e.target.value })}
          placeholder={'示例：\nPrivate Link=专用链接 (Private Link)\nesserci=此在 (Dasein)\nVoice Kitchen=Voice Kitchen'}
          className="w-full px-3 py-2 rounded-xl border text-xs font-mono leading-relaxed"
          style={{ borderColor: 'var(--vk-border)', background: 'var(--vk-surface-subtle)' }}
        />
      </div>
    </motion.div>
  );
}
