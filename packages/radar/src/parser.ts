import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Language, Parser } from 'web-tree-sitter';
import type { SourceLanguage } from '@pacto/protocol';
import { extractFromTree, type ExtractedFile } from './extract.js';

/** Files bigger than this are not parsed (minified bundles, generated code). */
export const MAX_SOURCE_BYTES = 1_000_000;

export const GRAMMAR_FILES = {
  typescript: 'tree-sitter-typescript.wasm',
  tsx: 'tree-sitter-tsx.wasm',
  javascript: 'tree-sitter-javascript.wasm',
  runtime: 'web-tree-sitter.wasm',
} as const;

export interface ExtractorOptions {
  /**
   * Directory holding the four `.wasm` files. Bundled builds (CLI, server)
   * copy them next to the bundle under `grammars/`. When omitted, Pacto looks
   * there first and then falls back to `node_modules`.
   */
  grammarDir?: string;
}

function resolveWasm(file: string, grammarDir?: string): string {
  const candidates: string[] = [];
  if (grammarDir) candidates.push(join(grammarDir, file));
  if (process.env.PACTO_GRAMMAR_DIR) candidates.push(join(process.env.PACTO_GRAMMAR_DIR, file));
  const here = dirname(fileURLToPath(import.meta.url));
  candidates.push(join(here, 'grammars', file), join(here, '..', 'grammars', file));
  for (const c of candidates) if (existsSync(c)) return c;
  const require = createRequire(import.meta.url);
  const pkg =
    file === GRAMMAR_FILES.runtime
      ? 'web-tree-sitter'
      : file === GRAMMAR_FILES.javascript
        ? 'tree-sitter-javascript'
        : 'tree-sitter-typescript';
  return require.resolve(`${pkg}/${file}`);
}

export interface Extractor {
  /** Parse `source` and return its symbols and imports. */
  extract(source: string, language: SourceLanguage): ExtractedFile;
}

let shared: Promise<Extractor> | null = null;

/**
 * Load tree-sitter and the TS/TSX/JS grammars once per process. Parsing is
 * synchronous afterwards. Trees are freed after each call, so a long-running
 * daemon does not leak WASM memory.
 */
export function createExtractor(options: ExtractorOptions = {}): Promise<Extractor> {
  if (shared && !options.grammarDir) return shared;
  const p = (async () => {
    const runtime = resolveWasm(GRAMMAR_FILES.runtime, options.grammarDir);
    await Parser.init({ locateFile: () => runtime });
    const [typescript, tsx, javascript] = await Promise.all([
      Language.load(resolveWasm(GRAMMAR_FILES.typescript, options.grammarDir)),
      Language.load(resolveWasm(GRAMMAR_FILES.tsx, options.grammarDir)),
      Language.load(resolveWasm(GRAMMAR_FILES.javascript, options.grammarDir)),
    ]);
    const langs: Record<SourceLanguage, Language> = { typescript, tsx, javascript };
    const parser = new Parser();
    return {
      extract(source: string, language: SourceLanguage): ExtractedFile {
        if (source.length > MAX_SOURCE_BYTES) return { symbols: [], imports: [], hasErrors: true };
        parser.setLanguage(langs[language]);
        const tree = parser.parse(source);
        if (!tree) return { symbols: [], imports: [], hasErrors: true };
        try {
          return extractFromTree(tree.rootNode);
        } finally {
          tree.delete();
        }
      },
    };
  })();
  if (!options.grammarDir) shared = p;
  return p;
}
