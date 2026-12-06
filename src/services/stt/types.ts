import type {
  SourceLanguageCode,
  SttProviderConfig,
  SttProviderId,
  SupportedLanguageCode,
} from '../../types/domain';

export interface SttTranscribeOptions {
  providerId: SttProviderId;
  config: SttProviderConfig;
  language: SourceLanguageCode;
  wav16kMono: Uint8Array;
  /** 可选专业术语热词提示（来自用户启用的术语表） */
  glossaryHint?: string;
}

export interface SttTranscribeResult {
  text: string;
  speakerId?: string;
  detectedLanguage?: SupportedLanguageCode;
}
