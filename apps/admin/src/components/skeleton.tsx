'use client';

/**
 * Shimmering placeholder blocks for initial-fetch loading (#58), so pages show
 * structure instead of a blank flash or a bare "Loading…" string.
 *
 * The shimmer keyframes are injected once via a module-level <style>; inline
 * styles can't express @keyframes and the admin app uses no CSS modules.
 */

const SHIMMER_CSS = `
@keyframes tb-skeleton-shimmer {
  0% { background-position: -200px 0; }
  100% { background-position: calc(200px + 100%) 0; }
}`;

const shimmerBackground =
  'linear-gradient(90deg, rgba(255,255,255,0.04) 0px, rgba(255,255,255,0.09) 80px, rgba(255,255,255,0.04) 160px)';

function ShimmerStyle() {
  return <style>{SHIMMER_CSS}</style>;
}

/** A single shimmer bar. Width/height are caller-controlled. */
export function Skeleton({
  width = '100%',
  height = 14,
  radius = 4,
  style,
}: {
  width?: number | string;
  height?: number | string;
  radius?: number;
  style?: React.CSSProperties;
}) {
  return (
    <>
      <ShimmerStyle />
      <div
        aria-hidden
        style={{
          width,
          height,
          borderRadius: radius,
          background: shimmerBackground,
          backgroundSize: '200px 100%',
          backgroundRepeat: 'no-repeat',
          animation: 'tb-skeleton-shimmer 1.2s ease-in-out infinite',
          ...style,
        }}
      />
    </>
  );
}

/** A stack of full-width shimmer rows for the memories table loading state. */
export function SkeletonRows({ count = 6 }: { count?: number }) {
  return (
    <div role="status" aria-label="Loading" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <ShimmerStyle />
      {Array.from({ length: count }).map((_, i) => (
        <Skeleton key={i} height={20} />
      ))}
    </div>
  );
}
