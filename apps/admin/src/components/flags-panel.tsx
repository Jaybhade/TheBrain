'use client';

import { useCallback, useEffect, useState } from 'react';
import type { FeatureFlag, FlagExposureStats } from '@thebrain/types';
import { api } from '@/lib/api';
import { toUserMessage } from '@/lib/errors';

/**
 * Feature-flags panel (#264) for the ops page. SUPERADMIN-only server-side; a
 * non-superadmin GET 403s and this panel shows a friendly note rather than the
 * flags. Each flag shows its kill switch, rollout %, variants, allowlist, and
 * per-variant exposure counts (the A/B readout). Editable inline and PUT back,
 * validated server-side against the zod schema; a bad value surfaces its message.
 * `enabled=false` is the kill switch — OFF for everyone regardless of rollout.
 */
export function FlagsPanel({ token }: { token: string }) {
  const [flags, setFlags] = useState<FeatureFlag[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [loading, setLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setError(null);
      setForbidden(false);
      try {
        const res = await api.listFlags(token);
        if (!cancelled) setFlags(res.flags);
      } catch (err) {
        if (cancelled) return;
        const msg = toUserMessage(err);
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
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between' }}>
        <p style={{ fontSize: 12, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.1em', marginBottom: 4 }}>
          Feature Flags &amp; Experiments
        </p>
        {flags && !forbidden && (
          <button
            onClick={() => setCreating((c) => !c)}
            style={{
              fontSize: 12,
              color: 'var(--accent)',
              background: 'transparent',
              border: '1px solid rgba(255,255,255,0.15)',
              borderRadius: 4,
              padding: '4px 10px',
              cursor: 'pointer',
            }}
          >
            {creating ? 'Cancel' : 'New flag'}
          </button>
        )}
      </div>
      <p style={{ fontSize: 11, color: 'var(--muted)', marginTop: 0, marginBottom: 16 }}>
        Per-user boolean/variant flags (#264): targeting via allowlist or % rollout with stable
        bucketing. Superadmin-only; changes are audited. The kill switch (Enabled off) wins over
        everything. Distinct from runtime config (one value for the system).
      </p>

      {forbidden && <p style={{ color: 'var(--muted)', fontSize: 14 }}>Requires the superadmin role.</p>}
      {error && <p style={{ color: 'var(--accent)', fontSize: 14 }}>{error}</p>}
      {loading && !flags && !forbidden && <p style={{ color: 'var(--muted)', fontSize: 14 }}>Loading…</p>}

      {creating && !forbidden && (
        <FlagEditor
          token={token}
          onSaved={() => { setCreating(false); reload(); }}
        />
      )}

      {flags && !forbidden && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          {flags.length === 0 && !creating && (
            <p style={{ color: 'var(--muted)', fontSize: 13 }}>No flags yet.</p>
          )}
          {flags.map((flag) => (
            <FlagRow key={flag.key} flag={flag} token={token} onChanged={reload} />
          ))}
        </div>
      )}
    </div>
  );
}

/** One flag row: definition summary, inline editor, exposure counts, delete. */
function FlagRow({ flag, token, onChanged }: { flag: FeatureFlag; token: string; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [exposures, setExposures] = useState<FlagExposureStats | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.flagExposures(token, flag.key)
      .then((res) => { if (!cancelled) setExposures(res); })
      .catch(() => { /* readout is best-effort; a failure just hides the counts */ });
    return () => { cancelled = true; };
  }, [token, flag.key]);

  const remove = useCallback(async () => {
    setRowError(null);
    setDeleting(true);
    try {
      await api.deleteFlag(token, flag.key);
      onChanged();
    } catch (err) {
      setRowError(toUserMessage(err));
      setDeleting(false);
    }
  }, [token, flag.key, onChanged]);

  return (
    <div style={{ borderTop: '1px solid rgba(133,149,163,0.15)', paddingTop: 16 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
        <span style={{ fontSize: 14, fontWeight: 600 }}>{flag.key}</span>
        <span style={{ fontSize: 11, color: flag.enabled ? 'var(--live)' : 'var(--muted)' }}>
          {flag.enabled ? `on · ${flag.rolloutPct}%` : 'off (kill switch)'}
        </span>
      </div>
      <p style={{ fontSize: 12, color: 'var(--muted)', margin: '4px 0 8px' }}>{flag.description || '—'}</p>

      {flag.variants.length > 0 && (
        <p style={{ fontSize: 11, color: 'var(--muted)', margin: '0 0 6px' }}>
          variants: {flag.variants.map((v) => <code key={v} style={{ marginRight: 6 }}>{v}</code>)}
        </p>
      )}
      {flag.allowlist.length > 0 && (
        <p style={{ fontSize: 11, color: 'var(--muted)', margin: '0 0 6px' }}>
          allowlist: {flag.allowlist.length} user{flag.allowlist.length === 1 ? '' : 's'}
        </p>
      )}

      {/* Per-variant exposure readout (the A/B split). */}
      {exposures && exposures.total > 0 && (
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', margin: '8px 0' }}>
          {Object.entries(exposures.byVariant).map(([variant, count]) => (
            <span key={variant} style={{ fontSize: 11, color: 'var(--muted)' }}>
              <strong style={{ color: 'var(--ink)' }}>{variant}</strong>: {count}
            </span>
          ))}
          <span style={{ fontSize: 11, color: 'var(--muted)' }}>total exposed: {exposures.total}</span>
        </div>
      )}

      <div style={{ display: 'flex', gap: 12, marginTop: 8, flexWrap: 'wrap' }}>
        <button
          onClick={() => setEditing((e) => !e)}
          style={{ fontSize: 13, color: 'var(--accent)', background: 'transparent', border: '1px solid rgba(255,255,255,0.15)', borderRadius: 4, padding: '6px 14px', cursor: 'pointer' }}
        >
          {editing ? 'Close' : 'Edit'}
        </button>
        <button
          onClick={remove}
          disabled={deleting}
          style={{ fontSize: 13, color: 'var(--muted)', background: 'transparent', border: '1px solid rgba(133,149,163,0.3)', borderRadius: 4, padding: '6px 14px', cursor: deleting ? 'default' : 'pointer' }}
        >
          {deleting ? 'Deleting…' : 'Delete'}
        </button>
        {flag.updatedBy && (
          <span style={{ fontSize: 11, color: 'var(--muted)', alignSelf: 'center' }}>
            last changed by {flag.updatedBy}
            {flag.updatedAt ? ` at ${new Date(flag.updatedAt).toLocaleString()}` : ''}
          </span>
        )}
      </div>
      {rowError && <p style={{ color: 'var(--accent)', fontSize: 12, marginTop: 6 }}>{rowError}</p>}

      {editing && (
        <div style={{ marginTop: 12 }}>
          <FlagEditor token={token} flag={flag} onSaved={() => { setEditing(false); onChanged(); }} />
        </div>
      )}
    </div>
  );
}

/** Create/edit form for one flag. `flag` present = edit (key locked); absent = create. */
function FlagEditor({ token, flag, onSaved }: { token: string; flag?: FeatureFlag; onSaved: () => void }) {
  const [key, setKey] = useState(flag?.key ?? '');
  const [description, setDescription] = useState(flag?.description ?? '');
  const [enabled, setEnabled] = useState(flag?.enabled ?? false);
  const [rolloutPct, setRolloutPct] = useState(String(flag?.rolloutPct ?? 0));
  const [variantsText, setVariantsText] = useState((flag?.variants ?? []).join(', '));
  const [allowlistText, setAllowlistText] = useState((flag?.allowlist ?? []).join('\n'));
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const save = useCallback(async () => {
    setErr(null);
    const trimmedKey = key.trim();
    if (!trimmedKey) { setErr('Key is required.'); return; }
    const rollout = Number(rolloutPct);
    if (!Number.isInteger(rollout) || rollout < 0 || rollout > 100) {
      setErr('Rollout % must be an integer 0–100.');
      return;
    }
    const variants = variantsText.split(',').map((s) => s.trim()).filter(Boolean);
    const allowlist = allowlistText.split(/\s+/).map((s) => s.trim()).filter(Boolean);
    setSaving(true);
    try {
      await api.upsertFlag(token, trimmedKey, { description, enabled, variants, rolloutPct: rollout, allowlist });
      onSaved();
    } catch (e) {
      setErr(toUserMessage(e));
    } finally {
      setSaving(false);
    }
  }, [key, description, enabled, rolloutPct, variantsText, allowlistText, token, onSaved]);

  const inputStyle = {
    width: '100%',
    fontSize: 12,
    background: 'var(--void)',
    color: 'var(--ink)',
    border: '1px solid rgba(133,149,163,0.3)',
    borderRadius: 4,
    padding: 8,
  } as const;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, background: 'var(--void)', borderRadius: 6, padding: 14 }}>
      <label style={{ fontSize: 11, color: 'var(--muted)' }}>
        Key
        <input
          value={key}
          onChange={(e) => setKey(e.target.value)}
          disabled={!!flag}
          placeholder="inform.feedbackCopy"
          style={{ ...inputStyle, marginTop: 4, opacity: flag ? 0.6 : 1 }}
        />
      </label>
      <label style={{ fontSize: 11, color: 'var(--muted)' }}>
        Description
        <input value={description} onChange={(e) => setDescription(e.target.value)} style={{ ...inputStyle, marginTop: 4 }} />
      </label>
      <label style={{ fontSize: 12, color: 'var(--ink)', display: 'flex', alignItems: 'center', gap: 8 }}>
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        Enabled (unchecked = kill switch, OFF for everyone)
      </label>
      <label style={{ fontSize: 11, color: 'var(--muted)' }}>
        Rollout %
        <input type="number" min={0} max={100} value={rolloutPct} onChange={(e) => setRolloutPct(e.target.value)} style={{ ...inputStyle, marginTop: 4 }} />
      </label>
      <label style={{ fontSize: 11, color: 'var(--muted)' }}>
        Variants (comma-separated; empty = boolean flag)
        <input value={variantsText} onChange={(e) => setVariantsText(e.target.value)} placeholder="control, warm" style={{ ...inputStyle, marginTop: 4 }} />
      </label>
      <label style={{ fontSize: 11, color: 'var(--muted)' }}>
        Allowlist user ids (one per line)
        <textarea value={allowlistText} onChange={(e) => setAllowlistText(e.target.value)} rows={2} spellCheck={false} style={{ ...inputStyle, marginTop: 4, fontFamily: 'monospace', resize: 'vertical' }} />
      </label>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
        <button
          onClick={save}
          disabled={saving}
          style={{ fontSize: 13, color: 'var(--accent)', background: 'transparent', border: '1px solid rgba(255,255,255,0.15)', borderRadius: 4, padding: '6px 14px', cursor: saving ? 'default' : 'pointer' }}
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
        {err && <span style={{ color: 'var(--accent)', fontSize: 12 }}>{err}</span>}
      </div>
    </div>
  );
}
