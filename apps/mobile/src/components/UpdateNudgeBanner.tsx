import { Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { theme } from '../theme';
import { STORE_URL } from './UpdateRequiredScreen';

/**
 * The SOFT version gate (#263): a dismissible banner shown when the running version is
 * below the operator's *recommended* version (but at/above the hard minimum). The user
 * can update or dismiss; dismissal is remembered per recommended version so it appears
 * at most once. Monochrome, unobtrusive — it sits above content, never blocks it.
 */
export function UpdateNudgeBanner({
  onDismiss,
  onOpenStore,
}: {
  onDismiss: () => void;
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
    <View style={styles.root} accessibilityLabel="update-nudge">
      <Text style={styles.copy}>A newer version of TheBrain is available.</Text>
      <View style={styles.actions}>
        <Pressable accessibilityRole="button" accessibilityLabel="update-nudge-update" onPress={openStore}>
          <Text style={styles.update}>Update</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="update-nudge-dismiss"
          onPress={onDismiss}
        >
          <Text style={styles.dismiss}>Later</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    backgroundColor: theme.colors.surface,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors.border,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing.sm,
  },
  copy: {
    color: theme.colors.ink,
    fontSize: 14,
    flexShrink: 1,
  },
  actions: {
    flexDirection: 'row',
    gap: theme.spacing.md,
  },
  update: {
    color: theme.colors.ink,
    fontSize: 14,
    fontWeight: '600',
  },
  dismiss: {
    color: theme.colors.inkMuted,
    fontSize: 14,
  },
});
