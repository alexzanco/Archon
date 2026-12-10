import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Authentication for the jailed `claude -p`: a long-lived `claude setup-token`
 * token handed into the jail by name, never the host's own rotating login.
 */

export const TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';

// Archon's strip-cwd-env deletes every CLAUDE_CODE_* variable except auth ones
// at startup, so the file setting has its own prefix; the old name is a fallback.
const TOKEN_FILE_ENV = 'CLAUDE_OAUTH_TOKEN_FILE';

const LEGACY_TOKEN_FILE_ENV = 'CLAUDE_CODE_OAUTH_TOKEN_FILE';

const DEFAULT_TOKEN_FILE = '.config/claude/oauth-token';

export const SETUP_HINT =
  'Run `claude setup-token` and save the token on one line in ~/.config/claude/oauth-token ' +
  '(chmod 600), or set CLAUDE_CODE_OAUTH_TOKEN.';

/** Quiet, non-secret settings the jailed CLI needs; passed by name with the token. */
export const JAIL_ENV: Record<string, string> = {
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

export function buildEnv(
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

export function isAuthFailure(text: string): boolean {
  const normalized = text.toLowerCase();
  return (
    normalized.includes('not logged in') ||
    normalized.includes('please run /login') ||
    normalized.includes('invalid api key') ||
    normalized.includes('oauth token has expired')
  );
}
