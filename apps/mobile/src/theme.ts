/**
 * The whole visual language in one place: a near-black field, white ink,
 * one restrained accent. No nav chrome, no second palette. The capture
 * screen lives or dies on restraint — keep it monochrome.
 */
export const theme = {
  colors: {
    /** Near-black field — the canvas everything sits on. */
    bg: '#0a0a0a',
    /** Slightly raised surface for inputs / cards. */
    surface: '#161616',
    /** Hairline borders on the dark field. */
    border: 'rgba(255,255,255,0.12)',
    /** Primary white ink. */
    ink: '#f5f5f5',
    /** Muted ink for hints / placeholders. */
    inkMuted: '#7a7a7a',
    /** The single restrained accent — used sparingly (recording pulse, ACK). */
    accent: '#e8e8e8',
    /** Inverse ink for text on the accent / mic. */
    onAccent: '#0a0a0a',
    /** Failure tone — kept desaturated to stay in the monochrome world. */
    danger: '#d96459',
  },
  radius: {
    md: 14,
    pill: 999,
  },
  spacing: {
    xs: 8,
    sm: 12,
    md: 16,
    lg: 24,
    xl: 32,
  },
} as const;

export type Theme = typeof theme;
