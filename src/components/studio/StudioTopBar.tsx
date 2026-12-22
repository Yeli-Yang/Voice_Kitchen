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
    ready: boolean;
    status: 'ready' | 'disabled' | 'unconfigured';
    name: string;
    isLocal: boolean;
    backupCount: number;
  };
  aiDisplay: {
    ready: boolean;
    status: 'ready' | 'disabled' | 'unconfigured';
    name: string;
    isLocal: boolean;
    backupCount: number;
  };
  recordingStatus: 'idle' | 'starting' | 'recording' | 'paused';
  retranscribingSessionId: string | null;
  isFinalizingActive?: boolean;
  importingAudio?: boolean;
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
  recordingStatus,
  retranscribingSessionId,
  isFinalizingActive = false,
  importingAudio = false,
  sourceLanguage,
  targetLanguage,
  isDesktop,
  globalShortcut,
  onOpenSettings,
  onChangeSourceLanguage,
  onChangeTargetLanguage,
}: StudioTopBarProps) {
  const statusPill =
    recordingStatus === 'recording'
      ? { className: 'vk-badge-red', label: '录音中', pulse: true }
      : recordingStatus === 'paused'
        ? { className: 'vk-badge-orange', label: '已暂停', pulse: false }
        : recordingStatus === 'starting'
          ? { className: 'vk-badge-orange', label: '正在启动', pulse: true }
          : importingAudio
            ? { className: 'vk-badge-accent', label: '导入中', pulse: true }
            : retranscribingSessionId
              ? { className: 'vk-badge-accent', label: '转写中', pulse: true }
              : isFinalizingActive
                ? { className: 'vk-badge-indigo', label: '收尾翻译中', pulse: true }
                : { className: 'vk-badge-green', label: '录音就绪', pulse: false };

  return (
    <>
      <div
        data-tour="studio-top-bar"
        className="vk-glass-chrome rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-3"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`${statusPill.className} inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full bg-current ${
                statusPill.pulse ? 'animate-pulse motion-reduce:animate-none' : ''
              }`}
            />
            {statusPill.label}
          </span>
          <button
            type="button"
            onClick={() => onOpenSettings('stt')}
            title={
              sttDisplay.status === 'disabled'
                ? '语音识别已停用，点击前往开启'
                : sttDisplay.status === 'unconfigured'
                  ? '尚未配置语音识别，点击前往设置'
                  : undefined
            }
            className="vk-pressable inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium whitespace-nowrap max-w-[270px]"
            style={{
              background:
                sttDisplay.status === 'ready'
                  ? 'var(--vk-accent-soft)'
                  : sttDisplay.status === 'disabled'
                    ? 'var(--vk-orange-soft)'
                    : 'var(--vk-surface-subtle)',
              color:
                sttDisplay.status === 'ready'
                  ? 'var(--vk-accent)'
                  : sttDisplay.status === 'disabled'
                    ? 'var(--vk-orange)'
                    : 'var(--vk-text-secondary)',
            }}
          >
            STT：
            {sttDisplay.status === 'ready'
              ? sttDisplay.name
              : sttDisplay.status === 'disabled'
                ? '已停用'
                : '未配置'}
            {sttDisplay.status === 'ready' && sttDisplay.backupCount > 0 && (
              <span className="opacity-75">+{sttDisplay.backupCount}</span>
            )}
            {sttDisplay.status === 'ready' && sttDisplay.isLocal && <LocalBadge />}
          </button>
          <button
            type="button"
            onClick={() => onOpenSettings('ai')}
            title={
              aiDisplay.status === 'disabled'
                ? '大模型已停用，点击前往开启'
                : aiDisplay.status === 'unconfigured'
                  ? '尚未配置大模型，点击前往设置'
                  : undefined
            }
            className="vk-pressable inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium whitespace-nowrap max-w-[270px]"
            style={{
              background:
                aiDisplay.status === 'ready'
                  ? 'var(--vk-indigo-soft)'
                  : aiDisplay.status === 'disabled'
                    ? 'var(--vk-orange-soft)'
                    : 'var(--vk-surface-subtle)',
              color:
                aiDisplay.status === 'ready'
                  ? 'var(--vk-indigo)'
                  : aiDisplay.status === 'disabled'
                    ? 'var(--vk-orange)'
                    : 'var(--vk-text-secondary)',
            }}
          >
            Model：
            {aiDisplay.status === 'ready'
              ? aiDisplay.name
              : aiDisplay.status === 'disabled'
                ? '已停用'
                : '未配置'}
            {aiDisplay.status === 'ready' && aiDisplay.backupCount > 0 && (
              <span className="opacity-75">+{aiDisplay.backupCount}</span>
            )}
            {aiDisplay.status === 'ready' && aiDisplay.isLocal && <LocalBadge />}
            {aiDisplay.status === 'ready' && caps.aiMultimodal && <MultimodalBadge />}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            className="inline-flex items-center gap-1.5 text-xs"
            title={
              recordingStatus !== 'idle'
                ? '录音中切换仅对后续语音生效'
                : '默认自动识别多语混说；与目标语言相同时自动跳过翻译'
            }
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
        <span>当前模式：{caps.modeLabel}</span>
        {isDesktop && <span>快捷键：{globalShortcut}</span>}
      </div>
    </>
  );
}
