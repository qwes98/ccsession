/** Small text helpers used across normalization, analysis, and reporting. */

/** Character appended when `truncate` drops content. Counts toward the requested limit. */
export const ELLIPSIS = '…';

/**
 * Shorten `value` to at most `limit` characters, ellipsis included.
 *
 * The returned string never exceeds `limit`, so a documented preview cap is a real cap.
 */
export function truncate(value: string, limit: number): string {
  if (limit <= 0) return '';
  if (value.length <= limit) return value;
  if (limit === 1) return ELLIPSIS;
  return value.slice(0, limit - 1) + ELLIPSIS;
}

/** Collapse all runs of whitespace to single spaces and trim. */
export function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** Render a value on one line, truncated, for terminal and timeline summaries. */
export function oneLine(value: string, limit = 120): string {
  return truncate(collapseWhitespace(value), limit);
}

/**
 * Coerce an arbitrary value to a string preview without ever throwing.
 *
 * `JSON.stringify` returns `undefined` for symbols and functions and throws on circular
 * structures, and a hostile `toString` can throw too, so every path is guarded.
 */
export function stringifyUnknown(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (typeof value === 'symbol') return value.description ?? '[symbol]';
  if (typeof value === 'function') return '[function]';
  try {
    const json = JSON.stringify(value);
    if (typeof json === 'string') return json;
  } catch {
    // Circular or non-serializable; fall through to the guarded fallback.
  }
  try {
    return String(value);
  } catch {
    return `[unserializable ${typeof value}]`;
  }
}

/**
 * Recursively cap the length of every string inside a value.
 *
 * Tool inputs are retained on `ToolCallEvent` so `--json` stays faithful, but a raw input can
 * hold an entire file body. Capping bounds memory and keeps large file contents out of report
 * output. Fields the analysis depends on (`command`, `agentPrompt`, target paths) are lifted
 * onto dedicated event fields before this runs, so capping cannot affect analysis results.
 */
export function capStrings(value: unknown, limit: number, maxDepth = 6): unknown {
  if (typeof value === 'string') return truncate(value, limit);
  if (maxDepth <= 0) return Array.isArray(value) || isPlainObject(value) ? '[depth limit]' : value;
  if (Array.isArray(value)) return value.map((v) => capStrings(v, limit, maxDepth - 1));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = capStrings(v, limit, maxDepth - 1);
    return out;
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Escape characters that would break table cells or headings in Markdown output. */
export function escapeMarkdown(value: string): string {
  return value.replace(/([\\`*_[\]<>|])/g, '\\$1');
}

/** Indent every line of a block by `spaces`. */
export function indent(value: string, spaces: number): string {
  const pad = ' '.repeat(spaces);
  return value
    .split('\n')
    .map((line) => (line.length > 0 ? pad + line : line))
    .join('\n');
}
