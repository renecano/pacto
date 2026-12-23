import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// The exact handler the Pacto server uses to serve the dashboard.
import { staticApp } from '../../server/src/http/static';

/**
 * Runs right after `next build` (see the `build` script): the static export
 * must work when served by the Pacto server from the same origin.
 */
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'out');

describe('static export served by the Pacto server', () => {
  it('produced out/index.html', () => {
    expect(existsSync(join(out, 'index.html'))).toBe(true);
  });

  const app = staticApp(out);

  it('serves the app at / with every asset from the same origin', async () => {
    const res = await app.request('/');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('<html lang="es"');
    expect(html).toContain('Pacto');
    // No CDN or external font: every script and stylesheet is relative to the origin.
    const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]!);
    const assets = refs.filter((r) => /\.(js|css)(\?|$)/.test(r));
    expect(assets.length).toBeGreaterThan(0);
    for (const r of refs) expect(r).not.toMatch(/^(https?:)?\/\//);
    for (const asset of assets) {
      const a = await app.request(asset);
      expect(a.status, asset).toBe(200);
      if (asset.startsWith('/_next/static/')) {
        expect(a.headers.get('cache-control')).toContain('immutable');
      }
    }
  });

  it('falls back to index.html for client routes', async () => {
    const res = await app.request('/tareas');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(readFileSync(join(out, 'index.html'), 'utf8'));
  });

  it('does not ship the public demo', () => {
    const chunks = join(out, '_next', 'static', 'chunks');
    const scripts = readdirSync(chunks, { recursive: true, encoding: 'utf8' }).filter((f) =>
      f.endsWith('.js'),
    );
    expect(scripts.length).toBeGreaterThan(0);
    for (const f of scripts) {
      expect(readFileSync(join(chunks, f), 'utf8'), f).not.toContain('demo.invalid');
    }
  });

  it('never leaves the export directory', async () => {
    const res = await app.request('/..%2f..%2fpackage.json');
    expect([400, 404]).toContain(res.status);
  });
});
