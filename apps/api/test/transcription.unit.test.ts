import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { FakeTranscriptionProvider } from '../src/modules/memory/transcription/fake.provider.js';
import { GroqTranscriptionProvider } from '../src/modules/memory/transcription/groq.provider.js';

describe('FakeTranscriptionProvider', () => {
  it('returns a deterministic transcript based on the filename', async () => {
    const p = new FakeTranscriptionProvider();
    const result = await p.transcribe('/tmp/test-audio.webm');
    expect(result).toBe('[fake transcript of test-audio.webm]');
  });

  it('uses only the basename, not the full path', async () => {
    const p = new FakeTranscriptionProvider();
    const result = await p.transcribe('/some/deeply/nested/dir/my-voice-note.mp3');
    expect(result).toBe('[fake transcript of my-voice-note.mp3]');
  });

  it('is deterministic — same path always yields the same result', async () => {
    const p = new FakeTranscriptionProvider();
    const path = '/tmp/audio-abc123.ogg';
    const r1 = await p.transcribe(path);
    const r2 = await p.transcribe(path);
    expect(r1).toBe(r2);
  });
});

describe('GroqTranscriptionProvider — error path', () => {
  it('throws a descriptive error when the Groq API returns a non-OK status', async () => {
    // Write a tiny real file so readFile succeeds.
    const dir = await mkdtemp(join(tmpdir(), 'tbrain-test-'));
    const audioPath = join(dir, 'fake.webm');
    await writeFile(audioPath, Buffer.from('fake audio data'));

    // Stub global fetch to simulate a Groq API 401.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => 'invalid api key',
    } as unknown as Response);

    try {
      const provider = new GroqTranscriptionProvider('fake-key');
      await expect(provider.transcribe(audioPath)).rejects.toThrow('Groq STT 401');
    } finally {
      globalThis.fetch = originalFetch;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
