import { resolveActiveGlossaryEntries, buildGlossaryPromptBlock } from '../config/glossaries';
import { useAppStore } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import type { RecordingSession, SessionKeyframe } from '../types/domain';
import { formatTimestamp } from '../utils/time';
import { runAiVisionCompletionStream } from './ai/ai-client';
import { persistSessionById } from './export/session-export';
import { executeFailoverChain } from './failover';
import { logError, logInfo } from './logger';
import { getPlatformBridge } from './platform';
import {
  getEffectiveAiChain,
  isAiEntryFailoverEligible,
  resolveAiProvider,
  type ResolvedAiProvider,
} from './provider-registry';

const RECENT_CONTEXT_WINDOW_MS = 60_000;
let captureInFlight = false;
let toastClearTimer: ReturnType<typeof setTimeout> | null = null;

function showTransientScreenToast(message: string, ttlMs = 3500): void {
  if (toastClearTimer) {
    clearTimeout(toastClearTimer);
    toastClearTimer = null;
  }
  useRuntimeStore.getState().setScreenToast(message);
  toastClearTimer = setTimeout(() => {
    toastClearTimer = null;
    if (useRuntimeStore.getState().screenToast === message) {
      useRuntimeStore.getState().setScreenToast(null);
    }
  }, ttlMs);
}

export function getEffectiveVisionAiChain(
  state: ReturnType<typeof useAppStore.getState>,
  isDesktop: boolean,
): ResolvedAiProvider[] {
  const baseChain = getEffectiveAiChain(state, isDesktop).filter(
    (entry) => entry.baseId !== 'claude-code-mcp',
  );
  const dedicatedKey = state.settings.visionAiProviderKey?.trim();
  if (!dedicatedKey) return baseChain;
  const dedicated = resolveAiProvider(state, dedicatedKey);
  if (
    !dedicated ||
    dedicated.baseId === 'claude-code-mcp' ||
    !isAiEntryFailoverEligible(dedicated, isDesktop)
  ) {
    return baseChain;
  }
  return [dedicated, ...baseChain.filter((e) => e.key !== dedicated.key)];
}

/**
 * 提取会话最近 45–60 秒的实时转写文本（含发言人声道标记 + 正在识别的实时草稿）。
 * 若当前未在录音或无近期字幕，返回空字符串。
 */
export function extractRecentTranscriptSnippet(
  session: RecordingSession | undefined,
  windowMs = RECENT_CONTEXT_WINDOW_MS,
): string {
  if (!session) return '';
  const runtime = useRuntimeStore.getState();
  const isRecordingThis =
    runtime.recordingStatus !== 'idle' && runtime.recordingSessionId === session.id;

  const segments = session.segments.filter((s) => s.speakerId !== 'system' && s.text.trim());
  const interims = isRecordingThis
    ? Object.values(runtime.interimSegments).filter(
        (item): item is NonNullable<typeof item> => Boolean(item && item.text.trim()),
      )
    : [];

  if (segments.length === 0 && interims.length === 0) {
    return '';
  }

  const latestMs = Math.max(
    isRecordingThis ? runtime.recordingDurationMs : 0,
    segments[segments.length - 1]?.endMs ?? 0,
    ...interims.map((i) => i.startMs),
  );
  const cutoffMs = Math.max(0, latestMs - windowMs);

  const lines: string[] = [];
  for (const seg of segments) {
    if (seg.endMs >= cutoffMs) {
      lines.push(`[${formatTimestamp(seg.startMs)}] ${seg.speakerLabel}: ${seg.text.trim()}`);
    }
  }
  for (const interim of interims) {
    lines.push(`[实时] ${interim.speakerLabel}: ${interim.text.trim()}`);
  }
  return lines.slice(-14).join('\n');
}

/**
 * 从视觉模型输出中解析首行 `图注：xxx`（或回退提炼第一句）与纯净分析正文。
 */
export function parseVisionAnalysisOutput(raw: string): { caption: string; analysis: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { caption: '屏幕关键帧', analysis: '' };
  }
  const lines = trimmed.split(/\r?\n/);
  let caption = '';
  const bodyLines: string[] = [];

  for (const line of lines) {
    const capMatch = line.match(/^\s*(?:\*\*|__)?(?:图注|标题|CAPTION)(?:\*\*|__)?\s*[:：]\s*(.+)$/i);
    if (!caption && capMatch?.[1]) {
      caption = capMatch[1].replace(/^["'“”「」【】*`]+|["'“”「」【】*`。！!]+$/g, '').trim();
      continue;
    }
    bodyLines.push(line);
  }

  const analysis = bodyLines.join('\n').trim() || trimmed;
  if (!caption) {
    const firstContent = analysis
      .split(/\r?\n/)
      .map((l) => l.replace(/^[-*•#\s📍🔍💡]+/, '').replace(/^(?:画面定位|核心问题|建议动作)\s*[:：]\s*/, '').trim())
      .find(Boolean);
    caption = (firstContent ?? '屏幕关键帧').slice(0, 24);
  }
  if (caption.length > 26) {
    caption = `${caption.slice(0, 24).trimEnd()}…`;
  }
  return { caption, analysis };
}

function buildScreenAssistantPrompts(transcriptSnippet: string, glossaryBlock: string): {
  systemPrompt: string;
  userText: string;
} {
  const systemLines = [
    '你是实时会议视觉助手。用户刚刚在 Windows 会议/演示中按下抓屏热键，请你结合屏幕截图与最近 1 分钟的实时对话（如有），用极简、高信息密度的 3 段战报风格给出结论。',
    '严格遵守以下输出格式（总字数控制在 150 字以内，适合在悬浮窗 2–3 秒内快速扫读）：',
    '图注：<15字以内概括画面核心，如“Azure WAF 规则拦截 403 报错”>',
    '📍 画面定位：<1句话说明当前屏幕内容/页面/报错位置>',
    '🔍 核心问题：<1–2句直指最关键的异常、配置点或结论>',
    '💡 建议动作：<1–2句给出立即可执行的操作或回复话术>',
    '不要输出多余开场白或代码块外壳。',
  ];
  if (glossaryBlock) {
    systemLines.push('', glossaryBlock);
  }

  const userText = transcriptSnippet
    ? `请结合以下最近 45–60 秒的实时会议对话，分析这张屏幕截图：\n\n${transcriptSnippet}`
    : '当前未开启录音（无对话上下文），请直接分析这张屏幕截图的关键信息与建议动作。';

  return {
    systemPrompt: systemLines.join('\n'),
    userText,
  };
}

function resolveOrCreateTargetSession(): RecordingSession {
  const store = useAppStore.getState();
  const runtime = useRuntimeStore.getState();

  if (runtime.recordingStatus !== 'idle' && runtime.recordingSessionId) {
    const rec = store.sessions.find((s) => s.id === runtime.recordingSessionId);
    if (rec) return rec;
  }
  if (store.activeSessionId) {
    const active = store.sessions.find((s) => s.id === store.activeSessionId);
    if (active) return active;
  }
  if (store.sessions.length > 0) {
    return store.sessions[0];
  }

  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const newSession: RecordingSession = {
    id: `sess-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    title: `屏幕分析 · ${hh}:${mm}`,
    createdAt: Date.now(),
    durationMs: 0,
    sourceLanguage: store.settings.sourceLanguage,
    targetLanguage: store.settings.targetLanguage,
    sampleRate: 16000,
    channels: 2,
    hasSystemAudio: store.settings.captureSystemAudio,
    hasMicAudio: store.settings.captureMicAudio,
    segments: [],
    keyframes: [],
    speakerNames: {
      me: '我方 (麦克风)',
      remote: '对方 (系统音)',
    },
  };
  store.upsertSession(newSession);
  store.setActiveSessionId(newSession.id);
  return newSession;
}

/**
 * Windows 专版 Beta 核心入口：一键静默抓屏 → 打包最近 45–60s 转写上下文 → 流式视觉分析 → 沉淀关键帧。
 */
export async function triggerScreenCaptureAnalysis(): Promise<void> {
  if (captureInFlight) {
    showTransientScreenToast('正在分析上一张截图，请稍候…', 2000);
    return;
  }

  const bridge = getPlatformBridge();
  if (!bridge.isDesktop || bridge.platformName !== 'windows' || !bridge.captureScreenKeyframe) {
    showTransientScreenToast('当前抓屏实时分析 Beta 仅支持 Windows 桌面端');
    return;
  }

  const store = useAppStore.getState();
  const runtime = useRuntimeStore.getState();
  const visionChain = getEffectiveVisionAiChain(store, bridge.isDesktop);
  if (visionChain.length === 0) {
    const errMsg = '尚未配置可用 Model，请先前往「服务与配置 → Model」完成配置';
    showTransientScreenToast(errMsg, 4000);
    runtime.setScreenAssistant({
      visible: true,
      collapsed: false,
      status: 'error',
      error: errMsg,
    });
    return;
  }

  captureInFlight = true;
  const session = resolveOrCreateTargetSession();
  const nextIndex = (session.keyframes?.length ?? 0) + 1;
  const timestampMs =
    runtime.recordingStatus !== 'idle' && runtime.recordingSessionId === session.id
      ? runtime.recordingDurationMs
      : session.durationMs;

  try {
    runtime.setScreenAssistant({
      visible: true,
      collapsed: false,
      status: 'capturing',
      keyframeIndex: nextIndex,
      sessionId: session.id,
      timestampMs,
      error: null,
      analysisText: '',
      caption: '',
    });

    const captured = await bridge.captureScreenKeyframe(session.id);
    const transcriptSnippet = extractRecentTranscriptSnippet(session);
    const keyframeId = `kf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const initialKeyframe: SessionKeyframe = {
      id: keyframeId,
      timestamp: timestampMs,
      capturedAt: Date.now(),
      imagePath: captured.imagePath,
      transcriptSnippet,
      aiAnalysis: '',
      caption: `关键帧 #${nextIndex}`,
    };
    useAppStore.getState().addSessionKeyframe(session.id, initialKeyframe);
    void persistSessionById(session.id, bridge).catch(() => {});

    showTransientScreenToast(`📌 已捕获关键帧 #${nextIndex}，正在分析…`, 3200);

    const previewUrl = bridge.getLocalAssetUrl?.(captured.imagePath) || captured.base64DataUrl;
    runtime.setScreenAssistant({
      visible: true,
      collapsed: false,
      status: 'analyzing',
      keyframeId,
      keyframeIndex: nextIndex,
      sessionId: session.id,
      timestampMs,
      imagePreviewUrl: previewUrl,
      transcriptSnippet,
      analysisText: '',
      caption: `关键帧 #${nextIndex}`,
      error: null,
    });

    // 通过独立置顶悬浮窗展开展示（不抢占当前 PPT / 浏览器焦点）
    void bridge.setOverlayVisible(true, true, 430).catch(() => {});

    const glossaryEntries = resolveActiveGlossaryEntries({
      glossaryGroups: store.settings.glossaryGroups,
    });
    const glossaryBlock = buildGlossaryPromptBlock(glossaryEntries, 25);
    const { systemPrompt, userText } = buildScreenAssistantPrompts(
      transcriptSnippet,
      glossaryBlock,
    );

    const { result: finalRaw } = await executeFailoverChain({
      items: visionChain,
      getLabel: (item) => item.name,
      run: (item) =>
        runAiVisionCompletionStream(
          {
            providerId: item.baseId,
            config: item.config,
            bridge,
            allowThinking: false,
          },
          systemPrompt,
          userText,
          captured.base64DataUrl,
          (partial) => {
            const parsed = parseVisionAnalysisOutput(partial);
            useRuntimeStore.getState().setScreenAssistant({
              status: 'analyzing',
              analysisText: parsed.analysis,
              caption: parsed.caption,
            });
          },
        ),
    });

    const { caption, analysis } = parseVisionAnalysisOutput(finalRaw);
    useAppStore.getState().updateSessionKeyframe(session.id, keyframeId, {
      aiAnalysis: analysis,
      caption,
    });
    void persistSessionById(session.id, bridge).catch(() => {});

    useRuntimeStore.getState().setScreenAssistant({
      status: 'done',
      analysisText: analysis,
      caption,
      error: null,
    });

    logInfo('summary', 'Screen keyframe analyzed and saved', {
      event: 'screen.analyze_done',
      sessionId: session.id,
      data: {
        keyframeId,
        width: captured.width,
        height: captured.height,
        sizeBytes: captured.sizeBytes,
        hasTranscriptContext: Boolean(transcriptSnippet),
      },
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : '抓屏分析失败';
    logError('summary', `Screen capture analysis failed: ${errMsg}`, {
      event: 'screen.analyze_error',
      sessionId: session.id,
    });
    showTransientScreenToast(`抓屏分析失败：${errMsg}`, 4500);
    useRuntimeStore.getState().setScreenAssistant({
      visible: true,
      collapsed: false,
      status: 'error',
      error: errMsg,
    });
    void bridge.setOverlayVisible(true, true, 320).catch(() => {});
  } finally {
    captureInFlight = false;
  }
}

export async function removeSessionKeyframe(sessionId: string, keyframe: SessionKeyframe): Promise<void> {
  const bridge = getPlatformBridge();
  useAppStore.getState().deleteSessionKeyframe(sessionId, keyframe.id);
  void bridge.deleteKeyframeFile?.(keyframe.imagePath).catch(() => {});
  await persistSessionById(sessionId, bridge).catch(() => {});
}
