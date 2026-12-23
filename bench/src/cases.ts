/**
 * Benchmark cases. Each one is what two or three teammates' agents do at the
 * same time on the fixture app (bench/fixture), written as Claude Code `Edit`
 * tool inputs: `old_string` must occur exactly once, `new_string` replaces it.
 *
 * The ground truth is NOT taken from `expect`: the runner computes it (see
 * truth.ts) by combining every edit on the base code. `expect` only guards
 * the fixture: if the computed truth differs, the run fails loudly.
 */

export type ClientName = 'ana' | 'beto' | 'carla';
export type Truth = 'conflict' | 'independent';
export type ScenarioId = 'api-desalineada' | 'mismo-simbolo' | 'sin-conflicto';

export interface Edit {
  file: string;
  old: string;
  new: string;
}

export interface Step {
  client: ClientName;
  /** What the agent is doing, for the report. */
  intent: string;
  edits: Edit[];
}

export interface ContractSetup {
  name: string;
  owner: ClientName;
  consumers: ClientName[];
  content: string;
  paths: string[];
}

export interface BenchCase {
  id: string;
  scenario: ScenarioId;
  title: string;
  expect: Truth;
  /** Why the case is in the bench, including when Pacto is expected to fail. */
  note: string;
  contract?: ContractSetup;
  /** In order. The last step is the one that completes the situation. */
  steps: Step[];
}

export const SCENARIOS: Record<ScenarioId, string> = {
  'api-desalineada': 'Front y back desalineados en la API',
  'mismo-simbolo': 'Dos agentes editan el mismo símbolo',
  'sin-conflicto': 'Archivos o símbolos distintos, sin conflicto real (falsas alarmas)',
};

const USERS_CONTRACT = `export interface User {
  id: string;
  name: string;
  email: string;
}
export function getUser(id: string): Promise<User>;
`;

const GET_USER_BY_NUMBER: Step = {
  client: 'beto',
  intent: 'cambia getUser para recibir el id numérico de la nueva tabla',
  edits: [
    {
      file: 'src/api/users.ts',
      old: 'export async function getUser(id: string): Promise<User> {\n  const row = await db.users.find(id);',
      new: 'export async function getUser(id: number): Promise<User> {\n  const row = await db.users.find(String(id));',
    },
  ],
};

export const CASES: BenchCase[] = [
  // ------------------------------------------------------------ API misalignment
  {
    id: '1a-contrato-renombra-campo',
    scenario: 'api-desalineada',
    title: 'El back renombra un campo del contrato mientras el front empieza a usarlo',
    expect: 'conflict',
    note: 'Cada rama compila sola; juntas, el front lee user.name, que ya no existe. Git las fusiona sin conflicto.',
    contract: {
      name: 'users-api',
      owner: 'beto',
      consumers: ['ana'],
      content: USERS_CONTRACT,
      paths: ['src/api/users.ts'],
    },
    steps: [
      {
        client: 'ana',
        intent: 'muestra el nombre en el perfil',
        edits: [
          {
            file: 'src/web/profile.ts',
            old: '  return `<p>${user.email}</p>`;',
            new: '  return `<h1>${user.name}</h1><p>${user.email}</p>`;',
          },
        ],
      },
      {
        client: 'beto',
        intent: 'renombra name a fullName',
        edits: [
          {
            file: 'src/api/users.ts',
            old: '  name: string;\n  email: string;\n}',
            new: '  fullName: string;\n  email: string;\n}',
          },
          {
            file: 'src/api/users.ts',
            old: 'const user = { id: row.id, name: row.name, email: row.email };',
            new: 'const user = { id: row.id, fullName: row.name, email: row.email };',
          },
          {
            file: 'src/api/users.ts',
            old: '({ id: r.id, name: r.name, email: r.email })',
            new: '({ id: r.id, fullName: r.name, email: r.email })',
          },
          {
            file: 'src/api/users.ts',
            old: 'return user.name.trim();',
            new: 'return user.fullName.trim();',
          },
        ],
      },
    ],
  },
  {
    id: '1b-firma-cambia-consumidor-activo',
    scenario: 'api-desalineada',
    title: 'El back cambia la firma de getUser mientras el front empieza a llamarla (sin contrato)',
    expect: 'conflict',
    note: 'Sin contrato: lo detecta la regla de dependencias, porque el archivo del front importa getUser y también tiene cambios.',
    steps: [
      {
        client: 'ana',
        intent: 'carga el perfil desde la API',
        edits: [
          {
            file: 'src/web/profile.ts',
            old: "import type { User } from '../api/users';",
            new: "import { getUser, type User } from '../api/users';",
          },
          {
            file: 'src/web/profile.ts',
            old: 'export function renderProfile(user: User): string {',
            new: 'export async function loadProfile(id: string): Promise<string> {\n  return renderProfile(await getUser(id));\n}\n\nexport function renderProfile(user: User): string {',
          },
        ],
      },
      GET_USER_BY_NUMBER,
    ],
  },
  {
    id: '1c-firma-cambia-import-con-alias',
    scenario: 'api-desalineada',
    title: 'Igual que 1b, pero el front importa con el alias @/ de tsconfig',
    expect: 'conflict',
    note: 'El front importa con el alias `@/api/users` de tsconfig. El daemon traduce el alias a una ruta relativa con el tsconfig del repo, así que la regla de dependencias lo conecta (antes de esta versión era un falso negativo).',
    steps: [
      {
        client: 'ana',
        intent: 'carga la tarjeta desde la API',
        edits: [
          {
            file: 'src/web/card.ts',
            old: "import type { User } from '@/api/users';",
            new: "import { getUser, type User } from '@/api/users';",
          },
          {
            file: 'src/web/card.ts',
            old: 'export function renderCard(user: User): string {',
            new: 'export async function loadCard(id: string): Promise<string> {\n  return renderCard(await getUser(id));\n}\n\nexport function renderCard(user: User): string {',
          },
        ],
      },
      GET_USER_BY_NUMBER,
    ],
  },

  {
    id: '1d-firma-cambia-via-barrel',
    scenario: 'api-desalineada',
    title: 'Igual que 1b, pero el front importa desde un barrel (`../api`, que reexporta users)',
    expect: 'conflict',
    note: 'Falso negativo esperado (límite de v1): el radar no sigue reexportaciones (`export * from`), así que no une el import del barrel con el archivo que cambia.',
    steps: [
      {
        client: 'ana',
        intent: 'carga el encabezado desde la API',
        edits: [
          {
            file: 'src/web/header.ts',
            old: "import type { User } from '../api';",
            new: "import { getUser, type User } from '../api';",
          },
          {
            file: 'src/web/header.ts',
            old: 'export function renderHeader(user: User): string {',
            new: 'export async function loadHeader(id: string): Promise<string> {\n  return renderHeader(await getUser(id));\n}\n\nexport function renderHeader(user: User): string {',
          },
        ],
      },
      GET_USER_BY_NUMBER,
    ],
  },

  // ------------------------------------------------------------ same symbol
  {
    id: '2a-misma-linea-misma-funcion',
    scenario: 'mismo-simbolo',
    title: 'Dos agentes cambian la misma línea de getUser',
    expect: 'conflict',
    note: 'Conflicto textual clásico: git lo ve, pero recién en el merge.',
    steps: [
      {
        client: 'ana',
        intent: 'falla explícitamente si no existe',
        edits: [
          {
            file: 'src/api/users.ts',
            old: '  const row = await db.users.find(id);\n  const user',
            new: '  const row = await db.users.findOrFail(id);\n  const user',
          },
        ],
      },
      {
        client: 'beto',
        intent: 'agrega caché',
        edits: [
          {
            file: 'src/api/users.ts',
            old: '  const row = await db.users.find(id);\n  const user',
            new: '  const row = cache.get(id) ?? (await db.users.find(id));\n  const user',
          },
        ],
      },
    ],
  },
  {
    id: '2b-mismo-metodo-de-clase',
    scenario: 'mismo-simbolo',
    title: 'Dos agentes cambian la misma línea de Cart.addItem',
    expect: 'conflict',
    note: 'Lo mismo dentro de una clase: el radar trabaja por método.',
    steps: [
      {
        client: 'ana',
        intent: 'normaliza espacios del sku',
        edits: [
          {
            file: 'src/api/cart.ts',
            old: 'const existing = this.items.find((i) => i.sku === sku);',
            new: 'const existing = this.items.find((i) => i.sku === sku.trim());',
          },
        ],
      },
      {
        client: 'beto',
        intent: 'compara sku sin mayúsculas',
        edits: [
          {
            file: 'src/api/cart.ts',
            old: 'const existing = this.items.find((i) => i.sku === sku);',
            new: 'const existing = this.items.find((i) => i.sku.toLowerCase() === sku.toLowerCase());',
          },
        ],
      },
    ],
  },
  {
    id: '2c-mismo-tipo-campos-distintos',
    scenario: 'mismo-simbolo',
    title: 'Dos agentes agregan campos opcionales distintos a User en el mismo lugar',
    expect: 'independent',
    note: 'Falso positivo esperado de ambos: git ve conflicto textual (misma posición) y Pacto ve dos cambios de firma de User. Combinados, compilan.',
    steps: [
      {
        client: 'ana',
        intent: 'agrega avatarUrl',
        edits: [
          {
            file: 'src/api/users.ts',
            old: '  email: string;\n',
            new: '  email: string;\n  avatarUrl?: string;\n',
          },
        ],
      },
      {
        client: 'beto',
        intent: 'agrega phone',
        edits: [
          {
            file: 'src/api/users.ts',
            old: '  email: string;\n',
            new: '  email: string;\n  phone?: string;\n',
          },
        ],
      },
    ],
  },

  {
    id: '2d-misma-linea-en-python',
    scenario: 'mismo-simbolo',
    title: 'Dos agentes cambian la misma línea de una función de Python',
    expect: 'conflict',
    note: 'Falso negativo esperado (límite de v1): el radar solo analiza TS/JS; de un .py solo ve que el archivo cambió, sin símbolos. Git sí lo ve en el merge.',
    steps: [
      {
        client: 'ana',
        intent: 'excluye órdenes canceladas',
        edits: [
          {
            file: 'src/ml/score.py',
            old: '    total = sum(o["qty"] * o["price_cents"] for o in orders)',
            new: '    total = sum(o["qty"] * o["price_cents"] for o in orders if not o.get("cancelled"))',
          },
        ],
      },
      {
        client: 'beto',
        intent: 'aplica descuentos',
        edits: [
          {
            file: 'src/ml/score.py',
            old: '    total = sum(o["qty"] * o["price_cents"] for o in orders)',
            new: '    total = sum(o["qty"] * (o["price_cents"] - o.get("discount_cents", 0)) for o in orders)',
          },
        ],
      },
    ],
  },

  // ------------------------------------------------------------ no real conflict
  {
    id: '3a-archivos-distintos',
    scenario: 'sin-conflicto',
    title: 'Tres agentes, tres archivos distintos',
    expect: 'independent',
    note: 'El caso más común en una hackatón: no debe sonar nada.',
    steps: [
      {
        client: 'ana',
        intent: 'evita índices negativos en truncate',
        edits: [
          {
            file: 'src/lib/format.ts',
            old: 'return `${text.slice(0, max - 1)}…`;',
            new: 'return `${text.slice(0, Math.max(0, max - 1))}…`;',
          },
        ],
      },
      {
        client: 'beto',
        intent: 'ids de orden más cortos',
        edits: [
          {
            file: 'src/api/orders.ts',
            old: 'const order = { id: `ord_${Date.now()}`, userId, items };',
            new: 'const order = { id: `ord_${Date.now().toString(36)}`, userId, items };',
          },
        ],
      },
      {
        client: 'carla',
        intent: 'limita el tamaño de los campos',
        edits: [
          {
            file: 'src/lib/validate.ts',
            old: 'return value.trim().length > 0;',
            new: 'return value.trim().length > 0 && value.length < 10_000;',
          },
        ],
      },
    ],
  },
  {
    id: '3b-mismo-archivo-funciones-lejanas',
    scenario: 'sin-conflicto',
    title: 'Mismo archivo, funciones distintas y separadas',
    expect: 'independent',
    note: 'Granularidad de símbolo: el mismo archivo no es motivo de alerta.',
    steps: [
      {
        client: 'ana',
        intent: 'colapsa guiones repetidos en slugify',
        edits: [
          {
            file: 'src/lib/format.ts',
            old: ".replace(/^-|-$/g, '');",
            new: ".replace(/^-+|-+$/g, '');",
          },
        ],
      },
      {
        client: 'beto',
        intent: 'evita índices negativos en truncate',
        edits: [
          {
            file: 'src/lib/format.ts',
            old: 'return `${text.slice(0, max - 1)}…`;',
            new: 'return `${text.slice(0, Math.max(0, max - 1))}…`;',
          },
        ],
      },
    ],
  },
  {
    id: '3c-mismo-archivo-lineas-adyacentes',
    scenario: 'sin-conflicto',
    title: 'Funciones distintas en líneas contiguas (más un tercer agente en otro archivo)',
    expect: 'independent',
    note: 'Git marca conflicto por cercanía de líneas aunque los cambios son independientes; Pacto compara símbolos.',
    steps: [
      {
        client: 'ana',
        intent: 'agrega la moneda',
        edits: [
          {
            file: 'src/lib/format.ts',
            old: 'export const formatMoney = (cents: number): string => `$${(cents / 100).toFixed(2)}`;',
            new: 'export const formatMoney = (cents: number): string => `$${(cents / 100).toFixed(2)} MXN`;',
          },
        ],
      },
      {
        client: 'carla',
        intent: 'valida dominios con al menos dos letras',
        edits: [
          {
            file: 'src/lib/validate.ts',
            old: 'return /^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(value);',
            new: 'return /^[^@\\s]+@[^@\\s]+\\.[^@\\s]{2,}$/.test(value);',
          },
        ],
      },
      {
        client: 'beto',
        intent: 'formato de fecha local',
        edits: [
          {
            file: 'src/lib/format.ts',
            old: 'export const formatDate = (d: Date): string => d.toISOString().slice(0, 10);',
            new: "export const formatDate = (d: Date): string => d.toLocaleDateString('es-MX');",
          },
        ],
      },
    ],
  },
  {
    id: '3d-misma-funcion-lineas-separadas',
    scenario: 'sin-conflicto',
    title: 'Misma función, líneas distintas que git fusiona y compilan',
    expect: 'independent',
    note: 'Falso positivo esperado de Pacto: avisa porque dos personas cambian getUser a la vez, aunque git fusiona limpio.',
    steps: [
      {
        client: 'ana',
        intent: 'falla explícitamente si no existe',
        edits: [
          {
            file: 'src/api/users.ts',
            old: '  const row = await db.users.find(id);\n  const user',
            new: '  const row = await db.users.findOrFail(id);\n  const user',
          },
        ],
      },
      {
        client: 'beto',
        intent: 'congela el objeto devuelto',
        edits: [
          {
            file: 'src/api/users.ts',
            old: '  return user;\n}',
            new: '  return Object.freeze(user);\n}',
          },
        ],
      },
    ],
  },
];
