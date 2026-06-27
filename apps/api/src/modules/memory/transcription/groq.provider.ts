import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { TranscriptionProvider } from './provider.js';

const GROQ_STT_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';

/**
 * Groq Whisper-large-v3 transcription (default real provider). Uses Groq's
 * OpenAI-compatible audio endpoint via global `fetch` + `FormData` — no SDK
 * dependency. Key from `env.GROQ_API_KEY`. Selected by the factory only when a
 * key is present; absent → fake fallback.
 */
export class GroqTranscriptionProvider implements TranscriptionProvider {
  constructor(private readonly apiKey: string) {}

  async transcribe(audioPath: string): Promise<string> {
    const form = new FormData();
    form.append(
      'file',
      new Blob([await readFile(audioPath)]),
      basename(audioPath),
    );
    form.append('model', 'whisper-large-v3');

    const res = await fetch(GROQ_STT_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body: form,
    });

    if (!res.ok) {
      throw new Error(`Groq STT ${res.status}: ${await res.text()}`);
    }

    const json = (await res.json()) as { text: string };
    return json.text;
  }
}
