/**
 * ------------------
 * ESLint設定（google/gts共有設定の拡張）
 * ------------------
 */
import gts from 'gts';

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      'src/municipality-data.ts',
      'src/geo-data.ts',
      'src/region-data.ts',
      'src/geo-prefectures.ts',
    ],
  },
  ...gts,
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      'no-irregular-whitespace': [
        'error',
        {
          skipStrings: true,
          skipRegExps: true,
          skipTemplates: true,
          skipComments: true,
        },
      ],
    },
  },
  {
    files: ['**/*.test.ts'],
    rules: {
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          allowForKnownSafeCalls: [
            {
              from: 'package',
              name: ['describe', 'test', 'it'],
              package: 'node:test',
            },
          ],
        },
      ],
    },
  },
];
