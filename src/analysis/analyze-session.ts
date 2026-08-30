/**
 * Session assembly.
 *
 * The main transcript and every subagent transcript filed beside it are read into one ordered
 * stream of normalized events; tool calls are paired with their results; each section of the
 * report is then built by the module that owns it. `analyzeEvents` performs no I/O and reads
 * no clock, so a given set of events always assembles into the same analysis.
 */
import type { SessionDescriptor } from '../discovery/types.js';
import type { NormalizedEvent } from '../domain/events.js';
import { isAssistantMessage, isUserPrompt } from '../domain/events.js';
import type {
  AnalysisWarning,
  ProvenanceMap,
  SessionAnalysis,
  SessionMetadata,
  SkillUsage,
} from '../domain/session.js';
import { parseTranscript } from '../parser/claude-parser.js';
import type { ParseWarning } from '../parser/warnings.js';
import { durationSecondsBetween, parseTimestamp } from '../utils/time.js';

import type { SubagentBundle } from './agents.js';
import { buildAgentInvocations, loadSubagentBundles } from './agents.js';
import { buildCommandActivity } from './commands.js';
import { buildDerivedFacts } from './derived-facts.js';
import { buildFileActivity } from './files.js';
import { linkOperations } from './link-operations.js';
import { buildMcpUsage } from './mcp.js';
import { buildMetrics, buildPromptMetrics } from './metrics.js';
import { orderEventsChronologically } from './order-events.js';
import { buildSkillUsage } from './skills.js';
import { buildTimeline } from './timeline.js';

export interface AnalyzeOptions {
  /** Subagent transcripts are loaded unless this is explicitly `false`. */
  includeSubagents?: boolean;
}

export interface AnalyzeEventsInput {
  descriptor: SessionDescriptor;
  mainEvents: NormalizedEvent[];
  subagentBundles: SubagentBundle[];
  /** Warnings already collected upstream, carried into the analysis unchanged. */
  warnings: AnalysisWarning[];
}

/** Reads the transcripts named by `descriptor` and assembles the analysis. */
export async function analyzeSession(
  descriptor: SessionDescriptor,
  options: AnalyzeOptions = {},
): Promise<SessionAnalysis> {
  const main = await parseTranscript(descriptor.transcriptPath, {
    source: 'main',
    startSequence: 1,
  });

  const warnings = main.warnings.map((warning) =>
    toAnalysisWarning(warning, descriptor.transcriptPath),
  );

  let subagentBundles: SubagentBundle[] = [];
  if (options.includeSubagents !== false) {
    // Subagent events continue the main transcript's numbering so one ordering covers all lanes.
    const loaded = await loadSubagentBundles(
      descriptor.transcriptPath,
      nextSequenceAfter(main.events),
    );
    subagentBundles = loaded.bundles;
    for (const bundle of subagentBundles) {
      for (const warning of bundle.warnings) warnings.push(toAnalysisWarning(warning, bundle.path));
    }
  }

  return analyzeEvents({ descriptor, mainEvents: main.events, subagentBundles, warnings });
}

/** Assembles the analysis from events that have already been read. */
export function analyzeEvents(input: AnalyzeEventsInput): SessionAnalysis {
  const { descriptor, mainEvents, subagentBundles } = input;
  const warnings = [...input.warnings];

  // A subagent runs concurrently with the main agent, so lanes are merged by observed time
  // and renumbered. Every section below then shares one chronological ordering.
  const { ordered: allEvents, lanes } = orderEventsChronologically([
    mainEvents,
    ...subagentBundles.map((bundle) => bundle.events),
  ]);
  const orderedMainEvents = lanes[0] ?? [];
  const orderedBundles = subagentBundles.map((bundle, i) => ({
    ...bundle,
    events: lanes[i + 1] ?? [],
  }));

  const { operations, orphanResults } = linkOperations(allEvents);
  if (orphanResults.length > 0) warnings.push(orphanResultsWarning(orphanResults.length));

  const prompts = allEvents.filter(isUserPrompt);
  const assistantMessages = allEvents.filter(isAssistantMessage);

  const files = buildFileActivity(allEvents, operations);
  const commands = buildCommandActivity(operations);
  const skills = buildSkillUsage(allEvents, operations);
  const mcp = buildMcpUsage(operations);
  const agents = buildAgentInvocations(
    operations,
    orderedBundles,
    orderedMainEvents.filter((event) => event.source === 'subagent'),
  );
  const timeline = buildTimeline(allEvents, operations, agents);
  const metrics = buildMetrics(allEvents, operations, files, commands, agents, skills, mcp);
  const promptMetrics = buildPromptMetrics(prompts);
  const derivedFacts = buildDerivedFacts(allEvents, operations, files, commands, timeline);

  const metadata = buildMetadata(descriptor, allEvents, orderedBundles);

  return {
    schemaVersion: 1,
    metadata,
    prompts,
    assistantMessages,
    toolOperations: operations,
    files,
    commands,
    skills,
    agents,
    mcp,
    metrics,
    promptMetrics,
    derivedFacts,
    timeline,
    warnings,
    provenance: buildProvenance(skills, metadata),
  };
}

function buildMetadata(
  descriptor: SessionDescriptor,
  events: NormalizedEvent[],
  bundles: SubagentBundle[],
): SessionMetadata {
  const metadata: SessionMetadata = {
    sessionId: descriptor.sessionId,
    transcriptPath: descriptor.transcriptPath,
    timestampSource: 'unknown',
    subagentTranscriptPaths: bundles.map((bundle) => bundle.path),
  };

  applyProjectDirectory(metadata, descriptor, events);
  applyTimes(metadata, descriptor, events);

  // `claudeVersion` and `gitBranch` sit on raw transcript lines that normalization does not
  // carry onto events, and the descriptor does not record them, so they stay unset.
  return metadata;
}

/** A `cwd` an event stated outranks the descriptor's, whose bucket decoding is lossy. */
function applyProjectDirectory(
  metadata: SessionMetadata,
  descriptor: SessionDescriptor,
  events: NormalizedEvent[],
): void {
  const observed = firstObservedCwd(events);
  if (observed !== undefined) {
    metadata.projectDirectory = observed;
    metadata.projectDirectoryDetection = 'observed-cwd';
    return;
  }
  if (descriptor.projectDirectory === undefined) return;

  metadata.projectDirectory = descriptor.projectDirectory;
  if (descriptor.projectDirectoryDetection !== undefined) {
    metadata.projectDirectoryDetection = descriptor.projectDirectoryDetection;
  }
}

/**
 * Session bounds come from the first and last timestamps the events carry. When no event was
 * timestamped, the file's modification time stands in for the end and `timestampSource` says so.
 */
function applyTimes(
  metadata: SessionMetadata,
  descriptor: SessionDescriptor,
  events: NormalizedEvent[],
): void {
  const { first, last } = timestampBounds(events);

  if (first !== undefined) {
    metadata.startedAt = first;
    metadata.timestampSource = 'transcript';
  }

  if (last !== undefined) {
    metadata.endedAt = last;
  } else {
    const modifiedAt = isoFromDate(descriptor.modifiedAt);
    if (modifiedAt !== undefined) {
      metadata.endedAt = modifiedAt;
      metadata.timestampSource = 'filesystem';
    }
  }

  const duration = durationSecondsBetween(metadata.startedAt, metadata.endedAt);
  if (duration !== undefined) metadata.durationSeconds = duration;
}

/**
 * Earliest and latest timestamps the events actually carry.
 *
 * Values are validated before use, so a malformed timestamp cannot become a session bound, and
 * the true minimum and maximum are taken rather than the first and last in order — a resumed
 * session or a subagent lane can put an earlier timestamp later in the stream.
 */
function timestampBounds(events: NormalizedEvent[]): { first?: string; last?: string } {
  let firstMs: number | undefined;
  let lastMs: number | undefined;
  const bounds: { first?: string; last?: string } = {};

  for (const event of events) {
    const ms = parseTimestamp(event.timestamp);
    if (ms === undefined) continue;
    if (firstMs === undefined || ms < firstMs) {
      firstMs = ms;
      bounds.first = event.timestamp;
    }
    if (lastMs === undefined || ms > lastMs) {
      lastMs = ms;
      bounds.last = event.timestamp;
    }
  }
  return bounds;
}

function firstObservedCwd(events: NormalizedEvent[]): string | undefined {
  for (const event of events) {
    const cwd = event.cwd?.trim();
    if (cwd !== undefined && cwd.length > 0) return cwd;
  }
  return undefined;
}

function isoFromDate(date: Date | undefined): string | undefined {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}

/**
 * How each section was produced.
 *
 * Two sections vary with their contents. Skills are observed when every entry came from a
 * `Skill` call or a slash command, and inferred once one rests on message attribution. Metadata
 * is observed only when the project directory and the timestamps both came from the transcript
 * rather than from the bucket name or the file's modification time.
 */
function buildProvenance(skills: SkillUsage[], metadata: SessionMetadata): ProvenanceMap {
  // A bucket-decoded directory is a lossy guess and a filesystem timestamp was never recorded
  // in the transcript, so metadata cannot claim to be purely observed in those cases.
  const metadataObserved =
    metadata.projectDirectoryDetection !== 'bucket-name' &&
    metadata.timestampSource !== 'filesystem';

  return {
    metadata: metadataObserved ? 'observed' : 'inferred',
    prompts: 'observed',
    assistantMessages: 'observed',
    toolOperations: 'observed',
    fileGroups: 'derived',
    fileKinds: 'inferred',
    commandCategories: 'inferred',
    skills: skills.every((skill) => skill.detection === 'explicit') ? 'observed' : 'inferred',
    agents: 'observed',
    mcp: 'observed',
    metrics: 'derived',
    promptMetrics: 'derived',
    derivedFacts: 'derived',
    timeline: 'derived',
  };
}

/**
 * Records results whose call is missing.
 *
 * A result with no call has no operation to belong to, and inventing a call for it would put a
 * tool use in the report that the transcript never recorded, so the count is reported instead.
 */
function orphanResultsWarning(count: number): AnalysisWarning {
  const results = count === 1 ? 'result' : 'results';
  const verb = count === 1 ? 'is' : 'are';
  return {
    stage: 'analyze',
    reason:
      `${count} tool ${results} could not be linked to a tool call; ` +
      `${verb} not included in toolOperations`,
  };
}

function toAnalysisWarning(warning: ParseWarning, filePath: string): AnalysisWarning {
  const analysisWarning: AnalysisWarning = { stage: 'parse', reason: warning.reason };
  // Line 0 marks a whole-file problem rather than a specific line.
  if (warning.line > 0) analysisWarning.line = warning.line;
  analysisWarning.path = warning.path ?? filePath;
  return analysisWarning;
}

/**
 * The first sequence number free after a set of events.
 *
 * A line that produced no event can still have consumed a number, so the highest number an
 * event actually holds is what the next file has to clear.
 */
function nextSequenceAfter(events: NormalizedEvent[]): number {
  let highest = 0;
  for (const event of events) {
    if (event.sequence > highest) highest = event.sequence;
  }
  return highest + 1;
}
