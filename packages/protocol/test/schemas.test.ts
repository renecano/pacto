import { describe, expect, it } from 'vitest';
import {
  CheckEditRequest,
  ClientFrame,
  CreateClaimRequest,
  Id,
  RadarReport,
  RepoPath,
  ServerFrame,
  TaskChange,
  UpdateTaskRequest,
} from '../src/index.js';

describe('primitives', () => {
  it('validates ids', () => {
    expect(Id.safeParse('tsk_abc123').success).toBe(true);
    expect(Id.safeParse('tsk-abc').success).toBe(false);
    expect(Id.safeParse("tsk_1' OR 1=1").success).toBe(false);
  });
  it('only accepts repo-relative POSIX paths', () => {
    expect(RepoPath.safeParse('src/a.ts').success).toBe(true);
    expect(RepoPath.safeParse('src\\a.ts').success).toBe(false);
    expect(RepoPath.safeParse('/etc/passwd').success).toBe(false);
    expect(RepoPath.safeParse('C:/x.ts').success).toBe(false);
    expect(RepoPath.safeParse('src/../../x').success).toBe(false);
  });
});

describe('requests', () => {
  it('rejects empty updates', () => {
    expect(UpdateTaskRequest.safeParse({}).success).toBe(false);
    expect(UpdateTaskRequest.safeParse({ expectedVersion: 2 }).success).toBe(false);
    expect(UpdateTaskRequest.safeParse({ status: 'done', expectedVersion: 2 }).success).toBe(true);
    expect(TaskChange.safeParse({}).success).toBe(false);
  });
  it('bounds claim TTLs', () => {
    expect(
      CreateClaimRequest.safeParse({ kind: 'path', pattern: 'src/**', ttlMinutes: 30 }).success,
    ).toBe(true);
    expect(
      CreateClaimRequest.safeParse({ kind: 'path', pattern: 'src/**', ttlMinutes: 0 }).success,
    ).toBe(false);
  });
  it('radar reports carry symbols and paths, never file contents', () => {
    const report = {
      clientId: 'client-12345678',
      files: [
        {
          path: 'src/api.ts',
          status: 'modified',
          previousPath: null,
          language: 'typescript',
          symbols: [
            {
              name: 'getUser',
              kind: 'function',
              exported: true,
              change: 'modified',
              signatureChanged: true,
              signatureHash: 'a'.repeat(16),
              previousSignatureHash: 'b'.repeat(16),
            },
          ],
          imports: [{ from: './types', names: ['User'] }],
          content: 'export function getUser() {}',
        },
      ],
      generatedAt: 1,
    };
    const parsed = RadarReport.parse(report);
    // Unknown keys such as `content` are stripped by the schema.
    expect(JSON.stringify(parsed)).not.toContain('export function');
  });
  it('check-edit sends hashes only', () => {
    const parsed = CheckEditRequest.parse({
      path: 'src/a.ts',
      symbols: [
        {
          name: 'A',
          kind: 'type',
          exported: true,
          signatureHash: 'c'.repeat(16),
          previousSignatureHash: null,
        },
      ],
      newContent: 'secret',
    });
    expect(JSON.stringify(parsed)).not.toContain('secret');
  });
});

describe('ws frames', () => {
  it('parses client and server frames', () => {
    expect(ClientFrame.parse({ type: 'auth', token: 'pm_0123456789', lastSeq: 3 }).type).toBe(
      'auth',
    );
    expect(ClientFrame.safeParse({ type: 'auth', token: 'x' }).success).toBe(false);
    expect(ServerFrame.parse({ type: 'pong', t: 1 }).type).toBe('pong');
    expect(ServerFrame.safeParse({ type: 'nope' }).success).toBe(false);
  });
});
