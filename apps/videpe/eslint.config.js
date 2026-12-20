import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import prettier from 'eslint-config-prettier';
import { defineConfig, globalIgnores } from 'eslint/config';

export default defineConfig([
  globalIgnores(['dist', 'test-results']),
  {
    files: ['**/*.{js,jsx}'],
    extends: [
      js.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
      prettier,
    ],
    languageOptions: {
      globals: globals.browser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
  },
  {
    // Tests run in Node (Vitest + jsdom), where Node globals like `global` exist alongside the
    // browser ones — e.g. for stubbing global.fetch or global.ResizeObserver.
    files: ['src/test/**/*.{js,jsx}', 'e2e/**/*.{js,mjs}'],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
  },
  {
    // Config and developer scripts run in Node only.
    files: ['vite.config.js', 'playwright.config.js', 'eslint.config.js', 'scripts/**/*.js'],
    languageOptions: {
      globals: globals.node,
    },
  },
]);
