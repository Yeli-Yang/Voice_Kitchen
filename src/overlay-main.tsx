import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'motion/react';
import './styles/apple-tokens.css';
import { FloatingPill } from './components/FloatingPill';

createRoot(document.getElementById('overlay-root')!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <div className="p-1.5">
        <FloatingPill isStandaloneWindow />
      </div>
    </MotionConfig>
  </StrictMode>,
);
