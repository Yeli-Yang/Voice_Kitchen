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

const MIN_BATCH_SEGMENTS = 6;
const MAX_BATCH_SEGMENTS = 10;
const BOUNDARY_WAIT_MS = 4_500;
const SLOW_SPEAKER_MAX_WAIT_MS = 22_000;
const CONTEXT_WINDOW_LIMIT = 3;
/** 整批待精修有效字数不足此阈值（如“好的”“收到”）时跳过原声 MP3 编码与上传，直接纯文本精修省 Token */
const MIN_AUDIO_REFINE_CHARS = 12;

interface SessionRefineState {
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  oldestUnrefinedAt: number;
  rerunRequested: boolean;
}

const sessionStates = new Map<string, SessionRefineState>();

function getOrCreateState(sessionId: string): SessionRefineState {
  let st = sessionStates.get(sessionId);
  if (!st) {
    st = {
      timer: null,
      inFlight: false,
      oldestUnrefinedAt: 0,
      rerunRequested: false,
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
 * 若中间夹杂用户手动编辑过的切片，仅从其后开始精修，绝不跨越修改用户内容。
 */
export function selectRefinementWindow(segments: TranscriptSegment[]): {
  contextSegments: TranscriptSegment[];
  targetSegments: TranscriptSegment[];
} {
  let startIdx = segments.length;
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i];
    if (seg.speakerId === 'system' || seg.refined || seg.userEdited) {
      break;
    }
    startIdx = i;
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

async function runRefinementPass(
  sessionId: string,
  flushAll: boolean,
  onPersist?: (sessionId: string) => void,
): Promise<void> {
  const st = getOrCreateState(sessionId);
  if (st.inFlight) {
    st.rerunRequested = true;
    return;
  }

  const state = useAppStore.getState();
  if (!(state.settings.liveRefinementEnabled ?? true)) {
    return;
  }

  const bridge = getPlatformBridge();
  const aiChain = getRefinementAiChain(state, bridge.isDesktop);
  if (aiChain.length === 0) {
    return;
  }

  const session = state.sessions.find((s) => s.id === sessionId);
  if (!session) return;

  const { contextSegments, targetSegments } = selectRefinementWindow(session.segments);
  if (targetSegments.length === 0) {
    st.oldestUnrefinedAt = 0;
    return;
  }
  if (!flushAll && targetSegments.length === 1 && Date.now() - st.oldestUnrefinedAt < SLOW_SPEAKER_MAX_WAIT_MS) {
    return;
  }

  st.inFlight = true;
  st.rerunRequested = false;

  try {
    const glossaryEntries = resolveActiveGlossaryEntries({
      glossaryGroups: state.settings.glossaryGroups,
    });
    const translateTo = state.settings.liveTranslateEnabled
      ? state.settings.targetLanguage
      : undefined;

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

    const { result: items } = await executeFailoverChain({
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
            targetLanguage: translateTo,
            glossaryEntries,
            flushAll,
            audio: audioEnabled && item.aiMultimodal ? encodedAudio : undefined,
          },
        ),
    });

    const operations = items.map((item) => ({
      replaceIds: item.sourceIds,
      text: item.text,
      translation: translateTo ? item.translation : undefined,
      markRefined: flushAll ? true : !item.pendingTail,
    }));

    if (operations.length > 0) {
      useAppStore.getState().applySegmentRefinement(sessionId, operations);
      onPersist?.(sessionId);
    }

    // 重置未精修计时起点
    const afterSession = useAppStore.getState().sessions.find((s) => s.id === sessionId);
    const remaining = afterSession ? selectRefinementWindow(afterSession.segments).targetSegments : [];
    st.oldestUnrefinedAt = remaining.length > 0 ? Date.now() : 0;
  } catch (err) {
    // 精修失败绝不影响原始 STT 草稿与快译
    logWarn('summary', `Live transcript refinement skipped: ${err instanceof Error ? err.message : String(err)}`, {
      event: 'stt.refine_skipped',
      sessionId,
    });
  } finally {
    st.inFlight = false;
    if (st.rerunRequested) {
      st.rerunRequested = false;
      scheduleLiveRefinement(sessionId, onPersist);
    }
  }
}

export function scheduleLiveRefinement(
  sessionId: string,
  onPersist?: (sessionId: string) => void,
): void {
  const state = useAppStore.getState();
  if (!(state.settings.liveRefinementEnabled ?? true)) return;
  const bridge = getPlatformBridge();
  if (getRefinementAiChain(state, bridge.isDesktop).length === 0) return;

  const session = state.sessions.find((s) => s.id === sessionId);
  if (!session) return;

  const st = getOrCreateState(sessionId);
  const { targetSegments } = selectRefinementWindow(session.segments);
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
    void runRefinementPass(sessionId, false, onPersist);
    return;
  }

  const delayMs =
    targetSegments.length >= MIN_BATCH_SEGMENTS
      ? BOUNDARY_WAIT_MS
      : Math.max(1000, SLOW_SPEAKER_MAX_WAIT_MS - (Date.now() - st.oldestUnrefinedAt));

  clearTimer(st);
  st.timer = setTimeout(() => {
    st.timer = null;
    void runRefinementPass(sessionId, false, onPersist);
  }, delayMs);
}

export async function flushLiveRefinement(
  sessionId: string,
  onPersist?: (sessionId: string) => void,
): Promise<void> {
  const st = sessionStates.get(sessionId);
  if (st) {
    clearTimer(st);
  }
  await runRefinementPass(sessionId, true, onPersist);
  sessionStates.delete(sessionId);
  clearRefinementPcmBuffer(sessionId);
}

export function clearLiveRefinement(sessionId: string): void {
  const st = sessionStates.get(sessionId);
  if (st) {
    clearTimer(st);
    sessionStates.delete(sessionId);
  }
  clearRefinementPcmBuffer(sessionId);
}
