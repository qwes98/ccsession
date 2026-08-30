/**
 * Line-level normalization: one raw transcript line in, zero or more normalized events out.
 *
 * Control lines are session bookkeeping rather than activity and are dropped silently.
 * Lines whose type is not recognised are kept as `unknown` events with a bounded preview so
 * data is never lost.
 */
import type {
  AssistantMessageEvent,
  BaseEvent,
  EventSource,
  NormalizedEvent,
  SystemEvent,
  UnknownEvent,
  UserPromptEvent,
} from '../domain/events.js';
import { OUTPUT_PREVIEW_LIMIT } from '../domain/events.js';
import type { RawLine, RawTranscriptLine } from '../parser/raw-types.js';
import { asString, contentBlocks, contentString, isRecord } from '../parser/raw-types.js';
import { collapseWhitespace, stringifyUnknown, truncate } from '../utils/text.js';
import { classifyUserMessage, extractAssistantText } from './normalize-message.js';
import { normalizeToolResult, normalizeToolUse } from './normalize-tool.js';

export interface NormalizeContext {
  source: 'main' | 'subagent';
  agentId?: string;
  nextSequence: () => number;
  onWarning: (reason: string, line: number) => void;
}

/** Line types that record session bookkeeping rather than observable activity. */
const CONTROL_LINE_TYPES = new Set([
  'agent-name',
  'ai-title',
  'artifact-autoreact-ledger',
  'artifact-comment-monitor',
  'atis-latch',
  'attachment',
  'bridge-session',
  'cost-state',
  'custom-title',
  'file-history-delta',
  'file-history-snapshot',
  'fork-context-ref',
  'frame-link',
  'last-prompt',
  'mode',
  'permission-mode',
  'queue-operation',
  'result',
  'started',
  'summary',
]);

const RAW_PREVIEW_KEY_LIMIT = 24;
const RAW_PREVIEW_VALUE_LIMIT = 200;

export function normalizeLine(raw: RawLine, ctx: NormalizeContext): NormalizedEvent[] {
  if (!isRecord(raw.value)) {
    ctx.onWarning('transcript line is not a JSON object', raw.lineNumber);
    const base = orphanBase(raw, ctx);
    const event: UnknownEvent = { ...base, kind: 'unknown', rawPreview: boundedPreview(raw.value) };
    return [event];
  }

  const line = raw.value;
  const nextBase = baseFactory(raw, ctx);
  const type = asString(line.type);

  switch (type) {
    case 'user':
      return normalizeUserLine(raw, ctx, nextBase);
    case 'assistant':
      return normalizeAssistantLine(raw, ctx, nextBase);
    case 'system':
      return [normalizeSystemLine(line, nextBase())];
    default: {
      if (type !== undefined && CONTROL_LINE_TYPES.has(type)) return [];
      ctx.onWarning(
        type === undefined ? 'line has no type field' : `unrecognized line type "${type}"`,
        raw.lineNumber,
      );
      const event: UnknownEvent = {
        ...nextBase(),
        kind: 'unknown',
        rawPreview: boundedPreview(line),
      };
      return [event];
    }
  }
}

function normalizeUserLine(
  raw: RawLine,
  ctx: NormalizeContext,
  nextBase: () => BaseEvent,
): NormalizedEvent[] {
  const line = raw.value;
  const blocks = contentBlocks(line.message);
  const toolResults = blocks?.filter((block) => block.type === 'tool_result') ?? [];
  if (toolResults.length > 0) {
    return toolResults.map((block) => normalizeToolResult(block, line, nextBase()));
  }

  if (!line.message) {
    ctx.onWarning('user line has no message', raw.lineNumber);
    return [];
  }

  // Non-human user lines are injected context, not activity, and are expected rather than odd.
  const decision = classifyUserMessage(line);
  if (!decision.isHuman) return [];

  const event: UserPromptEvent = {
    ...nextBase(),
    kind: 'user_prompt',
    text: decision.text,
    detection: decision.detection,
  };
  if (decision.commandName) event.commandName = decision.commandName;
  return [event];
}

function normalizeAssistantLine(
  raw: RawLine,
  ctx: NormalizeContext,
  nextBase: () => BaseEvent,
): NormalizedEvent[] {
  const line = raw.value;
  const message = line.message;
  if (!message) {
    ctx.onWarning('assistant line has no message', raw.lineNumber);
    return [];
  }

  const blocks = contentBlocks(message);
  const text = blocks ? extractAssistantText(blocks) : (contentString(message)?.trim() ?? '');

  const events: NormalizedEvent[] = [];
  if (text.length > 0) {
    const event: AssistantMessageEvent = { ...nextBase(), kind: 'assistant_message', text };
    const model = asString(message.model)?.trim();
    if (model) event.model = model;
    const attributionSkill = asString(line.attributionSkill)?.trim();
    if (attributionSkill) event.attributionSkill = attributionSkill;
    events.push(event);
  }

  for (const block of blocks ?? []) {
    if (block.type === 'tool_use') events.push(normalizeToolUse(block, nextBase()));
  }

  return events;
}

function normalizeSystemLine(line: RawTranscriptLine, base: BaseEvent): SystemEvent {
  const event: SystemEvent = { ...base, kind: 'system' };

  const subtype = asString(line.subtype)?.trim();
  if (subtype) event.subtype = subtype;

  const content = asString(line['content']) ?? asString(line['text']);
  if (content) {
    const text = truncate(collapseWhitespace(content), OUTPUT_PREVIEW_LIMIT);
    if (text) event.text = text;
  }

  return event;
}

/**
 * Builds one `BaseEvent` per emitted event. Every event consumes a sequence number, and events
 * beyond the first from a line get a suffixed id so identifiers stay distinct.
 */
function baseFactory(raw: RawLine, ctx: NormalizeContext): () => BaseEvent {
  const line = raw.value;
  // A sidechain line inside a main transcript is subagent activity recorded in place.
  const source: EventSource = line.isSidechain === true ? 'subagent' : ctx.source;
  const agentId = asString(line.agentId)?.trim() ?? ctx.agentId;
  const lineId = asString(line.uuid)?.trim() ?? `line-${raw.lineNumber}`;
  const timestamp = asString(line.timestamp);
  const sessionId = asString(line.sessionId) ?? asString(line.session_id);
  const cwd = asString(line.cwd);
  const rawType = asString(line.type);

  let emitted = 0;
  return () => {
    const index = emitted++;
    const base: BaseEvent = {
      id: index === 0 ? lineId : `${lineId}#${index}`,
      sequence: ctx.nextSequence(),
      source,
      origin: 'transcript',
    };
    if (timestamp) base.timestamp = timestamp;
    if (sessionId) base.sessionId = sessionId;
    if (cwd) base.cwd = cwd;
    if (agentId) base.agentId = agentId;
    if (rawType) base.rawType = rawType;
    return base;
  };
}

function orphanBase(raw: RawLine, ctx: NormalizeContext): BaseEvent {
  const base: BaseEvent = {
    id: `line-${raw.lineNumber}`,
    sequence: ctx.nextSequence(),
    source: ctx.source,
    origin: 'transcript',
  };
  if (ctx.agentId) base.agentId = ctx.agentId;
  return base;
}

/** One level deep, with every retained value capped, so an unknown line cannot carry bulk data. */
function boundedPreview(value: unknown): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return truncate(value, RAW_PREVIEW_VALUE_LIMIT);
  if (Array.isArray(value)) return `[array of ${value.length}]`;
  if (!isRecord(value)) return truncate(stringifyUnknown(value), RAW_PREVIEW_VALUE_LIMIT);

  const preview: Record<string, unknown> = {};
  for (const key of Object.keys(value).slice(0, RAW_PREVIEW_KEY_LIMIT)) {
    preview[key] = boundedLeaf(value[key]);
  }
  return preview;
}

function boundedLeaf(value: unknown): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return truncate(value, RAW_PREVIEW_VALUE_LIMIT);
  if (Array.isArray(value)) return `[array of ${value.length}]`;
  if (isRecord(value)) return '[object]';
  return truncate(stringifyUnknown(value), RAW_PREVIEW_VALUE_LIMIT);
}
