import type { SupportedLanguageCode } from '../types/domain';

export interface LanguageOption {
  code: SupportedLanguageCode;
  name: string;
  englishName: string;
  whisperCode: string;
  whisperPromptHint: string;
  azureCode: string;
  tencentEngine: string;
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
    iflytekAccent: 'ja_jp',
  },
];

export function normalizeLanguageCode(
  code: string | undefined | null,
  fallback: SupportedLanguageCode = 'zh-CN',
): SupportedLanguageCode {
  if (code === 'en-GB' || code === 'en-IN' || code === 'en') {
    return 'en-US';
  }
  const matched = SUPPORTED_LANGUAGES.find((item) => item.code === code);
  return matched ? matched.code : fallback;
}

export function getLanguageOption(code: SupportedLanguageCode | string): LanguageOption {
  const normalized = normalizeLanguageCode(code);
  return SUPPORTED_LANGUAGES.find((item) => item.code === normalized) ?? SUPPORTED_LANGUAGES[0];
}
