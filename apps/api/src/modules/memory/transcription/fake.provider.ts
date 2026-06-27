import { basename } from 'node:path';
import type { TranscriptionProvider } from './provider.js';

/**
 * A deterministic, network-free transcription provider. The SAME path always
 * yields the SAME string (filename-based), so tests/CI are reproducible and
 * dev works offline. NOT real speech-to-text — it only echos the filename so
 * the encode pipeline has a stable text value. Used whenever no API key is set
 * (or TRANSCRIPTION_PROVIDER=fake).
 */
export class FakeTranscriptionProvider implements TranscriptionProvider {
  async transcribe(audioPath: string): Promise<string> {
    return `[fake transcript of ${basename(audioPath)}]`;
  }
}
