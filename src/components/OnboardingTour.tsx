import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Cpu,
  Download,
  Globe,
  Layers,
  LayoutTemplate,
  Mic,
  Route,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { getPlatformBridge } from '../services/platform';
import { useAppStore, type ActiveNavTab, type SettingsSubTab } from '../store/app-store';
import { APPLE_SPRING_CRISP } from './SpringPrimitives';

interface TourStep {
  id: string;
  badge: string;
  title: string;
  targetSelector: string;
  navTab: ActiveNavTab;
  settingsSubTab?: SettingsSubTab;
  icon: typeof Mic;
  summary: string;
  bullets: Array<{ label: string; text: string }>;
  tip?: string;
}

interface SpotlightRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export function OnboardingTour() {
  const bridge = getPlatformBridge();
  const onboardingDismissed = useAppStore((s) => Boolean(s.settings.onboardingDismissed));
  const updateSettings = useAppStore((s) => s.updateSettings);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const setSettingsSubTab = useAppStore((s) => s.setSettingsSubTab);

  const [stepIndex, setStepIndex] = useState(0);
  const [rect, setRect] = useState<SpotlightRect | null>(null);

  const steps = useMemo<TourStep[]>(() => {
    const isDesktop = bridge.isDesktop;
    const isMac = bridge.platformName === 'macos';
    const isWin = bridge.platformName === 'windows';

    return [
      {
        id: 'decoupled',
        badge: '核心概念 · 1 分钟上手',
        title: '录音、转写、大模型三者完全解耦',
        targetSelector: '[data-tour="studio-top-bar"]',
        navTab: 'studio',
        icon: Layers,
        summary:
          '欢迎使用 Voice Kitchen！哪怕你从未用过同类软件，也只需记住一件事：这里的三个能力互相独立，互不卡脖子。',
        bullets: [
          {
            label: '1. 录音（独立可用）',
            text: '不配任何账号或密钥，现在就能直接录制高清无损 WAV 音频。',
          },
          {
            label: '2. 语音转写 STT',
            text: isDesktop
              ? '负责把声音变成文字。桌面端已内置离线 Whisper，开箱就能直接出字幕。'
              : '负责把声音变成文字。可随时填入云端 STT 密钥开启实时字幕，或录后再一键转写。',
          },
          {
            label: '3. AI 大模型',
            text: '负责实时翻译与会后总结。以后换了更强的模型，随时可以对旧录音重新总结。',
          },
        ],
        tip: '完全不用担心一开始配错：先录下来，随时都能重新转写和重新总结。',
      },
      {
        id: 'recording',
        badge: '录音室 · 核心工作台',
        title: '双轨分离录音、实时字幕与悬浮窗',
        targetSelector: '[data-tour="studio-bottom-bar"]',
        navTab: 'studio',
        icon: Mic,
        summary: '在「录音室」点击底部红色按钮即可开录，单次最长支持 2 小时并自动防丢失保存。',
        bullets: [
          {
            label: '声道自由切换',
            text: isMac
              ? 'macOS 14.2+ 原生支持系统内录 + 麦克风双轨分离，无需虚拟声卡，自动区分「我方」与「对方」。'
              : isWin
                ? 'Windows 原生内置 WASAPI 系统内录 + 麦克风双轨分离，无需虚拟声卡，自动区分「我方」与「对方」。'
                : '支持「双轨」「仅麦克风」「仅电脑音」；录电脑音时在浏览器弹窗勾选分享音频即可。',
          },
          {
            label: '默认自动识别语种 + 同语种免译',
            text: '支持中 / 英 / 意 / 日及多语混说，默认自动识别源语言；识别出的语种与目标翻译语言一致时自动跳过翻译，不浪费额度；可独立开关「实时字幕」「实时翻译」与「置顶窗」。',
          },
          {
            label: '录后随时编辑与重转',
            text: '停录后可直接修改错别字、自定义说话人姓名，或点击「重新转写」补全更精准的文字。',
          },
        ],
      },
      {
        id: 'stt',
        badge: '服务与配置 · 语音转写',
        title: '配置语音转写 (STT) 服务',
        targetSelector: '[data-tour="settings-tab-stt"]',
        navTab: 'settings',
        settingsSubTab: 'stt',
        icon: Cpu,
        summary: '在这里管理「把语音转成文字」的引擎，支持本地离线与主流云端厂商。',
        bullets: [
          {
            label: isDesktop ? '默认内置离线 Whisper' : '一键直达密钥页',
            text: isDesktop
              ? '桌面端默认启用内置本地 Whisper，无需联网与费用；想追求极速或云端多人分辨，可再配 Azure / Groq 等。'
              : '选中任意云端厂商后，点击右上角「获取密钥」即可直达官方控制台申请。',
          },
          {
            label: '填完自动检测 & 拉取模型',
            text: '填好 Key 后无需手动点测试，系统会自动校验连通性并拉取可用语音模型列表。',
          },
          {
            label: '一键「清空配置」',
            text: '填错了或不想再用某个服务商？点击详情页右上角「清空配置」即可重置并移出应用链。',
          },
        ],
      },
      {
        id: 'ai',
        badge: '服务与配置 · AI 大模型',
        title: '配置 AI 大模型（翻译与总结）',
        targetSelector: '[data-tour="settings-tab-ai"]',
        navTab: 'settings',
        settingsSubTab: 'ai',
        icon: Sparkles,
        summary: '配好任意一个大模型后，即可解锁「录音实时翻译」和「一键生成会议纪要」。',
        bullets: [
          {
            label: '主流厂商 + 自定义中转站',
            text: '内置 OpenAI、Claude、Gemini、DeepSeek、通义千问、智谱、Ollama 等，也可添加任意 OpenAI/Claude 兼容接口。',
          },
          {
            label: '列表标签一眼看懂能力',
            text: '带「联网搜索」标签表示该厂商支持大模型原生联网；带「音频多模态」标签表示无需 STT 也能直接听音频总结。',
          },
          {
            label: '隐私本地保存',
            text: isDesktop
              ? '所有密钥均仅保存在你本机，不上传任何第三方服务器。'
              : 'Web 端可在「系统」设置里开启「仅本次会话保存密钥」，关闭标签页自动清除。',
          },
        ],
      },
      {
        id: 'search',
        badge: '服务与配置 · 联网搜索',
        title: '配置联网搜索（核查最新事实）',
        targetSelector: '[data-tour="settings-tab-search"]',
        navTab: 'settings',
        settingsSubTab: 'search',
        icon: Globe,
        summary: '会议提到新产品、行业术语或最新动态时，联网搜索可帮 AI 自动查证并附上引用来源。',
        bullets: [
          {
            label: 'AI 大模型原生联网',
            text: '只要你配好了一个带「联网搜索」标签的 AI 大模型，系统就会自动把「AI 原生联网」加入可用链，零额外配置。',
          },
          {
            label: '外置搜索引擎增强',
            text: '也可补充博查、Tavily、Brave、Exa 或自建 SearXNG，与原生联网串联互补。',
          },
        ],
      },
      {
        id: 'fallback',
        badge: '服务与配置 · Fallback 配置',
        title: 'Fallback 自动兜底与流式逐字上屏',
        targetSelector: '[data-tour="settings-tab-routing"]',
        navTab: 'settings',
        settingsSubTab: 'routing',
        icon: Route,
        summary: '不用担心单一服务偶尔超时或限流——所有已配好的服务都会自动组成 Fallback 接力链。',
        bullets: [
          {
            label: '配置完成自动按序加入',
            text: '每当你配好一个 STT、AI 或联网搜索，系统会自动按配置顺序加入链中：第 1 位标记为 main（主用），其余标记为 fallback：1 / 2…，支持随时上下调序。',
          },
          {
            label: '流式逐字上屏',
            text: '开启「流式逐字上屏」后，使用 Azure 或桌面内置本地 Whisper 均可实现边说边逐字实时显示。',
          },
          {
            label: '离线声纹区分多人',
            text: '开启离线声纹后，系统音轨里的多位远端发言人会自动标记为「对方 1 / 对方 2…」。',
          },
        ],
      },
      {
        id: 'templates',
        badge: '模板管理 · 定制纪要结构',
        title: '用模板控制 AI 的总结风格',
        targetSelector: '[data-tour="nav-templates"]',
        navTab: 'templates',
        icon: LayoutTemplate,
        summary: '不同场景需要不同格式的纪要，在「模板管理」里可以自由定制。',
        bullets: [
          {
            label: '开箱即用的内置模板',
            text: '内置「通用会议纪要」「技术支持与排障」「ELI5 通俗解释」等常用模板。',
          },
          {
            label: '自由新建与编辑',
            text: '你可以增删章节、调整语气或创建专属模板，让 AI 每次都按你的要求输出。',
          },
        ],
      },
      {
        id: 'export',
        badge: '总结工坊 & 历史记录 · 成品导出',
        title: '一键生成总结并导出 4 种文件',
        targetSelector: '[data-tour="nav-summary"]',
        navTab: 'summary',
        icon: Download,
        summary: '录音结束后进入「总结工坊」生成纪要，或在「历史记录」统一管理全部录音。',
        bullets: [
          {
            label: '支持 4 种成品导出',
            text: '可导出无损音频 WAV、转写/总结 Markdown (.md)、Word (.docx) 与排版精美的 PDF 文件。',
          },
          {
            label: '专属目录永久留存',
            text: isDesktop
              ? '桌面端导出文件默认保存在「文档 / VoiceKitchen Exports」独立文件夹，方便归档且永不随卸载丢失。'
              : 'Web 端点击导出后直接下载到浏览器默认下载目录。',
          },
        ],
      },
      {
        id: 'update-uninstall',
        badge: '关于与维护 · 更新与纯净卸载',
        title: '自动校验更新与极致纯净卸载',
        targetSelector: '[data-tour="nav-about"]',
        navTab: 'about',
        icon: ShieldCheck,
        summary: '点击左下角「关于与更新」可查看版本与更新；随时也能重看这份新手指引。',
        bullets: [
          {
            label: 'SHA-256 安全更新',
            text: '支持定时或手动检查 GitHub 新版本；桌面端下载安装包时自动校验 SHA-256 哈希，安全一键升级。',
          },
          {
            label: isDesktop ? '极致纯净卸载（零残留）' : '零安装即用即走',
            text: isWin
              ? 'Windows 卸载时会自动清除软件缓存、配置与开机自启注册表项，只保留你导出的 WAV / MD / DOCX / PDF。'
              : isMac
                ? 'macOS 可在「服务与配置 → 系统」点击「一键纯净卸载」，清完沙盒数据并将 App 移入废纸篓，只保留你的导出文件夹。'
                : 'Web 版无需安装；如需彻底清空浏览器本地记录，在「服务与配置 → 系统」或浏览器清理站点数据即可。',
          },
        ],
        tip: '以后想再看一遍？随时在「关于与更新」页面点击「重新查看新手指引」即可。',
      },
    ];
  }, [bridge.isDesktop, bridge.platformName]);

  const currentStep = steps[stepIndex] ?? steps[0];

  // 切换步骤时自动导航到对应页面/子标签，让用户直观看到真实界面
  useEffect(() => {
    if (onboardingDismissed || !currentStep) return;
    setActiveTab(currentStep.navTab);
    if (currentStep.settingsSubTab) {
      setSettingsSubTab(currentStep.settingsSubTab);
    }
  }, [onboardingDismissed, currentStep, setActiveTab, setSettingsSubTab]);

  // 追踪高亮目标元素的位置
  useLayoutEffect(() => {
    if (onboardingDismissed || !currentStep) {
      setRect(null);
      return;
    }

    let cancelled = false;
    const measure = () => {
      if (cancelled) return;
      const el = document.querySelector(currentStep.targetSelector) as HTMLElement | null;
      if (!el) {
        setRect(null);
        return;
      }
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) {
        setRect(null);
        return;
      }
      setRect({
        top: r.top,
        left: r.left,
        width: r.width,
        height: r.height,
      });
    };

    measure();
    const t1 = setTimeout(measure, 80);
    const t2 = setTimeout(measure, 240);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);

    return () => {
      cancelled = true;
      clearTimeout(t1);
      clearTimeout(t2);
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [onboardingDismissed, currentStep, stepIndex]);

  // 支持 Esc 跳过、左右方向键翻页
  useEffect(() => {
    if (onboardingDismissed) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        updateSettings({ onboardingDismissed: true });
      } else if (e.key === 'ArrowRight') {
        setStepIndex((i) => Math.min(steps.length - 1, i + 1));
      } else if (e.key === 'ArrowLeft') {
        setStepIndex((i) => Math.max(0, i - 1));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onboardingDismissed, steps.length, updateSettings]);

  // 当重新打开新手指引时，重置回第 1 步
  useEffect(() => {
    if (!onboardingDismissed) {
      setStepIndex(0);
    }
  }, [onboardingDismissed]);

  if (onboardingDismissed || !currentStep) return null;

  const Icon = currentStep.icon;
  const isFirst = stepIndex === 0;
  const isLast = stepIndex === steps.length - 1;
  const targetInBottomHalf = Boolean(
    rect &&
      typeof window !== 'undefined' &&
      rect.top + rect.height / 2 > window.innerHeight * 0.55,
  );

  const handleFinish = () => {
    updateSettings({ onboardingDismissed: true });
    setActiveTab('studio');
  };

  const handleSkip = () => {
    updateSettings({ onboardingDismissed: true });
  };

  return (
    <AnimatePresence>
      <div
        className="fixed inset-0 z-[90] pointer-events-auto"
        role="dialog"
        aria-modal="true"
        aria-label="Voice Kitchen 新手指引"
      >
        {/* 聚光灯遮罩层 */}
        {rect ? (
          <motion.div
            key={`spot-${currentStep.id}`}
            initial={{ opacity: 0 }}
            animate={{
              opacity: 1,
              top: rect.top - 5,
              left: rect.left - 5,
              width: rect.width + 10,
              height: rect.height + 10,
            }}
            transition={APPLE_SPRING_CRISP}
            className="fixed rounded-2xl pointer-events-none"
            style={{
              boxShadow: '0 0 0 9999px rgba(0, 0, 0, 0.44)',
              border: '2px solid var(--vk-accent)',
            }}
          >
            <span
              className="absolute -inset-1.5 rounded-[18px] animate-pulse motion-reduce:animate-none pointer-events-none"
              style={{ border: '2px solid var(--vk-accent)', opacity: 0.55 }}
            />
          </motion.div>
        ) : (
          <div
            className="fixed inset-0 pointer-events-none"
            style={{ background: 'rgba(0, 0, 0, 0.44)' }}
          />
        )}

        {/* 智能防遮挡浮层教学卡片：高亮区在下半屏时停靠上方，否则停靠右下 */}
        <div
          className={`fixed inset-0 flex justify-center md:justify-end p-4 md:p-8 pointer-events-none ${
            targetInBottomHalf ? 'items-start pt-16 md:pt-20' : 'items-end pb-6 md:pb-8'
          }`}
        >
          <motion.div
            key={currentStep.id}
            initial={{ opacity: 0, y: targetInBottomHalf ? -14 : 14, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: targetInBottomHalf ? -8 : 8, scale: 0.98 }}
            transition={APPLE_SPRING_CRISP}
            className="vk-glass-popover pointer-events-auto w-full max-w-lg rounded-[22px] overflow-hidden"
          >
            {/* 顶部进度条 */}
            <div className="h-1 w-full" style={{ background: 'var(--vk-surface-subtle)' }}>
              <div
                className="h-full transition-all duration-300"
                style={{
                  width: `${((stepIndex + 1) / steps.length) * 100}%`,
                  background: 'var(--vk-accent)',
                }}
              />
            </div>

            <div className="p-5 space-y-4">
              {/* 头部：步骤标签 + 跳过新手指引按钮 */}
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div
                    className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 text-white"
                    style={{ background: 'var(--vk-accent)' }}
                  >
                    <Icon className="w-4.5 h-4.5" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span
                        className="text-[11px] font-semibold px-2 py-0.5 rounded-full"
                        style={{ background: 'var(--vk-accent-soft)', color: 'var(--vk-accent)' }}
                      >
                        {currentStep.badge}
                      </span>
                      <span
                        className="text-[11px] font-mono tabular-nums"
                        style={{ color: 'var(--vk-text-tertiary)' }}
                      >
                        {stepIndex + 1} / {steps.length}
                      </span>
                    </div>
                    <h2 className="vk-section-title text-base mt-1 leading-snug">
                      {currentStep.title}
                    </h2>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={handleSkip}
                  className="vk-pressable shrink-0 px-2.5 py-1 rounded-xl border text-[11px] font-medium inline-flex items-center gap-1"
                  style={{
                    borderColor: 'var(--vk-border)',
                    color: 'var(--vk-text-secondary)',
                    background: 'var(--vk-surface-subtle)',
                  }}
                >
                  <X className="w-3 h-3" />
                  跳过新手指引
                </button>
              </div>

              {/* 概述 */}
              <p className="text-xs leading-relaxed" style={{ color: 'var(--vk-text-secondary)' }}>
                {currentStep.summary}
              </p>

              {/* 分点教学 */}
              <div
                className="rounded-2xl p-3.5 space-y-2.5 border"
                style={{
                  background: 'var(--vk-surface-subtle)',
                  borderColor: 'var(--vk-border)',
                }}
              >
                {currentStep.bullets.map((b) => (
                  <div key={b.label} className="text-xs leading-relaxed">
                    <span className="font-semibold" style={{ color: 'var(--vk-text-primary)' }}>
                      {b.label}：
                    </span>
                    <span style={{ color: 'var(--vk-text-secondary)' }}>{b.text}</span>
                  </div>
                ))}
              </div>

              {currentStep.tip && (
                <div
                  className="px-3 py-2 rounded-xl text-[11px] leading-relaxed"
                  style={{
                    background: 'var(--vk-accent-soft)',
                    color: 'var(--vk-accent)',
                  }}
                >
                  小贴士：{currentStep.tip}
                </div>
              )}

              {/* 底部导航与步骤点 */}
              <div className="flex items-center justify-between gap-3 pt-1">
                <div className="flex items-center gap-1.5">
                  {steps.map((s, idx) => (
                    <button
                      key={s.id}
                      type="button"
                      aria-label={`跳至第 ${idx + 1} 步：${s.title}`}
                      onClick={() => setStepIndex(idx)}
                      className="h-1.5 rounded-full transition-all"
                      style={{
                        width: idx === stepIndex ? '18px' : '6px',
                        background:
                          idx === stepIndex
                            ? 'var(--vk-accent)'
                            : idx < stepIndex
                              ? 'var(--vk-accent-soft)'
                              : 'var(--vk-border)',
                      }}
                    />
                  ))}
                </div>

                <div className="flex items-center gap-2">
                  {!isFirst && (
                    <button
                      type="button"
                      onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
                      className="vk-pressable px-3 py-1.5 rounded-xl border text-xs font-medium inline-flex items-center gap-1"
                      style={{
                        borderColor: 'var(--vk-border)',
                        background: 'var(--vk-surface-solid)',
                      }}
                    >
                      <ArrowLeft className="w-3.5 h-3.5" />
                      上一步
                    </button>
                  )}

                  {isLast ? (
                    <button
                      type="button"
                      onClick={handleFinish}
                      className="vk-pressable px-4 py-1.5 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1.5 shadow-sm"
                      style={{ background: 'var(--vk-accent)' }}
                    >
                      <Check className="w-3.5 h-3.5" />
                      开始使用
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setStepIndex((i) => Math.min(steps.length - 1, i + 1))}
                      className="vk-pressable px-4 py-1.5 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1.5 shadow-sm"
                      style={{ background: 'var(--vk-accent)' }}
                    >
                      下一步
                      <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </motion.div>
        </div>
      </div>
    </AnimatePresence>
  );
}
