import type { SourceLanguageCode, SupportedLanguageCode } from '../types/domain';

export interface LanguageOption {
  code: SupportedLanguageCode;
  name: string;
  englishName: string;
  whisperCode: string;
  whisperPromptHint: string;
  azureCode: string;
  tencentEngine: string;
  iflytekLanguage: string;
  iflytekAccent: string;
}

export const SUPPORTED_LANGUAGES: LanguageOption[] = [
  {
    code: 'zh-CN',
    name: '中文',
    englishName: 'Chinese (Mandarin)',
    whisperCode: 'zh',
    whisperPromptHint: '以下是普通话简体中文对话。',
    azureCode: 'zh-CN',
    tencentEngine: '16k_zh',
    iflytekLanguage: 'zh_cn',
    iflytekAccent: 'mandarin',
  },
  {
    code: 'en-US',
    name: '英语',
    englishName: 'English',
    whisperCode: 'en',
    whisperPromptHint: '',
    azureCode: 'en-US',
    tencentEngine: '16k_en',
    iflytekLanguage: 'en_us',
    iflytekAccent: 'en_us',
  },
  {
    code: 'it-IT',
    name: '意大利语',
    englishName: 'Italian',
    whisperCode: 'it',
    whisperPromptHint: 'Trascrivi il parlato in italiano standard.',
    azureCode: 'it-IT',
    tencentEngine: '16k_it',
    iflytekLanguage: 'it_it',
    iflytekAccent: 'it_it',
  },
  {
    code: 'ja-JP',
    name: '日语',
    englishName: 'Japanese',
    whisperCode: 'ja',
    whisperPromptHint: '以下の日本語の会話を正確に書き起こしてください。',
    azureCode: 'ja-JP',
    tencentEngine: '16k_ja',
    iflytekLanguage: 'ja_jp',
    iflytekAccent: 'ja_jp',
  },
];

export const SOURCE_LANGUAGE_OPTIONS: Array<{ code: SourceLanguageCode; name: string }> = [
  { code: 'auto', name: '自动识别' },
  ...SUPPORTED_LANGUAGES.map((l) => ({ code: l.code, name: l.name })),
];

export const AZURE_AUTO_DETECT_CANDIDATES = SUPPORTED_LANGUAGES.map((l) => l.azureCode);

export function normalizeLanguageCode(
  code: string | undefined | null,
  fallback: SupportedLanguageCode = 'zh-CN',
): SupportedLanguageCode {
  if (!code) return fallback;
  const lower = code.trim().toLowerCase();
  if (lower === 'en-gb' || lower === 'en-in' || lower === 'en' || lower.startsWith('en-')) {
    return 'en-US';
  }
  if (lower === 'zh' || lower.startsWith('zh-')) {
    return 'zh-CN';
  }
  if (lower === 'ja' || lower.startsWith('ja-')) {
    return 'ja-JP';
  }
  if (lower === 'it' || lower.startsWith('it-')) {
    return 'it-IT';
  }
  const matched = SUPPORTED_LANGUAGES.find((item) => item.code === code);
  return matched ? matched.code : fallback;
}

export function normalizeSourceLanguageCode(
  code: string | undefined | null,
  fallback: SourceLanguageCode = 'auto',
): SourceLanguageCode {
  if (!code) return fallback;
  if (code.trim().toLowerCase() === 'auto') return 'auto';
  return normalizeLanguageCode(code, fallback === 'auto' ? 'zh-CN' : fallback);
}

export function getLanguageOption(code: SupportedLanguageCode | SourceLanguageCode | string): LanguageOption {
  const normalized = normalizeLanguageCode(code === 'auto' ? 'zh-CN' : code);
  return SUPPORTED_LANGUAGES.find((item) => item.code === normalized) ?? SUPPORTED_LANGUAGES[0];
}

export function getSourceLanguageLabel(code: SourceLanguageCode | string): string {
  if (code === 'auto') return '自动识别';
  return getLanguageOption(code).name;
}

const ITALIAN_DIACRITIC_RE = /[àèéìòùÀÈÉÌÒÙ]/;
const ITALIAN_WORDS = new Set([
  'che', 'non', 'per', 'sono', 'con', 'una', 'della', 'degli', 'delle', 'questo', 'questa',
  'anche', 'molto', 'grazie', 'ciao', 'buongiorno', 'buonasera', 'perché', 'perche', 'allora',
  'quindi', 'come', 'dove', 'quando', 'sempre', 'tutto', 'tutti', 'bene', 'nel', 'nella',
  'sul', 'sulla', 'tra', 'fra', 'fatto', 'fare', 'essere', 'avere', 'possiamo', 'dobbiamo',
  'siamo', 'hanno', 'questi', 'queste', 'cosa', 'così', 'cosi', 'oggi', 'domani', 'ieri',
  'subito', 'dopo', 'prima', 'senza', 'però', 'pero', 'ancora', 'molti', 'certo', 'perfetto',
]);
const ENGLISH_WORDS = new Set([
  'the', 'and', 'is', 'are', 'was', 'were', 'have', 'has', 'had', 'that', 'this', 'with',
  'for', 'you', 'we', 'they', 'from', 'not', 'but', 'can', 'will', 'would', 'should', 'could',
  'about', 'there', 'their', 'what', 'when', 'which', 'where', 'please', 'thank', 'thanks',
  'hello', 'okay', 'yeah', 'yes', 'let', 'just', 'like', 'know', 'think', 'need', 'want',
  'going', 'because', 'really', 'right', 'here', 'some', 'more', 'very', 'good', 'great',
]);

/**
 * 零延迟本地语种识别（面向中 / 英 / 意 / 日 4 语及中英混说）：
 * - 含日文假名优先判为 ja-JP
 * - 含汉字且占比达到中文/中英混说阈值判为 zh-CN
 * - 拉丁字母通过意大利语变音符与高频功能词区分 it-IT / en-US
 */
export function detectTextLanguage(text: string): SupportedLanguageCode | null {
  const cleaned = text.replace(/https?:\/\/\S+/g, '').trim();
  if (!cleaned) return null;

  let kanaCount = 0;
  let hanCount = 0;
  let latinCount = 0;

  for (const ch of cleaned) {
    const cp = ch.codePointAt(0) ?? 0;
    if ((cp >= 0x3040 && cp <= 0x309f) || (cp >= 0x30a0 && cp <= 0x30ff)) {
      kanaCount += 1;
    } else if ((cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf)) {
      hanCount += 1;
    } else if (
      (cp >= 0x41 && cp <= 0x5a) ||
      (cp >= 0x61 && cp <= 0x7a) ||
      (cp >= 0xc0 && cp <= 0x024f)
    ) {
      latinCount += 1;
    }
  }

  if (kanaCount >= 2 || (kanaCount >= 1 && kanaCount + hanCount >= 2)) {
    return 'ja-JP';
  }
  if (hanCount >= 2 && hanCount >= latinCount * 0.2) {
    return 'zh-CN';
  }
  if (hanCount >= 1 && latinCount === 0) {
    return 'zh-CN';
  }
  if (latinCount >= 3) {
    const words = cleaned
      .toLowerCase()
      .split(/[^a-zàèéìòù]+/i)
      .filter((w) => w.length >= 2);
    let itScore = ITALIAN_DIACRITIC_RE.test(cleaned) ? 2 : 0;
    let enScore = 0;
    for (const w of words) {
      if (ITALIAN_WORDS.has(w)) itScore += 1;
      if (ENGLISH_WORDS.has(w)) enScore += 1;
    }
    if (itScore > enScore && itScore >= 1) {
      return 'it-IT';
    }
    return 'en-US';
  }

  return null;
}

/**
 * 判断该句是否应跳过实时翻译：
 * 1. 纯数字/符号（无有效语言字符）-> 跳过
 * 2. 手动锁定源语言且与目标语言一致 -> 跳过
 * 3. 自动识别出的语种（优先 STT 返回，其次本地文本检测）与目标语言一致 -> 跳过
 */
export function shouldSkipTranslation(params: {
  text: string;
  targetLanguage: SupportedLanguageCode;
  detectedLanguage?: SupportedLanguageCode | null;
  sourceLanguage?: SourceLanguageCode;
}): boolean {
  const { text, targetLanguage, detectedLanguage, sourceLanguage } = params;
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (sourceLanguage && sourceLanguage !== 'auto' && sourceLanguage === targetLanguage) {
    return true;
  }
  const effectiveLang = detectedLanguage ?? detectTextLanguage(trimmed);
  if (!effectiveLang) {
    // 无任何汉字/假名/拉丁字母（例如纯数字或标点）直接跳过
    return !/[\u3040-\u30ff\u4e00-\u9fffA-Za-zÀ-ÿ]/.test(trimmed);
  }
  return effectiveLang === targetLanguage;
}
