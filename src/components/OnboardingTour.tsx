import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowLeft,
  ArrowRight,
  Camera,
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
  const [isMobileViewport, setIsMobileViewport] = useState(
    () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(max-width: 767px)').matches,
  );
  const dialogCardRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 767px)');
    const onChange = (ev: MediaQueryListEvent) => setIsMobileViewport(ev.matches);
    setIsMobileViewport(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const steps = useMemo<TourStep[]>(() => {
    const isDesktop = bridge.isDesktop;
    const isMac = bridge.platformName === 'macos';
    const isWin = bridge.platformName === 'windows';
    const utilityAnchor = isMobileViewport ? '右上角顶栏' : '左下角';

    return [
      {
        id: 'decoupled',
        badge: '核心概念 · 1 分钟上手',
        title: '录音、STT、Model 三者完全解耦',
        targetSelector: '[data-tour="studio-top-bar"]',
        navTab: 'studio',
        icon: Layers,
        summary:
          '欢迎使用 Voice Kitchen！只需记住一件事：这里的三个能力互相独立，互不卡脖子。',
        bullets: [
          {
            label: '1. 录音（独立可用）',
            text: '无需配置任何账号或 API Key，现在就能直接录制 16kHz 双声道 WAV 音频。',
          },
          {
            label: '2. STT',
            text: isDesktop
              ? '把语音转成文字。桌面端支持按需一键下载离线 Whisper，也可接入云端 STT。'
              : '把语音转成文字。填入云端 API Key 即可开启实时字幕或录后重新转写。',
          },
          {
            label: '3. Model',
            text: '负责实时翻译与会后总结，可随时对历史录音更换模型重新总结。',
          },
        ],
        tip: '不用担心一开始配错：先录下来，随时都能重新转写和重新总结。',
      },
      {
        id: 'recording',
        badge: '录音 · 核心工作台',
        title: '双轨分离录音、实时字幕与悬浮窗',
        targetSelector: '[data-tour="studio-bottom-bar"]',
        navTab: 'studio',
        icon: Mic,
        summary: '在「录音」点击底部红色按钮即可开录，无固定时长上限并自动防丢失保存。',
        bullets: [
          {
            label: '声道自由切换',
            text: isMac
              ? 'macOS 14.2+ 原生支持系统音频 + 麦克风双轨分离，无需虚拟声卡，自动区分「我方」与「对方」。'
              : isWin
                ? 'Windows 原生内置 WASAPI 系统音频 + 麦克风双轨分离，无需虚拟声卡，自动区分「我方」与「对方」。'
                : '支持「双轨」「仅麦克风」「仅系统音」；录系统音时在浏览器弹窗中勾选分享系统音频即可。',
          },
          {
            label: '自动识别语种 + 同语种跳过翻译',
            text: '支持中 / 英 / 意 / 日及多语混说，默认自动识别源语言，与目标语言一致时自动跳过翻译；可独立开关「实时字幕」「实时翻译」与「悬浮窗」。',
          },
          {
            label: '录后随时编辑与重新转写',
            text: '停止录音后可直接修改错别字、重命名发言人，或点击「重新转写」补全更精准的转写稿。',
          },
        ],
      },
      {
        id: 'vision-assistant',
        badge: '新能力 · 屏幕视觉分析与图文总结',
        title: '一键抓屏解读，沉淀图文战报',
        targetSelector: '[data-tour="studio-bottom-bar"]',
        navTab: 'studio',
        icon: Camera,
        summary: '会议中看到报错、架构图或 PPT 时，随时抓屏结合近 30 秒语音流式解读，并自动沉淀进会后图文总结。',
        bullets: [
          {
            label: isWin
              ? 'Windows 智能框选（Alt+A）'
              : isMac
                ? 'macOS 窗口框选（⌥A）'
                : 'Web 屏幕 / 截图裁剪（Alt+A）',
            text: isWin
              ? '按 Alt+A 或点「抓屏」瞬间定屏，自动识别窗口与控件元素（滚轮可切层级，拖拽自由裁剪）。'
              : isMac
                ? '按 Option+A 或点「抓屏」瞬间定屏，自动识别可见窗口或自由拖拽裁剪（纯语音录音仍无需录屏权限）。'
                : '点「抓屏」或按 Alt+A 截取屏幕画面并拖拽框选（移动端自动唤起系统图片/截图选择器）。',
          },
          {
            label: '听画结合 + 关键帧图文报告',
            text: '自动附带近 30 秒实时字幕流式解读，并在「AI总结」内联渲染关键帧截图，支持导出独立图文 HTML 与 PDF。',
          },
        ],
        tip: '默认复用主用 Model，也可以在「设置 → 视觉分析 Model」单独指定视觉模型。',
      },
      {
        id: 'stt',
        badge: '服务配置 · 语音转文字',
        title: '配置语音转文字服务',
        targetSelector: '[data-tour="settings-tab-stt"]',
        navTab: 'settings',
        settingsSubTab: 'stt',
        icon: Cpu,
        summary: '管理语音识别引擎，支持本地离线与云端服务商。',
        bullets: [
          {
            label: isDesktop ? '按需下载本地 Whisper' : '一键获取 API Key',
            text: isDesktop
              ? '桌面端支持按需一键下载离线 Whisper，无需联网与费用；也可配置 Azure / Groq 等云端 STT。'
              : '选中云端服务商后，点击右上角「获取 API Key」即可直达控制台。',
          },
          {
            label: '自动检测与拉取模型',
            text: '填好 API Key 后自动校验连通性并拉取可用模型。',
          },
          {
            label: '清空配置',
            text: '点击右上角「清空配置」即可重置并移出 Fallback 链。',
          },
        ],
      },
      {
        id: 'ai',
        badge: '服务配置 · 大模型',
        title: '配置大模型',
        targetSelector: '[data-tour="settings-tab-ai"]',
        navTab: 'settings',
        settingsSubTab: 'ai',
        icon: Sparkles,
        summary: '配好任意模型即可开启实时翻译与会后总结，每个服务商均可分别指定翻译模型、总结模型与思考模式。',
        bullets: [
          {
            label: '主流服务商 + 自定义 Endpoint',
            text: '内置 OpenAI、Claude、Gemini、DeepSeek、通义、Ollama 等，并支持任意 OpenAI / Claude 兼容网关。',
          },
          {
            label: '能力标签',
            text: '「联网搜索」支持原生联网；「音频多模态」支持慢轨原声校准与实时音频翻译，靠真实发音救回听岔生僻词。',
          },
          {
            label: '本地保存 API Key',
            text: isDesktop
              ? '所有 API Key 仅保存在本机。'
              : `Web 版可在${utilityAnchor}「设置」中开启「仅本次会话保存 API Key」。`,
          },
        ],
      },
      {
        id: 'search',
        badge: '服务配置 · 联网搜索',
        title: '配置联网搜索',
        targetSelector: '[data-tour="settings-tab-search"]',
        navTab: 'settings',
        settingsSubTab: 'search',
        icon: Globe,
        summary: '总结时自动核查专有名词与最新事实并附上参考来源。',
        bullets: [
          {
            label: 'Model 原生联网',
            text: '配好带「联网搜索」标签的 Model 后，自动加入可用 Fallback 链，零额外配置。',
          },
          {
            label: '外置搜索引擎',
            text: '可补充博查、Tavily、Brave Search 或自建 SearXNG，与原生联网互补。',
          },
        ],
      },
      {
        id: 'fallback',
        badge: '服务配置 · Fallback',
        title: 'Fallback 链与流式 STT',
        targetSelector: '[data-tour="settings-tab-routing"]',
        navTab: 'settings',
        settingsSubTab: 'routing',
        icon: Route,
        summary: '已配置的服务商会自动组成 Fallback 链，主用异常时无缝切换。',
        bullets: [
          {
            label: '自动入链与排序',
            text: '第 1 位为主用，其余依次为 Fallback 1 / 2…，支持随时调整优先级或开关总开关。',
          },
          {
            label: '流式 STT',
            text: isDesktop
              ? '开启「流式 STT」后，Azure、Qwen-ASR 与本地 Whisper 均支持实时字幕。'
              : '开启「流式 STT」后，Azure 与 Qwen-ASR 支持实时字幕。',
          },
          {
            label: '双轨清晰区分',
            text: '麦克风与系统音频物理分离，稳定标记「我方」与「对方」，点击发言人名称即可重命名。',
          },
        ],
      },
      {
        id: 'templates',
        badge: '模板与词库 · 定制纪要结构',
        title: '用模板与词库控制总结质量',
        targetSelector: '[data-tour="nav-templates"]',
        navTab: 'templates',
        icon: LayoutTemplate,
        summary: '在「模板与词库」中可以定制总结模板与专业术语词库。',
        bullets: [
          {
            label: '开箱即用的内置模板',
            text: '内置「通用会议」「技术支持」「ELI5」「疑难排查 Prompt」四套常用模板。',
          },
          {
            label: '自由新建与编辑',
            text: '可以增删章节、调整语气或创建专属模板，让 Model 按您的要求输出。',
          },
        ],
      },
      {
        id: 'export',
        badge: 'AI总结 & 历史记录 · 成品导出',
        title: '一键生成总结并导出 3 种文件',
        targetSelector: '[data-tour="nav-summary"]',
        navTab: 'summary',
        icon: Download,
        summary: '停止录音后进入「AI总结」生成纪要，或在「历史记录」统一管理全部录音。',
        bullets: [
          {
            label: '支持 3 种成品导出',
            text: '可导出 16kHz 双声道 WAV 音频、Markdown 转写稿与排版精美的总结 PDF。',
          },
          {
            label: '专属目录留存',
            text: isDesktop
              ? '桌面端导出文件默认保存在「文档 / VoiceKitchen Exports」独立文件夹，卸载时不受影响。'
              : 'Web 版点击导出后直接下载到浏览器默认下载目录。',
          },
        ],
      },
      {
        id: 'update-uninstall',
        badge: isDesktop ? '关于与更新 · 更新与纯净卸载' : '关于与更新 · 版本与隐私',
        title: isDesktop ? '自动校验更新与纯净卸载' : '版本检查与本地数据管理',
        targetSelector: '[data-tour="nav-about"]',
        navTab: 'about',
        icon: ShieldCheck,
        summary: `点击${utilityAnchor}「关于」图标可查看版本与更新，也能随时重看这份新手指引。`,
        bullets: [
          {
            label: isDesktop ? 'SHA-256 安全更新' : '自动检测新版',
            text: isDesktop
              ? '支持定时或手动检查 GitHub 新版本；桌面端下载安装包时自动校验 SHA-256 指纹，安全升级。'
              : '支持定时或手动检查 Web 版新部署，一键刷新加载最新版本。',
          },
          {
            label: isDesktop ? '纯净卸载（零残留）' : '零安装即用即走',
            text: isWin
              ? 'Windows 卸载时可一键清除应用缓存、配置与开机自启项，完整保留已导出的 WAV / Markdown / PDF。'
              : isMac
                ? `macOS 可点击${utilityAnchor}「设置」图标进入「一键纯净卸载」，清理应用数据并将 App 移入废纸篓，完整保留导出文件夹。`
                : `Web 版无需安装；可在${utilityAnchor}「设置」图标中开启「仅本次会话保存 API Key」，或通过浏览器站点设置清理本地数据。`,
          },
        ],
        tip: `以后想再看一遍？随时点击${utilityAnchor}「关于」图标中的「重新查看新手指引」即可。`,
      },
    ];
  }, [bridge.isDesktop, bridge.platformName, isMobileViewport]);

  const currentStep = steps[stepIndex] ?? steps[0];

  // 切换步骤时自动导航到对应页面/子标签，让用户直观看到真实界面
  useEffect(() => {
    if (onboardingDismissed || !currentStep) return;
    setActiveTab(currentStep.navTab);
    if (currentStep.settingsSubTab) {
      setSettingsSubTab(currentStep.settingsSubTab);
    }
  }, [onboardingDismissed, currentStep, setActiveTab, setSettingsSubTab]);

  // 追踪高亮目标元素的位置（兼容移动端隐藏副本、懒加载视图与横向滚动导航栏）
  useLayoutEffect(() => {
    if (onboardingDismissed || !currentStep) {
      setRect(null);
      return;
    }

    let cancelled = false;
    let scrolledOnce = false;

    const findVisibleTarget = (): HTMLElement | null => {
      const nodes = Array.from(
        document.querySelectorAll(currentStep.targetSelector),
      ) as HTMLElement[];
      for (const node of nodes) {
        const r = node.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          return node;
        }
      }
      return null;
    };

    const measure = () => {
      if (cancelled) return;
      const el = findVisibleTarget();
      if (!el) {
        setRect(null);
        return;
      }
      if (!scrolledOnce && typeof el.scrollIntoView === 'function') {
        scrolledOnce = true;
        try {
          el.scrollIntoView({ inline: 'center', block: 'nearest' });
        } catch {
          // ignore unsupported scrollIntoView options
        }
      }
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) {
        setRect((prev) => (prev === null ? prev : null));
        return;
      }
      setRect((prev) => {
        if (
          prev &&
          Math.abs(prev.top - r.top) < 0.5 &&
          Math.abs(prev.left - r.left) < 0.5 &&
          Math.abs(prev.width - r.width) < 0.5 &&
          Math.abs(prev.height - r.height) < 0.5
        ) {
          return prev;
        }
        return {
          top: r.top,
          left: r.left,
          width: r.width,
          height: r.height,
        };
      });
    };

    let rafPending = 0;
    const scheduleMeasure = () => {
      if (rafPending) return;
      rafPending = window.requestAnimationFrame(() => {
        rafPending = 0;
        measure();
      });
    };

    measure();
    const t1 = setTimeout(measure, 60);
    const t2 = setTimeout(measure, 180);
    const t3 = setTimeout(measure, 400);
    const observer =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            scheduleMeasure();
          })
        : null;
    if (observer && document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
    }
    window.addEventListener('resize', scheduleMeasure);
    window.addEventListener('scroll', scheduleMeasure, true);

    return () => {
      cancelled = true;
      if (rafPending) window.cancelAnimationFrame(rafPending);
      clearTimeout(t1);
      clearTimeout(t2);
      clearTimeout(t3);
      observer?.disconnect();
      window.removeEventListener('resize', scheduleMeasure);
      window.removeEventListener('scroll', scheduleMeasure, true);
    };
  }, [onboardingDismissed, currentStep, stepIndex]);

  // 支持 Esc 跳过、左右方向键翻页与弹窗内 Tab 焦点陷阱
  useEffect(() => {
    if (onboardingDismissed) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        updateSettings({ onboardingDismissed: true });
      } else if (e.key === 'ArrowRight') {
        setStepIndex((i) => Math.min(steps.length - 1, i + 1));
      } else if (e.key === 'ArrowLeft') {
        setStepIndex((i) => Math.max(0, i - 1));
      } else if (e.key === 'Tab' && dialogCardRef.current) {
        const focusables = Array.from(
          dialogCardRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && (document.activeElement === first || !dialogCardRef.current.contains(document.activeElement))) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && (document.activeElement === last || !dialogCardRef.current.contains(document.activeElement))) {
          e.preventDefault();
          first.focus();
        }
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
            ref={dialogCardRef}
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
                <div className="flex items-center">
                  {steps.map((s, idx) => (
                    <button
                      key={s.id}
                      type="button"
                      aria-label={`跳至第 ${idx + 1} 步：${s.title}`}
                      onClick={() => setStepIndex(idx)}
                      className="p-1.5 -mx-0.5 inline-flex items-center justify-center rounded-full"
                    >
                      <span
                        className="block h-1.5 rounded-full transition-all"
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
                    </button>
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
