/**
 * Transcript parsing pipeline: raw JSONL lines in, normalized events out.
 *
 * The parser owns file traversal and failure containment; it delegates every decision about
 * what a line *means* to `src/normalization`. A single unreadable line — whether it is
 * malformed JSON or a shape the normalizer chokes on — costs one warning and, at worst, one
 * `unknown` event. It never ends the read.
 */
import type { NormalizedEvent, UnknownEvent } from '../domain/events.js';
import type { NormalizeContext } from '../normalization/normalize-event.js';
import { normalizeLine } from '../normalization/normalize-event.js';
import { truncate } from '../utils/text.js';

import { readJsonl } from './jsonl-reader.js';
import {
  asString,
  isRecord,
  type RawLine,
  type RawRecord,
  type RawTranscriptLine,
} from './raw-types.js';
import { makeWarning, RAW_PREVIEW_LIMIT, type ParseWarning } from './warnings.js';

export interface ParseResult {
  events: NormalizedEvent[];
  warnings: ParseWarning[];
}

export interface ParseTranscriptOptions {
  source?: 'main' | 'subagent';
  /** Stamped on every event produced from this file. */
  agentId?: string;
  /** First sequence number handed out; lets several files share one ordering. */
  startSequence?: number;
}

/** Streams `filePath` and normalizes it. Throws only when the file itself cannot be read. */
export async function parseTranscript(
  filePath: string,
  options: ParseTranscriptOptions = {},
): Promise<ParseResult> {
  const events: NormalizedEvent[] = [];
  const warnings: ParseWarning[] = [];
  const context = createContext(options, warnings, filePath);

  for await (const line of readJsonl(filePath, (warning) => warnings.push(warning))) {
    if (!isRecord(line.value)) continue;
    consumeLine(
      { lineNumber: line.lineNumber, value: asTranscriptLine(line.value) },
      context,
      events,
      warnings,
      filePath,
    );
  }

  return { events, warnings };
}

/** The same pipeline over lines already in memory. */
export function parseLines(lines: RawLine[], options: ParseTranscriptOptions = {}): ParseResult {
  const events: NormalizedEvent[] = [];
  const warnings: ParseWarning[] = [];
  const context = createContext(options, warnings);

  for (const line of lines) {
    consumeLine(line, context, events, warnings);
  }

  return { events, warnings };
}

/** Line types that carry a conversation turn. */
const MESSAGE_LINE_TYPES = new Set(['user', 'assistant', 'system', 'attachment']);

/** Control line types whose names are specific enough to identify the format on their own. */
const DISTINCTIVE_CONTROL_TYPES = new Set([
  'last-prompt',
  'permission-mode',
  'file-history-snapshot',
  'file-history-delta',
  'cost-state',
  'ai-title',
  'atis-latch',
  'queue-operation',
  'bridge-session',
  'agent-name',
  'frame-link',
  'fork-context-ref',
  'artifact-autoreact-ledger',
  'artifact-comment-monitor',
]);

/** Control line types with common names, accepted only alongside a session-scoped field. */
const GENERIC_CONTROL_TYPES = new Set(['mode', 'started', 'result', 'summary']);

/** Fields that tie a line to a Claude Code session or agent lane. */
const SCOPE_FIELDS = ['sessionId', 'session_id', 'uuid', 'leafUuid', 'agentId'];

/** Fields that make up the common Claude Code line envelope. */
const ENVELOPE_FIELDS = ['uuid', 'timestamp', 'cwd', 'version', 'gitBranch', 'parentUuid'];

/**
 * Decides whether a handful of head lines came from a Claude Code transcript.
 *
 * Being valid JSONL is not evidence. At least one line must carry a recognisable Claude Code
 * signal: a conversation line with session or message context, a session-scoped control line,
 * or an unrecognised type wearing the standard session envelope — the last case keeps the
 * probe working for line types added after this was written.
 */
export function looksLikeClaudeTranscript(lines: unknown[]): boolean {
  return lines.some(carriesClaudeSignal);
}

function carriesClaudeSignal(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const type = asString(value.type);
  if (type === undefined) return false;

  if (MESSAGE_LINE_TYPES.has(type)) {
    return hasAny(value, ['sessionId', 'session_id', 'uuid', 'message']);
  }
  if (DISTINCTIVE_CONTROL_TYPES.has(type)) return true;
  if (GENERIC_CONTROL_TYPES.has(type)) return hasAny(value, SCOPE_FIELDS);

  // Unknown type: accept it only when the line wears the full session envelope.
  const sessionScoped = hasAny(value, ['sessionId', 'session_id']);
  return sessionScoped && countPresent(value, ENVELOPE_FIELDS) >= 2;
}

function hasAny(record: RawRecord, fields: string[]): boolean {
  return fields.some((field) => record[field] !== undefined && record[field] !== null);
}

function countPresent(record: RawRecord, fields: string[]): number {
  return fields.reduce((total, field) => (record[field] === undefined ? total : total + 1), 0);
}

function createContext(
  options: ParseTranscriptOptions,
  warnings: ParseWarning[],
  path?: string,
): NormalizeContext {
  const nextSequence = createSequencer(options.startSequence ?? 1);
  const context: NormalizeContext = {
    source: options.source ?? 'main',
    nextSequence,
    onWarning: (reason, line) => warnings.push(makeWarning(line, reason, undefined, path)),
  };
  if (options.agentId !== undefined) context.agentId = options.agentId;
  return context;
}

/** Hands out sequence numbers in file order so ordering survives concatenated transcripts. */
function createSequencer(start: number): () => number {
  let next = Number.isFinite(start) ? Math.trunc(start) : 1;
  return () => next++;
}

function consumeLine(
  line: RawLine,
  context: NormalizeContext,
  events: NormalizedEvent[],
  warnings: ParseWarning[],
  path?: string,
): void {
  try {
    for (const event of normalizeLine(line, context)) events.push(event);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    warnings.push(
      makeWarning(line.lineNumber, `could not normalize line: ${reason}`, undefined, path),
    );
    events.push(unknownEvent(line, context));
  }
}

/** Keeps a line that failed normalization in the stream instead of dropping it. */
function unknownEvent(line: RawLine, context: NormalizeContext): UnknownEvent {
  const raw = line.value;
  const sequence = context.nextSequence();
  const event: UnknownEvent = {
    kind: 'unknown',
    id: asString(raw.uuid) ?? `unnormalized-${sequence}`,
    sequence,
    source: context.source,
    origin: 'transcript',
    rawPreview: safePreview(raw),
  };
  const timestamp = asString(raw.timestamp);
  const sessionId = asString(raw.sessionId) ?? asString(raw.session_id);
  const cwd = asString(raw.cwd);
  const rawType = asString(raw.type);
  const agentId = context.agentId ?? asString(raw.agentId);
  if (timestamp !== undefined) event.timestamp = timestamp;
  if (sessionId !== undefined) event.sessionId = sessionId;
  if (cwd !== undefined) event.cwd = cwd;
  if (rawType !== undefined) event.rawType = rawType;
  if (agentId !== undefined) event.agentId = agentId;
  return event;
}

function safePreview(raw: RawTranscriptLine): string {
  let text: string;
  try {
    text = JSON.stringify(raw) ?? '';
  } catch {
    text = String(raw);
  }
  return truncate(text, RAW_PREVIEW_LIMIT);
}

/**
 * Narrows a parsed object to the permissive raw line shape.
 *
 * `raw-types` describes observed fields, not guaranteed ones, so every reader downstream
 * re-checks types before trusting a value.
 */
function asTranscriptLine(value: RawRecord): RawTranscriptLine {
  return value as RawTranscriptLine;
}
