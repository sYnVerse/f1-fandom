import { defineConfig } from 'oxlint';

export default defineConfig({
  plugins: ['eslint', 'typescript', 'oxc', 'unicorn', 'import', 'promise', 'vitest'],
  categories: {
    correctness: 'error',
    suspicious: 'warn',
  },
  options: {
    typeAware: true,
  },
  ignorePatterns: [
    'node_modules/**',
    'dist/**',
    '.wrangler/**',
    'coverage/**',
    'playwright-report/**',
    'test-results/**',
    '**/worker-configuration.d.ts',
    '**/*.py',
  ],
});
