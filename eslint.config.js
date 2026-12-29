import js from '@eslint/js';
import tsParser from '@neurodesk/code-quality';
import tsPlugin from '@neurodesk/code-quality/plugin';
import globals from 'globals';
import { exampleLoadSelector, examplePickSelector, focusedTestSelectors, jestFocusGlobalObjects, jestFocusGlobals } from './scripts/quality/lint-inventory.mjs';
import { typedPromiseProjects, typedSourceGlobs } from './scripts/quality/typed-projects.mjs';

// Correctness only. Existing findings are reviewed in scripts/quality/lint-baseline.json.
// The inventory runner checks every tracked source, including files hidden by an ignore.
export default [
  {
    files: ['**/*.{js,mjs,cjs,jsx,ts,tsx,mts,cts}'],
    linterOptions: { noInlineConfig: true },
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: { ...globals.browser, ...globals.node },
    },
    rules: {
      ...js.configs.recommended.rules,
      // Unused bindings are maintenance work, not a correctness gate.
      'no-unused-vars': 'off',
      eqeqeq: ['error', 'smart'],
      // Flat config replaces rule options when a later block sets the same rule;
      // keep no-restricted-syntax owned here so no file block drops the focused-test guard.
      'no-restricted-syntax': ['error', ...focusedTestSelectors],
    },
  },
  {
    files: ['{apps,templates}/*/{e2e,scripts}/**'],
    rules: { 'no-restricted-syntax': ['error', ...focusedTestSelectors, exampleLoadSelector] },
  },
  {
    files: ['apps/*/test/offline.mjs', 'scripts/desktop/**', 'test-utils/*-offline.mjs'],
    rules: { 'no-restricted-syntax': ['error', ...focusedTestSelectors, exampleLoadSelector, examplePickSelector] },
  },
  {
    // QSMbly's Jest config enables globals for js/**/*.test.js.
    files: ['apps/qsmbly/js/**/*.test.js'],
    languageOptions: { globals: globals.jest },
    rules: {
      'no-restricted-globals': ['error', ...jestFocusGlobals],
      'no-restricted-properties': [
        'error',
        ...jestFocusGlobalObjects.flatMap((object) =>
          jestFocusGlobals.map((property) => ({
            object,
            property,
            message: `Focused Jest tests (${object}.${property}) must not be committed.`,
          })),
        ),
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@jest/globals',
              importNames: jestFocusGlobals,
              message: 'Focused Jest tests (fit/fdescribe) must not be committed.',
            },
          ],
        },
      ],
    },
  },
  {
    // Shared automation is installed on window before page.evaluate callbacks.
    files: ['apps/*/e2e/**', 'packages/*/validation/browser-reference.mjs'],
    languageOptions: { globals: { neurodeskAutomation: 'readonly', app: 'readonly' } },
  },
  {
    // The app test injects this stage recorder with globalThis.
    files: ['apps/calmar/e2e/automation.spec.js'],
    languageOptions: { globals: { __calmarCandidateStages: 'writable' } },
  },
  {
    // Classic script tags load NiiVue's UMD distribution before these entry points.
    files: ['apps/{calmar,musclemap,seedseg,vesselboost}/web/js/*-app.js'],
    languageOptions: { globals: { niivue: 'readonly' } },
  },
  {
    files: ['apps/qsmbly/js/controllers/QsmInputSet.js'],
    // Tagify is loaded by the QSMbly page's script tag.
    languageOptions: { globals: { Tagify: 'readonly' } },
  },
  {
    // importScripts loads Pyodide before this worker uses its factory.
    files: ['apps/dicompare/public/embed/dicompare-worker.js'],
    languageOptions: { globals: { loadPyodide: 'readonly' } },
  },
  {
    // This browser validation loads ORT through a script tag.
    files: ['apps/musclemap/scripts/validate_browser_model.mjs'],
    languageOptions: { globals: { ort: 'readonly' } },
  },
  {
    // scripts/package-plugin.mjs substitutes this Vite constant at build time.
    files: ['apps/synthsr/src/main.js'],
    languageOptions: { globals: { __SYNTHSR_NATIVE_VERSION__: 'readonly' } },
  },
  {
    // gpu-kernel.spec.js prepends conv3d.js to its serialized test function.
    files: ['apps/synthsr/e2e/gpu-kernel.spec.js'],
    languageOptions: { globals: { packConvWeights: 'readonly', conv3dShader: 'readonly', conv3dDispatch: 'readonly' } },
  },
  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    languageOptions: { parser: tsParser },
    // TypeScript resolves imported types and ambient declarations.
    rules: {
      // TS permits overload declarations; the type checker owns redeclarations.
      'no-redeclare': 'off',
      'no-dupe-class-members': 'off',
      'no-undef': 'off',
    },
  },
  // Each typed project's real TS5 program supplies the promise types; scripts/lint.mjs compiles it first.
  ...typedPromiseProjects.map((project) => ({
    files: typedSourceGlobs(project),
    languageOptions: {
      ...(project.includeJs ? { parser: tsParser } : {}),
      parserOptions: {
        project: [`./${project.tsconfig}`],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { '@typescript-eslint': tsPlugin },
    rules: {
      '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: false, checkThenables: true }],
      '@typescript-eslint/no-misused-promises': 'error',
    },
  })),
  {
    files: ['**/*.{cjs,cts}'],
    languageOptions: { sourceType: 'commonjs' },
  },
  {
    files: ['**/*worker*.{js,mjs,cjs,jsx,ts,tsx,mts,cts}', '**/*Worker*.{js,mjs,cjs,jsx,ts,tsx,mts,cts}'],
    ignores: ['**/{test,e2e,validation}/**', '**/*.test.*', '**/*worker-client*', 'packages/runtime-support/src/coi-serviceworker.js'],
    languageOptions: { globals: { window: 'off', document: 'off', ...globals.worker } },
    rules: {
      'no-restricted-globals': ['error', 'window', 'document'],
    },
  },
  {
    // Preserve the reference cubic-spline pole literal and its IEEE-754 rounding.
    files: ['packages/topofit/src/conform.js'],
    rules: { 'no-loss-of-precision': 'off' },
  },
  {
    // Playwright requires a destructured fixture argument even when only testInfo is used.
    files: ['apps/synthseg/e2e/fixture.spec.js'],
    rules: { 'no-empty-pattern': ['error', { allowObjectPatternsAsParameters: true }] },
  },
  {
    // This diagnostic parser intentionally recognizes ANSI escape sequences.
    files: ['apps/spinalcordtoolbox/scripts/summarize_test_failures.cjs'],
    rules: { 'no-control-regex': 'off' },
  },

];
