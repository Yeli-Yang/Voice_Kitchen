import { getPlatformBridge } from './platform';
import type { PlatformLogEntry } from './platform/platform-bridge';

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

export interface LogOptions {
  event?: string;
  sessionId?: string;
  data?: Record<string, unknown>;
}

const FLUSH_INTERVAL_MS = 250;
const MAX_BATCH_SIZE = 20;
const MAX_QUEUE_SIZE = 400;
const MAX_STRING_LEN = 2000;

const SENSITIVE_KEY_RE =
  /(api[_-]?key|secret|token|password|passwd|authorization|cookie|credential|subscription[_-]?key)/i;
const BEARER_RE = /\b(Bearer\s+)([^\s"',})]{5,})/gi;
const SECRET_PREFIX_RE =
  /\b(sk-|AIza|ghp_|github_pat_|xoxb-|gsk_|xai-|tvly-|xi_)[A-Za-z0-9_.-]{10,}/g;
const BRAVE_KEY_RE = /\b(BSA)[A-Za-z0-9_-]{16,}/g;
const TC3_CREDENTIAL_RE = /\b(Credential=)[^/,\s"'`)}]+/gi;
const QUERY_SECRET_RE =
  /([?&;])(api_key|apikey|key|token|access_token|secret|password|auth|authorization|sig|signature)=([^&\s"'`)}]+)/gi;

export function redactLogString(raw: string): string {
  // 先全量脱敏再截断，防止密钥落在截断边界造成半截明文泄露
  const redacted = raw
    .replace(BEARER_RE, '$1[REDACTED]')
    .replace(SECRET_PREFIX_RE, '$1[REDACTED]')
    .replace(BRAVE_KEY_RE, '$1[REDACTED]')
    .replace(TC3_CREDENTIAL_RE, '$1[REDACTED]')
    .replace(QUERY_SECRET_RE, '$1$2=[REDACTED]');
  return redacted.length > MAX_STRING_LEN
    ? `${redacted.slice(0, MAX_STRING_LEN)}...(truncated ${redacted.length - MAX_STRING_LEN} chars)`
    : redacted;
}

export function serializeErrorForLog(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return {
      name: err.name,
      message: redactLogString(err.message || String(err)),
      ...(err.stack
        ? {
            stack: redactLogString(
              err.stack
                .split('\n')
                .slice(0, 8)
                .join(' | '),
            ),
          }
        : {}),
    };
  }
  return { message: redactLogString(String(err)) };
}

export function redactLogValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 5) return '[MAX_DEPTH]';
  if (typeof value === 'string') return redactLogString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) return serializeErrorForLog(value);
  if (Array.isArray(value)) {
    return value.slice(0, 40).map((item) => redactLogValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactLogValue(v, depth + 1);
      }
    }
    return out;
  }
  return redactLogString(String(value));
}

type LogSink = (entries: PlatformLogEntry[]) => Promise<void> | void;

let queue: PlatformLogEntry[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushing = false;
let customSink: LogSink | null = null;
let globalHooksInstalled = false;

export function setLogSinkForTest(sink: LogSink | null): void {
  customSink = sink;
  queue = [];
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  flushing = false;
}

export async function flushLogs(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (flushing || queue.length === 0) return;

  flushing = true;
  try {
    while (queue.length > 0) {
      const batch = queue.splice(0, MAX_BATCH_SIZE);
      if (customSink) {
        await customSink(batch);
      } else {
        const bridge = getPlatformBridge();
        if (bridge.writeLogs) {
          await bridge.writeLogs(batch);
        }
      }
    }
  } catch {
    // 日志通道自身绝不能抛出异常影响业务主流程
  } finally {
    flushing = false;
  }
}

function scheduleFlush(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushLogs();
  }, FLUSH_INTERVAL_MS);
}

export function writeLog(
  level: LogLevel,
  module: string,
  msg: string,
  options?: LogOptions,
): void {
  if (!customSink && !getPlatformBridge().writeLogs) {
    return;
  }
  const entry: PlatformLogEntry = {
    ts: new Date().toISOString(),
    level,
    module: module.trim() || 'app',
    event: options?.event,
    msg: redactLogString(msg),
    sessionId: options?.sessionId,
    data: options?.data
      ? (redactLogValue(options.data) as Record<string, unknown>)
      : undefined,
  };

  if (queue.length >= MAX_QUEUE_SIZE) {
    queue.shift();
  }
  queue.push(entry);

  if (level === 'ERROR' || queue.length >= MAX_BATCH_SIZE) {
    void flushLogs();
  } else {
    scheduleFlush();
  }
}

export function logDebug(module: string, msg: string, options?: LogOptions): void {
  writeLog('DEBUG', module, msg, options);
}

export function logInfo(module: string, msg: string, options?: LogOptions): void {
  writeLog('INFO', module, msg, options);
}

export function logWarn(module: string, msg: string, options?: LogOptions): void {
  writeLog('WARN', module, msg, options);
}

export function logError(module: string, msg: string, options?: LogOptions): void {
  writeLog('ERROR', module, msg, options);
}

export function installGlobalErrorLogging(windowLabel: 'main' | 'overlay'): void {
  if (typeof window === 'undefined' || globalHooksInstalled) return;
  globalHooksInstalled = true;

  window.addEventListener('error', (event) => {
    logError('global', event.message || 'Unhandled window error', {
      event: 'window.error',
      data: {
        window: windowLabel,
        filename: event.filename,
        lineno: event.lineno,
        colno: event.colno,
        error: event.error ? serializeErrorForLog(event.error) : undefined,
      },
    });
  });

  window.addEventListener('unhandledrejection', (event) => {
    const errInfo = serializeErrorForLog(event.reason);
    logError('global', `Unhandled promise rejection: ${String(errInfo.message ?? '')}`, {
      event: 'window.unhandledrejection',
      data: {
        window: windowLabel,
        reason: errInfo,
      },
    });
  });

  window.addEventListener('pagehide', () => {
    void flushLogs();
  });

  logInfo('boot', 'Frontend window initialized', {
    event: 'frontend.boot',
    data: {
      window: windowLabel,
      platform: getPlatformBridge().platformName,
      isDesktop: getPlatformBridge().isDesktop,
    },
  });
}
