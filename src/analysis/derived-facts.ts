/**
 * Facts derived from the ordering of observed events.
 *
 * Everything here is a statement about what the transcript contains and where it sits in the
 * sequence — a boundary, a count, a repetition, a slice of the timeline. None of it interprets
 * why an event happened or what followed from it.
 */
import type { NormalizedEvent, ToolOperation } from '../domain/events.js';
import type {
  CommandActivity,
  CommandCategory,
  DerivedFacts,
  FailedCommandFollowup,
  RepeatedCommandFact,
} from '../domain/facts.js';
import type { FileActivity, TimelineItem } from '../domain/session.js';

/**
 * Upper bound on the timeline slice retained per failed command, so one long gap cannot flood a
 * report. The full size is still reported alongside it, so the cap is visible rather than silent.
 */
const MAX_FOLLOWUP_ACTIVITIES = 40;

/**
 * `events` is accepted so every analysis builder takes the same pair. Tool-call facts are read
 * from `operations`, which holds exactly one entry per observed call, so the counts here and
 * the counts in `buildMetrics` cannot drift apart.
 */
export function buildDerivedFacts(
  _events: NormalizedEvent[],
  operations: ToolOperation[],
  files: FileActivity[],
  commands: CommandActivity[],
  timeline: TimelineItem[],
): DerivedFacts {
  const ordered = [...operations].sort((a, b) => a.call.sequence - b.call.sequence);
  const modifications = ordered.filter((operation) => isModification(operation));
  const firstModificationSequence = modifications[0]?.call.sequence;
  const lastModificationSequence = modifications[modifications.length - 1]?.call.sequence;

  const observed = observationsBefore(ordered, firstModificationSequence);
  const afterLast = commandsAfter(commands, lastModificationSequence);

  const facts: DerivedFacts = {
    filesReadBeforeFirstModification: observed.read.length,
    filesObservedBeforeFirstModification: observed.all,
    commandsAfterLastModification: afterLast,
    testObservedAfterLastModification: containsCategory(afterLast, 'test'),
    lintObservedAfterLastModification: containsCategory(afterLast, 'lint'),
    typecheckObservedAfterLastModification: containsCategory(afterLast, 'typecheck'),
    buildObservedAfterLastModification: containsCategory(afterLast, 'build'),
    modifiedFilesWithoutObservedDirectRead: modifiedWithoutObservedRead(files, ordered),
    repeatedCommands: repeatedCommands(commands),
    failedCommandFollowups: failedCommandFollowups(commands, timeline),
    mainAgentToolCallCount: countBySource(operations, 'main'),
    subagentToolCallCount: countBySource(operations, 'subagent'),
  };
  // Left unset when no modification was observed, so "none happened" stays distinguishable.
  if (firstModificationSequence !== undefined) {
    facts.firstModificationSequence = firstModificationSequence;
  }
  if (lastModificationSequence !== undefined) {
    facts.lastModificationSequence = lastModificationSequence;
  }
  return facts;
}

/**
 * An edit or write the transcript did not record as failing.
 *
 * A result that explicitly recorded an error means the file was not modified, so it must not
 * move the first/last modification boundary. An unrecorded outcome still counts — the
 * transcript did not contradict it. This matches `changedTheFile` in files.ts.
 */
function isModification(operation: ToolOperation): boolean {
  const category = operation.call.category;
  if (category !== 'edit' && category !== 'write') return false;
  return operation.result?.success !== false;
}

interface ObservedPaths {
  /** Distinct paths a read or a search named, in first-observation order. */
  all: string[];
  /** Distinct paths a read named, in first-observation order. */
  read: string[];
}

/**
 * Paths observed before `boundary`.
 *
 * A search names a path without reporting its contents, so the two lists are kept apart: `read`
 * holds only paths a read operation named.
 */
function observationsBefore(ordered: ToolOperation[], boundary: number | undefined): ObservedPaths {
  const all = orderedSet();
  const read = orderedSet();
  if (boundary === undefined) return { all: all.values, read: read.values };

  for (const operation of ordered) {
    if (operation.call.sequence >= boundary) break;
    const category = operation.call.category;
    if (category !== 'read' && category !== 'search') continue;

    for (const path of observedPaths(operation)) {
      all.add(path);
      if (category === 'read') read.add(path);
    }
  }
  return { all: all.values, read: read.values };
}

/** Empty when no modification was observed: without a boundary there is no "after" to report. */
function commandsAfter(
  commands: CommandActivity[],
  boundary: number | undefined,
): CommandActivity[] {
  if (boundary === undefined) return [];
  return commands
    .filter((command) => command.sequence > boundary)
    .sort((a, b) => a.sequence - b.sequence);
}

function containsCategory(commands: CommandActivity[], category: CommandCategory): boolean {
  return commands.some((command) => command.category === category);
}

/**
 * Modified or created files with no Read event on the same path earlier in the sequence.
 *
 * This states only that the transcript contains no such Read event.
 */
function modifiedWithoutObservedRead(files: FileActivity[], ordered: ToolOperation[]): string[] {
  const firstModification = new Map<string, number>();
  const firstRead = new Map<string, number>();

  for (const operation of ordered) {
    const category = operation.call.category;
    const target =
      category === 'read'
        ? firstRead
        : category === 'edit' || category === 'write'
          ? firstModification
          : undefined;
    if (target === undefined) continue;

    for (const path of observedPaths(operation)) {
      const recorded = target.get(path);
      if (recorded === undefined || operation.call.sequence < recorded) {
        target.set(path, operation.call.sequence);
      }
    }
  }

  const listed: string[] = [];
  for (const file of files) {
    if (file.group !== 'modified' && file.group !== 'created') continue;
    const modifiedAt = firstModification.get(file.path);
    if (modifiedAt === undefined) continue;

    const readAt = firstRead.get(file.path);
    if (readAt === undefined || readAt >= modifiedAt) listed.push(file.path);
  }
  return listed;
}

/** Commands whose whitespace-collapsed text was run more than once, in first-run order. */
function repeatedCommands(commands: CommandActivity[]): RepeatedCommandFact[] {
  const groups = new Map<string, { command: string; sequences: number[] }>();

  for (const command of [...commands].sort(bySequence)) {
    const group = groups.get(command.normalizedCommand);
    if (group) {
      group.sequences.push(command.sequence);
      continue;
    }
    groups.set(command.normalizedCommand, {
      command: command.command,
      sequences: [command.sequence],
    });
  }

  const facts: RepeatedCommandFact[] = [];
  for (const group of groups.values()) {
    if (group.sequences.length < 2) continue;
    facts.push({
      command: group.command,
      count: group.sequences.length,
      sequences: group.sequences,
    });
  }
  return facts.sort((a, b) => (a.sequences[0] ?? 0) - (b.sequences[0] ?? 0));
}

/**
 * For each command the transcript recorded as failed, what was observed before the same command
 * text ran again — or through the end of the session when it never did.
 */
function failedCommandFollowups(
  commands: CommandActivity[],
  timeline: TimelineItem[],
): FailedCommandFollowup[] {
  const ordered = [...commands].sort(bySequence);
  const items = [...timeline].sort((a, b) => a.sequence - b.sequence);
  const followups: FailedCommandFollowup[] = [];

  for (let index = 0; index < ordered.length; index += 1) {
    const failed = ordered[index];
    if (failed === undefined || failed.success !== false) continue;

    // The failure is only known once its result was recorded, so the window opens there.
    // Anything between the call and its result ran while the command was still in flight.
    const failureKnownAt = failed.resultSequence ?? failed.sequence;
    const next = nextSameCommand(ordered, index, failureKnownAt);
    const all = itemsBetween(items, failureKnownAt, next?.sequence);
    const shown = all.slice(0, MAX_FOLLOWUP_ACTIVITIES);

    const followup: FailedCommandFollowup = {
      failedCommandSequence: failed.sequence,
      command: failed.command,
      activitiesBeforeNextSameCommand: shown,
      activitiesTotalCount: all.length,
      activitiesOmittedCount: all.length - shown.length,
    };
    if (next !== undefined) followup.nextSameCommandSequence = next.sequence;
    followups.push(followup);
  }
  return followups;
}

/**
 * The next run of the same command after the failure became known.
 *
 * A repeat that started before the failed command's result was recorded was already in flight
 * and is not a response to it, so `after` rather than the call's own sequence is the boundary.
 */
function nextSameCommand(
  ordered: CommandActivity[],
  index: number,
  after: number,
): CommandActivity | undefined {
  const failed = ordered[index];
  if (failed === undefined) return undefined;

  for (let next = index + 1; next < ordered.length; next += 1) {
    const candidate = ordered[next];
    if (candidate === undefined) continue;
    if (candidate.sequence <= after) continue;
    if (candidate.normalizedCommand === failed.normalizedCommand) return candidate;
  }
  return undefined;
}

/**
 * Timeline items strictly after `from` and, when an upper bound is given, strictly before it.
 * The failed command's own item sits at `from` and is therefore excluded.
 */
function itemsBetween(items: TimelineItem[], from: number, to: number | undefined): TimelineItem[] {
  const slice: TimelineItem[] = [];
  for (const item of items) {
    if (item.sequence <= from) continue;
    if (to !== undefined && item.sequence >= to) break;
    slice.push(item);
  }
  return slice;
}

function countBySource(operations: ToolOperation[], source: 'main' | 'subagent'): number {
  return operations.filter((operation) => operation.call.source === source).length;
}

/**
 * Paths one operation touched, resolved exactly as `buildFileActivity` resolves them, so the
 * paths named here line up with the per-file records.
 */
function observedPaths(operation: ToolOperation): string[] {
  const named = (operation.call.targetPaths ?? []).filter((path) => path.length > 0);
  if (named.length > 0) return [...new Set(named)];

  const resolved = operation.result?.detail?.filePath;
  return resolved !== undefined && resolved.length > 0 ? [resolved] : [];
}

interface OrderedSet {
  readonly values: string[];
  add(value: string): void;
}

/** De-duplicating list that keeps first-observation order. */
function orderedSet(): OrderedSet {
  const seen = new Set<string>();
  const values: string[] = [];
  return {
    values,
    add(value) {
      if (seen.has(value)) return;
      seen.add(value);
      values.push(value);
    },
  };
}

function bySequence(a: CommandActivity, b: CommandActivity): number {
  return a.sequence - b.sequence;
}
