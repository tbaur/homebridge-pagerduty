/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * ESLint configuration for homebridge-pagerduty.
 * Uses the ESLint flat config format (ESLint 10).
 */
const globals = require('globals')
const tsParser = require('@typescript-eslint/parser')
const tsPlugin = require('@typescript-eslint/eslint-plugin')

/** typescript-eslint's strict, type-aware rules, without its parser setup, which is configured below. */
const strictTypeChecked = tsPlugin.configs['strict-type-checked']?.rules ?? {}

/** Correctness and style rules that apply to every source file, JS or TS. */
const sharedRules = {
  'no-undef': 'error',
  'no-redeclare': 'error',
  'eqeqeq': ['error', 'always', { null: 'ignore' }],
  'no-var': 'error',
  'prefer-const': 'error',
  'no-throw-literal': 'error',
  'no-return-await': 'error',
  'no-console': 'off',
  'curly': ['error', 'all'],
  'max-depth': ['error', 4],
  // Matches the project guidance: past four, take an options object.
  'max-params': ['error', 4],
  'semi': ['error', 'never'],
  'quotes': ['error', 'single', { avoidEscape: true, allowTemplateLiterals: true }],
  'comma-dangle': ['error', 'always-multiline'],
}

module.exports = [
  {
    ignores: [
      'node_modules/**',
      'coverage/**',
      'dist/**',
      // Claude Code keeps worktrees, each a full copy of the repo, here.
      '.claude/**',
    ],
  },
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: {
        ...globals.node,
        ...globals.jest,
      },
    },
    rules: {
      ...sharedRules,
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['src/**/*.ts', 'tests/**/*.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parser: tsParser,
      parserOptions: {
        // Type-aware linting: without a project, the rules that catch the real
        // defects here (floating promises, misused promises) cannot run.
        // The test config extends the production one and covers both trees.
        // The block below gives src/ the production config itself, because
        // the test config relaxes settings that change what src's types say.
        project: './tsconfig.test.json',
        tsconfigRootDir: __dirname,
      },
      globals: {
        ...globals.node,
        ...globals.jest,
      },
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
    },
    rules: {
      // The strict type-checked preset, then this project's own rules on top.
      ...strictTypeChecked,
      ...sharedRules,
      // Superseded by the TypeScript-aware versions.
      'no-redeclare': 'off',
      'no-throw-literal': 'off',
      'no-return-await': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/require-await': 'error',
      '@typescript-eslint/return-await': ['error', 'in-try-catch'],
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
      // Numbers read plainly in a log line; everything else must be a string.
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      // `() => doSomething()` as a callback is the idiom here, not a misread value.
      '@typescript-eslint/no-confusing-void-expression': ['error', { ignoreArrowShorthand: true }],
      // The state file is keyed records that must stay plain JSON objects, so
      // removing a key with `delete` is the operation, not a misused map.
      '@typescript-eslint/no-dynamic-delete': 'off',
    },
  },
  {
    // Lint src/ with the settings it builds with. tsconfig.test.json turns off
    // noUncheckedIndexedAccess, and under it a guard on a keyed lookup reads
    // as unnecessary when the build needs it.
    files: ['src/**/*.ts'],
    languageOptions: {
      parserOptions: {
        project: './tsconfig.json',
        tsconfigRootDir: __dirname,
      },
    },
  },
  {
    files: ['tests/**/*.ts'],
    rules: {
      // Tests assert on values they just constructed; a non-null assertion there
      // documents an invariant of the fixture rather than hiding an unknown.
      '@typescript-eslint/no-non-null-assertion': 'off',
      // A stand-in has to keep the signature of the thing it stands in for, and
      // most of them answer from a table rather than awaiting anything. Kept on
      // in src/, where a needless async is a real smell.
      '@typescript-eslint/require-await': 'off',
      // tsconfig.test.json turns off noUncheckedIndexedAccess for fixtures, so
      // under it an optional chain on an indexed value reads as unnecessary
      // when, at run time, the value may be missing and the test should fail
      // on the assertion rather than on a TypeError. Kept on in src/.
      '@typescript-eslint/no-unnecessary-condition': 'off',
    },
  },
  {
    // Config files are linted, but they are CommonJS and outside the TS project.
    files: ['*.config.js'],
    languageOptions: {
      sourceType: 'commonjs',
    },
  },
]
