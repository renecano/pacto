import { createHash } from 'node:crypto';
import type { Node } from 'web-tree-sitter';
import type { ImportRef, SourceLanguage, SymbolKind } from '@pacto/protocol';

/** A declaration found in one version of a file. Never leaves the laptop as-is. */
export interface ExtractedSymbol {
  /** Qualified name: `fn`, `Class`, `Class.method`. */
  name: string;
  kind: SymbolKind;
  exported: boolean;
  /** Hash of the normalized declaration shape (what consumers depend on). */
  signatureHash: string;
  /** Hash of the whole normalized declaration (shape + implementation). */
  bodyHash: string;
  startLine: number;
  endLine: number;
}

export interface ExtractedFile {
  symbols: ExtractedSymbol[];
  imports: ImportRef[];
  /** The parser found syntax errors; symbols may be incomplete. */
  hasErrors: boolean;
}

const HASH_LENGTH = 24;
export function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, HASH_LENGTH);
}

function kids(node: Node): Node[] {
  return node.children.filter((c): c is Node => c !== null);
}

// ---------------------------------------------------------------------------
// Normalization: a declaration's tokens, independent of formatting, comments,
// quote style, separators and member order of object-like types.
// ---------------------------------------------------------------------------

const UNORDERED = new Set(['interface_body', 'object_type']);
const SEPARATORS = new Set([';', ',']);

/** Normalized token text of a node. */
export function normalize(node: Node | null): string {
  if (!node) return '';
  return collapse(norm(node));
}

function collapse(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function norm(node: Node): string {
  if (node.type === 'comment') return '';
  if (node.type === 'string' || node.type === 'template_string') {
    // 'a' and "a" are the same type/value.
    const inner = kids(node)
      .filter((c) => c.type !== '"' && c.type !== "'" && c.type !== '`')
      .map((c) => c.text)
      .join('');
    return node.type === 'string' ? JSON.stringify(inner) : `\`${inner}\``;
  }
  if (node.childCount === 0) return node.text;
  const children = kids(node);
  if (UNORDERED.has(node.type)) {
    const members = children
      .filter((c) => c.isNamed && c.type !== 'comment')
      .map((c) => collapse(norm(c)))
      .sort();
    return `{ ${members.join(' ; ')} }`;
  }
  const parts: string[] = [];
  for (let i = 0; i < children.length; i++) {
    const c = children[i]!;
    if (c.type === ';') continue;
    // Trailing comma before a closing bracket is formatting, not shape.
    if (c.type === ',' && (i === children.length - 1 || /^[)\]}>]$/.test(children[i + 1]!.type)))
      continue;
    const t = norm(c);
    if (t) parts.push(t);
  }
  return parts.join(' ');
}

function normalizeMany(nodes: (Node | null)[]): string {
  return nodes
    .filter((n): n is Node => n !== null)
    .map((n) => (SEPARATORS.has(n.type) ? '' : normalize(n)))
    .filter(Boolean)
    .join(' ');
}

// ---------------------------------------------------------------------------
// Declarations
// ---------------------------------------------------------------------------

interface RawSymbol {
  name: string;
  kind: SymbolKind;
  exported: boolean;
  signature: string;
  body: string;
  startLine: number;
  endLine: number;
}

function field(node: Node, name: string): Node | null {
  return node.childForFieldName(name);
}

function lines(node: Node): { startLine: number; endLine: number } {
  return { startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1 };
}

/**
 * `async` only changes what callers see when the return type is inferred:
 * `async f(): Promise<T>` and `f(): Promise<T>` have the same type, and a
 * TypeScript contract cannot even write the first form (TS1040 in a
 * declaration). So with an explicit return type it is not part of the
 * signature.
 */
function asyncIsSignature(fn: Node): boolean {
  return field(fn, 'return_type') === null;
}

function functionSignature(node: Node, name: string): string {
  const mods = kids(node)
    .filter((c) => (c.type === 'async' && asyncIsSignature(node)) || c.type === '*')
    .map((c) => c.type);
  return collapse(
    [
      ...mods,
      name,
      normalize(field(node, 'type_parameters')),
      normalize(field(node, 'parameters') ?? field(node, 'parameter')),
      normalize(field(node, 'return_type')),
    ].join(' '),
  );
}

const MEMBER_MODIFIERS = new Set([
  'static',
  'async',
  'readonly',
  'abstract',
  'override',
  'accessibility_modifier',
  'get',
  'set',
  '*',
  '?',
  '!',
  'declare',
]);

function memberName(node: Node): string | null {
  const n = field(node, 'name');
  if (!n) return null;
  if (n.type === 'computed_property_name') return `[${normalize(n)}]`;
  if (n.type === 'string') return JSON.parse(normalize(n)) as string;
  return n.text;
}

function classMembers(body: Node | null, className: string, exported: boolean): RawSymbol[] {
  if (!body) return [];
  const out: RawSymbol[] = [];
  for (const m of kids(body)) {
    const name = memberName(m);
    if (!name) continue;
    const value = field(m, 'value');
    const fnNode =
      value && (value.type === 'arrow_function' || value.type === 'function_expression')
        ? value
        : m;
    const mods = kids(m)
      .filter((c) => MEMBER_MODIFIERS.has(c.type))
      .filter((c) => c.type !== 'async' || asyncIsSignature(fnNode))
      .map((c) => normalize(c))
      .join(' ');
    if (
      m.type === 'method_definition' ||
      m.type === 'abstract_method_signature' ||
      m.type === 'method_signature'
    ) {
      const sig = collapse(`${mods} ${functionSignature(m, name)}`);
      out.push({
        name: `${className}.${name}`,
        kind: 'method',
        exported,
        signature: sig,
        body: collapse(`${sig} ${normalize(field(m, 'body'))}`),
        ...lines(m),
      });
    } else if (m.type === 'public_field_definition' || m.type === 'property_signature') {
      const typeAnn = normalize(field(m, 'type'));
      // An arrow-function property is a method in disguise.
      const isFn =
        value && (value.type === 'arrow_function' || value.type === 'function_expression');
      const sig = collapse(
        `${mods} ${name} ${typeAnn} ${isFn ? functionSignature(value, '=>') : ''}`,
      );
      out.push({
        name: `${className}.${name}`,
        kind: isFn ? 'method' : 'property',
        exported,
        signature: sig,
        body: collapse(`${sig} ${normalize(value)}`),
        ...lines(m),
      });
    }
  }
  return out;
}

function classSymbols(node: Node, exported: boolean, defaultName?: string): RawSymbol[] {
  const nameNode = field(node, 'name');
  const name = nameNode?.text ?? defaultName ?? 'default';
  const members = classMembers(field(node, 'body'), name, exported);
  const heritage = kids(node).find((c) => c.type === 'class_heritage') ?? null;
  const abstract = node.type === 'abstract_class_declaration' ? 'abstract' : '';
  // A class's shape is its heritage plus the shapes of its members.
  const signature = collapse(
    [
      abstract,
      'class',
      name,
      normalize(field(node, 'type_parameters')),
      normalize(heritage),
      ...members.map((m) => m.signature).sort(),
    ].join(' '),
  );
  return [
    {
      name,
      kind: 'class',
      exported,
      signature,
      body: collapse(`${signature} ${members.map((m) => m.body).join(' ')}`),
      ...lines(node),
    },
    ...members,
  ];
}

function variableSymbols(node: Node, exported: boolean): RawSymbol[] {
  const out: RawSymbol[] = [];
  const declKind = kids(node)[0]?.type ?? 'const';
  for (const d of kids(node)) {
    if (d.type !== 'variable_declarator') continue;
    const nameNode = field(d, 'name');
    if (!nameNode) continue;
    const value = field(d, 'value');
    const typeAnn = normalize(field(d, 'type'));
    // Destructuring declares several names; record each with the whole pattern.
    const names =
      nameNode.type === 'identifier'
        ? [nameNode.text]
        : nameNode
            .descendantsOfType(['identifier', 'shorthand_property_identifier_pattern'])
            .filter((n): n is Node => n !== null)
            .map((n) => n.text);
    const isFn =
      value !== null &&
      (value.type === 'arrow_function' ||
        value.type === 'function_expression' ||
        value.type === 'generator_function');
    for (const name of names) {
      let signature: string;
      if (isFn) signature = collapse(`${typeAnn} ${functionSignature(value, name)}`);
      else if (typeAnn) signature = collapse(`${declKind} ${name} ${typeAnn}`);
      // Without a type, an exported constant's value is its contract.
      else if (exported) signature = collapse(`${declKind} ${name} = ${normalize(value)}`);
      else signature = collapse(`${declKind} ${name}`);
      out.push({
        name,
        kind: isFn ? 'function' : 'variable',
        exported,
        signature,
        body: collapse(`${signature} ${normalize(value)}`),
        ...lines(d),
      });
    }
  }
  return out;
}

function declarationSymbols(node: Node, exported: boolean, isDefault = false): RawSymbol[] {
  switch (node.type) {
    case 'function_declaration':
    case 'generator_function_declaration':
    case 'function_signature':
    case 'function_expression':
    case 'generator_function':
    case 'arrow_function': {
      const name = field(node, 'name')?.text ?? (isDefault ? 'default' : null);
      if (!name) return [];
      const signature = functionSignature(node, name);
      return [
        {
          name,
          kind: 'function',
          exported,
          signature,
          body: collapse(`${signature} ${normalize(field(node, 'body'))}`),
          ...lines(node),
        },
      ];
    }
    case 'class_declaration':
    case 'abstract_class_declaration':
    case 'class':
      return classSymbols(node, exported, isDefault ? 'default' : undefined);
    case 'interface_declaration': {
      const name = field(node, 'name')?.text;
      if (!name) return [];
      const signature = collapse(
        [
          'interface',
          name,
          normalize(field(node, 'type_parameters')),
          normalizeMany(kids(node).filter((c) => c.type === 'extends_type_clause')),
          normalize(field(node, 'body')),
        ].join(' '),
      );
      return [{ name, kind: 'interface', exported, signature, body: signature, ...lines(node) }];
    }
    case 'type_alias_declaration': {
      const name = field(node, 'name')?.text;
      if (!name) return [];
      const signature = collapse(
        `type ${name} ${normalize(field(node, 'type_parameters'))} = ${normalize(field(node, 'value'))}`,
      );
      return [{ name, kind: 'type', exported, signature, body: signature, ...lines(node) }];
    }
    case 'enum_declaration': {
      const name = field(node, 'name')?.text;
      if (!name) return [];
      const isConst = kids(node).some((c) => c.type === 'const');
      const signature = collapse(
        `${isConst ? 'const ' : ''}enum ${name} ${normalize(field(node, 'body'))}`,
      );
      return [{ name, kind: 'enum', exported, signature, body: signature, ...lines(node) }];
    }
    case 'lexical_declaration':
    case 'variable_declaration':
      return variableSymbols(node, exported);
    case 'internal_module':
    case 'module': {
      const nameNode = field(node, 'name');
      if (!nameNode) return [];
      const name =
        nameNode.type === 'string' ? (JSON.parse(normalize(nameNode)) as string) : nameNode.text;
      const body = normalize(field(node, 'body'));
      return [
        {
          name,
          kind: 'namespace',
          exported,
          signature: `namespace ${name} ${body}`,
          body: `namespace ${name} ${body}`,
          ...lines(node),
        },
      ];
    }
    case 'ambient_declaration': {
      const inner = kids(node).filter((c) => c.isNamed && c.type !== 'comment');
      return inner.flatMap((c) => declarationSymbols(c, exported));
    }
    default:
      return [];
  }
}

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

function stringValue(node: Node | null): string | null {
  if (!node || node.type !== 'string') return null;
  return JSON.parse(normalize(node)) as string;
}

function importNames(clause: Node): string[] {
  const names: string[] = [];
  for (const c of kids(clause)) {
    if (c.type === 'identifier') names.push('default');
    else if (c.type === 'namespace_import') names.push('*');
    else if (c.type === 'named_imports') {
      for (const s of kids(c)) {
        if (s.type !== 'import_specifier') continue;
        const n = field(s, 'name');
        if (n) names.push(n.type === 'string' ? (JSON.parse(normalize(n)) as string) : n.text);
      }
    }
  }
  return names;
}

function requireImport(declarator: Node): ImportRef | null {
  const value = field(declarator, 'value');
  if (!value || value.type !== 'call_expression') return null;
  if (field(value, 'function')?.text !== 'require') return null;
  const arg = kids(field(value, 'arguments') ?? value).find((c) => c.type === 'string') ?? null;
  const from = stringValue(arg);
  if (!from) return null;
  const pattern = field(declarator, 'name');
  const names =
    pattern?.type === 'object_pattern'
      ? kids(pattern)
          .map((p) =>
            p.type === 'shorthand_property_identifier_pattern'
              ? p.text
              : p.type === 'pair_pattern'
                ? (field(p, 'key')?.text ?? null)
                : null,
          )
          .filter((n): n is string => n !== null)
      : ['*'];
  return { from, names };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function extractFromTree(root: Node): ExtractedFile {
  const raw: RawSymbol[] = [];
  const imports: ImportRef[] = [];
  const reExported = new Set<string>();

  for (const stmt of kids(root)) {
    switch (stmt.type) {
      case 'import_statement': {
        const from = stringValue(field(stmt, 'source'));
        if (!from) break;
        const clause = kids(stmt).find((c) => c.type === 'import_clause');
        imports.push({ from, names: clause ? importNames(clause) : [] });
        break;
      }
      case 'export_statement': {
        const source = stringValue(field(stmt, 'source'));
        const decl = field(stmt, 'declaration');
        const isDefault = kids(stmt).some((c) => c.type === 'default');
        if (source) {
          // `export { a } from './x'` / `export * from './x'` depend on './x'.
          const clause = kids(stmt).find((c) => c.type === 'export_clause');
          const names = clause
            ? kids(clause)
                .filter((s) => s.type === 'export_specifier')
                .map((s) => field(s, 'name')?.text ?? '')
                .filter(Boolean)
            : ['*'];
          imports.push({ from: source, names });
        } else if (decl) {
          raw.push(...declarationSymbols(decl, true, isDefault));
        } else if (isDefault) {
          const value = field(stmt, 'value');
          if (value) {
            const fromExpr = declarationSymbols(value, true, true);
            if (fromExpr.length) raw.push(...fromExpr);
            else if (value.type === 'identifier') reExported.add(value.text);
            else
              raw.push({
                name: 'default',
                kind: 'variable',
                exported: true,
                signature: `default = ${normalize(value)}`,
                body: `default = ${normalize(value)}`,
                ...lines(stmt),
              });
          }
        } else {
          const clause = kids(stmt).find((c) => c.type === 'export_clause');
          for (const s of clause ? kids(clause) : []) {
            if (s.type === 'export_specifier') {
              const n = field(s, 'name');
              if (n) reExported.add(n.text);
            }
          }
        }
        break;
      }
      case 'lexical_declaration':
      case 'variable_declaration':
        for (const d of kids(stmt)) {
          if (d.type !== 'variable_declarator') continue;
          const req = requireImport(d);
          if (req) imports.push(req);
        }
        raw.push(...declarationSymbols(stmt, false));
        break;
      case 'expression_statement':
        break;
      default:
        raw.push(...declarationSymbols(stmt, false));
    }
  }

  // `export { a, b as c }` makes local declarations exported.
  for (const sym of raw) {
    const top = sym.name.split('.')[0]!;
    if (reExported.has(top)) sym.exported = true;
  }

  return { symbols: mergeOverloads(raw), imports, hasErrors: root.hasError };
}

/** Overloads and declaration merging produce several entries per name: fold them. */
function mergeOverloads(raw: RawSymbol[]): ExtractedSymbol[] {
  const byName = new Map<string, RawSymbol[]>();
  for (const s of raw) {
    const list = byName.get(s.name);
    if (list) list.push(s);
    else byName.set(s.name, [s]);
  }
  const out: ExtractedSymbol[] = [];
  for (const [name, list] of byName) {
    const first = list[0]!;
    out.push({
      name,
      kind: first.kind,
      exported: list.some((s) => s.exported),
      signatureHash: hashText(list.map((s) => s.signature).join(' | ')),
      bodyHash: hashText(list.map((s) => s.body).join(' | ')),
      startLine: Math.min(...list.map((s) => s.startLine)),
      endLine: Math.max(...list.map((s) => s.endLine)),
    });
  }
  return out;
}

export function languageForPath(path: string): SourceLanguage | null {
  const m = /\.([a-z]+)$/i.exec(path);
  const ext = m?.[1]?.toLowerCase();
  if (!ext) return null;
  if (path.endsWith('.d.ts')) return 'typescript';
  if (ext === 'ts' || ext === 'mts' || ext === 'cts') return 'typescript';
  if (ext === 'tsx') return 'tsx';
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs' || ext === 'jsx') return 'javascript';
  return null;
}
