import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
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
 */
export async function registerForPushNotifications(): Promise<string | null> {
  try {
    // Web has no native push token in this flow; skip cleanly.
    if (Platform.OS === 'web') return null;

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
