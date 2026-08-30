/**
 * Per-file activity.
 *
 * Counts how a path was touched and when it was first and last observed. Nothing here ranks
 * files or interprets why they were touched.
 */
import type {
  NormalizedEvent,
  ToolCallEvent,
  ToolCategory,
  ToolOperation,
} from '../domain/events.js';
import type { FileActivity, FileGroup } from '../domain/session.js';
import { classifyFileKind } from '../utils/paths.js';

/** Tool categories that attribute activity to a file. Others touch no path. */
const COUNTER_BY_CATEGORY = new Map<ToolCategory, 'reads' | 'searches' | 'edits' | 'writes'>([
  ['read', 'reads'],
  ['search', 'searches'],
  ['edit', 'edits'],
  ['write', 'writes'],
]);

interface PathAccumulator {
  path: string;
  reads: number;
  searches: number;
  edits: number;
  writes: number;
  firstSeenSequence: number;
  lastSeenSequence: number;
  /** A result reported that a write produced a new file at this path. */
  observedCreation: boolean;
  /** At least one observation came from the main lane. */
  observedInMainLane: boolean;
}

/**
 * `events` is accepted so every analysis builder takes the same pair, and to keep the
 * signature stable if a future file signal arrives outside a tool operation.
 */
export function buildFileActivity(
  _events: NormalizedEvent[],
  operations: ToolOperation[],
): FileActivity[] {
  const byPath = new Map<string, PathAccumulator>();

  for (const operation of [...operations].sort((a, b) => a.call.sequence - b.call.sequence)) {
    const counter = COUNTER_BY_CATEGORY.get(operation.call.category);
    if (!counter) continue;
    if (!changedTheFile(operation)) continue;

    const createdEvidence = operation.result?.detail?.writeType === 'create';
    for (const path of observedPaths(operation)) {
      record(byPath, path, counter, operation.call, createdEvidence);
    }
  }

  return [...byPath.values()].sort(byFirstSeen).map(toFileActivity);
}

/**
 * Whether a mutating operation should be counted as having changed the file.
 *
 * A result that explicitly recorded an error means the change did not land, so it is not an
 * edit or a write of that path. An outcome the transcript never recorded is left counted: the
 * transcript did not contradict the change, and reporting "unknown" as "did not happen" would
 * be its own kind of guess. Read-only operations are unaffected.
 */
function changedTheFile(operation: ToolOperation): boolean {
  const category = operation.call.category;
  if (category !== 'edit' && category !== 'write') return true;
  return operation.result?.success !== false;
}

/**
 * Paths a single operation touched.
 *
 * A result can name the resolved path when the call used a relative one, so it is folded in
 * as a fallback — never as an addition, which would double-count the same file.
 */
function observedPaths(operation: ToolOperation): string[] {
  const named = (operation.call.targetPaths ?? []).filter((path) => path.length > 0);
  if (named.length > 0) return [...new Set(named)];

  const resolved = operation.result?.detail?.filePath;
  return resolved !== undefined && resolved.length > 0 ? [resolved] : [];
}

function record(
  byPath: Map<string, PathAccumulator>,
  path: string,
  counter: 'reads' | 'searches' | 'edits' | 'writes',
  call: ToolCallEvent,
  createdEvidence: boolean,
): void {
  const existing = byPath.get(path);
  const accumulator: PathAccumulator = existing ?? {
    path,
    reads: 0,
    searches: 0,
    edits: 0,
    writes: 0,
    firstSeenSequence: call.sequence,
    lastSeenSequence: call.sequence,
    observedCreation: false,
    observedInMainLane: false,
  };
  if (!existing) byPath.set(path, accumulator);

  accumulator[counter] += 1;
  if (call.sequence < accumulator.firstSeenSequence) accumulator.firstSeenSequence = call.sequence;
  if (call.sequence > accumulator.lastSeenSequence) accumulator.lastSeenSequence = call.sequence;
  if (createdEvidence && counter === 'writes') accumulator.observedCreation = true;
  if (call.source !== 'subagent') accumulator.observedInMainLane = true;
}

/**
 * `created` is reported only where a write result stated that it created the path.
 * A write with no such statement is `modified`, because the transcript did not say which it
 * was. See `FileGroup`.
 */
function groupFor(accumulator: PathAccumulator): FileGroup {
  if (accumulator.observedCreation) return 'created';
  if (accumulator.writes > 0 || accumulator.edits > 0) return 'modified';
  return 'read-only';
}

function toFileActivity(accumulator: PathAccumulator): FileActivity {
  return {
    path: accumulator.path,
    reads: accumulator.reads,
    searches: accumulator.searches,
    edits: accumulator.edits,
    writes: accumulator.writes,
    firstSeenSequence: accumulator.firstSeenSequence,
    lastSeenSequence: accumulator.lastSeenSequence,
    group: groupFor(accumulator),
    kind: classifyFileKind(accumulator.path),
    kindDetection: 'inferred',
    source: accumulator.observedInMainLane ? 'main' : 'subagent',
  };
}

/** Chronological first-observation order, with path as a tie-break so output is stable. */
function byFirstSeen(a: PathAccumulator, b: PathAccumulator): number {
  if (a.firstSeenSequence !== b.firstSeenSequence) {
    return a.firstSeenSequence - b.firstSeenSequence;
  }
  if (a.path === b.path) return 0;
  return a.path < b.path ? -1 : 1;
}
