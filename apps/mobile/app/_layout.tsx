import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';

export default function RootLayout() {
  return (
    <>
      <StatusBar style="light" />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: '#080b0f' },
          headerTintColor: '#e9f0f6',
          contentStyle: { backgroundColor: '#080b0f' },
        }}
      />
    </>
  );
}
