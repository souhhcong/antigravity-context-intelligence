import js from '@eslint/js';
import globals from 'globals';

export default [
  {
    // vscode-extension/shared and media/app.js are copies made by
    // vscode-extension/scripts/sync-shared.mjs; the sidecar originals are linted.
    ignores: [
      'vscode-extension/shared/**',
      'vscode-extension/media/**',
      '.claude/**',
      '.impeccable/**',
    ],
  },
  js.configs.recommended,
  {
    // ES modules: Node built-ins only, no CommonJS (`require`, `__dirname`).
    files: ['**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.nodeBuiltin },
    },
  },
  {
    files: ['**/*.cjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
  },
  {
    // Browser UI script served by the sidecar and the VS Code webview.
    // Only browser globals: no block above matches .js, so Node's don't merge in.
    files: ['sidecars/context_monitor/app.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script',
      globals: { ...globals.browser, acquireVsCodeApi: 'readonly' },
    },
  },
  {
    rules: {
      // The code deliberately writes `let x = fallback; try { x = … } catch { x = fallback }`
      // so the fallback is visible where x is declared; this rule flags every one.
      'no-useless-assignment': 'off',
      // Leading underscore marks an intentionally unused binding.
      'no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrors: 'none',
        // `const { a, b, ...rest } = obj` is how fields are dropped from a copy.
        ignoreRestSiblings: true,
      }],
    },
  },
];
