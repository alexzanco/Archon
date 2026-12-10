import type { SendQueryOptions } from '../../types';
import { parseSupervisorSpec, type SupervisorSpec } from '../shared/os-jail';
import type { AgyProviderDefaults } from './config';

export interface AgyRunOptions {
  model?: string;
  printTimeout?: string;
  sandbox: boolean;
  dangerouslySkipPermissions: boolean;
  additionalDirectories: string[];
  transcriptToolEvents: boolean;
  supervisor?: SupervisorSpec;
  /** Configured token file to seed into a fresh jailed HOME; undefined = default. */
  oauthTokenPath?: string;
}

export function resolveRunOptions(
  config: AgyProviderDefaults,
  options: SendQueryOptions | undefined
): AgyRunOptions {
  const nodeConfig = options?.nodeConfig;
  const supervisor = parseSupervisorSpec(nodeConfig?.sandbox);
  const nodeSandbox = nodeConfig?.sandbox;
  const providerSandbox = resolveSandbox(nodeSandbox, config.sandbox);
  return {
    model: options?.model ?? stringFromNode(nodeConfig?.model) ?? config.model,
    printTimeout: stringFromNode(nodeConfig?.printTimeout) ?? config.printTimeout,
    sandbox:
      supervisor &&
      !(
        nodeSandbox &&
        typeof nodeSandbox === 'object' &&
        (nodeSandbox as Record<string, unknown>).enabled === true
      )
        ? false
        : providerSandbox,
    dangerouslySkipPermissions:
      booleanFromNode(nodeConfig?.dangerouslySkipPermissions) ??
      booleanFromNode(nodeConfig?.dangerously_skip_permissions) ??
      config.dangerouslySkipPermissions ??
      false,
    transcriptToolEvents:
      booleanFromNode(nodeConfig?.transcriptToolEvents) ??
      booleanFromNode(nodeConfig?.transcript_tool_events) ??
      config.transcriptToolEvents ??
      true,
    supervisor,
    oauthTokenPath: config.oauthTokenPath,
    additionalDirectories: [
      ...(config.additionalDirectories ?? []),
      ...stringArrayFromNode(nodeConfig?.additionalDirectories),
      ...stringArrayFromNode(nodeConfig?.additional_directories),
    ],
  };
}

export function buildAgyArgs(
  options: AgyRunOptions,
  prompt: string,
  logFilePath: string,
  resumeSessionId?: string
): string[] {
  const args = ['--print', prompt];

  if (resumeSessionId) args.push('--conversation', resumeSessionId);

  if (options.model) {
    args.push('--model', options.model);
  }

  if (options.printTimeout) {
    args.push('--print-timeout', options.printTimeout);
  }

  if (options.sandbox) {
    args.push('--sandbox');
  }

  if (options.dangerouslySkipPermissions) {
    args.push('--dangerously-skip-permissions');
  }

  args.push('--log-file', logFilePath);

  for (const directory of options.additionalDirectories) {
    args.push('--add-dir', directory);
  }

  return args;
}

function resolveSandbox(rawSandbox: unknown, configSandbox: boolean | undefined): boolean {
  if (typeof rawSandbox === 'boolean') return rawSandbox;
  if (rawSandbox && typeof rawSandbox === 'object') {
    const record = rawSandbox as Record<string, unknown>;
    if (typeof record.enabled === 'boolean') return record.enabled;
    if (record.os !== undefined) return false;
  }
  return configSandbox ?? false;
}

function stringFromNode(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function booleanFromNode(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function stringArrayFromNode(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}
