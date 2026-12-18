import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'motion/react';
import './styles/apple-tokens.css';
import { FloatingPill } from './components/FloatingPill';
import { AppleTooltipHost } from './components/AppleTooltipHost';
import { installGlobalErrorLogging } from './services/logger';

installGlobalErrorLogging('overlay');

function resolvePersistedTheme(): 'light' | 'dark' {
  try {
    const raw = window.localStorage.getItem('voice-kitchen-storage-v1');
    if (raw) {
      const parsed = JSON.parse(raw) as { state?: { settings?: { theme?: string } } };
      const pref = parsed?.state?.settings?.theme;
      if (pref === 'light' || pref === 'dark') {
        return pref;
      }
    }
  } catch {
    // ignore storage parse failure
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function OverlayRoot() {
  useEffect(() => {
    const applyTheme = () => {
      document.documentElement.setAttribute('data-theme', resolvePersistedTheme());
    };
    applyTheme();
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', applyTheme);
    window.addEventListener('storage', applyTheme);
    return () => {
      mq.removeEventListener('change', applyTheme);
      window.removeEventListener('storage', applyTheme);
    };
  }, []);

  return (
    <div className="h-full w-full">
      <FloatingPill isStandaloneWindow />
      <AppleTooltipHost />
    </div>
  );
}

createRoot(document.getElementById('overlay-root')!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <OverlayRoot />
    </MotionConfig>
  </StrictMode>,
);
