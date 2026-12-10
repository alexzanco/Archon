import type { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

import {
  buildSupervisedCommand,
  parseSupervisorSpec,
  resolveExecutable,
  resolveSupervisorPath,
  type SupervisorSpec,
} from '../shared/os-jail';
import { JAIL_ENV, TOKEN_ENV } from './auth';
import { preview } from './stream';

export class ClaudeCliJailError extends Error {
  readonly code = 'CLAUDE_CLI_JAIL_REQUIRED';

  constructor(message: string) {
    super(message);
    this.name = 'ClaudeCliJailError';
  }
}

export function buildClaudeArgs(input: {
  prompt: string;
  model?: string;
  effort?: string;
  resumeSessionId?: string;
  newSessionId?: string;
  schema?: Record<string, unknown>;
}): string[] {
  const args = [
    '--print',
    '--output-format',
    'stream-json',
    '--verbose',
    // The OS jail is the boundary; inside it the CLI must be free to run its tools.
    '--dangerously-skip-permissions',
  ];
  if (input.model) args.push('--model', input.model);
  if (input.effort) args.push('--effort', input.effort);
  if (input.resumeSessionId) args.push('--resume', input.resumeSessionId);
  else if (input.newSessionId) args.push('--session-id', input.newSessionId);
  if (input.schema) args.push('--json-schema', JSON.stringify(input.schema));
  // A command file starts with `---` frontmatter; after `--` it is the prompt,
  // not an option (otherwise: "error: unknown option '---'").
  args.push('--', input.prompt);
  return args;
}

export function resolveClaudeBinary(configured?: string): string {
  const candidates = [process.env.CLAUDE_BIN_PATH, configured].filter(
    (value): value is string => !!value
  );
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
    throw new Error(`claude binary not found at ${candidate}`);
  }
  const found = resolveExecutable('claude');
  if (!found) throw new Error('claude binary not found on PATH; install Claude Code.');
  return found;
}

export function wrapWithSupervisor(
  binary: string,
  args: string[],
  spec: SupervisorSpec,
  captureRoot: string,
  reuse: boolean
): { command: string; args: string[] } {
  const createError = (message: string): Error => new ClaudeCliJailError(message);
  // claude-cli never runs unconfined once a node declares a jail, even with
  // fail_closed: false; only assistants.claude-cli.allowUnjailed permits that.
  const supervisorPath = resolveSupervisorPath(spec, createError);
  if (!supervisorPath) {
    throw createError(`supervisor binary ${spec.supervisorBin} is unavailable`);
  }
  const passEnv = [TOKEN_ENV, ...Object.keys(JAIL_ENV)].flatMap(name => ['--pass-env', name]);
  return buildSupervisedCommand({
    supervisorPath,
    policyPath: spec.policyPath,
    captureRoot,
    reuseCaptureRoot: reuse,
    extraArgs: passEnv,
    binary,
    args,
  });
}

export function resolveSupervisor(rawSandbox: unknown): SupervisorSpec | undefined {
  return parseSupervisorSpec(rawSandbox, message => new ClaudeCliJailError(message));
}

/** The supervisor prints one JSON object; the CLI's own stdout is its `stdout`. */
export function supervisedStdout(raw: string): string {
  const lines = raw.trim().split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed: unknown = JSON.parse(lines[index]);
      if (parsed && typeof parsed === 'object' && 'status' in parsed) {
        const record = parsed as Record<string, unknown>;
        if (record.status !== 'ok' && typeof record.stdout !== 'string') {
          throw new Error(
            `claude-cli supervisor reported ${String(record.status)}: ${preview(typeof record.stderr === 'string' ? record.stderr : '')}`
          );
        }
        return typeof record.stdout === 'string' ? record.stdout : '';
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return raw;
}

export function waitForExit(
  child: ReturnType<typeof spawn>
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const evented = child as unknown as {
    once(event: 'error', listener: (error: Error) => void): void;
    once(
      event: 'close',
      listener: (code: number | null, signal: NodeJS.Signals | null) => void
    ): void;
  };
  return new Promise((resolve, reject) => {
    evented.once('error', reject);
    evented.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      resolve({ code, signal });
    });
  });
}
