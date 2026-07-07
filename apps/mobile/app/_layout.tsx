import { useEffect } from 'react';
import { View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { Stack, useRouter, useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { AuthProvider, useAuth } from '../src/auth/AuthContext';
import { registerNotificationTapHandler } from '../src/lib/push';
import { useVersionGate } from '../src/lib/version-gate';
import { UpdateRequiredScreen } from '../src/components/UpdateRequiredScreen';
import { UpdateNudgeBanner } from '../src/components/UpdateNudgeBanner';
import { theme } from '../src/theme';

/**
 * Routes between the two screens based on auth: logged-in users land on the
 * capture screen, everyone else on login. We never show nav chrome.
 */
function AuthGate() {
  const { ready, isAuthenticated } = useAuth();
  const segments = useSegments();
  const router = useRouter();

  useEffect(() => {
    if (!ready) return;
    const onLogin = segments[0] === 'login';
    if (!isAuthenticated && !onLogin) {
      router.replace('/login');
    } else if (isAuthenticated && onLogin) {
      router.replace('/');
    }
  }, [ready, isAuthenticated, segments, router]);

  // Deep-link a tapped push to the inform feed (#258) once authenticated.
  // Best-effort + a no-op in Expo Go — device-verified in a dev/prod build.
  useEffect(() => {
    if (!isAuthenticated) return;
    let dispose: (() => void) | undefined;
    void registerNotificationTapHandler(() => router.push('/feed')).then((off) => {
      dispose = off;
    });
    return () => dispose?.();
  }, [isAuthenticated, router]);

  return (
    <Stack
      screenOptions={{
        headerShown: false,
        contentStyle: { backgroundColor: theme.colors.bg },
        animation: 'fade',
      }}
    />
  );
}

/**
 * The version gate (#263) wraps the whole app. A HARD block replaces everything —
 * including login — because a client below the minimum cannot proceed. A SOFT nudge
 * renders a dismissible banner ABOVE the normal app. The gate FAILS OPEN: on a config
 * outage `state` stays 'ok' and the app renders normally (ui-spec M2).
 */
function VersionGatedApp() {
  const { state, dismissNudge } = useVersionGate();

  if (state === 'blocked') {
    return <UpdateRequiredScreen />;
  }

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.bg }}>
      {state === 'nudge' && <UpdateNudgeBanner onDismiss={dismissNudge} />}
      <AuthGate />
    </View>
  );
}

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: theme.colors.bg }}>
      <StatusBar style="light" />
      <AuthProvider>
        <VersionGatedApp />
      </AuthProvider>
    </GestureHandlerRootView>
  );
}
