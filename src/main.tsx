import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/apple-tokens.css';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { installGlobalErrorLogging } from './services/logger';

installGlobalErrorLogging('main');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary fallbackTitle="Vision Kitchen 遇到意外异常">
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
