/**
 * Derived facts.
 *
 * Every value here is computed deterministically from normalized events. Nothing in this
 * module expresses a judgement about whether observed behaviour was correct, efficient,
 * appropriate, or desirable — only what the transcript shows.
 */
import type { TimelineItem } from './session.js';

export type CommandCategory =
  'test' | 'lint' | 'typecheck' | 'build' | 'git' | 'install' | 'run' | 'other';

export interface CommandActivity {
  /** Command text exactly as recorded in the transcript. */
  command: string;
  /** Whitespace-collapsed form used for repetition matching. */
  normalizedCommand: string;
  category: CommandCategory;
  /** How the category was assigned. Always `inferred` — it is rule-based classification. */
  categoryDetection: 'inferred';
  sequence: number;
  /** Only set when the transcript records the outcome explicitly. */
  success?: boolean;
  /**
   * Sequence of the result that reported the outcome, when one was linked. Activity between the
   * call and its result ran while the command was still in flight, not after it finished.
   */
  resultSequence?: number;
  source: 'main' | 'subagent';
  agentId?: string;
}

export interface RepeatedCommandFact {
  command: string;
  count: number;
  sequences: number[];
}

export interface FailedCommandFollowup {
  failedCommandSequence: number;
  command: string;
  /**
   * Activity observed between the recorded failure and the next run of the same command.
   *
   * Capped for reporting; `activitiesTotalCount` and `activitiesOmittedCount` state the full
   * size, so a truncated list is never mistaken for a complete one.
   */
  activitiesBeforeNextSameCommand: TimelineItem[];
  /** Total activity observed in that window, before any cap was applied. */
  activitiesTotalCount: number;
  /** How many of those items are not present in the list above. */
  activitiesOmittedCount: number;
  /** Sequence of the next identical command, when one was observed. */
  nextSameCommandSequence?: number;
}

export interface DerivedFacts {
  /** Count of distinct files with an observed Read before the first observed modification. */
  filesReadBeforeFirstModification: number;
  /** Distinct file paths observed (read or searched) before the first modification, in order. */
  filesObservedBeforeFirstModification: string[];
  /** Sequence of the first observed Edit/Write, when one occurred. */
  firstModificationSequence?: number;
  /** Sequence of the last observed Edit/Write, when one occurred. */
  lastModificationSequence?: number;
  /**
   * Commands observed after the last modification. Empty when no modification was observed —
   * check `lastModificationSequence` to tell "no commands followed a modification" apart from
   * "no modification boundary existed".
   */
  commandsAfterLastModification: CommandActivity[];
  /**
   * Whether a command of this category was observed after the last modification. All four
   * flags are `false` when no modification was observed; `lastModificationSequence`
   * distinguishes that case.
   */
  testObservedAfterLastModification: boolean;
  lintObservedAfterLastModification: boolean;
  typecheckObservedAfterLastModification: boolean;
  buildObservedAfterLastModification: boolean;
  /**
   * Modified files with no observed direct Read event before the modification.
   *
   * This means only that the transcript contains no such Read event. It does not mean the
   * file's contents were unknown: content can reach the session through search results,
   * shell output, or other tool output that this field does not track.
   */
  modifiedFilesWithoutObservedDirectRead: string[];
  repeatedCommands: RepeatedCommandFact[];
  failedCommandFollowups: FailedCommandFollowup[];
  mainAgentToolCallCount: number;
  subagentToolCallCount: number;
}
