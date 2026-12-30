import path from 'path';
import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Setting process.env.TZ works only in a process of its own, not in a worker thread.
const timeZoneTests = ['src/test/workdayLocalDate.test.ts'];

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    globals: true,
    projects: [
      { extends: true, test: { name: 'main', pool: 'threads', exclude: [...configDefaults.exclude, ...timeZoneTests] } },
      { extends: true, test: { name: 'time-zones', pool: 'forks', include: timeZoneTests } },
    ],
  },
  resolve: {
    alias: {
      '@': path.resolve(process.cwd(), './src'),
    },
  },
});
