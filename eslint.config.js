import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['node_modules/', '.remember/', 'eslint.config.js'] },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script',
      globals: { ...globals.browser, ...globals.webextensions },
    },
    rules: {
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // Tests are Node ES modules.
    files: ['test/**/*.js'],
    languageOptions: { sourceType: 'module', globals: { ...globals.node } },
  },
  {
    // Dev scripts are Node ES modules, never shipped.
    files: ['scripts/**/*.mjs'],
    languageOptions: { sourceType: 'module', globals: { ...globals.node } },
  },
  {
    // store.js and jira-url.js define globals loaded by background.js (importScripts).
    files: ['background.js'],
    languageOptions: {
      globals: { ...globals.serviceworker, Store: 'readonly', JiraUrl: 'readonly' },
    },
  },
  {
    // Files defining a global consumed by other scripts.
    files: ['store.js', 'jira-url.js', 'markdown.js'],
    rules: { 'no-unused-vars': ['error', { varsIgnorePattern: '^(Store|JiraUrl|MD)$' }] },
  },
  {
    // dashboard.js uses the globals of store.js, jira-url.js and markdown.js (loaded first).
    files: ['dashboard.js'],
    languageOptions: { globals: { MD: 'readonly', Store: 'readonly', JiraUrl: 'readonly' } },
    // safe() strips control characters from file names on purpose.
    rules: { 'no-control-regex': 'off' },
  },
];
