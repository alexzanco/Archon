import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createLogger } from '@archon/paths';

import type {
  IAgentProvider,
  MessageChunk,
  ProviderCapabilities,
  SendQueryOptions,
} from '../../types';
import {
  SESSION_ID_PATTERN,
  createSessionFolder,
  openSessionFolder,
  writeSessionMarker,
} from '../shared/os-jail';
import { SETUP_HINT, buildEnv, isAuthFailure, readClaudeSetupToken } from './auth';
import { CLAUDE_CLI_CAPABILITIES } from './capabilities';
import { parseClaudeCliConfig } from './config';
import {
  ClaudeCliJailError,
  buildClaudeArgs,
  resolveClaudeBinary,
  resolveSupervisor,
  supervisedStdout,
  waitForExit,
  wrapWithSupervisor,
} from './process';
import {
  completeLines,
  preview,
  sleep,
  streamChunks,
  summarizeStream,
  tailTranscripts,
  tokenUsage,
} from './stream';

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

const PROVIDER_ID = 'claude-cli';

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
    if (resumeSessionId && !SESSION_ID_PATTERN.test(resumeSessionId)) {
      throw new Error(`Invalid Claude session ID: ${resumeSessionId}`);
    }
    const previousCapture =
      resumeSessionId && supervisor
        ? openSessionFolder(PROVIDER_ID, resumeSessionId, cwd, 'Claude session')
        : undefined;
    // The session id is chosen up front, so the folder gets its final name now.
    const newSessionId = resumeSessionId ? undefined : randomUUID();
    const captureRoot = supervisor
      ? (previousCapture ?? createSessionFolder(PROVIDER_ID, newSessionId))
      : undefined;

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
      if (newSessionId && sessionId !== newSessionId) {
        // The folder is named after the requested id; a resume would not find it.
        getLog().warn({ requested: newSessionId, sessionId }, 'claude_cli.session_id_mismatch');
      }
      if (supervisor && captureRoot && sessionId) {
        writeSessionMarker(captureRoot, cwd);
      }
      const text = typeof resultEvent.result === 'string' ? resultEvent.result.trim() : '';
      if (!supervisor && text.length > 0) yield { type: 'assistant', content: text };
      const chunk: MessageChunk = {
        type: 'result',
        ...(sessionId ? { sessionId } : {}),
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

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
