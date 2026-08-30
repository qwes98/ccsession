/**
 * Terminal rendering.
 *
 * Plain text, with minimal ANSI on section headings when colour is requested and no escape
 * codes at all otherwise. Every section is printed even when it holds nothing, so a reader can
 * tell "the transcript recorded none of this" apart from "this report does not cover that".
 * Times are rendered in UTC, matching the rest of the tool.
 */
import type { SessionSummary } from '../discovery/types.js';
import type { CommandActivity, DerivedFacts } from '../domain/facts.js';
import type { SessionMetrics } from '../domain/metrics.js';
import type {
  AgentInvocation,
  AnalysisWarning,
  FileActivity,
  McpUsage,
  SessionAnalysis,
  SessionMetadata,
  SkillUsage,
  TimelineItem,
} from '../domain/session.js';
import { ELLIPSIS, oneLine } from '../utils/text.js';
import { formatDate, formatDuration, formatTimestamp } from '../utils/time.js';

import type { RedactOptions } from './redact.js';
import { redactAnalysis } from './redact.js';

export interface TerminalOptions {
  color?: boolean;
  timelineLimit?: number;
  redact?: RedactOptions;
}

/** Timeline items printed before the remainder is reported as a count. */
const DEFAULT_TIMELINE_LIMIT = 40;

const UNKNOWN = 'unknown';
const NONE_OBSERVED = '(none observed)';
const NO_BOUNDARY = 'no modification observed';

const BODY_INDENT = '  ';
const MIN_SEQUENCE_WIDTH = 4;
const COMMAND_LIMIT = 200;
const SUMMARY_LIMIT = 120;

/** Followup activity listed inline before the rest is reported as a count. */
const MAX_FOLLOWUP_ITEMS = 5;

/**
 * Upper bound on the entries a list section prints, so one long session cannot flood a terminal.
 * Whatever is dropped is always stated, never silently cut. The Markdown report is not capped:
 * it is a document, and being complete is what it is for.
 */
const MAX_SECTION_ENTRIES = 100;

/** Width the project column keeps in the session list before its head is elided. */
const PROJECT_COLUMN_LIMIT = 40;

const BOLD = '\u001b[1m';
const RESET = '\u001b[0m';

export function renderTerminal(analysis: SessionAnalysis, options: TerminalOptions = {}): string {
  const view = options.redact ? redactAnalysis(analysis, options.redact) : analysis;
  const color = options.color === true;
  const limit = resolveTimelineLimit(options.timelineLimit);

  const blocks: string[][] = [
    section('Session', sessionLines(view.metadata), color),
    section('Observed Activity', activityLines(view.metrics), color),
    section('Timeline', timelineLines(view.timeline, limit), color),
    section('Files Read', fileLines(view.files.filter((file) => file.reads > 0)), color),
    section('Files Searched', fileLines(view.files.filter((file) => file.searches > 0)), color),
    section(
      'Files Modified',
      fileLines(view.files.filter((file) => file.group === 'modified')),
      color,
    ),
    section(
      'Files Created',
      fileLines(view.files.filter((file) => file.group === 'created')),
      color,
    ),
    section('Commands', commandLines(view.commands), color),
    section('Skills', skillLines(view.skills), color),
    section('Agents', agentLines(view.agents), color),
    section('MCP Activity', mcpLines(view.mcp), color),
    section('Derived Facts', derivedFactLines(view.derivedFacts), color),
    section('Warnings', warningLines(view.warnings), color),
  ];

  return `${blocks.map((block) => block.join('\n')).join('\n\n')}\n`;
}

/** The numbered listing shown by `ccsession sessions`. */
export function renderSessionList(
  summaries: SessionSummary[],
  options: { color?: boolean } = {},
): string {
  if (summaries.length === 0) return `${NONE_OBSERVED}\n`;

  const color = options.color === true;
  // Rows are ordered by last activity, so that column is shown alongside the start time —
  // otherwise the listing looks unsorted whenever a session was resumed later.
  const header = [
    '#',
    'Last activity (UTC)',
    'Started (UTC)',
    'Project',
    'Session',
    'Duration',
    'Prompts',
    'Tool calls',
  ];
  const rightAligned = [true, false, false, false, false, false, true, true];

  const rows: string[][] = [];
  const markers: boolean[] = [];

  summaries.forEach((summary, index) => {
    const fromFilesystem =
      summary.timestampSource === 'filesystem' || summary.startedAt === undefined;
    const started =
      summary.startedAt !== undefined
        ? formatTimestamp(summary.startedAt)
        : formatDate(summary.descriptor.modifiedAt);

    const lastActivity =
      summary.endedAt !== undefined
        ? formatTimestamp(summary.endedAt)
        : formatDate(summary.descriptor.modifiedAt);

    rows.push([
      String(index + 1),
      lastActivity,
      started,
      elideHead(summary.descriptor.projectDirectory ?? UNKNOWN, PROJECT_COLUMN_LIMIT),
      shortSessionId(summary.descriptor.sessionId),
      formatDuration(summary.durationSeconds),
      summary.promptCount === undefined ? UNKNOWN : String(summary.promptCount),
      summary.toolCallCount === undefined ? UNKNOWN : String(summary.toolCallCount),
    ]);
    markers.push(fromFilesystem);
  });

  const widths = columnWidths([header, ...rows]);
  const lines: string[] = [paint(formatRow(header, widths, rightAligned), color)];

  rows.forEach((row, index) => {
    const marker = markers[index] === true ? '  *' : '';
    lines.push(`${formatRow(row, widths, rightAligned)}${marker}`);
  });

  if (markers.some((marked) => marked)) {
    lines.push('');
    lines.push('* timestamps fall back to filesystem metadata');
  }

  return `${lines.join('\n')}\n`;
}

function section(title: string, body: string[], color: boolean): string[] {
  const lines = body.length > 0 ? body : [NONE_OBSERVED];
  return [
    ...headingLines(title, color),
    ...lines.map((line) => (line.length > 0 ? BODY_INDENT + line : line)),
  ];
}

function headingLines(title: string, color: boolean): string[] {
  return [paint(title, color), '─'.repeat(title.length)];
}

function paint(value: string, color: boolean): string {
  return color ? `${BOLD}${value}${RESET}` : value;
}

function sessionLines(metadata: SessionMetadata): string[] {
  const rows: Array<[string, string]> = [
    ['ID', metadata.sessionId.length > 0 ? metadata.sessionId : UNKNOWN],
    ['Project', projectLabel(metadata)],
    ['Started', timeLabel(metadata.startedAt)],
    ['Ended', timeLabel(metadata.endedAt)],
    [
      'Duration',
      metadata.durationSeconds === undefined ? UNKNOWN : formatDuration(metadata.durationSeconds),
    ],
    ['Claude version', metadata.claudeVersion ?? UNKNOWN],
    ['Git branch', metadata.gitBranch ?? UNKNOWN],
    ['Timestamps', timestampSourceLabel(metadata.timestampSource)],
    ['Transcript', metadata.transcriptPath.length > 0 ? metadata.transcriptPath : UNKNOWN],
    ['Subagent transcripts', String(metadata.subagentTranscriptPaths.length)],
  ];

  const lines = keyValueLines(rows);
  for (const path of metadata.subagentTranscriptPaths) lines.push(`  ${path}`);
  return lines;
}

function projectLabel(metadata: SessionMetadata): string {
  if (metadata.projectDirectory === undefined) return UNKNOWN;
  switch (metadata.projectDirectoryDetection) {
    case 'observed-cwd':
      return `${metadata.projectDirectory} (from a cwd recorded in the transcript)`;
    case 'bucket-name':
      return `${metadata.projectDirectory} (decoded from the project directory name; that encoding is lossy)`;
    default:
      return metadata.projectDirectory;
  }
}

function timeLabel(iso: string | undefined): string {
  return iso === undefined ? UNKNOWN : `${formatTimestamp(iso)} UTC`;
}

function timestampSourceLabel(source: SessionMetadata['timestampSource']): string {
  switch (source) {
    case 'transcript':
      return 'recorded in the transcript';
    case 'filesystem':
      return 'partly from file modification time';
    default:
      return UNKNOWN;
  }
}

function activityLines(metrics: SessionMetrics): string[] {
  return countLines([
    ['Prompts', metrics.promptCount],
    ['Tool Calls', metrics.toolCallCount],
    ['Files Read', metrics.uniqueFilesRead],
    ['Files Modified', metrics.uniqueFilesModified],
    ['Reads', metrics.readCount],
    ['Searches', metrics.searchCount],
    ['Edits', metrics.editCount],
    ['Writes', metrics.writeCount],
    ['Shell Commands', metrics.shellCount],
    ['Agents', metrics.agentCount],
    ['Skills', metrics.skillCount],
    ['MCP Calls', metrics.mcpCount],
  ]);
}

function timelineLines(items: TimelineItem[], limit: number): string[] {
  if (items.length === 0) return [];

  const shown = limit >= items.length ? items : items.slice(0, Math.max(0, limit));
  const sequenceWidth = widthForSequences(items.map((item) => item.sequence));
  const typeWidth = shown.reduce((widest, item) => Math.max(widest, item.type.length), 0);
  const continuation = ' '.repeat(sequenceWidth + typeWidth + 4);

  const lines: string[] = [];
  for (const item of shown) {
    const type = item.type.toUpperCase().padEnd(typeWidth);
    lines.push(
      `${padSequence(item.sequence, sequenceWidth)}  ${type}  ${item.summary}${laneSuffix(item)}`,
    );
    if (item.detail !== undefined && item.detail.length > 0) {
      lines.push(`${continuation}${oneLine(item.detail, SUMMARY_LIMIT)}`);
    }
    if (item.success !== undefined) {
      lines.push(`${continuation}RESULT: ${resultWord(item.success)}`);
    }
  }

  const omitted = items.length - shown.length;
  if (omitted > 0) {
    lines.push(`${omitted} of ${items.length} timeline items not shown (limit ${limit})`);
  }
  return lines;
}

function laneSuffix(item: TimelineItem): string {
  if (item.source !== 'subagent') return '';
  return item.agentId === undefined ? ' [subagent]' : ` [subagent ${item.agentId}]`;
}

function fileLines(files: FileActivity[]): string[] {
  if (files.length === 0) return [];

  const shown = files.slice(0, MAX_SECTION_ENTRIES);
  const lines = shown.map(
    (file) =>
      `${file.path} — kind: ${file.kind} (inferred) — reads ${file.reads}, ` +
      `searches ${file.searches}, edits ${file.edits}, writes ${file.writes}` +
      `${file.source === 'subagent' ? ' [subagent]' : ''}`,
  );
  appendOmissionNote(lines, files.length, shown.length, 'file');
  lines.push('(file kind is inferred from path conventions)');
  return lines;
}

/** States how many entries a capped section left out, so a short list is never mistaken for all. */
function appendOmissionNote(lines: string[], total: number, shown: number, noun: string): void {
  if (total <= shown) return;
  lines.push(`${total - shown} of ${total} ${noun}(s) not shown (limit ${shown})`);
}

function commandLines(commands: CommandActivity[]): string[] {
  if (commands.length === 0) return [];

  const sequenceWidth = widthForSequences(commands.map((command) => command.sequence));
  const categoryWidth = commands.reduce(
    (widest, command) => Math.max(widest, command.category.length),
    0,
  );
  const continuation = ' '.repeat(sequenceWidth + categoryWidth + 4);

  const shown = commands.slice(0, MAX_SECTION_ENTRIES);
  const lines: string[] = [];
  for (const command of shown) {
    const lane = command.source === 'subagent' ? ' [subagent]' : '';
    lines.push(
      `${padSequence(command.sequence, sequenceWidth)}  ` +
        `${command.category.padEnd(categoryWidth)}  ` +
        `${oneLine(command.command, COMMAND_LIMIT)}${lane}`,
    );
    if (command.success !== undefined) {
      lines.push(`${continuation}RESULT: ${resultWord(command.success)}`);
    }
  }
  appendOmissionNote(lines, commands.length, shown.length, 'command');
  lines.push('(command category is inferred from the command text)');
  return lines;
}

function skillLines(skills: SkillUsage[]): string[] {
  if (skills.length === 0) return [];

  const sequenceWidth = widthForSequences(skills.map((skill) => skill.sequence));
  return skills.map(
    (skill) =>
      `${padSequence(skill.sequence, sequenceWidth)}  ${skill.name} — ${skill.detection} ` +
      `(${skill.evidence})${skill.source === 'subagent' ? ' [subagent]' : ''}`,
  );
}

/**
 * Label for one entry in the Agents section.
 *
 * A subagent lane observed inline with no recorded id, type, or child transcript is real
 * activity whose owner the transcript never named. Calling it an agent of "unknown" type would
 * suggest a named agent whose type went unrecorded, so it is labelled for what it is.
 */
function agentLabel(agent: AgentInvocation): string {
  const unidentified =
    agent.source === 'subagent' &&
    agent.id === undefined &&
    agent.type === undefined &&
    agent.childTranscriptPath === undefined;
  return unidentified ? 'unidentified subagent activity' : (agent.type ?? UNKNOWN);
}

function agentLines(agents: AgentInvocation[]): string[] {
  if (agents.length === 0) return [];

  const sequenceWidth = widthForSequences(agents.map((agent) => agent.sequence));
  const lines: string[] = [];

  for (const agent of agents) {
    lines.push(`${padSequence(agent.sequence, sequenceWidth)}  ${agentLabel(agent)}`);
    if (agent.id !== undefined) lines.push(`    Agent id: ${agent.id}`);
    if (agent.description !== undefined) {
      lines.push(`    Description: ${oneLine(agent.description, SUMMARY_LIMIT)}`);
    }
    lines.push(
      `    Tool calls reported by the result: ${agent.reportedToolUseCount ?? 'not recorded'}`,
    );
    lines.push(`    Child transcript: ${childTranscriptLabel(agent)}`);
    if (agent.childEventCount !== undefined) {
      lines.push(`    Events read from the child transcript: ${agent.childEventCount}`);
    }
    lines.push(...childActivityLines(agent));
  }

  return lines;
}

function childTranscriptLabel(agent: AgentInvocation): string {
  if (agent.childTranscriptPath === undefined) return 'not linked';
  return `${agent.childTranscriptPath} (${linkDetectionLabel(agent.childLinkDetection)})`;
}

function linkDetectionLabel(detection: AgentInvocation['childLinkDetection']): string {
  switch (detection) {
    case 'agent-id':
      return 'matched on agent id';
    case 'metadata-match':
      return 'matched on recorded agent metadata';
    case 'ordinal':
      return 'matched on position';
    default:
      return 'link basis not recorded';
  }
}

function childActivityLines(agent: AgentInvocation): string[] {
  const activity = agent.childActivity;
  if (activity === undefined) return ['    Observed child activity: not recorded'];

  const lines = [`    Observed child activity: ${activity.toolCallCount} tool calls`];
  const groups: Array<[string, string[]]> = [
    ['reads', activity.reads],
    ['searches', activity.searches],
    ['modifications', activity.modifications],
    ['commands', activity.commands],
    ['assistant message excerpts', activity.summaries],
  ];

  for (const [label, values] of groups) {
    if (values.length === 0) continue;
    lines.push(`      ${label} (${values.length}): ${values.join(', ')}`);
  }
  return lines;
}

function mcpLines(usages: McpUsage[]): string[] {
  if (usages.length === 0) return [];

  const sequenceWidth = widthForSequences(usages.map((usage) => usage.sequence));
  return usages.map((usage) => {
    const label =
      usage.server !== undefined && usage.tool !== undefined
        ? `${usage.server} / ${usage.tool}`
        : usage.toolName;
    const result = usage.success === undefined ? '' : `  RESULT: ${resultWord(usage.success)}`;
    const lane = usage.source === 'subagent' ? ' [subagent]' : '';
    return `${padSequence(usage.sequence, sequenceWidth)}  ${label}${lane}${result}`;
  });
}

function derivedFactLines(facts: DerivedFacts): string[] {
  const lines: string[] = [];
  const boundary = facts.lastModificationSequence !== undefined;

  lines.push(
    'Files with an observed Read before the first modification: ' +
      `${facts.filesReadBeforeFirstModification}`,
  );

  lines.push(
    'Files observed (read or searched) before the first modification: ' +
      `${facts.filesObservedBeforeFirstModification.length}`,
  );
  for (const path of facts.filesObservedBeforeFirstModification) lines.push(`  ${path}`);

  lines.push(`First observed modification: ${sequenceOrNone(facts.firstModificationSequence)}`);
  lines.push(`Last observed modification: ${sequenceOrNone(facts.lastModificationSequence)}`);

  lines.push(
    'Commands observed after the last modification: ' +
      `${boundary ? facts.commandsAfterLastModification.length : NO_BOUNDARY}`,
  );
  for (const command of facts.commandsAfterLastModification) {
    lines.push(
      `  ${padSequence(command.sequence, MIN_SEQUENCE_WIDTH)}  ${command.category}  ` +
        `${oneLine(command.command, COMMAND_LIMIT)}`,
    );
  }

  lines.push(
    'Test command after the last modification: ' +
      flag(facts.testObservedAfterLastModification, boundary),
  );
  lines.push(
    'Lint command after the last modification: ' +
      flag(facts.lintObservedAfterLastModification, boundary),
  );
  lines.push(
    'Typecheck command after the last modification: ' +
      flag(facts.typecheckObservedAfterLastModification, boundary),
  );
  lines.push(
    'Build command after the last modification: ' +
      flag(facts.buildObservedAfterLastModification, boundary),
  );

  lines.push(
    'Modified files without an observed direct Read: ' +
      `${facts.modifiedFilesWithoutObservedDirectRead.length}`,
  );
  for (const path of facts.modifiedFilesWithoutObservedDirectRead) lines.push(`  ${path}`);
  lines.push('  This states only that no such Read event appears in the transcript. File content');
  lines.push('  can reach a session through search results, shell output, or other tool output');
  lines.push('  that this field does not track.');

  lines.push(`Repeated commands: ${facts.repeatedCommands.length}`);
  for (const repeated of facts.repeatedCommands) {
    lines.push(`  ${repeated.count} runs: ${oneLine(repeated.command, COMMAND_LIMIT)}`);
    const sequences = repeated.sequences.map((s) => padSequence(s, MIN_SEQUENCE_WIDTH));
    lines.push(`    sequences ${sequences.join(', ')}`);
  }

  lines.push(`Commands recorded as failed: ${facts.failedCommandFollowups.length}`);
  for (const followup of facts.failedCommandFollowups) {
    lines.push(
      `  ${padSequence(followup.failedCommandSequence, MIN_SEQUENCE_WIDTH)}  ` +
        `${oneLine(followup.command, COMMAND_LIMIT)}`,
    );
    lines.push(
      `    Next run of the same command: ${sequenceOrNone(followup.nextSameCommandSequence)}`,
    );
    const between = followup.activitiesBeforeNextSameCommand;
    lines.push(`    Activity recorded in between: ${followup.activitiesTotalCount}`);
    const shown = between.slice(0, MAX_FOLLOWUP_ITEMS);
    for (const item of shown) {
      lines.push(
        `      ${padSequence(item.sequence, MIN_SEQUENCE_WIDTH)}  ` +
          `${item.type.toUpperCase()}  ${item.summary}`,
      );
    }
    const notShown = followup.activitiesTotalCount - shown.length;
    if (notShown > 0) lines.push(`      ${notShown} further item(s) not shown`);
  }

  lines.push(`Tool calls recorded in the main lane: ${facts.mainAgentToolCallCount}`);
  lines.push(`Tool calls recorded in subagent lanes: ${facts.subagentToolCallCount}`);

  return lines;
}

function warningLines(warnings: AnalysisWarning[]): string[] {
  return warnings.map((warning) => {
    const location = warning.line === undefined ? '' : ` line ${warning.line}:`;
    const path = warning.path === undefined ? '' : ` (${warning.path})`;
    return `[${warning.stage}]${location} ${warning.reason}${path}`;
  });
}

/** `yes` / `no` only carry meaning when a modification boundary exists. */
function flag(value: boolean, boundary: boolean): string {
  if (!boundary) return NO_BOUNDARY;
  return value ? 'yes' : 'no';
}

function sequenceOrNone(sequence: number | undefined): string {
  return sequence === undefined
    ? 'none observed'
    : `sequence ${padSequence(sequence, MIN_SEQUENCE_WIDTH)}`;
}

function resultWord(success: boolean): string {
  return success ? 'success' : 'failed';
}

function keyValueLines(rows: Array<[string, string]>): string[] {
  const width = rows.reduce((widest, [label]) => Math.max(widest, label.length), 0);
  return rows.map(([label, value]) => `${label.padEnd(width)}  ${value}`);
}

function countLines(rows: Array<[string, number]>): string[] {
  const labelWidth = rows.reduce((widest, [label]) => Math.max(widest, label.length), 0);
  const valueWidth = rows.reduce((widest, [, value]) => Math.max(widest, String(value).length), 0);
  return rows.map(
    ([label, value]) => `${label.padEnd(labelWidth)}  ${String(value).padStart(valueWidth)}`,
  );
}

function columnWidths(rows: string[][]): number[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] ?? 0, cell.length);
    });
  }
  return widths;
}

function formatRow(row: string[], widths: number[], rightAligned: boolean[]): string {
  return row
    .map((cell, index) => {
      const width = widths[index] ?? cell.length;
      return rightAligned[index] === true ? cell.padStart(width) : cell.padEnd(width);
    })
    .join('  ')
    .replace(/\s+$/, '');
}

function widthForSequences(sequences: number[]): number {
  const longest = sequences.reduce(
    (widest, sequence) => Math.max(widest, String(Math.trunc(sequence)).length),
    0,
  );
  return Math.max(MIN_SEQUENCE_WIDTH, longest);
}

function padSequence(sequence: number, width: number): string {
  return String(Math.trunc(sequence)).padStart(width, '0');
}

/** A non-finite or negative limit prints every item. */
function resolveTimelineLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_TIMELINE_LIMIT;
  if (!Number.isFinite(limit) || limit < 0) return Number.POSITIVE_INFINITY;
  return Math.trunc(limit);
}

/** Keeps the tail of a path, which is the part that names the project. */
function elideHead(value: string, limit: number): string {
  if (value.length <= limit || limit <= 1) return value;
  return ELLIPSIS + value.slice(value.length - (limit - 1));
}

function shortSessionId(sessionId: string): string {
  return sessionId.length <= 8 ? sessionId : sessionId.slice(0, 8);
}
