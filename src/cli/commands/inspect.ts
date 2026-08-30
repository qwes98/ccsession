/**
 * `ccsession inspect <session>` — prints one session's reconstructed activity.
 *
 * `--json` prints the `SessionAnalysis` object and nothing else, so machine output never
 * carries raw transcript lines.
 */
import { InvalidArgumentError } from 'commander';
import type { Command } from 'commander';

import { analyzeSession } from '../../analysis/analyze-session.js';
import { resolveSessionArgument } from '../../discovery/find-sessions.js';
import type { FindSessionsOptions } from '../../discovery/find-sessions.js';
import type { SessionAnalysis } from '../../domain/session.js';
import { redactAnalysis } from '../../report/redact.js';
import type { RedactOptions } from '../../report/redact.js';
import { renderTerminal } from '../../report/terminal.js';
import type { TerminalOptions } from '../../report/terminal.js';

interface InspectOptions {
  json?: boolean;
  claudeHome?: string;
  /** `--no-subagents` sets this to false; it is true otherwise. */
  subagents?: boolean;
  timelineLimit?: number;
  redactPaths?: boolean;
  color?: boolean;
}

export function registerInspectCommand(program: Command): void {
  program
    .command('inspect')
    .description('Print the recorded activity of one session.')
    .argument('<session>', 'session id, session id prefix, or path to a .jsonl transcript')
    .option('--json', 'print the analysis as JSON instead of formatted text')
    .option(
      '--claude-home <path>',
      'Claude Code home directory to search (default: $CLAUDE_CONFIG_DIR, else ~/.claude)',
    )
    .option('--no-subagents', 'read only the main transcript, not subagent transcripts')
    .option('--timeline-limit <n>', 'maximum number of timeline entries to print', positiveInteger)
    .option('--redact-paths', 'replace filesystem paths in the output with placeholders')
    .option('--color', 'emit ANSI colour')
    .action(async (session: string, options: InspectOptions) => {
      await runInspect(session, options);
    });
}

async function runInspect(session: string, options: InspectOptions): Promise<void> {
  const descriptor = await resolveSessionArgument(session, searchOptions(options));
  const analysis = await analyzeSession(descriptor, {
    includeSubagents: options.subagents !== false,
  });
  const prepared = options.redactPaths === true ? redact(analysis) : analysis;

  if (options.json === true) {
    writeOut(JSON.stringify(prepared, null, 2));
    return;
  }
  writeOut(renderTerminal(prepared, terminalOptions(options)));
}

function searchOptions(options: InspectOptions): FindSessionsOptions {
  return options.claudeHome === undefined ? {} : { claudeHome: options.claudeHome };
}

/** Colour is opt-in so identical input produces identical bytes wherever output is sent. */
function terminalOptions(options: InspectOptions): TerminalOptions {
  const terminal: TerminalOptions = { color: options.color === true };
  if (options.timelineLimit !== undefined) terminal.timelineLimit = options.timelineLimit;
  return terminal;
}

/** Redacting the analysis itself keeps text and JSON output showing the same paths. */
function redact(analysis: SessionAnalysis): SessionAnalysis {
  const options: RedactOptions = { redactPaths: true };
  const projectDirectory = analysis.metadata.projectDirectory;
  if (projectDirectory !== undefined) options.projectDirectory = projectDirectory;
  return redactAnalysis(analysis, options);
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
