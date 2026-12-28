import { resolveActiveGlossaryEntries } from '../../config/glossaries';
import { useAppStore } from '../../store/app-store';
import type { TranscriptSegment } from '../../types/domain';
import { refineTranscriptWindow } from '../ai/transcript-refiner';
import { executeFailoverChain } from '../failover';
import { logWarn } from '../logger';
import { getPlatformBridge } from '../platform';
import {
  clearRefinementPcmBuffer,
  sliceRefinementMp3,
  type RefinementAudioTrack,
} from './pcm-ring-buffer';
import {
  getEffectiveAiChain,
  isAiEntryFailoverEligible,
  resolveAiProvider,
  type ResolvedAiProvider,
} from '../provider-registry';

const TERMINAL_PUNCTUATION_RE = /[。！？.!?…]+["'”’）)]*\s*$/;

const MIN_BATCH_SEGMENTS = 4;
const MAX_BATCH_SEGMENTS = 6;
const MAX_BACKLOG_SEGMENTS = MAX_BATCH_SEGMENTS * 3;
const MAX_SEGMENT_ATTEMPTS = 2;
const REFINE_REQUEST_TIMEOUT_MS = 25_000;
const BOUNDARY_WAIT_MS = 3_500;
const SLOW_SPEAKER_MAX_WAIT_MS = 15_000;
const CONTEXT_WINDOW_LIMIT = 3;
/** 整批待精修有效字数不足此阈值（如“好的”“收到”）时跳过原声 MP3 编码与上传，直接纯文本精修省 Token */
const MIN_AUDIO_REFINE_CHARS = 12;

export interface RefinedRetranslateItem {
  segmentId: string;
  text: string;
  startMs: number;
}

export type OnRefinedRetranslate = (
  sessionId: string,
  items: RefinedRetranslateItem[],
) => void;

interface SessionRefineState {
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  inFlightPromise: Promise<void> | null;
  flushing: boolean;
  closed: boolean;
  oldestUnrefinedAt: number;
  rerunRequested: boolean;
  /** 本次会话中已多次失败或被模型漏掉/校验拒掉的切片 ID，跳过以避免队头死锁卡死后续整场精修 */
  skippedIds: Set<string>;
  /** 记录每条切片参与精修的尝试次数 */
  attemptsById: Map<string, number>;
}

const sessionStates = new Map<string, SessionRefineState>();

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function getOrCreateState(sessionId: string): SessionRefineState {
  let st = sessionStates.get(sessionId);
  if (!st) {
    st = {
      timer: null,
      inFlight: false,
      inFlightPromise: null,
      flushing: false,
      closed: false,
      oldestUnrefinedAt: 0,
      rerunRequested: false,
      skippedIds: new Set<string>(),
      attemptsById: new Map<string, number>(),
    };
    sessionStates.set(sessionId, st);
  }
  return st;
}

function clearTimer(st: SessionRefineState): void {
  if (st.timer) {
    clearTimeout(st.timer);
    st.timer = null;
  }
}

export function getRefinementAiChain(
  state: ReturnType<typeof useAppStore.getState>,
  isDesktop: boolean,
): ResolvedAiProvider[] {
  const baseChain = getEffectiveAiChain(state, isDesktop).filter(
    (entry) => entry.baseId !== 'claude-code-mcp',
  );
  const dedicatedKey = state.settings.translationAiProviderKey?.trim();
  const dedicatedRaw = dedicatedKey ? resolveAiProvider(state, dedicatedKey) : null;
  const dedicated =
    dedicatedRaw &&
    dedicatedRaw.baseId !== 'claude-code-mcp' &&
    isAiEntryFailoverEligible(dedicatedRaw, isDesktop)
      ? dedicatedRaw
      : null;

  const preferAudio = state.settings.liveRefinementAudioEnabled ?? true;
  if (preferAudio) {
    // 自动择优复用：优先「实时翻译首选 Model」（若支持音频多模态），否则用「主用 Model」（若支持音频多模态）
    if (dedicated?.aiMultimodal) {
      return [dedicated, ...baseChain.filter((e) => e.key !== dedicated.key)];
    }
    const primary = baseChain[0];
    if (primary?.aiMultimodal) {
      return dedicated && dedicated.key !== primary.key
        ? [primary, dedicated, ...baseChain.slice(1).filter((e) => e.key !== dedicated.key)]
        : baseChain;
    }
  }

  if (!dedicated) return baseChain;
  return [dedicated, ...baseChain.filter((e) => e.key !== dedicated.key)];
}

export function hasAudioMultimodalRefiner(
  state: ReturnType<typeof useAppStore.getState>,
  isDesktop: boolean,
): boolean {
  if (!(state.settings.liveRefinementEnabled ?? true)) return false;
  if (!(state.settings.liveRefinementAudioEnabled ?? true)) return false;
  return getRefinementAiChain(state, isDesktop).some((entry) => entry.aiMultimodal);
}

export function selectRefinementAudioTrack(
  targetSegments: TranscriptSegment[],
): { track: RefinementAudioTrack; label: string } {
  const allMe = targetSegments.length > 0 && targetSegments.every((s) => s.speakerRole === 'me');
  if (allMe) {
    return { track: 'mic', label: '我方麦克风独立声道' };
  }
  const allRemote =
    targetSegments.length > 0 && targetSegments.every((s) => s.speakerRole === 'remote');
  if (allRemote) {
    return { track: 'sys', label: '对方系统音独立声道' };
  }
  return { track: 'mixed', label: '双轨混合人声' };
}

/**
 * 提取会话末尾连续待精修切片及其紧邻的已精修上文。
 * - 若中间夹杂用户手动编辑过的切片或已跳过切片，仅从其后开始精修，绝不跨越修改用户内容或死磕毒切片；
 * - 若因网络断连积压超过 20 句，自动快进至最新 20 句，确保慢轨始终紧跟实时语音与 75 秒原声窗。
 */
export function selectRefinementWindow(
  segments: TranscriptSegment[],
  skippedIds?: ReadonlySet<string>,
): {
  contextSegments: TranscriptSegment[];
  targetSegments: TranscriptSegment[];
} {
  let startIdx = segments.length;
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i];
    if (
      seg.speakerId === 'system' ||
      seg.refined ||
      seg.userEdited ||
      skippedIds?.has(seg.id)
    ) {
      break;
    }
    startIdx = i;
  }

  if (segments.length - startIdx > MAX_BACKLOG_SEGMENTS) {
    startIdx = segments.length - MAX_BACKLOG_SEGMENTS;
  }

  const targetSegments = segments.slice(startIdx).slice(0, MAX_BATCH_SEGMENTS);
  if (targetSegments.length === 0) {
    return { contextSegments: [], targetSegments: [] };
  }

  const contextSegments: TranscriptSegment[] = [];
  for (let i = startIdx - 1; i >= 0 && contextSegments.length < CONTEXT_WINDOW_LIMIT; i--) {
    const seg = segments[i];
    if (seg.speakerId === 'system') continue;
    contextSegments.unshift(seg);
  }

  return { contextSegments, targetSegments };
}

/**
 * 判断当前待精修切片是否具备自然句尾/换人边界，避免在说话人半句话正中间触发精修。
 */
export function shouldTriggerRefinementNow(
  targetSegments: TranscriptSegment[],
  oldestUnrefinedAt: number,
  now = Date.now(),
): boolean {
  if (targetSegments.length === 0) return false;
  if (targetSegments.length >= MAX_BATCH_SEGMENTS) return true;
  const ageMs = oldestUnrefinedAt > 0 ? now - oldestUnrefinedAt : 0;
  if (ageMs >= SLOW_SPEAKER_MAX_WAIT_MS) return true;
  if (targetSegments.length < MIN_BATCH_SEGMENTS) return false;

  const last = targetSegments[targetSegments.length - 1];
  const prev = targetSegments[targetSegments.length - 2];
  const hasSpeakerSwitchAtTail =
    Boolean(prev) &&
    (prev.speakerId !== last.speakerId || prev.speakerRole !== last.speakerRole);
  if (hasSpeakerSwitchAtTail) return true;

  return TERMINAL_PUNCTUATION_RE.test(last.text.trim());
}

function runRefinementPass(
  sessionId: string,
  flushAll: boolean,
  onPersist?: (sessionId: string) => void,
  onRetranslate?: OnRefinedRetranslate,
): Promise<void> {
  const st = getOrCreateState(sessionId);
  if (st.closed || (!flushAll && st.flushing)) {
    return Promise.resolve();
  }
  if (st.inFlight) {
    if (!flushAll && !st.flushing && !st.closed) {
      st.rerunRequested = true;
    }
    return st.inFlightPromise ?? Promise.resolve();
  }

  const state = useAppStore.getState();
  if (!(state.settings.liveRefinementEnabled ?? true)) {
    return Promise.resolve();
  }

  const bridge = getPlatformBridge();
  const aiChain = getRefinementAiChain(state, bridge.isDesktop);
  if (aiChain.length === 0) {
    return Promise.resolve();
  }

  const session = state.sessions.find((s) => s.id === sessionId);
  if (!session) return Promise.resolve();

  const { contextSegments, targetSegments } = selectRefinementWindow(
    session.segments,
    st.skippedIds,
  );
  if (targetSegments.length === 0) {
    st.oldestUnrefinedAt = 0;
    return Promise.resolve();
  }
  if (!flushAll && targetSegments.length === 1 && Date.now() - st.oldestUnrefinedAt < SLOW_SPEAKER_MAX_WAIT_MS) {
    return Promise.resolve();
  }

  const expectedTexts: Record<string, string> = Object.fromEntries(
    targetSegments.map((s) => [s.id, s.text]),
  );

  st.inFlight = true;
  st.rerunRequested = false;

  for (const seg of targetSegments) {
    st.attemptsById.set(seg.id, (st.attemptsById.get(seg.id) ?? 0) + 1);
  }

  const task = (async () => {
    try {
      const glossaryEntries = resolveActiveGlossaryEntries({
        glossaryGroups: state.settings.glossaryGroups,
      });
      const liveTranslateEnabled = state.settings.liveTranslateEnabled;

      const audioEnabled = state.settings.liveRefinementAudioEnabled ?? true;
      const totalTargetChars = targetSegments.reduce(
        (sum, s) => sum + s.text.replace(/[\s，。！？,.!?、；;：:]/g, '').length,
        0,
      );
      let encodedAudio: { bytes: Uint8Array; format: 'mp3'; trackLabel: string } | undefined;
      if (
        audioEnabled &&
        totalTargetChars >= MIN_AUDIO_REFINE_CHARS &&
        aiChain.some((entry) => entry.aiMultimodal)
      ) {
        const windowStartMs = Math.min(...targetSegments.map((s) => s.startMs));
        const windowEndMs = Math.max(...targetSegments.map((s) => s.endMs));
        const { track, label } = selectRefinementAudioTrack(targetSegments);
        try {
          const sliced = await sliceRefinementMp3(sessionId, windowStartMs, windowEndMs, track);
          if (sliced && sliced.bytes.byteLength > 0) {
            encodedAudio = {
              bytes: sliced.bytes,
              format: 'mp3',
              trackLabel: label,
            };
          }
        } catch (err) {
          logWarn(
            'summary',
            `Live refinement audio slice skipped, falling back to text-only: ${err instanceof Error ? err.message : String(err)}`,
            { event: 'stt.refine_audio_slice_skipped', sessionId },
          );
        }
      }

      const { result: items } = await withTimeout(
        executeFailoverChain({
          items: aiChain,
          getLabel: (item) => item.name,
          run: (item) =>
            refineTranscriptWindow(
              {
                providerId: item.baseId,
                config: item.config,
                bridge,
                allowThinking: false,
              },
              {
                contextSegments,
                targetSegments,
                // 慢轨专注原声合句纠错，不输出 translation（输出 Token 减半、速度翻倍）；仅改动/合句条目异步交给快译队列重翻
                targetLanguage: undefined,
                glossaryEntries,
                flushAll,
                audio: audioEnabled && item.aiMultimodal ? encodedAudio : undefined,
              },
            ),
        }),
        REFINE_REQUEST_TIMEOUT_MS,
        '慢轨精修请求超时',
      );

      const prevById = new Map(targetSegments.map((s) => [s.id, s]));
      const operations = items.map((item) => ({
        replaceIds: item.sourceIds,
        text: item.text,
        markRefined: flushAll ? true : !item.pendingTail,
      }));

      if (operations.length > 0) {
        useAppStore.getState().applySegmentRefinement(sessionId, operations, expectedTexts);
        onPersist?.(sessionId);

        if (liveTranslateEnabled && onRetranslate) {
          const latestAfter = useAppStore.getState().sessions.find((s) => s.id === sessionId);
          const latestById = new Map((latestAfter?.segments ?? []).map((s) => [s.id, s]));
          const changedForRetranslate: RefinedRetranslateItem[] = [];
          for (const op of operations) {
            const anchor = prevById.get(op.replaceIds[0]);
            if (!anchor) continue;
            const applied = latestById.get(anchor.id);
            if (!applied || applied.text.trim() !== op.text.trim()) continue;
            const merged = op.replaceIds.length > 1;
            const textChanged = op.text.trim() !== anchor.text.trim();
            if (merged || textChanged) {
              changedForRetranslate.push({
                segmentId: anchor.id,
                text: op.text.trim(),
                startMs: anchor.startMs,
              });
            }
          }
          if (changedForRetranslate.length > 0) {
            onRetranslate(sessionId, changedForRetranslate);
          }
        }
      }

      // 防队头死锁：被模型漏掉、被防跨人/防乱序拦截、或多次仍未定稿的切片超过重试上限后自动跳过，确保后续字幕持续精修
      const pendingTailIds = new Set<string>(
        !flushAll
          ? items.filter((item) => item.pendingTail).flatMap((item) => item.sourceIds)
          : [],
      );
      const afterSession = useAppStore.getState().sessions.find((s) => s.id === sessionId);
      const afterById = new Map((afterSession?.segments ?? []).map((s) => [s.id, s]));
      for (const seg of targetSegments) {
        const updated = afterById.get(seg.id);
        if (!updated || updated.refined) {
          st.attemptsById.delete(seg.id);
          continue;
        }
        // 若在途期间被新语音拼接改写了原文（expectedTexts 拦截），不算毒切片，重置重试次数留待下一轮精修
        if (updated.text !== expectedTexts[seg.id]) {
          st.attemptsById.delete(seg.id);
          continue;
        }
        if (pendingTailIds.has(seg.id)) {
          // 合法的未说完句尾留到下一批合并，但仍受最大尝试次数兜底防永久滞留
          if ((st.attemptsById.get(seg.id) ?? 0) >= MAX_SEGMENT_ATTEMPTS + 1) {
            st.skippedIds.add(seg.id);
            st.attemptsById.delete(seg.id);
          }
          continue;
        }
        if ((st.attemptsById.get(seg.id) ?? 0) >= MAX_SEGMENT_ATTEMPTS) {
          st.skippedIds.add(seg.id);
          st.attemptsById.delete(seg.id);
        }
      }

      // 重置未精修计时起点；若后方仍有完整批次积压则立刻继续推进
      const remaining = afterSession
        ? selectRefinementWindow(afterSession.segments, st.skippedIds).targetSegments
        : [];
      st.oldestUnrefinedAt = remaining.length > 0 ? Date.now() : 0;
      if (!flushAll && !st.flushing && !st.closed && remaining.length >= MAX_BATCH_SEGMENTS) {
        st.rerunRequested = true;
      }
    } catch (err) {
      // 单批连续失败达上限后跳过该批队头，绝不因单点失败锁死后续整场精修
      for (const seg of targetSegments) {
        if ((st.attemptsById.get(seg.id) ?? 0) >= MAX_SEGMENT_ATTEMPTS) {
          st.skippedIds.add(seg.id);
          st.attemptsById.delete(seg.id);
        }
      }
      // 精修失败绝不影响原始 STT 草稿与快译
      logWarn('summary', `Live transcript refinement skipped: ${err instanceof Error ? err.message : String(err)}`, {
        event: 'stt.refine_skipped',
        sessionId,
      });
    } finally {
      st.inFlight = false;
      st.inFlightPromise = null;
      const isCurrent = sessionStates.get(sessionId) === st;
      if (isCurrent && !st.flushing && !st.closed && st.rerunRequested) {
        st.rerunRequested = false;
        scheduleLiveRefinement(sessionId, onPersist, onRetranslate);
      } else {
        st.rerunRequested = false;
      }
    }
  })();

  st.inFlightPromise = task;
  return task;
}

export function scheduleLiveRefinement(
  sessionId: string,
  onPersist?: (sessionId: string) => void,
  onRetranslate?: OnRefinedRetranslate,
): void {
  const state = useAppStore.getState();
  if (!(state.settings.liveRefinementEnabled ?? true)) return;
  const bridge = getPlatformBridge();
  if (getRefinementAiChain(state, bridge.isDesktop).length === 0) return;

  const session = state.sessions.find((s) => s.id === sessionId);
  if (!session) return;

  const st = getOrCreateState(sessionId);
  if (st.flushing || st.closed) return;
  const { targetSegments } = selectRefinementWindow(session.segments, st.skippedIds);
  if (targetSegments.length === 0) {
    clearTimer(st);
    st.oldestUnrefinedAt = 0;
    return;
  }
  if (st.oldestUnrefinedAt === 0) {
    st.oldestUnrefinedAt = Date.now();
  }

  if (shouldTriggerRefinementNow(targetSegments, st.oldestUnrefinedAt)) {
    clearTimer(st);
    void runRefinementPass(sessionId, false, onPersist, onRetranslate);
    return;
  }

  const delayMs =
    targetSegments.length >= MIN_BATCH_SEGMENTS
      ? BOUNDARY_WAIT_MS
      : Math.max(1000, SLOW_SPEAKER_MAX_WAIT_MS - (Date.now() - st.oldestUnrefinedAt));

  clearTimer(st);
  st.timer = setTimeout(() => {
    st.timer = null;
    void runRefinementPass(sessionId, false, onPersist, onRetranslate);
  }, delayMs);
}

export async function flushLiveRefinement(
  sessionId: string,
  onPersist?: (sessionId: string) => void,
  onRetranslate?: OnRefinedRetranslate,
  options?: { finalClose?: boolean },
): Promise<void> {
  const finalClose = options?.finalClose ?? true;
  const existing = sessionStates.get(sessionId);
  if (existing) {
    clearTimer(existing);
    existing.flushing = true;
    existing.rerunRequested = false;
    if (existing.inFlightPromise) {
      await existing.inFlightPromise.catch(() => {});
    }
    if (existing.closed || sessionStates.get(sessionId) !== existing) {
      return;
    }
    try {
      await runRefinementPass(sessionId, true, onPersist, onRetranslate).catch(() => {});
    } finally {
      if (finalClose) {
        if (sessionStates.get(sessionId) === existing) {
          sessionStates.delete(sessionId);
        }
        clearRefinementPcmBuffer(sessionId);
      } else if (sessionStates.get(sessionId) === existing && !existing.closed) {
        existing.flushing = false;
        existing.oldestUnrefinedAt = 0;
      }
    }
    return;
  }

  const flushSt = getOrCreateState(sessionId);
  flushSt.flushing = true;
  try {
    await runRefinementPass(sessionId, true, onPersist, onRetranslate).catch(() => {});
  } finally {
    if (finalClose) {
      if (sessionStates.get(sessionId) === flushSt) {
        sessionStates.delete(sessionId);
      }
      clearRefinementPcmBuffer(sessionId);
    } else if (sessionStates.get(sessionId) === flushSt && !flushSt.closed) {
      flushSt.flushing = false;
      flushSt.oldestUnrefinedAt = 0;
    }
  }
}

export function clearLiveRefinement(sessionId: string): void {
  const st = sessionStates.get(sessionId);
  if (st) {
    clearTimer(st);
    st.closed = true;
    st.flushing = true;
    st.rerunRequested = false;
    sessionStates.delete(sessionId);
  }
  clearRefinementPcmBuffer(sessionId);
}
