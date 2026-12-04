import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'motion/react';
import './styles/apple-tokens.css';
import { FloatingPill } from './components/FloatingPill';

function OverlayRoot() {
  useEffect(() => {
    const applySystem = () => {
      const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    };
    applySystem();
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', applySystem);
    return () => mq.removeEventListener('change', applySystem);
  }, []);

  return (
    <div className="p-1.5">
      <FloatingPill isStandaloneWindow />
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
