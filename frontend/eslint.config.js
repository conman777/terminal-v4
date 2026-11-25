import reactHooks from 'eslint-plugin-react-hooks';

// Counts identifiers used as JSX tags (<Button />, <ui.Panel />) as used, the
// way eslint-plugin-react's jsx-uses-vars does, so no-unused-vars does not
// report imported components.
const jsxUsesVars = {
  meta: { type: 'problem', schema: [] },
  create(context) {
    return {
      JSXOpeningElement(node) {
        let name = node.name;
        while (name.type === 'JSXMemberExpression') name = name.object;
        if (name.type === 'JSXIdentifier') context.sourceCode.markVariableAsUsed(name.name, node);
      }
    };
  }
};

export default [
  {
    // TypeScript (e2e specs, Playwright config) needs a parser this config does not install.
    ignores: ['dist/**', 'dist.*/**', 'public/**', 'playwright-report/**', 'test-results/**', '**/*.ts', '**/*.tsx']
  },
  {
    files: ['**/*.{js,jsx,mjs,cjs}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } }
    },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    plugins: {
      'react-hooks': reactHooks,
      local: { rules: { 'jsx-uses-vars': jsxUsesVars } }
    },
    rules: {
      'local/jsx-uses-vars': 'error',
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true, varsIgnorePattern: '^_' }]
    }
  },
  {
    files: ['**/*.cjs'],
    languageOptions: { sourceType: 'commonjs' }
  }
];
