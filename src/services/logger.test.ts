import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  flushLogs,
  logError,
  logInfo,
  redactLogString,
  redactLogValue,
  setLogSinkForTest,
} from './logger';
import type { PlatformLogEntry } from './platform/platform-bridge';

describe('frontend logger', () => {
  afterEach(() => {
    setLogSinkForTest(null);
    vi.useRealTimers();
  });

  it('redacts sensitive keys, bearer tokens, secret prefixes, and query params', () => {
    const raw =
      'Bearer secret_jwt_token_value sk-1234567890abcdef gsk_abcdefghijklmnop xai-1234567890abcdef tvly-1234567890abcdef xi_1234567890abcdef https://example.com/v1?api_key=abc123&mode=fast';
    const clean = redactLogString(raw);
    expect(clean).not.toContain('secret_jwt_token_value');
    expect(clean).not.toContain('1234567890abcdef');
    expect(clean).not.toContain('abcdefghijklmnop');
    expect(clean).not.toContain('abc123');
    expect(clean).toContain('Bearer [REDACTED]');
    expect(clean).toContain('sk-[REDACTED]');
    expect(clean).toContain('gsk_[REDACTED]');
    expect(clean).toContain('xai-[REDACTED]');
    expect(clean).toContain('tvly-[REDACTED]');
    expect(clean).toContain('xi_[REDACTED]');
    expect(clean).toContain('api_key=[REDACTED]&mode=fast');

    const obj = redactLogValue({
      provider: 'openai',
      apiKey: 'sk-supersecret123456',
      nested: { authorization: 'Bearer abcdefgh', status: 429 },
    }) as Record<string, unknown>;
    expect(obj.provider).toBe('openai');
    expect(obj.apiKey).toBe('[REDACTED]');
    expect((obj.nested as Record<string, unknown>).authorization).toBe('[REDACTED]');
    expect((obj.nested as Record<string, unknown>).status).toBe(429);
  });

  it('batches INFO logs and flushes ERROR logs immediately', async () => {
    vi.useFakeTimers();
    const received: PlatformLogEntry[][] = [];
    setLogSinkForTest((batch) => {
      received.push(batch);
    });

    logInfo('recording', 'Started recording', { event: 'recording.start', sessionId: 'rec_1' });
    logInfo('stt', 'Connected stream', { event: 'stt.connected', sessionId: 'rec_1' });
    expect(received.length).toBe(0);

    await vi.advanceTimersByTimeAsync(260);
    expect(received.length).toBe(1);
    expect(received[0]).toHaveLength(2);
    expect(received[0][0].sessionId).toBe('rec_1');

    logError('stt', 'Stream dropped', { event: 'stt.error', data: { apiKey: 'sk-1234567890123' } });
    await flushLogs();
    expect(received.length).toBe(2);
    expect(received[1][0].level).toBe('ERROR');
    expect(received[1][0].data?.apiKey).toBe('[REDACTED]');
  });
});
