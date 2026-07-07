import { describe, expect, it } from 'vitest';
import { CAPTURE_SOFT_LIMIT, captureValidity } from './capture.js';

/** Unit tests for the capture form's pure validation (#61). */

describe('captureValidity', () => {
  it('cannot submit empty or whitespace-only text', () => {
    expect(captureValidity('').canSubmit).toBe(false);
    expect(captureValidity('   \n\t ').canSubmit).toBe(false);
  });

  it('can submit once there is non-whitespace content', () => {
    expect(captureValidity('hello').canSubmit).toBe(true);
    expect(captureValidity('  padded  ').canSubmit).toBe(true);
  });

  it('flags the soft limit at the threshold, not before', () => {
    expect(captureValidity('a'.repeat(CAPTURE_SOFT_LIMIT - 1)).overSoftLimit).toBe(false);
    expect(captureValidity('a'.repeat(CAPTURE_SOFT_LIMIT)).overSoftLimit).toBe(true);
    expect(captureValidity('a'.repeat(CAPTURE_SOFT_LIMIT + 100)).overSoftLimit).toBe(true);
  });

  it('reports the raw length (soft limit is on what gets sent)', () => {
    expect(captureValidity('abc').length).toBe(3);
  });
});
