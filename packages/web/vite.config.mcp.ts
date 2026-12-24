import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

export default defineConfig({
  plugins: [react(), tailwindcss(), viteSingleFile()],
  resolve: {
    conditions: ['@agy-deck/source'],
  },
  build: {
    outDir: 'dist-mcp',
    emptyOutDir: true,
    rollupOptions: {
      input: path.resolve(import.meta.dirname, 'mcp.html'),
    },
  },
});
