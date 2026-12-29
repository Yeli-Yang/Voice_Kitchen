import { resolveActiveGlossaryEntries, buildGlossaryPromptBlock } from '../config/glossaries';
import { useAppStore } from '../store/app-store';
import { useRuntimeStore } from '../store/runtime-store';
import type { RecordingSession, SessionKeyframe } from '../types/domain';
import { computeVisionOverlayHeight } from '../utils/overlay-layout';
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

const RECENT_CONTEXT_WINDOW_MS = 30_000;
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
  // 优先调用已检测/判定支持图片理解的节点，避免先打纯文本模型白白失败再 Failover
  const prioritizedBase = [
    ...baseChain.filter((entry) => entry.aiVision),
    ...baseChain.filter((entry) => !entry.aiVision),
  ];
  const dedicatedKey = state.settings.visionAiProviderKey?.trim();
  if (!dedicatedKey) return prioritizedBase;
  const dedicated = resolveAiProvider(state, dedicatedKey);
  if (
    !dedicated ||
    dedicated.baseId === 'claude-code-mcp' ||
    !isAiEntryFailoverEligible(dedicated, isDesktop)
  ) {
    return prioritizedBase;
  }
  return [dedicated, ...prioritizedBase.filter((e) => e.key !== dedicated.key)];
}

/**
 * 提取会话最近 30 秒的实时转写文本（含发言人声道标记 + 正在识别的实时草稿）。
 * 严格按时间窗口过滤，不按条数回退到久远内容。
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
    ...segments.map((s) => s.endMs),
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
  return lines.join('\n');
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
      .map((l) =>
        l
          .replace(/^[-*•#\s📍🔍💡🎯]+/, '')
          .replace(/^(?:画面定位|核心问题|建议动作|内容解读|关注要点)\s*[:：]\s*/, '')
          .trim(),
      )
      .find(Boolean);
    caption = (firstContent ?? '屏幕关键帧').slice(0, 24);
  }
  if (caption.length > 26) {
    caption = `${caption.slice(0, 24).trimEnd()}…`;
  }
  return { caption, analysis };
}

export function buildScreenAssistantPrompts(transcriptSnippet: string, glossaryBlock: string): {
  systemPrompt: string;
  userText: string;
} {
  const systemLines = [
    '你是实时会议与演示的视觉理解助手。请结合屏幕截图与最近一段语音转写上下文（如有），用简洁直白的中文直接解释当前内容在讲什么、核心含义与关键结论。',
    '要求：',
    '1. 聚焦「内容解释」而非「画面描述」：不要流水账式罗列屏幕里有哪些窗口、按钮、布局或图标，直接提炼画面中的核心信息、概念逻辑、数据含义或报错根因。',
    '2. 必须融合语音上下文：当提供了对话转写时，优先围绕发言人正在讨论的话题、疑问或重点来解读截图，把听到的内容与画面信息对应起来。',
    '3. 总字数控制在 160 字以内，适合悬浮窗 2–3 秒快速扫读；不要输出开场白或代码块外壳。',
    '严格按以下格式输出：',
    '图注：<15字以内概括核心主题，如“WAF 规则 942100 拦截原因”>',
    '💡 内容解读：<2–3句简洁解释当前画面与对话传达的核心意思、关键逻辑或原因>',
    '🎯 关注要点：<1–2句提炼最关键的结论、风险点或下一步动作>',
  ];
  if (glossaryBlock) {
    systemLines.push('', glossaryBlock);
  }

  const userText = transcriptSnippet
    ? `【最近语音转写上下文（请务必结合以下对话来解读截图）】\n${transcriptSnippet}\n\n【任务】\n请结合上述语音对话，简洁解释这张截图的核心内容与含义，不要只描述画面里出现了什么元素。`
    : '当前暂无语音转写上下文。请直接简洁解释这张截图的核心内容、关键逻辑或结论，不要只描述画面里出现了什么元素。';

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
 * 跨平台（Windows / macOS 14.2+ / Web）一键抓屏实时视觉分析核心入口：
 * 交互式框选抓屏 → 打包最近 30s 语音转写上下文 → 流式视觉分析 → 沉淀关键帧并支持图文战报总结。
 */
export async function triggerScreenCaptureAnalysis(): Promise<void> {
  if (captureInFlight) {
    showTransientScreenToast('正在分析上一张截图，请稍候…', 2000);
    return;
  }

  const bridge = getPlatformBridge();
  if (!bridge.startInteractiveSnip && !bridge.captureScreenKeyframe) {
    showTransientScreenToast('当前运行环境暂不支持抓屏分析');
    return;
  }

  const store = useAppStore.getState();
  const runtime = useRuntimeStore.getState();
  const visionChain = getEffectiveVisionAiChain(store, bridge.isDesktop);
  if (visionChain.length === 0) {
    const errMsg = '尚未配置可用 Model，请先前往「服务配置 → 大模型」完成配置';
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
  // 在触发框选截屏前即冻结目标会话、时间戳与近 30s 上下文，避免把拖拽选区期间的未来语音喂给模型
  const snapshotSession = resolveOrCreateTargetSession();
  const capturedTimestampMs =
    runtime.recordingStatus !== 'idle' && runtime.recordingSessionId === snapshotSession.id
      ? runtime.recordingDurationMs
      : snapshotSession.durationMs;
  const capturedTranscriptSnippet = extractRecentTranscriptSnippet(snapshotSession);
  let keyframeId: string | null = null;

  const isCardStillActive = (): boolean => {
    if (!keyframeId) return false;
    const cur = useRuntimeStore.getState().screenAssistant;
    if (!cur.visible || cur.keyframeId !== keyframeId) return false;
    const curSession = useAppStore.getState().sessions.find((s) => s.id === snapshotSession.id);
    if (!curSession) return false;
    return Boolean(curSession.keyframes?.some((k) => k.id === keyframeId));
  };

  try {
    const captured = bridge.startInteractiveSnip
      ? await bridge.startInteractiveSnip(snapshotSession.id)
      : await bridge.captureScreenKeyframe!(snapshotSession.id);
    if (!captured) {
      // 用户按 Esc、右键或关闭共享弹窗取消了本次抓屏，静默退出
      return;
    }

    // 框选返回后再次校验会话是否仍存在；若用户已删除该会话，立即清理孤儿图片并退出
    const latestSession = useAppStore
      .getState()
      .sessions.find((s) => s.id === snapshotSession.id);
    if (!latestSession) {
      void bridge.deleteKeyframeFile?.(captured.imagePath).catch(() => {});
      return;
    }

    const nextIndex =
      Math.max(
        0,
        ...(latestSession.keyframes ?? []).map((k, i) => k.index ?? i + 1),
      ) + 1;
    keyframeId = `kf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const activeKeyframeId = keyframeId;

    const initialKeyframe: SessionKeyframe = {
      id: activeKeyframeId,
      index: nextIndex,
      timestamp: capturedTimestampMs,
      capturedAt: Date.now(),
      imagePath: captured.imagePath,
      transcriptSnippet: capturedTranscriptSnippet,
      aiAnalysis: '',
      caption: `关键帧 #${nextIndex}`,
    };
    useAppStore.getState().addSessionKeyframe(snapshotSession.id, initialKeyframe);
    void persistSessionById(snapshotSession.id, bridge).catch(() => {});

    showTransientScreenToast(`📌 已捕获关键帧 #${nextIndex}，正在分析…`, 3200);

    const previewUrl = bridge.getLocalAssetUrl?.(captured.imagePath) || captured.base64DataUrl;
    runtime.setScreenAssistant({
      visible: true,
      collapsed: false,
      status: 'analyzing',
      keyframeId: activeKeyframeId,
      keyframeIndex: nextIndex,
      sessionId: snapshotSession.id,
      timestampMs: capturedTimestampMs,
      imagePreviewUrl: previewUrl,
      transcriptSnippet: capturedTranscriptSnippet,
      analysisText: '',
      caption: `关键帧 #${nextIndex}`,
      error: null,
    });

    // 桌面端通过独立置顶悬浮窗展开展示（保持字幕区既有展开态，不硬编码高度）
    if (bridge.isDesktop) {
      const keepExpanded = useRuntimeStore.getState().overlayExpanded;
      void bridge
        .setOverlayVisible(true, keepExpanded, computeVisionOverlayHeight(keepExpanded, true, false))
        .catch(() => {});
    }

    const glossaryEntries = resolveActiveGlossaryEntries({
      glossaryGroups: store.settings.glossaryGroups,
    });
    const glossaryBlock = buildGlossaryPromptBlock(glossaryEntries, 25);
    const { systemPrompt, userText } = buildScreenAssistantPrompts(
      capturedTranscriptSnippet,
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
            if (!isCardStillActive()) return;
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
    const stillHasKeyframe = Boolean(
      useAppStore
        .getState()
        .sessions.find((s) => s.id === snapshotSession.id)
        ?.keyframes?.some((k) => k.id === activeKeyframeId),
    );
    if (stillHasKeyframe) {
      useAppStore.getState().updateSessionKeyframe(snapshotSession.id, activeKeyframeId, {
        aiAnalysis: analysis,
        caption,
      });
      void persistSessionById(snapshotSession.id, bridge).catch(() => {});
    }

    if (isCardStillActive()) {
      useRuntimeStore.getState().setScreenAssistant({
        status: 'done',
        analysisText: analysis,
        caption,
        error: null,
      });
    }

    logInfo('summary', 'Screen keyframe analyzed and saved', {
      event: 'screen.analyze_done',
      sessionId: snapshotSession.id,
      data: {
        keyframeId: activeKeyframeId,
        platform: bridge.platformName,
        width: captured.width,
        height: captured.height,
        sizeBytes: captured.sizeBytes,
        hasTranscriptContext: Boolean(capturedTranscriptSnippet),
      },
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : '抓屏分析失败';
    logError('summary', `Screen capture analysis failed: ${errMsg}`, {
      event: 'screen.analyze_error',
      sessionId: snapshotSession.id,
    });
    if (!keyframeId || isCardStillActive()) {
      showTransientScreenToast(`抓屏分析失败：${errMsg}`, 4500);
      useRuntimeStore.getState().setScreenAssistant({
        visible: true,
        collapsed: false,
        status: 'error',
        sessionId: snapshotSession.id,
        error: errMsg,
      });
      if (bridge.isDesktop) {
        const keepExpanded = useRuntimeStore.getState().overlayExpanded;
        void bridge
          .setOverlayVisible(
            true,
            keepExpanded,
            computeVisionOverlayHeight(keepExpanded, true, false),
          )
          .catch(() => {});
      }
    }
  } finally {
    captureInFlight = false;
  }
}

export async function removeSessionKeyframe(sessionId: string, keyframe: SessionKeyframe): Promise<void> {
  const bridge = getPlatformBridge();
  useAppStore.getState().deleteSessionKeyframe(sessionId, keyframe.id);
  const runtime = useRuntimeStore.getState();
  if (runtime.screenAssistant.keyframeId === keyframe.id) {
    runtime.dismissScreenAssistant();
    if (bridge.isDesktop) {
      const keepExpanded = runtime.overlayExpanded;
      const shouldStayVisible = keepExpanded || runtime.recordingStatus !== 'idle';
      void bridge
        .setOverlayVisible(
          shouldStayVisible,
          keepExpanded,
          computeVisionOverlayHeight(keepExpanded, false, false),
        )
        .catch(() => {});
    }
  }
  void bridge.deleteKeyframeFile?.(keyframe.imagePath).catch(() => {});
  await persistSessionById(sessionId, bridge).catch(() => {});
}
