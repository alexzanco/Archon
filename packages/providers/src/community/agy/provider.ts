import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createLogger } from '@archon/paths';

import type {
  IAgentProvider,
  MessageChunk,
  ProviderCapabilities,
  SendQueryOptions,
} from '../../types';
import {
  augmentPromptForJsonSchema,
  tryParseStructuredOutput,
} from '../../shared/structured-output';
import { claimSessionFolder, openSessionFolder, writeSessionMarker } from '../shared/os-jail';
import { resolveAgyBinaryPath } from './binary-resolver';
import { AGY_CAPABILITIES } from './capabilities';
import {
  AGY_PROVIDER_ID,
  createTranscriptCapture,
  jailedAppDataDir,
  readTokenTotals,
  type AgyTranscriptCapture,
} from './capture';
import { assertModelPinHonoured, formatAgyAuthError, isAgyAuthFailure } from './checks';
import { parseAgyConfig } from './config';
import { startAgyPrint } from './process';
import { buildAgyArgs, resolveRunOptions } from './run-options';
import { agyTurnTokenUsage } from './token-usage';
import {
  agyConversationIdFromLog,
  agyTranscriptPath,
  tailAgyToolChunksFromLog,
} from './transcript-tools';

const AGY_CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.agy');
  return cachedLog;
}

export class AgyProvider implements IAgentProvider {
  async *sendQuery(
    prompt: string,
    cwd: string,
    resumeSessionId?: string,
    options?: SendQueryOptions
  ): AsyncGenerator<MessageChunk> {
    const config = parseAgyConfig(options?.assistantConfig ?? {});
    const runOptions = resolveRunOptions(config, options);
    const binaryPath = await resolveAgyBinaryPath(config.agyBinaryPath);
    const finalPrompt =
      options?.outputFormat?.type === 'json_schema'
        ? augmentPromptForJsonSchema(prompt, options.outputFormat.schema)
        : prompt;
    // Each invocation logs its conversation ID. A supervised resume must reuse
    // the capture root because the supervisor stores AGY's isolated HOME there.
    const previousCapture =
      resumeSessionId && runOptions.supervisor
        ? openSessionFolder(AGY_PROVIDER_ID, resumeSessionId, cwd, 'AGY conversation')
        : undefined;
    // A fresh run does not know its conversation id yet: it starts in a pending
    // folder that is renamed to the id after the run.
    const transcriptCapture: AgyTranscriptCapture = previousCapture
      ? {
          directory: previousCapture,
          logFilePath: join(previousCapture, `agy-${randomUUID()}.log`),
        }
      : createTranscriptCapture();
    // A resumed transcript keeps growing; tool rows before this offset belong to
    // earlier turns.
    const previousTranscriptPath =
      previousCapture && resumeSessionId
        ? agyTranscriptPath(jailedAppDataDir(previousCapture), resumeSessionId)
        : undefined;
    // Likewise the conversation database already counts earlier turns' tokens.
    const tokensBefore =
      previousCapture && resumeSessionId
        ? readTokenTotals(previousCapture, resumeSessionId)
        : undefined;
    const initialTranscriptOffset =
      previousTranscriptPath && existsSync(previousTranscriptPath)
        ? readFileSync(previousTranscriptPath, 'utf8').length
        : 0;
    const args = buildAgyArgs(
      runOptions,
      finalPrompt,
      transcriptCapture.logFilePath,
      resumeSessionId
    );
    let retainTranscriptCapture = false;

    try {
      getLog().debug(
        {
          cwd,
          hasModel: runOptions.model !== undefined,
          osJail: runOptions.supervisor !== undefined,
        },
        'agy.query_started'
      );
      const run = startAgyPrint(
        binaryPath,
        args,
        cwd,
        options,
        previousCapture && runOptions.supervisor
          ? { ...runOptions.supervisor, failClosed: true }
          : runOptions.supervisor,
        transcriptCapture.directory,
        previousCapture !== undefined,
        runOptions.oauthTokenPath
      );
      retainTranscriptCapture = run.usesSupervisor || previousCapture !== undefined;
      if (transcriptCapture && runOptions.transcriptToolEvents) {
        try {
          for await (const chunk of tailAgyToolChunksFromLog(
            transcriptCapture.logFilePath,
            run.done,
            runOptions.supervisor ? transcriptCapture.directory : undefined,
            initialTranscriptOffset
          )) {
            yield chunk;
          }
        } catch (error) {
          getLog().warn({ err: error }, 'agy.transcript_tool_events_failed');
        }
      }

      const result = await run.done;
      const combinedOutput = `${result.stdout}\n${result.stderr}`;
      if (runOptions.model && transcriptCapture && existsSync(transcriptCapture.logFilePath)) {
        assertModelPinHonoured(
          runOptions.model,
          readFileSync(transcriptCapture.logFilePath, 'utf8')
        );
      }
      if (isAgyAuthFailure(combinedOutput)) {
        throw new Error(formatAgyAuthError());
      }

      const logText = existsSync(transcriptCapture.logFilePath)
        ? readFileSync(transcriptCapture.logFilePath, 'utf8')
        : '';
      const reportedSessionId = agyConversationIdFromLog(logText);
      if (resumeSessionId && reportedSessionId && reportedSessionId !== resumeSessionId) {
        throw new Error(`AGY resumed a different conversation than ${resumeSessionId}`);
      }
      const sessionId = reportedSessionId ?? resumeSessionId;
      if (run.usesSupervisor && sessionId && AGY_CONVERSATION_ID.test(sessionId)) {
        writeSessionMarker(transcriptCapture.directory, cwd);
        if (!previousCapture) {
          // On failure the folder stays pending: the run's result stands, but a
          // later resume of this conversation fails with a clear error.
          const claimed = claimSessionFolder(
            AGY_PROVIDER_ID,
            transcriptCapture.directory,
            sessionId
          );
          if (claimed) transcriptCapture.directory = claimed;
        }
      }

      const content = result.stdout.trim();
      if (content.length > 0) {
        yield { type: 'assistant', content };
      }

      const resultChunk: MessageChunk = {
        type: 'result',
        ...(sessionId ? { sessionId } : {}),
      };
      // Token usage comes from the retained isolated HOME of a supervised run.
      const tokensAfter =
        run.usesSupervisor && sessionId
          ? readTokenTotals(transcriptCapture.directory, sessionId)
          : undefined;
      if (tokensAfter) {
        resultChunk.tokens = agyTurnTokenUsage(tokensAfter, tokensBefore);
        getLog().info(
          { conversationId: sessionId, resumed: tokensBefore !== undefined, ...resultChunk.tokens },
          'agy.token_usage_completed'
        );
      }
      if (options?.outputFormat?.type === 'json_schema') {
        const structuredOutput = tryParseStructuredOutput(content);
        if (structuredOutput !== undefined) {
          resultChunk.structuredOutput = structuredOutput;
        } else {
          getLog().warn({}, 'agy.structured_output_parse_failed');
        }
      }
      yield resultChunk;
    } finally {
      if (!retainTranscriptCapture) {
        rmSync(transcriptCapture.directory, { recursive: true, force: true });
      } else {
        getLog().info({ sessionDir: transcriptCapture.directory }, 'agy.capture_retained');
      }
    }
  }

  getType(): string {
    return 'agy';
  }

  getCapabilities(): ProviderCapabilities {
    return AGY_CAPABILITIES;
  }
}
