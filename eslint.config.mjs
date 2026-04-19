/** @type {import('@typescript-eslint/utils').TSESLint.FlatConfig.ConfigArray} */
// eslint.config.mjs  (ESLint flat config, v9+)
import tseslint from 'typescript-eslint';
import js       from '@eslint/js';

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        project: './tsconfig.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // ── TypeScript ────────────────────────────────────────────────────────
      '@typescript-eslint/no-explicit-any':            'warn',
      '@typescript-eslint/explicit-function-return-type': 'off',  // inferred is fine
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports':    ['warn', { prefer: 'type-imports' }],

      // ── General ───────────────────────────────────────────────────────────
      'no-console':  'off',   // we intentionally patch console
      'eqeqeq':      ['error', 'always'],
      'prefer-const': 'error',
      'no-var':       'error',
      'curly':        ['warn', 'multi-line'],
    },
  },
  {
    // Relax rules in test files
    files: ['src/test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars':  'off',
    },
  },
  {
    // Ignore compiled output
    ignores: ['out/**', 'node_modules/**'],
  },
);
