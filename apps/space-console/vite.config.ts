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
  },
  server: {
    port: Number(process.env.HI0_CONSOLE_PORT ?? 5173),
    strictPort: true,
    host: '127.0.0.1',
    proxy: {
      '/api': 'http://127.0.0.1:17700',
      '/ws/display': { target: 'ws://127.0.0.1:17700', ws: true },
      '/ws/control': { target: 'ws://127.0.0.1:17700', ws: true },
      '/ws/host-browser': { target: 'ws://127.0.0.1:17700', ws: true },
    },
  },
  plugins: [react()],
});
