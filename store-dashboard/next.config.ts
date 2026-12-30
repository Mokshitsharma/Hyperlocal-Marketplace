import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  agentRules: false,
  // Keep the dev-only badge off the phone tab bar.
  devIndicators: { position: 'top-right' },
} as NextConfig;

export default nextConfig;
