import { reactNativeConfig } from '@thebrain/eslint-config/react-native';

/**
 * The shared react-hooks recommended set bundles the React Compiler rules
 * `react-hooks/immutability` and `react-hooks/refs`. Those rules don't model
 * Reanimated worklets: assigning `sharedValue.value = …` (the supported API)
 * and reading refs inside UI-thread gesture callbacks both trip them. We turn
 * them off only for the animated screens so the rest of the lint stays strict.
 */
export default [
  ...reactNativeConfig,
  {
    files: ['app/index.tsx', 'src/auth/**/*.tsx'],
    rules: {
      'react-hooks/immutability': 'off',
      'react-hooks/refs': 'off',
    },
  },
];
