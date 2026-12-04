import { getAiProviderMeta } from '../../config/ai-providers';
import { getLanguageOption } from '../../config/languages';
import type {
  AiProviderConfig,
  AiProviderId,
  SummaryTemplate,
  SupportedLanguageCode,
  TranscriptSegment,
} from '../../types/domain';
import { uint8ArrayToBase64 } from '../audio/wav-encoder';
import { formatTimestamp } from '../export/text-export';
import type { PlatformBridge } from '../platform/platform-bridge';

export interface AiRunOptions {
  providerId: AiProviderId;
  config: AiProviderConfig;
  bridge: PlatformBridge;
}

export async function runAiTextCompletion(
  opts: AiRunOptions,
  systemPrompt: string,
  userPrompt: string,
): Promise<string> {
  const meta = getAiProviderMeta(opts.providerId);
  const format =
    opts.providerId === 'custom-openai' || opts.providerId === 'custom-claude'
      ? opts.config.customFormat
      : meta.format;

  if (format === 'mcp') {
    throw new Error('当前选择的是 Claude Code / MCP 联动模式，请在「Agent 联动」页中通过 MCP 会话触发总结。');
  }

  if (format === 'claude') {
    const url = opts.config.endpoint.trim() || meta.defaultEndpoint!;
    const resp = await opts.bridge.proxyHttp({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': opts.config.apiKey.trim(),
        'anthropic-version': '2023-06-01',
      },
      bodyText: JSON.stringify({
        model: opts.config.model.trim() || meta.defaultModel,
        max_tokens: 4096,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      }),
    });
    if (!resp.ok) {
      throw new Error(`${meta.name} 请求失败 (${resp.status}): ${resp.bodyText.slice(0, 220)}`);
    }
    const json = JSON.parse(resp.bodyText) as { content?: Array<{ type: string; text?: string }> };
    return (json.content?.find((c) => c.type === 'text')?.text ?? '').trim();
  }

  if (format === 'gemini') {
    const base = (opts.config.endpoint.trim() || meta.defaultEndpoint!).replace(/\/+$/, '');
    const model = opts.config.model.trim() || meta.defaultModel;
    const url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
    const resp = await opts.bridge.proxyHttp({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': opts.config.apiKey.trim(),
      },
      bodyText: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      }),
    });
    if (!resp.ok) {
      throw new Error(`Gemini 请求失败 (${resp.status}): ${resp.bodyText.slice(0, 220)}`);
    }
    const json = JSON.parse(resp.bodyText) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return (json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '').trim();
  }

  // OpenAI Compatible (OpenAI, DeepSeek, Groq, xAI, Qwen-Omni, Mistral, Ollama, Custom OpenAI)
  const url = opts.config.endpoint.trim() || meta.defaultEndpoint!;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (opts.config.apiKey.trim()) {
    headers.Authorization = `Bearer ${opts.config.apiKey.trim()}`;
  }
  const resp = await opts.bridge.proxyHttp({
    url,
    method: 'POST',
    headers,
    bodyText: JSON.stringify({
      model: opts.config.model.trim() || meta.defaultModel,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.3,
    }),
  });
  if (!resp.ok) {
    throw new Error(`${meta.name} 请求失败 (${resp.status}): ${resp.bodyText.slice(0, 220)}`);
  }
  const json = JSON.parse(resp.bodyText) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return (json.choices?.[0]?.message?.content ?? '').trim();
}

/**
 * 原生语音多模态直传：将 WAV 音频字节流直接发给支持音频多模态的 AI 模型。
 */
export async function runAiAudioCompletion(
  opts: AiRunOptions,
  systemPrompt: string,
  userPrompt: string,
  wavBytes: Uint8Array,
): Promise<string> {
  const meta = getAiProviderMeta(opts.providerId);
  const format =
    opts.providerId === 'custom-openai' || opts.providerId === 'custom-claude'
      ? opts.config.customFormat
      : meta.format;
  const audioBase64 = uint8ArrayToBase64(wavBytes);

  if (format === 'gemini') {
    const base = (opts.config.endpoint.trim() || meta.defaultEndpoint!).replace(/\/+$/, '');
    const model = opts.config.model.trim() || meta.defaultModel;
    const url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
    const resp = await opts.bridge.proxyHttp({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': opts.config.apiKey.trim(),
      },
      bodyText: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType: 'audio/wav', data: audioBase64 } },
              { text: userPrompt },
            ],
          },
        ],
      }),
    });
    if (!resp.ok) {
      throw new Error(`Gemini 音频多模态请求失败 (${resp.status}): ${resp.bodyText.slice(0, 220)}`);
    }
    const json = JSON.parse(resp.bodyText) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return (json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '').trim();
  }

  // OpenAI / Qwen-Omni / Mistral Voxtral / Custom OpenAI 兼容 input_audio
  const url = opts.config.endpoint.trim() || meta.defaultEndpoint!;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (opts.config.apiKey.trim()) {
    headers.Authorization = `Bearer ${opts.config.apiKey.trim()}`;
  }

  const isQwenOmni = opts.providerId === 'qwen-omni';
  const audioPart = isQwenOmni
    ? { type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${audioBase64}`, format: 'wav' } }
    : { type: 'input_audio', input_audio: { data: audioBase64, format: 'wav' } };

  const body: Record<string, unknown> = {
    model: opts.config.model.trim() || meta.defaultModel,
    messages: [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: [audioPart, { type: 'text', text: userPrompt }],
      },
    ],
  };

  if (opts.providerId === 'openai' || isQwenOmni) {
    body.modalities = ['text'];
  }
  if (isQwenOmni) {
    body.stream = true;
  }

  const resp = await opts.bridge.proxyHttp({
    url,
    method: 'POST',
    headers,
    bodyText: JSON.stringify(body),
  });
  if (!resp.ok) {
    throw new Error(`${meta.name} 音频多模态请求失败 (${resp.status}): ${resp.bodyText.slice(0, 220)}`);
  }
  return parseSseChatContent(resp.bodyText);
}

/**
 * 解析标准 JSON 或 DashScope Qwen-Omni 等 SSE 流式 Chat Completions 响应。
 */
export function parseSseChatContent(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';

  if (trimmed.startsWith('data:') || trimmed.includes('\ndata:')) {
    let combined = '';
    for (const line of trimmed.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean.startsWith('data:')) continue;
      const dataStr = clean.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;
      try {
        const chunk = JSON.parse(dataStr) as {
          choices?: Array<{ delta?: { content?: string }; message?: { content?: string } }>;
        };
        combined +=
          chunk.choices?.[0]?.delta?.content ??
          chunk.choices?.[0]?.message?.content ??
          '';
      } catch {
        // 忽略非 JSON 心跳行
      }
    }
    return combined.trim();
  }

  const json = JSON.parse(trimmed) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return (json.choices?.[0]?.message?.content ?? '').trim();
}

export async function translateTextWithAi(
  opts: AiRunOptions,
  text: string,
  sourceLang: SupportedLanguageCode,
  targetLang: SupportedLanguageCode,
): Promise<string> {
  const src = getLanguageOption(sourceLang).name;
  const tgt = getLanguageOption(targetLang).name;
  return await runAiTextCompletion(
    opts,
    '你是实时同声传译译员。仅输出自然流畅的目标语言译文，不要解释或加引号。',
    `请将以下${src}语音内容精准翻译成${tgt}：\n${text}`,
  );
}

export async function translateAudioDirectWithAi(
  opts: AiRunOptions,
  wav16kMono: Uint8Array,
  sourceLang: SupportedLanguageCode,
  targetLang: SupportedLanguageCode,
): Promise<{ originalText: string; translation: string }> {
  const src = getLanguageOption(sourceLang).name;
  const tgt = getLanguageOption(targetLang).name;
  const raw = await runAiAudioCompletion(
    opts,
    '你是实时语音多模态翻译引擎。听取音频后以 JSON 返回：{"original":"听写原文","translation":"目标语言译文"}。仅返回 JSON。',
    `音频源语言可能是${src}，请听写并翻译成${tgt}。`,
    wav16kMono,
  );
  try {
    const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    const parsed = JSON.parse(cleaned) as { original?: string; translation?: string };
    return {
      originalText: (parsed.original ?? '').trim(),
      translation: (parsed.translation ?? '').trim(),
    };
  } catch {
    return { originalText: '', translation: raw };
  }
}

export async function summarizeSessionWithAi(params: {
  opts: AiRunOptions;
  template: SummaryTemplate;
  sourceLang: SupportedLanguageCode;
  targetLang: SupportedLanguageCode;
  segments: TranscriptSegment[];
  wavBytes?: Uint8Array;
  preferMultimodalAudio: boolean;
}): Promise<{ markdown: string; mode: 'audio-multimodal' | 'transcript-text' }> {
  const src = getLanguageOption(params.sourceLang).name;
  const tgt = getLanguageOption(params.targetLang).name;

  const transcriptText = params.segments
    .map((s) => `[${formatTimestamp(s.startMs)}] ${s.speakerLabel}: ${s.text}${s.translation ? ` (译: ${s.translation})` : ''}`)
    .join('\n');

  if (params.preferMultimodalAudio && params.wavBytes && params.wavBytes.byteLength > 44) {
    const prompt = params.template.userPromptTemplate
      .replaceAll('{{sourceLanguage}}', src)
      .replaceAll('{{targetLanguage}}', tgt)
      .replaceAll(
        '{{content}}',
        transcriptText
          ? `（请结合原始双轨录音音频与以下辅助转写稿进行总结）\n${transcriptText}`
          : '（请直接根据随附原始录音音频生成完整总结，并尽可能区分说话人）',
      );
    const markdown = await runAiAudioCompletion(
      params.opts,
      params.template.systemPrompt,
      prompt,
      params.wavBytes,
    );
    return { markdown, mode: 'audio-multimodal' };
  }

  if (!transcriptText.trim()) {
    throw new Error('没有可用的转写文本，且当前模型未启用原始音频多模态直传。');
  }

  const prompt = params.template.userPromptTemplate
    .replaceAll('{{sourceLanguage}}', src)
    .replaceAll('{{targetLanguage}}', tgt)
    .replaceAll('{{content}}', transcriptText);

  const markdown = await runAiTextCompletion(params.opts, params.template.systemPrompt, prompt);
  return { markdown, mode: 'transcript-text' };
}
