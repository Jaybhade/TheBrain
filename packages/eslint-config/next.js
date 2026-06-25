import { baseConfig } from './base.js';
import reactHooks from 'eslint-plugin-react-hooks';

/**
 * ESLint config for the Next.js admin app.
 * @type {import('eslint').Linter.Config[]}
 */
export const nextConfig = [
  ...baseConfig,
  {
    plugins: { 'react-hooks': reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
    },
  },
];

export default nextConfig;
