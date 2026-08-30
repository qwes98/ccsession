/**
 * Structural typing for raw Claude Code transcript lines.
 *
 * These types describe what has been *observed* in real transcripts (Claude Code 2.1.x).
 * They are deliberately permissive: every field is optional and `unknown` is preferred over
 * a guess. The transcript format is not a public API and changes between versions, so
 * nothing here may be treated as guaranteed. Consumers outside `src/parser` and
 * `src/normalization` must not import from this module.
 */

/** A JSON object of unknown shape. */
export type RawRecord = Record<string, unknown>;

export interface RawContentBlock extends RawRecord {
  type?: string;
  /** `text` blocks. */
  text?: string;
  /** `thinking` blocks. */
  thinking?: string;
  /** `tool_use` blocks. */
  id?: string;
  name?: string;
  input?: unknown;
  /** `tool_result` blocks. */
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

export interface RawMessage extends RawRecord {
  role?: string;
  model?: string;
  id?: string;
  /** Either a plain string or an array of content blocks. */
  content?: string | RawContentBlock[];
  stop_reason?: string;
}

export interface RawTranscriptLine extends RawRecord {
  type?: string;
  uuid?: string;
  parentUuid?: string | null;
  timestamp?: string;
  sessionId?: string;
  session_id?: string;
  cwd?: string;
  version?: string;
  gitBranch?: string;
  userType?: string;
  entrypoint?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  turnCompanion?: boolean;
  agentId?: string;
  promptId?: string;
  requestId?: string;
  /** Name of the Skill the assistant message was attributed to. */
  attributionSkill?: string;
  /** Marks human-authored input, e.g. `{ kind: "human" }`. */
  origin?: RawRecord;
  message?: RawMessage;
  /** Structured tool result payload attached to the user-role result line. */
  toolUseResult?: unknown;
  /** UUID of the assistant line whose tool call produced this result. */
  sourceToolAssistantUUID?: string;
  /** `system` lines. */
  subtype?: string;
  /** `attachment` lines. */
  attachment?: RawRecord;
}

/** A line successfully read from a transcript, with its 1-based position. */
export interface RawLine {
  lineNumber: number;
  value: RawTranscriptLine;
}

export function isRecord(value: unknown): value is RawRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Read `message.content` as an array of blocks, or `undefined` when it is not one. */
export function contentBlocks(message: RawMessage | undefined): RawContentBlock[] | undefined {
  if (!message) return undefined;
  const c = message.content;
  return Array.isArray(c) ? c.filter(isRecord) : undefined;
}

/** Read `message.content` as a plain string, or `undefined` when it is not one. */
export function contentString(message: RawMessage | undefined): string | undefined {
  if (!message) return undefined;
  return typeof message.content === 'string' ? message.content : undefined;
}
