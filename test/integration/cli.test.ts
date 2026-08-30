/**
 * Integration tests for the built CLI, exercised the way a user reaches it: `node
 * dist/cli/index.js …` in a child process.
 *
 * `beforeAll` builds the bundle with tsup when `dist/cli/index.js` is missing or older than the
 * newest file under `src/`, so the tests never run against a stale build and never rebuild for
 * nothing. Every spawn gets an isolated `CLAUDE_CONFIG_DIR` and, where discovery is involved, an
 * explicit `--claude-home`, so no test can reach the machine's real `~/.claude`.
 *
 * Discovery cases build their tree from the *content* of existing fixtures (read and copied,
 * never symlinked). Adds no fixture file.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

import { findBannedVocabulary, fixturePath, withTempDir } from '../helpers/fixtures.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, '..', '..');
const cliEntry = path.join(repoRoot, 'dist', 'cli', 'index.js');
const tsupBin = path.join(repoRoot, 'node_modules', '.bin', 'tsup');

/** Spawning a build plus several node processes; the default 20s timeout is not enough. */
const BUILD_TIMEOUT_MS = 180_000;
const SPAWN_TIMEOUT_MS = 60_000;

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

beforeAll(() => {
  if (!needsBuild()) return;
  execFileSync(tsupBin, ['--silent'], { cwd: repoRoot, stdio: 'inherit' });
  if (!existsSync(cliEntry)) throw new Error(`tsup did not produce ${cliEntry}`);
}, BUILD_TIMEOUT_MS);

function needsBuild(): boolean {
  if (!existsSync(cliEntry)) return true;
  return newestMtimeMs(path.join(repoRoot, 'src')) > statSync(cliEntry).mtimeMs;
}

function newestMtimeMs(directory: string): number {
  let newest = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    const mtime = entry.isDirectory() ? newestMtimeMs(entryPath) : statSync(entryPath).mtimeMs;
    if (mtime > newest) newest = mtime;
  }
  return newest;
}

// ---------------------------------------------------------------------------
// Spawning
// ---------------------------------------------------------------------------

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs the built CLI in a child process.
 *
 * `claudeHome` is exported as `CLAUDE_CONFIG_DIR` for every run, including the ones that do not
 * search, so a stray value in the ambient environment cannot reach the process under test.
 *
 * The CLI prefixes everything it writes to stderr with `ccsession:`, so the tests assert on that
 * prefix rather than on an empty stderr; an unrelated Node runtime warning then cannot fail them.
 */
function runCli(args: string[], claudeHome: string): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      cwd: repoRoot,
      env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => (stdout += chunk));
    child.stderr.on('data', (chunk: string) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

// ---------------------------------------------------------------------------
// Temporary Claude home
// ---------------------------------------------------------------------------

const BUCKET = '-home-dev-demo-app';
const SESSION_STEM = 'session-1';
const SESSION_ID = 'sess-agent-0001';

/** An empty but existing projects root: discovery finds nothing and says so. */
function emptyClaudeHome(dir: string): string {
  const claudeHome = path.join(dir, '.claude');
  mkdirSync(path.join(claudeHome, 'projects'), { recursive: true });
  return claudeHome;
}

/** One discoverable session plus the subagent transcript filed beside it. */
function populatedClaudeHome(dir: string): string {
  const claudeHome = emptyClaudeHome(dir);
  const bucket = path.join(claudeHome, 'projects', BUCKET);
  const subagents = path.join(bucket, SESSION_STEM, 'subagents');
  mkdirSync(subagents, { recursive: true });

  copyFixture(['agent-session.jsonl'], path.join(bucket, `${SESSION_STEM}.jsonl`));
  copyFixture(
    ['agent-session', 'subagents', 'agent-explore-1.jsonl'],
    path.join(subagents, 'agent-a.jsonl'),
  );
  return claudeHome;
}

function copyFixture(segments: string[], target: string): void {
  writeFileSync(target, readFileSync(fixturePath(...segments), 'utf8'), 'utf8');
}

const TOOL_SESSION = fixturePath('tool-session.jsonl');

/** Envelope fields that belong to raw transcript lines and must not surface in `--json`. */
const RAW_ENVELOPE_KEYS = [
  'parentUuid',
  'isSidechain',
  'uuid',
  'message',
  'toolUseResult',
  'requestId',
  'userType',
  'promptId',
];

// ---------------------------------------------------------------------------
// sessions
// ---------------------------------------------------------------------------

describe('ccsession sessions', () => {
  it(
    'lists a discovered session as JSON',
    async () => {
      await withTempDir(async (dir) => {
        const claudeHome = populatedClaudeHome(dir);
        const result = await runCli(
          ['sessions', '--json', '--claude-home', claudeHome],
          claudeHome,
        );

        expect(result.stderr).not.toContain('ccsession:');
        expect(result.code).toBe(0);

        const summaries: unknown = JSON.parse(result.stdout);
        expect(Array.isArray(summaries)).toBe(true);
        expect(summaries).toHaveLength(1);

        const [summary] = summaries as Array<Record<string, unknown>>;
        const descriptor = summary?.descriptor as Record<string, unknown>;
        expect(descriptor.sessionId).toBe(SESSION_ID);
        expect(descriptor.transcriptPath).toBe(
          path.join(claudeHome, 'projects', BUCKET, `${SESSION_STEM}.jsonl`),
        );
        expect(descriptor.projectDirectory).toBe('/home/dev/demo-app');
        expect(summary?.promptCount).toBe(1);
        expect(summary?.toolCallCount).toBe(2);
        expect(summary?.timestampSource).toBe('transcript');
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    'prints an empty JSON array when nothing is discoverable',
    async () => {
      await withTempDir(async (dir) => {
        const claudeHome = emptyClaudeHome(dir);
        const result = await runCli(
          ['sessions', '--json', '--claude-home', claudeHome],
          claudeHome,
        );

        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual([]);
      });
    },
    SPAWN_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------
// inspect
// ---------------------------------------------------------------------------

describe('ccsession inspect', () => {
  it(
    'emits a SessionAnalysis and no raw transcript envelope with --json',
    async () => {
      await withTempDir(async (dir) => {
        const claudeHome = emptyClaudeHome(dir);
        const result = await runCli(['inspect', TOOL_SESSION, '--json'], claudeHome);

        expect(result.stderr).not.toContain('ccsession:');
        expect(result.code).toBe(0);

        const analysis = JSON.parse(result.stdout) as Record<string, unknown>;
        expect(analysis.schemaVersion).toBe(1);
        expect(Object.keys(analysis)).toEqual([
          'schemaVersion',
          'metadata',
          'prompts',
          'assistantMessages',
          'toolOperations',
          'files',
          'commands',
          'skills',
          'agents',
          'mcp',
          'metrics',
          'promptMetrics',
          'derivedFacts',
          'timeline',
          'warnings',
          'provenance',
        ]);
        for (const key of RAW_ENVELOPE_KEYS) {
          expect(Object.keys(analysis)).not.toContain(key);
        }

        // Spot-check that the emitted object really is the analysis of this fixture.
        expect((analysis.metrics as Record<string, unknown>).testCommandCount).toBe(2);
        expect((analysis.metadata as Record<string, unknown>).sessionId).toBe('tool-session');
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    'prints the terminal report without ANSI escapes by default',
    async () => {
      await withTempDir(async (dir) => {
        const claudeHome = emptyClaudeHome(dir);
        const result = await runCli(['inspect', TOOL_SESSION], claudeHome);

        expect(result.code).toBe(0);
        // Built from a char code so this test file itself holds no control characters.
        expect(result.stdout.includes(String.fromCharCode(27))).toBe(false);
        expect(result.stdout).toContain('pnpm test');
        expect(findBannedVocabulary(result.stdout)).toEqual([]);
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    'exits 1 with a one-line message when the session argument matches nothing',
    async () => {
      await withTempDir(async (dir) => {
        const claudeHome = emptyClaudeHome(dir);
        const result = await runCli(
          ['inspect', 'sess-nothing-here', '--claude-home', claudeHome],
          claudeHome,
        );

        expect(result.code).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain('ccsession: No session matched');
      });
    },
    SPAWN_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

describe('ccsession report', () => {
  it(
    'writes the Markdown report to stdout',
    async () => {
      await withTempDir(async (dir) => {
        const claudeHome = emptyClaudeHome(dir);
        const result = await runCli(['report', TOOL_SESSION], claudeHome);

        expect(result.stderr).not.toContain('ccsession:');
        expect(result.code).toBe(0);
        expect(result.stdout.startsWith('# Claude Code Session\n')).toBe(true);
        expect(result.stdout.endsWith('\n')).toBe(true);
        expect(result.stdout.match(/^## .+$/gm)).toEqual([
          '## Session Metadata',
          '## User Prompts',
          '## Assistant Messages',
          '## Activity Timeline',
          '## Files Read',
          '## Files Searched',
          '## Files Modified',
          '## Files Created',
          '## Shell Commands',
          '## Skills',
          '## Agents',
          '## MCP Activity',
          '## Derived Facts',
          '## Parser Warnings',
        ]);
        expect(findBannedVocabulary(result.stdout)).toEqual([]);
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    'writes the report to --output, creating the parent directory',
    async () => {
      await withTempDir(async (dir) => {
        const claudeHome = emptyClaudeHome(dir);
        const target = path.join(dir, 'out', 'nested', 'report.md');

        const toStdout = await runCli(['report', TOOL_SESSION], claudeHome);
        const toFile = await runCli(['report', TOOL_SESSION, '--output', target], claudeHome);

        expect(toFile.code).toBe(0);
        expect(toFile.stdout).toBe(
          `Wrote ${target} (${Buffer.byteLength(toStdout.stdout, 'utf8')} bytes)\n`,
        );
        expect(existsSync(target)).toBe(true);

        // Two separate processes rendering the same transcript produce the same bytes.
        expect(readFileSync(target, 'utf8')).toBe(toStdout.stdout);
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    'resolves a discovered session by id prefix and reports its subagent',
    async () => {
      await withTempDir(async (dir) => {
        const claudeHome = populatedClaudeHome(dir);
        const result = await runCli(
          ['report', 'sess-agent', '--claude-home', claudeHome],
          claudeHome,
        );

        expect(result.stderr).not.toContain('ccsession:');
        expect(result.code).toBe(0);
        expect(result.stdout).toContain('### Agent 1 — Explore');
        expect(result.stdout).toContain(path.join(claudeHome, 'projects', BUCKET, SESSION_STEM));
        expect(result.stdout).toContain('| Subagent transcripts | 1 |');
      });
    },
    SPAWN_TIMEOUT_MS,
  );
});
