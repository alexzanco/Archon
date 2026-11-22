import { isRegisteredProvider, registerProvider } from '../../registry';

import { CLAUDE_CLI_CAPABILITIES } from './capabilities';
import { ClaudeCliProvider } from './provider';

/** Register the jailed `claude -p` community provider. */
export function registerClaudeCliProvider(): void {
  if (isRegisteredProvider('claude-cli')) return;
  registerProvider({
    id: 'claude-cli',
    displayName: 'Claude Code CLI (jailed claude -p)',
    factory: () => new ClaudeCliProvider(),
    capabilities: CLAUDE_CLI_CAPABILITIES,
    builtIn: false,
    credentials: { kind: 'dynamic' },
  });
}
