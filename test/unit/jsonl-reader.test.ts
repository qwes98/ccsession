/**
 * Unit tests for `src/parser/jsonl-reader.ts`.
 *
 * Fixtures: only pre-existing files under `test/fixtures/` are read
 * (`malformed-session.jsonl`, `simple-session.jsonl`, `not-a-transcript.jsonl`). Every other
 * input is written into a temporary directory by the test itself, so nothing here depends on
 * the machine, the clock, or `~/.claude`.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { JsonlLine, ReadJsonlOptions } from '../../src/parser/jsonl-reader.js';
import { DEFAULT_MAX_LINE_BYTES, readJsonl, readJsonlHead } from '../../src/parser/jsonl-reader.js';
import type { ParseWarning } from '../../src/parser/warnings.js';
import { RAW_PREVIEW_LIMIT } from '../../src/parser/warnings.js';
import { fixturePath, withTempDir } from '../helpers/fixtures.js';

interface Collected {
  lines: JsonlLine[];
  warnings: ParseWarning[];
}

/** Drain `readJsonl` completely, keeping the yielded lines and the warnings side by side. */
async function collect(filePath: string, options?: ReadJsonlOptions): Promise<Collected> {
  const warnings: ParseWarning[] = [];
  const lines: JsonlLine[] = [];
  for await (const line of readJsonl(filePath, (w) => warnings.push(w), options)) {
    lines.push(line);
  }
  return { lines, warnings };
}

/** Index an array without a non-null assertion, failing loudly when the item is missing. */
function at<T>(items: readonly T[], index: number): T {
  const value = items[index];
  if (value === undefined) throw new Error(`expected an item at index ${index}`);
  return value;
}

function writeFile(dir: string, name: string, contents: string): string {
  const filePath = path.join(dir, name);
  writeFileSync(filePath, contents, 'utf8');
  return filePath;
}

describe('readJsonl', () => {
  it('yields every valid line of a clean file in file order', async () => {
    const { lines, warnings } = await collect(fixturePath('simple-session.jsonl'));

    expect(warnings).toEqual([]);
    expect(lines.map((line) => line.lineNumber)).toEqual([1, 2, 3, 4]);
    expect(lines.map((line) => (line.value as { uuid?: string }).uuid)).toEqual([
      'simple-01',
      'simple-02',
      'simple-03',
      'simple-04',
    ]);
  });

  it('numbers lines 1-based, counting blank and skipped lines', async () => {
    // malformed-session.jsonl: line 2 truncated, line 4 a bare number, line 6 blank,
    // line 7 a JSON array. The four usable lines keep their physical positions.
    const { lines } = await collect(fixturePath('malformed-session.jsonl'));

    expect(lines.map((line) => line.lineNumber)).toEqual([1, 3, 5, 8]);
  });

  it('exposes the trimmed source text of each line as `raw`', async () => {
    await withTempDir(async (dir) => {
      const file = writeFile(dir, 'padded.jsonl', '  {"a":1}  \n\t{"b":2}\t\n');
      const { lines } = await collect(file);

      expect(lines.map((line) => line.raw)).toEqual(['{"a":1}', '{"b":2}']);
      expect(lines.map((line) => line.value)).toEqual([{ a: 1 }, { b: 2 }]);
    });
  });

  it('recovers from a malformed JSON line and keeps the lines around it', async () => {
    const { lines, warnings } = await collect(fixturePath('malformed-session.jsonl'));

    const invalidJson = warnings.filter((w) => w.reason.startsWith('invalid JSON'));
    expect(invalidJson).toHaveLength(1);
    expect(at(invalidJson, 0).line).toBe(2);
    expect(at(invalidJson, 0).path).toBe(fixturePath('malformed-session.jsonl'));
    expect(at(invalidJson, 0).rawPreview).toContain('this line was cut off mid');

    // The prompt on line 1 and the tool call on line 3 both survive the bad line between them.
    expect(lines.map((line) => (line.value as { uuid?: string }).uuid)).toEqual([
      'malformed-01',
      'malformed-02',
      'malformed-03',
      'malformed-04',
    ]);
  });

  it('skips blank and whitespace-only lines without warning', async () => {
    await withTempDir(async (dir) => {
      const file = writeFile(dir, 'blanks.jsonl', '\n{"a":1}\n\n   \n\t\n{"b":2}\n\n');
      const { lines, warnings } = await collect(file);

      expect(warnings).toEqual([]);
      expect(lines.map((line) => line.lineNumber)).toEqual([2, 6]);
    });

    // The blank line 6 of the malformed fixture contributes no warning either.
    const { warnings } = await collect(fixturePath('malformed-session.jsonl'));
    expect(warnings.map((w) => w.line)).toEqual([2, 4, 7]);
  });

  it('warns on JSON values that are not objects, naming the type it found', async () => {
    const { warnings } = await collect(fixturePath('malformed-session.jsonl'));

    const nonObject = warnings.filter((w) => w.reason.startsWith('expected a JSON object'));
    expect(nonObject.map((w) => [w.line, w.reason])).toEqual([
      [4, 'expected a JSON object, found number'],
      [7, 'expected a JSON object, found array'],
    ]);
    expect(at(nonObject, 0).rawPreview).toBe('42');
    expect(at(nonObject, 1).rawPreview).toBe('["not","an","object"]');
  });

  it('distinguishes null, string and boolean top-level values', async () => {
    await withTempDir(async (dir) => {
      const file = writeFile(dir, 'scalars.jsonl', 'null\n"text"\ntrue\n{"ok":1}\n');
      const { lines, warnings } = await collect(file);

      expect(warnings.map((w) => w.reason)).toEqual([
        'expected a JSON object, found null',
        'expected a JSON object, found string',
        'expected a JSON object, found boolean',
      ]);
      expect(lines).toHaveLength(1);
      expect(at(lines, 0).value).toEqual({ ok: 1 });
    });
  });

  it('skips an oversized line, reports its byte size, and keeps reading', async () => {
    await withTempDir(async (dir) => {
      const huge = `{"pad":"${'x'.repeat(200)}"}`;
      const file = writeFile(dir, 'oversized.jsonl', `{"a":1}\n${huge}\n{"b":2}\n`);
      const { lines, warnings } = await collect(file, { maxLineBytes: 32 });

      expect(lines.map((line) => line.value)).toEqual([{ a: 1 }, { b: 2 }]);
      expect(warnings).toHaveLength(1);
      expect(at(warnings, 0).line).toBe(2);
      expect(at(warnings, 0).reason).toBe(
        `line exceeds 32 bytes (${Buffer.byteLength(huge, 'utf8')}); skipped`,
      );
    });
  });

  it('measures the oversize threshold in bytes, not characters', async () => {
    await withTempDir(async (dir) => {
      // Ten astral-plane characters: 10 UTF-16 code units of text, 40 UTF-8 bytes in the line.
      const line = `{"e":"${'\u{1F600}'.repeat(10)}"}`;
      const file = writeFile(dir, 'wide.jsonl', `${line}\n`);

      expect(line.length).toBeLessThan(40);
      expect(Buffer.byteLength(line, 'utf8')).toBeGreaterThan(40);

      const { lines, warnings } = await collect(file, { maxLineBytes: 40 });
      expect(lines).toEqual([]);
      expect(at(warnings, 0).reason).toContain('line exceeds 40 bytes');
    });
  });

  it('defaults the line cap to 8 MiB', async () => {
    expect(DEFAULT_MAX_LINE_BYTES).toBe(8 * 1024 * 1024);

    await withTempDir(async (dir) => {
      const file = writeFile(dir, 'large-but-allowed.jsonl', `{"pad":"${'x'.repeat(70000)}"}\n`);
      const { lines, warnings } = await collect(file);

      expect(warnings).toEqual([]);
      expect(lines).toHaveLength(1);
    });
  });

  it('bounds the warning preview and marks it as cut', async () => {
    await withTempDir(async (dir) => {
      // Unterminated string, far longer than the preview limit.
      const file = writeFile(dir, 'long-bad.jsonl', `{"a":"${'y'.repeat(500)}\n`);
      const { warnings } = await collect(file);

      const preview = at(warnings, 0).rawPreview;
      expect(preview).toBeDefined();
      expect(preview?.endsWith('…')).toBe(true);
      // The excerpt is bounded by the shared preview limit (the ellipsis costs one extra char).
      expect(preview?.length).toBeLessThanOrEqual(RAW_PREVIEW_LIMIT + 1);
    });
  });

  it('leaves a preview un-marked when the whole line fits', async () => {
    await withTempDir(async (dir) => {
      const file = writeFile(dir, 'short-bad.jsonl', '{"a":\n');
      const { warnings } = await collect(file);

      expect(at(warnings, 0).rawPreview).toBe('{"a":');
    });
  });

  it('handles CRLF line endings and a missing final newline', async () => {
    await withTempDir(async (dir) => {
      const file = writeFile(dir, 'crlf.jsonl', '{"a":1}\r\n{"b":2}\r\n{"c":3}');
      const { lines, warnings } = await collect(file);

      expect(warnings).toEqual([]);
      expect(lines.map((line) => line.lineNumber)).toEqual([1, 2, 3]);
      expect(lines.map((line) => line.value)).toEqual([{ a: 1 }, { b: 2 }, { c: 3 }]);
    });
  });

  it('reads lazily: abandoning the iterator stops the scan', async () => {
    await withTempDir(async (dir) => {
      const file = writeFile(dir, 'lazy.jsonl', '{"a":1}\nnot json\n{"c":3}\n');
      const warnings: ParseWarning[] = [];
      const seen: JsonlLine[] = [];

      for await (const line of readJsonl(file, (w) => warnings.push(w))) {
        seen.push(line);
        break;
      }

      expect(seen).toHaveLength(1);
      // The malformed line 2 was never inspected, so it produced no warning.
      expect(warnings).toEqual([]);
    });
  });

  it('yields nothing for an empty file', async () => {
    await withTempDir(async (dir) => {
      const file = writeFile(dir, 'empty.jsonl', '');
      const { lines, warnings } = await collect(file);

      expect(lines).toEqual([]);
      expect(warnings).toEqual([]);
    });
  });

  it('throws an error naming the path when the file does not exist', async () => {
    await withTempDir(async (dir) => {
      const missing = path.join(dir, 'does-not-exist.jsonl');
      await expect(collect(missing)).rejects.toThrow(
        new RegExp(
          `Cannot read transcript file: ${missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
        ),
      );
      await expect(collect(missing)).rejects.toThrow(/ENOENT/);
    });
  });
});

describe('readJsonlHead', () => {
  it('returns at most `limit` parsed values', async () => {
    const head = await readJsonlHead(fixturePath('simple-session.jsonl'), 2);

    expect(head).toHaveLength(2);
    expect((head[0] as { uuid?: string }).uuid).toBe('simple-01');
    expect((head[1] as { uuid?: string }).uuid).toBe('simple-02');
  });

  it('returns fewer values than the limit when the file is shorter', async () => {
    const head = await readJsonlHead(fixturePath('not-a-transcript.jsonl'), 50);

    expect(head).toEqual([
      { a: 1 },
      { a: 2, b: 'two' },
      { a: 3, nested: { c: true } },
      {
        totals: [1, 2, 3],
      },
    ]);
  });

  it('stops before reading the whole file once the limit is reached', async () => {
    await withTempDir(async (dir) => {
      // Line 3 is unreadable. Asking for two values must never reach it.
      const file = writeFile(dir, 'stop-early.jsonl', '{"a":1}\n{"b":2}\nnot json\n{"d":4}\n');
      const head = await readJsonlHead(file, 2);

      expect(head).toEqual([{ a: 1 }, { b: 2 }]);
    });
  });

  it('gives up after a bounded scan when the head is all unparsable', async () => {
    await withTempDir(async (dir) => {
      // The scan budget for limit 1 is well under 40 lines, so the valid tail is never reached.
      const junk = Array.from({ length: 40 }, (_, i) => `not json ${i}`).join('\n');
      const file = writeFile(dir, 'junk-head.jsonl', `${junk}\n{"real":true}\n`);

      expect(await readJsonlHead(file, 1)).toEqual([]);
    });
  });

  it('does not spend its scan budget on blank lines', async () => {
    await withTempDir(async (dir) => {
      const blanks = '\n'.repeat(200);
      const file = writeFile(dir, 'blank-head.jsonl', `${blanks}{"real":true}\n`);

      expect(await readJsonlHead(file, 1)).toEqual([{ real: true }]);
    });
  });

  it('skips a malformed line inside the head without warning or throwing', async () => {
    await withTempDir(async (dir) => {
      const file = writeFile(dir, 'mixed-head.jsonl', '{"a":1}\nnot json\n{"c":3}\n');

      expect(await readJsonlHead(file, 3)).toEqual([{ a: 1 }, { c: 3 }]);
    });
  });

  it('returns an empty array for a missing file instead of throwing', async () => {
    await withTempDir(async (dir) => {
      expect(await readJsonlHead(path.join(dir, 'nope.jsonl'), 5)).toEqual([]);
    });
  });

  it('returns an empty array for a non-positive or non-finite limit', async () => {
    const file = fixturePath('simple-session.jsonl');

    expect(await readJsonlHead(file, 0)).toEqual([]);
    expect(await readJsonlHead(file, -3)).toEqual([]);
    expect(await readJsonlHead(file, Number.NaN)).toEqual([]);
    expect(await readJsonlHead(file, Number.POSITIVE_INFINITY)).toEqual([]);
  });
});
