use std::collections::VecDeque;

const VAD_SAMPLE_RATE: u32 = 16000;
pub const VAD_FRAME_SAMPLES: usize = 480; // 30ms @ 16kHz
const VAD_FRAME_MS: u64 = 30;

const PRE_ROLL_FRAMES: usize = 10; // 300ms
const ONSET_FRAMES: usize = 3; // 90ms
const END_SILENCE_FRAMES: usize = 17; // 510ms（兼顾换气完整性与低延迟切句）
const SOFT_MAX_FRAMES: usize = 180; // 5.4s（按完整意群自然切分，避免换气截断）
const SOFT_PAUSE_FRAMES: usize = 7; // 210ms
const HARD_MAX_FRAMES: usize = 360; // 10.8s 硬上限能量谷底切分
const MIN_UTTERANCE_FRAMES: usize = 15; // 450ms
const MIN_SYS_UTTERANCE_FRAMES: usize = 9; // 270ms 系统音短回应保留
const MIN_FLUSH_FRAMES: usize = 8; // 240ms

/// 16kHz 一阶 80Hz 高通滤波器：滤除空调/电流/视频低频嗡鸣，提升语音清晰度
struct HighPass80Hz {
    prev_x: f32,
    prev_y: f32,
}

impl HighPass80Hz {
    fn new() -> Self {
        Self {
            prev_x: 0.0,
            prev_y: 0.0,
        }
    }

    fn process_in_place(&mut self, samples: &mut [f32]) {
        // alpha = RC / (RC + dt) ≈ 0.969 @ 80Hz, 16kHz
        const ALPHA: f32 = 0.969;
        for s in samples.iter_mut() {
            let x = *s;
            let y = ALPHA * (self.prev_y + x - self.prev_x);
            self.prev_x = x;
            self.prev_y = y;
            *s = y;
        }
    }
}

/// 双轨统一轻量级人声增强与平滑降噪（80Hz 高通 + 辅音临场感预加重 + 平滑噪声门 + 自适应 AGC + tanh 软限幅）
struct VoiceEnhancer {
    is_sys: bool,
    max_gain: f32,
    agc_floor_rms: f32,
    pre_emph_prev: f32,
    noise_floor: f32,
    gate_gain: f32,
    agc_gain: f32,
}

impl VoiceEnhancer {
    fn new(is_sys: bool) -> Self {
        Self {
            is_sys,
            max_gain: if is_sys { 3.5 } else { 2.8 },
            agc_floor_rms: if is_sys { 0.004 } else { 0.008 },
            pre_emph_prev: 0.0,
            noise_floor: 0.004,
            gate_gain: 1.0,
            agc_gain: if is_sys { 1.35 } else { 1.1 },
        }
    }

    fn enhance_in_place(&mut self, samples: &mut [f32], raw_rms: f32, is_speech_active: bool) {
        if samples.is_empty() {
            return;
        }
        if !is_speech_active && raw_rms < 0.03 {
            self.noise_floor = (self.noise_floor * 0.95 + raw_rms * 0.05).clamp(0.0015, 0.025);
        }
        let gate_threshold = self.noise_floor * if self.is_sys { 1.7 } else { 1.9 };
        let target_gate = if is_speech_active || raw_rms >= gate_threshold {
            1.0_f32
        } else {
            0.22_f32
        };
        let gate_alpha = if target_gate > self.gate_gain { 0.45 } else { 0.14 };
        self.gate_gain = self.gate_gain * (1.0 - gate_alpha) + target_gate * gate_alpha;

        if is_speech_active && raw_rms > self.agc_floor_rms {
            let target_rms = 0.11_f32;
            let desired = (target_rms / raw_rms).clamp(1.0, self.max_gain);
            let alpha = if desired < self.agc_gain { 0.35 } else { 0.08 };
            self.agc_gain = self.agc_gain * (1.0 - alpha) + desired * alpha;
        }

        let total_gain = self.gate_gain * self.agc_gain;
        let mut prev = self.pre_emph_prev;
        for s in samples.iter_mut() {
            let x = *s;
            let crisped = 0.88 * x + 0.14 * (x - prev);
            prev = x;
            let boosted = crisped * total_gain;
            *s = if boosted.abs() > 0.85 {
                boosted.tanh()
            } else {
                boosted
            };
        }
        self.pre_emph_prev = prev;
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum VadChannel {
    Mic,
    Sys,
}

impl VadChannel {
    pub fn as_str(self) -> &'static str {
        match self {
            VadChannel::Mic => "mic",
            VadChannel::Sys => "sys",
        }
    }
}

#[derive(Clone, Debug)]
pub struct VadEmittedChunk {
    pub channel: VadChannel,
    pub samples_16k: Vec<f32>,
    pub start_ms: u64,
    pub end_ms: u64,
}

pub fn downsample_48k_box_to_16k(samples_48k: &[f32]) -> Vec<f32> {
    if samples_48k.len() < 3 {
        return Vec::new();
    }
    let out_len = samples_48k.len() / 3;
    let mut out = Vec::with_capacity(out_len);
    for chunk in samples_48k.chunks_exact(3) {
        out.push((chunk[0] + chunk[1] + chunk[2]) / 3.0);
    }
    out
}

fn analyze_frame(frame: &[f32]) -> (f32, f32) {
    let n = frame.len();
    if n == 0 {
        return (0.0, 0.0);
    }
    let mean = frame.iter().copied().sum::<f32>() / n as f32;
    let mut sq_sum = 0.0_f32;
    let mut zc = 0_usize;
    let mut prev = frame[0] - mean;
    for (i, &s) in frame.iter().enumerate() {
        let centered = s - mean;
        sq_sum += centered * centered;
        if i > 0 && ((prev >= 0.0 && centered < 0.0) || (prev < 0.0 && centered >= 0.0)) {
            zc += 1;
        }
        prev = centered;
    }
    ((sq_sum / n as f32).sqrt(), zc as f32 / n as f32)
}

struct ChannelVadState {
    channel: VadChannel,
    hpf: HighPass80Hz,
    enhancer: VoiceEnhancer,
    noise_floor: f32,
    speaking: bool,
    onset_count: usize,
    silence_count: usize,
    staging: Vec<f32>,
    pre_roll: VecDeque<Vec<f32>>,
    active_frames: Vec<Vec<f32>>,
    processed_ms: u64,
    utterance_start_ms: u64,
}

impl ChannelVadState {
    fn new(channel: VadChannel) -> Self {
        Self {
            channel,
            hpf: HighPass80Hz::new(),
            enhancer: VoiceEnhancer::new(channel == VadChannel::Sys),
            noise_floor: 0.004,
            speaking: false,
            onset_count: 0,
            silence_count: 0,
            staging: Vec::new(),
            pre_roll: VecDeque::with_capacity(PRE_ROLL_FRAMES + 1),
            active_frames: Vec::new(),
            processed_ms: 0,
            utterance_start_ms: 0,
        }
    }

    fn drain_frames(&mut self, samples_16k: &[f32]) -> Vec<Vec<f32>> {
        if !samples_16k.is_empty() {
            self.staging.extend_from_slice(samples_16k);
        }
        let mut frames = Vec::new();
        while self.staging.len() >= VAD_FRAME_SAMPLES {
            let mut frame: Vec<f32> = self.staging.drain(..VAD_FRAME_SAMPLES).collect();
            self.hpf.process_in_place(&mut frame);
            frames.push(frame);
        }
        frames
    }

    fn step_frame(
        &mut self,
        mut frame: Vec<f32>,
        current_time_ms: u64,
        external_sys_peak_rms: f32,
    ) -> Option<VadEmittedChunk> {
        self.processed_ms = self.processed_ms.saturating_add(VAD_FRAME_MS);
        let base_ms = current_time_ms.max(self.processed_ms);
        let (rms, zcr) = analyze_frame(&frame);
        let voice_band_ok = zcr <= 0.45 || rms >= 0.04;

        let onset_threshold = if self.channel == VadChannel::Sys {
            (self.noise_floor * 2.4).max(0.0055)
        } else {
            (self.noise_floor * 2.8).max(0.010)
        };
        let hold_threshold = if self.channel == VadChannel::Sys {
            (self.noise_floor * 1.6).max(0.0035)
        } else {
            (self.noise_floor * 1.8).max(0.006)
        };

        let mut echo_suppressed_onset = false;
        let mut echo_suppressed_hold = false;
        if self.channel == VadChannel::Mic && external_sys_peak_rms > 0.015 {
            if rms < external_sys_peak_rms * 0.45 {
                echo_suppressed_onset = true;
            }
            if rms < hold_threshold.max(external_sys_peak_rms * 0.35) {
                echo_suppressed_hold = true;
            }
        }

        if !self.speaking {
            let is_onset = voice_band_ok && !echo_suppressed_onset && rms >= onset_threshold;
            self.enhancer.enhance_in_place(&mut frame, rms, is_onset);
            self.pre_roll.push_back(frame);
            if self.pre_roll.len() > PRE_ROLL_FRAMES {
                self.pre_roll.pop_front();
            }

            if is_onset {
                self.onset_count += 1;
                if self.onset_count >= ONSET_FRAMES {
                    self.speaking = true;
                    self.silence_count = 0;
                    self.active_frames = self.pre_roll.drain(..).collect();
                    let pre_roll_ms = (self.active_frames.len() as u64) * VAD_FRAME_MS;
                    self.utterance_start_ms = base_ms.saturating_sub(pre_roll_ms);
                }
            } else {
                self.onset_count = 0;
                if !echo_suppressed_onset {
                    self.noise_floor = (self.noise_floor * 0.96 + rms * 0.04).clamp(0.002, 0.030);
                }
            }
            return None;
        }

        let is_voice_held = voice_band_ok && !echo_suppressed_hold && rms >= hold_threshold;
        self.enhancer.enhance_in_place(&mut frame, rms, is_voice_held);
        self.active_frames.push(frame);
        if is_voice_held {
            self.silence_count = 0;
        } else {
            self.silence_count += 1;
        }

        let total_frames = self.active_frames.len();
        let hit_end_silence = self.silence_count >= END_SILENCE_FRAMES;
        let hit_soft_split = total_frames >= SOFT_MAX_FRAMES && self.silence_count >= SOFT_PAUSE_FRAMES;
        let hit_hard_cap = total_frames >= HARD_MAX_FRAMES;

        if hit_end_silence || hit_soft_split {
            let min_frames = if self.channel == VadChannel::Sys {
                MIN_SYS_UTTERANCE_FRAMES
            } else {
                MIN_UTTERANCE_FRAMES
            };
            return self.finalize_utterance(base_ms, min_frames, false);
        }
        if hit_hard_cap {
            return self.split_at_energy_trough();
        }
        None
    }

    fn split_at_energy_trough(&mut self) -> Option<VadEmittedChunk> {
        let total_frames = self.active_frames.len();
        let search_start = total_frames.saturating_sub(40).max(MIN_UTTERANCE_FRAMES);
        let search_end = total_frames.saturating_sub(4);
        if search_start >= search_end {
            let end_ms = self
                .utterance_start_ms
                .saturating_add((total_frames as u64) * VAD_FRAME_MS);
            return self.finalize_utterance(end_ms, MIN_UTTERANCE_FRAMES, false);
        }

        let mut split_idx = search_end - 1;
        let mut lowest_rms = f32::INFINITY;
        for i in search_start..search_end {
            let (rms, _) = analyze_frame(&self.active_frames[i]);
            if rms < lowest_rms {
                lowest_rms = rms;
                split_idx = i;
            }
        }

        let tail_frames = self.active_frames.split_off(split_idx);
        let head_frames = std::mem::take(&mut self.active_frames);
        let start_ms = self.utterance_start_ms;
        let split_end_ms = start_ms.saturating_add((split_idx as u64) * VAD_FRAME_MS);

        self.active_frames = tail_frames;
        self.utterance_start_ms = split_end_ms;
        self.silence_count = 0;

        self.build_emitted_chunk(head_frames, start_ms, split_end_ms, MIN_UTTERANCE_FRAMES, false)
    }

    fn flush(&mut self, current_time_ms: u64) -> Option<VadEmittedChunk> {
        let tail = std::mem::take(&mut self.staging);
        if !self.speaking && self.onset_count == 0 {
            self.pre_roll.clear();
            return None;
        }
        if !self.speaking && self.onset_count > 0 {
            self.active_frames = self.pre_roll.drain(..).collect();
            if !tail.is_empty() {
                self.active_frames.push(tail);
            }
            self.onset_count = 0;
            let pre_roll_ms = (self.active_frames.len() as u64) * VAD_FRAME_MS;
            self.utterance_start_ms = current_time_ms.saturating_sub(pre_roll_ms);
            return self.finalize_utterance(current_time_ms, MIN_FLUSH_FRAMES, true);
        }
        if !tail.is_empty() {
            self.active_frames.push(tail);
        }
        self.finalize_utterance(current_time_ms, MIN_FLUSH_FRAMES, true)
    }

    fn finalize_utterance(
        &mut self,
        end_ms: u64,
        min_frames: usize,
        check_rms: bool,
    ) -> Option<VadEmittedChunk> {
        let frames = std::mem::take(&mut self.active_frames);
        let start_ms = self.utterance_start_ms;
        self.speaking = false;
        self.onset_count = 0;
        self.silence_count = 0;
        self.pre_roll.clear();
        self.build_emitted_chunk(frames, start_ms, end_ms, min_frames, check_rms)
    }

    fn build_emitted_chunk(
        &self,
        frames: Vec<Vec<f32>>,
        start_ms: u64,
        end_ms: u64,
        min_frames: usize,
        check_rms: bool,
    ) -> Option<VadEmittedChunk> {

        let total_samples: usize = frames.iter().map(|f| f.len()).sum();
        if frames.len() < min_frames || total_samples < min_frames * VAD_FRAME_SAMPLES {
            return None;
        }

        let mut merged = Vec::with_capacity(total_samples);
        for f in frames {
            merged.extend_from_slice(&f);
        }
        if check_rms {
            let sq: f32 = merged.iter().map(|s| s * s).sum();
            if (sq / merged.len() as f32).sqrt() <= 0.004 {
                return None;
            }
        }
        let duration_ms = ((total_samples as u64) * 1000) / VAD_SAMPLE_RATE as u64;
        Some(VadEmittedChunk {
            channel: self.channel,
            samples_16k: merged,
            start_ms,
            end_ms: end_ms.max(start_ms.saturating_add(duration_ms)),
        })
    }
}

pub struct DualChannelVad {
    echo_gate_enabled: bool,
    mic: ChannelVadState,
    sys: ChannelVadState,
    sys_recent_rms: VecDeque<f32>,
}

impl DualChannelVad {
    pub fn new(echo_gate_enabled: bool) -> Self {
        Self {
            echo_gate_enabled,
            mic: ChannelVadState::new(VadChannel::Mic),
            sys: ChannelVadState::new(VadChannel::Sys),
            sys_recent_rms: VecDeque::with_capacity(6),
        }
    }

    pub fn set_echo_gate_enabled(&mut self, enabled: bool) {
        self.echo_gate_enabled = enabled;
        if !enabled {
            self.sys_recent_rms.clear();
        }
    }

    pub fn push(
        &mut self,
        mic_16k: &[f32],
        sys_16k: &[f32],
        current_time_ms: u64,
    ) -> Vec<VadEmittedChunk> {
        let mut emitted = Vec::new();
        let sys_frames = self.sys.drain_frames(sys_16k);
        let mic_frames = self.mic.drain_frames(mic_16k);
        let steps = sys_frames.len().max(mic_frames.len());

        let mut sys_iter = sys_frames.into_iter();
        let mut mic_iter = mic_frames.into_iter();

        for idx in 0..steps {
            let frame_time_ms =
                current_time_ms.saturating_sub(((steps - 1 - idx) as u64) * VAD_FRAME_MS);
            if let Some(sf) = sys_iter.next() {
                let (rms, _) = analyze_frame(&sf);
                self.sys_recent_rms.push_back(rms);
                if self.sys_recent_rms.len() > 5 {
                    self.sys_recent_rms.pop_front();
                }
                if let Some(chunk) = self.sys.step_frame(sf, frame_time_ms, 0.0) {
                    emitted.push(chunk);
                }
            } else if !self.sys_recent_rms.is_empty() {
                self.sys_recent_rms.push_back(0.0);
                if self.sys_recent_rms.len() > 5 {
                    self.sys_recent_rms.pop_front();
                }
            }
            if let Some(mf) = mic_iter.next() {
                let sys_peak = if self.echo_gate_enabled {
                    self.sys_recent_rms.iter().copied().fold(0.0_f32, f32::max)
                } else {
                    0.0
                };
                if let Some(chunk) = self.mic.step_frame(mf, frame_time_ms, sys_peak) {
                    emitted.push(chunk);
                }
            }
        }
        emitted
    }

    pub fn flush(&mut self, current_time_ms: u64) -> Vec<VadEmittedChunk> {
        let mut emitted = Vec::new();
        if let Some(s) = self.sys.flush(current_time_ms) {
            emitted.push(s);
        }
        if let Some(m) = self.mic.flush(current_time_ms) {
            emitted.push(m);
        }
        self.sys_recent_rms.clear();
        emitted
    }

    pub fn flush_channel(
        &mut self,
        channel: VadChannel,
        current_time_ms: u64,
    ) -> Option<VadEmittedChunk> {
        match channel {
            VadChannel::Mic => self.mic.flush(current_time_ms),
            VadChannel::Sys => {
                self.sys_recent_rms.clear();
                self.sys.flush(current_time_ms)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_tone(frames: usize, amp: f32) -> Vec<f32> {
        let n = frames * VAD_FRAME_SAMPLES;
        (0..n)
            .map(|i| ((2.0 * std::f32::consts::PI * 300.0 * i as f32) / 16000.0).sin() * amp)
            .collect()
    }

    fn make_silence(frames: usize) -> Vec<f32> {
        vec![0.0; frames * VAD_FRAME_SAMPLES]
    }

    #[test]
    fn emits_utterance_after_end_silence() {
        let mut vad = DualChannelVad::new(false);
        let speech = make_tone(30, 0.15); // 900ms
        let silence = make_silence(22); // 660ms

        let c1 = vad.push(&speech, &[], 900);
        assert!(c1.is_empty());

        let c2 = vad.push(&silence, &[], 1560);
        assert_eq!(c2.len(), 1);
        assert_eq!(c2[0].channel, VadChannel::Mic);
        assert!(c2[0].samples_16k.len() >= 30 * VAD_FRAME_SAMPLES);
    }

    #[test]
    fn separates_simultaneous_mic_and_sys_tracks() {
        let mut vad = DualChannelVad::new(true);
        let mic_speech = make_tone(25, 0.25);
        let sys_speech = make_tone(25, 0.20);
        let silence = make_silence(22);

        let _ = vad.push(&mic_speech, &sys_speech, 750);
        let chunks = vad.push(&silence, &silence, 1410);
        assert_eq!(chunks.len(), 2);
        assert!(chunks.iter().any(|c| c.channel == VadChannel::Mic));
        assert!(chunks.iter().any(|c| c.channel == VadChannel::Sys));
    }

    #[test]
    fn echo_gate_suppresses_low_mic_bleed_but_allows_loud_barge_in() {
        let mut vad = DualChannelVad::new(true);
        let sys_loud = make_tone(25, 0.20);
        let mic_bleed = make_tone(25, 0.03); // < 0.45 * 0.20 => gated
        let silence = make_silence(22);

        let _ = vad.push(&mic_bleed, &sys_loud, 750);
        let chunks = vad.push(&silence, &silence, 1410);
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].channel, VadChannel::Sys);

        // Loud user barge-in (0.20 >= 0.45 * 0.20)
        let mic_barge = make_tone(25, 0.20);
        let _ = vad.push(&mic_barge, &sys_loud, 2200);
        let chunks2 = vad.push(&silence, &silence, 2900);
        assert_eq!(chunks2.len(), 2);
    }

    #[test]
    fn headphone_mode_disables_echo_gate_and_preserves_quiet_barge_in() {
        let mut vad = DualChannelVad::new(false);
        let sys_loud = make_tone(25, 0.25);
        let mic_quiet = make_tone(25, 0.04); // would be suppressed if echo_gate_enabled=true
        let silence = make_silence(22);

        let _ = vad.push(&mic_quiet, &sys_loud, 750);
        let chunks = vad.push(&silence, &silence, 1410);
        assert_eq!(chunks.len(), 2);
        assert!(chunks.iter().any(|c| c.channel == VadChannel::Mic));
        assert!(chunks.iter().any(|c| c.channel == VadChannel::Sys));
    }

    #[test]
    fn hard_cap_splits_at_energy_trough_and_retains_tail() {
        let mut vad = DualChannelVad::new(false);
        let part1 = make_tone(330, 0.20);
        let quiet_dip = make_tone(5, 0.02);
        let tail = make_tone(25, 0.22);

        assert!(vad.push(&part1, &[], 9900).is_empty());
        assert!(vad.push(&quiet_dip, &[], 10050).is_empty());
        let split_chunks = vad.push(&tail, &[], 10800);
        assert_eq!(split_chunks.len(), 1);

        let flushed = vad.flush(10800);
        assert_eq!(flushed.len(), 1);
    }

    #[test]
    fn echo_gate_decays_when_system_stream_stops() {
        let mut vad = DualChannelVad::new(true);
        let sys_loud = make_tone(5, 0.25);
        let mic_quiet = make_tone(5, 0.04);
        let _ = vad.push(&mic_quiet, &sys_loud, 150);

        // System audio stops sending frames while mic speaks normally -> recent peak decays quickly
        let mic_only = make_tone(30, 0.04);
        let silence = make_silence(22);
        let _ = vad.push(&mic_only, &[], 1050);
        let chunks = vad.push(&silence, &[], 1710);
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].channel, VadChannel::Mic);
    }

    #[test]
    fn set_echo_gate_enabled_toggles_suppression_dynamically() {
        let mut vad = DualChannelVad::new(true);
        let sys_loud = make_tone(25, 0.25);
        let mic_quiet = make_tone(25, 0.04);
        let silence = make_silence(22);

        // With echo gate enabled, quiet mic during loud sys is suppressed
        let _ = vad.push(&mic_quiet, &sys_loud, 750);
        let c1 = vad.push(&silence, &silence, 1410);
        assert_eq!(c1.len(), 1);
        assert_eq!(c1[0].channel, VadChannel::Sys);

        // Switching to headphones mid-session disables echo gate and preserves quiet mic speech
        vad.set_echo_gate_enabled(false);
        let _ = vad.push(&mic_quiet, &sys_loud, 2200);
        let c2 = vad.push(&silence, &silence, 2860);
        assert_eq!(c2.len(), 2);
        assert!(c2.iter().any(|c| c.channel == VadChannel::Mic));
        assert!(c2.iter().any(|c| c.channel == VadChannel::Sys));

        // Switching back to speakers re-enables suppression
        vad.set_echo_gate_enabled(true);
        let _ = vad.push(&mic_quiet, &sys_loud, 3650);
        let c3 = vad.push(&silence, &silence, 4310);
        assert_eq!(c3.len(), 1);
        assert_eq!(c3[0].channel, VadChannel::Sys);
    }
}
