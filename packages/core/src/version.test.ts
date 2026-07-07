import { describe, expect, it } from 'vitest';
import { compareSemVer, decideVersionGate, isBelow, isSemVer, parseSemVer } from './version.js';

describe('parseSemVer', () => {
  it('parses a well-formed major.minor.patch', () => {
    expect(parseSemVer('1.2.3')).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseSemVer('0.0.0')).toEqual({ major: 0, minor: 0, patch: 0 });
    expect(parseSemVer('10.20.30')).toEqual({ major: 10, minor: 20, patch: 30 });
  });

  it('trims surrounding whitespace', () => {
    expect(parseSemVer('  1.0.0  ')).toEqual({ major: 1, minor: 0, patch: 0 });
  });

  it('rejects anything that is not exactly three integer segments', () => {
    for (const bad of ['1.2', '1.2.3.4', '1.2.x', 'v1.2.3', '1.2.-3', '', 'abc', '1..3', '1.2.3-beta']) {
      expect(parseSemVer(bad)).toBeNull();
    }
  });
});

describe('isSemVer', () => {
  it('is true for valid triples and false otherwise', () => {
    expect(isSemVer('2.0.1')).toBe(true);
    expect(isSemVer('2.0')).toBe(false);
    expect(isSemVer('not-a-version')).toBe(false);
  });
});

describe('compareSemVer', () => {
  it('orders by major, then minor, then patch', () => {
    const p = parseSemVer.bind(null);
    expect(compareSemVer(p('1.0.0')!, p('2.0.0')!)).toBeLessThan(0);
    expect(compareSemVer(p('1.2.0')!, p('1.1.9')!)).toBeGreaterThan(0);
    expect(compareSemVer(p('1.1.1')!, p('1.1.2')!)).toBeLessThan(0);
    expect(compareSemVer(p('3.4.5')!, p('3.4.5')!)).toBe(0);
  });
});

describe('isBelow', () => {
  it('is true when current is strictly below the floor', () => {
    expect(isBelow('1.0.0', '1.0.1')).toBe(true);
    expect(isBelow('1.9.9', '2.0.0')).toBe(true);
    expect(isBelow('0.5.0', '1.0.0')).toBe(true);
  });

  it('is false at or above the floor', () => {
    expect(isBelow('1.0.1', '1.0.1')).toBe(false); // equal → at floor, allowed
    expect(isBelow('2.0.0', '1.0.0')).toBe(false);
    expect(isBelow('1.0.2', '1.0.1')).toBe(false);
  });

  it('FAILS OPEN: an unparseable current or floor is never "below" (never blocks)', () => {
    expect(isBelow('garbage', '1.0.0')).toBe(false);
    expect(isBelow('1.0.0', 'garbage')).toBe(false);
    expect(isBelow('', '')).toBe(false);
  });
});

describe('decideVersionGate', () => {
  it('blocks when the running version is below the minimum', () => {
    expect(decideVersionGate('1.0.0', '1.2.0', '1.5.0')).toBe('blocked');
    expect(decideVersionGate('0.9.9', '1.0.0', '1.0.0')).toBe('blocked');
  });

  it('nudges when at/above min but below recommended', () => {
    expect(decideVersionGate('1.3.0', '1.2.0', '1.5.0')).toBe('nudge');
    // exactly at min → not blocked, but below recommended → nudge
    expect(decideVersionGate('1.2.0', '1.2.0', '1.5.0')).toBe('nudge');
  });

  it('is ok at or above the recommended version', () => {
    expect(decideVersionGate('1.5.0', '1.2.0', '1.5.0')).toBe('ok');
    expect(decideVersionGate('2.0.0', '1.2.0', '1.5.0')).toBe('ok');
  });

  it('FAILS OPEN: a null running version is never blocked', () => {
    expect(decideVersionGate(null, '9.9.9', '9.9.9')).toBe('ok');
  });

  it('when min and recommended are equal, only below → blocked, at → ok (no nudge band)', () => {
    expect(decideVersionGate('0.9.0', '1.0.0', '1.0.0')).toBe('blocked');
    expect(decideVersionGate('1.0.0', '1.0.0', '1.0.0')).toBe('ok');
  });
});
