/**
 * `ccsession sessions` — lists the transcripts discoverable on this machine.
 *
 * Discovery alone yields file facts; the prompt and tool-call counts come from reading each
 * transcript. Reading is therefore confined to the sessions that will actually be listed, one
 * at a time, and only the counts and the bounding timestamps outlive each read.
 */
import { InvalidArgumentError } from 'commander';
import type { Command } from 'commander';

import { projectsRoot } from '../../discovery/claude-home.js';
import { findSessions } from '../../discovery/find-sessions.js';
import type { FindSessionsOptions } from '../../discovery/find-sessions.js';
import type { SessionDescriptor, SessionSummary } from '../../discovery/types.js';
import type { NormalizedEvent } from '../../domain/events.js';
import { isToolCall, isUserPrompt } from '../../domain/events.js';
import { parseTranscript } from '../../parser/claude-parser.js';
import { renderSessionList } from '../../report/terminal.js';
import { durationSecondsBetween, parseTimestamp } from '../../utils/time.js';

const DEFAULT_LIMIT = 10;

interface SessionsOptions {
  limit: number;
  project?: string;
  claudeHome?: string;
  json?: boolean;
}

/** Counts and time bounds lifted from one transcript. */
interface TranscriptFacts {
  /** Undefined when the transcript could not be read at all. */
  promptCount?: number;
  toolCallCount?: number;
  firstTimestamp?: string;
  lastTimestamp?: string;
  unreadableReason?: string;
}

export function registerSessionsCommand(program: Command): void {
  program
    .command('sessions')
    .description('List Claude Code sessions found on this machine, newest first.')
    .option('--limit <n>', 'maximum number of sessions to list', positiveInteger, DEFAULT_LIMIT)
    .option('--project <path>', 'only sessions recorded for this project directory or bucket name')
    .option(
      '--claude-home <path>',
      'Claude Code home directory to search (default: $CLAUDE_CONFIG_DIR, else ~/.claude)',
    )
    .option('--json', 'print the summaries as JSON')
    .action(async (options: SessionsOptions) => {
      await runSessions(options);
    });
}

async function runSessions(options: SessionsOptions): Promise<void> {
  const search = searchOptions(options);
  const descriptors = await findSessions(search);

  const summaries: SessionSummary[] = [];
  for (const descriptor of descriptors) {
    summaries.push(summarize(descriptor, await readTranscriptFacts(descriptor)));
  }

  // Discovery selects candidates by file modification time, which is cheap but can differ from
  // the last activity the transcript itself records. Order the listing by the value it shows.
  summaries.sort((a, b) => lastActivityMs(b) - lastActivityMs(a));

  if (options.json === true) {
    writeOut(JSON.stringify(summaries, null, 2));
    return;
  }
  writeOut(summaries.length === 0 ? nothingFoundMessage(search) : renderSessionList(summaries));
}

function searchOptions(options: SessionsOptions): FindSessionsOptions {
  const search: FindSessionsOptions = { limit: options.limit };
  if (options.claudeHome !== undefined) search.claudeHome = options.claudeHome;
  if (options.project !== undefined) search.project = options.project;
  return search;
}

/**
 * Reads a transcript for the two counts the listing shows.
 *
 * The parsed events are walked once and then released, so a listing holds counts rather than
 * the tool output previews the events carry.
 */
async function readTranscriptFacts(descriptor: SessionDescriptor): Promise<TranscriptFacts> {
  const read = await parseOrNote(descriptor.transcriptPath);
  // A transcript that could not be read observed nothing; reporting zero would state a count
  // the tool never made.
  if (read.events === undefined) {
    const facts: TranscriptFacts = {};
    if (read.reason !== undefined) facts.unreadableReason = read.reason;
    return facts;
  }

  const facts: TranscriptFacts = { promptCount: 0, toolCallCount: 0 };
  let firstMs: number | undefined;
  let lastMs: number | undefined;

  for (const event of read.events) {
    if (isUserPrompt(event)) facts.promptCount = (facts.promptCount ?? 0) + 1;
    else if (isToolCall(event)) facts.toolCallCount = (facts.toolCallCount ?? 0) + 1;

    // Bounds come from the earliest and latest valid timestamps, not the first and last in
    // order: a resumed session can carry an earlier timestamp later in the file.
    const ms = parseTimestamp(event.timestamp);
    if (ms === undefined) continue;
    if (firstMs === undefined || ms < firstMs) {
      firstMs = ms;
      facts.firstTimestamp = event.timestamp;
    }
    if (lastMs === undefined || ms > lastMs) {
      lastMs = ms;
      facts.lastTimestamp = event.timestamp;
    }
  }
  return facts;
}

/** A transcript that cannot be read is noted on stderr and listed with unknown counts. */
async function parseOrNote(
  transcriptPath: string,
): Promise<{ events?: NormalizedEvent[]; reason?: string }> {
  try {
    const { events } = await parseTranscript(transcriptPath, { source: 'main' });
    return { events };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`ccsession: could not read ${transcriptPath}: ${reason}\n`);
    return { reason };
  }
}

/**
 * Times come from the transcript when it recorded any. When it did not, the file's own
 * modification time stands in for the end of the session and `timestampSource` says so.
 */
/** Last activity a summary reports: the transcript's own end time, else the file's mtime. */
function lastActivityMs(summary: SessionSummary): number {
  const ended = parseTimestamp(summary.endedAt);
  if (ended !== undefined) return ended;
  const modified = summary.descriptor.modifiedAt.getTime();
  return Number.isNaN(modified) ? 0 : modified;
}

function summarize(descriptor: SessionDescriptor, facts: TranscriptFacts): SessionSummary {
  const summary: SessionSummary = { descriptor, timestampSource: 'unknown' };
  if (facts.promptCount !== undefined) summary.promptCount = facts.promptCount;
  if (facts.toolCallCount !== undefined) summary.toolCallCount = facts.toolCallCount;
  if (facts.unreadableReason !== undefined) summary.unreadableReason = facts.unreadableReason;

  if (facts.firstTimestamp !== undefined) {
    summary.startedAt = facts.firstTimestamp;
    summary.timestampSource = 'transcript';
  }

  if (facts.lastTimestamp !== undefined) {
    summary.endedAt = facts.lastTimestamp;
  } else {
    const modifiedAt = isoFromDate(descriptor.modifiedAt);
    if (modifiedAt !== undefined) {
      summary.endedAt = modifiedAt;
      summary.timestampSource = 'filesystem';
    }
  }

  const duration = durationSecondsBetween(summary.startedAt, summary.endedAt);
  if (duration !== undefined) summary.durationSeconds = duration;
  return summary;
}

function nothingFoundMessage(search: FindSessionsOptions): string {
  const searched = projectsRoot(search.claudeHome);
  return search.project === undefined
    ? `No sessions found under ${searched}.`
    : `No sessions found under ${searched} for project "${search.project}".`;
}

function isoFromDate(date: Date | undefined): string | undefined {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}

function positiveInteger(value: string): number {
  const text = value.trim();
  if (!/^\d+$/.test(text)) throw new InvalidArgumentError('Expected a positive integer.');
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new InvalidArgumentError('Expected a positive integer.');
  }
  return parsed;
}

function writeOut(text: string): void {
  process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}
