import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    conditions: ['@agy-deck/source'],
  },
  ssr: {
    resolve: {
      conditions: ['@agy-deck/source'],
    },
  },
  test: {
    name: '@agy-deck/daemon',
    environment: 'node',
  },
});
