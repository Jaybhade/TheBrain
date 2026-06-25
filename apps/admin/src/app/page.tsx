import { MEMORY_TYPES, TIERS } from '@thebrain/types';
import { tierForHeat } from '@thebrain/core';

export default function Home() {
  return (
    <main style={{ maxWidth: 880, margin: '0 auto', padding: '64px 24px' }}>
      <p style={{ color: 'var(--accent)', letterSpacing: '.2em', fontSize: 12 }}>
        MNEMO://ADMIN
      </p>
      <h1 style={{ fontSize: 48, lineHeight: 1, margin: '12px 0 16px' }}>TheBrain — Admin</h1>
      <p style={{ color: 'var(--muted)', maxWidth: 560 }}>
        The operations and insight surface for the personal memory OS. Types, the heat model and
        the four verbs are all shared with the API via <code>@thebrain/types</code> and{' '}
        <code>@thebrain/core</code>.
      </p>

      <section style={{ marginTop: 40 }}>
        <h2 style={{ fontSize: 14, color: 'var(--muted)', textTransform: 'uppercase' }}>
          Storage tiers
        </h2>
        <p style={{ marginTop: 8 }}>{TIERS.join(' · ')}</p>
        <p style={{ color: 'var(--muted)', marginTop: 8 }}>
          A memory at heat 0.72 buckets into <strong>{tierForHeat(0.72)}</strong>.
        </p>
      </section>

      <section style={{ marginTop: 32 }}>
        <h2 style={{ fontSize: 14, color: 'var(--muted)', textTransform: 'uppercase' }}>
          Memory types
        </h2>
        <p style={{ marginTop: 8 }}>{MEMORY_TYPES.join(' · ')}</p>
      </section>
    </main>
  );
}
