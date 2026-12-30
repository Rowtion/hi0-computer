import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const hubHttpTarget = process.env.HI0_HUB_PROXY_TARGET ?? 'http://127.0.0.1:1108';
const hubWsTarget = hubHttpTarget.replace(/^http/i, 'ws');

type GetModuleInfo = (id: string) => {
  isEntry?: boolean;
  importers?: readonly string[];
} | null;

function isStaticallyReachableFromEntry(
  moduleId: string,
  getModuleInfo: GetModuleInfo,
  cache: Map<string, boolean>,
  visiting = new Set<string>(),
): boolean {
  const cached = cache.get(moduleId);
  if (cached !== undefined) return cached;
  if (visiting.has(moduleId)) return false;
  visiting.add(moduleId);

  const info = getModuleInfo(moduleId);
  if (!info) {
    cache.set(moduleId, false);
    return false;
  }
  if (info.isEntry) {
    cache.set(moduleId, true);
    return true;
  }
  const importers = info.importers ?? [];
  for (const importer of importers) {
    if (isStaticallyReachableFromEntry(importer, getModuleInfo, cache, visiting)) {
      cache.set(moduleId, true);
      return true;
    }
  }
  cache.set(moduleId, false);
  return false;
}

const staticReachabilityCache = new Map<string, boolean>();

function isSharedCoreModule(normalized: string, id: string, meta: { getModuleInfo: GetModuleInfo }): boolean {
  if (
    (/\/(?:packages\/protocol|node_modules\/@hi0\/protocol)\//.test(normalized) &&
      !/\/intelligent-ui\.(?:js|ts)$/.test(normalized)) ||
    (/\/src\/i18n\//.test(normalized) &&
      !/\/src\/i18n\/locales\//.test(normalized))
  ) {
    return isStaticallyReachableFromEntry(id, meta.getModuleInfo, staticReachabilityCache);
  }
  if (
    /\/src\/managed-agent\/(types|orb-style|live-subtitle-style|hi0-ui-compiler-registry|spatial-deliverable-store|workspace-attachments|live-voice-preferences|live-voice-bridge-registry|spirit-orb-geometry)\.ts$/.test(
      normalized,
    ) ||
    /\/src\/lib\/(escape-stack|keyboard-shortcut-guard|agent-cursor-style|hub-auth|hub-mutation|host-platform|lazy-with-reload|action-feedback|clipboard|activity-summary|human-copy-utils|human-copy|space-upload|webgl-utils|error-format|hub-response|use-in-app-updater|use-document-theme|pointer-session)\.(ts|tsx)$/.test(
      normalized,
    ) ||
    /\/src\/stores\/(approvals-store|hub-status-store|mcp-clients-store)\.ts$/.test(normalized) ||
    /\/src\/(wallpapers|app-catalog|window-layout|ui\/live-announcer|ui\/a11y-primitives|onboarding\/voice-bootstrap-state|onboarding\/ai-agents|artifacts\/artifact-url-helpers|agent-island\/needs-you-count|settings\/diagnostics-links)\.(ts|tsx)$/.test(
      normalized,
    )
  ) {
    return isStaticallyReachableFromEntry(id, meta.getModuleInfo, staticReachabilityCache);
  }
  return false;
}

function isLazyAppCoreModule(normalized: string): boolean {
  return (
    (/\/(?:packages\/protocol|node_modules\/@hi0\/protocol)\//.test(normalized) &&
      !/\/intelligent-ui\.(?:js|ts)$/.test(normalized)) ||
    /\/src\/managed-agent\/(types|orb-style|live-subtitle-style|hi0-ui-compiler-registry|spatial-deliverable-store|workspace-attachments|live-voice-preferences|live-voice-bridge-registry|spirit-orb-geometry|human-input-coordinator|intelligent-ui-actions|useDesktopCustomization)\.(ts|tsx)$/.test(
      normalized,
    ) ||
    /\/src\/lib\/(escape-stack|keyboard-shortcut-guard|agent-cursor-style|hub-auth|hub-mutation|host-platform|lazy-with-reload|action-feedback|clipboard|activity-summary|human-copy-utils|human-copy|space-upload|webgl-utils|error-format|hub-response|use-in-app-updater|use-document-theme|pointer-session|reconnecting-ws|use-wsl-installer|window-actions|file-types|outputs-model)\.(ts|tsx)$/.test(
      normalized,
    ) ||
    /\/src\/stores\/(approvals-store|hub-status-store|mcp-clients-store|activity-store)\.ts$/.test(
      normalized,
    ) ||
    /\/src\/components\/(host-browser-helpers|hi0-browser-helpers|spatial-browser-canvas)\.(ts|tsx)$/.test(
      normalized,
    ) ||
    /\/src\/(wallpapers|app-catalog|window-layout|outputs-seen|ui\/live-announcer|onboarding\/voice-bootstrap-state|onboarding\/ai-agents|artifacts\/artifact-url-helpers|agent-island\/needs-you-count|settings\/diagnostics-links|settings\/space-types|native-apps\/activity-helpers)\.(ts|tsx)$/.test(
      normalized,
    )
  );
}

function resolveManualChunk(id: string, meta: { getModuleInfo: GetModuleInfo }): string | undefined {
  const normalized = id.replace(/\\/g, '/');
  if (isSharedCoreModule(normalized, id, meta)) {
    return 'shared-core';
  }
  if (isLazyAppCoreModule(normalized)) {
    return 'app-core';
  }
  if (!normalized.includes('/node_modules/')) {
    const baseLocaleMatch = normalized.match(
      /\/src\/i18n\/locales\/(en|zh-Hans)\/(?:index\.ts|(?:core|desktop|apps)\.json)$/,
    );
    if (baseLocaleMatch) {
      return `locale-${baseLocaleMatch[1]}`;
    }
    if (normalized.includes('/src/WlandStage.tsx')) {
      return 'space-stage';
    }
    if (
      /\/src\/managed-agent\/(useManagedAgent|managed-agent-reducer|managed-agent-sse|thread-state-ledger)\.ts$/.test(
        normalized,
      )
    ) {
      return 'managed-agent-store';
    }
    if (
      /\/src\/(ui|components\/arc)\//.test(normalized) ||
      /\/src\/AppIcon\.tsx$/.test(normalized) ||
      /\/src\/components\/(MacScrollArea\.tsx|SystemWindow\.tsx|system-window\.css|TechnicalDetailsDisclosure\.tsx|technical-details\.css|ModalSuspenseFallback\.tsx|modal-suspense-fallback\.css|SurfaceErrorBoundary\.tsx|ChromaticRingCursor\.tsx|chromatic-ring-lab\.css|ChromaticRingGlyph\.tsx|chromatic-ring-glyph\.css)$/.test(
        normalized,
      ) ||
      /\/src\/agent-island\/(MotionPrimitives\.tsx|motion-primitives\.css|NeedsYouTray\.tsx|DesktopToastLayer\.tsx|dynamic-island-morph\.css)$/.test(
        normalized,
      ) ||
      /\/src\/managed-agent\/ManagedQuestionCard\.tsx$/.test(normalized)
    ) {
      return 'vendor-ui';
    }
    if (
      /\/src\/managed-agent\/(SpiritOrbDock|ZeroSpiritOrb)\.(ts|tsx)$/.test(
        normalized,
      )
    ) {
      return 'managed-agent-orb';
    }
    return undefined;
  }

  if (/\/node_modules\/(react|react-dom|scheduler)\//.test(normalized)) {
    return 'vendor-react';
  }
  if (
    /\/node_modules\/wland\//.test(normalized) &&
    !/\/node_modules\/wland\/.*keymaps/.test(normalized)
  ) {
    return 'vendor-wland';
  }
  if (
    /\/node_modules\/(overlayscrollbars|overlayscrollbars-react|radix-ui|@radix-ui|@floating-ui)\//.test(
      normalized,
    )
  ) {
    return 'vendor-ui';
  }
  if (/\/node_modules\/(lucide-react|simple-icons)\//.test(normalized)) {
    return 'vendor-icons';
  }

  // Only group statically reachable vendor modules into eager vendor chunks so
  // lazy dynamic imports (such as motion's domMax features) remain in their own
  // on-demand async chunks.
  const isEager = isStaticallyReachableFromEntry(id, meta.getModuleInfo, staticReachabilityCache);
  if (!isEager) return undefined;

  if (/\/node_modules\/(motion|motion-dom|framer-motion|motion-utils)\//.test(normalized)) {
    // Keep LazyMotion's deferred domMax feature modules out of the eager vendor-motion chunk
    // so Rollup emits them in the async motion-features chunk loaded on demand.
    if (
      (/\/node_modules\/framer-motion\/dist\/es\/(motion\/features|projection|gestures)\//.test(
        normalized,
      ) &&
        !/\/node_modules\/framer-motion\/dist\/es\/(motion\/features\/(load-features|definitions)|projection\/node\/(group|state))\./.test(
          normalized,
        )) ||
      /\/node_modules\/framer-motion\/dist\/es\/render\/(dom\/features-|dom\/create-visual-element|html\/HTMLVisualElement|svg\/SVGVisualElement)/.test(
        normalized,
      )
    ) {
      return 'motion-features';
    }
    return 'vendor-motion';
  }
  return undefined;
}

export default defineConfig({
  resolve: {
    alias: { '@': resolve(import.meta.dirname, 'src') },
  },
  optimizeDeps: {
    exclude: ['wland'],
  },
  build: {
    assetsInlineLimit: 0,
    rollupOptions: {
      output: {
        manualChunks: resolveManualChunk,
      },
    },
  },
  server: {
    port: Number(process.env.HI0_CONSOLE_PORT ?? 5173),
    strictPort: true,
    host: '127.0.0.1',
    proxy: {
      '/api/managed/live': { target: hubWsTarget, ws: true },
      '/api': { target: hubHttpTarget, ws: true },
      '/ws/display': { target: hubWsTarget, ws: true },
      '/ws/control': { target: hubWsTarget, ws: true },
      '/ws/activity': { target: hubWsTarget, ws: true },
      '/ws/host-browser': { target: hubWsTarget, ws: true },
    },
  },
  plugins: [
    {
      name: 'hi0-dev-session-handoff',
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          const rawUrl = req.url ?? '';
          if (
            (req.method === 'GET' || req.method === 'HEAD') &&
            !rawUrl.startsWith('/api/') &&
            rawUrl.includes('sessionToken=')
          ) {
            try {
              const upstream = await fetch(`${hubHttpTarget}${rawUrl}`, {
                method: req.method,
                redirect: 'manual',
              });
              const setCookie = upstream.headers.getSetCookie?.() ?? [];
              if (setCookie.length > 0) {
                res.setHeader('Set-Cookie', setCookie);
              } else {
                const single = upstream.headers.get('set-cookie');
                if (single) res.setHeader('Set-Cookie', single);
              }
              const loc = upstream.headers.get('location') ?? '/';
              res.statusCode = upstream.status;
              if (upstream.status >= 300 && upstream.status < 400) {
                res.setHeader('Location', loc);
                res.end();
                return;
              }
            } catch {
              // Fall through to Vite if upstream Hub is restarting
            }
          }
          next();
        });
      },
    },
    react(),
  ],
});
