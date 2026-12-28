import type { SttProviderConfig } from '../../types/domain';
import { getLanguageOption } from '../../config/languages';
import { formatHttpProviderError } from '../../utils/http-error';
import { safeParseJson } from '../../utils/json';
import { uint8ArrayToBase64 } from '../audio/wav-encoder';
import type { PlatformBridge } from '../platform/platform-bridge';
import type { SttTranscribeOptions, SttTranscribeResult } from './types';

export function normalizeAzureEndpoint(
  providerId: 'azure-china' | 'azure-global',
  regionInput: string,
  endpointInput: string,
): { baseUrl: string; autoCorrectedFrom?: string } {
  const region = regionInput.trim() || (providerId === 'azure-china' ? 'chinaeast2' : 'eastus');
  const defaultBase =
    providerId === 'azure-china'
      ? `https://${region}.stt.speech.azure.cn`
      : `https://${region}.stt.speech.microsoft.com`;

  const raw = endpointInput.trim();
  if (!raw) {
    return { baseUrl: defaultBase };
  }

  // 自动识别并将 STS issuetoken / api.cognitive 令牌端点纠正为对应区域的 STT REST 端点
  const stsMatch = raw.match(
    /^https?:\/\/([a-z0-9-]+)\.api\.cognitive\.(azure\.cn|microsoft\.com)(?:\/.*)?$/i,
  );
  if (stsMatch) {
    const extractedRegion = stsMatch[1].toLowerCase();
    const domain = stsMatch[2].toLowerCase();
    const sttBase =
      domain === 'azure.cn'
        ? `https://${extractedRegion}.stt.speech.azure.cn`
        : `https://${extractedRegion}.stt.speech.microsoft.com`;
    return { baseUrl: sttBase, autoCorrectedFrom: 'sts-issuetoken' };
  }

  return { baseUrl: raw.replace(/\/+$/, '') };
}

export function buildAzureStsTokenUrl(
  providerId: 'azure-china' | 'azure-global',
  regionInput: string,
  endpointInput: string,
): string {
  const defaultRegion = providerId === 'azure-china' ? 'chinaeast2' : 'eastus';
  let region = regionInput.trim() || defaultRegion;
  let domain = providerId === 'azure-china' ? 'azure.cn' : 'microsoft.com';

  const raw = endpointInput.trim();
  const hostMatch = raw.match(
    /^https?:\/\/([a-z0-9-]+)\.(?:stt\.speech|api\.cognitive)\.(azure\.cn|microsoft\.com)/i,
  );
  if (hostMatch) {
    region = hostMatch[1].toLowerCase();
    domain = hostMatch[2].toLowerCase();
  }

  return `https://${region}.api.cognitive.${domain}/sts/v1.0/issueToken`;
}

export function resolveAzureStreamingTarget(
  providerId: 'azure-china' | 'azure-global',
  regionInput: string,
  endpointInput: string,
): { region: string; wssHost: string; isStandardCloudHost: boolean } {
  const defaultRegion = providerId === 'azure-china' ? 'chinaeast2' : 'eastus';
  const fallbackRegion = regionInput.trim() || defaultRegion;
  const { baseUrl } = normalizeAzureEndpoint(providerId, regionInput, endpointInput);
  try {
    const parsed = new URL(baseUrl);
    const host = parsed.host.toLowerCase();
    const stdMatch = host.match(/^([a-z0-9-]+)\.stt\.speech\.(azure\.cn|microsoft\.com)$/);
    if (stdMatch) {
      const matchedRegion = stdMatch[1];
      const domain = stdMatch[2];
      // SDK's ConnectionFactoryBase.getHostSuffix maps china* -> .azure.cn and others -> .microsoft.com
      const sdkMatchesDomain =
        (domain === 'azure.cn' && matchedRegion.startsWith('china')) ||
        (domain === 'microsoft.com' && !matchedRegion.startsWith('china') && !matchedRegion.startsWith('usgov'));
      return {
        region: matchedRegion,
        wssHost: `wss://${parsed.host}`,
        isStandardCloudHost: sdkMatchesDomain,
      };
    }
    return {
      region: fallbackRegion,
      wssHost: `wss://${parsed.host}`,
      isStandardCloudHost: false,
    };
  } catch {
    const domain = providerId === 'azure-china' ? 'azure.cn' : 'microsoft.com';
    return {
      region: fallbackRegion,
      wssHost: `wss://${fallbackRegion}.stt.speech.${domain}`,
      isStandardCloudHost:
        (domain === 'azure.cn' && fallbackRegion.toLowerCase().startsWith('china')) ||
        (domain === 'microsoft.com' && !fallbackRegion.toLowerCase().startsWith('china')),
    };
  }
}

export function buildAzureStreamingHost(
  providerId: 'azure-china' | 'azure-global',
  regionInput: string,
  endpointInput: string,
): string {
  return resolveAzureStreamingTarget(providerId, regionInput, endpointInput).wssHost;
}

export async function fetchAzureSpeechToken(
  providerId: 'azure-china' | 'azure-global',
  config: SttProviderConfig,
  bridge: PlatformBridge,
): Promise<string> {
  if (!config.apiKey.trim()) {
    throw new Error('缺少 Azure API Key');
  }
  const url = buildAzureStsTokenUrl(providerId, config.region, config.endpoint);
  const resp = await bridge.proxyHttp({
    url,
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': config.apiKey.trim(),
      'Content-Length': '0',
    },
  });
  if (!resp.ok || !resp.bodyText.trim()) {
    throw new Error(`获取 Azure 临时流式令牌失败 (${resp.status})`);
  }
  return resp.bodyText.trim();
}

export function buildAzureSttUrl(
  providerId: 'azure-china' | 'azure-global',
  regionInput: string,
  endpointInput: string,
  azureLangCode: string,
): string {
  const raw = endpointInput.trim();
  if (raw.includes('/speech/recognition/')) {
    const sep = raw.includes('?') ? '&' : '?';
    return `${raw}${sep}language=${encodeURIComponent(azureLangCode)}&format=detailed`;
  }

  const { baseUrl } = normalizeAzureEndpoint(providerId, regionInput, raw);
  return `${baseUrl}/speech/recognition/conversation/cognitiveservices/v1?language=${encodeURIComponent(azureLangCode)}&format=detailed`;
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
    throw new Error('缺少 Azure API Key');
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
    throw new Error(formatHttpProviderError('Azure STT', resp.status, resp.bodyText));
  }

  const data = safeParseJson<{
    RecognitionStatus?: string;
    DisplayText?: string;
    NBest?: Array<{ Display?: string }>;
  }>('Azure STT', resp.bodyText);

  if (data.RecognitionStatus && data.RecognitionStatus !== 'Success' && data.RecognitionStatus !== 'NoMatch') {
    throw new Error(`Azure 识别状态异常：${data.RecognitionStatus}`);
  }

  const text = (data.DisplayText || data.NBest?.[0]?.Display || '').trim();
  return { text };
}
