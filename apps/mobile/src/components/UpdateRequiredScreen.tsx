import { Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { theme } from '../theme';

/**
 * The HARD version gate (#263): a full-screen, NON-dismissible "update required"
 * screen shown when the running app version is below the operator's minimum. Strictly
 * monochrome per ui-spec Part 1A — no accent, no illustration, just the ask and the
 * store button. There is no "later" / "skip": the client below min cannot proceed.
 */

/** Store deep links; overridable in tests. Platform-appropriate default is chosen. */
export const STORE_URL = {
  ios: 'https://apps.apple.com/app/thebrain',
  android: 'https://play.google.com/store/apps/details?id=com.thebrain.app',
} as const;

export function UpdateRequiredScreen({
  onOpenStore,
}: {
  /** Injected in tests; defaults to opening the platform store URL. */
  onOpenStore?: () => void;
}): React.JSX.Element {
  const openStore = (): void => {
    if (onOpenStore) {
      onOpenStore();
      return;
    }
    const url = Platform.OS === 'android' ? STORE_URL.android : STORE_URL.ios;
    void Linking.openURL(url);
  };

  return (
    <View style={styles.root} accessibilityLabel="update-required">
      <View style={styles.body}>
        <Text style={styles.title}>Update required</Text>
        <Text style={styles.copy}>
          This version of TheBrain is no longer supported. Update to the latest version to keep
          capturing.
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="update-now"
          style={styles.button}
          onPress={openStore}
        >
          <Text style={styles.buttonLabel}>Update now</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: theme.colors.bg,
    alignItems: 'center',
    justifyContent: 'center',
    padding: theme.spacing.xl,
  },
  body: {
    width: '100%',
    maxWidth: 420,
    gap: theme.spacing.md,
  },
  title: {
    color: theme.colors.ink,
    fontSize: 28,
    fontWeight: '700',
  },
  copy: {
    color: theme.colors.inkMuted,
    fontSize: 16,
    lineHeight: 22,
  },
  button: {
    marginTop: theme.spacing.md,
    backgroundColor: theme.colors.ink,
    borderRadius: theme.radius.md,
    paddingVertical: theme.spacing.md,
    alignItems: 'center',
  },
  buttonLabel: {
    color: theme.colors.onAccent,
    fontSize: 16,
    fontWeight: '600',
  },
});
