import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import root from '../../eslint.config.js';

/**
 * The dashboard runs in the browser (React) and its mock in Node, so it
 * extends the monorepo config with browser globals and the React hooks rules.
 */
export default [
  ...root,
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
    },
  },
];
