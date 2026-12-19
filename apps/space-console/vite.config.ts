import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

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
      '/api': 'http://127.0.0.1:1108',
      '/ws/display': { target: 'ws://127.0.0.1:1108', ws: true },
      '/ws/control': { target: 'ws://127.0.0.1:1108', ws: true },
      '/ws/host-browser': { target: 'ws://127.0.0.1:1108', ws: true },
    },
  },
  plugins: [react()],
});
