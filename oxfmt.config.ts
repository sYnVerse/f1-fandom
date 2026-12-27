import { defineConfig } from 'oxfmt';

export default defineConfig({
  useTabs: false,
  tabWidth: 2,
  printWidth: 100,
  semi: true,
  singleQuote: true,
  trailingComma: 'all',
  endOfLine: 'lf',
  ignorePatterns: [
    'dist/**',
    '.wrangler/**',
    'coverage/**',
    'playwright-report/**',
    'test-results/**',
    '**/worker-configuration.d.ts',
    'package-lock.json',
    '**/*.py',
  ],
});
