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
  const dialogCardRef = useRef<HTMLDivElement | null>(null);

  const steps = useMemo<TourStep[]>(() => {
    const isDesktop = bridge.isDesktop;
    const isMac = bridge.platformName === 'macos';
    const isWin = bridge.platformName === 'windows';

    return [
      {
        id: 'decoupled',
        badge: 'Vision Kitchen · 1 分钟上手',
        title: '双轨听写 + 实时视觉解读 + 图文战报',
        targetSelector: '[data-tour="studio-top-bar"]',
        navTab: 'studio',
        icon: Layers,
        summary:
          '欢迎使用 Vision Kitchen！它在双轨录音、STT、Model 解耦架构之上，新增 Windows 一键静默抓屏与图文战报沉淀能力。',
        bullets: [
          {
            label: '1. 录音（独立可用）',
            text: '无需配置任何 API Key，即可原生录制系统音 + 麦克风 16kHz 双声道 WAV 音频，自动区分「我方」与「对方」。',
          },
          {
            label: '2. 实时视觉助手（Alt+A）',
            text: '会议或演示中随时按 Alt+A 静默抓屏，自动结合最近 30 秒语音转写，在置顶悬浮窗实时流式解读画面核心内容。',
          },
          {
            label: '3. STT 与 Model 解耦',
            text: isDesktop
              ? 'STT 负责语音转文字（支持离线 Whisper 与云端引擎），Model 负责翻译、视觉解读与图文总结，互不卡脖子。'
              : 'STT 负责语音转文字，Model 负责实时翻译、视觉解读与会后总结，随时可更换模型重跑。',
          },
        ],
        tip: 'Vision Kitchen 拥有独立的数据目录与更新渠道，可与主线 Voice Kitchen 并存互不干扰。',
      },
      {
        id: 'recording',
        badge: '录音室 · 专注不挡画面',
        title: '开录自动最小化 + 置顶悬浮窗',
        targetSelector: '[data-tour="studio-bottom-bar"]',
        navTab: 'studio',
        icon: Mic,
        summary: '点击底部红色按钮（或按 Ctrl+Shift+R）开始录音，无固定时长上限并自动防丢失保存。',
        bullets: [
          {
            label: '自动让出屏幕空间',
            text: isDesktop
              ? '开启悬浮窗时，点击开始录音会自动最小化主窗口并置顶悬浮窗，演示 PPT 或共享屏幕时不再遮挡视线（可在设置中关闭）。'
              : '支持「双轨」「仅麦克风」「仅系统音」；录系统音时在浏览器弹窗中勾选分享系统音频即可。',
          },
          {
            label: '原生双轨与实时字幕',
            text: isWin
              ? 'Windows 内置 WASAPI 系统音 + 麦克风物理分离，无需虚拟声卡；支持中/英/意/日自动识别与同语种跳过翻译。'
              : isMac
                ? 'macOS 14.2+ 原生支持系统音频 + 麦克风双轨分离，自动识别多语种并实时翻译。'
                : '支持多语种自动识别与实时字幕，可独立开关「实时字幕」「实时翻译」与「悬浮窗」。',
          },
          {
            label: '录后编辑与重新转写',
            text: '停录后可直接修改错别字、重命名发言人，或点击「重新转写」补全高精度转写稿。',
          },
        ],
      },
      {
        id: 'vision-assistant',
        badge: '核心亮点 · 一键抓屏解读',
        title: 'Alt+A 静默抓屏：听画结合实时解读',
        targetSelector: '[data-tour="studio-bottom-bar"]',
        navTab: 'studio',
        icon: Camera,
        summary: '看到关键报错、架构图或 PPT 时，无需切窗口、不抢焦点，一键捕获并实时提炼重点。',
        bullets: [
          {
            label: '快捷键 + 悬浮窗兜底按钮',
            text: '默认按 Alt+A 触发（可在设置自定义）；若当前焦点在管理员窗口导致热键失效，直接点悬浮窗或底部栏的「抓屏」图标即可。',
          },
          {
            label: '融合近 30 秒语音上下文',
            text: '抓屏时自动截取最近 30 秒实时字幕与草稿（未录音也可纯看图），聚焦「💡 内容解读 + 🎯 关注要点」，避免流水账复述画面元素。',
          },
          {
            label: '自动沉淀关键帧列表',
            text: '每次抓屏都会保存到当前会话的「已标记关键帧」区，可随时预览大图或删除不需要的截图。',
          },
        ],
        tip: '在悬浮卡片底部悬停「已结合近 30 秒语音上下文」，可直接核对本次传给视觉模型的对话内容。',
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
            label: isDesktop ? '离线 Whisper / 云端 STT' : '一键获取 API Key',
            text: isDesktop
              ? '桌面端支持一键下载离线 Whisper（免费免联网）；也支持 Azure（区域下拉即选）、Qwen3-ASR、Groq 等云端 STT。'
              : '选中云端服务商后，点击右上角「获取 API Key」即可直达控制台。',
          },
          {
            label: '自动校验与拉取模型',
            text: '填好配置后自动检测连通性并拉取可用模型，右上角「清空配置」可随时重置并移出 Fallback 链。',
          },
        ],
      },
      {
        id: 'ai',
        badge: '服务配置 · 大模型与视觉模型',
        title: '配置主模型与专属视觉分析模型',
        targetSelector: '[data-tour="settings-tab-ai"]',
        navTab: 'settings',
        settingsSubTab: 'ai',
        icon: Sparkles,
        summary: '配好任意支持视觉的模型即可同时驱动实时翻译、抓屏解读与图文总结。',
        bullets: [
          {
            label: '支持主流多模态模型',
            text: '内置 OpenAI、Gemini、Claude、通义、DeepSeek、Ollama 及自定义兼容网关，兼容 OpenAI Vision / Gemini / Claude 图像协议。',
          },
          {
            label: '可选「专属视觉分析模型」',
            text: '默认复用主用 Model；如需用更快或更强的视觉模型单独处理截图，可在左下角「设置」中指定专属视觉模型。',
          },
          {
            label: '慢轨原声校准 + 本地密钥',
            text: '带「音频多模态」标签的模型还会自动开启慢轨原声校准，靠真实发音救回听岔生僻词；所有 API Key 仅保存在本机。',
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
        summary: '生成战报总结时自动核查官方文档、专有名词与最新事实，并附上参考来源。',
        bullets: [
          {
            label: 'Model 原生联网',
            text: '配好带「联网搜索」标签的 Model 后自动启用，技术支持模板还会按提示优先检索 Azure China / Microsoft Learn 等官方文档。',
          },
          {
            label: '外置搜索引擎互补',
            text: '可补充博查、Tavily、Brave Search 或自建 SearXNG，与原生联网组成 Fallback 链。',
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
        summary: '已配置的服务商会自动组成 Fallback 链，主用限流或异常时自动无缝切换。',
        bullets: [
          {
            label: '自动入链与排序',
            text: '第 1 位为主用，其余依次为 Fallback 1 / 2…，支持随时调整优先级或单独开关总开关。',
          },
          {
            label: '流式 STT 实时字幕',
            text: isDesktop
              ? '开启「流式 STT」后，Azure、Qwen-ASR 与本地 Whisper 均支持毫秒级实时字幕。'
              : '开启「流式 STT」后，Azure 与 Qwen-ASR 支持实时字幕。',
          },
        ],
      },
      {
        id: 'templates',
        badge: '模板与词库 · 定制图文结构',
        title: '模板智能插图与专业词库',
        targetSelector: '[data-tour="nav-templates"]',
        navTab: 'templates',
        icon: LayoutTemplate,
        summary: '在「模板与词库」中定制总结结构与专有名词，控制截图嵌入位置与术语准确度。',
        bullets: [
          {
            label: '内置图文适配模板',
            text: '内置「通用会议」「技术支持」「ELI5」模板，会在相关段落自动插入 [[KEYFRAME:#N]] 对应截图。',
          },
          {
            label: '专业词库纠错',
            text: '导入或编写常见缩写、产品名与对照译法，同时提升 STT 识别、慢轨精修与视觉解读的术语一致性。',
          },
        ],
      },
      {
        id: 'export',
        badge: 'AI总结 & 历史记录 · 图文战报导出',
        title: '一键生成图文战报并导出 4 种文件',
        targetSelector: '[data-tour="nav-summary"]',
        navTab: 'summary',
        icon: Download,
        summary: '停录后进入「AI总结」，自动将已捕获的关键帧截图与图注内联嵌入对应段落，生成可视化战报。',
        bullets: [
          {
            label: '支持 4 种成品导出',
            text: '可导出 16kHz 双声道 WAV 音频、Markdown 转写稿、排版精美的总结 PDF，以及 Base64 内嵌图片的独立 HTML（方便直接演示或粘贴邮件）。',
          },
          {
            label: '独立导出目录',
            text: isDesktop
              ? '桌面端导出文件默认保存在「文档 / VisionKitchen Exports」独立文件夹，卸载时不受影响。'
              : 'Web 版点击导出后直接下载到浏览器默认下载目录。',
          },
        ],
      },
      {
        id: 'update-uninstall',
        badge: isDesktop ? '关于与更新 · 独立渠道升级' : '关于与更新 · 版本与隐私',
        title: isDesktop ? 'Vision 独立渠道自动更新与纯净卸载' : '版本检查与本地数据管理',
        targetSelector: '[data-tour="nav-about"]',
        navTab: 'about',
        icon: ShieldCheck,
        summary: '点击左下角「关于」图标可检查 Vision Kitchen 专属版本更新，也能随时重看这份新手指引。',
        bullets: [
          {
            label: isDesktop ? '独立渠道 + 自动拉起' : '自动检测新版',
            text: isDesktop
              ? '自动追踪 Vision Kitchen 专属更新通道，下载时校验 SHA-256 指纹，静默升级完成后自动重新拉起并提示新版本。'
              : '支持定时或手动检查 Web 版新部署，一键刷新加载最新版本。',
          },
          {
            label: isDesktop ? '纯净卸载（零残留）' : '零安装即用即走',
            text: isWin
              ? 'Windows 卸载时可选择清理应用配置与缓存，同时完整保留「VisionKitchen Exports」已导出文件及主线 Voice Kitchen 数据。'
              : isMac
                ? 'macOS 可在「设置」中一键纯净卸载，保留导出文件夹。'
                : 'Web 版无需安装，可在「设置」中开启「仅本次会话保存 API Key」。',
          },
        ],
        tip: '以后想再看一遍？随时点击左下角「关于」图标中的「重新查看新手指引」即可。',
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
    const t1 = setTimeout(measure, 60);
    const t2 = setTimeout(measure, 180);
    const t3 = setTimeout(measure, 400);
    const observer =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            measure();
          })
        : null;
    if (observer && document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
    }
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);

    return () => {
      cancelled = true;
      clearTimeout(t1);
      clearTimeout(t2);
      clearTimeout(t3);
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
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
        aria-label="Vision Kitchen 新手指引"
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
