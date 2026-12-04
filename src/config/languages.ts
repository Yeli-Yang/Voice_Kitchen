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
    name: '美式英文',
    englishName: 'English (US)',
    whisperCode: 'en',
    whisperPromptHint: 'Transcribe in standard American English spelling.',
    azureCode: 'en-US',
    tencentEngine: '16k_en',
    iflytekAccent: 'en_us',
  },
  {
    code: 'en-GB',
    name: '英式英文',
    englishName: 'English (UK)',
    whisperCode: 'en',
    whisperPromptHint: 'Transcribe in British English spelling and phrasing.',
    azureCode: 'en-GB',
    tencentEngine: '16k_en',
    iflytekAccent: 'en_gb',
  },
  {
    code: 'en-IN',
    name: '印式英文',
    englishName: 'English (India)',
    whisperCode: 'en',
    whisperPromptHint: 'Transcribe Indian English speech accurately.',
    azureCode: 'en-IN',
    tencentEngine: '16k_en',
    iflytekAccent: 'en_in',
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
];

export function getLanguageOption(code: SupportedLanguageCode): LanguageOption {
  return SUPPORTED_LANGUAGES.find((item) => item.code === code) ?? SUPPORTED_LANGUAGES[0];
}
