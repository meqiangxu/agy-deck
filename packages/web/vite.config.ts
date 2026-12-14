import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const DAEMON_HTTP_ORIGIN = 'http://127.0.0.1:4099';
const DAEMON_WS_ORIGIN = 'ws://127.0.0.1:4099';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    conditions: ['@agy-deck/source'],
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        target: DAEMON_HTTP_ORIGIN,
        changeOrigin: true,
      },
      '/ws': {
        target: DAEMON_WS_ORIGIN,
        ws: true,
      },
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    proxy: {
      '/api': {
        target: DAEMON_HTTP_ORIGIN,
        changeOrigin: true,
      },
      '/ws': {
        target: DAEMON_WS_ORIGIN,
        ws: true,
      },
    },
  },
});
