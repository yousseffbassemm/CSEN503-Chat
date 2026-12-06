// ESLint flat config: Node globals for server/tools/tests, browser globals for the web client.
import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['node_modules/**', 'client/vendor/**', 'docs/**', 'data/**'] },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrors: 'none' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
      eqeqeq: ['error', 'smart'],
      'prefer-const': 'error',
    },
  },
  {
    files: ['client/**/*.js', 'dashboard/**/*.js', 'shared/**/*.js'],
    languageOptions: { globals: { ...globals.browser, nacl: 'readonly' } },
  },
  {
    // callbacks passed to page.evaluate() run inside the browser
    files: ['tests/e2e/**/*.js'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
];
