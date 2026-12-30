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

export interface RefinementTimingProfile {
  minBatchSegments: number;
  immediateBatchSegments: number;
  maxBatchSegments: number;
  maxBacklogSegments: number;
  boundaryWaitMs: number;
  slowSpeakerMaxWaitMs: number;
}

/** 原声多模态校准节拍：攒够 4–6 句再编码上传短 MP3，节省音频 Token 并严控 75s 环形缓冲对齐 */
export const AUDIO_REFINEMENT_PROFILE: RefinementTimingProfile = {
  minBatchSegments: 4,
  immediateBatchSegments: 6,
  maxBatchSegments: 6,
  maxBacklogSegments: 18,
  boundaryWaitMs: 3_500,
  slowSpeakerMaxWaitMs: 15_000,
};

/** 纯文本大模型精修节拍：无 MP3 上传开销，更早触发、更短等待，积压时单批最多 8 句快速消化且不易丢中段 */
export const TEXT_REFINEMENT_PROFILE: RefinementTimingProfile = {
  minBatchSegments: 2,
  immediateBatchSegments: 4,
  maxBatchSegments: 8,
  maxBacklogSegments: 60,
  boundaryWaitMs: 1_200,
  slowSpeakerMaxWaitMs: 5_000,
};

const MAX_SEGMENT_ATTEMPTS = 3;
/** 单步原声多模态精修独立超时（避免音频卡顿吃光整条链超时，确保及时触发第一层纯文本降级） */
export const AUDIO_REFINE_STEP_TIMEOUT_MS = 18_000;
/** 单步纯文本精修独立超时（确保单模型超时后及时触发第二层切换下一个候选大模型） */
export const TEXT_REFINE_STEP_TIMEOUT_MS = 15_000;
/** 同一模型原声精修连续失败达此阈值后，本场自动熔断其音频通道并直走纯文本精修 */
const MAX_CONSECUTIVE_AUDIO_FAILURES = 2;
const DETERMINISTIC_AUDIO_UNSUPPORTED_RE =
  /(?:400|404|415|422|input_audio|audio_format|invalid.*audio|unsupported.*audio|modality|modalities|inlineData|unsupported media|does not support|not supported|暂不支持音频)/i;
const ERROR_RETRY_BACKOFF_MS = 1_500;
const MAX_FLUSH_PASSES = 10;
const MAX_CONSECUTIVE_FLUSH_FAILURES = 2;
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
  inFlightPromise: Promise<boolean> | null;
  flushing: boolean;
  closed: boolean;
  oldestUnrefinedId: string | null;
  oldestUnrefinedAt: number;
  rerunRequested: boolean;
  /** 本次会话中已多次失败或被模型漏掉/校验拒掉的切片 ID，跳过以避免队头死锁卡死后续整场精修 */
  skippedIds: Set<string>;
  /** 记录每条切片参与精修的尝试次数 */
  attemptsById: Map<string, number>;
  /** 本次会话中原声多模态通道已熔断的服务商 key（熔断后该模型直接走纯文本精修，不再反复撞墙） */
  audioDisabledKeys: Set<string>;
  /** 记录各服务商原声多模态通道连续失败次数 */
  audioFailureStreak: Map<string, number>;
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
      oldestUnrefinedId: null,
      oldestUnrefinedAt: 0,
      rerunRequested: false,
      skippedIds: new Set<string>(),
      attemptsById: new Map<string, number>(),
      audioDisabledKeys: new Set<string>(),
      audioFailureStreak: new Map<string, number>(),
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

export function getRefinementTimingProfile(
  state: ReturnType<typeof useAppStore.getState>,
  isDesktop: boolean,
  audioDisabledKeys?: ReadonlySet<string>,
): RefinementTimingProfile {
  if (!(state.settings.liveRefinementEnabled ?? true)) return TEXT_REFINEMENT_PROFILE;
  if (!(state.settings.liveRefinementAudioEnabled ?? true)) return TEXT_REFINEMENT_PROFILE;
  const hasHealthyAudio = getRefinementAiChain(state, isDesktop).some(
    (entry) => entry.aiMultimodal && !audioDisabledKeys?.has(entry.key),
  );
  return hasHealthyAudio ? AUDIO_REFINEMENT_PROFILE : TEXT_REFINEMENT_PROFILE;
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

export interface RefinementWindowResult {
  contextSegments: TranscriptSegment[];
  targetSegments: TranscriptSegment[];
  /** 当前连续段右侧紧邻已精修/用户编辑/已跳过/系统屏障（属于中段闭合空洞，不会再拼接新尾句，应立刻精修） */
  boundedByBarrier: boolean;
  /** 本次符合条件的全部待精修句数（超过本批上限时用于判断是否需立即连续消化） */
  totalEligibleCount: number;
}

function isSegmentRefinementEligible(
  seg: TranscriptSegment,
  skippedIds?: ReadonlySet<string>,
): boolean {
  return (
    seg.speakerId !== 'system' &&
    !seg.refined &&
    !seg.userEdited &&
    !skippedIds?.has(seg.id)
  );
}

/**
 * 正向提取最早一段连续待精修切片及其紧邻上文：
 * - 正向扫描彻底消除旧版反向扫描遇到已精修/已跳过/用户编辑切片就 break 导致的「中段永久漏精修」问题；
 * - 绝不跨越用户手动编辑、已跳过或系统提示切片合并；
 * - 若因网络断连积压超过上限（原声模式 18 句 / 纯文本模式 60 句），快进至最新窗口防止无限滞后。
 */
export function selectRefinementWindow(
  segments: TranscriptSegment[],
  skippedIds?: ReadonlySet<string>,
  options?: Pick<RefinementTimingProfile, 'maxBatchSegments' | 'maxBacklogSegments'>,
): RefinementWindowResult {
  const maxBatch = options?.maxBatchSegments ?? AUDIO_REFINEMENT_PROFILE.maxBatchSegments;
  const maxBacklog = options?.maxBacklogSegments ?? AUDIO_REFINEMENT_PROFILE.maxBacklogSegments;

  const eligibleIndices: number[] = [];
  for (let i = 0; i < segments.length; i++) {
    if (isSegmentRefinementEligible(segments[i], skippedIds)) {
      eligibleIndices.push(i);
    }
  }

  if (eligibleIndices.length === 0) {
    return {
      contextSegments: [],
      targetSegments: [],
      boundedByBarrier: false,
      totalEligibleCount: 0,
    };
  }

  const trimmedEligible =
    eligibleIndices.length > maxBacklog
      ? eligibleIndices.slice(eligibleIndices.length - maxBacklog)
      : eligibleIndices;

  const startIdx = trimmedEligible[0];
  const targetSegments: TranscriptSegment[] = [];
  let cursor = startIdx;
  while (cursor < segments.length && targetSegments.length < maxBatch) {
    const seg = segments[cursor];
    if (!isSegmentRefinementEligible(seg, skippedIds)) {
      break;
    }
    targetSegments.push(seg);
    cursor += 1;
  }

  const boundedByBarrier = cursor < segments.length && targetSegments.length < maxBatch;

  const contextSegments: TranscriptSegment[] = [];
  for (let i = startIdx - 1; i >= 0 && contextSegments.length < CONTEXT_WINDOW_LIMIT; i--) {
    const seg = segments[i];
    if (seg.speakerId === 'system') continue;
    contextSegments.unshift(seg);
  }

  return {
    contextSegments,
    targetSegments,
    boundedByBarrier,
    totalEligibleCount: trimmedEligible.length,
  };
}

/**
 * 判断当前待精修切片是否具备触发条件（满批 / 中段闭合空洞 / 超时 / 具备自然句尾或换人边界）。
 */
export function shouldTriggerRefinementNow(
  targetSegments: TranscriptSegment[],
  oldestUnrefinedAt: number,
  now = Date.now(),
  options?: {
    profile?: RefinementTimingProfile;
    boundedByBarrier?: boolean;
    totalEligibleCount?: number;
  },
): boolean {
  if (targetSegments.length === 0) return false;
  const profile = options?.profile ?? AUDIO_REFINEMENT_PROFILE;
  if (options?.boundedByBarrier) return true;
  if ((options?.totalEligibleCount ?? targetSegments.length) > targetSegments.length) return true;
  if (targetSegments.length >= profile.immediateBatchSegments) return true;
  const ageMs = oldestUnrefinedAt > 0 ? now - oldestUnrefinedAt : 0;
  if (ageMs >= profile.slowSpeakerMaxWaitMs) return true;
  if (targetSegments.length < profile.minBatchSegments) return false;

  const last = targetSegments[targetSegments.length - 1];
  const prev = targetSegments[targetSegments.length - 2];
  const hasSpeakerSwitchAtTail =
    Boolean(prev) &&
    (prev.speakerId !== last.speakerId || prev.speakerRole !== last.speakerRole);
  if (hasSpeakerSwitchAtTail) return true;

  return TERMINAL_PUNCTUATION_RE.test(last.text.trim());
}

function updateOldestUnrefinedClock(
  st: SessionRefineState,
  targetSegments: TranscriptSegment[],
  now = Date.now(),
): void {
  if (targetSegments.length === 0) {
    st.oldestUnrefinedId = null;
    st.oldestUnrefinedAt = 0;
    return;
  }
  const headId = targetSegments[0].id;
  if (st.oldestUnrefinedId !== headId || st.oldestUnrefinedAt === 0) {
    st.oldestUnrefinedId = headId;
    st.oldestUnrefinedAt = now;
  }
}

function runRefinementPass(
  sessionId: string,
  flushAll: boolean,
  onPersist?: (sessionId: string) => void,
  onRetranslate?: OnRefinedRetranslate,
): Promise<boolean> {
  const st = getOrCreateState(sessionId);
  if (st.closed || (!flushAll && st.flushing)) {
    return Promise.resolve(false);
  }
  if (st.inFlight) {
    if (!flushAll && !st.flushing && !st.closed) {
      st.rerunRequested = true;
    }
    return st.inFlightPromise ?? Promise.resolve(false);
  }

  const state = useAppStore.getState();
  if (!(state.settings.liveRefinementEnabled ?? true)) {
    return Promise.resolve(false);
  }

  const bridge = getPlatformBridge();
  const aiChain = getRefinementAiChain(state, bridge.isDesktop);
  if (aiChain.length === 0) {
    return Promise.resolve(false);
  }

  const session = state.sessions.find((s) => s.id === sessionId);
  if (!session) return Promise.resolve(false);

  const profile = getRefinementTimingProfile(state, bridge.isDesktop, st.audioDisabledKeys);
  const window = selectRefinementWindow(session.segments, st.skippedIds, profile);
  const { contextSegments, targetSegments } = window;
  if (targetSegments.length === 0) {
    updateOldestUnrefinedClock(st, []);
    return Promise.resolve(false);
  }
  updateOldestUnrefinedClock(st, targetSegments);
  if (
    !flushAll &&
    !window.boundedByBarrier &&
    window.totalEligibleCount <= 1 &&
    targetSegments.length === 1 &&
    Date.now() - st.oldestUnrefinedAt < profile.slowSpeakerMaxWaitMs
  ) {
    return Promise.resolve(false);
  }

  const expectedTexts: Record<string, string> = Object.fromEntries(
    targetSegments.map((s) => [s.id, s.text]),
  );

  st.inFlight = true;
  st.rerunRequested = false;

  for (const seg of targetSegments) {
    st.attemptsById.set(seg.id, (st.attemptsById.get(seg.id) ?? 0) + 1);
  }

  let passErrored = false;

  const task = (async (): Promise<boolean> => {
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
      const hasHealthyAudioCandidate = aiChain.some(
        (entry) => entry.aiMultimodal && !st.audioDisabledKeys.has(entry.key),
      );
      let encodedAudio: { bytes: Uint8Array; format: 'mp3'; trackLabel: string } | undefined;
      if (
        audioEnabled &&
        totalTargetChars >= MIN_AUDIO_REFINE_CHARS &&
        hasHealthyAudioCandidate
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

      // 两层独立超时 + 显式降级编排：
      // - 第一层（同模型：原声多模态 → 纯文本精修）：原声超时/报错/空结果时立刻切换同模型纯文本（优先用快捷 translationModel），
      //   同时按确定性不支持报错或连续失败次数做本场会话级音频熔断，避免后续批次反复撞墙；
      // - 第二层（跨模型：Model #1 → Model #2 → ...）：若当前模型纯文本也失败或返回空结果，executeFailoverChain 立刻切换下一个候选大模型，
      //   每个候选步骤均享有独立新鲜超时并透传底层 HTTP timeoutMs（彻底杜绝 Rust 180s 僵尸连接与停录后空烧备选节点）。
      const { result: items } = await executeFailoverChain({
        items: aiChain,
        getLabel: (item) => item.name,
        isCancelled: () => st.closed,
        cooldownScope: 'ai-live-refine',
        getCooldownKey: (item) => `${item.key}:${item.config.model}:${item.config.translationModel ?? ''}`,
        run: async (item) => {
          const canTryAudio = Boolean(
            audioEnabled &&
              item.aiMultimodal &&
              encodedAudio &&
              !st.audioDisabledKeys.has(item.key),
          );

          if (canTryAudio) {
            try {
              const audioItems = await withTimeout(
                refineTranscriptWindow(
                  {
                    providerId: item.baseId,
                    config: item.config,
                    bridge,
                    allowThinking: false,
                    timeoutMs: AUDIO_REFINE_STEP_TIMEOUT_MS,
                  },
                  {
                    contextSegments,
                    targetSegments,
                    // 慢轨专注合句纠错，不输出 translation（输出 Token 减半、速度翻倍）；仅改动/合句条目异步交给快译队列重翻
                    targetLanguage: undefined,
                    glossaryEntries,
                    flushAll,
                    audio: encodedAudio,
                    disableAudioTextFallback: true,
                  },
                ),
                AUDIO_REFINE_STEP_TIMEOUT_MS,
                `${item.name} 原声精修超时`,
              );
              if (audioItems.length === 0) {
                throw new Error(`${item.name} 原声精修未返回有效校准项`);
              }
              st.audioFailureStreak.delete(item.key);
              return audioItems;
            } catch (audioErr) {
              if (st.closed) {
                throw audioErr;
              }
              const audioErrMsg =
                audioErr instanceof Error ? audioErr.message : String(audioErr);
              const nextStreak = (st.audioFailureStreak.get(item.key) ?? 0) + 1;
              st.audioFailureStreak.set(item.key, nextStreak);
              const shouldDegradeAudio =
                DETERMINISTIC_AUDIO_UNSUPPORTED_RE.test(audioErrMsg) ||
                nextStreak >= MAX_CONSECUTIVE_AUDIO_FAILURES;
              if (shouldDegradeAudio) {
                st.audioDisabledKeys.add(item.key);
              }
              logWarn(
                'summary',
                `Live refinement audio failed on ${item.name}, falling back to text-only refinement: ${audioErrMsg}`,
                {
                  event: 'stt.refine_audio_fallback_text',
                  sessionId,
                  data: {
                    provider: item.name,
                    providerKey: item.key,
                    model: item.config.model,
                    streak: nextStreak,
                    degradedForSession: shouldDegradeAudio,
                    error: audioErrMsg,
                  },
                },
              );
            }
          }

          if (st.closed) {
            throw new Error('会话已关闭，取消精修');
          }

          // 纯文本精修（含第一层音频失败降级，以及纯文本模型的常规执行）
          // 优先复用轻快的「实时翻译专用模型」（若已配置），避免调用慢速重型总结模型或纯音频模型
          const effectiveTextModel = item.config.translationModel?.trim() || item.config.model;
          const effectiveTextConfig =
            effectiveTextModel === item.config.model
              ? item.config
              : { ...item.config, model: effectiveTextModel };
          const textItems = await withTimeout(
            refineTranscriptWindow(
              {
                providerId: item.baseId,
                config: effectiveTextConfig,
                bridge,
                allowThinking: false,
                timeoutMs: TEXT_REFINE_STEP_TIMEOUT_MS,
              },
              {
                contextSegments,
                targetSegments,
                targetLanguage: undefined,
                glossaryEntries,
                flushAll,
                audio: undefined,
              },
            ),
            TEXT_REFINE_STEP_TIMEOUT_MS,
            `${item.name} 纯文本精修超时`,
          );
          if (textItems.length === 0) {
            throw new Error(`${item.name} 纯文本精修未返回有效校准项`);
          }
          return textItems;
        },
      });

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

      // 防队头死锁与防误伤：
      // 1) 若某合并操作仅因在途期间尾句被实时 STT 追加改写而被 expectedTexts 拦截，重置该操作内全部相邻句的重试计数，绝不误把前几句拉黑；
      // 2) 仅对模型真正漏掉、或多次校验拒掉的毒切片超过重试上限后跳过。
      const pendingTailIds = new Set<string>(
        !flushAll
          ? items.filter((item) => item.pendingTail).flatMap((item) => item.sourceIds)
          : [],
      );
      const afterSession = useAppStore.getState().sessions.find((s) => s.id === sessionId);
      const afterById = new Map((afterSession?.segments ?? []).map((s) => [s.id, s]));

      const mutatedOpSegmentIds = new Set<string>();
      for (const op of operations) {
        const hadInFlightMutation = op.replaceIds.some((id) => {
          const cur = afterById.get(id);
          return Boolean(cur && cur.text !== expectedTexts[id]);
        });
        if (hadInFlightMutation) {
          for (const id of op.replaceIds) {
            mutatedOpSegmentIds.add(id);
          }
        }
      }

      let unexpectedUnrefinedCount = 0;
      for (const seg of targetSegments) {
        const updated = afterById.get(seg.id);
        if (!updated || updated.refined) {
          st.attemptsById.delete(seg.id);
          continue;
        }
        if (updated.text !== expectedTexts[seg.id] || mutatedOpSegmentIds.has(seg.id)) {
          st.attemptsById.delete(seg.id);
          continue;
        }
        if (pendingTailIds.has(seg.id)) {
          if ((st.attemptsById.get(seg.id) ?? 0) >= MAX_SEGMENT_ATTEMPTS + 1) {
            st.skippedIds.add(seg.id);
            st.attemptsById.delete(seg.id);
          }
          continue;
        }
        unexpectedUnrefinedCount += 1;
        if ((st.attemptsById.get(seg.id) ?? 0) >= MAX_SEGMENT_ATTEMPTS) {
          st.skippedIds.add(seg.id);
          st.attemptsById.delete(seg.id);
        }
      }

      if (unexpectedUnrefinedCount > 0) {
        logWarn(
          'summary',
          `Live refinement pass left ${unexpectedUnrefinedCount}/${targetSegments.length} segments unrefined (returned ${items.length} items)`,
          {
            event: 'stt.refine_partial_coverage',
            sessionId,
            data: {
              requested: targetSegments.length,
              returnedItems: items.length,
              unrefined: unexpectedUnrefinedCount,
            },
          },
        );
      }

      // 更新未精修队头计时起点（若队头切片未变化则保留真实等待时长，绝不归零重算）
      const postProfile = getRefinementTimingProfile(
        useAppStore.getState(),
        bridge.isDesktop,
        st.audioDisabledKeys,
      );
      const afterWindow = afterSession
        ? selectRefinementWindow(afterSession.segments, st.skippedIds, postProfile)
        : null;
      updateOldestUnrefinedClock(st, afterWindow?.targetSegments ?? []);
      if (!flushAll && !st.flushing && !st.closed && (afterWindow?.targetSegments.length ?? 0) > 0) {
        st.rerunRequested = true;
      }
      return true;
    } catch (err) {
      passErrored = true;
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
      return false;
    } finally {
      st.inFlight = false;
      st.inFlightPromise = null;
      const isCurrent = sessionStates.get(sessionId) === st;
      if (isCurrent && !st.flushing && !st.closed) {
        const latestState = useAppStore.getState();
        const latestSession = latestState.sessions.find((s) => s.id === sessionId);
        const latestProfile = getRefinementTimingProfile(
          latestState,
          bridge.isDesktop,
          st.audioDisabledKeys,
        );
        const remainingCount = latestSession
          ? selectRefinementWindow(latestSession.segments, st.skippedIds, latestProfile)
              .targetSegments.length
          : 0;
        const shouldContinue = st.rerunRequested || remainingCount > 0;
        st.rerunRequested = false;
        if (shouldContinue) {
          if (passErrored) {
            clearTimer(st);
            st.timer = setTimeout(() => {
              st.timer = null;
              scheduleLiveRefinement(sessionId, onPersist, onRetranslate);
            }, ERROR_RETRY_BACKOFF_MS);
          } else {
            scheduleLiveRefinement(sessionId, onPersist, onRetranslate);
          }
        }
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
  if (st.inFlight) {
    st.rerunRequested = true;
    clearTimer(st);
    return;
  }
  const profile = getRefinementTimingProfile(state, bridge.isDesktop, st.audioDisabledKeys);
  const window = selectRefinementWindow(session.segments, st.skippedIds, profile);
  const { targetSegments } = window;
  if (targetSegments.length === 0) {
    clearTimer(st);
    updateOldestUnrefinedClock(st, []);
    return;
  }
  updateOldestUnrefinedClock(st, targetSegments);

  if (
    shouldTriggerRefinementNow(targetSegments, st.oldestUnrefinedAt, Date.now(), {
      profile,
      boundedByBarrier: window.boundedByBarrier,
      totalEligibleCount: window.totalEligibleCount,
    })
  ) {
    clearTimer(st);
    void runRefinementPass(sessionId, false, onPersist, onRetranslate);
    return;
  }

  const delayMs =
    targetSegments.length >= profile.minBatchSegments
      ? profile.boundaryWaitMs
      : Math.max(800, profile.slowSpeakerMaxWaitMs - (Date.now() - st.oldestUnrefinedAt));

  clearTimer(st);
  st.timer = setTimeout(() => {
    st.timer = null;
    void runRefinementPass(sessionId, false, onPersist, onRetranslate);
  }, delayMs);
}

async function drainFlushPasses(
  sessionId: string,
  st: SessionRefineState,
  onPersist?: (sessionId: string) => void,
  onRetranslate?: OnRefinedRetranslate,
): Promise<void> {
  const bridge = getPlatformBridge();
  let consecutiveFailures = 0;
  for (let pass = 0; pass < MAX_FLUSH_PASSES; pass++) {
    if (st.closed || sessionStates.get(sessionId) !== st) return;
    const state = useAppStore.getState();
    const session = state.sessions.find((s) => s.id === sessionId);
    if (!session) return;
    const profile = getRefinementTimingProfile(state, bridge.isDesktop, st.audioDisabledKeys);
    const beforeWin = selectRefinementWindow(session.segments, st.skippedIds, profile);
    if (beforeWin.targetSegments.length === 0) return;

    const beforeSig = beforeWin.targetSegments.map((s) => s.id).join(',');
    const beforeSkipped = st.skippedIds.size;
    const ok = await runRefinementPass(sessionId, true, onPersist, onRetranslate).catch(
      () => false,
    );
    if (!ok) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= MAX_CONSECUTIVE_FLUSH_FAILURES) return;
      // 若本批失败把毒切片推进了 skippedIds，则继续收尾后续健康批次；否则避免断网死循环直接退出
      if (st.skippedIds.size === beforeSkipped) return;
      continue;
    }
    consecutiveFailures = 0;

    const afterSession = useAppStore.getState().sessions.find((s) => s.id === sessionId);
    if (!afterSession) return;
    const afterProfile = getRefinementTimingProfile(
      useAppStore.getState(),
      bridge.isDesktop,
      st.audioDisabledKeys,
    );
    const afterWin = selectRefinementWindow(afterSession.segments, st.skippedIds, afterProfile);
    if (afterWin.targetSegments.length === 0) return;
    const afterSig = afterWin.targetSegments.map((s) => s.id).join(',');
    if (afterSig === beforeSig && st.skippedIds.size === beforeSkipped) {
      return;
    }
  }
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
      await drainFlushPasses(sessionId, existing, onPersist, onRetranslate);
    } finally {
      if (finalClose) {
        if (sessionStates.get(sessionId) === existing) {
          sessionStates.delete(sessionId);
        }
        clearRefinementPcmBuffer(sessionId);
      } else if (sessionStates.get(sessionId) === existing && !existing.closed) {
        existing.flushing = false;
        existing.oldestUnrefinedId = null;
        existing.oldestUnrefinedAt = 0;
      }
    }
    return;
  }

  const flushSt = getOrCreateState(sessionId);
  flushSt.flushing = true;
  try {
    await drainFlushPasses(sessionId, flushSt, onPersist, onRetranslate);
  } finally {
    if (finalClose) {
      if (sessionStates.get(sessionId) === flushSt) {
        sessionStates.delete(sessionId);
      }
      clearRefinementPcmBuffer(sessionId);
    } else if (sessionStates.get(sessionId) === flushSt && !flushSt.closed) {
      flushSt.flushing = false;
      flushSt.oldestUnrefinedId = null;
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
