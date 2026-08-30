/**
 * Subagent reconstruction.
 *
 * Claude Code records subagent work in two places: a sidecar transcript per agent, and — in
 * some versions — `isSidechain` lines left inline in the main transcript. Both are loaded here
 * and tied back to the `Agent`/`Task` calls that started them. Association is deliberately
 * conservative: the identifiers on the two sides are not always the same string, so a link is
 * only claimed when exactly one candidate matches, and how it was made travels with the result.
 * Where several candidates match, or none does, the invocation stays unlinked and the subagent
 * transcript is reported on its own — an empty link is an outcome, not a failure.
 */
import path from 'node:path';

import type { AgentChildActivity, AgentInvocation } from '../domain/session.js';
import type { NormalizedEvent, ToolCallEvent, ToolOperation } from '../domain/events.js';
import { isAssistantMessage, isToolCall } from '../domain/events.js';
import { findSubagentTranscripts, readSubagentMeta } from '../discovery/find-sessions.js';
import type { ParseTranscriptOptions } from '../parser/claude-parser.js';
import { parseTranscript } from '../parser/claude-parser.js';
import type { ParseWarning } from '../parser/warnings.js';
import { makeWarning } from '../parser/warnings.js';
import { collapseWhitespace, oneLine } from '../utils/text.js';

/**
 * The fields this module reads from the `.meta.json` filed beside a subagent transcript.
 *
 * The sidecar is written by another program and carries no version, so every field is optional
 * and a value of an unexpected type is dropped rather than carried into the analysis.
 */
export interface SubagentMeta {
  agentType?: string;
  description?: string;
  name?: string;
  model?: string;
  taskKind?: string;
  teamName?: string;
  spawnDepth?: number;
}

export interface SubagentBundle {
  path: string;
  agentId?: string;
  meta?: SubagentMeta;
  events: NormalizedEvent[];
  warnings: ParseWarning[];
}

const TRANSCRIPT_EXTENSION = '.jsonl';
const AGENT_FILE_PREFIX = 'agent-';

/** Upper bound on each path/command list, so one long-running subagent cannot flood a report. */
const MAX_LISTED_ENTRIES = 50;

/** Upper bound on retained assistant-message excerpts. */
const MAX_SUMMARIES = 5;

/**
 * Shortest identifier compared by containment. Agent ids are long slugs; requiring some length
 * keeps a short fragment from matching every bundle at once.
 */
const MIN_CONTAINMENT_LENGTH = 4;

/** String-valued sidecar fields, in the order they are read. */
const META_TEXT_KEYS = [
  'agentType',
  'description',
  'name',
  'model',
  'taskKind',
  'teamName',
] as const;

/**
 * Loads every subagent transcript filed beside `transcriptPath`.
 *
 * Sequence numbers continue across bundles from `startSequence`, so main-transcript events and
 * every subagent share one ordering space and no two events collide. A file that cannot be read
 * yields a bundle with no events and a warning rather than ending the load.
 */
export async function loadSubagentBundles(
  transcriptPath: string,
  startSequence: number,
): Promise<{ bundles: SubagentBundle[]; nextSequence: number }> {
  const bundles: SubagentBundle[] = [];
  let nextSequence = Number.isFinite(startSequence) ? Math.trunc(startSequence) : 1;

  for (const filePath of findSubagentTranscripts(transcriptPath)) {
    const bundle = await loadBundle(filePath, nextSequence);
    bundles.push(bundle);
    nextSequence = afterBundle(bundle, nextSequence);
  }

  return { bundles, nextSequence };
}

async function loadBundle(filePath: string, startSequence: number): Promise<SubagentBundle> {
  const fileAgentId = agentIdFromFileName(filePath);
  const bundle: SubagentBundle = { path: filePath, events: [], warnings: [] };

  const meta = readMeta(filePath);
  if (meta !== undefined) bundle.meta = meta;

  const options: ParseTranscriptOptions = { source: 'subagent', startSequence };
  if (fileAgentId !== undefined) options.agentId = fileAgentId;

  try {
    const parsed = await parseTranscript(filePath, options);
    bundle.events = parsed.events;
    bundle.warnings = parsed.warnings;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    bundle.warnings = [
      makeWarning(0, `could not read subagent transcript: ${reason}`, undefined, filePath),
    ];
  }

  const agentId = observedAgentId(bundle.events, fileAgentId) ?? fileAgentId;
  if (agentId !== undefined) bundle.agentId = agentId;
  return bundle;
}

/** Maps the parsed sidecar onto `SubagentMeta`, keeping only fields of the expected type. */
function readMeta(transcriptPath: string): SubagentMeta | undefined {
  const raw = readSubagentMeta(transcriptPath);
  if (raw === undefined) return undefined;

  const meta: SubagentMeta = {};
  for (const key of META_TEXT_KEYS) {
    const text = trimmedString(raw[key]);
    if (text !== undefined) meta[key] = text;
  }

  const depth = raw['spawnDepth'];
  if (typeof depth === 'number' && Number.isFinite(depth)) meta.spawnDepth = depth;

  return meta;
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text.length > 0 ? text : undefined;
}

/** `agent-<slug>.jsonl` names the agent; anything else falls back to the whole stem. */
function agentIdFromFileName(filePath: string): string | undefined {
  const stem = path.basename(filePath, TRANSCRIPT_EXTENSION);
  const id = stem.startsWith(AGENT_FILE_PREFIX) ? stem.slice(AGENT_FILE_PREFIX.length) : stem;
  return id.length > 0 ? id : undefined;
}

/**
 * An id a line stated about itself outranks the one read off the filename. Events carry the
 * filename id when their line did not name one, so only a differing value is new information.
 */
function observedAgentId(
  events: NormalizedEvent[],
  fromFileName: string | undefined,
): string | undefined {
  for (const event of events) {
    if (event.agentId !== undefined && event.agentId !== fromFileName) return event.agentId;
  }
  return undefined;
}

/**
 * The next free sequence number after a bundle.
 *
 * A line that failed normalization can consume a number without producing an event, so the
 * highest number actually held by an event is the boundary that matters for collisions.
 */
function afterBundle(bundle: SubagentBundle, current: number): number {
  let next = current;
  for (const event of bundle.events) {
    if (event.sequence >= next) next = event.sequence + 1;
  }
  return next;
}

/** Condenses a subagent's events into the counts and lists a report shows for it. */
export function summarizeChildActivity(events: NormalizedEvent[]): AgentChildActivity {
  const reads = cappedList(MAX_LISTED_ENTRIES);
  const searches = cappedList(MAX_LISTED_ENTRIES);
  const modifications = cappedList(MAX_LISTED_ENTRIES);
  const commands = cappedList(MAX_LISTED_ENTRIES);
  const summaries = cappedList(MAX_SUMMARIES);
  let toolCallCount = 0;

  for (const event of events) {
    if (isAssistantMessage(event)) {
      summaries.add(oneLine(event.text));
      continue;
    }
    if (!isToolCall(event)) continue;
    toolCallCount += 1;

    switch (event.category) {
      case 'read':
        for (const target of event.targetPaths ?? []) reads.add(target);
        break;
      case 'search':
        for (const target of searchTargets(event)) searches.add(target);
        break;
      case 'edit':
      case 'write':
        for (const target of event.targetPaths ?? []) modifications.add(target);
        break;
      case 'shell':
        if (event.command) commands.add(collapseWhitespace(event.command));
        break;
      default:
        break;
    }
  }

  return {
    toolCallCount,
    reads: reads.values,
    searches: searches.values,
    modifications: modifications.values,
    commands: commands.values,
    summaries: summaries.values,
  };
}

/**
 * A search names either a path (a glob) or a pattern; whichever it stated is the target.
 *
 * The pattern reaches this layer as `inputSummary`, which normalization derived — the raw input
 * shape is not read here.
 */
function searchTargets(call: ToolCallEvent): string[] {
  if (call.targetPaths && call.targetPaths.length > 0) return call.targetPaths;
  const summary = call.inputSummary;
  return summary === undefined ? [] : [collapseWhitespace(summary)];
}

interface CappedList {
  readonly values: string[];
  add(value: string | undefined): void;
}

/** Insertion-ordered, de-duplicated, and bounded — it stops accumulating once full. */
function cappedList(limit: number): CappedList {
  const seen = new Set<string>();
  const values: string[] = [];
  return {
    values,
    add(value) {
      if (!value || values.length >= limit || seen.has(value)) return;
      seen.add(value);
      values.push(value);
    },
  };
}

/** One agent tool call plus the bundle it was matched to, while matching is in progress. */
interface InvocationSlot {
  invocation: AgentInvocation;
  call: ToolCallEvent;
  reportedAgentId?: string;
}

export function buildAgentInvocations(
  operations: ToolOperation[],
  bundles: SubagentBundle[],
  inlineSidechainEvents: NormalizedEvent[],
): AgentInvocation[] {
  const slots = operations
    .filter((operation) => operation.call.category === 'agent')
    .map(toSlot)
    .sort((a, b) => a.call.sequence - b.call.sequence);

  const claimed = new Set<SubagentBundle>();
  const unclaimed = (): SubagentBundle[] => bundles.filter((bundle) => !claimed.has(bundle));

  const link = (
    slot: InvocationSlot,
    bundle: SubagentBundle,
    detection: 'agent-id' | 'metadata-match' | 'ordinal',
  ): void => {
    claimed.add(bundle);
    slot.invocation.childTranscriptPath = bundle.path;
    slot.invocation.childLinkDetection = detection;
    slot.invocation.childEventCount = bundle.events.length;
    slot.invocation.childActivity = summarizeChildActivity(bundle.events);
    if (slot.invocation.id === undefined && bundle.agentId !== undefined) {
      slot.invocation.id = bundle.agentId;
    }
  };

  // 1. The agent id the result reported, against the id the file states or is named for.
  for (const slot of slots) {
    const reported = slot.reportedAgentId;
    if (reported === undefined) continue;
    const match = soleIdMatch(reported, unclaimed(), bundleIdentifiers);
    if (match) link(slot, match, 'agent-id');
  }

  // 2. The labels recorded when the agent was spawned, against the labels on the call.
  for (const slot of slots) {
    if (slot.invocation.childTranscriptPath !== undefined) continue;
    const matches = unclaimed().filter((bundle) => matchesMetadata(slot, bundle));
    const match = sole(matches);
    if (match) link(slot, match, 'metadata-match');
  }

  // 3. Positional pairing, accepted only where nothing else could have been paired instead.
  linkByOrdinal(slots, unclaimed(), link);

  const derived: AgentInvocation[] = [];
  const fallbackSequence = sequenceAfterEverything(operations, bundles, inlineSidechainEvents);
  const inline = groupByAgentId(inlineSidechainEvents);

  // Subagent work recorded inline in the main transcript, for the lanes no invocation covers.
  for (const [agentId, groupEvents] of inline.identified) {
    const owner = soleIdMatch(agentId, slots, slotIdentifiers);
    if (owner) {
      if (owner.invocation.childActivity === undefined) {
        owner.invocation.childEventCount = groupEvents.length;
        owner.invocation.childActivity = summarizeChildActivity(groupEvents);
      }
      continue;
    }
    derived.push(inlineInvocation(agentId, groupEvents, fallbackSequence));
  }

  // Sidechain lines that name no agent. They may come from any number of lanes, so they are
  // reported as one record of unidentified subagent activity with no id and no type.
  if (inline.unidentified.length > 0) {
    derived.push(unidentifiedInlineActivity(inline.unidentified, fallbackSequence));
  }

  // A transcript no call could be tied to is still observed subagent activity.
  for (const bundle of unclaimed()) {
    derived.push(bundleInvocation(bundle, fallbackSequence));
  }

  return [...slots.map((slot) => slot.invocation), ...derived].sort(
    (a, b) => a.sequence - b.sequence,
  );
}

function toSlot(operation: ToolOperation): InvocationSlot {
  const { call, result } = operation;
  const detail = result?.detail;

  const invocation: AgentInvocation = { sequence: call.sequence, source: call.source };
  if (detail?.agentId !== undefined) invocation.id = detail.agentId;
  if (call.agentType !== undefined) invocation.type = call.agentType;
  if (call.agentPrompt !== undefined) invocation.prompt = call.agentPrompt;
  if (call.description !== undefined) invocation.description = call.description;
  if (detail?.agentToolUseCount !== undefined) {
    invocation.reportedToolUseCount = detail.agentToolUseCount;
  }

  const slot: InvocationSlot = { invocation, call };
  if (detail?.agentId !== undefined) slot.reportedAgentId = detail.agentId;
  return slot;
}

/**
 * Pairs the last remaining invocation with the last remaining bundle.
 *
 * Nothing in the transcript states that the order agents were called in matches the order their
 * transcripts are filed in, so position is only usable when there is a single invocation and a
 * single bundle left: then the pairing has no alternative. It is still declined when the two
 * name different agent types, which is the one recorded fact that can contradict the pairing.
 */
function linkByOrdinal(
  slots: InvocationSlot[],
  bundles: SubagentBundle[],
  link: (slot: InvocationSlot, bundle: SubagentBundle, detection: 'ordinal') => void,
): void {
  const slot = sole(
    slots.filter((candidate) => candidate.invocation.childTranscriptPath === undefined),
  );
  const bundle = sole(bundles);
  if (slot === undefined || bundle === undefined) return;
  if (compatibleAgentType(slot, bundle)) link(slot, bundle, 'ordinal');
}

/** The single element of a list, or nothing when the list is empty or holds several. */
function sole<T>(values: T[]): T | undefined {
  return values.length === 1 ? values[0] : undefined;
}

/**
 * The one candidate an id identifies.
 *
 * Exact equality is tried first and settles the matter: if it produces several candidates, or
 * none and containment then produces several, nothing is returned and no link is claimed.
 */
function soleIdMatch<T>(
  id: string,
  candidates: T[],
  identifiersOf: (candidate: T) => string[],
): T | undefined {
  const exact = candidates.filter((candidate) => identifiersOf(candidate).includes(id));
  if (exact.length > 0) return sole(exact);

  const contained = candidates.filter((candidate) =>
    identifiersOf(candidate).some((other) => containmentRelated(id, other)),
  );
  return sole(contained);
}

/** The id a bundle states about itself, and the id its filename spells. */
function bundleIdentifiers(bundle: SubagentBundle): string[] {
  const stem = path.basename(bundle.path, TRANSCRIPT_EXTENSION);
  return [bundle.agentId, stem].filter(isDefined);
}

function slotIdentifiers(slot: InvocationSlot): string[] {
  return [slot.invocation.id].filter(isDefined);
}

/** Two spellings of one lane often nest inside each other; equal ids are handled before this. */
function containmentRelated(left: string, right: string): boolean {
  if (left.length < MIN_CONTAINMENT_LENGTH || right.length < MIN_CONTAINMENT_LENGTH) return false;
  return left.includes(right) || right.includes(left);
}

/**
 * Matches the sidecar metadata written when the agent was spawned against the call that spawned
 * it — the recorded name or description equalling a label on the call, or the recorded type and
 * description together equalling the call's.
 */
function matchesMetadata(slot: InvocationSlot, bundle: SubagentBundle): boolean {
  const meta = bundle.meta;
  if (meta === undefined) return false;

  const callDescription = slot.invocation.description;
  const callName = slot.call.agentName;

  const callLabels = [callDescription, callName].filter(isDefined);
  for (const label of [meta.name, meta.description].filter(isDefined)) {
    if (callLabels.includes(label)) return true;
  }

  return (
    meta.agentType !== undefined &&
    meta.agentType === slot.invocation.type &&
    meta.description !== undefined &&
    meta.description === callDescription
  );
}

/** Types agree, or at least one side never stated one. */
function compatibleAgentType(slot: InvocationSlot, bundle: SubagentBundle): boolean {
  const called = slot.invocation.type;
  const recorded = bundle.meta?.agentType;
  return called === undefined || recorded === undefined || called === recorded;
}

function inlineInvocation(
  agentId: string,
  events: NormalizedEvent[],
  fallbackSequence: number,
): AgentInvocation {
  const invocation: AgentInvocation = {
    sequence: firstSequence(events) ?? fallbackSequence,
    source: 'subagent',
    childEventCount: events.length,
    childActivity: summarizeChildActivity(events),
  };
  if (agentId.length > 0) invocation.id = agentId;
  return invocation;
}

/** Inline sidechain activity that names no agent: counted and summarised, but not identified. */
function unidentifiedInlineActivity(
  events: NormalizedEvent[],
  fallbackSequence: number,
): AgentInvocation {
  return {
    sequence: firstSequence(events) ?? fallbackSequence,
    source: 'subagent',
    childEventCount: events.length,
    childActivity: summarizeChildActivity(events),
  };
}

function bundleInvocation(bundle: SubagentBundle, fallbackSequence: number): AgentInvocation {
  const invocation: AgentInvocation = {
    sequence: firstSequence(bundle.events) ?? fallbackSequence,
    source: 'subagent',
    childTranscriptPath: bundle.path,
    childEventCount: bundle.events.length,
    childActivity: summarizeChildActivity(bundle.events),
  };
  if (bundle.agentId !== undefined) invocation.id = bundle.agentId;

  const type = bundle.meta?.agentType;
  if (type !== undefined) invocation.type = type;

  const description = bundle.meta?.description ?? bundle.meta?.name;
  if (description !== undefined) invocation.description = description;

  return invocation;
}

/**
 * Inline subagent lines split into the lanes they name and the lines that name none.
 *
 * Lines carrying an agent id are grouped by it, in first-appearance order — that grouping is
 * observed. Lines carrying none are kept apart: how many lanes they came from is not recorded.
 */
function groupByAgentId(events: NormalizedEvent[]): {
  identified: Map<string, NormalizedEvent[]>;
  unidentified: NormalizedEvent[];
} {
  const identified = new Map<string, NormalizedEvent[]>();
  const unidentified: NormalizedEvent[] = [];

  for (const event of events) {
    const key = event.agentId;
    if (key === undefined || key.length === 0) {
      unidentified.push(event);
      continue;
    }
    const bucket = identified.get(key);
    if (bucket) bucket.push(event);
    else identified.set(key, [event]);
  }

  return { identified, unidentified };
}

function firstSequence(events: NormalizedEvent[]): number | undefined {
  let lowest: number | undefined;
  for (const event of events) {
    if (lowest === undefined || event.sequence < lowest) lowest = event.sequence;
  }
  return lowest;
}

/** Ordering slot for an invocation nothing dates — it sorts after everything that is dated. */
function sequenceAfterEverything(
  operations: ToolOperation[],
  bundles: SubagentBundle[],
  inlineSidechainEvents: NormalizedEvent[],
): number {
  let highest = 0;
  for (const { call, result } of operations) {
    if (call.sequence > highest) highest = call.sequence;
    if (result !== undefined && result.sequence > highest) highest = result.sequence;
  }
  for (const bundle of bundles) {
    for (const event of bundle.events) if (event.sequence > highest) highest = event.sequence;
  }
  for (const event of inlineSidechainEvents) {
    if (event.sequence > highest) highest = event.sequence;
  }
  return highest + 1;
}

function isDefined(value: string | undefined): value is string {
  return value !== undefined;
}
