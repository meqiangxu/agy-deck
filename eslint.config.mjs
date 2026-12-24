import js from '@eslint/js';
import eslintConfigPrettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

const createNamingConvention = (allowPascalCaseComponents = false) => [
  {
    selector: 'default',
    format: ['camelCase'],
    leadingUnderscore: 'forbid',
    trailingUnderscore: 'forbid',
  },
  {
    selector: 'import',
    format: ['camelCase', 'PascalCase'],
  },
  {
    selector: 'variable',
    format: ['camelCase'],
    leadingUnderscore: 'forbid',
    trailingUnderscore: 'forbid',
  },
  {
    selector: 'variable',
    modifiers: ['const'],
    format: allowPascalCaseComponents
      ? ['camelCase', 'PascalCase', 'UPPER_CASE']
      : ['camelCase', 'UPPER_CASE'],
    leadingUnderscore: 'forbid',
    trailingUnderscore: 'forbid',
  },
  {
    selector: 'variable',
    modifiers: ['destructured'],
    format: null,
  },
  {
    selector: 'variable',
    modifiers: ['unused'],
    format: ['camelCase'],
    leadingUnderscore: 'allow',
    trailingUnderscore: 'forbid',
  },
  {
    selector: 'variable',
    modifiers: ['const', 'unused'],
    format: allowPascalCaseComponents
      ? ['camelCase', 'PascalCase', 'UPPER_CASE']
      : ['camelCase', 'UPPER_CASE'],
    leadingUnderscore: 'allow',
    trailingUnderscore: 'forbid',
  },
  {
    selector: 'variable',
    modifiers: ['destructured', 'unused'],
    format: null,
    leadingUnderscore: 'allow',
  },
  {
    selector: 'function',
    format: allowPascalCaseComponents
      ? ['camelCase', 'PascalCase']
      : ['camelCase'],
    leadingUnderscore: 'forbid',
    trailingUnderscore: 'forbid',
  },
  {
    selector: 'parameter',
    format: ['camelCase'],
    leadingUnderscore: 'forbid',
    trailingUnderscore: 'forbid',
  },
  {
    selector: 'parameter',
    modifiers: ['destructured'],
    format: null,
  },
  {
    selector: 'parameter',
    modifiers: ['unused'],
    format: ['camelCase'],
    leadingUnderscore: 'allow',
    trailingUnderscore: 'forbid',
  },
  {
    selector: 'parameter',
    modifiers: ['destructured', 'unused'],
    format: null,
    leadingUnderscore: 'allow',
  },
  {
    selector: 'memberLike',
    format: ['camelCase'],
    leadingUnderscore: 'forbid',
    trailingUnderscore: 'forbid',
  },
  {
    selector: ['objectLiteralProperty', 'typeProperty'],
    format: ['camelCase', 'PascalCase', 'snake_case', 'UPPER_CASE'],
    leadingUnderscore: 'forbid',
    trailingUnderscore: 'forbid',
  },
  {
    selector: 'classProperty',
    modifiers: ['static', 'readonly'],
    format: ['camelCase', 'UPPER_CASE'],
    leadingUnderscore: 'forbid',
    trailingUnderscore: 'forbid',
  },
  {
    selector: ['objectLiteralProperty', 'typeProperty'],
    modifiers: ['requiresQuotes'],
    format: null,
  },
  {
    selector: 'enumMember',
    format: ['UPPER_CASE'],
    leadingUnderscore: 'forbid',
    trailingUnderscore: 'forbid',
  },
  {
    selector: 'typeLike',
    format: ['PascalCase'],
    leadingUnderscore: 'forbid',
    trailingUnderscore: 'forbid',
  },
  {
    selector: 'interface',
    format: ['PascalCase'],
    custom: {
      regex: '^I[A-Z]',
      match: false,
    },
    leadingUnderscore: 'forbid',
    trailingUnderscore: 'forbid',
  },
];

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/dist-mcp/**',
      '**/build/**',
      '**/coverage/**',
      '**/node_modules/**',
      '.agy_*.md',
      '.agy_*.patch',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    files: ['**/*.{ts,tsx}'],
    rules: {
      curly: ['error', 'all'],
      eqeqeq: ['error', 'always'],
      'guard-for-in': 'error',
      'no-eval': 'error',
      'no-new-wrappers': 'error',
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ExportDefaultDeclaration',
          message: 'Use named exports instead of default exports.',
        },
        {
          selector: 'TSEnumDeclaration[const=true]',
          message:
            'Do not use const enums; use a regular enum or union type instead.',
        },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      '@typescript-eslint/array-type': ['error', { default: 'array-simple' }],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/prefer-readonly': 'error',
      '@typescript-eslint/naming-convention': [
        'error',
        ...createNamingConvention(false),
      ],
    },
  },
  {
    files: ['**/*.tsx'],
    rules: {
      '@typescript-eslint/naming-convention': [
        'error',
        ...createNamingConvention(true),
      ],
    },
  },
  {
    files: [
      '**/*.config.{ts,mts,mjs,js,cjs}',
      '**/*.config.*.{ts,mts,mjs,js,cjs}',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'TSEnumDeclaration[const=true]',
          message:
            'Do not use const enums; use a regular enum or union type instead.',
        },
      ],
    },
  },
  eslintConfigPrettier,
  {
    files: ['**/*.{ts,tsx,js,mjs,cjs}'],
    rules: {
      'max-len': [
        'error',
        {
          code: 80,
          ignoreUrls: true,
          ignoreStrings: true,
          ignoreTemplateLiterals: true,
          ignoreRegExpLiterals: true,
        },
      ],
    },
  },
);
