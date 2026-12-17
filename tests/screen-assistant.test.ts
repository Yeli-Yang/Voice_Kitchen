// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  buildStandaloneSummaryHtml,
  ensureKeyframesReferencedInMarkdown,
  formatKeyframesForSummaryPrompt,
  resolveKeyframePlaceholdersInMarkdown,
} from '../src/services/export/keyframe-report';
import {
  extractRecentTranscriptSnippet,
  parseVisionAnalysisOutput,
} from '../src/services/screen-assistant';
import { renderSafeMarkdown } from '../src/services/security/sanitize';
import type { RecordingSession, SessionKeyframe } from '../src/types/domain';

describe('Windows Beta Screen Assistant & Keyframe Report', () => {
  const sampleKeyframes: SessionKeyframe[] = [
    {
      id: 'kf-1',
      timestamp: 135_000,
      capturedAt: 1700000135000,
      imagePath: 'C:\\Users\\Test\\AppData\\Roaming\\VoiceKitchen\\sessions\\s1\\keyframes\\kf-1.jpg',
      transcriptSnippet: '[02:10] 对方 (系统音): 这里返回了 403 报错',
      aiAnalysis: '📍 画面定位：Azure WAF 日志页\n🔍 核心问题：规则 942100 触发拦截\n💡 建议动作：添加排除规则',
      caption: 'Azure WAF 403 拦截日志',
    },
    {
      id: 'kf-2',
      timestamp: 240_000,
      capturedAt: 1700000240000,
      imagePath: 'C:\\Users\\Test\\AppData\\Roaming\\VoiceKitchen\\sessions\\s1\\keyframes\\kf-2.jpg',
      transcriptSnippet: '',
      aiAnalysis: '📍 画面定位：Application Gateway 后端池\n🔍 核心问题：健康探测超时\n💡 建议动作：检查 443 端口',
      caption: '后端池健康探测超时',
    },
  ];

  it('parses caption and 3-part war-room analysis cleanly', () => {
    const raw = [
      '图注：Azure WAF 403 拦截报错',
      '📍 画面定位：Azure Portal WAF 策略页',
      '🔍 核心问题：规则 942100 拦截了正常 API 请求',
      '💡 建议动作：对特定 Header 添加排除项并复测',
    ].join('\n');

    const parsed = parseVisionAnalysisOutput(raw);
    expect(parsed.caption).toBe('Azure WAF 403 拦截报错');
    expect(parsed.analysis).toContain('📍 画面定位');
    expect(parsed.analysis).not.toContain('图注：');
  });

  it('extracts recent 60s transcript snippet with speaker labels', () => {
    const session: RecordingSession = {
      id: 'sess-kf',
      title: '测试会议',
      createdAt: Date.now(),
      durationMs: 180_000,
      sourceLanguage: 'auto',
      targetLanguage: 'zh-CN',
      sampleRate: 16000,
      channels: 2,
      hasSystemAudio: true,
      hasMicAudio: true,
      speakerNames: { me: '我方', remote: '对方' },
      segments: [
        {
          id: 's1',
          speakerId: 'me',
          speakerLabel: '我方 (麦克风)',
          speakerRole: 'me',
          startMs: 10_000,
          endMs: 20_000,
          text: '开场寒暄（超出 60 秒窗口）',
        },
        {
          id: 's2',
          speakerId: 'remote',
          speakerLabel: '对方 (系统音)',
          speakerRole: 'remote',
          startMs: 140_000,
          endMs: 175_000,
          text: '你看屏幕上这个 403 报错',
        },
      ],
    };

    const snippet = extractRecentTranscriptSnippet(session, 60_000);
    expect(snippet).not.toContain('开场寒暄');
    expect(snippet).toContain('对方 (系统音): 你看屏幕上这个 403 报错');
  });

  it('formats keyframe prompt, appends unreferenced keyframes, renders data:image safely, and exports standalone HTML', () => {
    const promptBlock = formatKeyframesForSummaryPrompt(sampleKeyframes);
    expect(promptBlock).toContain('关键帧 #1 [02:15]');
    expect(promptBlock).toContain('[[KEYFRAME:#1]]');

    // Model only embedded #1 -> #2 should be appended under 关键画面佐证
    const withMissing = ensureKeyframesReferencedInMarkdown(
      '排查过程：\n[[KEYFRAME:#1]]\n结论：需要放行规则。',
      sampleKeyframes,
    );
    expect(withMissing).toContain('## 关键画面佐证');
    expect(withMissing).toContain('[[KEYFRAME:#2]]');

    const fakeDataUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD=';
    const resolved = resolveKeyframePlaceholdersInMarkdown(withMissing, sampleKeyframes, {
      'kf-1': fakeDataUrl,
      'kf-2': fakeDataUrl,
    });

    // Safe markdown allows data:image/jpeg while still blocking external https images
    const safeHtml = renderSafeMarkdown(`${resolved}\n\n![leak](https://evil.example.com/pixel.png)`);
    expect(safeHtml).toContain(`src="${fakeDataUrl}"`);
    expect(safeHtml).not.toContain('https://evil.example.com/pixel.png');

    const htmlDoc = buildStandaloneSummaryHtml(
      {
        id: 'sess-kf',
        title: 'Azure WAF 排查战报',
        createdAt: 1700000000000,
        durationMs: 300_000,
        sourceLanguage: 'auto',
        targetLanguage: 'zh-CN',
        sampleRate: 16000,
        channels: 2,
        hasSystemAudio: true,
        hasMicAudio: true,
        speakerNames: {},
        segments: [],
        keyframes: sampleKeyframes,
      },
      resolved,
    );
    expect(htmlDoc).toContain('<!DOCTYPE html>');
    expect(htmlDoc).toContain('Azure WAF 排查战报');
    expect(htmlDoc).toContain('含 2 张关键帧截图');
    expect(htmlDoc).toContain(`src="${fakeDataUrl}"`);
  });
});
