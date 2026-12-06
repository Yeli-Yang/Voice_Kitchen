import { getLanguageOption } from '../../config/languages';
import { getSttProviderMeta } from '../../config/stt-providers';
import type { SourceLanguageCode, SttProviderConfig, SttProviderId } from '../../types/domain';
import { encodeMono16kWav } from '../audio/wav-encoder';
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
    const isAuto = language === 'auto';
    const lang = isAuto ? null : getLanguageOption(language);
    const baseHint = isAuto ? '' : lang!.whisperPromptHint;
    const mergedHint = [baseHint, options.glossaryHint?.trim()].filter(Boolean).join(' ');
    return await bridge.runLocalStt({
      provider: providerId,
      wavBytes: wav16kMono,
      language: isAuto ? 'auto' : lang!.whisperCode,
      model: config.model.trim() || (providerId === 'local-whisper' ? 'ggml-base-q5_1' : 'base'),
      command: config.command,
      promptHint: mergedHint || undefined,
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

/**
 * 发送 0.8s 16kHz 单声道测试音频验证 STT 密钥、区域与接口连通性。
 */
export async function testSttConnection(
  providerId: SttProviderId,
  config: SttProviderConfig,
  language: SourceLanguageCode,
  bridge: PlatformBridge,
): Promise<string> {
  const meta = getSttProviderMeta(providerId);

  if (providerId === 'iflytek' || providerId === 'tencent') {
    if (
      !config.appId.trim() ||
      !config.apiSecret.trim() ||
      (providerId === 'iflytek' && !config.apiKey.trim())
    ) {
      throw new Error(`请先填写 ${meta.name} 的凭证信息`);
    }
  } else if (providerId === 'doubao') {
    if (!config.appId.trim() || !config.apiKey.trim()) {
      throw new Error('请先填写豆包语音 App ID 与 Access Token');
    }
  } else if (providerId === 'local-command') {
    if (!config.command.trim()) {
      throw new Error('请先填写本地执行命令模板');
    }
  } else if (providerId === 'custom-api') {
    if (!config.endpoint.trim()) {
      throw new Error('请先填写自定义 STT API 地址');
    }
    if (!config.model.trim()) {
      throw new Error('请先输入自定义 STT 模型标识，或点击「从端点拉取模型」选择');
    }
  } else if (providerId === 'faster-whisper' && config.endpoint.trim() && !config.model.trim()) {
    throw new Error('使用 faster-whisper HTTP 服务模式时，请先输入或从端点拉取模型名称');
  } else if (meta.requiresKey && !config.apiKey.trim()) {
    throw new Error(`请先填写 ${meta.name} 的 API Key`);
  } else if (meta.requiresModel && !config.model.trim()) {
    throw new Error(`请先输入 ${meta.name} 的模型名称，或点击「从端点拉取模型」选择`);
  }

  // 构造 0.8s 极轻正弦提示音测试 WAV
  const samples = new Float32Array(12800);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.sin((2 * Math.PI * 440 * i) / 16000) * 0.02;
  }
  const wav16kMono = encodeMono16kWav(samples, 16000);

  const res = await transcribeAudioChunk(
    { providerId, config, language, wav16kMono },
    bridge,
  );
  return res.text
    ? `连接成功（接口返回：${res.text}）`
    : '连接成功（鉴权与接口校验已通过）';
}
