import { logWarn } from './logger';

export interface FailoverResult<TItem, TResult> {
  result: TResult;
  used: TItem;
  attemptCount: number;
}

export interface FailoverChainParams<TItem, TResult> {
  items: TItem[];
  getLabel: (item: TItem) => string;
  run: (item: TItem, index: number) => Promise<TResult>;
  onFailover?: (fromLabel: string, toLabel: string, errorMessage: string) => void;
  /** 可选取消检查：返回 true 时立即中止后续候选尝试，杜绝已超时或已关闭会话在后台触发僵尸请求 */
  isCancelled?: () => boolean;
  /** 可选临时冷却熔断作用域（如 'ai-live-translate' / 'ai-live-refine' / 'stt-live'），仅对 ≥2 个候选节点生效 */
  cooldownScope?: string;
  /** 可选冷却节点唯一键（默认回退 getLabel），建议包含模型名以便切换模型后立即解除冷却 */
  getCooldownKey?: (item: TItem) => string;
}

const COOLDOWN_FAILURE_THRESHOLD = 3;
const COOLDOWN_FAILURE_WINDOW_MS = 90_000;
const COOLDOWN_DURATION_MS = 60_000;

interface ProviderCooldownState {
  consecutiveFailures: number;
  lastFailureAt: number;
  cooldownUntil: number;
}

const providerCooldowns = new Map<string, ProviderCooldownState>();

export function resetFailoverCooldowns(scopePrefix?: string): void {
  if (!scopePrefix) {
    providerCooldowns.clear();
    return;
  }
  const prefix = `${scopePrefix}::`;
  for (const key of providerCooldowns.keys()) {
    if (key.startsWith(prefix)) {
      providerCooldowns.delete(key);
    }
  }
}

function buildCooldownMapKey(scope: string, itemKey: string): string {
  return `${scope}::${itemKey}`;
}

function orderCandidatesWithCooldown<TItem>(
  items: TItem[],
  cooldownScope: string | undefined,
  resolveKey: (item: TItem) => string,
  now: number,
): TItem[] {
  if (!cooldownScope || items.length < 2) {
    return items;
  }
  const healthy: TItem[] = [];
  const cooling: Array<{ item: TItem; until: number }> = [];
  for (const item of items) {
    const st = providerCooldowns.get(buildCooldownMapKey(cooldownScope, resolveKey(item)));
    if (st && st.cooldownUntil > now) {
      cooling.push({ item, until: st.cooldownUntil });
    } else {
      healthy.push(item);
    }
  }
  if (cooling.length === 0) {
    return items;
  }
  cooling.sort((a, b) => a.until - b.until);
  return [...healthy, ...cooling.map((entry) => entry.item)];
}

/**
 * 按优先级顺序依次执行 Fallback 链路中的服务商；前序服务失败时自动切换至下一个可用备选。
 * 当指定 cooldownScope 且存在多个候选节点时，连续失败 3 次的异常主节点将临时降级冷却 60 秒，
 * 避免高并发实时场景下每句话都在已挂死的节点上重复等待超时，冷却到期后自动半开探测恢复。
 */
export async function executeFailoverChain<TItem, TResult>(
  params: FailoverChainParams<TItem, TResult>,
): Promise<FailoverResult<TItem, TResult>> {
  const { items, getLabel, run, onFailover, isCancelled, cooldownScope, getCooldownKey } = params;
  if (items.length === 0) {
    throw new Error('Fallback 链中没有可用服务商');
  }
  if (isCancelled?.()) {
    throw new Error('Fallback 请求已取消');
  }

  const resolveKey = getCooldownKey ?? getLabel;
  const orderedItems = orderCandidatesWithCooldown(items, cooldownScope, resolveKey, Date.now());

  let lastError: unknown;
  const failures: string[] = [];

  for (let i = 0; i < orderedItems.length; i++) {
    if (isCancelled?.()) {
      throw new Error('Fallback 请求已取消');
    }
    const item = orderedItems[i];
    const label = getLabel(item);
    const mapKey = cooldownScope ? buildCooldownMapKey(cooldownScope, resolveKey(item)) : null;

    try {
      const result = await run(item, i);
      if (mapKey) {
        providerCooldowns.delete(mapKey);
      }
      return {
        result,
        used: item,
        attemptCount: i + 1,
      };
    } catch (err) {
      lastError = err;
      if (isCancelled?.()) {
        throw new Error('Fallback 请求已取消');
      }
      const msg = err instanceof Error ? err.message : String(err);
      failures.push(`${label}：${msg}`);

      if (mapKey && orderedItems.length >= 2) {
        const now = Date.now();
        const existing = providerCooldowns.get(mapKey);
        const alreadyCooling = Boolean(existing && existing.cooldownUntil > now);
        const wasHalfOpenProbe = Boolean(
          existing && existing.cooldownUntil > 0 && existing.cooldownUntil <= now,
        );
        const withinWindow = Boolean(
          existing && now - existing.lastFailureAt <= COOLDOWN_FAILURE_WINDOW_MS,
        );
        const nextCount = wasHalfOpenProbe
          ? COOLDOWN_FAILURE_THRESHOLD
          : withinWindow
            ? (existing?.consecutiveFailures ?? 0) + 1
            : 1;
        const shouldCoolDown =
          alreadyCooling || wasHalfOpenProbe || nextCount >= COOLDOWN_FAILURE_THRESHOLD;
        const nextCooldownUntil = alreadyCooling
          ? existing!.cooldownUntil
          : shouldCoolDown
            ? now + COOLDOWN_DURATION_MS
            : 0;

        providerCooldowns.set(mapKey, {
          consecutiveFailures: nextCount,
          lastFailureAt: now,
          cooldownUntil: nextCooldownUntil,
        });

        if (shouldCoolDown && !alreadyCooling) {
          logWarn('failover', `Provider temporarily cooled down after repeated failures: ${label}`, {
            event: 'failover.cooldown_entered',
            data: {
              scope: cooldownScope,
              provider: label,
              consecutiveFailures: nextCount,
              cooldownSec: Math.round(COOLDOWN_DURATION_MS / 1000),
              error: msg,
            },
          });
        }
      }

      if (i + 1 < orderedItems.length) {
        const nextLabel = getLabel(orderedItems[i + 1]);
        logWarn('failover', `Provider failover: ${label} -> ${nextLabel}`, {
          event: 'failover.switch',
          data: { from: label, to: nextLabel, attempt: i + 1, error: msg },
        });
        onFailover?.(label, nextLabel, msg);
      } else {
        logWarn('failover', `Provider failed without remaining fallback: ${label}`, {
          event: 'failover.exhausted',
          data: { provider: label, attempts: orderedItems.length, error: msg },
        });
      }
    }
  }

  if (failures.length === 1 && lastError instanceof Error) {
    throw lastError;
  }
  throw new Error(`所有候选服务均调用失败（${failures.join('；')}）`);
}
