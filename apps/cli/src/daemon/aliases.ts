/**
 * Path aliases (`compilerOptions.paths` and `baseUrl` from tsconfig.json or
 * jsconfig.json, following `extends`), resolved on the laptop so an import
 * like `@/api/users` is reported as the relative specifier `../api/users`.
 *
 * The server only resolves relative imports: it never sees the project's
 * config. Rewriting here is what lets the dependency rule connect an aliased
 * import with the file a teammate is changing. What leaves the machine is
 * still only a repo path, the same kind of data as before.
 *
 * Resolution follows TypeScript: the nearest config to the importing file,
 * the `paths` pattern with the longest prefix, its substitutions in order
 * (the first that exists on disk wins), and `baseUrl` for other bare
 * specifiers only when the target exists (so `react` stays `react`).
 */
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const CONFIG_NAMES = ['tsconfig.json', 'jsconfig.json'];
const EXTENSIONS = ['.ts', '.tsx', '.d.ts', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const MAX_EXTENDS_DEPTH = 8;

interface PathsConfig {
  /** Absolute directory of `baseUrl`, if set. */
  baseUrl: string | null;
  paths: Record<string, string[]> | null;
  /** Directory the `paths` substitutions are relative to. */
  pathsBase: string | null;
}

/**
 * Parse JSON with comments and trailing commas (what tsconfig allows).
 * Throws on anything that is still not JSON.
 */
export function parseJsonc(text: string): unknown {
  let out = '';
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
    } else if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += ch;
      i++;
    }
  }
  // Trailing commas before } or ] (strings are already intact above).
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1').replace(/^\uFEFF/, ''));
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Does `candidate` (a path without guaranteed extension) name a module on disk? */
function moduleExists(candidate: string): boolean {
  if (isFile(candidate)) return true;
  if (EXTENSIONS.some((ext) => isFile(candidate + ext))) return true;
  // `./x.js` written for `x.ts` sources.
  const js = /\.(m|c)?jsx?$/.exec(candidate);
  if (js) {
    const stem = candidate.slice(0, -js[0].length);
    if (EXTENSIONS.some((ext) => isFile(stem + ext))) return true;
  }
  return EXTENSIONS.some((ext) => isFile(join(candidate, `index${ext}`)));
}

function isRelativeOrAbsolute(spec: string): boolean {
  return (
    spec === '.' ||
    spec === '..' ||
    spec.startsWith('./') ||
    spec.startsWith('../') ||
    isAbsolute(spec)
  );
}

function within(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export class AliasResolver {
  /** Parsed configs by file, invalidated by mtime. */
  private readonly configs = new Map<string, { mtime: number; value: PathsConfig }>();
  /** Nearest config file per directory; cleared on every scan. */
  private readonly nearest = new Map<string, string | null>();

  constructor(private readonly repoRoot: string) {}

  /** Forget directory lookups (configs may have been added or removed). */
  reset(): void {
    this.nearest.clear();
  }

  /**
   * The specifier to report for `spec` imported from repo path `importer`:
   * a relative specifier when it is an alias to a file in this repo, else
   * `spec` unchanged.
   */
  rewrite(importer: string, spec: string): string {
    if (isRelativeOrAbsolute(spec)) return spec;
    const importerAbs = join(this.repoRoot, ...importer.split('/'));
    const configFile = this.nearestConfig(dirname(importerAbs));
    if (!configFile) return spec;
    const cfg = this.load(configFile);
    const target = this.resolveTarget(cfg, spec);
    if (!target || !within(this.repoRoot, target)) return spec;
    let rel = relative(dirname(importerAbs), target).split(sep).join('/');
    if (rel === '') rel = '.';
    else if (!rel.startsWith('.')) rel = `./${rel}`;
    return rel;
  }

  private resolveTarget(cfg: PathsConfig, spec: string): string | null {
    if (cfg.paths && cfg.pathsBase) {
      let best: { prefix: string; captured: string; targets: string[] } | null = null;
      for (const [pattern, targets] of Object.entries(cfg.paths)) {
        const star = pattern.indexOf('*');
        let captured: string | null = null;
        let prefix = pattern;
        if (star < 0) {
          if (spec === pattern) captured = '';
        } else {
          prefix = pattern.slice(0, star);
          const suffix = pattern.slice(star + 1);
          if (
            spec.startsWith(prefix) &&
            spec.endsWith(suffix) &&
            spec.length >= prefix.length + suffix.length
          ) {
            captured = spec.slice(prefix.length, spec.length - suffix.length);
          }
        }
        if (captured === null || !Array.isArray(targets)) continue;
        if (!best || prefix.length > best.prefix.length) best = { prefix, captured, targets };
      }
      if (best) {
        const candidates = best.targets
          .filter((t): t is string => typeof t === 'string')
          .map((t) => resolve(cfg.pathsBase!, t.replace('*', best.captured)));
        return candidates.find(moduleExists) ?? candidates[0] ?? null;
      }
    }
    if (cfg.baseUrl) {
      const candidate = resolve(cfg.baseUrl, spec);
      if (moduleExists(candidate)) return candidate;
    }
    return null;
  }

  private nearestConfig(dir: string): string | null {
    const chain: string[] = [];
    let current = dir;
    let found: string | null = null;
    for (;;) {
      const cached = this.nearest.get(current);
      if (cached !== undefined) {
        found = cached;
        break;
      }
      chain.push(current);
      const hit = CONFIG_NAMES.map((n) => join(current, n)).find(isFile);
      if (hit) {
        found = hit;
        break;
      }
      if (!within(this.repoRoot, current) || relative(this.repoRoot, current) === '') break;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
    for (const d of chain) this.nearest.set(d, found);
    return found;
  }

  private load(file: string, depth = 0): PathsConfig {
    const empty: PathsConfig = { baseUrl: null, paths: null, pathsBase: null };
    let mtime: number;
    try {
      mtime = statSync(file).mtimeMs;
    } catch {
      return empty;
    }
    const cached = this.configs.get(file);
    if (cached && cached.mtime === mtime && depth === 0) return cached.value;

    let raw: { extends?: unknown; compilerOptions?: { baseUrl?: unknown; paths?: unknown } };
    try {
      raw = parseJsonc(readFileSync(file, 'utf8')) as typeof raw;
    } catch {
      return empty; // a config that does not parse resolves nothing
    }
    // Bases first, in order; this file overrides them.
    let value: PathsConfig = { ...empty };
    if (depth < MAX_EXTENDS_DEPTH) {
      const bases = Array.isArray(raw.extends) ? raw.extends : raw.extends ? [raw.extends] : [];
      for (const b of bases) {
        if (typeof b !== 'string') continue;
        const baseFile = this.extendsTarget(dirname(file), b);
        if (!baseFile) continue;
        const base = this.load(baseFile, depth + 1);
        value = {
          baseUrl: base.baseUrl ?? value.baseUrl,
          paths: base.paths ?? value.paths,
          pathsBase: base.paths ? base.pathsBase : value.pathsBase,
        };
      }
    }
    const opts = raw.compilerOptions ?? {};
    const here = dirname(file);
    if (typeof opts.baseUrl === 'string') value.baseUrl = resolve(here, opts.baseUrl);
    if (opts.paths && typeof opts.paths === 'object' && !Array.isArray(opts.paths)) {
      value.paths = opts.paths as Record<string, string[]>;
      value.pathsBase = here;
    }
    // TypeScript: substitutions are relative to baseUrl when there is one.
    if (value.paths && value.baseUrl) value.pathsBase = value.baseUrl;
    if (depth === 0) this.configs.set(file, { mtime, value });
    return value;
  }

  private extendsTarget(fromDir: string, spec: string): string | null {
    const withJson = (p: string) => (isFile(p) ? p : isFile(`${p}.json`) ? `${p}.json` : null);
    if (isRelativeOrAbsolute(spec)) return withJson(resolve(fromDir, spec));
    // A shared config package, e.g. `@tsconfig/node22/tsconfig.json`.
    let dir = fromDir;
    for (;;) {
      const hit =
        withJson(join(dir, 'node_modules', spec)) ??
        withJson(join(dir, 'node_modules', spec, 'tsconfig.json'));
      if (hit) return hit;
      const parent = dirname(dir);
      if (parent === dir || !within(this.repoRoot, parent)) return null;
      dir = parent;
    }
  }
}
