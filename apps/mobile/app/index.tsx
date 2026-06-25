import { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { Stack } from 'expo-router';
import type { CaptureSource } from '@thebrain/types';

export default function CaptureScreen() {
  const [thought, setThought] = useState('');
  const source: CaptureSource = 'text';

  return (
    <View style={styles.container}>
      <Stack.Screen options={{ title: 'TheBrain' }} />
      <Text style={styles.eyebrow}>MNEMO://CAPTURE</Text>
      <Text style={styles.title}>Drop a thought</Text>
      <Text style={styles.sub}>
        Say it or type it. Acknowledged instantly; encoded, tiered and linked afterwards.
      </Text>

      <TextInput
        style={styles.input}
        placeholder="What's on your mind?"
        placeholderTextColor="#5f6e7b"
        value={thought}
        onChangeText={setThought}
        multiline
      />

      <Pressable
        style={[styles.button, !thought.trim() && styles.buttonDisabled]}
        disabled={!thought.trim()}
        onPress={() => setThought('')}
      >
        <Text style={styles.buttonText}>Capture ({source})</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#080b0f', padding: 24, gap: 12 },
  eyebrow: { color: '#ff6a3d', letterSpacing: 3, fontSize: 11, marginTop: 24 },
  title: { color: '#e9f0f6', fontSize: 34, fontWeight: '800' },
  sub: { color: '#8595a3', fontSize: 15, marginBottom: 12 },
  input: {
    backgroundColor: '#10171f',
    borderColor: 'rgba(180,210,235,0.16)',
    borderWidth: 1,
    borderRadius: 12,
    color: '#e9f0f6',
    padding: 16,
    minHeight: 120,
    fontSize: 16,
    textAlignVertical: 'top',
  },
  button: { backgroundColor: '#ff6a3d', borderRadius: 12, padding: 16, alignItems: 'center' },
  buttonDisabled: { opacity: 0.4 },
  buttonText: { color: '#080b0f', fontWeight: '700', fontSize: 16 },
});
