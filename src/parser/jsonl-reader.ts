/**
 * Streaming JSON Lines reader.
 *
 * Transcripts routinely reach tens of megabytes, so the whole file is never held in memory:
 * lines are pulled through `readline` one at a time and handed to the caller as they arrive.
 * Every recoverable problem — a blank line, an oversized line, unparsable JSON, a non-object
 * value — becomes a warning and the read continues. Only an unopenable file is fatal, because
 * then there is nothing to read at all.
 */
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

import { isRecord } from './raw-types.js';
import { makeWarning, RAW_PREVIEW_LIMIT, type ParseWarning } from './warnings.js';

export interface JsonlLine {
  /** 1-based physical position in the file, counting blank and skipped lines. */
  lineNumber: number;
  raw: string;
  value: unknown;
}

export interface ReadJsonlOptions {
  /** Lines longer than this are reported and skipped. */
  maxLineBytes?: number;
}

export const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024;

/**
 * Streams a `.jsonl` file line by line, yielding successfully parsed JSON objects.
 *
 * Throws only when the file cannot be read; every other failure is reported via `onWarning`.
 */
export async function* readJsonl(
  filePath: string,
  onWarning: (warning: ParseWarning) => void,
  options: ReadJsonlOptions = {},
): AsyncGenerator<JsonlLine> {
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  let lineNumber = 0;

  try {
    for await (const line of reader) {
      lineNumber += 1;
      const outcome = inspectLine(line, maxLineBytes);
      if (outcome.warning) {
        onWarning(
          makeWarning(lineNumber, outcome.warning.reason, outcome.warning.preview, filePath),
        );
        continue;
      }
      if (!outcome.parsed) continue;
      yield { lineNumber, raw: outcome.parsed.text, value: outcome.parsed.value };
    }
  } catch (error) {
    throw new Error(`Cannot read transcript file: ${filePath} (${describeError(error)})`);
  } finally {
    reader.close();
    stream.destroy();
  }
}

/**
 * Reads up to `limit` parsed values from the head of a file for cheap probing.
 *
 * Never throws: an unreadable file yields an empty array, and unparsable lines are skipped.
 * Scanning stops as soon as `limit` values are collected or the scan budget is spent, so a
 * large file is never read in full.
 */
export async function readJsonlHead(filePath: string, limit: number): Promise<unknown[]> {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const values: unknown[] = [];
  const scanBudget = limit * 4 + 16;
  let scanned = 0;

  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      const outcome = inspectLine(line, DEFAULT_MAX_LINE_BYTES);
      if (outcome.blank) continue;
      scanned += 1;
      if (outcome.parsed) values.push(outcome.parsed.value);
      if (values.length >= limit || scanned >= scanBudget) break;
    }
  } catch {
    // Probing tolerates an unreadable or truncated file; callers get whatever was legible.
  } finally {
    reader.close();
    stream.destroy();
  }
  return values;
}

interface LineOutcome {
  blank?: boolean;
  parsed?: { text: string; value: unknown };
  warning?: { reason: string; preview?: string };
}

/** Classifies one raw line: blank, oversized, unparsable, non-object, or a usable value. */
function inspectLine(line: string, maxLineBytes: number): LineOutcome {
  const text = line.trim();
  if (text.length === 0) return { blank: true };

  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > maxLineBytes) {
    return {
      warning: {
        reason: `line exceeds ${maxLineBytes} bytes (${bytes}); skipped`,
        preview: preview(text),
      },
    };
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { warning: { reason: `invalid JSON: ${describeError(error)}`, preview: preview(text) } };
  }

  if (!isRecord(value)) {
    return {
      warning: {
        reason: `expected a JSON object, found ${describeJsonType(value)}`,
        preview: preview(text),
      },
    };
  }
  return { parsed: { text, value } };
}

/** Keeps one character past the warning limit so `makeWarning` marks the excerpt as cut. */
function preview(text: string): string {
  return text.slice(0, RAW_PREVIEW_LIMIT + 1);
}

function describeJsonType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
