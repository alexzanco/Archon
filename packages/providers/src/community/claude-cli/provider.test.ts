import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';

import type { MessageChunk, SendQueryOptions } from '../../types';
import { readClaudeSetupToken } from './auth';
import { ClaudeCliJailError, buildClaudeArgs, supervisedStdout } from './process';
import { ClaudeCliProvider } from './provider';
import { streamChunks } from './stream';

const tmpRoot = mkdtempSync(join(tmpdir(), 'archon-claude-cli-test-'));
const sessionsDir = join(tmpRoot, 'provider-sessions');
const previousSessionsDir = process.env.ARCHON_PROVIDER_SESSIONS_DIR;
process.env.ARCHON_PROVIDER_SESSIONS_DIR = sessionsDir;
const TOKEN = 'sk-ant-oat01-test-token';

afterAll(() => {
  if (previousSessionsDir === undefined) delete process.env.ARCHON_PROVIDER_SESSIONS_DIR;
  else process.env.ARCHON_PROVIDER_SESSIONS_DIR = previousSessionsDir;
  rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.CLAUDE_CODE_OAUTH_TOKEN = TOKEN;
  process.env.ANTHROPIC_API_KEY = 'must-not-leak';
});

function writeExecutable(name: string, body: string): string {
  const path = join(tmpRoot, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

async function collect(stream: AsyncGenerator<MessageChunk>): Promise<MessageChunk[]> {
  const chunks: MessageChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

function streamJson(sessionId: string, model = 'claude-opus-5-5', isError = false): string {
  return [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model }),
    JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'working' },
          { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'stage gate-report' } },
        ],
      },
    }),
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'green' }] },
    }),
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: isError,
      result: isError ? 'Not logged in · Please run /login' : 'done',
      session_id: sessionId,
      num_turns: 3,
      total_cost_usd: 0.12,
      usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 20 },
      structured_output: { ok: true },
    }),
  ].join('\n');
}

/** A fake `claude` that records its argv and env, then prints a canned stream. */
function fakeClaude(name: string, stream: string): string {
  const out = join(tmpRoot, `${name}.stream`);
  writeFileSync(out, `${stream}\n`);
  return writeExecutable(
    name,
    '#!/bin/sh\n' +
      `for arg in "$@"; do printf "%s\\n" "$arg"; done > "${tmpRoot}/${name}.args"\n` +
      `env > "${tmpRoot}/${name}.env"\n` +
      `cat "${out}"\n`
  );
}

/**
 * Like {@link fakeClaude}, but the canned stream reports the session id the
 * provider asked for (`--session-id` or `--resume`), as the real CLI does.
 */
function fakeClaudeHonouringSession(name: string): string {
  const out = join(tmpRoot, `${name}.stream`);
  writeFileSync(out, `${streamJson('__SESSION__')}\n`);
  return writeExecutable(
    name,
    '#!/bin/sh\n' +
      `for arg in "$@"; do printf "%s\\n" "$arg"; done > "${tmpRoot}/${name}.args"\n` +
      `env > "${tmpRoot}/${name}.env"\n` +
      'session=""\n' +
      'while [ "$#" -gt 0 ]; do\n' +
      '  case "$1" in --session-id|--resume) shift; session="$1" ;; esac\n' +
      '  shift\n' +
      'done\n' +
      `sed "s/__SESSION__/$session/g" "${out}"\n`
  );
}

/**
 * A fake supervisor: records its own argv, runs the agent after `--` with only
 * the --pass-env variables (as the real jail does) and prints the supervisor's
 * JSON envelope with the agent's stdout inside.
 */
function fakeSupervisor(name: string): string {
  return writeExecutable(
    name,
    '#!/usr/bin/env python3\n' +
      'import json, os, subprocess, sys\n' +
      `open("${tmpRoot}/${name}.args", "w").write("\\n".join(sys.argv[1:]))\n` +
      'args = sys.argv[1:]\n' +
      'split = args.index("--")\n' +
      'names = [args[i + 1] for i, a in enumerate(args[:split]) if a == "--pass-env"]\n' +
      'root = args[args.index("--capture-root") + 1]\n' +
      'os.makedirs(os.path.join(root, "author-home"), exist_ok=True)\n' +
      'env = {n: os.environ[n] for n in names}\n' +
      'env["PATH"] = "/usr/bin:/bin"\n' +
      'done = subprocess.run(args[split + 1:], env=env, capture_output=True, text=True)\n' +
      'print(json.dumps({"status": "ok" if done.returncode == 0 else "AUTHOR_EXIT_NONZERO",' +
      ' "returncode": done.returncode, "stdout": done.stdout, "stderr": done.stderr}))\n'
  );
}

function jailed(supervisor: string, extra: Partial<SendQueryOptions> = {}): SendQueryOptions {
  return {
    model: 'claude-opus-5-5',
    assistantConfig: { claudeBinaryPath: extra.assistantConfig?.claudeBinaryPath as string },
    nodeConfig: {
      sandbox: { os: 'bwrap', policy_path: '/tmp/policy.json', supervisor_bin: supervisor },
      effort: 'high',
    },
    ...extra,
  } as SendQueryOptions;
}

describe('ClaudeCliProvider', () => {
  test('refuses to run unconfined unless allowUnjailed is set', async () => {
    const provider = new ClaudeCliProvider();
    await expect(collect(provider.sendQuery('hi', tmpRoot, undefined, {}))).rejects.toBeInstanceOf(
      ClaudeCliJailError
    );
  });

  test('refuses without a setup token', async () => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_OAUTH_TOKEN_FILE = join(tmpRoot, 'missing-token');
    const provider = new ClaudeCliProvider();
    await expect(
      collect(
        provider.sendQuery('hi', tmpRoot, undefined, { assistantConfig: { allowUnjailed: true } })
      )
    ).rejects.toThrow(/setup-token/);
    delete process.env.CLAUDE_OAUTH_TOKEN_FILE;
  });

  test('token file must be private', () => {
    const file = join(tmpRoot, 'token');
    writeFileSync(file, `${TOKEN}\n`);
    chmodSync(file, 0o644);
    const env = { HOME: tmpRoot, CLAUDE_OAUTH_TOKEN_FILE: file };
    expect(readClaudeSetupToken(env)).toBeUndefined();
    chmodSync(file, 0o600);
    expect(readClaudeSetupToken(env)).toBe(TOKEN);
  });

  test('builds print-mode args with model, effort, session and schema', () => {
    const args = buildClaudeArgs({
      prompt: 'p',
      model: 'claude-opus-5-5',
      effort: 'high',
      newSessionId: '11111111-1111-1111-1111-111111111111',
      schema: { type: 'object' },
    });
    expect(args.slice(0, 4)).toEqual(['--print', '--output-format', 'stream-json', '--verbose']);
    expect(args.slice(-2)).toEqual(['--', 'p']);
    const frontmatter = buildClaudeArgs({ prompt: '---\nname: x\n---\nbody' });
    expect(frontmatter.at(-2)).toBe('--');
    expect(args).toContain('--dangerously-skip-permissions');
    expect(args[args.indexOf('--model') + 1]).toBe('claude-opus-5-5');
    expect(args[args.indexOf('--session-id') + 1]).toBe('11111111-1111-1111-1111-111111111111');
    expect(JSON.parse(args[args.indexOf('--json-schema') + 1] as string)).toEqual({
      type: 'object',
    });
    expect(buildClaudeArgs({ prompt: 'p', resumeSessionId: 'x' })).toContain('--resume');
  });

  test('runs inside the supervisor, passes only the token by name, and resumes in the same HOME', async () => {
    const claude = fakeClaudeHonouringSession('claude-jailed');
    const supervisor = fakeSupervisor('supervisor');
    const provider = new ClaudeCliProvider();
    const options = jailed(supervisor, { assistantConfig: { claudeBinaryPath: claude } });

    const first = await collect(provider.sendQuery('write it', tmpRoot, undefined, options));
    const supervisorArgs = readFileSync(join(tmpRoot, 'supervisor.args'), 'utf8').split('\n');
    expect(supervisorArgs.slice(0, 3)).toEqual(['run', '--policy', '/tmp/policy.json']);
    const passed = supervisorArgs.filter((_, i) => supervisorArgs[i - 1] === '--pass-env');
    expect(passed).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(passed).not.toContain('ANTHROPIC_API_KEY');
    expect(supervisorArgs.join(' ')).not.toContain(TOKEN); // never on argv
    const childEnv = readFileSync(join(tmpRoot, 'claude-jailed.env'), 'utf8');
    expect(childEnv).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`);
    expect(childEnv).toContain('IS_SANDBOX=1');
    expect(childEnv).not.toContain('must-not-leak');

    const result = first.at(-1) as Extract<MessageChunk, { type: 'result' }>;
    const session = result.sessionId as string;
    const requested = readFileSync(join(tmpRoot, 'claude-jailed.args'), 'utf8').split('\n');
    expect(session).toBe(requested[requested.indexOf('--session-id') + 1]);
    expect(result).toMatchObject({
      type: 'result',
      numTurns: 3,
      cost: 0.12,
      structuredOutput: { ok: true },
      tokens: { input: 150, output: 20 },
    });
    // The capture root is created at its final name, addressed by session id.
    const captureRoot = join(sessionsDir, 'claude-cli', session);
    expect(supervisorArgs[supervisorArgs.indexOf('--capture-root') + 1]).toBe(captureRoot);
    expect(JSON.parse(readFileSync(join(captureRoot, 'session.json'), 'utf8'))).toEqual({
      cwd: tmpRoot,
    });

    const second = await collect(provider.sendQuery('fix it', tmpRoot, session, options));
    const resumedArgs = readFileSync(join(tmpRoot, 'supervisor.args'), 'utf8').split('\n');
    expect(resumedArgs).toContain('--reuse-capture-root');
    expect(resumedArgs[resumedArgs.indexOf('--capture-root') + 1]).toBe(captureRoot);
    const claudeArgs = readFileSync(join(tmpRoot, 'claude-jailed.args'), 'utf8').split('\n');
    expect(claudeArgs[claudeArgs.indexOf('--resume') + 1]).toBe(session);
    expect(second.at(-1)).toMatchObject({ type: 'result', sessionId: session, resumed: true });
    await expect(
      collect(provider.sendQuery('elsewhere', join(tmpRoot, 'other-cwd'), session, options))
    ).rejects.toThrow(/belongs to a different working directory/);
    rmSync(captureRoot, { recursive: true, force: true });
    await expect(collect(provider.sendQuery('gone', tmpRoot, session, options))).rejects.toThrow(
      /no retained capture root or has expired/
    );
  });

  test('fails closed when the supervisor binary cannot be resolved', async () => {
    const claude = fakeClaude(
      'claude-no-supervisor',
      streamJson('66666666-6666-6666-6666-666666666666')
    );
    const provider = new ClaudeCliProvider();
    await expect(
      collect(
        provider.sendQuery(
          'hi',
          tmpRoot,
          undefined,
          jailed(join(tmpRoot, 'missing-supervisor'), {
            assistantConfig: { claudeBinaryPath: claude },
          })
        )
      )
    ).rejects.toBeInstanceOf(ClaudeCliJailError);
    // fail_closed: false still never runs claude-cli unconfined.
    const lenient = jailed(join(tmpRoot, 'missing-supervisor'), {
      assistantConfig: { claudeBinaryPath: claude },
    });
    (lenient.nodeConfig?.sandbox as Record<string, unknown>).fail_closed = false;
    await expect(collect(provider.sendQuery('hi', tmpRoot, undefined, lenient))).rejects.toThrow(
      /supervisor binary .* is unavailable/
    );
    expect(existsSync(join(tmpRoot, 'claude-no-supervisor.args'))).toBe(false);
  });

  test('reports an authentication failure with the setup hint', async () => {
    const claude = fakeClaude(
      'claude-unauth',
      streamJson('33333333-3333-3333-3333-333333333333', 'claude-opus-5-5', true)
    );
    const provider = new ClaudeCliProvider();
    await expect(
      collect(
        provider.sendQuery('hi', tmpRoot, undefined, {
          model: 'claude-opus-5-5',
          assistantConfig: { allowUnjailed: true, claudeBinaryPath: claude },
        })
      )
    ).rejects.toThrow(/not authenticated.*setup-token/s);
  });

  test('refuses a run that used another model than requested', async () => {
    const claude = fakeClaude(
      'claude-other-model',
      streamJson('44444444-4444-4444-4444-444444444444', 'claude-haiku-5-5')
    );
    const provider = new ClaudeCliProvider();
    await expect(
      collect(
        provider.sendQuery('hi', tmpRoot, undefined, {
          model: 'claude-opus-5-5',
          assistantConfig: { allowUnjailed: true, claudeBinaryPath: claude },
        })
      )
    ).rejects.toThrow(/not the requested claude-opus-5-5/);
  });

  test('maps assistant text, tool calls and tool results', () => {
    const lines = streamJson('55555555-5555-5555-5555-555555555555').split('\n');
    const chunks = lines.flatMap(line => [...streamChunks(line)]);
    expect(chunks).toEqual([
      { type: 'assistant', content: 'working' },
      {
        type: 'tool',
        toolName: 'Bash',
        toolInput: { command: 'stage gate-report' },
        toolCallId: 'tu1',
      },
      { type: 'tool_result', toolName: 'tool', toolOutput: 'green', toolCallId: 'tu1' },
    ]);
  });

  test('unwraps the supervisor envelope', () => {
    const envelope = JSON.stringify({ status: 'ok', returncode: 0, stdout: 'line', stderr: '' });
    expect(supervisedStdout(`noise\n${envelope}\n`)).toBe('line');
  });
});
