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
}

export interface SttTranscribeResult {
  text: string;
  speakerId?: string;
  detectedLanguage?: SupportedLanguageCode;
}
