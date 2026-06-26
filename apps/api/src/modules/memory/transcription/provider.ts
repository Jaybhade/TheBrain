/**
 * Transcription provider seam (#6). The voice-capture pipeline uploads an audio
 * blob, then hands the saved path off to the active provider. Providers are tiny
 * and dependency-free (global `fetch` + Node `fs`); the factory picks a real
 * provider when an API key is present, else a deterministic fake so dev/CI/tests
 * run offline and reproducibly.
 */
export interface TranscriptionProvider {
  /** Transcribe an audio file at the given filesystem path. */
  transcribe(audioPath: string): Promise<string>;
}
