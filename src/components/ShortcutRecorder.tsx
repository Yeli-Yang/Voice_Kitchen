import { useEffect, useRef, useState } from 'react';
import { Keyboard, RotateCcw, X } from 'lucide-react';

export interface ShortcutConflictEntry {
  shortcut: string;
  label: string;
}

interface ShortcutRecorderProps {
  label: string;
  value: string;
  defaultValue?: string;
  placeholder?: string;
  allowClear?: boolean;
  /** 同应用内其他已占用快捷键，用于即时防冲突校验 */
  conflictShortcuts?: ShortcutConflictEntry[];
  /** 提交新快捷键（可抛错，如系统/其他软件已占用） */
  onCommit: (nextShortcut: string) => Promise<void>;
}

const RESERVED_SHORTCUTS = new Map<string, string>([
  ['CommandOrControl+C', '系统复制快捷键'],
  ['CommandOrControl+V', '系统粘贴快捷键'],
  ['CommandOrControl+X', '系统剪切快捷键'],
  ['CommandOrControl+Z', '系统撤销快捷键'],
  ['CommandOrControl+A', '系统全选快捷键'],
  ['CommandOrControl+S', '系统保存快捷键'],
  ['CommandOrControl+W', '关闭当前窗口快捷键'],
  ['CommandOrControl+Q', '退出应用快捷键'],
  ['Alt+F4', 'Windows 关闭窗口快捷键'],
  ['Alt+Tab', 'Windows 切换窗口快捷键'],
]);

const MODIFIER_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'MetaLeft',
  'MetaRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
]);

function normalizeKeyFromCode(code: string): string | null {
  if (/^Key([A-Z])$/.test(code)) return code.slice(3);
  if (/^Digit([0-9])$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  switch (code) {
    case 'Space':
      return 'Space';
    case 'Tab':
      return 'Tab';
    case 'ArrowUp':
      return 'Up';
    case 'ArrowDown':
      return 'Down';
    case 'ArrowLeft':
      return 'Left';
    case 'ArrowRight':
      return 'Right';
    case 'Minus':
      return '-';
    case 'Equal':
      return '=';
    case 'BracketLeft':
      return '[';
    case 'BracketRight':
      return ']';
    case 'Comma':
      return ',';
    case 'Period':
      return '.';
    case 'Slash':
      return '/';
    case 'Semicolon':
      return ';';
    case 'Quote':
      return "'";
    case 'Backquote':
      return '`';
    default:
      return null;
  }
}

export function normalizeShortcutString(raw: string): string {
  return raw
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (lower === 'ctrl' || lower === 'control' || lower === 'cmd' || lower === 'command' || lower === 'commandorcontrol' || lower === 'cmdorctrl') {
        return 'CommandOrControl';
      }
      if (lower === 'alt' || lower === 'option') return 'Alt';
      if (lower === 'shift') return 'Shift';
      if (part.length === 1) return part.toUpperCase();
      return part;
    })
    .join('+');
}

function isMacPlatform(): boolean {
  return typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent);
}

function formatKeycapLabel(token: string): string {
  const isMac = isMacPlatform();
  if (token === 'CommandOrControl') return isMac ? '⌘' : 'Ctrl';
  if (token === 'Alt') return isMac ? '⌥' : 'Alt';
  if (token === 'Shift') return isMac ? '⇧' : 'Shift';
  return token;
}

export function ShortcutRecorder({
  label,
  value,
  defaultValue,
  placeholder = '点击录入组合键',
  allowClear = true,
  conflictShortcuts = [],
  onCommit,
}: ShortcutRecorderProps) {
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [inlineHint, setInlineHint] = useState<string | null>(null);

  const commitShortcut = async (next: string) => {
    if (busyRef.current) return;
    setInlineError(null);
    setInlineHint(null);
    const normalized = next ? normalizeShortcutString(next) : '';

    if (normalized) {
      const reservedName = RESERVED_SHORTCUTS.get(normalized);
      if (reservedName) {
        setInlineError(`与「${reservedName}」冲突，请换一个组合键`);
        return;
      }
      const conflict = conflictShortcuts.find(
        (item) => item.shortcut && normalizeShortcutString(item.shortcut) === normalized,
      );
      if (conflict) {
        setInlineError(`与「${conflict.label}」快捷键冲突，请换一个组合键`);
        return;
      }
    }

    if (normalized === normalizeShortcutString(value)) {
      setRecording(false);
      return;
    }

    busyRef.current = true;
    setBusy(true);
    try {
      await onCommit(normalized);
      setRecording(false);
      setInlineHint(normalized ? '快捷键已生效' : '已关闭该全局快捷键');
    } catch (err) {
      setInlineError(err instanceof Error ? err.message : '快捷键已被系统或其他软件占用，请换一个组合');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!recording) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.repeat || busyRef.current) {
        return;
      }

      if (e.code === 'Escape') {
        setRecording(false);
        setInlineError(null);
        return;
      }
      if ((e.code === 'Backspace' || e.code === 'Delete') && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (allowClear) {
          void commitShortcut('');
        }
        return;
      }
      if (MODIFIER_CODES.has(e.code)) {
        return;
      }

      const mainKey = normalizeKeyFromCode(e.code);
      if (!mainKey) {
        setInlineError('暂不支持该按键，请使用字母、数字或 F1–F12');
        return;
      }

      const isMac = isMacPlatform();
      if (!isMac && e.metaKey) {
        setInlineError('Windows 暂不支持将 Win 键作为全局快捷键修饰键，请改用 Ctrl / Alt / Shift');
        return;
      }

      const mods: string[] = [];
      if (isMac ? e.metaKey || e.ctrlKey : e.ctrlKey) mods.push('CommandOrControl');
      if (e.altKey) mods.push('Alt');
      if (e.shiftKey) mods.push('Shift');

      const isFunctionKey = /^F([1-9]|1[0-2])$/.test(mainKey);
      if (mods.length === 0 && !isFunctionKey) {
        setInlineError('请至少搭配一个修饰键（如 Ctrl、Alt 或 Shift）');
        return;
      }

      const combo = [...mods, mainKey].join('+');
      void commitShortcut(combo);
    };

    const onMouseDownOutside = () => {
      // 点击其他区域自动退出录入态
      setRecording(false);
    };

    const onBlur = () => {
      // 切窗（如 Alt+Tab）自动退出录入态，避免卡在录键吞键
      setRecording(false);
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onBlur);
    const timer = window.setTimeout(() => {
      window.addEventListener('mousedown', onMouseDownOutside, true);
    }, 0);

    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('mousedown', onMouseDownOutside, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording, value, allowClear, conflictShortcuts]);

  const tokens = value ? normalizeShortcutString(value).split('+').filter(Boolean) : [];
  const showReset =
    Boolean(defaultValue) &&
    normalizeShortcutString(value) !== normalizeShortcutString(defaultValue ?? '');

  return (
    <div
      className="p-3.5 rounded-xl border space-y-2"
      style={{ borderColor: recording ? 'var(--vk-accent)' : 'var(--vk-border)' }}
      onMouseDown={(e) => {
        if (recording) e.stopPropagation();
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">{label}</span>
        <div className="flex items-center gap-1.5">
          {showReset && !recording && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void commitShortcut(defaultValue!)}
              className="vk-pressable inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded-md hover:opacity-80 disabled:opacity-40"
              style={{ color: 'var(--vk-text-tertiary)' }}
              title={`恢复默认 ${defaultValue}`}
            >
              <RotateCcw className="w-3 h-3" />
              默认
            </button>
          )}
          {allowClear && value && !recording && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void commitShortcut('')}
              className="vk-pressable inline-flex items-center gap-0.5 text-[11px] px-1.5 py-0.5 rounded-md hover:opacity-80 disabled:opacity-40"
              style={{ color: 'var(--vk-text-tertiary)' }}
              title="清除并关闭该快捷键"
            >
              <X className="w-3 h-3" />
              清除
            </button>
          )}
        </div>
      </div>

      <button
        type="button"
        disabled={busy}
        onClick={() => {
          setInlineError(null);
          setInlineHint(null);
          setRecording((prev) => !prev);
        }}
        className="w-full px-3 py-2 rounded-lg border text-left flex items-center justify-between gap-2 transition-colors disabled:opacity-50"
        style={{
          borderColor: recording ? 'var(--vk-accent)' : 'var(--vk-border)',
          background: recording ? 'var(--vk-accent-soft)' : 'var(--vk-surface-subtle)',
        }}
      >
        <div className="flex items-center gap-1.5 flex-wrap min-h-[22px]">
          {recording ? (
            <span className="text-xs font-medium animate-pulse motion-reduce:animate-none" style={{ color: 'var(--vk-accent)' }}>
              请直接按下组合键…（Esc 取消{allowClear ? ' / Backspace 清除' : ''}）
            </span>
          ) : tokens.length > 0 ? (
            tokens.map((tok, i) => (
              <span key={`${tok}-${i}`} className="inline-flex items-center gap-1">
                {i > 0 && (
                  <span className="text-[10px]" style={{ color: 'var(--vk-text-tertiary)' }}>
                    +
                  </span>
                )}
                <kbd
                  className="px-1.5 py-0.5 rounded-md border font-mono text-[11px] font-semibold"
                  style={{
                    background: 'var(--vk-surface-solid)',
                    borderColor: 'var(--vk-border)',
                    color: 'var(--vk-text-primary)',
                  }}
                >
                  {formatKeycapLabel(tok)}
                </kbd>
              </span>
            ))
          ) : (
            <span className="text-xs" style={{ color: 'var(--vk-text-tertiary)' }}>
              {placeholder}
            </span>
          )}
        </div>
        <span
          className="inline-flex items-center gap-1 text-[11px] font-medium shrink-0"
          style={{ color: recording ? 'var(--vk-accent)' : 'var(--vk-text-tertiary)' }}
        >
          <Keyboard className="w-3.5 h-3.5" />
          {recording ? '录入中' : '点击录入'}
        </span>
      </button>

      {inlineError && (
        <div className="text-[11px] leading-snug" style={{ color: 'var(--vk-red)' }}>
          {inlineError}
        </div>
      )}
      {!inlineError && inlineHint && (
        <div className="text-[11px] leading-snug" style={{ color: 'var(--vk-green)' }}>
          {inlineHint}
        </div>
      )}
    </div>
  );
}
