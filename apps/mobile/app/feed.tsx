import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import type { Notification, NotificationFeedbackOutcome } from '@thebrain/types';
import { api } from '../src/lib/api';
import { theme } from '../src/theme';

/**
 * The INFORM feed (#258, ui-spec Part 6) — the surface the inform verb has been
 * missing. Reverse-chron list of the user's notifications (reminders + insights),
 * each with a Dismiss action and, for insight cards, a glad / not-useful rating
 * that feeds the #120 feedback loop (a `glad` is the #204 exit-gate rating event).
 * Monochrome per ui-spec Part 1A — one field, white ink, no second palette.
 */

/** Human "3m ago" / "2h ago" / "5d ago" from an ISO timestamp. */
function relativeTime(iso: string, now: number = Date.now()): string {
  const deltaMs = now - new Date(iso).getTime();
  const min = Math.round(deltaMs / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.round(hr / 24);
  return `${day}d ago`;
}

export default function FeedScreen() {
  const router = useRouter();
  const [items, setItems] = useState<Notification[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // Rating that's mid-flight per notification id, so the tapped pair can dim.
  const [rating, setRating] = useState<Record<string, NotificationFeedbackOutcome>>({});

  const load = useCallback(async () => {
    try {
      const { items: fetched } = await api.listNotifications();
      setItems(fetched);
      setError(null);
    } catch {
      setError('Could not load your feed');
      setItems([]);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { items: fetched } = await api.listNotifications();
        if (cancelled) return;
        setItems(fetched);
      } catch {
        if (cancelled) return;
        setError('Could not load your feed');
        setItems([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  // Optimistic removal: drop the row immediately, roll back on failure.
  const dismiss = useCallback(async (id: string) => {
    let previous: Notification[] | null = null;
    setItems((cur) => {
      previous = cur;
      return cur ? cur.filter((n) => n.id !== id) : cur;
    });
    try {
      await api.dismissNotification(id);
    } catch {
      if (previous) setItems(previous);
      setError('Could not dismiss — try again');
    }
  }, []);

  const rate = useCallback(async (id: string, outcome: NotificationFeedbackOutcome) => {
    setRating((r) => ({ ...r, [id]: outcome }));
    try {
      await api.rateNotification(id, outcome);
      // Persist the rating locally so the card reflects it without a refetch.
      setItems((cur) =>
        cur ? cur.map((n) => (n.id === id ? { ...n, feedbackOutcome: outcome } : n)) : cur,
      );
    } catch {
      setRating((r) => {
        const next = { ...r };
        delete next[id];
        return next;
      });
      setError('Could not save your rating — try again');
    }
  }, []);

  if (items === null) {
    return (
      <View style={[styles.container, styles.center]}>
        <ActivityIndicator color={theme.colors.inkMuted} />
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Pressable accessibilityRole="button" onPress={() => router.back()} hitSlop={12}>
          <Text style={styles.back}>‹ back</Text>
        </Pressable>
        <Text style={styles.title}>inform</Text>
        <View style={styles.headerSpacer} />
      </View>

      {error ? <Text style={styles.error}>{error}</Text> : null}

      <FlatList
        data={items}
        keyExtractor={(n) => n.id}
        contentContainerStyle={items.length === 0 ? styles.emptyWrap : styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={theme.colors.inkMuted}
          />
        }
        ListEmptyComponent={
          <Text style={styles.empty}>Nothing surfaced yet.{'\n'}Reminders and insights land here.</Text>
        }
        renderItem={({ item }) => {
          const isInsight = item.trigger === 'insight';
          const chosen = rating[item.id] ?? item.feedbackOutcome ?? null;
          return (
            <View style={styles.card}>
              <View style={styles.cardHead}>
                <View style={styles.chip}>
                  <Text style={styles.chipText}>{item.trigger.toUpperCase()}</Text>
                </View>
                <Text style={styles.time}>{relativeTime(item.deliverAt)}</Text>
              </View>

              <Text style={styles.cardTitle}>{item.title}</Text>
              {item.body ? <Text style={styles.cardBody}>{item.body}</Text> : null}

              <View style={styles.actions}>
                {isInsight ? (
                  <View style={styles.ratingRow}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Glad it told me"
                      accessibilityState={{ selected: chosen === 'glad' }}
                      hitSlop={8}
                      onPress={() => rate(item.id, 'glad')}
                      style={[styles.rate, chosen === 'glad' && styles.rateOn]}
                    >
                      <Text style={[styles.rateText, chosen === 'glad' && styles.rateTextOn]}>
                        glad it told me
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Not useful"
                      accessibilityState={{ selected: chosen === 'not-useful' }}
                      hitSlop={8}
                      onPress={() => rate(item.id, 'not-useful')}
                      style={[styles.rate, chosen === 'not-useful' && styles.rateOn]}
                    >
                      <Text style={[styles.rateText, chosen === 'not-useful' && styles.rateTextOn]}>
                        not useful
                      </Text>
                    </Pressable>
                  </View>
                ) : (
                  <View style={styles.headerSpacer} />
                )}

                <View style={styles.trailingActions}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Remind me later"
                    accessibilityState={{ selected: chosen === 'snoozed' }}
                    hitSlop={8}
                    onPress={() => rate(item.id, 'snoozed')}
                    style={[styles.rate, chosen === 'snoozed' && styles.rateOn]}
                  >
                    <Text style={[styles.rateText, chosen === 'snoozed' && styles.rateTextOn]}>
                      remind me later
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Dismiss"
                    hitSlop={8}
                    onPress={() => dismiss(item.id)}
                    style={styles.dismiss}
                  >
                    <Text style={styles.dismissText}>dismiss</Text>
                  </Pressable>
                </View>
              </View>
            </View>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.bg },
  center: { alignItems: 'center', justifyContent: 'center' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 64,
    paddingBottom: theme.spacing.md,
    paddingHorizontal: theme.spacing.lg,
  },
  back: { color: theme.colors.inkMuted, fontSize: 16 },
  title: { color: theme.colors.ink, fontSize: 18, letterSpacing: 1, fontWeight: '600' },
  headerSpacer: { width: 48 },
  error: {
    color: theme.colors.danger,
    textAlign: 'center',
    paddingHorizontal: theme.spacing.lg,
    paddingBottom: theme.spacing.sm,
    fontSize: 13,
  },
  listContent: { padding: theme.spacing.lg, gap: theme.spacing.md },
  emptyWrap: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: theme.spacing.xl },
  empty: {
    color: theme.colors.inkMuted,
    textAlign: 'center',
    fontSize: 15,
    lineHeight: 22,
  },
  card: {
    backgroundColor: theme.colors.surface,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radius.md,
    padding: theme.spacing.md,
    gap: theme.spacing.sm,
  },
  cardHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  chip: {
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radius.pill,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  chipText: { color: theme.colors.inkMuted, fontSize: 11, letterSpacing: 1 },
  time: { color: theme.colors.inkMuted, fontSize: 12 },
  cardTitle: { color: theme.colors.ink, fontSize: 16, fontWeight: '600' },
  cardBody: { color: theme.colors.ink, fontSize: 15, lineHeight: 21, opacity: 0.85 },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: theme.spacing.xs,
    gap: theme.spacing.sm,
  },
  ratingRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing.xs, flexShrink: 1 },
  trailingActions: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing.xs },
  rate: {
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radius.pill,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  rateOn: { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
  rateText: { color: theme.colors.inkMuted, fontSize: 12, letterSpacing: 0.3 },
  rateTextOn: { color: theme.colors.onAccent, fontWeight: '600' },
  dismiss: { paddingHorizontal: 12, paddingVertical: 6 },
  dismissText: { color: theme.colors.inkMuted, fontSize: 13, letterSpacing: 0.4 },
});
