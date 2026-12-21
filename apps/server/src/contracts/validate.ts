import { parse as parseYaml } from 'yaml';
import type {
  ContractBindings,
  ContractConsumer,
  ContractDeclaration,
  ContractKind,
} from '@pacto/protocol';
import { badRequest } from '../errors.js';
import { loadExtractor } from '../radar/extractor.js';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Parse JSON, falling back to YAML (a superset people write by hand). */
export function parseStructured(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch {
    // Not JSON: try YAML below.
  }
  try {
    // `yaml` never evaluates tags into code; alias expansion is capped by default.
    return parseYaml(content, { prettyErrors: true });
  } catch (err) {
    const first = (err instanceof Error ? err.message : String(err)).split('\n')[0];
    throw badRequest(`contract content is neither valid JSON nor YAML: ${first}`);
  }
}

/**
 * Validate a contract's content for its kind and compute its declarations.
 *
 * - `typescript`: parsed with the radar extractor (the same code and hashes
 *   the daemon uses). Syntax errors are rejected; the declarations are the
 *   top-level symbols with their signature hashes.
 * - `openapi`, `json-schema`, `event`: JSON or YAML with a plausible shape.
 *   Code cannot be compared with them structurally, so they declare nothing.
 */
export async function analyzeContract(
  kind: ContractKind,
  content: string,
): Promise<ContractDeclaration[]> {
  switch (kind) {
    case 'typescript': {
      const extractor = await loadExtractor();
      const file = extractor.extract(content, 'typescript');
      if (file.hasErrors) {
        throw badRequest('typescript contract has syntax errors', { kind });
      }
      const declarations = file.symbols
        .filter((s) => !s.name.includes('.'))
        .map((s) => ({ name: s.name, kind: s.kind, signatureHash: s.signatureHash }))
        // Code-unit order: stable everywhere, unlike locale collation.
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      if (declarations.length === 0) {
        throw badRequest(
          'typescript contract declares nothing: add the interfaces, types, functions or classes both sides agree on',
        );
      }
      return declarations;
    }
    case 'openapi': {
      const doc = parseStructured(content);
      if (!isPlainObject(doc) || (!('openapi' in doc) && !isPlainObject(doc.paths))) {
        throw badRequest('openapi contract must be an object with an "openapi" field or "paths"');
      }
      return [];
    }
    case 'json-schema': {
      if (!isPlainObject(parseStructured(content))) {
        throw badRequest('json-schema contract must be a JSON Schema object');
      }
      return [];
    }
    case 'event': {
      if (!isPlainObject(parseStructured(content))) {
        throw badRequest('event contract must be an object describing the event payload');
      }
      return [];
    }
  }
}

const unique = <T>(xs: readonly T[]) => [...new Set(xs)];

/** Bindings are repo-relative globs and symbol names; duplicates are dropped. */
export function normalizeBindings(b: ContractBindings | undefined): ContractBindings {
  const paths = unique(b?.paths ?? []);
  for (const p of paths) {
    if (
      p.includes('\\') ||
      p.startsWith('/') ||
      /^[A-Za-z]:/.test(p) ||
      p.split('/').includes('..')
    ) {
      throw badRequest(`binding path "${p}" must be a repo-relative glob with forward slashes`);
    }
  }
  return { paths, symbols: unique(b?.symbols ?? []) };
}

/** Same consumer listed twice (same member and agent) counts once. */
export function dedupeConsumers(list: readonly ContractConsumer[]): ContractConsumer[] {
  const seen = new Set<string>();
  const out: ContractConsumer[] = [];
  for (const c of list) {
    const key = `${c.memberId}|${c.agentId ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ memberId: c.memberId, agentId: c.agentId });
  }
  return out;
}
