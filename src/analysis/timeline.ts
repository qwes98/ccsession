/**
 * Session timeline.
 *
 * The trajectory of a session: one item per user prompt, per assistant message, and per tool
 * call, merged into a single sequence-ordered list. A tool result never becomes its own item —
 * the outcome the transcript stated for it travels on the item for the call it belongs to.
 *
 * `source` and `agentId` ride on every item, so main-lane and subagent activity stay
 * distinguishable after the merge.
 */
import type {
  BaseEvent,
  NormalizedEvent,
  ToolCallEvent,
  ToolCategory,
  ToolOperation,
} from '../domain/events.js';
import { isAssistantMessage, isToolCall, isUserPrompt } from '../domain/events.js';
import type { AgentInvocation, TimelineItem, TimelineItemType } from '../domain/session.js';
import { parseMcpToolName } from '../normalization/normalize-tool.js';
import { oneLine } from '../utils/text.js';

/** Summaries stay short: this is a trajectory, not a dump of the transcript. */
const SUMMARY_LIMIT = 120;

/** Detail lines get a little more room than a summary, and no more. */
const DETAIL_LIMIT = 160;

/** Shown for an agent call whose type neither the call nor the invocation named. */
const UNNAMED_AGENT = 'agent';

const TYPE_BY_CATEGORY: Record<ToolCategory, TimelineItemType> = {
  read: 'read',
  search: 'search',
  edit: 'edit',
  write: 'write',
  shell: 'command',
  skill: 'skill',
  agent: 'agent',
  mcp: 'mcp',
  web: 'web',
  other: 'tool',
};

export function buildTimeline(
  events: NormalizedEvent[],
  operations: ToolOperation[],
  agents: AgentInvocation[],
): TimelineItem[] {
  const invocationsBySequence = new Map(agents.map((agent) => [agent.sequence, agent]));
  const items: TimelineItem[] = [];

  for (const event of events) {
    if (isUserPrompt(event)) items.push(messageItem(event, 'prompt', event.text));
    else if (isAssistantMessage(event)) items.push(messageItem(event, 'assistant', event.text));
  }

  const linked = new Set<number>();
  for (const operation of operations) {
    linked.add(operation.call.sequence);
    items.push(toolItem(operation.call, operation.result?.success, invocationsBySequence));
  }

  // A call absent from `operations` is still observed activity, so it keeps its place.
  for (const event of events) {
    if (isToolCall(event) && !linked.has(event.sequence)) {
      items.push(toolItem(event, undefined, invocationsBySequence));
    }
  }

  // Sequence numbers are unique per event; sorting is stable, so equal keys keep insertion order.
  return items.sort((a, b) => a.sequence - b.sequence);
}

function messageItem(event: BaseEvent, type: TimelineItemType, text: string): TimelineItem {
  const item: TimelineItem = {
    sequence: event.sequence,
    type,
    summary: oneLine(text, SUMMARY_LIMIT),
    source: event.source,
  };
  if (event.agentId !== undefined) item.agentId = event.agentId;
  if (event.timestamp !== undefined) item.timestamp = event.timestamp;
  return item;
}

function toolItem(
  call: ToolCallEvent,
  success: boolean | undefined,
  invocationsBySequence: Map<number, AgentInvocation>,
): TimelineItem {
  const type = TYPE_BY_CATEGORY[call.category];
  const invocation = invocationsBySequence.get(call.sequence);

  const item: TimelineItem = {
    sequence: call.sequence,
    type,
    summary: oneLine(summarize(call, type, invocation), SUMMARY_LIMIT),
    source: call.source,
  };
  if (call.agentId !== undefined) item.agentId = call.agentId;
  if (call.timestamp !== undefined) item.timestamp = call.timestamp;
  // Left unset when the transcript did not state an outcome for the call.
  if (success !== undefined) item.success = success;

  const detail = detailFor(call, type, invocation);
  if (detail !== undefined) item.detail = detail;

  return item;
}

/**
 * What the call was aimed at, in the terms the tool itself used: paths for file tools, the
 * command line for shell tools, the skill or agent name, `server / tool` for MCP.
 *
 * Every value read here is a normalized field. Which input key a tool states its target under
 * is normalization's knowledge, and reaches this file only as `inputSummary`.
 */
function summarize(
  call: ToolCallEvent,
  type: TimelineItemType,
  invocation: AgentInvocation | undefined,
): string {
  switch (type) {
    case 'read':
    case 'search':
    case 'edit':
    case 'write':
      return pathList(call) ?? toolLabel(call, type);
    case 'command':
      return call.command ?? toolLabel(call, type);
    case 'skill':
      return call.skillName ?? toolLabel(call, type);
    case 'agent':
      return call.agentType ?? invocation?.type ?? UNNAMED_AGENT;
    case 'mcp':
      return mcpLabel(call);
    default:
      return labelWithInputSummary(call, type);
  }
}

/** Only agent items carry a detail line; a command item shows its command and nothing more. */
function detailFor(
  call: ToolCallEvent,
  type: TimelineItemType,
  invocation: AgentInvocation | undefined,
): string | undefined {
  if (type !== 'agent') return undefined;

  const prompt = call.agentPrompt ?? invocation?.prompt;
  if (prompt === undefined) return undefined;

  const excerpt = oneLine(prompt, DETAIL_LIMIT);
  return excerpt.length > 0 ? excerpt : undefined;
}

function pathList(call: ToolCallEvent): string | undefined {
  const paths = (call.targetPaths ?? []).filter((path) => path.length > 0);
  return paths.length > 0 ? paths.join(', ') : undefined;
}

/** The tool name, falling back to the item type when the call recorded no name. */
function toolLabel(call: ToolCallEvent, type: TimelineItemType): string {
  return call.toolName.trim() || type;
}

/** `mcp__<server>__<tool>` reads as `server / tool` once split; unsplittable names stay raw. */
function mcpLabel(call: ToolCallEvent): string {
  const parsed = parseMcpToolName(call.toolName);
  if (parsed?.server !== undefined && parsed.tool !== undefined) {
    return `${parsed.server} / ${parsed.tool}`;
  }
  return toolLabel(call, 'mcp');
}

/** The tool name, followed by the hint normalization derived from the input, when there is one. */
function labelWithInputSummary(call: ToolCallEvent, type: TimelineItemType): string {
  const label = toolLabel(call, type);
  const hint = call.inputSummary;
  return hint === undefined || hint.length === 0 ? label : `${label} ${hint}`;
}
