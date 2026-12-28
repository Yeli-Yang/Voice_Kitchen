import { buildGlossarySttHint, resolveActiveGlossaryEntries } from '../../config/glossaries';
import { detectTextLanguage } from '../../config/languages';
import { evaluateStoreCapabilities, useAppStore } from '../../store/app-store';
import { useRuntimeStore } from '../../store/runtime-store';
import type { SupportedLanguageCode, TranscriptSegment } from '../../types/domain';
import {
  DualChannelVadSegmenter,
  VAD_FRAME_MS,
  VAD_FRAME_SAMPLES,
  type VadEmittedChunk,
} from '../audio/vad-segmenter';
import {
  computeRms,
  encodeMono16kWav,
  parseWavDataHeader,
  readWavSample,
  resampleLinear,
} from '../audio/wav-encoder';
import { persistSessionById } from '../export/session-export';
import { executeFailoverChain } from '../failover';
import { logWarn } from '../logger';
import { getPlatformBridge } from '../platform';
import { getEffectiveSttChain } from '../provider-registry';
import { waitForSessionFinalization } from '../recording-controller';
import { transcribeAudioChunk } from '../stt';
import { filterSttFillerWords } from '../stt/filler-filter';

const STREAM_CHUNK_FRAMES = 16000 * 45; // 每次流式读取 45 秒 @ 16kHz（~2.8MB Float32/轨），避免 2h 重转 OOM
const FALLBACK_SLICE_SAMPLES = 16000 * 15;
const RETRANSCRIBE_RETRY_DELAY_MS = 500;

function sliceTrackFallback(
  channel: 'mic' | 'sys',
  track: Float32Array,
  baseOffsetFrames = 0,
): VadEmittedChunk[] {
  const out: VadEmittedChunk[] = [];
  for (let start = 0; start < track.length; start += FALLBACK_SLICE_SAMPLES) {
    const end = Math.min(track.length, start + FALLBACK_SLICE_SAMPLES);
    const seg = track.subarray(start, end);
    if (computeRms(seg) >= 0.002) {
      out.push({
        channel,
        samples: new Float32Array(seg),
        startMs: Math.round(((baseOffsetFrames + start) / 16000) * 1000),
        endMs: Math.round(((baseOffsetFrames + end) / 16000) * 1000),
      });
    }
  }
  return out;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 事后全量双轨重新转写：
 * 1. 优先采用分片流式读取（每块 45s @ 16kHz 滑动喂 VAD、边切边转写并即时释放单块缓冲），消灭 2h 录音 OOM；
 * 2. 等待后台收尾互斥完成，杜绝与停录后尾句识别/慢轨精修并发写坏同一会话；
 * 3. 单片失败退避重试 1 次，仍失败时诚实跳过并保留其余成功结果，绝不因 1/200 偶发错误丢失整场转写进度。
 */
export async function retranscribeSession(sessionId: string): Promise<number> {
  const runtime = useRuntimeStore.getState();
  if (runtime.recordingStatus !== 'idle') {
    throw new Error('请先停止当前录音，再执行重新转写');
  }
  if (runtime.importingAudio) {
    throw new Error('正在导入音频文件，请等待完成后再转写');
  }
  if (runtime.retranscribingSessionId) {
    throw new Error('已有会话正在重新转写，请稍候完成');
  }
  if (runtime.summarizingSessionId === sessionId) {
    throw new Error('当前录音正在生成总结，请等待完成后再重新转写');
  }

  const initialStore = useAppStore.getState();
  const bridge = getPlatformBridge();
  const caps = evaluateStoreCapabilities(initialStore, bridge.isDesktop);
  const sttChain = getEffectiveSttChain(initialStore, bridge.isDesktop);
  if (!caps.sttReady || sttChain.length === 0) {
    throw new Error('请先在「服务配置 → 语音识别」配置并启用 STT 服务');
  }

  const initialSession = initialStore.sessions.find((s) => s.id === sessionId);
  if (!initialSession) {
    throw new Error('未找到目标录音会话');
  }

  const isInitialTranscribe = initialSession.segments.length === 0;
  const actionLabel = isInitialTranscribe ? '转写' : '重新转写';
  runtime.setRetranscribingSessionId(sessionId);

  try {
    if (useRuntimeStore.getState().finalizingSessionIds.includes(sessionId)) {
      runtime.setPipelineStatus('正在等待后台收尾完成，稍候自动开始转写…', null);
      await waitForSessionFinalization(sessionId);
      if (useRuntimeStore.getState().recordingStatus !== 'idle') {
        throw new Error('录音已重新开始，已取消重新转写');
      }
    }

    const state = useAppStore.getState();
    const session = state.sessions.find((s) => s.id === sessionId);
    if (!session) {
      throw new Error('未找到目标录音会话');
    }

    runtime.setPipelineStatus(
      isInitialTranscribe ? '正在流式读取本地音频准备转写…' : '正在流式读取本地双轨音频准备重新转写…',
      null,
    );

    const glossaryHint = buildGlossarySttHint(
      resolveActiveGlossaryEntries({
        glossaryGroups: state.settings.glossaryGroups,
      }),
    );
    const primaryBase = sttChain[0]?.baseId ?? state.activeSttId;
    const concurrency = primaryBase === 'local-whisper' || primaryBase === 'local-command' ? 1 : 2;
    const filterFillers = state.settings.filterFillerWords ?? true;

    const results: TranscriptSegment[] = [];
    let totalUtterancesDetected = 0;
    let doneCount = 0;
    let successCount = 0;
    let failedCount = 0;
    let lastSliceError: unknown = null;
    let segSeq = 0;

    const runUtteranceBatch = async (
      batch: VadEmittedChunk[],
      progressHint?: string,
    ): Promise<void> => {
      if (batch.length === 0) return;
      totalUtterancesDetected += batch.length;
      const jobs: Array<VadEmittedChunk | undefined> = [...batch];
      let nextIdx = 0;

      const worker = async () => {
        while (nextIdx < jobs.length) {
          const myIdx = nextIdx++;
          const item = jobs[myIdx];
          jobs[myIdx] = undefined; // 立即释放该片段引用，避免全量驻留堆内存
          if (!item) continue;

          if (computeRms(item.samples) < 0.002) {
            doneCount += 1;
            continue;
          }

          const seq = segSeq++;
          runtime.setPipelineStatus(
            progressHint
              ? `正在${actionLabel}（已完成 ${doneCount} 段，${progressHint}）…`
              : `正在${actionLabel}（${doneCount + 1}/${totalUtterancesDetected}）…`,
          );

          const sliceWav = encodeMono16kWav(item.samples, 16000);
          let transcribed:
            | {
                result: { text: string; detectedLanguage?: SupportedLanguageCode };
                used: { key: string };
              }
            | null = null;

          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              transcribed = await executeFailoverChain({
                items: sttChain,
                getLabel: (p) => p.name,
                run: (p) =>
                  transcribeAudioChunk(
                    {
                      providerId: p.baseId,
                      config: p.config,
                      language: session.sourceLanguage,
                      wav16kMono: sliceWav,
                      glossaryHint: glossaryHint || undefined,
                    },
                    bridge,
                  ),
                onFailover: (from, to) => {
                  runtime.setPipelineStatus(`STT ${from} 失败，已切换 Fallback：${to}`, null);
                },
              });
              break;
            } catch (err) {
              lastSliceError = err;
              if (attempt === 0) {
                await sleepMs(RETRANSCRIBE_RETRY_DELAY_MS);
              }
            }
          }

          doneCount += 1;
          if (!transcribed) {
            failedCount += 1;
            logWarn('recording', 'Retranscribe slice failed after retry; preserving remaining segments', {
              event: 'recording.retranscribe_slice_failed',
              sessionId,
              data: {
                startMs: item.startMs,
                endMs: item.endMs,
                error: lastSliceError instanceof Error ? lastSliceError.message : String(lastSliceError),
              },
            });
            results.push({
              id: `seg-re-err-${Date.now()}-${seq}`,
              speakerId: 'system',
              speakerLabel: '系统提示',
              speakerRole: 'unknown',
              startMs: item.startMs,
              endMs: item.endMs,
              text: '[此段语音重新转写失败，已跳过]',
              provider: 'retranscribe-failed',
            });
            continue;
          }

          const { result: res, used: usedStt } = transcribed;
          if (!res.text) continue;
          const cleanedText = filterFillers
            ? filterSttFillerWords(res.text, {
                language: session.sourceLanguage,
                detectedLanguage: res.detectedLanguage,
              })
            : res.text.trim();
          if (!cleanedText) continue;

          const role: 'me' | 'remote' = item.channel === 'sys' ? 'remote' : 'me';
          const finalSpeakerId = role === 'remote' ? 'remote' : 'me';
          const defaultLabel = role === 'remote' ? '对方 (系统音)' : '我方 (麦克风)';
          const finalSpeakerLabel = session.speakerNames[finalSpeakerId] ?? defaultLabel;

          const reSegLang: SupportedLanguageCode =
            res.detectedLanguage ??
            detectTextLanguage(cleanedText) ??
            (session.sourceLanguage === 'auto' ? session.targetLanguage : session.sourceLanguage);
          results.push({
            id: `seg-re-${Date.now()}-${seq}`,
            speakerId: finalSpeakerId,
            speakerLabel: finalSpeakerLabel,
            speakerRole: role,
            startMs: item.startMs,
            endMs: item.endMs,
            text: cleanedText,
            language: reSegLang,
            provider: usedStt.key,
          });
          successCount += 1;
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));
    };

    const STEP = VAD_FRAME_SAMPLES * 10; // 300ms 步进喂入
    let usedStreamingChunkReader = false;

    if (bridge.readSessionWav16kStereoChunk) {
      const firstChunk = await bridge
        .readSessionWav16kStereoChunk(sessionId, 0, STREAM_CHUNK_FRAMES)
        .catch(() => null);
      if (firstChunk && (firstChunk.totalFrames > 0 || firstChunk.frameCount > 0)) {
        usedStreamingChunkReader = true;
        const allowDualTrack = firstChunk.hasStereo && session.channels >= 2;
        const vad = new DualChannelVadSegmenter({
          captureSystem: allowDualTrack,
          echoGateEnabled: false,
        });
        const emptyFloat = new Float32Array(0);
        let chunk: typeof firstChunk | null = firstChunk;
        let processedFrames = 0;

        while (chunk && chunk.frameCount > 0) {
          const chunkStartFrame = chunk.offsetFrames;
          const micBuf = chunk.micSamples;
          const sysBuf = allowDualTrack ? chunk.sysSamples : emptyFloat;
          const chunkLen = Math.max(micBuf.length, sysBuf.length);
          const chunkUtterances: VadEmittedChunk[] = [];

          for (let off = 0; off < chunkLen; off += STEP) {
            const end = Math.min(chunkLen, off + STEP);
            const micSlice =
              off < micBuf.length ? micBuf.subarray(off, Math.min(micBuf.length, end)) : emptyFloat;
            const sysSlice =
              off < sysBuf.length ? sysBuf.subarray(off, Math.min(sysBuf.length, end)) : emptyFloat;
            const tMs = Math.round(((chunkStartFrame + end) / 16000) * 1000) + VAD_FRAME_MS;
            chunkUtterances.push(...vad.push(micSlice, sysSlice, tMs));
          }

          processedFrames = chunkStartFrame + chunkLen;
          const micEmitted = chunkUtterances.some((u) => u.channel === 'mic');
          const sysEmitted = chunkUtterances.some((u) => u.channel === 'sys');
          const isEof = chunk.eof || (chunk.totalFrames > 0 && processedFrames >= chunk.totalFrames);

          // 持续响亮未触发停顿切分的 45s 块，仅在块内做 15s 回退切片，绝不缓存整场波形
          if (!micEmitted && !isEof && computeRms(micBuf) >= 0.002 && chunkLen >= FALLBACK_SLICE_SAMPLES) {
            chunkUtterances.push(...sliceTrackFallback('mic', micBuf, chunkStartFrame));
          }
          if (
            allowDualTrack &&
            !sysEmitted &&
            !isEof &&
            computeRms(sysBuf) >= 0.002 &&
            chunkLen >= FALLBACK_SLICE_SAMPLES
          ) {
            chunkUtterances.push(...sliceTrackFallback('sys', sysBuf, chunkStartFrame));
          }

          const pct =
            chunk.totalFrames > 0
              ? `${Math.min(100, Math.round((processedFrames / chunk.totalFrames) * 100))}%`
              : undefined;

          if (isEof) {
            const flushed = vad.flush(Math.round((processedFrames / 16000) * 1000) + VAD_FRAME_MS);
            chunkUtterances.push(...flushed);
            if (
              totalUtterancesDetected === 0 &&
              !chunkUtterances.some((u) => u.channel === 'mic') &&
              computeRms(micBuf) >= 0.002
            ) {
              chunkUtterances.push(...sliceTrackFallback('mic', micBuf, chunkStartFrame));
            }
            if (
              allowDualTrack &&
              totalUtterancesDetected === 0 &&
              !chunkUtterances.some((u) => u.channel === 'sys') &&
              computeRms(sysBuf) >= 0.002
            ) {
              chunkUtterances.push(...sliceTrackFallback('sys', sysBuf, chunkStartFrame));
            }
          }

          chunkUtterances.sort((a, b) => a.startMs - b.startMs);
          await runUtteranceBatch(chunkUtterances, pct);

          if (isEof) break;
          chunk = await bridge
            .readSessionWav16kStereoChunk(sessionId, processedFrames, STREAM_CHUNK_FRAMES)
            .catch(() => null);
        }
      }
    }

    if (!usedStreamingChunkReader) {
      let micTrack: Float32Array = new Float32Array(0);
      let sysTrack: Float32Array = new Float32Array(0);
      let hasStereo = false;

      const stereo = await bridge.readSessionWav16kStereo(sessionId).catch(() => null);
      if (stereo && (stereo.micSamples.length > 0 || stereo.sysSamples.length > 0)) {
        micTrack = stereo.micSamples;
        sysTrack = stereo.sysSamples;
        hasStereo = stereo.hasStereo && session.channels >= 2;
      } else {
        const wav16k = await bridge.readSessionWav16k(sessionId);
        if (!wav16k || wav16k.byteLength <= 44) {
          throw new Error('未找到有效的本地录音音频文件');
        }
        const hdr = parseWavDataHeader(wav16k);
        if (hdr) {
          const bytesPerSample = Math.max(1, Math.floor(hdr.bitsPerSample / 8));
          const blockAlign = hdr.channels * bytesPerSample;
          const dataEnd = Math.min(wav16k.byteLength, hdr.dataOffset + hdr.dataSize);
          const frames = Math.floor(Math.max(0, dataEnd - hdr.dataOffset) / blockAlign);
          const view = new DataView(wav16k.buffer, wav16k.byteOffset + hdr.dataOffset, frames * blockAlign);
          const monoRaw = new Float32Array(frames);
          for (let i = 0; i < frames; i++) {
            let sum = 0;
            const base = i * blockAlign;
            for (let ch = 0; ch < hdr.channels; ch++) {
              sum += readWavSample(view, base + ch * bytesPerSample, hdr.audioFormat, hdr.bitsPerSample);
            }
            monoRaw[i] = sum / hdr.channels;
          }
          micTrack = hdr.sampleRate === 16000 ? monoRaw : resampleLinear(monoRaw, hdr.sampleRate, 16000);
        } else {
          const pcmBytes = wav16k.subarray(44);
          const totalSamples = Math.floor(pcmBytes.byteLength / 2);
          const samples = new Float32Array(totalSamples);
          const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength);
          for (let i = 0; i < totalSamples; i++) {
            samples[i] = view.getInt16(i * 2, true) / 32768;
          }
          micTrack = samples;
        }
      }

      const totalLen = Math.max(micTrack.length, sysTrack.length);
      if (totalLen === 0) {
        throw new Error('本地录音音频内容为空');
      }

      const vad = new DualChannelVadSegmenter({ captureSystem: hasStereo, echoGateEnabled: false });
      const utterances: VadEmittedChunk[] = [];
      const emptyFloat = new Float32Array(0);
      for (let off = 0; off < totalLen; off += STEP) {
        const end = Math.min(totalLen, off + STEP);
        const micSlice =
          off < micTrack.length
            ? micTrack.subarray(off, Math.min(micTrack.length, end))
            : emptyFloat;
        const sysSlice =
          hasStereo && off < sysTrack.length
            ? sysTrack.subarray(off, Math.min(sysTrack.length, end))
            : emptyFloat;
        const tMs = Math.round((end / 16000) * 1000) + VAD_FRAME_MS;
        utterances.push(...vad.push(micSlice, sysSlice, tMs));
      }
      utterances.push(...vad.flush(Math.round((totalLen / 16000) * 1000) + VAD_FRAME_MS));

      let micChunks = utterances.filter((u) => u.channel === 'mic');
      let sysChunks = utterances.filter((u) => u.channel === 'sys');
      if (micChunks.length === 0 && computeRms(micTrack) >= 0.002) {
        micChunks = sliceTrackFallback('mic', micTrack);
      }
      if (hasStereo && sysChunks.length === 0 && computeRms(sysTrack) >= 0.002) {
        sysChunks = sliceTrackFallback('sys', sysTrack);
      }
      // 释放整轨大数组引用
      micTrack = emptyFloat;
      sysTrack = emptyFloat;

      const allJobs = [...micChunks, ...sysChunks].sort((a, b) => a.startMs - b.startMs);
      await runUtteranceBatch(allJobs);
    }

    if (totalUtterancesDetected === 0) {
      throw new Error('音频中未检测到有效人声，已保留原有转写稿');
    }

    if (successCount === 0 && failedCount > 0) {
      const errDetail =
        lastSliceError instanceof Error ? lastSliceError.message : String(lastSliceError ?? '全部切片识别失败');
      throw new Error(`${errDetail}（已保留原有转写稿）`);
    }

    if (successCount === 0 && session.segments.length > 0) {
      throw new Error('重新转写未识别出有效文字，已自动保留原有转写稿');
    }

    results.sort((a, b) => a.startMs - b.startMs);
    useAppStore.getState().replaceSessionSegments(sessionId, results, !isInitialTranscribe);
    await persistSessionById(sessionId, bridge);
    runtime.setPipelineStatus(
      failedCount > 0
        ? `${actionLabel}完成，共生成 ${successCount} 条转写（另有 ${failedCount} 段识别失败已跳过）`
        : `${actionLabel}完成，共生成 ${successCount} 条转写`,
      null,
    );
    return successCount;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    runtime.setPipelineStatus(null, `${actionLabel}失败：${msg}`);
    throw err;
  } finally {
    useRuntimeStore.getState().setRetranscribingSessionId(null);
  }
}
