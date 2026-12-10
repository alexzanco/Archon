import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';

import { agyConversationDatabasePath, agyTurnTokenUsage, readAgyTokenTotals } from './token-usage';

const tmpRoot = mkdtempSync(join(tmpdir(), 'archon-agy-tokens-'));

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function varint(value: number): number[] {
  const bytes: number[] = [];
  let rest = value;
  for (;;) {
    const byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
    bytes.push(rest ? byte | 0x80 : byte);
    if (!rest) return bytes;
  }
}

function step(fields: [number, number][]): Uint8Array {
  const body = fields.flatMap(([field, value]) => [...varint(field * 8), ...varint(value)]);
  return new Uint8Array([0x0a, 0x02, 0x08, 0x01, 0x12, body.length, ...body]);
}

function writeDatabase(name: string, blobs: (Uint8Array | string)[]): string {
  const path = join(tmpRoot, name);
  const database = new Database(path, { create: true });
  database.run('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)');
  blobs.forEach((blob, index) => {
    database.run('INSERT INTO gen_metadata VALUES (?, ?)', [index, blob]);
  });
  database.close();
  return path;
}

describe('readAgyTokenTotals', () => {
  test('sums new, cached and output tokens across steps', () => {
    const path = writeDatabase('sum.db', [
      step([
        [1, 1525],
        [2, 12981],
        [3, 423],
        [6, 24],
      ]),
      step([
        [1, 1525],
        [2, 4789],
        [3, 120],
        [5, 282988],
      ]),
    ]);
    expect(readAgyTokenTotals(path)).toEqual({
      newInput: 17770,
      cachedInput: 282988,
      output: 543,
      steps: 2,
    });
  });

  test('skips rows without a usage message', () => {
    const path = writeDatabase('skip.db', [
      'not a blob',
      new Uint8Array([1, 2, 3]),
      // fields 1 and 2 but no output count
      step([
        [1, 1],
        [2, 5],
      ]),
      // truncated varint
      new Uint8Array([0x12, 0x04, 0x08, 0xff]),
    ]);
    expect(readAgyTokenTotals(path)).toEqual({ newInput: 0, cachedInput: 0, output: 0, steps: 0 });
  });

  test('returns undefined when the conversation has no database', () => {
    expect(readAgyTokenTotals(join(tmpRoot, 'missing.db'))).toBeUndefined();
  });

  test('locates the conversation database below the app data directory', () => {
    expect(agyConversationDatabasePath('/h/.gemini/antigravity-cli', 'abc')).toBe(
      '/h/.gemini/antigravity-cli/conversations/abc.db'
    );
  });
});

describe('agyTurnTokenUsage', () => {
  test('reports the whole conversation for a first turn', () => {
    expect(
      agyTurnTokenUsage({ newInput: 30, cachedInput: 18, output: 8, steps: 2 }, undefined)
    ).toEqual({ input: 48, output: 8, total: 56 });
  });

  test('reports only the new steps of a resumed turn', () => {
    expect(
      agyTurnTokenUsage(
        { newInput: 34, cachedInput: 118, output: 10, steps: 3 },
        { newInput: 30, cachedInput: 18, output: 8, steps: 2 }
      )
    ).toEqual({ input: 104, output: 2, total: 106 });
  });
});
