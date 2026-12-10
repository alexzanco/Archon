import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expandTilde } from '@archon/paths';

import type { SendQueryOptions } from '../../types';
import {
  buildSupervisedCommand,
  resolveSupervisorPath,
  type SupervisorSpec,
} from '../shared/os-jail';
import { formatAgyAuthError, isAgyAuthFailure } from './checks';

interface AgyExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface RunningAgyPrint {
  done: Promise<{ stdout: string; stderr: string }>;
  usesSupervisor: boolean;
}

interface WrappedAgy {
  command: string;
  args: string[];
  env: Record<string, string>;
  usesSupervisor: boolean;
}

export function startAgyPrint(
  binaryPath: string,
  args: string[],
  cwd: string,
  options: SendQueryOptions | undefined,
  supervisor: SupervisorSpec | undefined,
  captureRoot: string,
  reuseCaptureRoot: boolean,
  oauthTokenPath: string | undefined
): RunningAgyPrint {
  const abortSignal = options?.abortSignal;
  if (abortSignal?.aborted) {
    throw new Error('AGY query aborted before start');
  }

  const environment = buildAgyEnv(options?.env);
  const wrapped = wrapWithSupervisor(
    binaryPath,
    args,
    environment,
    supervisor,
    captureRoot,
    reuseCaptureRoot,
    oauthTokenPath
  );
  const child = spawn(wrapped.command, wrapped.args, {
    cwd,
    env: wrapped.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });

  const onAbort = (): void => {
    child.kill('SIGTERM');
  };
  abortSignal?.addEventListener('abort', onAbort, { once: true });

  const done = (async (): Promise<{ stdout: string; stderr: string }> => {
    const exit = await waitForExit(child);
    if (exit.signal) {
      throw new Error(`AGY CLI was terminated by signal ${exit.signal}`);
    }
    if (exit.code !== 0) {
      const combinedOutput = `${stdout}\n${stderr}`;
      if (isAgyAuthFailure(combinedOutput)) {
        throw new Error(formatAgyAuthError());
      }
      throw new Error(
        `AGY CLI failed with exit code ${exit.code}.\n` +
          `stderr:\n${preview(stderr)}\n\nstdout:\n${preview(stdout)}`
      );
    }
    return { stdout, stderr };
  })().finally(() => {
    abortSignal?.removeEventListener('abort', onAbort);
  });

  done.catch(() => {
    // The provider awaits `done` after transcript tailing. Attach this handler so
    // fast CLI failures do not report an unhandled rejection while the tailer is
    // doing its final poll.
  });

  return { done, usesSupervisor: wrapped.usesSupervisor };
}

function wrapWithSupervisor(
  binaryPath: string,
  agyArgs: string[],
  environment: Record<string, string>,
  spec: SupervisorSpec | undefined,
  captureRoot: string,
  reuseCaptureRoot: boolean,
  oauthTokenPath: string | undefined
): WrappedAgy {
  if (!spec) return { command: binaryPath, args: agyArgs, env: environment, usesSupervisor: false };
  const supervisorPath = resolveSupervisorPath(spec);
  if (!supervisorPath) {
    // fail_closed: false explicitly permits an unconfined run.
    return { command: binaryPath, args: agyArgs, env: environment, usesSupervisor: false };
  }
  // A fresh isolated HOME has no AGY login; seed the host's token file into it.
  // A reused HOME already holds it.
  const seedArgs = reuseCaptureRoot ? [] : tokenSeedArgs(oauthTokenPath);
  // Archon never builds the policy: it passes the per-node policy path through
  // and prefixes the AGY command with the supervisor.
  const command = buildSupervisedCommand({
    supervisorPath,
    policyPath: spec.policyPath,
    captureRoot,
    reuseCaptureRoot,
    extraArgs: seedArgs,
    binary: binaryPath,
    args: agyArgs,
  });
  return { ...command, env: environment, usesSupervisor: true };
}

/** Where AGY looks for its token, relative to HOME (inside and outside the jail). */
const AGY_TOKEN_FILE = '.gemini/antigravity-cli/antigravity-oauth-token';

function tokenSeedArgs(configuredPath: string | undefined): string[] {
  if (configuredPath) {
    const tokenPath = expandTilde(configuredPath);
    if (!existsSync(tokenPath)) {
      throw new Error(`assistants.agy.oauthTokenPath ${tokenPath} does not exist`);
    }
    return ['--seed-file', `${tokenPath}:${AGY_TOKEN_FILE}`];
  }
  // The default is optional: without it AGY may still authenticate another way.
  const tokenPath = process.env.HOME ? join(process.env.HOME, AGY_TOKEN_FILE) : undefined;
  return tokenPath && existsSync(tokenPath)
    ? ['--seed-file', `${tokenPath}:${AGY_TOKEN_FILE}`]
    : [];
}

function waitForExit(child: ReturnType<typeof spawn>): Promise<AgyExit> {
  const eventedChild = child as unknown as {
    once(event: 'error', listener: (error: Error) => void): void;
    once(
      event: 'close',
      listener: (code: number | null, signal: NodeJS.Signals | null) => void
    ): void;
  };
  return new Promise((resolve, reject) => {
    eventedChild.once('error', reject);
    eventedChild.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      resolve({ code, signal });
    });
  });
}

function buildAgyEnv(requestEnv?: Record<string, string>): Record<string, string> {
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  );
  return { ...baseEnv, ...(requestEnv ?? {}) };
}

function preview(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= 2000) return trimmed;
  return `${trimmed.slice(0, 2000)}...`;
}
