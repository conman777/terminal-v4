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

// Blocks raw setInterval() in product UI code so hidden tabs and minimized
// desktop windows do not keep polling. Use setVisibleInterval() instead.
const noRawSetInterval = {
  meta: { type: 'problem', schema: [] },
  create(context) {
    return {
      CallExpression(node) {
        const { callee } = node;
        const isBare = callee.type === 'Identifier' && callee.name === 'setInterval';
        const isMember = callee.type === 'MemberExpression'
          && !callee.computed
          && callee.property.type === 'Identifier'
          && callee.property.name === 'setInterval';
        if (isBare || isMember) {
          context.report({
            node,
            message: 'Use setVisibleInterval() from src/utils/visibleInterval.js instead of raw setInterval().'
          });
        }
      }
    };
  }
};

// Existing files grandfathered before this ratchet was added; shrink this list
// as files are migrated to setVisibleInterval(), never add to it.
const LEGACY_RAW_SETINTERVAL_FILES = [
  'src/utils/visibleInterval.js',
  'src/utils/buildFreshness.js',
  'src/utils/pushNotifications.js',
  'src/components/SessionReplayPanel.jsx',
  'src/components/TerminalChat.jsx',
  'src/components/WebContainerWindow.jsx',
  'src/components/devtools/WebSocketTab.jsx',
  'src/hooks/useFaviconFlash.js',
  'src/hooks/useMinuteTick.js',
  'src/hooks/useOrchestraTeam.js',
  'src/hooks/useSessionActivity.js',
  'src/hooks/useStructuredSession.js',
  'src/hooks/useViewportHeight.js'
];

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
      local: { rules: { 'jsx-uses-vars': jsxUsesVars, 'no-raw-setinterval': noRawSetInterval } }
    },
    rules: {
      'local/jsx-uses-vars': 'error',
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true, varsIgnorePattern: '^_' }]
    }
  },
  {
    files: ['src/**/*.{js,jsx}'],
    ignores: ['**/*.test.*', '**/*.spec.*', ...LEGACY_RAW_SETINTERVAL_FILES],
    rules: {
      'local/no-raw-setinterval': 'error'
    }
  },
  {
    files: ['**/*.cjs'],
    languageOptions: { sourceType: 'commonjs' }
  }
];
