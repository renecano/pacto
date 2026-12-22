import type { NextConfig } from 'next';

/**
 * The dashboard is a fully static export (`out/`) that the Pacto server
 * serves from its own origin, so there is no Node runtime in production.
 *
 * Bundled with webpack (`--webpack`): `@pacto/protocol` is consumed as
 * TypeScript source with NodeNext-style `./x.js` specifiers, which webpack
 * maps to `./x.ts` through `extensionAlias`. Turbopack has no equivalent yet
 * (see docs/decisions.md).
 */
const config: NextConfig = {
  output: 'export',
  reactStrictMode: true,
  poweredByHeader: false,
  images: { unoptimized: true },
  transpilePackages: ['@pacto/protocol'],
  webpack(webpackConfig: { resolve: { extensionAlias?: Record<string, string[]> } }) {
    webpackConfig.resolve.extensionAlias = {
      ...webpackConfig.resolve.extensionAlias,
      '.js': ['.ts', '.tsx', '.js'],
    };
    return webpackConfig;
  },
};

export default config;
