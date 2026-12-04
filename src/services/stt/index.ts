import { getLanguageOption } from '../../config/languages';
import type { PlatformBridge } from '../platform/platform-bridge';
import { transcribeWithAzure } from './azure';
import { transcribeWithChineseCloud } from './chinese-cloud';
import { transcribeWithRestMultipart } from './openai-compat';
import type { SttTranscribeOptions, SttTranscribeResult } from './types';

export async function transcribeAudioChunk(
  options: SttTranscribeOptions,
  bridge: PlatformBridge,
): Promise<SttTranscribeResult> {
  const { providerId, config, language, wav16kMono } = options;

  if (providerId === 'azure-china' || providerId === 'azure-global') {
    return await transcribeWithAzure(options, bridge);
  }

  if (
    providerId === 'local-whisper' ||
    providerId === 'local-command' ||
    (providerId === 'faster-whisper' && !config.endpoint.trim())
  ) {
    const lang = getLanguageOption(language);
    return await bridge.runLocalStt({
      provider: providerId,
      wavBytes: wav16kMono,
      language: lang.whisperCode,
      model: config.model.trim() || (providerId === 'local-whisper' ? 'ggml-base-q5_1' : 'base'),
      command: config.command,
      promptHint: lang.whisperPromptHint,
    });
  }

  if (
    providerId === 'iflytek' ||
    providerId === 'doubao' ||
    providerId === 'tencent' ||
    providerId === 'qwen-audio' ||
    providerId === 'qwen3-asr'
  ) {
    return await transcribeWithChineseCloud(options, bridge);
  }

  return await transcribeWithRestMultipart(options, bridge);
}
