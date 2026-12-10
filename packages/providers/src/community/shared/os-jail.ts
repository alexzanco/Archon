import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { createLogger, expandTilde } from '@archon/paths';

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
 *   CLI runs and after it exits. The directory must sit under a runtime parent
 *   the supervisor allows (`zanco-sandbox` accepts only /tmp and
 *   `$XDG_RUNTIME_DIR`), which is why the default sessions root lives there.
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
 *
 * ## Session folders
 *
 * Capture roots live at `<sessions root>/<providerId>/<sessionId>`. The
 * sessions root is the first of:
 *   1. `ARCHON_PROVIDER_SESSIONS_DIR`, when set;
 *   2. `$XDG_RUNTIME_DIR/archon-provider-sessions`, when `XDG_RUNTIME_DIR` is an
 *      absolute path to an existing directory;
 *   3. `<os.tmpdir()>/archon-provider-sessions-<uid>`.
 * The root is created 0700 and refused when it is a symlink, not a directory,
 * owned by another user, or open to group/other: in a shared /tmp anyone could
 * otherwise pre-create it.
 * A resume opens `<sessionId>` directly; nothing scans for it. A provider that
 * only learns its session id after the run (agy) starts in a `.pending-*`
 * folder and renames it once the id is known. Folders untouched for longer
 * than `ARCHON_PROVIDER_SESSION_RETENTION_MS` (default 7 days) are pruned.
 * Both runtime locations are usually tmpfs, so sessions do not survive a reboot.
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

export const SESSIONS_DIR_ENV = 'ARCHON_PROVIDER_SESSIONS_DIR';
export const SESSION_RETENTION_ENV = 'ARCHON_PROVIDER_SESSION_RETENTION_MS';
const DEFAULT_SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_MARKER = 'session.json';
const PENDING_PREFIX = '.pending-';
/** Session ids name folders, so only plain UUIDs are accepted. */
export const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.os-jail');
  return cachedLog;
}

/**
 * The sessions root, in the resolution order documented above. Not created.
 */
export function resolveSessionsRoot(): string {
  const configured = process.env[SESSIONS_DIR_ENV];
  if (configured) return expandTilde(configured);
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  if (runtimeDir && isAbsolute(runtimeDir) && isExistingDirectory(runtimeDir)) {
    return join(runtimeDir, 'archon-provider-sessions');
  }
  const uid = process.getuid?.();
  return join(
    tmpdir(),
    uid === undefined ? 'archon-provider-sessions' : `archon-provider-sessions-${uid}`
  );
}

/** `<sessions root>/<providerId>`, created private (0700) when missing. */
export function providerSessionsRoot(providerId: string): string {
  const base = resolveSessionsRoot();
  ensurePrivateRoot(base);
  const root = join(base, providerId);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

/**
 * Create the sessions root (0700) when it is missing. Refuse an existing one
 * that another user could read, replace or redirect: a symlink, a
 * non-directory, someone else's directory, or one with any group/other
 * permission bits. Checked before anything is created under it.
 */
function ensurePrivateRoot(directory: string): void {
  let stats = lstatIfPresent(directory);
  if (!stats) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    stats = lstatSync(directory);
  }
  const uid = process.getuid?.();
  let problem: string | undefined;
  if (stats.isSymbolicLink()) problem = 'is a symlink';
  else if (!stats.isDirectory()) problem = 'is not a directory';
  else if (uid !== undefined && stats.uid !== uid)
    problem = `is owned by uid ${stats.uid}, not ${uid}`;
  else if (uid !== undefined && (stats.mode & 0o077) !== 0) {
    problem = `has mode ${(stats.mode & 0o777).toString(8)}; expected no group/other access (0700)`;
  }
  if (problem) {
    throw new Error(`Provider sessions root ${directory} ${problem}; refusing to use it`);
  }
}

function lstatIfPresent(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Create an empty private session folder. With a session id it is created at
 * its final name; without one it is a `.pending-*` folder to be renamed by
 * {@link claimSessionFolder} once the id is known.
 */
export function createSessionFolder(providerId: string, sessionId?: string): string {
  pruneExpiredSessionFolders(providerId);
  const root = providerSessionsRoot(providerId);
  if (sessionId === undefined) return mkdtempSync(join(root, PENDING_PREFIX));
  assertSessionId(sessionId, 'session');
  const directory = join(root, sessionId);
  mkdirSync(directory, { mode: 0o700 });
  return directory;
}

/**
 * Open the retained folder of a session for resume. Throws when it is missing
 * or expired, when it was created for another working directory, or when it has
 * no isolated HOME to reuse. `label` names the session in errors, e.g.
 * `AGY conversation`.
 */
export function openSessionFolder(
  providerId: string,
  sessionId: string,
  cwd: string,
  label: string
): string {
  assertSessionId(sessionId, label);
  pruneExpiredSessionFolders(providerId);
  const directory = join(providerSessionsRoot(providerId), sessionId);
  const marker = readSessionMarker(directory);
  if (!marker) {
    throw new Error(`${label} ${sessionId} has no retained capture root or has expired`);
  }
  if (marker.cwd !== cwd) {
    throw new Error(`${label} ${sessionId} belongs to a different working directory`);
  }
  if (!existsSync(join(directory, 'author-home'))) {
    throw new Error(`${label} ${sessionId} has no reusable isolated HOME`);
  }
  return directory;
}

/**
 * Rename a pending folder to `<root>/<sessionId>`. Returns the new path, or
 * undefined when the rename failed (logged); the folder then stays where it was
 * and the session cannot be resumed.
 */
export function claimSessionFolder(
  providerId: string,
  directory: string,
  sessionId: string
): string | undefined {
  const target = join(providerSessionsRoot(providerId), sessionId);
  try {
    assertSessionId(sessionId, 'session');
    renameSync(directory, target);
    return target;
  } catch (error) {
    getLog().warn({ err: error, providerId, sessionId }, 'os_jail.session_rename_failed');
    return undefined;
  }
}

/** Record which working directory a session belongs to and refresh its age. */
export function writeSessionMarker(directory: string, cwd: string): void {
  writeFileSync(join(directory, SESSION_MARKER), JSON.stringify({ cwd }), { mode: 0o600 });
  // Pruning uses the folder mtime, so every completed turn extends its lifetime.
  const now = new Date();
  utimesSync(directory, now, now);
}

/** Remove session folders (pending ones included) older than the retention. */
export function pruneExpiredSessionFolders(providerId: string, now = Date.now()): void {
  const root = providerSessionsRoot(providerId);
  const retentionMs = sessionRetentionMs();
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = join(root, entry.name);
    try {
      if (now - statSync(directory).mtimeMs > retentionMs) {
        rmSync(directory, { recursive: true, force: true });
      }
    } catch (error) {
      getLog().warn({ err: error, sessionDir: directory }, 'os_jail.session_prune_failed');
    }
  }
}

function sessionRetentionMs(): number {
  const configured = Number(process.env[SESSION_RETENTION_ENV]);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_SESSION_RETENTION_MS;
}

function readSessionMarker(directory: string): { cwd: string } | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(join(directory, SESSION_MARKER), 'utf8'));
    if (
      value &&
      typeof value === 'object' &&
      typeof (value as { cwd?: unknown }).cwd === 'string'
    ) {
      return { cwd: (value as { cwd: string }).cwd };
    }
  } catch {
    // Missing or unreadable marker: the session is not resumable.
  }
  return undefined;
}

function assertSessionId(sessionId: string, label: string): void {
  if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error(`Invalid ${label} ID: ${sessionId}`);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
