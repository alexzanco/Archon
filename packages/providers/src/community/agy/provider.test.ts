import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';

import type { MessageChunk, SendQueryOptions } from '../../types';
import { OsJailUnavailableError } from '../shared/os-jail';
import { assertModelPinHonoured } from './checks';
import { AgyProvider } from './provider';
import { readAgyToolChunksFromTranscript } from './transcript-tools';

const tmpRoot = mkdtempSync(join(tmpdir(), 'archon-agy-provider-'));
const sessionsDir = join(tmpRoot, 'provider-sessions');
const previousSessionsDir = process.env.ARCHON_PROVIDER_SESSIONS_DIR;
process.env.ARCHON_PROVIDER_SESSIONS_DIR = sessionsDir;

afterAll(() => {
  if (previousSessionsDir === undefined) delete process.env.ARCHON_PROVIDER_SESSIONS_DIR;
  else process.env.ARCHON_PROVIDER_SESSIONS_DIR = previousSessionsDir;
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('AgyProvider', () => {
  test('replays the sanitized July 23 native transcript including string BypassSandbox metadata', async () => {
    const fixture = join(import.meta.dir, '__fixtures__', 'sanitized-july23-transcript_full.jsonl');
    const chunks = await readAgyToolChunksFromTranscript(fixture);
    // Sanitized fixture: 13 representative calls (not the original 63); the
    // string-valued permission metadata is parser data, not a namespace escape.
    expect(chunks.filter(chunk => chunk.type === 'tool')).toHaveLength(13);
    expect(chunks.filter(chunk => chunk.type === 'tool_result')).toHaveLength(13);
    expect(chunks[0]).toMatchObject({ type: 'tool', toolName: 'List Dir' });
  });

  test('spawns agy --print with supported options', async () => {
    const fakeAgy = writeExecutable(
      'agy-args',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$AGY_ARGS_FILE"\nprintf "%s" "hello from agy"\n'
    );
    const argsFile = join(tmpRoot, 'args.txt');
    const provider = new AgyProvider();

    const chunks = await collect(
      provider.sendQuery('Say hello', tmpRoot, undefined, {
        env: { AGY_ARGS_FILE: argsFile },
        assistantConfig: {
          agyBinaryPath: fakeAgy,
          model: 'Gemini 3.1 Pro (High)',
          printTimeout: '10s',
          sandbox: true,
          dangerouslySkipPermissions: true,
          transcriptToolEvents: false,
          additionalDirectories: ['/extra/config'],
        },
        nodeConfig: {
          additionalDirectories: ['/extra/node'],
        },
      })
    );

    expect(chunks).toEqual([{ type: 'assistant', content: 'hello from agy' }, { type: 'result' }]);
    expect(readFileSync(argsFile, 'utf8').trim().split('\n')).toEqual([
      '--print',
      'Say hello',
      '--model',
      'Gemini 3.1 Pro (High)',
      '--print-timeout',
      '10s',
      '--sandbox',
      '--dangerously-skip-permissions',
      '--log-file',
      expect.stringMatching(/\/provider-sessions\/agy\/\.pending-[^/]+\/agy\.log$/),
      '--add-dir',
      '/extra/config',
      '--add-dir',
      '/extra/node',
    ]);
  });

  test('uses prompt augmentation and best-effort JSON parse for output_format', async () => {
    const fakeAgy = writeExecutable(
      'agy-json',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n---ARG---\\n" "$arg"; done > "$AGY_ARGS_FILE"\nprintf "%s" "Result: {\\"ok\\":true}"\n'
    );
    const argsFile = join(tmpRoot, 'json-args.txt');
    const provider = new AgyProvider();

    const chunks = await collect(
      provider.sendQuery('Return status', tmpRoot, undefined, {
        env: { AGY_ARGS_FILE: argsFile },
        assistantConfig: { agyBinaryPath: fakeAgy, transcriptToolEvents: false },
        outputFormat: {
          type: 'json_schema',
          schema: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
            required: ['ok'],
          },
        },
      })
    );

    expect(chunks[0]).toEqual({ type: 'assistant', content: 'Result: {"ok":true}' });
    expect(chunks[1]).toEqual({ type: 'result', structuredOutput: { ok: true } });
    expect(readFileSync(argsFile, 'utf8')).toContain('CRITICAL: Respond with ONLY a JSON object');
  });

  test('fails clearly when AGY reports an auth failure', async () => {
    const fakeAgy = writeExecutable(
      'agy-auth',
      '#!/bin/sh\necho "Authentication required. Please sign in to Antigravity." >&2\nexit 1\n'
    );
    const provider = new AgyProvider();

    await expect(
      collect(
        provider.sendQuery('hello', tmpRoot, undefined, {
          assistantConfig: { agyBinaryPath: fakeAgy, transcriptToolEvents: false },
        })
      )
    ).rejects.toThrow('AGY is not logged in');
  });

  test('node options override config model and sandbox values', async () => {
    const fakeAgy = writeExecutable(
      'agy-node-overrides',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$AGY_ARGS_FILE"\n'
    );
    const argsFile = join(tmpRoot, 'node-overrides-args.txt');
    const provider = new AgyProvider();

    await collect(
      provider.sendQuery('Prompt', tmpRoot, undefined, {
        env: { AGY_ARGS_FILE: argsFile },
        assistantConfig: {
          agyBinaryPath: fakeAgy,
          model: 'Gemini 3.5 Flash (High)',
          sandbox: true,
          transcriptToolEvents: false,
        },
        nodeConfig: {
          model: 'Gemini 3.1 Pro (High)',
          sandbox: false,
          printTimeout: '1m0s',
        },
      })
    );

    expect(readFileSync(argsFile, 'utf8').trim().split('\n')).toEqual([
      '--print',
      'Prompt',
      '--model',
      'Gemini 3.1 Pro (High)',
      '--print-timeout',
      '1m0s',
      '--log-file',
      expect.stringMatching(/\/provider-sessions\/agy\/\.pending-[^/]+\/agy\.log$/),
    ]);
  });

  test('prefixes an OS-jailed node with the sandbox supervisor', async () => {
    const fakeAgy = writeExecutable('agy-jailed', '#!/bin/sh\nprintf "%s" "unreachable"\n');
    const fakeBwrap = writeExecutable(
      'supervisor-args',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$SUPERVISOR_ARGS_FILE"\nprintf "%s" "jailed"\n'
    );
    const policy = join(tmpRoot, 'stage-policy.json');
    const argsFile = join(tmpRoot, 'supervisor-args.txt');
    writeFileSync(policy, '{}');
    const chunks = await collect(
      new AgyProvider().sendQuery('jail me', tmpRoot, undefined, {
        env: { SUPERVISOR_ARGS_FILE: argsFile },
        assistantConfig: { agyBinaryPath: fakeAgy, transcriptToolEvents: false },
        nodeConfig: {
          sandbox: {
            os: 'bwrap',
            policy_path: policy,
            supervisor_bin: fakeBwrap,
            fail_closed: true,
          },
        },
      })
    );
    expect(chunks).toEqual([{ type: 'assistant', content: 'jailed' }, { type: 'result' }]);
    const supervisorArgs = readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(supervisorArgs).toContain('run');
    expect(supervisorArgs).toContain('--policy');
    expect(supervisorArgs).toContain(policy);
    expect(supervisorArgs).toContain('--');
    expect(supervisorArgs).toContain(fakeAgy);
    expect(supervisorArgs).not.toContain('--sandbox');
  });

  test('accepts the bootstrap fallback when AGY later resolves the pin', () => {
    // Verbatim from run 670d7c62, where the pin WAS honoured. The fallback fires
    // before auth, when the jailed HOME still has no cached model list; treating
    // it alone as a downgrade discarded a correct artifact.
    const honoured = [
      'I0806 21:58:04.417746 resolver.go:85] Model ID gemini-3.6-flash-medium not in local config, defaulting to CCPA',
      'I0806 21:58:04.938295 model_configs.go:59] Auth mode is unspecified, skipping fetchAvailableModels',
      'I0806 21:58:06.417758 http_helpers.go:228] URL: .../v1internal:fetchAvailableModels',
      'I0806 21:58:06.423278 model_resolver.go:73] Resolving model gemini-3.6-flash-medium',
      'I0806 21:58:06.423315 model_config_manager.go:311] Propagating selected model override to backend: label="Gemini 3.6 Flash (Medium)"',
    ].join('\n');
    expect(() => assertModelPinHonoured('gemini-3.6-flash-medium', honoured)).not.toThrow();
  });

  test('refuses a pin that fell back and was never resolved', () => {
    const downgraded =
      'I0806 21:58:04.417746 resolver.go:85] Model ID gemini-3.6-flash-medium not in local config, defaulting to CCPA';
    expect(() => assertModelPinHonoured('gemini-3.6-flash-medium', downgraded)).toThrow(
      /did not honour requested model/
    );
  });

  test('refuses a run whose pinned model AGY silently downgraded', async () => {
    // The jailed HOME has no cached model config and auth never recovers, so the
    // fallback stands with no later `Resolving model <id>` line.
    const fakeAgy = writeExecutable(
      'agy-downgraded-model',
      '#!/bin/sh\nwhile [ $# -gt 0 ]; do\n  if [ "$1" = "--log-file" ]; then shift; printf "Model ID gemini-3.6-flash-medium not in local config, defaulting to CCPA\\n" > "$1"; fi\n  shift\ndone\nprintf "%s" "answered anyway"\n'
    );
    const fakeSupervisor = writeExecutable(
      'downgraded-model-supervisor',
      '#!/bin/sh\nshift\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n'
    );
    const policy = join(tmpRoot, 'downgraded-model-policy.json');
    writeFileSync(policy, '{}');
    const attempt = collect(
      new AgyProvider().sendQuery('pin me', tmpRoot, undefined, {
        model: 'gemini-3.6-flash-medium',
        assistantConfig: { agyBinaryPath: fakeAgy, transcriptToolEvents: false },
        nodeConfig: {
          sandbox: {
            os: 'bwrap',
            policy_path: policy,
            supervisor_bin: fakeSupervisor,
            fail_closed: true,
          },
        },
      })
    );
    await expect(attempt).rejects.toThrow(/did not honour requested model/);
  });

  test('seeds the AGY OAuth token into the supervisor when the host has one', async () => {
    const fakeAgy = writeExecutable('agy-seeded', '#!/bin/sh\nprintf "%s" "seeded"\n');
    const fakeSupervisor = writeExecutable(
      'seeded-supervisor',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$SUPERVISOR_ARGS_FILE"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n'
    );
    const policy = join(tmpRoot, 'seeded-policy.json');
    const argsFile = join(tmpRoot, 'seeded-args.txt');
    writeFileSync(policy, '{}');
    const fakeHome = join(tmpRoot, 'seeded-home');
    const tokenPath = join(fakeHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    mkdirSync(dirname(tokenPath), { recursive: true });
    writeFileSync(tokenPath, 'host-token');
    const previousHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      const chunks = await collect(
        new AgyProvider().sendQuery('seed me', tmpRoot, undefined, {
          env: { SUPERVISOR_ARGS_FILE: argsFile },
          assistantConfig: { agyBinaryPath: fakeAgy, transcriptToolEvents: false },
          nodeConfig: {
            sandbox: {
              os: 'bwrap',
              policy_path: policy,
              supervisor_bin: fakeSupervisor,
              fail_closed: true,
            },
          },
        })
      );
      expect(chunks.at(-1)).toEqual({ type: 'result' });
      const supervisorArgs = readFileSync(argsFile, 'utf8').trim().split('\n');
      expect(supervisorArgs).toContain('--seed-file');
      expect(supervisorArgs).toContain(
        `${tokenPath}:.gemini/antigravity-cli/antigravity-oauth-token`
      );
      // The seed must precede the `--` that ends supervisor arguments.
      expect(supervisorArgs.indexOf('--seed-file')).toBeLessThan(supervisorArgs.indexOf('--'));
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  test('passes no seed when the host has no AGY token', async () => {
    const fakeAgy = writeExecutable('agy-unseeded', '#!/bin/sh\nprintf "%s" "unseeded"\n');
    const fakeSupervisor = writeExecutable(
      'unseeded-supervisor',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$SUPERVISOR_ARGS_FILE"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n'
    );
    const policy = join(tmpRoot, 'unseeded-policy.json');
    const argsFile = join(tmpRoot, 'unseeded-args.txt');
    writeFileSync(policy, '{}');
    const emptyHome = join(tmpRoot, 'empty-home');
    mkdirSync(emptyHome, { recursive: true });
    const previousHome = process.env.HOME;
    process.env.HOME = emptyHome;
    try {
      const chunks = await collect(
        new AgyProvider().sendQuery('no seed', tmpRoot, undefined, {
          env: { SUPERVISOR_ARGS_FILE: argsFile },
          assistantConfig: { agyBinaryPath: fakeAgy, transcriptToolEvents: false },
          nodeConfig: {
            sandbox: {
              os: 'bwrap',
              policy_path: policy,
              supervisor_bin: fakeSupervisor,
              fail_closed: true,
            },
          },
        })
      );
      expect(chunks.at(-1)).toEqual({ type: 'result' });
      expect(readFileSync(argsFile, 'utf8')).not.toContain('--seed-file');
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  test('seeds the token file configured by assistants.agy.oauthTokenPath', async () => {
    const fakeAgy = writeExecutable('agy-configured-token', '#!/bin/sh\nprintf "%s" "ok"\n');
    const fakeSupervisor = writeExecutable(
      'configured-token-supervisor',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$SUPERVISOR_ARGS_FILE"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n'
    );
    const policy = join(tmpRoot, 'configured-token-policy.json');
    const argsFile = join(tmpRoot, 'configured-token-args.txt');
    writeFileSync(policy, '{}');
    const tokenPath = join(tmpRoot, 'custom-agy-token');
    writeFileSync(tokenPath, 'configured-token');
    const options = (oauthTokenPath: string): SendQueryOptions => ({
      env: { SUPERVISOR_ARGS_FILE: argsFile },
      assistantConfig: { agyBinaryPath: fakeAgy, transcriptToolEvents: false, oauthTokenPath },
      nodeConfig: {
        sandbox: {
          os: 'bwrap',
          policy_path: policy,
          supervisor_bin: fakeSupervisor,
          fail_closed: true,
        },
      },
    });
    await collect(new AgyProvider().sendQuery('seed', tmpRoot, undefined, options(tokenPath)));
    const supervisorArgs = readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(supervisorArgs[supervisorArgs.indexOf('--seed-file') + 1]).toBe(
      `${tokenPath}:.gemini/antigravity-cli/antigravity-oauth-token`
    );

    const missing = join(tmpRoot, 'missing-agy-token');
    await expect(
      collect(new AgyProvider().sendQuery('seed', tmpRoot, undefined, options(missing)))
    ).rejects.toThrow(`assistants.agy.oauthTokenPath ${missing} does not exist`);
  });

  test('keeps an explicitly enabled provider sandbox inside an OS jail', async () => {
    const fakeAgy = writeExecutable(
      'agy-explicit-inner-sandbox',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$AGY_ARGS_FILE"\n'
    );
    const fakeSupervisor = writeExecutable(
      'explicit-inner-sandbox-supervisor',
      '#!/bin/sh\nshift\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n'
    );
    const policy = join(tmpRoot, 'explicit-inner-sandbox-policy.json');
    const argsFile = join(tmpRoot, 'explicit-inner-sandbox-args.txt');
    writeFileSync(policy, '{}');
    await collect(
      new AgyProvider().sendQuery('jail me', tmpRoot, undefined, {
        env: { AGY_ARGS_FILE: argsFile },
        assistantConfig: { agyBinaryPath: fakeAgy, sandbox: true, transcriptToolEvents: false },
        nodeConfig: {
          sandbox: {
            os: 'bwrap',
            enabled: true,
            policy_path: policy,
            supervisor_bin: fakeSupervisor,
            fail_closed: true,
          },
        },
      })
    );
    expect(readFileSync(argsFile, 'utf8')).toContain('--sandbox');
  });

  test('reports per-turn token usage from the retained conversation database', async () => {
    const conversationId = 'e4c1a2b3-0e1d-4f02-baa6-061587e90cd4';
    // AGY records one gen_metadata row per model step; the fake AGY installs a
    // prepared database as its conversation database.
    const fakeAgy = writeExecutable(
      'agy-token-usage',
      `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then shift; printf 'Print mode: conversation=%s, sending message\\n' "$AGY_CONVERSATION_ID" > "$1"; fi
  shift
done
mkdir -p "$HOME/.gemini/antigravity-cli/conversations"
cp "$AGY_DB_SOURCE" "$HOME/.gemini/antigravity-cli/conversations/$AGY_CONVERSATION_ID.db"
printf '%s' "counted"
`
    );
    const fakeSupervisor = writeExecutable(
      'agy-token-usage-supervisor',
      `#!/bin/sh
capture_root=""
while [ "$1" != "--" ]; do
  if [ "$1" = "--capture-root" ]; then shift; capture_root="$1"; fi
  shift
done
shift
mkdir -p "$capture_root/author-home"
HOME="$capture_root/author-home" exec "$@"
`
    );
    const policy = join(tmpRoot, 'token-usage-policy.json');
    writeFileSync(policy, '{}');
    const firstTurn = join(tmpRoot, 'token-usage-1.db');
    const bothTurns = join(tmpRoot, 'token-usage-2.db');
    writeGenMetadata(firstTurn, [
      { newInput: 10, output: 3, cached: 7 },
      { newInput: 20, output: 5, cached: 11 },
    ]);
    writeGenMetadata(bothTurns, [
      { newInput: 10, output: 3, cached: 7 },
      { newInput: 20, output: 5, cached: 11 },
      { newInput: 4, output: 2, cached: 100 },
    ]);
    const options = (dbSource: string): SendQueryOptions => ({
      env: { AGY_CONVERSATION_ID: conversationId, AGY_DB_SOURCE: dbSource },
      assistantConfig: { agyBinaryPath: fakeAgy, transcriptToolEvents: false },
      nodeConfig: {
        sandbox: {
          os: 'bwrap',
          policy_path: policy,
          supervisor_bin: fakeSupervisor,
          fail_closed: true,
        },
      },
    });

    const first = await collect(
      new AgyProvider().sendQuery('count', tmpRoot, undefined, options(firstTurn))
    );
    expect(first.at(-1)).toEqual({
      type: 'result',
      sessionId: conversationId,
      tokens: { input: 48, output: 8, total: 56 },
    });
    const database = join(
      sessionsDir,
      'agy',
      conversationId,
      'author-home',
      '.gemini',
      'antigravity-cli',
      'conversations',
      `${conversationId}.db`
    );
    expect(existsSync(database)).toBe(true);

    // A resumed turn reports only its own steps.
    const second = await collect(
      new AgyProvider().sendQuery('again', tmpRoot, conversationId, options(bothTurns))
    );
    expect(second.at(-1)).toEqual({
      type: 'result',
      sessionId: conversationId,
      tokens: { input: 104, output: 2, total: 106 },
    });
    rmSync(join(sessionsDir, 'agy', conversationId), { recursive: true, force: true });
  });

  test('resumes a jailed conversation in its original isolated HOME without replaying tool rows', async () => {
    const conversationId = '53cdf114-330e-447e-99ec-d242a3d2bb8f';
    const fakeAgy = writeExecutable(
      'agy-resume',
      `#!/bin/sh
log_file=""
resumed="false"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then shift; log_file="$1"; fi
  if [ "$1" = "--conversation" ]; then shift; resumed="true"; printf '%s' "$1" > "$HOME/resumed-id"; fi
  shift
done
printf '%s\\n' "$HOME" >> "$AGY_HOMES_FILE"
printf 'CLI app data directory: %s\\nPrint mode: conversation=%s, sending message\\n' "$HOME/.gemini/antigravity-cli" "$AGY_CONVERSATION_ID" > "$log_file"
transcript_dir="$HOME/.gemini/antigravity-cli/brain/$AGY_CONVERSATION_ID/.system_generated/logs"
mkdir -p "$transcript_dir"
printf '{"step_index":1,"type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command","args":{"CommandLine":"%s"}}]}\\n' "$resumed" >> "$transcript_dir/transcript_full.jsonl"
printf '%s' "$resumed"
`
    );
    const fakeSupervisor = writeExecutable(
      'agy-resume-supervisor',
      `#!/bin/sh
capture_root=""
kind="fresh"
for arg in "$@"; do
  if [ "$arg" = "--reuse-capture-root" ]; then kind="resumed"; fi
done
for arg in "$@"; do printf '%s\\n' "$arg"; done > "$AGY_SUPERVISOR_ARGS_DIR/$kind-args.txt"
while [ "$1" != "--" ]; do
  if [ "$1" = "--capture-root" ]; then shift; capture_root="$1"; fi
  shift
done
shift
mkdir -p "$capture_root/author-home"
HOME="$capture_root/author-home" exec "$@"
`
    );
    const homesFile = join(tmpRoot, 'resumed-homes.txt');
    const argsDir = join(tmpRoot, 'resumed-supervisor-args');
    mkdirSync(argsDir);
    const policy = join(tmpRoot, 'resume-policy.json');
    writeFileSync(policy, '{}');
    const hostHome = join(tmpRoot, 'resumed-host-home');
    const tokenPath = join(hostHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    mkdirSync(dirname(tokenPath), { recursive: true });
    writeFileSync(tokenPath, 'host-token');
    const options: SendQueryOptions = {
      env: {
        AGY_CONVERSATION_ID: conversationId,
        AGY_HOMES_FILE: homesFile,
        AGY_SUPERVISOR_ARGS_DIR: argsDir,
      },
      assistantConfig: { agyBinaryPath: fakeAgy },
      nodeConfig: {
        sandbox: {
          os: 'bwrap',
          policy_path: policy,
          supervisor_bin: fakeSupervisor,
          fail_closed: true,
        },
      },
    };
    const previousHome = process.env.HOME;
    process.env.HOME = hostHome;
    let captureRoot: string | undefined;
    try {
      const first = await collect(
        new AgyProvider().sendQuery('first', tmpRoot, undefined, options)
      );
      const firstResult = first.at(-1);
      expect(firstResult).toMatchObject({ type: 'result', sessionId: conversationId });
      // Renamed to the conversation id once AGY reported it.
      captureRoot = join(sessionsDir, 'agy', conversationId);
      expect(existsSync(join(captureRoot, 'session.json'))).toBe(true);
      const freshArgs = readFileSync(join(argsDir, 'fresh-args.txt'), 'utf8').trim().split('\n');
      const pendingRoot = freshArgs[freshArgs.indexOf('--capture-root') + 1];
      expect(pendingRoot).toMatch(/\/provider-sessions\/agy\/\.pending-[^/]+$/);
      expect(existsSync(pendingRoot)).toBe(false);
      const second = await collect(
        new AgyProvider().sendQuery('second', tmpRoot, conversationId, options)
      );
      expect(second.filter(chunk => chunk.type === 'tool')).toHaveLength(1);
      expect(second.find(chunk => chunk.type === 'tool')).toMatchObject({
        toolInput: { CommandLine: 'true' },
      });
      expect(second.at(-1)).toMatchObject({ type: 'result', sessionId: conversationId });
      expect(readFileSync(join(captureRoot, 'author-home', 'resumed-id'), 'utf8')).toBe(
        conversationId
      );
      expect(readFileSync(homesFile, 'utf8').trim().split('\n')).toEqual([
        join(pendingRoot, 'author-home'),
        join(captureRoot, 'author-home'),
      ]);
      expect(freshArgs).toEqual([
        'run',
        '--policy',
        policy,
        '--capture-root',
        pendingRoot,
        '--seed-file',
        `${tokenPath}:.gemini/antigravity-cli/antigravity-oauth-token`,
        '--',
        fakeAgy,
        '--print',
        'first',
        '--log-file',
        join(pendingRoot, 'agy.log'),
      ]);
      expect(readFileSync(join(argsDir, 'resumed-args.txt'), 'utf8').trim().split('\n')).toEqual([
        'run',
        '--policy',
        policy,
        '--capture-root',
        captureRoot,
        '--reuse-capture-root',
        '--',
        fakeAgy,
        '--print',
        'second',
        '--conversation',
        conversationId,
        '--log-file',
        expect.stringMatching(new RegExp(`^${captureRoot}/agy-[0-9a-f-]+\\.log$`)),
      ]);
    } finally {
      if (captureRoot) rmSync(captureRoot, { recursive: true, force: true });
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  test('rejects an expired supervised session rather than starting a cold turn', async () => {
    const conversationId = 'a55970d4-0e1d-4f02-baa6-061587e90cd4';
    const fakeAgy = writeExecutable(
      'agy-expiry',
      `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then shift; printf 'Print mode: conversation=%s, sending message\\n' "$AGY_CONVERSATION_ID" > "$1"; fi
  shift
done
`
    );
    const fakeSupervisor = writeExecutable(
      'agy-expiry-supervisor',
      '#!/bin/sh\nwhile [ "$1" != "--" ]; do if [ "$1" = "--capture-root" ]; then shift; mkdir -p "$1/author-home"; fi; shift; done\nshift\nexec "$@"\n'
    );
    const policy = join(tmpRoot, 'expiry-policy.json');
    writeFileSync(policy, '{}');
    const options: SendQueryOptions = {
      env: { AGY_CONVERSATION_ID: conversationId },
      assistantConfig: { agyBinaryPath: fakeAgy, transcriptToolEvents: false },
      nodeConfig: {
        sandbox: {
          os: 'bwrap',
          policy_path: policy,
          supervisor_bin: fakeSupervisor,
          fail_closed: true,
        },
      },
    };
    const first = await collect(new AgyProvider().sendQuery('first', tmpRoot, undefined, options));
    expect(first.at(-1)).toMatchObject({ type: 'result', sessionId: conversationId });
    const captureRoot = join(sessionsDir, 'agy', conversationId);
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(captureRoot, old, old);
    await expect(
      collect(new AgyProvider().sendQuery('second', tmpRoot, conversationId, options))
    ).rejects.toThrow(/no retained capture root or has expired/);
    expect(existsSync(captureRoot)).toBe(false);
  });

  test('keeps a successful run when the session folder cannot be renamed', async () => {
    const conversationId = 'c0ffee00-0e1d-4f02-baa6-061587e90cd4';
    const fakeAgy = writeExecutable(
      'agy-rename-blocked',
      `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then shift; printf 'Print mode: conversation=%s, sending message\\n' "$AGY_CONVERSATION_ID" > "$1"; fi
  shift
done
printf '%s' "answer"
`
    );
    const fakeSupervisor = writeExecutable(
      'agy-rename-blocked-supervisor',
      '#!/bin/sh\nwhile [ "$1" != "--" ]; do if [ "$1" = "--capture-root" ]; then shift; mkdir -p "$1/author-home"; fi; shift; done\nshift\nexec "$@"\n'
    );
    const policy = join(tmpRoot, 'rename-blocked-policy.json');
    writeFileSync(policy, '{}');
    // A non-empty folder already holds the name, so the rename fails.
    const blocker = join(sessionsDir, 'agy', conversationId);
    mkdirSync(blocker, { recursive: true });
    writeFileSync(join(blocker, 'occupied'), '');
    const chunks = await collect(
      new AgyProvider().sendQuery('first', tmpRoot, undefined, {
        env: { AGY_CONVERSATION_ID: conversationId },
        assistantConfig: { agyBinaryPath: fakeAgy, transcriptToolEvents: false },
        nodeConfig: {
          sandbox: {
            os: 'bwrap',
            policy_path: policy,
            supervisor_bin: fakeSupervisor,
            fail_closed: true,
          },
        },
      })
    );
    expect(chunks.at(-1)).toMatchObject({ type: 'result', sessionId: conversationId });
    expect(existsSync(join(blocker, 'occupied'))).toBe(true);
    // The run's folder stays pending (and is pruned later).
    const pending = readdirSync(join(sessionsDir, 'agy')).filter(name =>
      name.startsWith('.pending-')
    );
    expect(pending.some(name => existsSync(join(sessionsDir, 'agy', name, 'session.json')))).toBe(
      true
    );
    rmSync(blocker, { recursive: true, force: true });
  });

  test('prunes expired session folders only below the provider root', async () => {
    const fakeAgy = writeExecutable('agy-prune', '#!/bin/sh\nprintf "%s" "ok"\n');
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const expiredInside = join(sessionsDir, 'agy', '11111111-2222-4333-8444-555555555555');
    const expiredOtherProvider = join(sessionsDir, 'claude-cli', 'old-session');
    const expiredOutside = join(tmpRoot, 'archon-agy-legacy-capture');
    for (const directory of [expiredInside, expiredOtherProvider, expiredOutside]) {
      mkdirSync(directory, { recursive: true });
      utimesSync(directory, old, old);
    }
    await collect(
      new AgyProvider().sendQuery('prune', tmpRoot, undefined, {
        assistantConfig: { agyBinaryPath: fakeAgy, transcriptToolEvents: false },
      })
    );
    expect(existsSync(expiredInside)).toBe(false);
    expect(existsSync(expiredOtherProvider)).toBe(true);
    expect(existsSync(expiredOutside)).toBe(true);
  });

  test('cleans up a transcript-only capture after an unsupervised run', async () => {
    const argsFile = join(tmpRoot, 'unsupervised-transcript-args.txt');
    const fakeAgy = writeExecutable(
      'agy-unsupervised-transcript',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$AGY_ARGS_FILE"\nprintf "%s" "done"\n'
    );

    await collect(
      new AgyProvider().sendQuery('transcript only', tmpRoot, undefined, {
        env: { AGY_ARGS_FILE: argsFile },
        assistantConfig: { agyBinaryPath: fakeAgy, transcriptToolEvents: true },
      })
    );

    const args = readFileSync(argsFile, 'utf8').trim().split('\n');
    const logFilePath = args[args.indexOf('--log-file') + 1];
    expect(existsSync(dirname(logFilePath))).toBe(false);
  });

  test('fails typed when bwrap is unavailable and fail_closed is set', async () => {
    const fakeAgy = writeExecutable('agy-missing-bwrap', '#!/bin/sh\nexit 0\n');
    const policy = join(tmpRoot, 'missing-bwrap-policy.json');
    writeFileSync(policy, '{}');
    const supervisorBin = join(tmpRoot, 'not-supervisor');

    await expect(
      collect(
        new AgyProvider().sendQuery('jail me', tmpRoot, undefined, {
          assistantConfig: { agyBinaryPath: fakeAgy, transcriptToolEvents: false },
          nodeConfig: {
            sandbox: {
              os: 'bwrap',
              policy_path: policy,
              supervisor_bin: supervisorBin,
              fail_closed: true,
            },
          },
        })
      )
    ).rejects.toMatchObject({
      code: 'OS_JAIL_UNAVAILABLE',
      message: expect.stringContaining(`supervisor binary ${supervisorBin} is unavailable`),
    });
  });

  test('fails typed when supervisor is a bare command absent from PATH and fail_closed is set', async () => {
    // A bare supervisor name absent from PATH must fail closed.
    const fakeAgy = writeExecutable('agy-bare-supervisor', '#!/bin/sh\nexit 0\n');
    const policy = join(tmpRoot, 'bare-supervisor-policy.json');
    writeFileSync(policy, '{}');
    const emptyBinDir = join(tmpRoot, 'empty-bin');
    mkdirSync(emptyBinDir, { recursive: true });
    const previousPath = process.env.PATH;
    process.env.PATH = emptyBinDir;

    try {
      await expect(
        collect(
          new AgyProvider().sendQuery('jail me', tmpRoot, undefined, {
            assistantConfig: { agyBinaryPath: fakeAgy, transcriptToolEvents: false },
            nodeConfig: {
              sandbox: {
                os: 'bwrap',
                policy_path: policy,
                supervisor_bin: 'absent-supervisor',
                fail_closed: true,
              },
            },
          })
        )
      ).rejects.toBeInstanceOf(OsJailUnavailableError);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  test.each(['policy_path', 'supervisor_bin'] as const)(
    'rejects a bwrap node without %s',
    async missingField => {
      const fakeAgy = writeExecutable(`agy-missing-${missingField}`, '#!/bin/sh\nexit 0\n');
      const sandbox: Record<string, unknown> = {
        os: 'bwrap',
        policy_path: join(tmpRoot, 'policy.json'),
        supervisor_bin: join(tmpRoot, 'supervisor'),
      };
      delete sandbox[missingField];
      await expect(
        collect(
          new AgyProvider().sendQuery('jail me', tmpRoot, undefined, {
            assistantConfig: { agyBinaryPath: fakeAgy, transcriptToolEvents: false },
            nodeConfig: { sandbox },
          })
        )
      ).rejects.toBeInstanceOf(OsJailUnavailableError);
    }
  );

  test('emits best-effort tool chunks from AGY transcript logs', async () => {
    const conversationId = 'ab880491-881c-47be-8553-928097aced5f';
    const appDataDir = join(tmpRoot, 'antigravity-cli-data');
    const fakeAgy = writeExecutable(
      'agy-transcript',
      `#!/bin/sh
log_file=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then
    shift
    log_file="$1"
  fi
  shift
done

transcript_dir="$AGY_APP_DATA_DIR/brain/$AGY_CONVERSATION_ID/.system_generated/logs"
mkdir -p "$transcript_dir"
printf 'I0622 common.go:156] CLI app data directory: %s\\nI0622 printmode.go:156] Print mode: conversation=%s, sending message\\n' "$AGY_APP_DATA_DIR" "$AGY_CONVERSATION_ID" > "$log_file"
cat > "$transcript_dir/transcript_full.jsonl" <<'JSONL'
{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","content":"Run pwd"}
{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[{"name":"run_command","args":{"CommandLine":"pwd","Cwd":"/repo"}}]}
{"step_index":2,"source":"MODEL","type":"RUN_COMMAND","status":"DONE","content":"Created At: now\\nCompleted At: now\\n\\nOutput:\\n/repo\\n"}
{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","content":"final answer"}
JSONL
printf "%s" "final answer"
`
    );
    const provider = new AgyProvider();

    const chunks = await collect(
      provider.sendQuery('Run pwd', tmpRoot, undefined, {
        env: {
          AGY_APP_DATA_DIR: appDataDir,
          AGY_CONVERSATION_ID: conversationId,
        },
        assistantConfig: { agyBinaryPath: fakeAgy },
      })
    );

    expect(chunks).toEqual([
      {
        type: 'tool',
        toolName: 'Run Command',
        toolInput: { CommandLine: 'pwd', Cwd: '/repo' },
        toolCallId: '1:0',
      },
      {
        type: 'tool_result',
        toolName: 'Run Command',
        toolOutput: 'Created At: now\nCompleted At: now\n\nOutput:\n/repo\n',
        toolCallId: '1:0',
      },
      { type: 'assistant', content: 'final answer' },
      { type: 'result', sessionId: conversationId },
    ]);
  });

  test('tails transcript tool chunks before final stdout is available', async () => {
    const conversationId = '2d8c56de-4b93-43a5-9290-bf8e0f433901';
    const appDataDir = join(tmpRoot, 'antigravity-cli-live-data');
    const fakeAgy = writeExecutable(
      'agy-live-transcript',
      `#!/bin/sh
log_file=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then
    shift
    log_file="$1"
  fi
  shift
done

transcript_dir="$AGY_APP_DATA_DIR/brain/$AGY_CONVERSATION_ID/.system_generated/logs"
mkdir -p "$transcript_dir"
printf 'I0622 common.go:156] CLI app data directory: %s\\nI0622 printmode.go:156] Print mode: conversation=%s, sending message\\n' "$AGY_APP_DATA_DIR" "$AGY_CONVERSATION_ID" > "$log_file"
cat > "$transcript_dir/transcript_full.jsonl" <<'JSONL'
{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[{"name":"run_command","args":{"CommandLine":"pwd"}}]}
{"step_index":2,"source":"MODEL","type":"RUN_COMMAND","status":"DONE","content":"Output:\\n/repo\\n"}
JSONL
sleep 1
printf "%s" "final answer"
`
    );
    const provider = new AgyProvider();
    const generator = provider.sendQuery('Run pwd', tmpRoot, undefined, {
      env: {
        AGY_APP_DATA_DIR: appDataDir,
        AGY_CONVERSATION_ID: conversationId,
      },
      assistantConfig: { agyBinaryPath: fakeAgy },
    });

    const first = await generator.next();
    expect(first.value).toEqual({
      type: 'tool',
      toolName: 'Run Command',
      toolInput: { CommandLine: 'pwd' },
      toolCallId: '1:0',
    });

    const second = await generator.next();
    expect(second.value).toEqual({
      type: 'tool_result',
      toolName: 'Run Command',
      toolOutput: 'Output:\n/repo\n',
      toolCallId: '1:0',
    });

    const rest: MessageChunk[] = [];
    for await (const chunk of generator) {
      rest.push(chunk);
    }
    expect(rest).toEqual([
      { type: 'assistant', content: 'final answer' },
      { type: 'result', sessionId: conversationId },
    ]);
  });
});

async function collect(generator: AsyncGenerator<MessageChunk>): Promise<MessageChunk[]> {
  const chunks: MessageChunk[] = [];
  for await (const chunk of generator) {
    chunks.push(chunk);
  }
  return chunks;
}

function writeExecutable(name: string, content: string): string {
  const path = join(tmpRoot, name);
  writeFileSync(path, content);
  chmodSync(path, 0o755);
  return path;
}

function varint(value: number): number[] {
  const bytes: number[] = [];
  let rest = value;
  for (;;) {
    const byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
    bytes.push(rest ? byte | 0x80 : byte);
    if (!rest) return bytes;
  }
}

/** A conversation database shaped like AGY's (see token-usage.ts). */
function writeGenMetadata(
  path: string,
  steps: { newInput: number; output: number; cached: number }[]
): void {
  const database = new Database(path, { create: true });
  database.run('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)');
  steps.forEach((step, index) => {
    const fields = [
      [1, 1020],
      [2, step.newInput],
      [3, step.output],
      [5, step.cached],
    ].flatMap(([field, value]) => [...varint(field * 8), ...varint(value)]);
    const blob = new Uint8Array([
      ...new TextEncoder().encode('prefix'),
      0x12,
      fields.length,
      ...fields,
    ]);
    database.run('INSERT INTO gen_metadata VALUES (?, ?)', [index + 1, blob]);
  });
  database.close();
}
