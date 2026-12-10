import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

/**
 * OS-jail support shared by the community providers that run a CLI inside an
 * external supervisor (`agy`, `claude-cli`). A node opts in with
 *
 *   sandbox: { os: bwrap, policy_path, supervisor_bin, fail_closed }
 *
 * ## Supervisor contract
 *
 * Archon does not build the jail itself. It runs the provider CLI through a
 * supervisor executable (`supervisor_bin`) that any jail implementation can
 * provide; today `zanco-sandbox` implements it. Archon invokes:
 *
 *   <supervisor> run --policy <policy_path> --capture-root <dir>
 *                    [--reuse-capture-root] <provider extras> -- <binary> <args...>
 *
 * - `--policy <path>`: the per-node policy file, passed through unread. Archon
 *   never builds or inspects policies; whoever produced `policy_path` owns it.
 * - `--capture-root <dir>`: a private (0700) directory owned by the Archon
 *   process. On a fresh run it is empty. The supervisor creates
 *   `<dir>/author-home/` and uses it as the CLI's `HOME`, and makes `<dir>`
 *   writable inside the jail at the same path, so files the CLI writes (log
 *   files, transcripts, its own session state) are readable by Archon while the
 *   CLI runs and after it exits.
 * - `--reuse-capture-root`: resume a session. The directory is not empty; the
 *   supervisor must reuse the existing `author-home/` instead of refusing.
 * - Provider extras, before `--`:
 *     `--seed-file <src>:<dest>` (agy, fresh capture only): copy host file
 *       `<src>` to `author-home/<dest>` before starting the CLI.
 *     `--pass-env <NAME>` (claude-cli): forward host env var `NAME` into the
 *       jail by name. Nothing else from Archon's environment is implied.
 * - Everything after `--` is the CLI command, run unchanged.
 *
 * What Archon expects back:
 * - Exit code 0 when the CLI ran and succeeded; any other code or a signal is a
 *   failed run.
 * - On stdout, either the CLI's own stdout, or one JSON object on its last line
 *   `{ "status": "ok" | <failure>, "stdout": <CLI stdout>, "stderr": ... }`
 *   (claude-cli unwraps this envelope; agy uses stdout as-is).
 * - `author-home/` under the capture root holds the CLI's state between turns,
 *   so a resumed turn sees the same conversation.
 */

export interface SupervisorSpec {
  /** A per-node policy file, passed to the supervisor unread. */
  policyPath: string;
  /** An explicit path or a bare command name looked up on PATH. */
  supervisorBin: string;
  /** Refuse to run when the supervisor cannot be resolved (default true). */
  failClosed: boolean;
}

export class OsJailUnavailableError extends Error {
  readonly code = 'OS_JAIL_UNAVAILABLE';

  constructor(message: string) {
    super(message);
    this.name = 'OsJailUnavailableError';
  }
}

type JailErrorFactory = (message: string) => Error;

const defaultError: JailErrorFactory = message => new OsJailUnavailableError(message);

/**
 * Parse a node's `sandbox` value into a supervisor spec. Returns undefined when
 * the node does not ask for an OS jail (`os` is not `bwrap`). `os: bwrap`
 * requires both `policy_path` and `supervisor_bin`.
 */
export function parseSupervisorSpec(
  rawSandbox: unknown,
  createError: JailErrorFactory = defaultError
): SupervisorSpec | undefined {
  if (!rawSandbox || typeof rawSandbox !== 'object') return undefined;
  const sandbox = rawSandbox as Record<string, unknown>;
  if (sandbox.os !== 'bwrap') return undefined;
  const policyPath = nonEmptyString(sandbox.policy_path);
  const supervisorBin = nonEmptyString(sandbox.supervisor_bin);
  if (!policyPath || !supervisorBin) {
    throw createError('sandbox.os=bwrap requires policy_path and supervisor_bin');
  }
  return { policyPath, supervisorBin, failClosed: sandbox.fail_closed !== false };
}

/**
 * Resolve an executable: a path containing a slash must exist; a bare name is
 * looked up on PATH. Returns undefined when nothing is found.
 */
export function resolveExecutable(requested: string): string | undefined {
  if (requested.includes('/')) return existsSync(requested) ? requested : undefined;
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, requested);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Resolve the supervisor binary for a spec. When it cannot be found and the
 * spec is fail-closed, throw: a fail_closed node must never silently run
 * unconfined. Otherwise return undefined and let the caller decide whether an
 * unconfined run is permitted.
 */
export function resolveSupervisorPath(
  spec: SupervisorSpec,
  createError: JailErrorFactory = defaultError
): string | undefined {
  const supervisorPath = resolveExecutable(spec.supervisorBin);
  if (!supervisorPath && spec.failClosed) {
    throw createError(
      `supervisor binary ${spec.supervisorBin} is unavailable; ` +
        'refusing to run a fail_closed node unconfined'
    );
  }
  return supervisorPath;
}

export interface SupervisedCommandInput {
  supervisorPath: string;
  policyPath: string;
  captureRoot: string;
  reuseCaptureRoot: boolean;
  /** Provider-specific supervisor flags, placed before `--`. */
  extraArgs: string[];
  binary: string;
  args: string[];
}

/** Build the supervisor command line described in the contract above. */
export function buildSupervisedCommand(input: SupervisedCommandInput): {
  command: string;
  args: string[];
} {
  return {
    command: input.supervisorPath,
    args: [
      'run',
      '--policy',
      input.policyPath,
      '--capture-root',
      input.captureRoot,
      ...(input.reuseCaptureRoot ? ['--reuse-capture-root'] : []),
      ...input.extraArgs,
      '--',
      input.binary,
      ...input.args,
    ],
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
