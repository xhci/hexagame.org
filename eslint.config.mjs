// What ESLint checks: mistakes in the code. How the code is laid out is
// Prettier's to decide, so eslint-config-prettier comes last and turns off
// every rule about layout.

import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import ts from 'typescript-eslint';

export default ts.config(
  { ignores: ['dist/', 'web/dist/', 'node_modules/'] },
  js.configs.recommended,
  ts.configs.recommended,
  { languageOptions: { globals: { ...globals.node, ...globals.browser } } },
  {
    rules: {
      // A name taken out of an object to leave the rest, and one that starts with `_`, are unused on purpose.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { ignoreRestSiblings: true, argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  // The tests stand in for the browser and the network with objects of no declared type.
  { files: ['test/**'], rules: { '@typescript-eslint/no-explicit-any': 'off' } },
  prettier,
);
