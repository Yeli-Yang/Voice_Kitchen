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

  if (providerId === 'local-whisper' || providerId === 'local-command') {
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

async function probeWebSocketSttEndpoint(
  providerName: string,
  config: SttProviderConfig,
  endpoint: string,
  language: SourceLanguageCode,
): Promise<string> {
  if (typeof WebSocket === 'undefined') {
    throw new Error(`当前运行环境不支持 ${providerName} WebSocket 握手探测`);
  }

  let urlObj: URL;
  try {
    urlObj = new URL(endpoint);
  } catch {
    throw new Error(`${providerName} WebSocket 端点地址格式无效`);
  }

  const model = config.model.trim();
  const apiKey = config.apiKey.trim();
  if (model && !urlObj.searchParams.has('model')) {
    urlObj.searchParams.set('model', model);
  }
  if (apiKey && !urlObj.searchParams.has('api_key')) {
    urlObj.searchParams.set('api_key', apiKey);
  }

  return await new Promise<string>((resolve, reject) => {
    const ws = new WebSocket(urlObj.toString());
    let settled = false;
    let opened = false;
    let confirmTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      clearTimeout(connectTimer);
      if (confirmTimer) {
        clearTimeout(confirmTimer);
        confirmTimer = null;
      }
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
    };

    const finishOk = (msg: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        ws.close(1000, 'probe ok');
      } catch {
        // ignore
      }
      resolve(msg);
    };

    const finishErr = (msg: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error(msg));
    };

    const connectTimer = setTimeout(() => {
      finishErr(`${providerName} WebSocket 握手超时（请检查端点地址、网络或鉴权配置）`);
    }, 4500);

    ws.onopen = () => {
      opened = true;
      try {
        ws.send(
          JSON.stringify({
            type: 'session.update',
            session: {
              input_audio_format: 'pcm16',
              sample_rate: 16000,
              input_audio_transcription: {
                ...(model ? { model } : {}),
                enable_itn: true,
                ...(language !== 'auto' ? { language: language.slice(0, 2).toLowerCase() } : {}),
              },
            },
          }),
        );
      } catch {
        // 部分自定义 WS 端点仅支持纯握手或自有协议，发送初始化失败时不立即判错，继续等待连接状态
      }
      // 短暂观察服务端是否立即下发鉴权拒绝消息或关闭帧
      confirmTimer = setTimeout(() => {
        finishOk('WebSocket 流式连接成功（握手与连接校验已通过）');
      }, 600);
    };

    ws.onmessage = (ev) => {
      try {
        const parsed = JSON.parse(String(ev.data)) as {
          type?: string;
          event?: string;
          error?: { message?: string; code?: string } | string;
          message?: string;
          code?: number | string;
        };
        const evtType = String(parsed.type ?? parsed.event ?? '').toLowerCase();
        if (evtType === 'error' || evtType.endsWith('.error') || parsed.error) {
          const errDetail =
            typeof parsed.error === 'string'
              ? parsed.error
              : parsed.error?.message || parsed.message || '服务端返回错误事件';
          finishErr(`${providerName} WebSocket 鉴权或初始化失败：${errDetail}`);
          return;
        }
        finishOk('WebSocket 流式连接成功（握手与初始化校验已通过）');
      } catch {
        // 收到非 JSON 帧仍说明握手成功
        finishOk('WebSocket 流式连接成功（握手已通过）');
      }
    };

    ws.onerror = () => {
      finishErr(`${providerName} WebSocket 连接失败，请检查端点地址、网络或 API Key`);
    };

    ws.onclose = (ev) => {
      if (settled) return;
      const reason = ev.reason ? `：${ev.reason}` : '';
      if (!opened) {
        finishErr(
          `${providerName} WebSocket 握手失败 (${ev.code || 1006}${reason})，请检查端点地址与鉴权信息`,
        );
      } else if (ev.code === 1000 || ev.code === 1005) {
        finishOk('WebSocket 流式连接成功（握手校验已通过）');
      } else {
        finishErr(
          `${providerName} WebSocket 连接被服务端关闭 (${ev.code}${reason})，请检查 API Key 或模型名称`,
        );
      }
    };
  });
}

/**
 * 发送 0.8s 16kHz 单声道测试音频验证 STT 密钥、区域与接口连通性；
 * 对于 ws(s):// 流式端点，改为执行轻量 WebSocket 握手探测。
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
      throw new Error('请先填写自定义 STT Endpoint');
    }
    if (!config.model.trim()) {
      throw new Error('请先填写自定义 STT 模型名称');
    }
  } else if (providerId === 'faster-whisper') {
    if (!config.endpoint.trim()) {
      throw new Error('请先填写 faster-whisper 的 Endpoint');
    }
    if (!config.model.trim()) {
      throw new Error('请先填写 faster-whisper 的模型名称');
    }
  } else if (meta.requiresKey && !config.apiKey.trim()) {
    throw new Error(`请先填写 ${meta.name} 的 API Key`);
  } else if (meta.requiresModel && !config.model.trim()) {
    throw new Error(`请先填写 ${meta.name} 的模型名称`);
  }

  // 非讯飞的 ws(s):// 流式端点（如 qwen3-asr 或自定义 WS 端点）不走 HTTP POST，改为轻量 WS 握手探测
  const resolvedEndpoint = config.endpoint.trim() || meta.defaultEndpoint || '';
  if (providerId !== 'iflytek' && /^wss?:\/\//i.test(resolvedEndpoint)) {
    return await probeWebSocketSttEndpoint(meta.name, config, resolvedEndpoint, language);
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
