'use client';

import { useCallback, useEffect, useState } from 'react';
import type { ConfigEntry } from '@thebrain/types';
import { api } from '@/lib/api';
import { toUserMessage } from '@/lib/errors';

/**
 * Runtime config panel (#254) for the ops page. SUPERADMIN-only server-side; a
 * non-superadmin GET 403s and this panel shows a friendly "requires superadmin"
 * note rather than the knobs. Each knob shows its current value, code default,
 * and last-changed-by; the value is editable as JSON and PATCHed back, validated
 * server-side against the per-key zod schema (a bad value surfaces its message).
 */
export function ConfigPanel({ token }: { token: string }) {
  const [entries, setEntries] = useState<ConfigEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [loading, setLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setError(null);
      setForbidden(false);
      try {
        const res = await api.listConfig(token);
        if (!cancelled) setEntries(res.entries);
      } catch (err) {
        if (cancelled) return;
        const msg = toUserMessage(err);
        // A 403 (admin, not superadmin) is an expected state, not an error.
        if (/forbidden|superadmin|not allowed|403/i.test(msg)) setForbidden(true);
        else setError(msg);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [token, reloadKey]);

  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

  return (
    <div
      style={{
        background: 'var(--panel)',
        border: '1px solid rgba(133,149,163,0.2)',
        borderRadius: 8,
        padding: '20px 24px',
        marginTop: 24,
      }}
    >
      <p style={{ fontSize: 12, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.1em', marginBottom: 4 }}>
        Runtime Config
      </p>
      <p style={{ fontSize: 11, color: 'var(--muted)', marginTop: 0, marginBottom: 16 }}>
        Operator-tunable system knobs (#254). Superadmin-only; changes are audited. Not exposed
        here: model/vendor routing (ADR-0002) and heat constants (an ADR-level change).
      </p>

      {forbidden && (
        <p style={{ color: 'var(--muted)', fontSize: 14 }}>
          Requires the superadmin role.
        </p>
      )}
      {error && <p style={{ color: 'var(--accent)', fontSize: 14 }}>{error}</p>}
      {loading && !entries && !forbidden && <p style={{ color: 'var(--muted)', fontSize: 14 }}>Loading…</p>}

      {entries && !forbidden && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          {entries.map((entry) => (
            <ConfigRow key={entry.key} entry={entry} token={token} onSaved={reload} />
          ))}
        </div>
      )}
    </div>
  );
}

/** One editable knob row: key, description, JSON value editor, default, provenance. */
function ConfigRow({ entry, token, onSaved }: { entry: ConfigEntry; token: string; onSaved: () => void }) {
  const [draft, setDraft] = useState(() => JSON.stringify(entry.value, null, 2));
  const [saving, setSaving] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const save = useCallback(async () => {
    setRowError(null);
    setSaved(false);
    let value: unknown;
    try {
      value = JSON.parse(draft);
    } catch {
      setRowError('Value is not valid JSON.');
      return;
    }
    setSaving(true);
    try {
      await api.setConfig(token, entry.key, value);
      setSaved(true);
      onSaved();
    } catch (err) {
      setRowError(toUserMessage(err));
    } finally {
      setSaving(false);
    }
  }, [draft, entry.key, token, onSaved]);

  return (
    <div style={{ borderTop: '1px solid rgba(133,149,163,0.15)', paddingTop: 16 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
        <span style={{ fontSize: 14, fontWeight: 600 }}>{entry.key}</span>
        <span style={{ fontSize: 11, color: entry.overridden ? 'var(--live)' : 'var(--muted)' }}>
          {entry.overridden ? 'overridden' : 'default'}
        </span>
      </div>
      <p style={{ fontSize: 12, color: 'var(--muted)', margin: '4px 0 8px' }}>{entry.description}</p>
      <textarea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        rows={4}
        spellCheck={false}
        style={{
          width: '100%',
          fontFamily: 'monospace',
          fontSize: 12,
          background: 'var(--void)',
          color: 'var(--ink)',
          border: '1px solid rgba(133,149,163,0.3)',
          borderRadius: 4,
          padding: 8,
          resize: 'vertical',
        }}
      />
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 8, flexWrap: 'wrap' }}>
        <button
          onClick={save}
          disabled={saving}
          style={{
            fontSize: 13,
            color: 'var(--accent)',
            background: 'transparent',
            border: '1px solid rgba(255,255,255,0.15)',
            borderRadius: 4,
            padding: '6px 14px',
            cursor: saving ? 'default' : 'pointer',
          }}
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
        <span style={{ fontSize: 11, color: 'var(--muted)' }}>
          default: <code>{JSON.stringify(entry.default)}</code>
        </span>
        {entry.overridden && entry.updatedBy && (
          <span style={{ fontSize: 11, color: 'var(--muted)' }}>
            last changed by {entry.updatedBy}
            {entry.updatedAt ? ` at ${new Date(entry.updatedAt).toLocaleString()}` : ''}
          </span>
        )}
        {saved && <span style={{ fontSize: 11, color: 'var(--live)' }}>saved</span>}
      </div>
      {rowError && <p style={{ color: 'var(--accent)', fontSize: 12, marginTop: 6 }}>{rowError}</p>}
    </div>
  );
}
