import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Workspace packages ship as TypeScript/ESM — let Next transpile them.
  transpilePackages: ['@thebrain/types', '@thebrain/core'],
};

export default nextConfig;
