/**
 * 纯 TypeScript 轻量离线声纹提取与多人说话人聚类（零外部依赖，桌面端与 Web 端通用）：
 * - 对 16kHz 单声道系统音语音提取 31 维声纹嵌入向量：
 *   13 维 MFCC 均值 + 13 维 MFCC 标准差 + 2 维对数基频（F0 中位数/IQR）+ 3 维频谱包络统计
 * - 支持实时在线增量聚类（OfflineVoiceprintClusterer）与事后重转聚合聚类（clusterVoiceprintsBatch）
 */

const SAMPLE_RATE = 16000;
const FRAME_LEN = 400; // 25ms
const HOP_LEN = 320; // 20ms（兼顾实时同传低延迟与声纹精度）
const MAX_ANALYSIS_SAMPLES = Math.round(SAMPLE_RATE * 2.4); // 单次最多分析 2.4s 活跃语段，保证耗时 < 3ms
const FFT_SIZE = 512;
const NUM_MEL_FILTERS = 24;
const NUM_MFCC = 13;
const EMBEDDING_DIM = NUM_MFCC * 2 + 2 + 3; // 31 维

const HAMMING_WINDOW = (() => {
  const w = new Float32Array(FRAME_LEN);
  for (let i = 0; i < FRAME_LEN; i++) {
    w[i] = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (FRAME_LEN - 1));
  }
  return w;
})();

function hzToMel(hz: number): number {
  return 2595 * Math.log10(1 + hz / 700);
}

function melToHz(mel: number): number {
  return 700 * (Math.pow(10, mel / 2595) - 1);
}

const MEL_FILTERBANK = (() => {
  const minMel = hzToMel(80);
  const maxMel = hzToMel(7600);
  const points = new Float32Array(NUM_MEL_FILTERS + 2);
  const numBins = FFT_SIZE / 2 + 1;
  for (let i = 0; i < points.length; i++) {
    const mel = minMel + ((maxMel - minMel) * i) / (NUM_MEL_FILTERS + 1);
    points[i] = Math.floor(((FFT_SIZE + 1) * melToHz(mel)) / SAMPLE_RATE);
  }
  const bank: Array<Float32Array> = [];
  for (let m = 1; m <= NUM_MEL_FILTERS; m++) {
    const filter = new Float32Array(numBins);
    const left = points[m - 1];
    const center = points[m];
    const right = points[m + 1];
    for (let k = Math.max(0, left); k < Math.min(numBins, right); k++) {
      if (k < center && center > left) {
        filter[k] = (k - left) / (center - left);
      } else if (k >= center && right > center) {
        filter[k] = (right - k) / (right - center);
      }
    }
    bank.push(filter);
  }
  return bank;
})();

const DCT_MATRIX = (() => {
  const mat: Array<Float32Array> = [];
  const norm = Math.sqrt(2 / NUM_MEL_FILTERS);
  for (let k = 1; k <= NUM_MFCC; k++) {
    const row = new Float32Array(NUM_MEL_FILTERS);
    for (let m = 0; m < NUM_MEL_FILTERS; m++) {
      row[m] = norm * Math.cos((Math.PI * k * (m + 0.5)) / NUM_MEL_FILTERS);
    }
    mat.push(row);
  }
  return mat;
})();

function fftPowerSpectrum512(realIn: Float32Array, re: Float32Array, im: Float32Array, powerOut: Float32Array): void {
  re.fill(0);
  im.fill(0);
  re.set(realIn);

  let j = 0;
  for (let i = 0; i < FFT_SIZE; i++) {
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
    }
    let m = FFT_SIZE >> 1;
    while (m >= 1 && j >= m) {
      j -= m;
      m >>= 1;
    }
    j += m;
  }

  for (let len = 2; len <= FFT_SIZE; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wStepRe = Math.cos(angle);
    const wStepIm = Math.sin(angle);
    for (let start = 0; start < FFT_SIZE; start += len) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < half; k++) {
        const evenIdx = start + k;
        const oddIdx = evenIdx + half;
        const oddRe = re[oddIdx] * wRe - im[oddIdx] * wIm;
        const oddIm = re[oddIdx] * wIm + im[oddIdx] * wRe;
        re[oddIdx] = re[evenIdx] - oddRe;
        im[oddIdx] = im[evenIdx] - oddIm;
        re[evenIdx] += oddRe;
        im[evenIdx] += oddIm;
        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }

  const bins = FFT_SIZE / 2 + 1;
  for (let k = 0; k < bins; k++) {
    powerOut[k] = re[k] * re[k] + im[k] * im[k];
  }
}

function estimateFramePitchHz(frame: Float32Array): number | null {
  const minLag = Math.floor(SAMPLE_RATE / 420); // ~38
  const maxLag = Math.floor(SAMPLE_RATE / 70); // ~228
  let energy0 = 0;
  for (let i = 0; i < frame.length; i += 2) {
    energy0 += frame[i] * frame[i];
  }
  if (energy0 < 0.5e-5) return null;

  const evalCorr = (lag: number): number => {
    let cross = 0;
    let eLeft = 0;
    let eRight = 0;
    const limit = frame.length - lag;
    for (let i = 0; i < limit; i += 2) {
      const a = frame[i];
      const b = frame[i + lag];
      cross += a * b;
      eLeft += a * a;
      eRight += b * b;
    }
    return cross / (Math.sqrt(eLeft * eRight) + 1e-12);
  };

  let bestLag = -1;
  let bestNormCorr = 0;
  // 2x 粗搜 + 邻域精搜，提速约 4 倍且精度等价
  for (let lag = minLag; lag <= maxLag && lag < frame.length - 16; lag += 2) {
    const corr = evalCorr(lag);
    if (corr > bestNormCorr) {
      bestNormCorr = corr;
      bestLag = lag;
    }
  }
  if (bestLag > 0) {
    for (const cand of [bestLag - 1, bestLag + 1]) {
      if (cand >= minLag && cand <= maxLag && cand < frame.length - 16) {
        const corr = evalCorr(cand);
        if (corr > bestNormCorr) {
          bestNormCorr = corr;
          bestLag = cand;
        }
      }
    }
  }

  if (bestLag > 0 && bestNormCorr >= 0.38) {
    return SAMPLE_RATE / bestLag;
  }
  return null;
}

export function extractVoiceprintEmbedding(samples16k: Float32Array): Float32Array | null {
  if (samples16k.length < SAMPLE_RATE * 0.45) {
    return null;
  }
  // 长句仅截取中后段最多 2.4s 活跃语段做声纹提取，避免主线程 O(N) 阻塞导致同传丢句
  const view =
    samples16k.length > MAX_ANALYSIS_SAMPLES
      ? samples16k.subarray(samples16k.length - MAX_ANALYSIS_SAMPLES)
      : samples16k;

  const frameRms: number[] = [];
  for (let off = 0; off + FRAME_LEN <= view.length; off += HOP_LEN) {
    let sumSq = 0;
    for (let i = 0; i < FRAME_LEN; i += 2) {
      const s = view[off + i];
      sumSq += s * s;
    }
    frameRms.push(Math.sqrt((sumSq * 2) / FRAME_LEN));
  }
  if (frameRms.length < 8) return null;

  let maxRms = 0;
  for (const r of frameRms) {
    if (r > maxRms) maxRms = r;
  }
  if (maxRms < 0.005) return null;
  const energyFloor = Math.max(0.004, maxRms * 0.16);

  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);
  const power = new Float32Array(FFT_SIZE / 2 + 1);
  const windowed = new Float32Array(FFT_SIZE);
  const rawFrame = new Float32Array(FRAME_LEN);
  const melLog = new Float32Array(NUM_MEL_FILTERS);

  const mfccSum = new Float64Array(NUM_MFCC);
  const mfccSqSum = new Float64Array(NUM_MFCC);
  const logF0Values: number[] = [];
  let centroidSum = 0;
  let rolloffSum = 0;
  let flatnessSum = 0;
  let voicedCount = 0;

  let frameIdx = 0;
  for (let off = 0; off + FRAME_LEN <= view.length; off += HOP_LEN, frameIdx++) {
    if (frameRms[frameIdx] < energyFloor) continue;

    let zcr = 0;
    for (let i = 0; i < FRAME_LEN; i++) {
      const s = view[off + i];
      rawFrame[i] = s;
      if (i > 0 && (s >= 0) !== (view[off + i - 1] >= 0)) {
        zcr += 1;
      }
    }
    if (zcr / FRAME_LEN > 0.38) continue;

    windowed.fill(0);
    for (let i = 0; i < FRAME_LEN; i++) {
      const prev = i > 0 ? rawFrame[i - 1] : rawFrame[0];
      const preEmph = rawFrame[i] - 0.97 * prev;
      windowed[i] = preEmph * HAMMING_WINDOW[i];
    }

    fftPowerSpectrum512(windowed, re, im, power);

    for (let m = 0; m < NUM_MEL_FILTERS; m++) {
      const filter = MEL_FILTERBANK[m];
      let e = 1e-10;
      for (let k = 0; k < filter.length; k++) {
        if (filter[k] > 0) e += power[k] * filter[k];
      }
      melLog[m] = Math.log(e);
    }

    for (let c = 0; c < NUM_MFCC; c++) {
      const row = DCT_MATRIX[c];
      let val = 0;
      for (let m = 0; m < NUM_MEL_FILTERS; m++) {
        val += row[m] * melLog[m];
      }
      mfccSum[c] += val;
      mfccSqSum[c] += val * val;
    }

    let totalPow = 1e-12;
    let weightedFreq = 0;
    let logPowSum = 0;
    const bins = power.length;
    for (let k = 1; k < bins; k++) {
      const p = power[k] + 1e-12;
      const hz = (k * SAMPLE_RATE) / FFT_SIZE;
      totalPow += p;
      weightedFreq += p * hz;
      logPowSum += Math.log(p);
    }
    const centroidHz = Math.max(80, weightedFreq / totalPow);
    centroidSum += Math.log2(centroidHz / 1000);

    let accumPow = 0;
    let rolloffBin = bins - 1;
    const targetPow = totalPow * 0.85;
    for (let k = 1; k < bins; k++) {
      accumPow += power[k] + 1e-12;
      if (accumPow >= targetPow) {
        rolloffBin = k;
        break;
      }
    }
    const rolloffHz = Math.max(100, (rolloffBin * SAMPLE_RATE) / FFT_SIZE);
    rolloffSum += Math.log2(rolloffHz / 1000);

    const geomMean = Math.exp(logPowSum / (bins - 1));
    const arithMean = totalPow / (bins - 1);
    flatnessSum += Math.min(1, geomMean / (arithMean + 1e-12));

    if (voicedCount % 3 === 0) {
      const pitch = estimateFramePitchHz(rawFrame);
      if (pitch) {
        logF0Values.push(Math.log2(pitch / 160));
      }
    }

    voicedCount += 1;
  }

  if (voicedCount < 6) return null;

  const vec = new Float32Array(EMBEDDING_DIM);
  for (let c = 0; c < NUM_MFCC; c++) {
    const mean = mfccSum[c] / voicedCount;
    const variance = Math.max(0, mfccSqSum[c] / voicedCount - mean * mean);
    const std = Math.sqrt(variance);
    // 适度缩放与去均值权衡，兼顾信道差异与音色辨别力
    vec[c] = mean * 0.14;
    vec[NUM_MFCC + c] = std * 0.1;
  }

  let pitchMedian = 0;
  let pitchIqr = 0;
  if (logF0Values.length >= 3) {
    logF0Values.sort((a, b) => a - b);
    pitchMedian = logF0Values[Math.floor(logF0Values.length / 2)];
    const q1 = logF0Values[Math.floor(logF0Values.length * 0.25)];
    const q3 = logF0Values[Math.floor(logF0Values.length * 0.75)];
    pitchIqr = q3 - q1;
  }
  vec[NUM_MFCC * 2] = pitchMedian * 1.45;
  vec[NUM_MFCC * 2 + 1] = pitchIqr * 0.65;

  vec[NUM_MFCC * 2 + 2] = (centroidSum / voicedCount) * 0.75;
  vec[NUM_MFCC * 2 + 3] = (rolloffSum / voicedCount) * 0.6;
  vec[NUM_MFCC * 2 + 4] = (flatnessSum / voicedCount) * 0.9;

  return l2Normalize(vec);
}

export function l2Normalize(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    normSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(normSq);
  const out = new Float32Array(vec.length);
  if (norm > 1e-8) {
    for (let i = 0; i < vec.length; i++) {
      out[i] = vec[i] / norm;
    }
  }
  return out;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA * normB);
  return denom > 1e-8 ? dot / denom : 0;
}

export interface VoiceprintClusterResult {
  speakerId: string;
  speakerLabel: string;
  isNew: boolean;
}

interface OnlineCluster {
  speakerId: string;
  speakerLabel: string;
  centroid: Float32Array;
  count: number;
  lastEndMs: number;
}

export class OfflineVoiceprintClusterer {
  private readonly similarityThreshold: number;
  private readonly maxSpeakers: number;
  private readonly labelPrefix: string;
  private clusters: OnlineCluster[] = [];
  private lastAssignedId = 'remote-1';
  private lastAssignedLabel: string;
  private lastEndMs = -1;

  constructor(options?: {
    similarityThreshold?: number;
    maxSpeakers?: number;
    labelPrefix?: string;
  }) {
    this.similarityThreshold = options?.similarityThreshold ?? 0.78;
    this.maxSpeakers = options?.maxSpeakers ?? 6;
    this.labelPrefix = options?.labelPrefix ?? '对方';
    this.lastAssignedLabel = `${this.labelPrefix} 1`;
  }

  reset(): void {
    this.clusters = [];
    this.lastAssignedId = 'remote-1';
    this.lastAssignedLabel = `${this.labelPrefix} 1`;
    this.lastEndMs = -1;
  }

  assignSpeaker(
    samples16k: Float32Array,
    startMs: number,
    endMs: number,
  ): VoiceprintClusterResult {
    const embedding = extractVoiceprintEmbedding(samples16k);
    if (!embedding) {
      if (this.clusters.length > 0 && this.lastEndMs >= 0 && startMs - this.lastEndMs <= 2500) {
        this.lastEndMs = Math.max(this.lastEndMs, endMs);
        return {
          speakerId: this.lastAssignedId,
          speakerLabel: this.lastAssignedLabel,
          isNew: false,
        };
      }
      const first = this.clusters[0];
      return {
        speakerId: first?.speakerId ?? 'remote-1',
        speakerLabel: first?.speakerLabel ?? `${this.labelPrefix} 1`,
        isNew: false,
      };
    }

    let bestCluster: OnlineCluster | null = null;
    let bestSim = -1;
    for (const c of this.clusters) {
      const rawSim = cosineSimilarity(embedding, c.centroid);
      // 适度时间连续性平滑：仅 1.2 秒内极近连贯语段给微弱加权，避免快速换人时把第二位发言人误吸进前一人
      const isRecentSame =
        c.speakerId === this.lastAssignedId &&
        c.lastEndMs >= 0 &&
        startMs - c.lastEndMs >= -300 &&
        startMs - c.lastEndMs <= 1200;
      const effectiveSim = isRecentSame ? Math.min(1, rawSim + 0.025) : rawSim;
      if (effectiveSim > bestSim) {
        bestSim = effectiveSim;
        bestCluster = c;
      }
    }

    const canMatchExisting =
      bestCluster !== null &&
      (bestSim >= this.similarityThreshold ||
        (this.clusters.length >= this.maxSpeakers && bestSim >= 0.52));

    if (canMatchExisting && bestCluster) {
      if (samples16k.length >= SAMPLE_RATE * 0.9) {
        const w = bestCluster.count;
        const merged = new Float32Array(bestCluster.centroid.length);
        for (let i = 0; i < merged.length; i++) {
          merged[i] = (bestCluster.centroid[i] * w + embedding[i]) / (w + 1);
        }
        bestCluster.centroid = l2Normalize(merged);
        bestCluster.count += 1;
      }
      bestCluster.lastEndMs = Math.max(bestCluster.lastEndMs, endMs);
      this.lastAssignedId = bestCluster.speakerId;
      this.lastAssignedLabel = bestCluster.speakerLabel;
      this.lastEndMs = endMs;
      return {
        speakerId: bestCluster.speakerId,
        speakerLabel: bestCluster.speakerLabel,
        isNew: false,
      };
    }

    const index = this.clusters.length + 1;
    const speakerId = `remote-${index}`;
    const speakerLabel = `${this.labelPrefix} ${index}`;
    const created: OnlineCluster = {
      speakerId,
      speakerLabel,
      centroid: embedding,
      count: 1,
      lastEndMs: endMs,
    };
    this.clusters.push(created);
    this.lastAssignedId = speakerId;
    this.lastAssignedLabel = speakerLabel;
    this.lastEndMs = endMs;

    return {
      speakerId,
      speakerLabel,
      isNew: true,
    };
  }
}

export function clusterVoiceprintsBatch(
  items: Array<{ samples16k: Float32Array; startMs: number; endMs: number }>,
  options?: { similarityThreshold?: number; maxSpeakers?: number; labelPrefix?: string },
): Array<{ speakerId: string; speakerLabel: string }> {
  const threshold = options?.similarityThreshold ?? 0.78;
  const maxSpeakers = options?.maxSpeakers ?? 6;
  const labelPrefix = options?.labelPrefix ?? '对方';

  if (items.length === 0) return [];

  const embeddings = items.map((item) => extractVoiceprintEmbedding(item.samples16k));
  const groups: Array<{ members: number[]; centroid: Float32Array; firstStartMs: number }> = [];

  for (let i = 0; i < items.length; i++) {
    const emb = embeddings[i];
    if (!emb) continue;
    groups.push({
      members: [i],
      centroid: emb,
      firstStartMs: items[i].startMs,
    });
  }

  // 平均连接凝聚聚类：先合并高相似片段，再约束不超过 maxSpeakers
  while (groups.length > 1) {
    let bestI = -1;
    let bestJ = -1;
    let bestSim = -1;
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        const sim = cosineSimilarity(groups[i].centroid, groups[j].centroid);
        if (sim > bestSim) {
          bestSim = sim;
          bestI = i;
          bestJ = j;
        }
      }
    }
    const shouldMerge =
      bestI >= 0 &&
      bestJ >= 0 &&
      (bestSim >= threshold || (groups.length > maxSpeakers && bestSim >= 0.5));
    if (!shouldMerge) break;

    const a = groups[bestI];
    const b = groups[bestJ];
    const totalCount = a.members.length + b.members.length;
    const mergedVec = new Float32Array(a.centroid.length);
    for (let d = 0; d < mergedVec.length; d++) {
      mergedVec[d] =
        (a.centroid[d] * a.members.length + b.centroid[d] * b.members.length) / totalCount;
    }
    a.members.push(...b.members);
    a.centroid = l2Normalize(mergedVec);
    a.firstStartMs = Math.min(a.firstStartMs, b.firstStartMs);
    groups.splice(bestJ, 1);
  }

  groups.sort((a, b) => a.firstStartMs - b.firstStartMs);

  const out: Array<{ speakerId: string; speakerLabel: string } | null> = new Array(items.length).fill(null);
  groups.forEach((group, idx) => {
    const spk = {
      speakerId: `remote-${idx + 1}`,
      speakerLabel: `${labelPrefix} ${idx + 1}`,
    };
    for (const m of group.members) {
      out[m] = spk;
    }
  });

  // 为过短或无明显有声段切片就近匹配前后邻近说话人
  return out.map((entry, idx) => {
    if (entry) return entry;
    for (let delta = 1; delta < out.length; delta++) {
      if (idx - delta >= 0 && out[idx - delta]) return out[idx - delta]!;
      if (idx + delta < out.length && out[idx + delta]) return out[idx + delta]!;
    }
    return { speakerId: 'remote-1', speakerLabel: `${labelPrefix} 1` };
  });
}
