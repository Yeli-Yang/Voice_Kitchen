import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/apple-tokens.css';
import { SnipperOverlay } from './components/SnipperOverlay';

createRoot(document.getElementById('snipper-root')!).render(
  <StrictMode>
    <SnipperOverlay />
  </StrictMode>,
);
