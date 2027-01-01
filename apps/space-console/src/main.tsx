import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig } from 'motion/react';
import { resolveFusionRoute } from '@hi0/protocol';
import './styles/global.css';
import './console.css';
import './security/handoff.css';
import { App } from './App';
import { ZeroSpiritOrb } from './managed-agent/ZeroSpiritOrb';
import { AppErrorBoundary } from './components/AppErrorBoundary';
import { getLocale, I18nProvider } from './i18n';
import { ActionFeedbackProvider } from './lib/action-feedback';
import { initHubAuth } from './lib/hub-auth';
import { requestAppReload } from './lib/lazy-with-reload';
import { LiveAnnouncerProvider } from './ui';

const StandaloneArtifactViewer = lazy(() =>
  import('./artifacts/StandaloneArtifactViewer').then((m) => ({
    default: m.StandaloneArtifactViewer,
  })),
);

const Hi0CraftLab = lazy(() =>
  import('./components/Hi0CraftLab').then((m) => ({
    default: m.Hi0CraftLab,
  })),
);

const FusionOrbApp = lazy(() =>
  import('./fusion/FusionOrbApp').then((m) => ({
    default: m.FusionOrbApp,
  })),
);

const FusionBrowserApp = lazy(() =>
  import('./fusion/FusionBrowserApp').then((m) => ({
    default: m.FusionBrowserApp,
  })),
);

const FusionWaylandApp = lazy(() =>
  import('./fusion/FusionWaylandApp').then((m) => ({
    default: m.FusionWaylandApp,
  })),
);

const FusionComputerApp = lazy(() =>
  import('./fusion/FusionComputerApp').then((m) => ({
    default: m.FusionComputerApp,
  })),
);

const FusionPanelApp = lazy(() =>
  import('./fusion/FusionPanelApp').then((m) => ({
    default: m.FusionPanelApp,
  })),
);

const FusionSettingsApp = lazy(() =>
  import('./fusion/FusionSettingsApp').then((m) => ({
    default: m.FusionSettingsApp,
  })),
);

function getStandaloneArtifactIdFromLocation(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = new URLSearchParams(window.location.search).get('artifact')?.trim() ?? '';
    return /^[a-z2-7]{26}$/.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

function isCraftLabLocation(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const raw = new URLSearchParams(window.location.search).get('lab')?.trim().toLowerCase();
    return raw === 'cursor' || raw === 'capsule' || raw === 'ui';
  } catch {
    return false;
  }
}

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

const standaloneArtifactId = getStandaloneArtifactIdFromLocation();
const fusionRoute =
  !standaloneArtifactId && typeof window !== 'undefined'
    ? resolveFusionRoute(window.location.search)
    : null;
const showCraftLab = !standaloneArtifactId && !fusionRoute && isCraftLabLocation();

if (typeof document !== 'undefined' && fusionRoute) {
  document.documentElement.dataset.hi0Fusion = fusionRoute.mode;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary>
      <I18nProvider>
        <LazyMotion features={loadMotionFeatures}>
          <MotionConfig reducedMotion="user">
            <LiveAnnouncerProvider>
              <ActionFeedbackProvider>
                {standaloneArtifactId ? (
                  <Suspense fallback={null}>
                    <StandaloneArtifactViewer artifactId={standaloneArtifactId} />
                  </Suspense>
                ) : fusionRoute?.mode === 'orb' ? (
                  <Suspense fallback={null}>
                    <FusionOrbApp
                      initialCorner={fusionRoute.corner}
                      OrbComponent={ZeroSpiritOrb}
                    />
                  </Suspense>
                ) : fusionRoute?.mode === 'browser' ? (
                  <Suspense fallback={null}>
                    <FusionBrowserApp />
                  </Suspense>
                ) : fusionRoute?.mode === 'wayland' ? (
                  <Suspense fallback={null}>
                    <FusionWaylandApp surfaceKey={fusionRoute.surfaceKey} />
                  </Suspense>
                ) : fusionRoute?.mode === 'computer' ? (
                  <Suspense fallback={null}>
                    <FusionComputerApp />
                  </Suspense>
                ) : fusionRoute?.mode === 'panel' ? (
                  <Suspense fallback={null}>
                    <FusionPanelApp initialTab={fusionRoute.tab} />
                  </Suspense>
                ) : fusionRoute?.mode === 'settings' ? (
                  <Suspense fallback={null}>
                    <FusionSettingsApp />
                  </Suspense>
                ) : showCraftLab ? (
                  <Suspense fallback={null}>
                    <Hi0CraftLab />
                  </Suspense>
                ) : (
                  <App />
                )}
              </ActionFeedbackProvider>
            </LiveAnnouncerProvider>
          </MotionConfig>
        </LazyMotion>
      </I18nProvider>
    </AppErrorBoundary>
  </StrictMode>,
);
