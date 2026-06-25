import { z } from 'zod';
import { isoDateTime, uuid } from './common.js';
import { tierSchema } from './heat.js';

/**
 * The memory object — MNEMO's central record (deep-dive § 11).
 * Small fields, huge influence: a few columns decide tier, ranking and recall.
 */

/** Memory classification, drawn from the cognitive model. */
export const MEMORY_TYPES = [
  'episodic', // a specific event ("met Priya at the cafe")
  'semantic', // a fact / belief ("Priya is allergic to peanuts")
  'prospective', // an intention / future action ("call the dentist Friday")
  'procedural', // a how-to ("the deploy runbook")
] as const;
export const memoryTypeSchema = z.enum(MEMORY_TYPES);
export type MemoryType = z.infer<typeof memoryTypeSchema>;

/** How a memory entered the system (the capture verb). */
export const CAPTURE_SOURCES = ['voice', 'text', 'import', 'derived'] as const;
export const captureSourceSchema = z.enum(CAPTURE_SOURCES);
export type CaptureSource = z.infer<typeof captureSourceSchema>;

/** Lifecycle of a memory as it moves through the encode pipeline. */
export const MEMORY_STATUSES = ['captured', 'encoding', 'active', 'archived', 'forgotten'] as const;
export const memoryStatusSchema = z.enum(MEMORY_STATUSES);
export type MemoryStatus = z.infer<typeof memoryStatusSchema>;

/** A typed link between two memories in the knowledge graph. */
export const memoryLinkSchema = z.object({
  toId: uuid,
  relation: z.string(), // e.g. "about", "caused-by", "follows"
  weight: z.number().min(0).max(1).default(0.5),
});
export type MemoryLink = z.infer<typeof memoryLinkSchema>;

/** The canonical memory object, shared across every surface. */
export const memorySchema = z.object({
  id: uuid,
  userId: uuid,
  type: memoryTypeSchema,
  status: memoryStatusSchema,
  source: captureSourceSchema,

  /** Raw text as captured. */
  rawText: z.string(),
  /** Re-transcribed / cleaned text used for embedding & display. */
  text: z.string(),

  /** Heat in [0, 1] and the tier it currently buckets into. */
  heat: z.number().min(0).max(1),
  tier: tierSchema,
  salience: z.number().min(0).max(1),
  accessCount: z.number().int().nonnegative(),

  entities: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  links: z.array(memoryLinkSchema).default([]),

  /** Optional time-to-live for prospective / decaying memories. */
  expiresAt: isoDateTime.nullable().default(null),

  /** Recall is a lossy write: each touch can bump the version. */
  version: z.number().int().nonnegative().default(1),

  createdAt: isoDateTime,
  updatedAt: isoDateTime,
  lastAccessedAt: isoDateTime.nullable().default(null),
});
export type Memory = z.infer<typeof memorySchema>;

/** The subset returned in list/recall results (no heavy fields). */
export const memorySummarySchema = memorySchema.pick({
  id: true,
  type: true,
  tier: true,
  heat: true,
  text: true,
  tags: true,
  createdAt: true,
});
export type MemorySummary = z.infer<typeof memorySummarySchema>;
