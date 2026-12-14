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
import { getPlatformBridge } from '../platform';
import { getEffectiveSttChain } from '../provider-registry';
import { transcribeAudioChunk } from '../stt';
import { filterSttFillerWords } from '../stt/filler-filter';

function sliceTrackFallback(
  channel: 'mic' | 'sys',
  track: Float32Array,
): VadEmittedChunk[] {
  const out: VadEmittedChunk[] = [];
  const SLICE = 16000 * 15;
  for (let start = 0; start < track.length; start += SLICE) {
    const end = Math.min(track.length, start + SLICE);
    const seg = track.subarray(start, end);
    if (computeRms(seg) >= 0.002) {
      out.push({
        channel,
        samples: seg,
        startMs: Math.round((start / 16000) * 1000),
        endMs: Math.round((end / 16000) * 1000),
      });
    }
  }
  return out;
}

/**
 * 事后全量双轨重新转写：
 * 1. 按左右声道独立读取并运行双轨 VAD 按句切分，完整保留我方（麦克风）与对方（系统音）说话人角色；
 * 2. 若某轨持续响亮未触发停顿切分，回退至无重叠 15s 分片；
 * 3. 与实时录音互斥、并发执行，且空结果绝不清空现有逐字稿；覆盖前保留一份历史备份。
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
  const state = useAppStore.getState();
  const bridge = getPlatformBridge();
  const caps = evaluateStoreCapabilities(state, bridge.isDesktop);
  const sttChain = getEffectiveSttChain(state, bridge.isDesktop);
  if (!caps.sttReady || sttChain.length === 0) {
    throw new Error('请先在「服务与配置 → STT」配置并启用 STT 服务');
  }

  const session = state.sessions.find((s) => s.id === sessionId);
  if (!session) {
    throw new Error('未找到目标录音会话');
  }

  const isInitialTranscribe = session.segments.length === 0;
  const actionLabel = isInitialTranscribe ? '转写' : '重新转写';
  runtime.setRetranscribingSessionId(sessionId);
  runtime.setPipelineStatus(
    isInitialTranscribe ? '正在读取本地音频准备转写…' : '正在读取本地双轨音频准备重新转写…',
    null,
  );
  try {
    let micTrack: Float32Array = new Float32Array(0);
    let sysTrack: Float32Array = new Float32Array(0);
    let hasStereo = false;

    const stereo = await bridge.readSessionWav16kStereo(sessionId).catch(() => null);
    if (stereo && (stereo.micSamples.length > 0 || stereo.sysSamples.length > 0)) {
      micTrack = stereo.micSamples;
      sysTrack = stereo.sysSamples;
      hasStereo = stereo.hasStereo;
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
    const STEP = VAD_FRAME_SAMPLES * 10; // 300ms 步进喂入
    for (let off = 0; off < totalLen; off += STEP) {
      const end = Math.min(totalLen, off + STEP);
      const micSlice =
        off < micTrack.length
          ? micTrack.subarray(off, Math.min(micTrack.length, end))
          : new Float32Array(0);
      const sysSlice =
        off < sysTrack.length
          ? sysTrack.subarray(off, Math.min(sysTrack.length, end))
          : new Float32Array(0);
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

    const allJobs = [...micChunks, ...sysChunks].sort((a, b) => a.startMs - b.startMs);
    if (allJobs.length === 0) {
      throw new Error('音频中未检测到有效人声，已保留原有转写稿');
    }

    const glossaryHint = buildGlossarySttHint(
      resolveActiveGlossaryEntries({
        glossaryGroups: state.settings.glossaryGroups,
      }),
    );
    const primaryBase = sttChain[0]?.baseId ?? state.activeSttId;
    const concurrency = primaryBase === 'local-whisper' || primaryBase === 'local-command' ? 1 : 2;
    const results: TranscriptSegment[] = [];
    let nextIdx = 0;
    let doneCount = 0;

    const worker = async () => {
      while (nextIdx < allJobs.length) {
        const myIdx = nextIdx++;
        const item = allJobs[myIdx];
        if (computeRms(item.samples) < 0.002) {
          doneCount += 1;
          continue;
        }
        runtime.setPipelineStatus(`正在${actionLabel}（${doneCount + 1}/${allJobs.length}）…`);
        const sliceWav = encodeMono16kWav(item.samples, 16000);
        const { result: res, used: usedStt } = await executeFailoverChain({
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
        doneCount += 1;
        if (!res.text) continue;
        const cleanedText =
          (state.settings.filterFillerWords ?? true)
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
          id: `seg-re-${Date.now()}-${myIdx}`,
          speakerId: finalSpeakerId,
          speakerLabel: finalSpeakerLabel,
          speakerRole: role,
          startMs: item.startMs,
          endMs: item.endMs,
          text: cleanedText,
          language: reSegLang,
          provider: usedStt.key,
        });
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    if (results.length === 0 && session.segments.length > 0) {
      throw new Error('重新转写未识别出有效文字，已自动保留原有转写稿');
    }

    useAppStore.getState().replaceSessionSegments(sessionId, results, !isInitialTranscribe);
    await persistSessionById(sessionId, bridge);
    runtime.setPipelineStatus(`${actionLabel}完成，共生成 ${results.length} 条转写`, null);
    return results.length;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    runtime.setPipelineStatus(null, `${actionLabel}失败：${msg}`);
    throw err;
  } finally {
    useRuntimeStore.getState().setRetranscribingSessionId(null);
  }
}
