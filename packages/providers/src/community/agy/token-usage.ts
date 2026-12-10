import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { TokenUsage } from '../../types';

/**
 * AGY does not print token usage. It records one protobuf message per model
 * step in its per-conversation SQLite database,
 * `<app data dir>/conversations/<conversationId>.db`, table `gen_metadata`.
 * Each blob holds a nested message (tag 2, length-delimited) whose varint
 * fields are: 1 = model id, 2 = new input tokens, 3 = output tokens,
 * 5 = cached input tokens.
 */

export interface AgyTokenTotals {
  newInput: number;
  cachedInput: number;
  output: number;
  steps: number;
}

export function agyConversationDatabasePath(appDataDir: string, conversationId: string): string {
  return join(appDataDir, 'conversations', `${conversationId}.db`);
}

/** Sum the token counts of every recorded step. Undefined when there is no database. */
export function readAgyTokenTotals(databasePath: string): AgyTokenTotals | undefined {
  if (!existsSync(databasePath)) return undefined;
  const database = new Database(databasePath, { readonly: true });
  try {
    const rows = database
      .query<{ data: unknown }, []>('SELECT data FROM gen_metadata ORDER BY idx')
      .all();
    const totals: AgyTokenTotals = { newInput: 0, cachedInput: 0, output: 0, steps: 0 };
    for (const row of rows) {
      if (!(row.data instanceof Uint8Array)) continue;
      const fields = decodeStepUsage(row.data);
      if (!fields) continue;
      totals.newInput += fields.get(2) ?? 0;
      totals.output += fields.get(3) ?? 0;
      totals.cachedInput += fields.get(5) ?? 0;
      totals.steps += 1;
    }
    return totals;
  } finally {
    database.close();
  }
}

/**
 * Token usage of one turn: the conversation totals after the turn minus the
 * totals before it (a resumed conversation's database already holds earlier
 * turns). Input includes cached input, as for the Claude providers.
 */
export function agyTurnTokenUsage(
  after: AgyTokenTotals,
  before: AgyTokenTotals | undefined
): TokenUsage {
  const newInput = after.newInput - (before?.newInput ?? 0);
  const cachedInput = after.cachedInput - (before?.cachedInput ?? 0);
  const output = after.output - (before?.output ?? 0);
  const input = newInput + cachedInput;
  return { input, output, total: input + output };
}

/**
 * Find the first `0x12 <len> 0x08` (tag 2, then a field-1 varint key) and read
 * up to four varint fields from there. Returns them when fields 1, 2 and 3 are
 * all present. `<len>` is never 0x0a, matching the reference decoder.
 */
function decodeStepUsage(blob: Uint8Array): Map<number, number> | undefined {
  for (let start = 0; start + 2 < blob.length; start += 1) {
    if (blob[start] !== 0x12 || blob[start + 1] === 0x0a || blob[start + 2] !== 0x08) continue;
    const fields = new Map<number, number>();
    let index = start + 2;
    try {
      for (let count = 0; count < 4; count += 1) {
        const key = readVarint(blob, index);
        index = key.next;
        if ((key.value & 7) !== 0) break;
        const value = readVarint(blob, index);
        index = value.next;
        fields.set(Math.floor(key.value / 8), value.value);
      }
    } catch {
      start += 2; // like a regex scan, the next candidate starts after this match
      continue;
    }
    if (fields.has(1) && fields.has(2) && fields.has(3)) return fields;
    start += 2;
  }
  return undefined;
}

function readVarint(data: Uint8Array, start: number): { value: number; next: number } {
  let value = 0;
  let multiplier = 1;
  for (let index = start; index < data.length; index += 1) {
    const byte = data[index];
    value += (byte & 0x7f) * multiplier;
    multiplier *= 128;
    if ((byte & 0x80) === 0) return { value, next: index + 1 };
  }
  throw new RangeError('truncated protobuf varint');
}
