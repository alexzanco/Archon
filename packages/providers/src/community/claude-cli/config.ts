/**
 * Defaults for the `claude-cli` community provider (`assistants.claude-cli`).
 */
export interface ClaudeCliProviderDefaults {
  [key: string]: unknown;
  /** Model id passed to `claude --model`, e.g. 'claude-opus-5-5'. */
  model?: string;
  /** Effort passed to `claude --effort` (low, medium, high, xhigh, max). */
  effort?: string;
  /** Absolute path to the `claude` binary. Overrides CLAUDE_BIN_PATH / PATH. */
  claudeBinaryPath?: string;
  /**
   * Run without the bwrap supervisor when a node declares none. Off by default:
   * a node without `sandbox.os: bwrap` is refused rather than run unconfined.
   */
  allowUnjailed?: boolean;
}

export function parseClaudeCliConfig(raw: Record<string, unknown>): ClaudeCliProviderDefaults {
  const config: ClaudeCliProviderDefaults = {};
  if (typeof raw.model === 'string') config.model = raw.model;
  if (typeof raw.effort === 'string') config.effort = raw.effort;
  if (typeof raw.claudeBinaryPath === 'string') config.claudeBinaryPath = raw.claudeBinaryPath;
  if (typeof raw.allowUnjailed === 'boolean') config.allowUnjailed = raw.allowUnjailed;
  return config;
}
