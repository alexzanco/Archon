import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import type { MessageChunk, TokenUsage } from '../../types';

const TRANSCRIPT_POLL_MS = 1000;

interface StreamSummary {
  sessionId?: string;
  model?: string;
  result?: Record<string, unknown>;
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

export async function* tailTranscripts(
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

export function completeLines(text: string, offset: number): { lines: string[]; offset: number } {
  const end = text.lastIndexOf('\n');
  if (end < offset) return { lines: [], offset };
  const lines = text
    .slice(offset, end)
    .split('\n')
    .filter(line => line.trim());
  return { lines, offset: end + 1 };
}

export function tokenUsage(result: Record<string, unknown>): TokenUsage | undefined {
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

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function preview(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= 2000 ? trimmed : `${trimmed.slice(0, 2000)}...`;
}
