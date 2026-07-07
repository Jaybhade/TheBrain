/**
 * Pure client-side validation for the admin capture form (#61). Kept framework-
 * free so it is unit-testable without React: the page derives its button-enabled
 * state and soft-limit warning from {@link captureValidity}.
 */

/**
 * Soft character limit (#61). A warning — never a hard block — shown as the text
 * approaches/exceeds it. The capture API accepts any non-empty text (its Zod
 * schema has no max), so this is a UX guardrail against accidental wall-of-text
 * pastes, not a validation error.
 */
export const CAPTURE_SOFT_LIMIT = 5000;

export interface CaptureValidity {
  /** Trimmed length of the input. */
  length: number;
  /** True once there is non-whitespace content — the button's enable condition. */
  canSubmit: boolean;
  /** True when the (untrimmed) input is at/over the soft limit — show the warning. */
  overSoftLimit: boolean;
}

/**
 * Derive the capture form's validity from the raw textarea value. `canSubmit`
 * gates the button on non-empty (trimmed) text; `overSoftLimit` drives the
 * non-blocking character warning. The soft limit is measured on the RAW length
 * (what the user will send), while emptiness is measured trimmed (whitespace is
 * not content).
 */
export function captureValidity(text: string): CaptureValidity {
  const trimmedLength = text.trim().length;
  return {
    length: text.length,
    canSubmit: trimmedLength > 0,
    overSoftLimit: text.length >= CAPTURE_SOFT_LIMIT,
  };
}
