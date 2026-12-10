import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';

import {
  OsJailUnavailableError,
  buildSupervisedCommand,
  parseSupervisorSpec,
  resolveExecutable,
  resolveSupervisorPath,
} from './os-jail';

const tmpRoot = mkdtempSync(join(tmpdir(), 'archon-os-jail-test-'));

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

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
