import { describe, expect, it } from 'vitest';
import type { MemoryType } from '@thebrain/types';
import { FakeLlmProvider } from './fake.provider.js';
import { parseClassifyResponse } from './provider.js';

/**
 * Locks the deterministic fake type-classifier (#96, §11.7) that the encode
 * pipeline + integration test rely on, plus the defensive parser the real
 * providers use. These are the RED fixtures from the issue's AC1: a fact →
 * semantic, an event → episodic, a future intention → prospective. Hermetic:
 * every assertion runs through the FAKE provider, so CI never hits the network.
 */

const fake = new FakeLlmProvider();

const typeOf = async (text: string): Promise<MemoryType> => (await fake.classifyType(text)).type;

describe('FakeLlmProvider.classifyType (AC1 fixtures)', () => {
  it('a fact → semantic', async () => {
    expect(await typeOf('Priya is allergic to peanuts')).toBe('semantic');
  });

  it('an event → episodic', async () => {
    expect(await typeOf('met Priya at the cafe')).toBe('episodic');
  });

  it('a future intention → prospective', async () => {
    expect(await typeOf('I need to call the dentist tomorrow')).toBe('prospective');
    expect(await typeOf('remember to email Sam on Monday')).toBe('prospective');
  });

  it('an affective trace → emotional', async () => {
    expect(await typeOf('felt anxious before the demo')).toBe('emotional');
  });

  it('a how-to → procedural', async () => {
    expect(await typeOf('the deploy runbook: build, test, ship')).toBe('procedural');
  });

  it('a signal-less note defaults to episodic', async () => {
    expect(await typeOf('blue')).toBe('episodic');
  });

  it('always returns a full per-type confidence map', async () => {
    const { confidence } = await fake.classifyType('Priya is allergic to peanuts');
    expect(Object.keys(confidence).sort()).toEqual(
      ['emotional', 'episodic', 'procedural', 'prospective', 'semantic'],
    );
    for (const v of Object.values(confidence)) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
    // The chosen type carries the strongest signal.
    expect(confidence.semantic).toBeGreaterThan(confidence.episodic);
  });
});

describe('parseClassifyResponse (defensive)', () => {
  it('parses a strict JSON reply', () => {
    const out = parseClassifyResponse(
      '{"type":"prospective","confidence":{"episodic":0.1,"semantic":0,"prospective":0.9,"emotional":0,"procedural":0}}',
    );
    expect(out.type).toBe('prospective');
    expect(out.confidence.prospective).toBe(0.9);
  });

  it('tolerates surrounding prose/fences', () => {
    const out = parseClassifyResponse('Here you go:\n```json\n{"type":"semantic"}\n```');
    expect(out.type).toBe('semantic');
  });

  it('clamps out-of-range confidences to [0,1]', () => {
    const out = parseClassifyResponse('{"type":"semantic","confidence":{"semantic":5,"episodic":-3}}');
    expect(out.confidence.semantic).toBe(1);
    expect(out.confidence.episodic).toBe(0);
  });

  it('degrades an unknown type to episodic', () => {
    expect(parseClassifyResponse('{"type":"nonsense"}').type).toBe('episodic');
  });

  it('degrades garbage to episodic with a zeroed map', () => {
    const out = parseClassifyResponse('¯\\_(ツ)_/¯');
    expect(out.type).toBe('episodic');
    expect(Object.values(out.confidence).every((v) => v === 0)).toBe(true);
  });
});
