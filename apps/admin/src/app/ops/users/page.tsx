'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { AdminUserSummary, UserRole } from '@thebrain/types';
import { useAuth } from '@/lib/auth-context';
import { api } from '@/lib/api';
import { ErrorBanner } from '@/components/error-banner';
import { Skeleton } from '@/components/skeleton';
import { toUserMessage } from '@/lib/errors';

const PAGE_SIZE = 25;

function fmtDate(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' });
}

const cell: React.CSSProperties = { padding: '10px 12px', fontSize: 13, borderBottom: '1px solid rgba(255,255,255,0.06)' };
const th: React.CSSProperties = { ...cell, color: 'var(--muted)', fontWeight: 600, textTransform: 'uppercase', fontSize: 11, letterSpacing: '.08em' };

function StatusBadge({ status }: { status: AdminUserSummary['status'] }) {
  const suspended = status === 'suspended';
  return (
    <span
      style={{
        display: 'inline-block',
        fontSize: 11,
        fontWeight: 600,
        textTransform: 'uppercase',
        letterSpacing: '.06em',
        padding: '2px 8px',
        borderRadius: 999,
        color: suspended ? '#e5808f' : '#3fb950',
        border: `1px solid ${suspended ? 'rgba(220, 80, 80, 0.4)' : 'rgba(63, 185, 80, 0.4)'}`,
      }}
    >
      {status}
    </span>
  );
}

function UserRow({
  user,
  busy,
  onToggleRole,
  onRevoke,
  onToggleSuspend,
}: {
  user: AdminUserSummary;
  busy: boolean;
  onToggleRole: (u: AdminUserSummary) => void;
  onRevoke: (u: AdminUserSummary) => void;
  onToggleSuspend: (u: AdminUserSummary) => void;
}) {
  const nextRole: UserRole = user.role === 'admin' ? 'user' : 'admin';
  const suspended = user.status === 'suspended';
  return (
    <tr>
      <td style={cell}>{user.email}</td>
      <td style={cell}>{user.displayName}</td>
      <td style={cell}>
        <span style={{ color: user.role === 'admin' ? 'var(--accent)' : 'var(--ink)' }}>{user.role}</span>
      </td>
      <td style={cell}><StatusBadge status={user.status} /></td>
      <td style={{ ...cell, textAlign: 'right' }}>{user.memoryCount.toLocaleString()}</td>
      <td style={cell}>{fmtDate(user.createdAt)}</td>
      <td style={cell}>{fmtDate(user.lastActiveAt)}</td>
      <td style={{ ...cell, whiteSpace: 'nowrap' }}>
        <button
          onClick={() => onToggleRole(user)}
          disabled={busy}
          style={{
            background: 'none',
            border: '1px solid rgba(255,255,255,0.15)',
            borderRadius: 4,
            color: 'var(--ink)',
            cursor: busy ? 'not-allowed' : 'pointer',
            fontSize: 12,
            padding: '4px 10px',
            marginRight: 8,
            opacity: busy ? 0.5 : 1,
          }}
        >
          Make {nextRole}
        </button>
        <button
          onClick={() => onRevoke(user)}
          disabled={busy}
          style={{
            background: 'none',
            border: '1px solid rgba(220, 80, 80, 0.4)',
            borderRadius: 4,
            color: '#e5808f',
            cursor: busy ? 'not-allowed' : 'pointer',
            fontSize: 12,
            padding: '4px 10px',
            marginRight: 8,
            opacity: busy ? 0.5 : 1,
          }}
        >
          Revoke sessions
        </button>
        <button
          onClick={() => onToggleSuspend(user)}
          disabled={busy}
          style={{
            background: 'none',
            border: `1px solid ${suspended ? 'rgba(63, 185, 80, 0.4)' : 'rgba(220, 80, 80, 0.4)'}`,
            borderRadius: 4,
            color: suspended ? '#3fb950' : '#e5808f',
            cursor: busy ? 'not-allowed' : 'pointer',
            fontSize: 12,
            padding: '4px 10px',
            marginRight: 8,
            opacity: busy ? 0.5 : 1,
          }}
        >
          {suspended ? 'Reactivate' : 'Suspend'}
        </button>
        {/* Drill into the operator's read-only, audited view of this user's ask
            conversations (#266) — the recall-quality debugging surface. */}
        <Link
          href={`/ops/users/${user.id}/conversations`}
          style={{
            display: 'inline-block',
            border: '1px solid rgba(255,255,255,0.15)',
            borderRadius: 4,
            color: 'var(--ink)',
            fontSize: 12,
            padding: '4px 10px',
            textDecoration: 'none',
          }}
        >
          Conversations
        </Link>
      </td>
    </tr>
  );
}

export default function UsersPage() {
  const { token, initializing } = useAuth();
  const router = useRouter();

  const [users, setUsers] = useState<AdminUserSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState('');

  const load = useCallback(
    async (p: number) => {
      if (!token) return;
      setLoading(true);
      setError('');
      try {
        const data = await api.listUsers(token, { page: p, limit: PAGE_SIZE });
        setUsers(data.users);
        setTotal(data.total);
        setPage(data.page);
      } catch (err) {
        setError(toUserMessage(err));
      } finally {
        setLoading(false);
      }
    },
    [token],
  );

  // Initial load / auth gate — inline fetch (not the `load` callback) so no
  // setState fires synchronously from the effect body; `load` drives the buttons.
  useEffect(() => {
    if (initializing) return;
    if (!token) {
      router.replace('/login');
      return;
    }
    let cancelled = false;
    async function fetchFirstPage(authToken: string) {
      setLoading(true);
      setError('');
      try {
        const data = await api.listUsers(authToken, { page: 1, limit: PAGE_SIZE });
        if (!cancelled) {
          setUsers(data.users);
          setTotal(data.total);
          setPage(data.page);
        }
      } catch (err) {
        if (!cancelled) setError(toUserMessage(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void fetchFirstPage(token);
    return () => {
      cancelled = true;
    };
  }, [token, initializing, router]);

  const toggleRole = useCallback(
    async (u: AdminUserSummary) => {
      if (!token) return;
      const nextRole: UserRole = u.role === 'admin' ? 'user' : 'admin';
      setBusyId(u.id);
      setNotice('');
      try {
        await api.changeUserRole(token, u.id, nextRole);
        setUsers(prev => prev.map(x => (x.id === u.id ? { ...x, role: nextRole } : x)));
        setNotice(`${u.email} is now ${nextRole}`);
      } catch (err) {
        setError(toUserMessage(err));
      } finally {
        setBusyId(null);
      }
    },
    [token],
  );

  const revoke = useCallback(
    async (u: AdminUserSummary) => {
      if (!token) return;
      setBusyId(u.id);
      setNotice('');
      try {
        const { revokedCount } = await api.revokeUserSessions(token, u.id);
        setNotice(`Revoked ${revokedCount} session${revokedCount === 1 ? '' : 's'} for ${u.email}`);
      } catch (err) {
        setError(toUserMessage(err));
      } finally {
        setBusyId(null);
      }
    },
    [token],
  );

  // Suspend / reactivate (#267) behind a confirm — suspend locks the account out
  // of both auth gates and revokes all sessions; data is retained. Optimistically
  // flips the row's status so the badge + action label update without a re-fetch.
  const toggleSuspend = useCallback(
    async (u: AdminUserSummary) => {
      if (!token) return;
      const suspending = u.status === 'active';
      const verb = suspending ? 'Suspend' : 'Reactivate';
      const confirmMsg = suspending
        ? `Suspend ${u.email}? All their sessions are revoked immediately and they cannot log in until reactivated. Their data is retained.`
        : `Reactivate ${u.email}? They will be able to log in again.`;
      if (!window.confirm(confirmMsg)) return;
      setBusyId(u.id);
      setNotice('');
      try {
        const { status } = suspending
          ? await api.suspendUser(token, u.id)
          : await api.reactivateUser(token, u.id);
        setUsers(prev => prev.map(x => (x.id === u.id ? { ...x, status } : x)));
        setNotice(`${verb}d ${u.email}`);
      } catch (err) {
        setError(toUserMessage(err));
      } finally {
        setBusyId(null);
      }
    },
    [token],
  );

  if (initializing || !token) return null;

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <main style={{ maxWidth: 1000, margin: '0 auto', padding: '48px 24px' }}>
      <Link href="/ops" style={{ color: 'var(--muted)', fontSize: 13, textDecoration: 'none' }}>← Ops</Link>
      <p style={{ color: 'var(--accent)', fontSize: 11, letterSpacing: '.2em', margin: '12px 0 8px' }}>USERS</p>
      <h1 style={{ fontSize: 32, fontWeight: 700, marginBottom: 24 }}>User management</h1>

      {notice && (
        <div role="status" style={{ marginBottom: 16, color: '#3fb950', fontSize: 13 }}>
          ✓ {notice}
        </div>
      )}
      {error && (
        <div style={{ marginBottom: 16 }}>
          <ErrorBanner message={error} onRetry={() => void load(page)} />
        </div>
      )}

      {loading ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} height={36} />)}
        </div>
      ) : (
        <>
          <div style={{ overflowX: 'auto', border: '1px solid rgba(255,255,255,0.08)', borderRadius: 8 }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 900 }}>
              <thead>
                <tr>
                  <th style={th}>Email</th>
                  <th style={th}>Name</th>
                  <th style={th}>Role</th>
                  <th style={th}>Status</th>
                  <th style={{ ...th, textAlign: 'right' }}>Memories</th>
                  <th style={th}>Joined</th>
                  <th style={th}>Last active</th>
                  <th style={th}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {users.map(u => (
                  <UserRow key={u.id} user={u} busy={busyId === u.id} onToggleRole={toggleRole} onRevoke={revoke} onToggleSuspend={toggleSuspend} />
                ))}
              </tbody>
            </table>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginTop: 16, fontSize: 13, color: 'var(--muted)' }}>
            <span>{total.toLocaleString()} users · page {page} of {totalPages}</span>
            <span style={{ flex: 1 }} />
            <button
              onClick={() => void load(page - 1)}
              disabled={page <= 1 || loading}
              style={pagerStyle(page <= 1 || loading)}
            >
              ← Prev
            </button>
            <button
              onClick={() => void load(page + 1)}
              disabled={page >= totalPages || loading}
              style={pagerStyle(page >= totalPages || loading)}
            >
              Next →
            </button>
          </div>
        </>
      )}
    </main>
  );
}

function pagerStyle(disabled: boolean): React.CSSProperties {
  return {
    background: 'none',
    border: '1px solid rgba(255,255,255,0.15)',
    borderRadius: 4,
    color: 'var(--ink)',
    cursor: disabled ? 'not-allowed' : 'pointer',
    fontSize: 13,
    padding: '6px 14px',
    opacity: disabled ? 0.4 : 1,
  };
}
