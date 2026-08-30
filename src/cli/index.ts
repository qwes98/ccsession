#!/usr/bin/env node
/**
 * Command-line entry point.
 *
 * Anything a command throws — an unresolvable session argument, an unreadable file — arrives
 * here and leaves as one line on stderr. Stacks are held back unless `CCSESSION_DEBUG` is set,
 * because the message is what a user of the CLI acts on.
 */
import { createRequire } from 'node:module';

import { Command } from 'commander';

import { registerInspectCommand } from './commands/inspect.js';
import { registerReportCommand } from './commands/report.js';
import { registerSessionsCommand } from './commands/sessions.js';

/** Reported when the package manifest cannot be read from an unexpected install layout. */
const FALLBACK_VERSION = '0.0.0';

/** Manifest locations relative to this module: bundled in `dist/cli/`, or run from `src/cli/`. */
const MANIFEST_CANDIDATES = ['../../package.json', '../package.json'];

const requireFromHere = createRequire(import.meta.url);

async function main(): Promise<void> {
  keepBrokenPipeQuiet(process.stdout);
  keepBrokenPipeQuiet(process.stderr);

  const program = new Command()
    .name('ccsession')
    .description('Reconstruct observable Claude Code session activity from local transcripts.')
    .version(readVersion(), '-v, --version', 'print the ccsession version')
    .showHelpAfterError();

  registerSessionsCommand(program);
  registerInspectCommand(program);
  registerReportCommand(program);

  await program.parseAsync(process.argv);
}

/** Reads the version the running build was published with. */
function readVersion(): string {
  for (const candidate of MANIFEST_CANDIDATES) {
    const version = versionFrom(candidate);
    if (version !== undefined) return version;
  }
  return FALLBACK_VERSION;
}

function versionFrom(manifestPath: string): string | undefined {
  try {
    const manifest: unknown = requireFromHere(manifestPath);
    if (typeof manifest === 'object' && manifest !== null) {
      const version = (manifest as { version?: unknown }).version;
      if (typeof version === 'string' && version.length > 0) return version;
    }
  } catch {
    // Not where this candidate expected it; the next candidate decides.
  }
  return undefined;
}

/**
 * `ccsession inspect … | head` closes stdout while output is still being written. Without a
 * listener Node turns that EPIPE into an uncaught exception; the reader going away is not
 * something to report.
 */
function keepBrokenPipeQuiet(stream: NodeJS.WriteStream): void {
  stream.on('error', (error: Error) => {
    if (isBrokenPipe(error)) {
      process.exit(0);
      return;
    }
    // Reporting a stream failure by writing to a stream is how a single error becomes a loop —
    // stderr's own handler must never write to stderr. Record the failure in the exit code and
    // stop; there is no channel left that is known to work.
    if (stream === process.stderr) {
      process.exitCode = 1;
      return;
    }
    reportFailure(error);
  });
}

/**
 * Prints the failure and marks the exit code.
 *
 * `process.exitCode` rather than `process.exit()` so anything already written to a pipe still
 * flushes before the process ends.
 */
function reportFailure(error: unknown): void {
  if (isBrokenPipe(error)) {
    process.exitCode = 0;
    return;
  }
  process.stderr.write(`ccsession: ${messageOf(error)}\n`);
  if (process.env.CCSESSION_DEBUG && error instanceof Error && error.stack !== undefined) {
    process.stderr.write(`${error.stack}\n`);
  }
  process.exitCode = 1;
}

function isBrokenPipe(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'EPIPE'
  );
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

await main().catch(reportFailure);
