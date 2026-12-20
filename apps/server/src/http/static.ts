import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { Hono } from 'hono';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

/**
 * Serves the dashboard's static export. Unknown paths fall back to the
 * matching `.html` file or to `index.html` (client-side routing).
 * Paths are resolved inside `root` only.
 */
export function staticApp(rootDir: string): Hono {
  const root = resolve(rootDir);
  const app = new Hono();

  async function file(path: string): Promise<{ body: Buffer; type: string } | null> {
    const full = normalize(join(root, path));
    if (full !== root && !full.startsWith(root + sep)) return null;
    try {
      const s = await stat(full);
      if (!s.isFile()) return null;
      return {
        body: await readFile(full),
        type: MIME[extname(full)] ?? 'application/octet-stream',
      };
    } catch {
      return null;
    }
  }

  app.get('*', async (c) => {
    let path = decodeURIComponent(c.req.path);
    if (path.includes('\0')) return c.notFound();
    if (path.endsWith('/')) path += 'index.html';
    const found =
      (await file(path)) ??
      (extname(path) ? null : await file(`${path}.html`)) ??
      (extname(path) ? null : await file('/index.html'));
    if (!found) return c.notFound();
    const immutable = path.startsWith('/_next/static/');
    return c.body(new Uint8Array(found.body), 200, {
      'content-type': found.type,
      'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
  });
  return app;
}
