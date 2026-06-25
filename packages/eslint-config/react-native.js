import { baseConfig } from './base.js';
import reactHooks from 'eslint-plugin-react-hooks';

/**
 * ESLint config for the Expo (React Native) mobile app.
 * @type {import('eslint').Linter.Config[]}
 */
export const reactNativeConfig = [
  ...baseConfig,
  {
    plugins: { 'react-hooks': reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
    },
  },
];

export default reactNativeConfig;
