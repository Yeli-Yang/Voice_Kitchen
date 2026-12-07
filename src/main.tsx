import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/apple-tokens.css';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary fallbackTitle="Voice Kitchen 遇到意外异常">
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
