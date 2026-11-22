import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createLogger } from '@archon/paths';

import type {
  IAgentProvider,
  MessageChunk,
  ProviderCapabilities,
  SendQueryOptions,
  TokenUsage,
} from '../../types';
import { CLAUDE_CLI_CAPABILITIES } from './capabilities';
import { parseClaudeCliConfig } from './config';

/**
 * Drive the unmodified `claude -p` binary, normally inside the consumer's bwrap
 * supervisor (`sandbox: {os: bwrap, policy_path, supervisor_bin}` on the node).
 *
 * Authentication: a long-lived `claude setup-token` token, handed into the jail
 * by name (`--pass-env CLAUDE_CODE_OAUTH_TOKEN`). The host's own login is never
 * copied: it refreshes and rotates its refresh token, so a jailed copy could
 * log the host session out. `ANTHROPIC_API_KEY` never reaches the CLI, so a
 * run cannot silently bill the API.
 */

const CAPTURE_PREFIX = 'archon-claude-cli-';
const SESSION_MARKER = 'session.json';
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_CAPTURE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';
// Archon's strip-cwd-env deletes every CLAUDE_CODE_* variable except auth ones
// at startup, so the file setting has its own prefix; the old name is a fallback.
const TOKEN_FILE_ENV = 'CLAUDE_OAUTH_TOKEN_FILE';
const LEGACY_TOKEN_FILE_ENV = 'CLAUDE_CODE_OAUTH_TOKEN_FILE';
const DEFAULT_TOKEN_FILE = '.config/claude/oauth-token';
const SETUP_HINT =
  'Run `claude setup-token` and save the token on one line in ~/.config/claude/oauth-token ' +
  '(chmod 600), or set CLAUDE_CODE_OAUTH_TOKEN.';
/** Quiet, non-secret settings the jailed CLI needs; passed by name with the token. */
const JAIL_ENV: Record<string, string> = {
  IS_SANDBOX: '1',
  DISABLE_AUTOUPDATER: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
};
/** Host variables that must never reach the CLI. */
const STRIPPED_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_API_KEY',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
];
const TRANSCRIPT_POLL_MS = 1000;

export class ClaudeCliJailError extends Error {
  readonly code = 'CLAUDE_CLI_JAIL_REQUIRED';

  constructor(message: string) {
    super(message);
    this.name = 'ClaudeCliJailError';
  }
}

interface SupervisorSpec {
  policyPath: string;
  supervisorBin: string;
  failClosed: boolean;
}

interface SessionMarker {
  sessionId: string;
  cwd: string;
}

interface StreamSummary {
  sessionId?: string;
  model?: string;
  result?: Record<string, unknown>;
}

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.claude-cli');
  return cachedLog;
}

export class ClaudeCliProvider implements IAgentProvider {
  async *sendQuery(
    prompt: string,
    cwd: string,
    resumeSessionId?: string,
    options?: SendQueryOptions
  ): AsyncGenerator<MessageChunk> {
    const config = parseClaudeCliConfig(options?.assistantConfig ?? {});
    const nodeConfig = (options?.nodeConfig ?? {}) as Record<string, unknown>;
    const supervisor = resolveSupervisor(nodeConfig.sandbox);
    if (!supervisor && !config.allowUnjailed) {
      throw new ClaudeCliJailError(
        'claude-cli refuses to run unconfined: declare sandbox.os=bwrap with policy_path and ' +
          'supervisor_bin on the node, or set assistants.claude-cli.allowUnjailed: true.'
      );
    }
    const binary = resolveClaudeBinary(config.claudeBinaryPath);
    const token = readClaudeSetupToken();
    if (!token) throw new Error(`claude-cli has no setup token. ${SETUP_HINT}`);
    const model = options?.model ?? stringValue(nodeConfig.model) ?? config.model;
    const effort = stringValue(nodeConfig.effort) ?? config.effort;
    if (resumeSessionId && !SESSION_ID.test(resumeSessionId)) {
      throw new Error(`Invalid Claude session ID: ${resumeSessionId}`);
    }
    const previousCapture =
      resumeSessionId && supervisor ? findSessionCapture(resumeSessionId, cwd) : undefined;
    const captureRoot = supervisor ? (previousCapture ?? createCaptureRoot()) : undefined;
    const newSessionId = resumeSessionId ? undefined : randomUUID();

    const args = buildClaudeArgs({
      prompt,
      model,
      effort,
      resumeSessionId,
      newSessionId,
      schema:
        options?.outputFormat?.type === 'json_schema' ? options.outputFormat.schema : undefined,
    });
    const env = buildEnv(options?.env, token);
    const command =
      supervisor && captureRoot
        ? wrapWithSupervisor(binary, args, supervisor, captureRoot, !!previousCapture)
        : { command: binary, args };

    getLog().debug(
      { cwd, model, osJail: !!supervisor, resumed: !!resumeSessionId },
      'claude_cli.query_started'
    );
    const child = spawn(command.command, command.args, {
      cwd,
      env,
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
    const abortSignal = options?.abortSignal;
    const onAbort = (): void => {
      child.kill('SIGTERM');
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    const exited = waitForExit(child);
    let retain = !!supervisor;

    try {
      if (supervisor && captureRoot) {
        // The jail captures the CLI's stdout until it exits; its transcript in
        // the private HOME is the live view (keeps the node from idling out).
        for await (const chunk of tailTranscripts(captureRoot, exited)) yield chunk;
      } else {
        let offset = 0;
        let done = false;
        void exited.then(() => {
          done = true;
        });
        while (!done) {
          await sleep(200);
          const lines = completeLines(stdout, offset);
          offset = lines.offset;
          for (const line of lines.lines) yield* streamChunks(line);
        }
      }
      const exit = await exited;
      if (exit.signal) throw new Error(`claude CLI was terminated by signal ${exit.signal}`);
      const streamText = supervisor ? supervisedStdout(stdout) : stdout;
      const summary = summarizeStream(streamText);
      const resultEvent = summary.result;
      if (!resultEvent) {
        throw new Error(
          `claude CLI ended without a result (exit ${exit.code}).\n` +
            `stderr:\n${preview(stderr)}\n\nstdout:\n${preview(stdout)}`
        );
      }
      if (resultEvent.is_error === true) {
        const message = typeof resultEvent.result === 'string' ? resultEvent.result : 'unknown';
        throw new Error(
          isAuthFailure(message)
            ? `claude CLI is not authenticated: ${message}. ${SETUP_HINT}`
            : `claude CLI failed: ${message}`
        );
      }
      if (model && summary.model && !summary.model.startsWith(model)) {
        throw new Error(`claude CLI ran ${summary.model}, not the requested ${model}`);
      }
      const sessionId = summary.sessionId ?? newSessionId ?? resumeSessionId;
      if (resumeSessionId && sessionId !== resumeSessionId) {
        throw new Error(`claude resumed a different session than ${resumeSessionId}`);
      }
      if (supervisor && captureRoot && sessionId) {
        writeSessionMarker(captureRoot, { sessionId, cwd });
      }
      const text = typeof resultEvent.result === 'string' ? resultEvent.result.trim() : '';
      if (!supervisor && text.length > 0) yield { type: 'assistant', content: text };
      const chunk: MessageChunk = {
        type: 'result',
        ...(sessionId ? { sessionId } : {}),
        ...(captureRoot ? { captureRoot } : {}),
        ...(resumeSessionId ? { resumed: true } : {}),
      };
      const tokens = tokenUsage(resultEvent);
      if (tokens) chunk.tokens = tokens;
      if (typeof resultEvent.total_cost_usd === 'number') chunk.cost = resultEvent.total_cost_usd;
      if (typeof resultEvent.num_turns === 'number') chunk.numTurns = resultEvent.num_turns;
      if (resultEvent.structured_output !== undefined) {
        chunk.structuredOutput = resultEvent.structured_output;
      }
      yield chunk;
    } catch (error) {
      if (!previousCapture) retain = false;
      throw error;
    } finally {
      abortSignal?.removeEventListener('abort', onAbort);
      if (!retain && captureRoot && !previousCapture) {
        rmSync(captureRoot, { recursive: true, force: true });
      }
    }
  }

  getType(): string {
    return 'claude-cli';
  }

  getCapabilities(): ProviderCapabilities {
    return CLAUDE_CLI_CAPABILITIES;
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
    // The bwrap jail is the boundary; inside it the author must run its tools.
    '--dangerously-skip-permissions',
  ];
  if (input.model) args.push('--model', input.model);
  if (input.effort) args.push('--effort', input.effort);
  if (input.resumeSessionId) args.push('--resume', input.resumeSessionId);
  else if (input.newSessionId) args.push('--session-id', input.newSessionId);
  if (input.schema) args.push('--json-schema', JSON.stringify(input.schema));
  // A command file starts with `---` frontmatter; after `--` it is the prompt,
  // not an option (2026-11-22: "error: unknown option '---'").
  args.push('--', input.prompt);
  return args;
}

/** The setup token from CLAUDE_CODE_OAUTH_TOKEN or a private (0600) token file. */
export function readClaudeSetupToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const direct = env[TOKEN_ENV]?.trim();
  if (direct) return direct;
  const path =
    env[TOKEN_FILE_ENV] ||
    env[LEGACY_TOKEN_FILE_ENV] ||
    join(env.HOME || homedir(), DEFAULT_TOKEN_FILE);
  try {
    const info = lstatSync(path);
    if (!info.isFile() || (info.mode & 0o077) !== 0) return undefined;
    const value = readFileSync(path, 'utf8').trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

function buildEnv(
  requestEnv: Record<string, string> | undefined,
  token: string
): Record<string, string> {
  const merged: Record<string, string | undefined> = { ...process.env, ...(requestEnv ?? {}) };
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(merged)) {
    if (value !== undefined && !STRIPPED_ENV.includes(name)) env[name] = value;
  }
  return { ...env, ...JAIL_ENV, [TOKEN_ENV]: token };
}

function wrapWithSupervisor(
  binary: string,
  args: string[],
  spec: SupervisorSpec,
  captureRoot: string,
  reuse: boolean
): { command: string; args: string[] } {
  const supervisorPath = resolveExecutable(spec.supervisorBin);
  if (!supervisorPath) {
    if (spec.failClosed) {
      throw new ClaudeCliJailError(
        `supervisor binary ${spec.supervisorBin} is unavailable; refusing to run unconfined`
      );
    }
    throw new ClaudeCliJailError(`supervisor binary ${spec.supervisorBin} is unavailable`);
  }
  const passEnv = [TOKEN_ENV, ...Object.keys(JAIL_ENV)].flatMap(name => ['--pass-env', name]);
  return {
    command: supervisorPath,
    args: [
      'run',
      '--policy',
      spec.policyPath,
      '--capture-root',
      captureRoot,
      ...(reuse ? ['--reuse-capture-root'] : []),
      ...passEnv,
      '--',
      binary,
      ...args,
    ],
  };
}

export function resolveSupervisor(rawSandbox: unknown): SupervisorSpec | undefined {
  if (!rawSandbox || typeof rawSandbox !== 'object') return undefined;
  const sandbox = rawSandbox as Record<string, unknown>;
  if (sandbox.os !== 'bwrap') return undefined;
  const policyPath = stringValue(sandbox.policy_path);
  const supervisorBin = stringValue(sandbox.supervisor_bin);
  if (!policyPath || !supervisorBin) {
    throw new ClaudeCliJailError('sandbox.os=bwrap requires policy_path and supervisor_bin');
  }
  return { policyPath, supervisorBin, failClosed: sandbox.fail_closed !== false };
}

function resolveClaudeBinary(configured?: string): string {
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

function resolveExecutable(requested: string): string | undefined {
  if (requested.includes('/')) return existsSync(requested) ? requested : undefined;
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, requested);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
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

export function summarizeStream(text: string): StreamSummary {
  const summary: StreamSummary = {};
  for (const line of text.split('\n')) {
    const event = parseObject(line);
    if (!event) continue;
    if (event.type === 'system' && event.subtype === 'init') {
      if (typeof event.session_id === 'string') summary.sessionId = event.session_id;
      if (typeof event.model === 'string') summary.model = event.model;
    }
    if (event.type === 'result') {
      summary.result = event;
      if (typeof event.session_id === 'string') summary.sessionId = event.session_id;
    }
  }
  return summary;
}

/** Map one stream-json or transcript line to Archon chunks. */
export function* streamChunks(line: string): Generator<MessageChunk> {
  const event = parseObject(line);
  if (!event) return;
  const message = event.message as Record<string, unknown> | undefined;
  const content = Array.isArray(message?.content) ? (message?.content as unknown[]) : [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const item = block as Record<string, unknown>;
    if (event.type === 'assistant' && item.type === 'text' && typeof item.text === 'string') {
      if (item.text.trim()) yield { type: 'assistant', content: item.text };
    } else if (event.type === 'assistant' && item.type === 'tool_use') {
      yield {
        type: 'tool',
        toolName: typeof item.name === 'string' ? item.name : 'tool',
        ...(item.input && typeof item.input === 'object'
          ? { toolInput: item.input as Record<string, unknown> }
          : {}),
        ...(typeof item.id === 'string' ? { toolCallId: item.id } : {}),
      };
    } else if (event.type === 'user' && item.type === 'tool_result') {
      yield {
        type: 'tool_result',
        toolName: 'tool',
        toolOutput: preview(resultText(item.content)),
        ...(typeof item.tool_use_id === 'string' ? { toolCallId: item.tool_use_id } : {}),
      };
    }
  }
}

async function* tailTranscripts(
  captureRoot: string,
  exited: Promise<unknown>
): AsyncGenerator<MessageChunk> {
  const projects = join(captureRoot, 'author-home', '.claude', 'projects');
  const offsets = new Map<string, number>();
  // A resumed session appends to its transcript: start at the current end.
  for (const file of transcriptFiles(projects))
    offsets.set(file, readFileSync(file, 'utf8').length);
  let done = false;
  void exited.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    }
  );
  for (;;) {
    const finished = done;
    for (const file of transcriptFiles(projects)) {
      const text = readFileSync(file, 'utf8');
      const lines = completeLines(text, offsets.get(file) ?? 0);
      offsets.set(file, lines.offset);
      for (const line of lines.lines) yield* streamChunks(line);
    }
    if (finished) return;
    await sleep(TRANSCRIPT_POLL_MS);
  }
}

function transcriptFiles(projects: string): string[] {
  if (!existsSync(projects)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(projects, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(projects, entry.name);
    for (const file of readdirSync(dir)) {
      if (file.endsWith('.jsonl')) files.push(join(dir, file));
    }
  }
  return files.sort();
}

function completeLines(text: string, offset: number): { lines: string[]; offset: number } {
  const end = text.lastIndexOf('\n');
  if (end < offset) return { lines: [], offset };
  const lines = text
    .slice(offset, end)
    .split('\n')
    .filter(line => line.trim());
  return { lines, offset: end + 1 };
}

function createCaptureRoot(): string {
  pruneExpiredCaptures();
  return mkdtempSync(join(tmpdir(), CAPTURE_PREFIX));
}

function findSessionCapture(sessionId: string, cwd: string): string {
  pruneExpiredCaptures();
  for (const entry of readdirSync(tmpdir(), { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(CAPTURE_PREFIX)) continue;
    const directory = join(tmpdir(), entry.name);
    const marker = parseObject(readIfExists(join(directory, SESSION_MARKER)));
    if (marker?.sessionId !== sessionId) continue;
    if (marker.cwd !== cwd) {
      throw new Error(`Claude session ${sessionId} belongs to a different working directory`);
    }
    if (!existsSync(join(directory, 'author-home'))) {
      throw new Error(`Claude session ${sessionId} has no reusable isolated HOME`);
    }
    return directory;
  }
  throw new Error(`Claude session ${sessionId} has no retained capture root or has expired`);
}

function writeSessionMarker(directory: string, marker: SessionMarker): void {
  writeFileSync(join(directory, SESSION_MARKER), JSON.stringify(marker), { mode: 0o600 });
  const now = new Date();
  utimesSync(directory, now, now);
}

function pruneExpiredCaptures(now = Date.now()): void {
  const configured = Number(process.env.ARCHON_CLAUDE_CLI_CAPTURE_RETENTION_MS);
  const retention =
    Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_CAPTURE_RETENTION_MS;
  for (const entry of readdirSync(tmpdir(), { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(CAPTURE_PREFIX)) continue;
    const directory = join(tmpdir(), entry.name);
    try {
      if (now - statSync(directory).mtimeMs > retention) {
        rmSync(directory, { recursive: true, force: true });
      }
    } catch (error) {
      getLog().warn({ err: error, captureRoot: directory }, 'claude_cli.capture_prune_failed');
    }
  }
}

function tokenUsage(result: Record<string, unknown>): TokenUsage | undefined {
  const usage = result.usage as Record<string, unknown> | undefined;
  if (!usage) return undefined;
  const number = (value: unknown): number => (typeof value === 'number' ? value : 0);
  const input =
    number(usage.input_tokens) +
    number(usage.cache_creation_input_tokens) +
    number(usage.cache_read_input_tokens);
  const output = number(usage.output_tokens);
  return {
    input,
    output,
    total: input + output,
    ...(typeof result.total_cost_usd === 'number' ? { cost: result.total_cost_usd } : {}),
  };
}

function isAuthFailure(text: string): boolean {
  const normalized = text.toLowerCase();
  return (
    normalized.includes('not logged in') ||
    normalized.includes('please run /login') ||
    normalized.includes('invalid api key') ||
    normalized.includes('oauth token has expired')
  );
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(item =>
        item &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>).text === 'string'
          ? ((item as Record<string, unknown>).text as string)
          : ''
      )
      .join('\n');
  }
  return '';
}

function parseObject(line: string | undefined): Record<string, unknown> | undefined {
  if (!line?.trim()) return undefined;
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function readIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function waitForExit(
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

function preview(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= 2000 ? trimmed : `${trimmed.slice(0, 2000)}...`;
}
