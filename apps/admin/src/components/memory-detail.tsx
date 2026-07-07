'use client';

/**
 * Memory detail slide-over (#53).
 *
 * A right-side overlay panel that renders one memory's full record. It is a
 * slide-over, NOT a route, so the underlying list stays mounted and the user
 * returns to the same scroll position on close (criterion: list never remounts).
 *
 * The clicked row already carries a full `Memory`, so the primary view needs no
 * fetch. Drilling into a linked memory (which may not be on the loaded page)
 * fetches by id via `getMemory` and swaps the panel content in place, with a
 * "← Back" affordance to pop the navigation stack. A 404 on a linked memory
 * (e.g. tombstoned or not owned) renders a small inline note rather than an
 * error banner.
 *
 * Out of scope (#53): editing text, manual heat adjustment, any heat timeline —
 * `heat` is a single current value, shown numerically + via the HeatBar.
 *
 * No jsdom in admin; this render is verified by `pnpm type-check` + `pnpm build`.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { EncodeState, Memory, MemoryLink } from '@thebrain/types';
import { api } from '@/lib/api';
import { ErrorBanner } from '@/components/error-banner';
import { toUserMessage } from '@/lib/errors';

/** Tier → accent colour, matching the list table's convention. */
function tierColor(tier: string): string {
  switch (tier) {
    case 'hot':
      return 'var(--accent)';
    case 'warm':
      return 'var(--live)';
    default:
      return 'var(--muted)';
  }
}

/** Same heat bar as the list, reused for visual consistency. */
function HeatBar({ heat }: { heat: number }) {
  return (
    <div
      style={{
        width: 120,
        height: 6,
        background: 'rgba(255,255,255,0.1)',
        borderRadius: 3,
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          width: `${(heat * 100).toFixed(0)}%`,
          height: '100%',
          background: heat > 0.6 ? 'var(--accent)' : heat > 0.3 ? 'var(--live)' : 'var(--muted)',
          borderRadius: 3,
        }}
      />
    </div>
  );
}

/** encodeState → badge colour. pending = muted, encoding = live, encoded = accent. */
function encodeStateColor(state: EncodeState): string {
  switch (state) {
    case 'encoded':
      return 'var(--accent)';
    case 'encoding':
      return 'var(--live)';
    default:
      return 'var(--muted)';
  }
}

/** A short, human date-time for created / last-accessed. */
function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

const labelStyle: React.CSSProperties = {
  color: 'var(--muted)',
  fontSize: 11,
  letterSpacing: '.08em',
  textTransform: 'uppercase',
  marginBottom: 4,
};

const valueStyle: React.CSSProperties = {
  color: 'var(--ink)',
  fontSize: 14,
};

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div style={labelStyle}>{label}</div>
      <div style={valueStyle}>{children}</div>
    </div>
  );
}

function ChipRow({ items }: { items: string[] }) {
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      {items.map((item) => (
        <span
          key={item}
          style={{
            padding: '3px 10px',
            borderRadius: 999,
            fontSize: 12,
            background: 'rgba(255,255,255,0.06)',
            border: '1px solid rgba(255,255,255,0.12)',
            color: 'var(--ink)',
          }}
        >
          {item}
        </span>
      ))}
    </div>
  );
}

/**
 * Provenance (#65): a memory's trust + version trail — where it came from and
 * how its summary has been rewritten over time. `provenance.origin` is always
 * present; `provenance.history` is a (possibly empty) list of lossy-rewrite
 * entries `{ v, cause, at, summary }`. Pure display — no fetch, no state; the
 * clicked row already carries the full `Memory` (§ 11).
 */
function ProvenanceSection({ memory }: { memory: Memory }) {
  const { origin, history } = memory.provenance;
  // Newest first, so the most recent rewrite reads at the top of the trail.
  const trail = [...history].sort((a, b) => b.v - a.v);
  return (
    <div>
      <div style={labelStyle}>Provenance</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))',
            gap: 16,
          }}
        >
          <Field label="Origin">{origin.source}</Field>
          <Field label="Captured">{formatDateTime(origin.at)}</Field>
          {origin.device && <Field label="Device">{origin.device}</Field>}
          <Field label="Version">v{memory.version}</Field>
        </div>

        {trail.length === 0 ? (
          <p style={{ color: 'var(--muted)', fontSize: 13, margin: 0 }}>No edits yet.</p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {trail.map((entry) => (
              <div
                key={entry.v}
                style={{
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: '1px solid rgba(255,255,255,0.12)',
                  background: 'rgba(255,255,255,0.03)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ color: 'var(--accent)', fontSize: 12, fontWeight: 600 }}>
                    v{entry.v}
                  </span>
                  <span style={{ color: 'var(--muted)', fontSize: 12 }}>{entry.cause}</span>
                  <span style={{ color: 'var(--muted)', fontSize: 12, marginLeft: 'auto' }}>
                    {formatDateTime(entry.at)}
                  </span>
                </div>
                {entry.summary && (
                  <p
                    style={{
                      color: 'var(--ink)',
                      fontSize: 13,
                      lineHeight: 1.5,
                      margin: '6px 0 0',
                      whiteSpace: 'pre-wrap',
                    }}
                  >
                    {entry.summary}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** One linked-memory card; clicking drills into it (fetched by the parent). */
function LinkCard({ link, onOpen }: { link: MemoryLink; onOpen: (id: string) => void }) {
  return (
    <button
      type="button"
      onClick={() => onOpen(link.toId)}
      style={{
        display: 'block',
        width: '100%',
        textAlign: 'left',
        padding: '10px 12px',
        borderRadius: 8,
        border: '1px solid rgba(255,255,255,0.12)',
        background: 'rgba(255,255,255,0.03)',
        color: 'var(--ink)',
        cursor: 'pointer',
      }}
    >
      <span style={{ color: 'var(--accent)', fontSize: 12, fontWeight: 600 }}>{link.relation}</span>
      <span style={{ color: 'var(--muted)', fontSize: 12, marginLeft: 8 }}>
        weight {link.weight.toFixed(2)}
      </span>
      <div
        style={{
          color: 'var(--muted)',
          fontSize: 11,
          fontFamily: 'monospace',
          marginTop: 4,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {link.toId}
      </div>
    </button>
  );
}

function DetailBody({
  memory,
  onOpenLink,
}: {
  memory: Memory;
  onOpenLink: (id: string) => void;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {/* Encode-pipeline badge + tier. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <span
          style={{
            padding: '4px 10px',
            borderRadius: 999,
            fontSize: 11,
            fontWeight: 600,
            letterSpacing: '.06em',
            textTransform: 'uppercase',
            border: `1px solid ${encodeStateColor(memory.encodeState)}`,
            color: encodeStateColor(memory.encodeState),
          }}
        >
          {memory.encodeState}
        </span>
        <span
          style={{
            fontSize: 11,
            fontWeight: 600,
            letterSpacing: '.06em',
            color: tierColor(memory.tier),
            textTransform: 'uppercase',
          }}
        >
          {memory.tier}
        </span>
        {memory.isPrivate && (
          <span
            style={{
              padding: '4px 10px',
              borderRadius: 999,
              fontSize: 11,
              fontWeight: 600,
              letterSpacing: '.06em',
              textTransform: 'uppercase',
              border: '1px solid var(--live)',
              color: 'var(--live)',
            }}
          >
            Private
          </span>
        )}
      </div>

      {/* Full raw text. */}
      <Field label="Raw text">
        <p style={{ whiteSpace: 'pre-wrap', lineHeight: 1.5, margin: 0 }}>{memory.rawText}</p>
      </Field>

      {memory.summary && (
        <Field label="Summary">
          <p style={{ whiteSpace: 'pre-wrap', lineHeight: 1.5, margin: 0 }}>{memory.summary}</p>
        </Field>
      )}

      {/* Scalar facts grid. */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))',
          gap: 16,
        }}
      >
        <Field label="Type">{memory.type}</Field>
        <Field label="Source">{memory.source}</Field>
        <Field label="Heat">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span>{memory.heat.toFixed(3)}</span>
            <HeatBar heat={memory.heat} />
          </div>
        </Field>
        <Field label="Salience">{memory.salience.toFixed(2)}</Field>
        <Field label="Confidence">{memory.confidence.toFixed(2)}</Field>
        <Field label="Access count">{memory.accessCount}</Field>
        <Field label="Created">{formatDateTime(memory.createdAt)}</Field>
        <Field label="Last accessed">{formatDateTime(memory.lastAccessedAt)}</Field>
      </div>

      {memory.tags.length > 0 && (
        <Field label="Tags">
          <ChipRow items={memory.tags} />
        </Field>
      )}

      {memory.entities.length > 0 && (
        <Field label="Entities">
          {/* Entities are now structured `{ key, text, role, resolved }` (#98); */}
          {/* show the surface form with its role, e.g. "Priya (person)". */}
          <ChipRow items={memory.entities.map((e) => `${e.text} (${e.role})`)} />
        </Field>
      )}

      <ProvenanceSection memory={memory} />

      {memory.links.length > 0 && (
        <div>
          <div style={labelStyle}>Linked memories</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {memory.links.map((link) => (
              <LinkCard key={link.toId} link={link} onOpen={onOpenLink} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Retention window shown in the delete-confirm copy (#208). Mirrors the API's
 * PURGE_RETENTION_DAYS (default 30); set NEXT_PUBLIC_RETENTION_DAYS to match a
 * non-default server config so the copy never states a hardcoded lie.
 */
const RETENTION_DAYS = Number(process.env.NEXT_PUBLIC_RETENTION_DAYS) || 30;

export function MemoryDetail({
  memory,
  token,
  onClose,
  onDeleted,
}: {
  /** The clicked row's full memory, or null when the slide-over is closed. */
  memory: Memory | null;
  token: string;
  onClose: () => void;
  /** Called after a successful soft-delete so the parent drops the row + closes. */
  onDeleted: (id: string) => void;
}) {
  // Navigation stack of fetched-by-id memories layered over the initial one.
  // The top of the stack (or `memory` when empty) is what's shown.
  const [stack, setStack] = useState<Memory[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // True when a linked memory came back 404 (not owned / tombstoned).
  const [notFound, setNotFound] = useState(false);
  // Guards a stale fetch from clobbering a newer navigation.
  const fetchSeq = useRef(0);

  // NOTE: drill-in state (stack/error/notFound) is reset by remounting — the
  // parent keys this component on the selected memory's id, so clicking a new
  // row gives a fresh instance. That avoids resetting state inside an effect.

  // Close on Escape — standard slide-over affordance.
  useEffect(() => {
    if (!memory) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [memory, onClose]);

  const openLink = useCallback(
    (id: string) => {
      const seq = ++fetchSeq.current;
      setError('');
      setNotFound(false);
      setLoading(true);
      api
        .getMemory(token, id)
        .then((next) => {
          if (seq !== fetchSeq.current) return; // superseded by a newer click
          setStack((prev) => [...prev, next]);
        })
        .catch((err) => {
          if (seq !== fetchSeq.current) return;
          // The owner-scoped endpoint 404s for unknown/not-owned ids; show a
          // small inline note rather than the generic error banner.
          if (err instanceof Error && err.message === 'Memory not found') {
            setNotFound(true);
          } else {
            setError(toUserMessage(err));
          }
        })
        .finally(() => {
          if (seq === fetchSeq.current) setLoading(false);
        });
    },
    [token],
  );

  const back = useCallback(() => {
    setStack((prev) => prev.slice(0, -1));
    setError('');
    setNotFound(false);
  }, []);

  // Two-step delete (#208): a first click arms `confirming`; confirm calls the
  // owner-scoped soft-delete, then the parent drops the row + closes.
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  const confirmDelete = useCallback(
    async (id: string) => {
      setDeleting(true);
      setDeleteError('');
      try {
        await api.deleteMemory(token, id);
        onDeleted(id); // parent removes the row (no refetch) + closes the slide-over
      } catch (err) {
        setDeleteError(toUserMessage(err));
        setDeleting(false);
      }
    },
    [token, onDeleted],
  );

  if (!memory) return null;

  const current = stack.length > 0 ? stack[stack.length - 1]! : memory;
  const canGoBack = stack.length > 0;

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 50,
        display: 'flex',
        justifyContent: 'flex-end',
      }}
    >
      {/* Backdrop — clicking it closes the slide-over. */}
      <div
        onClick={onClose}
        aria-hidden="true"
        style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.5)' }}
      />

      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Memory detail"
        style={{
          position: 'relative',
          width: 'min(520px, 100%)',
          height: '100%',
          background: 'var(--panel)',
          borderLeft: '1px solid rgba(255,255,255,0.08)',
          overflowY: 'auto',
          padding: 24,
          boxShadow: '-8px 0 32px rgba(0,0,0,0.4)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 20,
          }}
        >
          {canGoBack ? (
            <button
              type="button"
              onClick={back}
              style={{
                background: 'transparent',
                border: 'none',
                color: 'var(--accent)',
                cursor: 'pointer',
                fontSize: 13,
                fontWeight: 600,
                padding: 0,
              }}
            >
              ← Back
            </button>
          ) : (
            <p style={{ color: 'var(--accent)', fontSize: 11, letterSpacing: '.2em', margin: 0 }}>
              MEMORY
            </p>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close detail"
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--muted)',
              cursor: 'pointer',
              fontSize: 22,
              lineHeight: 1,
              padding: 0,
            }}
          >
            ×
          </button>
        </div>

        {loading && (
          <p style={{ color: 'var(--muted)', fontSize: 13 }}>Loading linked memory…</p>
        )}

        {error && (
          <div style={{ marginBottom: 16 }}>
            <ErrorBanner message={error} onRetry={back} />
          </div>
        )}

        {notFound && (
          <p style={{ color: 'var(--muted)', fontSize: 13, marginBottom: 16 }}>
            Linked memory not found — it may have been removed.
          </p>
        )}

        {!loading && !error && <DetailBody memory={current} onOpenLink={openLink} />}

        {/* Danger zone (#208) — soft-delete the top-level memory (not a drilled-in
            link). Two-step confirm; honest copy about the retention window. */}
        {!loading && !error && !canGoBack && (
          <div
            style={{
              marginTop: 28,
              paddingTop: 16,
              borderTop: '1px solid rgba(255,255,255,0.08)',
            }}
          >
            {deleteError && (
              <div style={{ marginBottom: 12 }}>
                <ErrorBanner message={deleteError} />
              </div>
            )}
            {confirming ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <p style={{ color: 'var(--muted)', fontSize: 13, margin: 0, lineHeight: 1.5 }}>
                  Delete this memory? It’s tombstoned and hidden from recall now, recoverable for ~
                  {RETENTION_DAYS} days, then permanently purged — unrecoverable after that.
                </p>
                <div style={{ display: 'flex', gap: 10 }}>
                  <button
                    type="button"
                    onClick={() => void confirmDelete(current.id)}
                    disabled={deleting}
                    style={{
                      background: 'rgba(255,77,77,0.15)',
                      border: '1px solid rgba(255,77,77,0.5)',
                      borderRadius: 6,
                      color: '#ff4d4d',
                      cursor: deleting ? 'not-allowed' : 'pointer',
                      fontSize: 13,
                      fontWeight: 600,
                      padding: '8px 16px',
                      opacity: deleting ? 0.6 : 1,
                    }}
                  >
                    {deleting ? 'Deleting…' : 'Yes, delete'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirming(false)}
                    disabled={deleting}
                    style={{
                      background: 'transparent',
                      border: '1px solid rgba(255,255,255,0.15)',
                      borderRadius: 6,
                      color: 'var(--muted)',
                      cursor: 'pointer',
                      fontSize: 13,
                      padding: '8px 16px',
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirming(true)}
                style={{
                  background: 'transparent',
                  border: '1px solid rgba(255,77,77,0.4)',
                  borderRadius: 6,
                  color: '#ff4d4d',
                  cursor: 'pointer',
                  fontSize: 13,
                  padding: '8px 16px',
                }}
              >
                Delete memory
              </button>
            )}
          </div>
        )}
      </aside>
    </div>
  );
}
