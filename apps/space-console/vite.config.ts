import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const hubHttpTarget = process.env.HI0_HUB_PROXY_TARGET ?? 'http://127.0.0.1:1108';
const hubWsTarget = hubHttpTarget.replace(/^http/i, 'ws');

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
        manualChunks(id) {
          const norm = id.replace(/\\/g, '/');
          if (norm.includes('/node_modules/')) {
            if (/\/node_modules\/(react|react-dom|scheduler)\//.test(norm)) {
              return 'vendor-react';
            }
            if (
              /\/node_modules\/(motion|motion-dom|motion-utils|framer-motion)\//.test(norm)
            ) {
              return 'vendor-motion';
            }
            if (/\/node_modules\/(lucide-react|simple-icons)\//.test(norm)) {
              return 'vendor-icons';
            }
            if (
              /\/node_modules\/(radix-ui|@radix-ui|overlayscrollbars|overlayscrollbars-react)\//.test(
                norm,
              )
            ) {
              return 'vendor-ui';
            }
            if (norm.includes('/node_modules/wland/') && !norm.includes('keymaps')) {
              return 'vendor-wland';
            }
            return undefined;
          }
          if (
            norm.includes('/src/WlandStage.tsx') ||
            norm.includes('/src/window-layout.ts') ||
            norm.includes('/src/components/HostBrowserViewport.tsx') ||
            norm.includes('/src/components/Hi0BrowserWindow.tsx')
          ) {
            return 'space-stage';
          }
          return undefined;
        },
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
