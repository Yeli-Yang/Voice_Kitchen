import { SOURCE_LANGUAGE_OPTIONS, SUPPORTED_LANGUAGES } from '../../config/languages';
import type {
  SourceLanguageCode,
  SupportedLanguageCode,
  SystemCapabilities,
} from '../../types/domain';
import { AppleSelect, LocalBadge, MultimodalBadge } from '../SpringPrimitives';

interface StudioTopBarProps {
  caps: SystemCapabilities;
  sttDisplay: {
    name: string;
    isLocal: boolean;
    backupCount: number;
  };
  aiDisplay: {
    name: string;
    isLocal: boolean;
    backupCount: number;
  };
  sourceLanguage: SourceLanguageCode;
  targetLanguage: SupportedLanguageCode;
  isDesktop: boolean;
  globalShortcut: string;
  onOpenSettings: (subTab: 'stt' | 'ai') => void;
  onChangeSourceLanguage: (val: SourceLanguageCode) => void;
  onChangeTargetLanguage: (val: SupportedLanguageCode) => void;
}

export function StudioTopBar({
  caps,
  sttDisplay,
  aiDisplay,
  sourceLanguage,
  targetLanguage,
  isDesktop,
  globalShortcut,
  onOpenSettings,
  onChangeSourceLanguage,
  onChangeTargetLanguage,
}: StudioTopBarProps) {
  return (
    <>
      <div
        data-tour="studio-top-bar"
        className="vk-glass-chrome rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-3"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="vk-badge-green inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium">
            <span className="w-1.5 h-1.5 rounded-full bg-current" />
            录音就绪
          </span>
          <button
            type="button"
            onClick={() => onOpenSettings('stt')}
            className="vk-pressable inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium"
            style={{
              background: caps.sttReady ? 'var(--vk-accent-soft)' : 'var(--vk-surface-subtle)',
              color: caps.sttReady ? 'var(--vk-accent)' : 'var(--vk-text-secondary)',
            }}
          >
            STT: {sttDisplay.name}
            {sttDisplay.backupCount > 0 && (
              <span className="opacity-75">+{sttDisplay.backupCount}</span>
            )}
            {sttDisplay.isLocal && <LocalBadge />}
            {!caps.sttReady && <span className="opacity-75">(未配置)</span>}
          </button>
          <button
            type="button"
            onClick={() => onOpenSettings('ai')}
            className="vk-pressable inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium"
            style={{
              background: caps.aiReady ? 'var(--vk-indigo-soft)' : 'var(--vk-surface-subtle)',
              color: caps.aiReady ? 'var(--vk-indigo)' : 'var(--vk-text-secondary)',
            }}
          >
            AI: {aiDisplay.name}
            {aiDisplay.backupCount > 0 && (
              <span className="opacity-75">+{aiDisplay.backupCount}</span>
            )}
            {aiDisplay.isLocal && <LocalBadge />}
            {caps.aiMultimodal && <MultimodalBadge />}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            className="inline-flex items-center gap-1.5 text-xs"
            title="默认自动识别中/英/意/日及多语混说；与目标翻译语言一致的句子会自动免译"
          >
            <span className="vk-text-secondary font-medium shrink-0">源：</span>
            <AppleSelect
              ariaLabel="源语言"
              value={sourceLanguage}
              options={SOURCE_LANGUAGE_OPTIONS.map((l) => ({ value: l.code, label: l.name }))}
              onChange={(val) => onChangeSourceLanguage(val as SourceLanguageCode)}
            />
          </div>
          <span className="text-xs opacity-50">→</span>
          <div className="inline-flex items-center gap-1.5 text-xs">
            <span className="vk-text-secondary font-medium shrink-0">译：</span>
            <AppleSelect
              ariaLabel="目标语言"
              value={targetLanguage}
              options={SUPPORTED_LANGUAGES.map((l) => ({ value: l.code, label: l.name }))}
              onChange={(val) => onChangeTargetLanguage(val as SupportedLanguageCode)}
            />
          </div>
        </div>
      </div>

      {/* 能力模式透明提示条 */}
      <div className="vk-text-secondary flex items-center justify-between px-1 text-xs">
        <span>当前协作模式：{caps.modeLabel}</span>
        {isDesktop && <span>快捷键：{globalShortcut}</span>}
      </div>
    </>
  );
}
