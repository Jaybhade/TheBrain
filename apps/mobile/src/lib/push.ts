import { Platform } from 'react-native';
import Constants from 'expo-constants';
import { api } from './api';

/**
 * Device push registration (#9). After login we request notification permission,
 * fetch the Expo push token, and register it with the backend so the reminders
 * worker can deliver a push when a reminder fires.
 *
 * This needs a real device + a configured Expo project to fully exercise (the
 * simulator/web returns no token), so it is best-effort: any failure is
 * swallowed so it never blocks the logged-in experience. Device-verified later.
 *
 * `expo-notifications` is imported LAZILY (inside the guard), NOT at module top.
 * In Expo Go (SDK 53+) its remote-push functionality was removed and, on Android,
 * the module throws at init — a static top-level import here would crash the whole
 * app at LAUNCH, since this module is pulled in by AuthContext at the app root
 * (on iOS Expo Go it is only a warning, so the platforms diverged). Deferring the
 * import behind the try/catch keeps the app booting everywhere; push simply no-ops
 * where it isn't supported. Real delivery still needs a dev/production build.
 */
export async function registerForPushNotifications(): Promise<string | null> {
  try {
    // Web has no native push token in this flow; skip cleanly.
    if (Platform.OS === 'web') return null;

    // Expo Go (SDK 53+) removed remote-push from `expo-notifications`; importing or
    // using it there throws — on Android it crashes the app at launch. Skip push
    // ENTIRELY in Expo Go so the module is never even imported. `executionEnvironment`
    // is `storeClient` in Expo Go and `standalone`/`bare` in a dev/production build,
    // where push works. Reminders are still created server-side; they just won't
    // deliver to an Expo Go client.
    if (Constants.executionEnvironment === 'storeClient') return null;

    const Notifications = await import('expo-notifications');
    const settings = await Notifications.getPermissionsAsync();
    let granted = settings.granted;
    if (!granted) {
      const req = await Notifications.requestPermissionsAsync();
      granted = req.granted;
    }
    if (!granted) return null;

    // The EAS projectId is required to mint an Expo push token.
    const projectId =
      Constants.expoConfig?.extra?.eas?.projectId ??
      (Constants as { easConfig?: { projectId?: string } }).easConfig?.projectId;

    const { data: token } = await Notifications.getExpoPushTokenAsync(
      projectId ? { projectId } : undefined,
    );
    if (!token) return null;

    await api.registerPushToken({ token, platform: Platform.OS });
    return token;
  } catch {
    // Best-effort: no device / no permission / no project — reminders still get
    // created server-side, they just won't deliver to this device.
    return null;
  }
}
