import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { Check, Cpu, Sparkles, Sliders, PlayCircle } from 'lucide-react';
import { AI_PROVIDERS, getAiProviderMeta } from '../config/ai-providers';
import { STT_PROVIDERS, getSttProviderMeta } from '../config/stt-providers';
import { runAiTextCompletion } from '../services/ai/ai-client';
import { testSttConnection } from '../services/stt';
import { getPlatformBridge } from '../services/platform';
import { useAppStore } from '../store/app-store';
import { APPLE_SPRING_CRISP, FreeBadge, MultimodalBadge } from './SpringPrimitives';

export function SettingsView() {
  const store = useAppStore();
  const bridge = getPlatformBridge();
  const [subTab, setSubTab] = useState<'stt' | 'ai' | 'system'>('stt');
  const [testResult, setTestResult] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [sttTestResult, setSttTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [testingStt, setTestingStt] = useState(false);

  const visibleSttProviders = bridge.isDesktop
    ? STT_PROVIDERS
    : STT_PROVIDERS.filter((p) => p.id !== 'local-whisper' && p.id !== 'local-command');

  const visibleAiProviders = bridge.isDesktop
    ? AI_PROVIDERS
    : AI_PROVIDERS.filter((p) => p.id !== 'claude-code-mcp');

  useEffect(() => {
    if (!bridge.isDesktop && subTab === 'system') {
      setSubTab('stt');
    }
    if (!bridge.isDesktop && (store.activeSttId === 'local-whisper' || store.activeSttId === 'local-command')) {
      store.setActiveSttId('azure-china');
    }
    if (!bridge.isDesktop && store.activeAiId === 'claude-code-mcp') {
      store.setActiveAiId('gemini');
    }
  }, [bridge.isDesktop, subTab, store]);

  const activeSttMeta = getSttProviderMeta(store.activeSttId);
  const activeSttConfig = store.sttConfigs[store.activeSttId];

  const activeAiMeta = getAiProviderMeta(store.activeAiId);
  const activeAiConfig = store.aiConfigs[store.activeAiId];

  const handleTestStt = async () => {
    setTestingStt(true);
    setSttTestResult(null);
    try {
      const msg = await testSttConnection(
        store.activeSttId,
        activeSttConfig,
        store.settings.sourceLanguage,
        bridge,
      );
      setSttTestResult({ ok: true, text: msg });
    } catch (err) {
      setSttTestResult({
        ok: false,
        text: `测试失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setTestingStt(false);
    }
  };

  const handleTestAi = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const reply = await runAiTextCompletion(
        { providerId: store.activeAiId, config: activeAiConfig, bridge },
        '你是一个连接测试助手。',
        '请只回复：连接成功',
      );
      setTestResult(`连接成功：${reply}`);
    } catch (err) {
      setTestResult(`连接失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="flex flex-col h-full gap-4 min-h-0">
      {/* 顶部子标签 */}
      <div className="flex items-center gap-2">
        {[
          { id: 'stt' as const, label: '语音转写 (STT)', icon: Cpu, desktopOnly: false },
          { id: 'ai' as const, label: 'AI 大模型与翻译', icon: Sparkles, desktopOnly: false },
          { id: 'system' as const, label: '系统与快捷键', icon: Sliders, desktopOnly: true },
        ]
          .filter((tab) => bridge.isDesktop || !tab.desktopOnly)
          .map((tab) => {
            const Icon = tab.icon;
            const active = subTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setSubTab(tab.id);
                  setTestResult(null);
                  setSttTestResult(null);
                }}
                className="vk-pressable px-4 py-2 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 border"
                style={{
                  background: active ? 'var(--vk-accent)' : 'var(--vk-surface-solid)',
                  color: active ? '#fff' : 'var(--vk-text-primary)',
                  borderColor: active ? 'var(--vk-accent)' : 'var(--vk-border)',
                }}
              >
                <Icon className="w-3.5 h-3.5" />
                {tab.label}
              </button>
            );
          })}
      </div>

      <div className="flex-1 overflow-y-auto space-y-4 pr-1">
        {subTab === 'stt' && (
          <>
            <div className="vk-card p-4 flex items-center justify-between">
              <div>
                <h3 className="vk-section-title text-sm">启用语音转文字 (STT) 子系统</h3>
                <p className="text-xs mt-0.5" style={{ color: 'var(--vk-text-secondary)' }}>
                  关闭时依然可独立录音或使用支持多模态的 AI 直接听写翻译；默认提供 Azure 中国语音。
                </p>
              </div>
              <input
                type="checkbox"
                checked={store.sttEnabled}
                onChange={(e) => store.setSttEnabled(e.target.checked)}
                className="w-4 h-4"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
              {visibleSttProviders.map((p) => {
                const selected = p.id === store.activeSttId;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      store.setActiveSttId(p.id);
                      setSttTestResult(null);
                    }}
                    className="vk-pressable text-left p-3.5 rounded-2xl border transition-colors"
                    style={{
                      background: selected ? 'var(--vk-accent-soft)' : 'var(--vk-surface-solid)',
                      borderColor: selected ? 'var(--vk-accent)' : 'var(--vk-border)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold truncate">{p.name}</span>
                      <div className="flex items-center gap-1 shrink-0">
                        {p.isFree && <FreeBadge />}
                        {selected && <Check className="w-4 h-4" style={{ color: 'var(--vk-accent)' }} />}
                      </div>
                    </div>
                    <div className="text-xs mt-1.5" style={{ color: 'var(--vk-text-secondary)' }}>
                      {p.shortDesc}
                    </div>
                  </button>
                );
              })}
            </div>

            <motion.div
              key={activeSttMeta.id}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={APPLE_SPRING_CRISP}
              className="vk-card p-4 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h3 className="vk-section-title text-sm">{activeSttMeta.name} 配置</h3>
                  {activeSttMeta.isFree && <FreeBadge />}
                  <span className="text-xs" style={{ color: 'var(--vk-text-tertiary)' }}>
                    {activeSttMeta.shortDesc}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={testingStt}
                  onClick={() => void handleTestStt()}
                  className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1"
                  style={{ borderColor: 'var(--vk-border)' }}
                >
                  <PlayCircle className="w-3.5 h-3.5" />
                  {testingStt ? '测试中…' : '测试连通性'}
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {activeSttMeta.fields.map((field) => (
                  <label key={field.key} className="block text-xs space-y-1">
                    <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                      {field.label}
                    </span>
                    <input
                      type={field.secret ? 'password' : 'text'}
                      value={activeSttConfig[field.key]}
                      onChange={(e) =>
                        store.updateSttConfig(activeSttMeta.id, { [field.key]: e.target.value })
                      }
                      placeholder={field.placeholder}
                      className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                      style={{ borderColor: 'var(--vk-border)' }}
                    />
                  </label>
                ))}
              </div>
              {activeSttMeta.id === 'local-whisper' && (
                <p className="text-xs" style={{ color: 'var(--vk-text-secondary)' }}>
                  内置轻量量化版 <code>ggml-base-q5_1</code> (~57MB)，桌面全量安装包严格控制在 200MB 以内。构建桌面端前运行 <code>npm run fetch:whisper</code> 即可内嵌模型。
                </p>
              )}
              {sttTestResult && (
                <div
                  className="px-3 py-2 rounded-xl text-xs"
                  style={{
                    background: sttTestResult.ok ? 'var(--vk-green-soft)' : 'var(--vk-red-soft)',
                    color: sttTestResult.ok ? 'var(--vk-green)' : 'var(--vk-red)',
                  }}
                >
                  {sttTestResult.text}
                </div>
              )}
            </motion.div>
          </>
        )}

        {subTab === 'ai' && (
          <>
            <div className="vk-card p-4 flex items-center justify-between">
              <div>
                <h3 className="vk-section-title text-sm">启用 AI 翻译与总结子系统</h3>
                <p className="text-xs mt-0.5" style={{ color: 'var(--vk-text-secondary)' }}>
                  支持 OpenAI / Claude 双格式自定义 API，以及合规的本地 Claude Code MCP 联动。
                </p>
              </div>
              <input
                type="checkbox"
                checked={store.aiEnabled}
                onChange={(e) => store.setAiEnabled(e.target.checked)}
                className="w-4 h-4"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
              {visibleAiProviders.map((p) => {
                const selected = p.id === store.activeAiId;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => store.setActiveAiId(p.id)}
                    className="vk-pressable text-left p-3.5 rounded-2xl border transition-colors"
                    style={{
                      background: selected ? 'var(--vk-indigo-soft)' : 'var(--vk-surface-solid)',
                      borderColor: selected ? 'var(--vk-indigo)' : 'var(--vk-border)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold truncate">{p.name}</span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {p.supportsAudioMultimodal && <MultimodalBadge />}
                        {selected && <Check className="w-4 h-4" style={{ color: 'var(--vk-indigo)' }} />}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>

            <motion.div
              key={activeAiMeta.id}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={APPLE_SPRING_CRISP}
              className="vk-card p-4 space-y-3"
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <h3 className="vk-section-title text-sm">{activeAiMeta.name} 配置</h3>
                  {activeAiMeta.supportsAudioMultimodal && <MultimodalBadge />}
                </div>
                {activeAiMeta.format !== 'mcp' && (
                  <button
                    type="button"
                    disabled={testing}
                    onClick={() => void handleTestAi()}
                    className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-medium border inline-flex items-center gap-1"
                    style={{ borderColor: 'var(--vk-border)' }}
                  >
                    <PlayCircle className="w-3.5 h-3.5" />
                    {testing ? '测试中…' : '测试连通性'}
                  </button>
                )}
              </div>

              {activeAiMeta.format === 'mcp' ? (
                <div className="text-xs space-y-2" style={{ color: 'var(--vk-text-secondary)' }}>
                  <p>此模式通过本地标准 MCP 协议联动你本机运行的官方 Claude Code 或其他 MCP Agent。</p>
                  <button
                    type="button"
                    onClick={() => store.setActiveTab('mcp')}
                    className="vk-pressable px-3 py-1.5 rounded-xl text-xs font-semibold text-white"
                    style={{ background: 'var(--vk-indigo)' }}
                  >
                    打开 Agent 联动配置向导
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {activeAiMeta.requiresKey && (
                    <label className="block text-xs space-y-1">
                      <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                        API Key
                      </span>
                      <input
                        type="password"
                        value={activeAiConfig.apiKey}
                        onChange={(e) => store.updateAiConfig(activeAiMeta.id, { apiKey: e.target.value })}
                        placeholder="输入 API Key"
                        className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                        style={{ borderColor: 'var(--vk-border)' }}
                      />
                    </label>
                  )}

                  <label className="block text-xs space-y-1">
                    <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                      模型名称 (Model)
                    </span>
                    <input
                      type="text"
                      value={activeAiConfig.model}
                      onChange={(e) => store.updateAiConfig(activeAiMeta.id, { model: e.target.value })}
                      placeholder={activeAiMeta.defaultModel}
                      className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                      style={{ borderColor: 'var(--vk-border)' }}
                    />
                  </label>

                  <label className="block text-xs space-y-1 md:col-span-2">
                    <span className="font-medium" style={{ color: 'var(--vk-text-secondary)' }}>
                      API 端点 (Endpoint)
                    </span>
                    <input
                      type="text"
                      value={activeAiConfig.endpoint}
                      onChange={(e) => store.updateAiConfig(activeAiMeta.id, { endpoint: e.target.value })}
                      placeholder={activeAiMeta.defaultEndpoint}
                      className="w-full px-3 py-2 rounded-xl border bg-transparent text-xs"
                      style={{ borderColor: 'var(--vk-border)' }}
                    />
                  </label>

                  {activeAiMeta.allowMultimodalToggle && (
                    <label className="inline-flex items-center gap-2 text-xs md:col-span-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(activeAiConfig.supportsAudioMultimodalOverride)}
                        onChange={(e) =>
                          store.updateAiConfig(activeAiMeta.id, {
                            supportsAudioMultimodalOverride: e.target.checked,
                          })
                        }
                      />
                      此自定义/本地模型支持直接输入 WAV 语音多模态（开启后总结与实时翻译可直传原始音频）
                    </label>
                  )}
                </div>
              )}

              {testResult && (
                <div
                  className="px-3 py-2 rounded-xl text-xs"
                  style={{ background: 'var(--vk-surface-subtle)' }}
                >
                  {testResult}
                </div>
              )}
            </motion.div>
          </>
        )}

        {bridge.isDesktop && subTab === 'system' && (
          <div className="vk-card p-5 space-y-4">
            <h3 className="vk-section-title text-sm">桌面行为与外观</h3>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              <label className="flex items-center justify-between p-3 rounded-xl border" style={{ borderColor: 'var(--vk-border)' }}>
                <div>
                  <div className="font-semibold">开机自启动</div>
                  <div style={{ color: 'var(--vk-text-secondary)' }}>随 Windows / macOS 登录自动托盘启动</div>
                </div>
                <input
                  type="checkbox"
                  checked={store.settings.autoStart}
                  onChange={(e) => {
                    store.updateSettings({ autoStart: e.target.checked });
                    void bridge.setAutoStart(e.target.checked);
                  }}
                />
              </label>

              <label className="flex items-center justify-between p-3 rounded-xl border" style={{ borderColor: 'var(--vk-border)' }}>
                <div>
                  <div className="font-semibold">关闭窗口时最小化到托盘</div>
                  <div style={{ color: 'var(--vk-text-secondary)' }}>保持后台快捷键响应，点击托盘恢复</div>
                </div>
                <input
                  type="checkbox"
                  checked={store.settings.minimizeToTray}
                  onChange={(e) => {
                    store.updateSettings({ minimizeToTray: e.target.checked });
                    void bridge.setMinimizeToTray(e.target.checked);
                  }}
                />
              </label>

              <label className="flex items-center justify-between p-3 rounded-xl border" style={{ borderColor: 'var(--vk-border)' }}>
                <div>
                  <div className="font-semibold">录音时展示置顶悬浮窗</div>
                  <div style={{ color: 'var(--vk-text-secondary)' }}>桌面上层胶囊展示状态，展开切换字幕/翻译</div>
                </div>
                <input
                  type="checkbox"
                  checked={store.settings.showFloatingPill}
                  onChange={(e) => store.updateSettings({ showFloatingPill: e.target.checked })}
                />
              </label>

              <label className="block p-3 rounded-xl border space-y-1.5" style={{ borderColor: 'var(--vk-border)' }}>
                <span className="font-semibold">全局开始/停止录音快捷键</span>
                <input
                  type="text"
                  value={store.settings.globalShortcut}
                  onChange={(e) => {
                    store.updateSettings({ globalShortcut: e.target.value });
                    void bridge.updateGlobalShortcut(e.target.value);
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg border bg-transparent font-mono"
                  style={{ borderColor: 'var(--vk-border)' }}
                />
              </label>

              <label className="block p-3 rounded-xl border space-y-1.5" style={{ borderColor: 'var(--vk-border)' }}>
                <span className="font-semibold">界面外观模式</span>
                <select
                  value={store.settings.theme}
                  onChange={(e) =>
                    store.updateSettings({ theme: e.target.value as 'system' | 'light' | 'dark' })
                  }
                  className="w-full px-2.5 py-1.5 rounded-lg border bg-transparent"
                  style={{ borderColor: 'var(--vk-border)' }}
                >
                  <option value="system" className="text-black">跟随系统（自动浅色/深色）</option>
                  <option value="light" className="text-black">浅色 Apple 玻璃质感</option>
                  <option value="dark" className="text-black">深色 Pro 工作室</option>
                </select>
              </label>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
