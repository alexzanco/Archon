import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';

import {
  OsJailUnavailableError,
  buildSupervisedCommand,
  claimSessionFolder,
  createSessionFolder,
  openSessionFolder,
  parseSupervisorSpec,
  providerSessionsRoot,
  pruneExpiredSessionFolders,
  resolveExecutable,
  resolveSupervisorPath,
  writeSessionMarker,
} from './os-jail';

const tmpRoot = mkdtempSync(join(tmpdir(), 'archon-os-jail-test-'));
const sessionsDir = join(tmpRoot, 'provider-sessions');
const previousSessionsDir = process.env.ARCHON_PROVIDER_SESSIONS_DIR;
process.env.ARCHON_PROVIDER_SESSIONS_DIR = sessionsDir;

afterAll(() => {
  if (previousSessionsDir === undefined) delete process.env.ARCHON_PROVIDER_SESSIONS_DIR;
  else process.env.ARCHON_PROVIDER_SESSIONS_DIR = previousSessionsDir;
  rmSync(tmpRoot, { recursive: true, force: true });
});

const SESSION = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

function writeExecutable(name: string): string {
  const path = join(tmpRoot, name);
  writeFileSync(path, '#!/bin/sh\nexit 0\n');
  chmodSync(path, 0o755);
  return path;
}

function withPath<T>(path: string, run: () => T): T {
  const previous = process.env.PATH;
  process.env.PATH = path;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
}

describe('parseSupervisorSpec', () => {
  test('ignores nodes without an OS jail', () => {
    expect(parseSupervisorSpec(undefined)).toBeUndefined();
    expect(parseSupervisorSpec(true)).toBeUndefined();
    expect(parseSupervisorSpec({ enabled: true })).toBeUndefined();
    expect(parseSupervisorSpec({ os: 'seatbelt', policy_path: 'p', supervisor_bin: 's' })).toBe(
      undefined
    );
  });

  test('parses a bwrap node and defaults to fail-closed', () => {
    expect(parseSupervisorSpec({ os: 'bwrap', policy_path: '/p', supervisor_bin: 'sup' })).toEqual({
      policyPath: '/p',
      supervisorBin: 'sup',
      failClosed: true,
    });
    expect(
      parseSupervisorSpec({
        os: 'bwrap',
        policy_path: '/p',
        supervisor_bin: 'sup',
        fail_closed: false,
      })?.failClosed
    ).toBe(false);
  });

  test.each(['policy_path', 'supervisor_bin'] as const)('requires %s', missing => {
    const sandbox: Record<string, unknown> = {
      os: 'bwrap',
      policy_path: '/p',
      supervisor_bin: 'sup',
    };
    delete sandbox[missing];
    expect(() => parseSupervisorSpec(sandbox)).toThrow(OsJailUnavailableError);
    sandbox[missing] = '';
    expect(() => parseSupervisorSpec(sandbox)).toThrow(OsJailUnavailableError);
  });

  test('uses the caller error type', () => {
    class CustomError extends Error {}
    expect(() => parseSupervisorSpec({ os: 'bwrap' }, m => new CustomError(m))).toThrow(
      CustomError
    );
  });
});

describe('resolveExecutable', () => {
  test('accepts an existing explicit path and rejects a missing one', () => {
    const bin = writeExecutable('explicit-sup');
    expect(resolveExecutable(bin)).toBe(bin);
    expect(resolveExecutable(join(tmpRoot, 'missing-sup'))).toBeUndefined();
  });

  test('looks a bare name up on PATH', () => {
    const bin = writeExecutable('on-path-sup');
    expect(withPath(`/nonexistent:${tmpRoot}`, () => resolveExecutable('on-path-sup'))).toBe(bin);
    expect(withPath('/nonexistent', () => resolveExecutable('on-path-sup'))).toBeUndefined();
  });
});

describe('resolveSupervisorPath', () => {
  test('fails closed when the supervisor cannot be found', () => {
    expect(() =>
      withPath('/nonexistent', () =>
        resolveSupervisorPath({ policyPath: '/p', supervisorBin: 'absent', failClosed: true })
      )
    ).toThrow(/supervisor binary absent is unavailable/);
  });

  test('returns undefined when the spec is not fail-closed', () => {
    expect(
      withPath('/nonexistent', () =>
        resolveSupervisorPath({ policyPath: '/p', supervisorBin: 'absent', failClosed: false })
      )
    ).toBeUndefined();
  });
});

describe('buildSupervisedCommand', () => {
  test('follows the supervisor contract order', () => {
    expect(
      buildSupervisedCommand({
        supervisorPath: '/bin/sup',
        policyPath: '/p.json',
        captureRoot: '/c',
        reuseCaptureRoot: true,
        extraArgs: ['--pass-env', 'TOKEN'],
        binary: '/bin/cli',
        args: ['--print', 'hi'],
      })
    ).toEqual({
      command: '/bin/sup',
      args: [
        'run',
        '--policy',
        '/p.json',
        '--capture-root',
        '/c',
        '--reuse-capture-root',
        '--pass-env',
        'TOKEN',
        '--',
        '/bin/cli',
        '--print',
        'hi',
      ],
    });
  });

  test('omits --reuse-capture-root on a fresh capture', () => {
    const { args } = buildSupervisedCommand({
      supervisorPath: '/bin/sup',
      policyPath: '/p.json',
      captureRoot: '/c',
      reuseCaptureRoot: false,
      extraArgs: [],
      binary: '/bin/cli',
      args: [],
    });
    expect(args).toEqual(['run', '--policy', '/p.json', '--capture-root', '/c', '--', '/bin/cli']);
  });
});

describe('session folders', () => {
  test('roots under ARCHON_PROVIDER_SESSIONS_DIR, then ARCHON_HOME', () => {
    expect(providerSessionsRoot('demo')).toBe(join(sessionsDir, 'demo'));
    expect(statSync(join(sessionsDir, 'demo')).mode & 0o777).toBe(0o700);
    const home = join(tmpRoot, 'archon-home');
    const previousHome = process.env.ARCHON_HOME;
    delete process.env.ARCHON_PROVIDER_SESSIONS_DIR;
    process.env.ARCHON_HOME = home;
    try {
      expect(providerSessionsRoot('demo')).toBe(join(home, 'provider-sessions', 'demo'));
    } finally {
      process.env.ARCHON_PROVIDER_SESSIONS_DIR = sessionsDir;
      if (previousHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = previousHome;
    }
  });

  test('creates a named folder and opens it by session id', () => {
    const directory = createSessionFolder('named', SESSION);
    expect(directory).toBe(join(sessionsDir, 'named', SESSION));
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    mkdirSync(join(directory, 'author-home'));
    writeSessionMarker(directory, '/repo');
    expect(openSessionFolder('named', SESSION, '/repo', 'Demo session')).toBe(directory);
    expect(() => openSessionFolder('named', SESSION, '/other', 'Demo session')).toThrow(
      'Demo session 0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d belongs to a different working directory'
    );
  });

  test('refuses a missing, unmarked, HOME-less or malformed session', () => {
    expect(() => openSessionFolder('refuse', SESSION, '/repo', 'Demo session')).toThrow(
      /no retained capture root or has expired/
    );
    const directory = createSessionFolder('refuse', SESSION);
    expect(() => openSessionFolder('refuse', SESSION, '/repo', 'Demo session')).toThrow(
      /no retained capture root or has expired/
    );
    writeSessionMarker(directory, '/repo');
    expect(() => openSessionFolder('refuse', SESSION, '/repo', 'Demo session')).toThrow(
      /no reusable isolated HOME/
    );
    expect(() => openSessionFolder('refuse', '../escape', '/repo', 'Demo session')).toThrow(
      'Invalid Demo session ID: ../escape'
    );
  });

  test('renames a pending folder once the session id is known', () => {
    const pending = createSessionFolder('claim');
    expect(pending).toMatch(/\/claim\/\.pending-[^/]+$/);
    writeFileSync(join(pending, 'log'), 'x');
    const claimed = claimSessionFolder('claim', pending, SESSION);
    expect(claimed).toBe(join(sessionsDir, 'claim', SESSION));
    expect(existsSync(pending)).toBe(false);
    expect(existsSync(join(claimed as string, 'log'))).toBe(true);
  });

  test('reports a failed rename instead of throwing', () => {
    const pending = createSessionFolder('claim-fail');
    const occupied = createSessionFolder('claim-fail', SESSION);
    writeFileSync(join(occupied, 'taken'), '');
    expect(claimSessionFolder('claim-fail', pending, SESSION)).toBeUndefined();
    expect(claimSessionFolder('claim-fail', pending, 'not-a-uuid')).toBeUndefined();
    expect(existsSync(pending)).toBe(true);
  });

  test('prunes only expired folders below the provider root', () => {
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const expired = createSessionFolder('prune', SESSION);
    const fresh = createSessionFolder('prune');
    const sibling = createSessionFolder('prune-sibling', SESSION);
    const outside = join(tmpRoot, 'outside-root');
    mkdirSync(outside);
    for (const directory of [expired, sibling, outside]) utimesSync(directory, old, old);
    pruneExpiredSessionFolders('prune');
    expect(existsSync(expired)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(sibling)).toBe(true);
    expect(existsSync(outside)).toBe(true);
  });
});
