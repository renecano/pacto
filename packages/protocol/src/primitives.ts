import { z } from 'zod';

/** Milliseconds since the Unix epoch. */
export const Timestamp = z.number().int().nonnegative();
export type Timestamp = z.infer<typeof Timestamp>;

/** Server-assigned identifier, e.g. `tsk_8f2k...`. */
export const Id = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[a-z]+_[A-Za-z0-9]+$/, 'invalid id');
export type Id = z.infer<typeof Id>;

/** Prefixes used for every identifier kind. Ids are opaque to clients. */
export const ID_PREFIX = {
  room: 'room',
  member: 'mem',
  agent: 'agt',
  task: 'tsk',
  handoff: 'hof',
  question: 'qst',
  claim: 'clm',
  contract: 'ctr',
  proposal: 'prp',
  message: 'msg',
  taskChange: 'tcr',
  alert: 'alr',
  event: 'evt',
} as const;
export type IdKind = keyof typeof ID_PREFIX;

/** Repo-relative path, always with forward slashes and never absolute. */
export const RepoPath = z
  .string()
  .min(1)
  .max(1024)
  .refine((p) => !p.includes('\\'), 'paths must use forward slashes')
  .refine((p) => !p.startsWith('/') && !/^[A-Za-z]:/.test(p), 'paths must be repo-relative')
  .refine((p) => !p.split('/').includes('..'), 'paths must not escape the repo');
export type RepoPath = z.infer<typeof RepoPath>;

export const LIMITS = {
  nameLength: 80,
  titleLength: 200,
  textLength: 8_000,
  contractContentLength: 200_000,
  filesPerReport: 2_000,
  symbolsPerFile: 1_000,
  importsPerFile: 500,
  dependsOn: 50,
  consumers: 50,
  bindings: 200,
  eventPage: 500,
} as const;

export const ShortName = z.string().trim().min(1).max(LIMITS.nameLength);
export const Title = z.string().trim().min(1).max(LIMITS.titleLength);
export const Text = z.string().max(LIMITS.textLength);

/** Who performed an action. Agents always act on behalf of a human member. */
export const ActorRef = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('member'), memberId: Id }),
  z.object({ kind: z.literal('agent'), agentId: Id, memberId: Id }),
  z.object({ kind: z.literal('system') }),
]);
export type ActorRef = z.infer<typeof ActorRef>;
