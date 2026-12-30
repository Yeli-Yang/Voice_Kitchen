import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeFailoverChain, resetFailoverCooldowns } from '../src/services/failover';
import { TINY_PROBE_PNG_DATA_URL } from '../src/services/ai/model-discovery';
import { runAiTextCompletion, runAiTextCompletionStream } from '../src/services/ai/ai-client';
import type { PlatformBridge } from '../src/services/platform/platform-bridge';
import type { AiProviderConfig } from '../src/types/domain';

describe('failover cooldown, cancellation guard & vision probe PNG integrity', () => {
  beforeEach(() => {
    resetFailoverCooldowns();
    vi.useRealTimers();
  });

  afterEach(() => {
    resetFailoverCooldowns();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('aborts failover immediately when isCancelled becomes true and never spawns zombie backup calls', async () => {
    let cancelled = false;
    const tried: string[] = [];
    const onFailover = vi.fn();

    await expect(
      executeFailoverChain({
        items: ['Wanwu', 'DeepSeek'],
        getLabel: (item) => item,
        isCancelled: () => cancelled,
        onFailover,
        run: async (item) => {
          tried.push(item);
          cancelled = true;
          throw new Error('operation timed out');
        },
      }),
    ).rejects.toThrow('Fallback 请求已取消');

    expect(tried).toEqual(['Wanwu']);
    expect(onFailover).not.toHaveBeenCalled();
  });

  it('temporarily demotes a repeatedly failing primary provider for 60s and auto-recovers via half-open probe', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T15:32:00.000Z'));

    let primaryHealthy = false;
    const calls: string[] = [];
    const runFailover = () =>
      executeFailoverChain({
        items: [
          { key: 'wanwu', label: 'Wanwu' },
          { key: 'deepseek', label: 'DeepSeek' },
        ],
        getLabel: (item) => item.label,
        cooldownScope: 'ai-live-translate',
        getCooldownKey: (item) => item.key,
        run: async (item) => {
          calls.push(item.key);
          if (item.key === 'wanwu' && !primaryHealthy) {
            throw new Error('Wanwu 流式请求超时（18s）');
          }
          return `ok:${item.key}`;
        },
      });

    // 前 3 次失败触发冷却熔断（每次均切换到 DeepSeek 成功）
    for (let i = 0; i < 3; i++) {
      const res = await runFailover();
      expect(res.result).toBe('ok:deepseek');
      expect(res.attemptCount).toBe(2);
    }
    expect(calls).toEqual(['wanwu', 'deepseek', 'wanwu', 'deepseek', 'wanwu', 'deepseek']);

    // 冷却期内第 4、5 次请求直接命中健康的 DeepSeek（attemptCount === 1，不再白等 18s）
    calls.length = 0;
    const r4 = await runFailover();
    const r5 = await runFailover();
    expect(r4.result).toBe('ok:deepseek');
    expect(r4.attemptCount).toBe(1);
    expect(r5.result).toBe('ok:deepseek');
    expect(r5.attemptCount).toBe(1);
    expect(calls).toEqual(['deepseek', 'deepseek']);

    // 60 秒后进入半开探测：若主节点仍异常，单次失败即刻重新进入 60 秒冷却（不再连续卡 3 次）
    vi.advanceTimersByTime(60_001);
    calls.length = 0;
    const r6 = await runFailover();
    expect(r6.result).toBe('ok:deepseek');
    expect(r6.attemptCount).toBe(2);
    expect(calls).toEqual(['wanwu', 'deepseek']);

    calls.length = 0;
    const r7 = await runFailover();
    expect(r7.result).toBe('ok:deepseek');
    expect(r7.attemptCount).toBe(1);
    expect(calls).toEqual(['deepseek']);

    // 再次冷却到期且主节点恢复：半开探测成功即彻底解除冷却
    primaryHealthy = true;
    vi.advanceTimersByTime(60_001);
    calls.length = 0;
    const r8 = await runFailover();
    const r9 = await runFailover();
    expect(r8.result).toBe('ok:wanwu');
    expect(r8.attemptCount).toBe(1);
    expect(r9.result).toBe('ok:wanwu');
    expect(r9.attemptCount).toBe(1);
    expect(calls).toEqual(['wanwu', 'wanwu']);
  });

  it('still attempts cooling providers as last resort when backup also fails', async () => {
    vi.useFakeTimers();
    const items = ['A', 'B'];
    // 让 A 进入冷却
    for (let i = 0; i < 3; i++) {
      await executeFailoverChain({
        items,
        getLabel: (x) => x,
        cooldownScope: 'test-last-resort',
        run: async (x) => {
          if (x === 'A') throw new Error('timeout');
          return 'B-ok';
        },
      });
    }

    // 现在 B 也挂了，A 恢复了：仍会兜底尝试冷却中的 A，而不是误报全灭
    const tried: string[] = [];
    const res = await executeFailoverChain({
      items,
      getLabel: (x) => x,
      cooldownScope: 'test-last-resort',
      run: async (x) => {
        tried.push(x);
        if (x === 'B') throw new Error('B down');
        return 'A-recovered';
      },
    });
    expect(res.result).toBe('A-recovered');
    expect(tried).toEqual(['B', 'A']);
  });

  it('forwards per-request timeoutMs to bridge.proxyHttp and reports readable stream timeout without proxy fallback', async () => {
    const proxyHttp = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      bodyText: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
    });
    const bridge = { isDesktop: true, proxyHttp } as unknown as PlatformBridge;
    const config: AiProviderConfig = {
      apiKey: 'sk-test',
      endpoint: 'https://wan.vnet.com/v1/chat/completions',
      model: 'gpt-4o',
      customFormat: 'openai',
    };

    const text = await runAiTextCompletion(
      { providerId: 'wanwu', config, bridge, timeoutMs: 15_000 },
      'sys',
      'user',
    );
    expect(text).toBe('ok');
    expect(proxyHttp).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://wan.vnet.com/v1/chat/completions',
        timeoutMs: 15_000,
      }),
    );

    // 验证流式超时抛出清晰中文超时信息，且绝不回退到 proxyHttp
    vi.useFakeTimers();
    proxyHttp.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const abortErr = new Error('signal is aborted without reason');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        });
      }),
    );

    const streamPromise = runAiTextCompletionStream(
      { providerId: 'wanwu', config, bridge, timeoutMs: 5_000 },
      'sys',
      'user',
    );
    const rejectionAssertion = expect(streamPromise).rejects.toThrow('Wanwu 流式请求超时（5s）');
    await vi.advanceTimersByTimeAsync(5_005);
    await rejectionAssertion;
    expect(proxyHttp).not.toHaveBeenCalled();
  });

  it('embeds a spec-valid >=28x28 RGB TINY_PROBE_PNG_DATA_URL with intact IHDR/IDAT/IEND CRC32 checksums', () => {
    expect(TINY_PROBE_PNG_DATA_URL.startsWith('data:image/png;base64,')).toBe(true);
    const b64 = TINY_PROBE_PNG_DATA_URL.slice('data:image/png;base64,'.length);
    const buf = Buffer.from(b64, 'base64');

    // PNG 魔数校验
    expect(buf.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    let offset = 8;
    const chunks: Array<{ type: string; data: Buffer }> = [];
    while (offset < buf.length) {
      const length = buf.readUInt32BE(offset);
      const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
      const data = buf.subarray(offset + 8, offset + 8 + length);
      const storedCrc = buf.readUInt32BE(offset + 8 + length);
      const computedCrc = zlib.crc32(buf.subarray(offset + 4, offset + 8 + length)) >>> 0;
      expect(storedCrc, `${type} chunk CRC32 mismatch`).toBe(computedCrc);
      chunks.push({ type, data });
      offset += 12 + length;
    }

    expect(offset).toBe(buf.length);
    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);

    const ihdr = chunks[0].data;
    const width = ihdr.readUInt32BE(0);
    const height = ihdr.readUInt32BE(4);
    const bitDepth = ihdr[8];
    const colorType = ihdr[9];
    expect(width).toBeGreaterThanOrEqual(28);
    expect(height).toBeGreaterThanOrEqual(28);
    expect(bitDepth).toBe(8);
    expect(colorType).toBe(2); // 24-bit RGB

    const inflated = zlib.inflateSync(chunks[1].data);
    expect(inflated.length).toBe(height * (1 + width * 3));
  });
});
