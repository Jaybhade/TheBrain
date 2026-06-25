import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Emit a self-contained server bundle for a slim Docker runtime image.
  output: 'standalone',
  // Workspace packages ship as TypeScript/ESM — let Next transpile them.
  transpilePackages: ['@thebrain/types', '@thebrain/core'],
};

export default nextConfig;
