import { summarizeSessionWithAi } from './ai/ai-client';
import { getPlatformBridge } from './platform';
import { evaluateCapabilities, useAppStore } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import type { SupportedLanguageCode } from '../types/domain';

export async function runSessionSummary(params: {
  sessionId: string;
  templateId: string;
  targetLanguage: SupportedLanguageCode;
  preferMultimodal: boolean;
  enableWebSearch?: boolean;
}): Promise<void> {
  const runtime = useRuntimeStore.getState();
  if (runtime.summarizingSessionId) {
    throw new Error('已有另一条录音正在执行总结，请等待其完成后再试');
  }

  const store = useAppStore.getState();
  const bridge = getPlatformBridge();
  const session = store.sessions.find((s) => s.id === params.sessionId);
  if (!session) {
    throw new Error('未找到目标录音会话');
  }
  const template = store.templates.find((t) => t.id === params.templateId) ?? store.templates[0];
  if (!template) {
    throw new Error('当前没有可用的总结模板，请先在「模板管理」中创建或恢复默认模板');
  }

  const caps = evaluateCapabilities({
    sttEnabled: store.sttEnabled,
    activeSttId: store.activeSttId,
    sttConfig: store.sttConfigs[store.activeSttId],
    aiEnabled: store.aiEnabled,
    activeAiId: store.activeAiId,
    aiConfig: store.aiConfigs[store.activeAiId],
    isDesktop: bridge.isDesktop,
  });

  if (!caps.aiReady) {
    throw new Error('尚未配置可用的 AI 大模型服务，请先在「服务与配置」完成设置');
  }

  const useAudioMultimodal = caps.aiMultimodal && params.preferMultimodal;

  runtime.setSummarizingState({
    sessionId: session.id,
    templateId: template.id,
    targetLanguage: params.targetLanguage,
    webSearch: Boolean(params.enableWebSearch),
    error: null,
  });

  try {
    const wavBytes = useAudioMultimodal
      ? (await bridge.readSessionWav16k(session.id)) ?? undefined
      : undefined;

    const result = await summarizeSessionWithAi({
      opts: {
        providerId: store.activeAiId,
        config: store.aiConfigs[store.activeAiId],
        bridge,
      },
      template,
      sourceLang: session.sourceLanguage,
      targetLang: params.targetLanguage,
      segments: session.segments,
      wavBytes,
      preferMultimodalAudio: useAudioMultimodal,
      webSearch: {
        enabled: Boolean(params.enableWebSearch),
        settings: store.settings.webSearch,
      },
    });

    useAppStore
      .getState()
      .updateSessionSummary(
        session.id,
        result.markdown,
        template.id,
        result.mode,
        params.targetLanguage,
        {
          webSearchUsed: Boolean(result.webSearchUsed),
          webSearchMode: result.webSearchUsed,
          citations: result.citations,
        },
      );

    const updated = useAppStore.getState().sessions.find((s) => s.id === session.id);
    if (updated) {
      await bridge.saveSessionData(session.id, JSON.stringify(updated, null, 2));
    }

    useRuntimeStore.getState().setSummarizingState({
      sessionId: null,
      templateId: null,
      targetLanguage: null,
      webSearch: false,
      error: null,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '生成总结失败';
    useRuntimeStore.getState().setSummarizingState({
      sessionId: null,
      templateId: null,
      targetLanguage: null,
      webSearch: false,
      error: msg,
    });
    throw err;
  }
}
