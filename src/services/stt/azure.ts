import { getLanguageOption } from '../../config/languages';
import { uint8ArrayToBase64 } from '../audio/wav-encoder';
import type { PlatformBridge } from '../platform/platform-bridge';
import type { SttTranscribeOptions, SttTranscribeResult } from './types';

export function buildAzureSttUrl(
  providerId: 'azure-china' | 'azure-global',
  regionInput: string,
  endpointInput: string,
  azureLangCode: string,
): string {
  const region = regionInput.trim() || (providerId === 'azure-china' ? 'chinaeast2' : 'eastus');
  const defaultBase =
    providerId === 'azure-china'
      ? `https://${region}.stt.speech.azure.cn`
      : `https://${region}.stt.speech.microsoft.com`;

  const raw = endpointInput.trim();
  if (raw.includes('/speech/recognition/')) {
    const sep = raw.includes('?') ? '&' : '?';
    return `${raw}${sep}language=${encodeURIComponent(azureLangCode)}&format=detailed`;
  }

  const base = (raw || defaultBase).replace(/\/+$/, '');
  return `${base}/speech/recognition/conversation/cognitiveservices/v1?language=${encodeURIComponent(azureLangCode)}&format=detailed`;
}

/**
 * 支持 Azure 中国语音 (*.stt.speech.azure.cn) 与 Azure 全球语音 (*.stt.speech.microsoft.com)
 */
export async function transcribeWithAzure(
  options: SttTranscribeOptions,
  bridge: PlatformBridge,
): Promise<SttTranscribeResult> {
  const { providerId, config, language, wav16kMono } = options;
  if (!config.apiKey.trim()) {
    throw new Error('缺少 Azure 订阅密钥 (Key)');
  }
  const lang = getLanguageOption(language).azureCode;
  const url = buildAzureSttUrl(
    providerId === 'azure-global' ? 'azure-global' : 'azure-china',
    config.region,
    config.endpoint,
    lang,
  );

  const resp = await bridge.proxyHttp({
    url,
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': config.apiKey.trim(),
      'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000',
      Accept: 'application/json',
    },
    bodyBase64: uint8ArrayToBase64(wav16kMono),
  });

  if (!resp.ok) {
    throw new Error(`Azure STT 请求失败 (${resp.status}): ${resp.bodyText.slice(0, 200)}`);
  }

  const data = JSON.parse(resp.bodyText) as {
    RecognitionStatus?: string;
    DisplayText?: string;
    NBest?: Array<{ Display?: string }>;
  };

  if (data.RecognitionStatus && data.RecognitionStatus !== 'Success' && data.RecognitionStatus !== 'NoMatch') {
    throw new Error(`Azure 识别状态异常: ${data.RecognitionStatus}`);
  }

  const text = (data.DisplayText || data.NBest?.[0]?.Display || '').trim();
  return { text };
}
