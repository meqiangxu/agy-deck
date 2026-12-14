import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    conditions: ['@agy-deck/source'],
  },
  build: {
    outDir: 'dist/app',
    emptyOutDir: true,
  },
});
