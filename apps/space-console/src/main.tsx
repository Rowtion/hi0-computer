import { StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/global.css';
import '@hi0/ui/styles.css';
import './console.css';
import './chat/chat.css';
import { App } from './App';
import { AppErrorBoundary } from './components/AppErrorBoundary';
import { I18nProvider } from './i18n';
import { lazyWithReload, requestAppReload } from './lib/lazy-with-reload';
import { applyFirstPaintWallpaperHint } from './wallpapers';

const DesignSystemShowcase = lazyWithReload(() =>
  import('./design-system/DesignSystemShowcase').then((m) => ({
    default: m.DesignSystemShowcase,
  })),
);

if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (ev) => {
    ev.preventDefault();
    requestAppReload(false);
  });
}

function applyInitialTheme(): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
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
  window.hi0Native?.setTheme?.(resolved);
}

if (typeof document !== 'undefined' && typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent)) {
  document.documentElement.dataset.os = 'windows';
}

applyInitialTheme();
applyFirstPaintWallpaperHint();

const isDesignSystemView =
  typeof window !== 'undefined' &&
  (window.location.pathname === '/design-system' ||
    new URLSearchParams(window.location.search).get('design-system') === '1');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary>
      <I18nProvider>
        {isDesignSystemView ? (
          <Suspense fallback={null}>
            <DesignSystemShowcase />
          </Suspense>
        ) : (
          <App />
        )}
      </I18nProvider>
    </AppErrorBoundary>
  </StrictMode>,
);
