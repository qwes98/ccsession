/**
 * `ccsession report <session>` — renders one session as Markdown.
 *
 * Output goes to stdout unless `--output` names a file, in which case the file is written and
 * stdout carries only the confirmation line.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { Command } from 'commander';

import { analyzeSession } from '../../analysis/analyze-session.js';
import { resolveSessionArgument } from '../../discovery/find-sessions.js';
import type { FindSessionsOptions } from '../../discovery/find-sessions.js';
import type { SessionAnalysis } from '../../domain/session.js';
import { renderMarkdown } from '../../report/markdown.js';
import { redactAnalysis } from '../../report/redact.js';
import type { RedactOptions } from '../../report/redact.js';

interface ReportOptions {
  output?: string;
  json?: boolean;
  claudeHome?: string;
  /** `--no-subagents` sets this to false; it is true otherwise. */
  subagents?: boolean;
  redactPaths?: boolean;
}

export function registerReportCommand(program: Command): void {
  program
    .command('report')
    .description('Render a Markdown report of one session.')
    .argument('<session>', 'session id, session id prefix, or path to a .jsonl transcript')
    .option('--output <file>', 'write the report to this file instead of stdout')
    .option('--json', 'produce the analysis as JSON instead of Markdown')
    .option(
      '--claude-home <path>',
      'Claude Code home directory to search (default: $CLAUDE_CONFIG_DIR, else ~/.claude)',
    )
    .option('--no-subagents', 'read only the main transcript, not subagent transcripts')
    .option('--redact-paths', 'replace filesystem paths in the output with placeholders')
    .action(async (session: string, options: ReportOptions) => {
      await runReport(session, options);
    });
}

async function runReport(session: string, options: ReportOptions): Promise<void> {
  const descriptor = await resolveSessionArgument(session, searchOptions(options));
  const analysis = await analyzeSession(descriptor, {
    includeSubagents: options.subagents !== false,
  });
  const prepared = options.redactPaths === true ? redact(analysis) : analysis;
  const document = endWithNewline(
    options.json === true ? JSON.stringify(prepared, null, 2) : renderMarkdown(prepared),
  );

  if (options.output === undefined) {
    process.stdout.write(document);
    return;
  }
  process.stdout.write(`${writeDocument(options.output, document)}\n`);
}

/** Writes the document, creating the parent directories, and reports what landed on disk. */
function writeDocument(output: string, document: string): string {
  const target = path.resolve(output);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, document, 'utf8');
  return `Wrote ${target} (${Buffer.byteLength(document, 'utf8')} bytes)`;
}

function searchOptions(options: ReportOptions): FindSessionsOptions {
  return options.claudeHome === undefined ? {} : { claudeHome: options.claudeHome };
}

/** Redacting the analysis itself keeps Markdown and JSON output showing the same paths. */
function redact(analysis: SessionAnalysis): SessionAnalysis {
  const options: RedactOptions = { redactPaths: true };
  const projectDirectory = analysis.metadata.projectDirectory;
  if (projectDirectory !== undefined) options.projectDirectory = projectDirectory;
  return redactAnalysis(analysis, options);
}

function endWithNewline(text: string): string {
  return text.endsWith('\n') ? text : `${text}\n`;
}
