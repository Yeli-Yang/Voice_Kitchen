import { logWarn } from './logger';

export interface FailoverResult<TItem, TResult> {
  result: TResult;
  used: TItem;
  attemptCount: number;
}

/**
 * 按优先级顺序依次执行 Fallback 链路中的服务商；前序服务失败时自动切换至下一个可用备选。
 */
export async function executeFailoverChain<TItem, TResult>(params: {
  items: TItem[];
  getLabel: (item: TItem) => string;
  run: (item: TItem, index: number) => Promise<TResult>;
  onFailover?: (fromLabel: string, toLabel: string, errorMessage: string) => void;
}): Promise<FailoverResult<TItem, TResult>> {
  const { items, getLabel, run, onFailover } = params;
  if (items.length === 0) {
    throw new Error('Fallback 链路中没有可用服务商');
  }

  let lastError: unknown;
  const failures: string[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const label = getLabel(item);
    try {
      const result = await run(item, i);
      return {
        result,
        used: item,
        attemptCount: i + 1,
      };
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      failures.push(`${label}: ${msg}`);
      if (i + 1 < items.length) {
        const nextLabel = getLabel(items[i + 1]);
        logWarn('failover', `Provider failover: ${label} -> ${nextLabel}`, {
          event: 'failover.switch',
          data: { from: label, to: nextLabel, attempt: i + 1, error: msg },
        });
        onFailover?.(label, nextLabel, msg);
      } else {
        logWarn('failover', `Provider failed without remaining fallback: ${label}`, {
          event: 'failover.exhausted',
          data: { provider: label, attempts: items.length, error: msg },
        });
      }
    }
  }

  if (failures.length === 1 && lastError instanceof Error) {
    throw lastError;
  }
  throw new Error(`所有候选服务均调用失败（${failures.join('；')}）`);
}
