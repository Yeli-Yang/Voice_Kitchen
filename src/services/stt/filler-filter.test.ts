import { describe, expect, it } from 'vitest';
import { filterSttFillerWords } from './filler-filter';

describe('multilingual STT filler word filter', () => {
  it('filters Chinese hesitation fillers while preserving real words containing the same characters', () => {
    expect(filterSttFillerWords('嗯。', { language: 'zh-CN' })).toBe('');
    expect(filterSttFillerWords('额…', { language: 'zh-CN' })).toBe('');
    expect(filterSttFillerWords('呃，嗯，额。', { language: 'zh-CN' })).toBe('');
    expect(filterSttFillerWords('嗯，我们明天开会。', { language: 'zh-CN' })).toBe('我们明天开会。');
    expect(filterSttFillerWords('额，我觉得这个方案可以。', { language: 'zh-CN' })).toBe(
      '我觉得这个方案可以。',
    );
    expect(filterSttFillerWords('嗯今天我们复盘一下。', { language: 'zh-CN' })).toBe(
      '今天我们复盘一下。',
    );
    expect(filterSttFillerWords('我们今天，呃，讨论一下预算。', { language: 'zh-CN' })).toBe(
      '我们今天，讨论一下预算。',
    );
    expect(filterSttFillerWords('嗯，好的。', { language: 'zh-CN' })).toBe('好的。');
    expect(filterSttFillerWords('那个，那个，先看这个方案。', { language: 'zh-CN' })).toBe(
      '先看这个方案。',
    );
    expect(filterSttFillerWords('我们讨论完了，嗯。', { language: 'zh-CN' })).toBe(
      '我们讨论完了。',
    );

    // 实词保护：金额 / 额外 / 额度 / 句末语气助词 / 指示代词「那个」
    expect(filterSttFillerWords('总金额需要额外审批额度。', { language: 'zh-CN' })).toBe(
      '总金额需要额外审批额度。',
    );
    expect(filterSttFillerWords('对啊，那个方案很好啊。', { language: 'zh-CN' })).toBe(
      '对啊，那个方案很好啊。',
    );
  });

  it('filters English vocal fillers cleanly without touching real words or uppercase ER', () => {
    expect(filterSttFillerWords('Uh...', { language: 'en-US' })).toBe('');
    expect(filterSttFillerWords('Um, hmm.', { language: 'en-US' })).toBe('');
    expect(filterSttFillerWords('Um, we should ship this today.', { language: 'en-US' })).toBe(
      'We should ship this today.',
    );
    expect(filterSttFillerWords('We should, uh, definitely ship it.', { language: 'en-US' })).toBe(
      'We should definitely ship it.',
    );
    expect(filterSttFillerWords('Mm-hmm, got it.', { language: 'en-US' })).toBe('Got it.');
    expect(filterSttFillerWords('Er, let me double check.', { language: 'en-US' })).toBe(
      'Let me double check.',
    );
    expect(filterSttFillerWords('We should ship it, uh.', { language: 'en-US' })).toBe(
      'We should ship it.',
    );

    // Real words & uppercase ER preserved
    expect(filterSttFillerWords('He went to the ER yesterday.', { language: 'en-US' })).toBe(
      'He went to the ER yesterday.',
    );
    expect(
      filterSttFillerWords('I like this album and umbrella.', { language: 'en-US' }),
    ).toBe('I like this album and umbrella.');
  });

  it('filters Japanese fillers while preserving demonstratives like あの人', () => {
    expect(filterSttFillerWords('えーと…', { language: 'ja-JP' })).toBe('');
    expect(filterSttFillerWords('えーと、明日の会議は3時からです。', { language: 'ja-JP' })).toBe(
      '明日の会議は3時からです。',
    );
    expect(filterSttFillerWords('あのー、ちょっと確認したいです。', { language: 'ja-JP' })).toBe(
      'ちょっと確認したいです。',
    );
    expect(filterSttFillerWords('うーん、そうですね。', { language: 'ja-JP' })).toBe('そうですね。');
    expect(filterSttFillerWords('そうですね、えーと。', { language: 'ja-JP' })).toBe('そうですね。');
    expect(filterSttFillerWords('あの人は田中さんです。', { language: 'ja-JP' })).toBe(
      'あの人は田中さんです。',
    );
  });

  it('filters Italian fillers without breaking real words like bene', () => {
    expect(filterSttFillerWords('Ehm...', { language: 'it-IT' })).toBe('');
    expect(filterSttFillerWords('Ehm, possiamo iniziare adesso.', { language: 'it-IT' })).toBe(
      'Possiamo iniziare adesso.',
    );
    expect(filterSttFillerWords('Sì, uhm, penso che vada bene.', { language: 'it-IT' })).toBe(
      'Sì, penso che vada bene.',
    );
    expect(filterSttFillerWords('Possiamo iniziare, ehm.', { language: 'it-IT' })).toBe(
      'Possiamo iniziare.',
    );
    expect(filterSttFillerWords('Questo è bene.', { language: 'it-IT' })).toBe('Questo è bene.');
  });

  it('handles auto language detection and Chinese-English code-switching', () => {
    expect(filterSttFillerWords('嗯，这个 API um 明天上线。', { language: 'auto' })).toBe(
      '这个 API 明天上线。',
    );
    expect(filterSttFillerWords('Um, we are ready.', { language: 'auto' })).toBe('We are ready.');
    expect(filterSttFillerWords('えーと、大丈夫です。', { language: 'auto' })).toBe('大丈夫です。');
    expect(filterSttFillerWords('Ehm, grazie mille.', { language: 'auto' })).toBe('Grazie mille.');
  });
});
