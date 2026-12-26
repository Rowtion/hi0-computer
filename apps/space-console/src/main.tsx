import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig } from 'motion/react';
import './styles/global.css';
import './console.css';
import './components/error-boundary.css';
import './security/handoff.css';
import { App } from './App';
import { AppErrorBoundary } from './components/AppErrorBoundary';
import { getLocale, I18nProvider } from './i18n';
import { ActionFeedbackProvider } from './lib/action-feedback';
import { initHubAuth } from './lib/hub-auth';
import { requestAppReload } from './lib/lazy-with-reload';
import { LiveAnnouncerProvider } from './ui';

if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (ev) => {
    ev.preventDefault();
    requestAppReload(false);
  });
}

function applyInitialTheme(): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  document.documentElement.lang = getLocale();
  let pref: 'light' | 'dark' | 'system' = 'system';
  try {
    const saved = window.localStorage.getItem('hi0.theme');
    if (saved === 'light' || saved === 'dark' || saved === 'system') {
      pref = saved;
    }
  } catch {
    // Ignore storage errors
  }
  const systemDark = Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  const resolved: 'light' | 'dark' = pref === 'system' ? (systemDark ? 'dark' : 'light') : pref;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.hi0Theme = resolved;
  document.documentElement.style.colorScheme = resolved;
  window.hi0Native?.setTheme?.(pref);
}

if (typeof document !== 'undefined' && typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent)) {
  document.documentElement.dataset.os = 'windows';
}

initHubAuth();
applyInitialTheme();

const loadMotionFeatures = () =>
  import('./lib/motion-features').then((mod) => mod.default);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary>
      <I18nProvider>
        <LazyMotion features={loadMotionFeatures}>
          <MotionConfig reducedMotion="user">
            <LiveAnnouncerProvider>
              <ActionFeedbackProvider>
                <App />
              </ActionFeedbackProvider>
            </LiveAnnouncerProvider>
          </MotionConfig>
        </LazyMotion>
      </I18nProvider>
    </AppErrorBoundary>
  </StrictMode>,
);
