import type { ProviderCapabilities } from '../../types';

/**
 * `claude-cli` drives the unmodified `claude -p` binary, usually inside the
 * consumer's bwrap supervisor. Session resume reuses the jailed HOME; the CLI
 * enforces `--json-schema` itself.
 */
export const CLAUDE_CLI_CAPABILITIES: ProviderCapabilities = {
  sessionResume: true,
  mcp: false,
  hooks: false,
  skills: false,
  agents: false,
  toolRestrictions: false,
  structuredOutput: 'enforced',
  envInjection: true,
  costControl: false,
  effortControl: true,
  thinkingControl: false,
  fallbackModel: false,
  sandbox: true,
  nativeTools: false,
};
