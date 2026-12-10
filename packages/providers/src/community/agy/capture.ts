import { join } from 'node:path';
import { createLogger } from '@archon/paths';

import { createSessionFolder } from '../shared/os-jail';
import {
  agyConversationDatabasePath,
  readAgyTokenTotals,
  type AgyTokenTotals,
} from './token-usage';

export interface AgyTranscriptCapture {
  directory: string;
  logFilePath: string;
}

export const AGY_PROVIDER_ID = 'agy';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.agy');
  return cachedLog;
}

/** AGY's app data directory inside the jailed HOME (`author-home/`) of a capture root. */
export function jailedAppDataDir(captureRoot: string): string {
  return join(captureRoot, 'author-home', '.gemini', 'antigravity-cli');
}

/** Best-effort: token accounting must not fail a turn that already succeeded. */
export function readTokenTotals(
  captureRoot: string,
  conversationId: string
): AgyTokenTotals | undefined {
  try {
    return readAgyTokenTotals(
      agyConversationDatabasePath(jailedAppDataDir(captureRoot), conversationId)
    );
  } catch (error) {
    getLog().warn({ err: error, conversationId }, 'agy.token_usage_read_failed');
    return undefined;
  }
}

export function createTranscriptCapture(): AgyTranscriptCapture {
  const directory = createSessionFolder(AGY_PROVIDER_ID);
  return { directory, logFilePath: join(directory, 'agy.log') };
}
