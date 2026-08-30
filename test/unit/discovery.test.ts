/**
 * Unit tests for `src/discovery/claude-home.ts`, `find-projects.ts` and `find-sessions.ts`.
 *
 * Every test that touches the filesystem builds its own temporary `.claude` tree with
 * `withTempDir` and points the explicit `claudeHome` argument (or `CLAUDE_CONFIG_DIR`) at it,
 * so nothing here reads the machine's real `~/.claude`. Transcript content is written inline
 * rather than taken from a fixture, so file names, session ids and mtimes can be chosen per
 * test. Adds no fixture.
 */
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CLAUDE_HOME_ENV_VAR,
  projectsRoot,
  resolveClaudeHome,
} from '../../src/discovery/claude-home.js';
import { findProjectBuckets } from '../../src/discovery/find-projects.js';
import {
  findSessions,
  probeTranscript,
  resolveSessionArgument,
} from '../../src/discovery/find-sessions.js';
import { withTempDir } from '../helpers/fixtures.js';

// ---------------------------------------------------------------------------
// Temporary tree builders
// ---------------------------------------------------------------------------

const DEMO_BUCKET = '-home-dev-demo-app';
const DEMO_DIRECTORY = '/home/dev/demo-app';
const OTHER_BUCKET = '-home-dev-other-app';
const OTHER_DIRECTORY = '/home/dev/other-app';

/** Two lines wearing the Claude Code envelope: enough for the head probe to recognise them. */
function transcriptText(sessionId: string, cwd: string): string {
  const lines = [
    {
      parentUuid: null,
      isSidechain: false,
      type: 'user',
      message: { role: 'user', content: 'Where is the session cache invalidated?' },
      origin: { kind: 'human' },
      uuid: `${sessionId}-01`,
      timestamp: '2026-08-30T12:00:00.000Z',
      cwd,
      sessionId,
      version: '2.1.240',
      gitBranch: 'main',
    },
    {
      parentUuid: `${sessionId}-01`,
      isSidechain: false,
      type: 'assistant',
      message: {
        model: 'claude-sonnet-4-6',
        role: 'assistant',
        content: [{ type: 'text', text: 'Reading the cache module.' }],
      },
      uuid: `${sessionId}-02`,
      timestamp: '2026-08-30T12:00:01.000Z',
      cwd,
      sessionId,
      version: '2.1.240',
      gitBranch: 'main',
    },
  ];
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}

interface SessionSpec {
  bucket?: string;
  fileName?: string;
  sessionId: string;
  cwd?: string;
  /** Modification time, so newest-first ordering is asserted against chosen values. */
  modifiedAt: string;
}

function writeSession(claudeHome: string, spec: SessionSpec): string {
  const bucket = spec.bucket ?? DEMO_BUCKET;
  const directory = path.join(claudeHome, 'projects', bucket);
  mkdirSync(directory, { recursive: true });

  const filePath = path.join(directory, spec.fileName ?? `${spec.sessionId}.jsonl`);
  writeFileSync(filePath, transcriptText(spec.sessionId, spec.cwd ?? DEMO_DIRECTORY));

  const when = new Date(spec.modifiedAt);
  utimesSync(filePath, when, when);
  return filePath;
}

/** A transcript whose lines state no `cwd`, leaving only the bucket name to go on. */
function writeCwdlessSession(claudeHome: string, bucket: string, sessionId: string): string {
  const directory = path.join(claudeHome, 'projects', bucket);
  mkdirSync(directory, { recursive: true });
  const filePath = path.join(directory, `${sessionId}.jsonl`);
  const line = {
    parentUuid: null,
    type: 'user',
    message: { role: 'user', content: 'Hello' },
    origin: { kind: 'human' },
    uuid: `${sessionId}-01`,
    timestamp: '2026-08-30T12:00:00.000Z',
    sessionId,
  };
  writeFileSync(filePath, `${JSON.stringify(line)}\n`);
  return filePath;
}

/** A `.jsonl` file in a bucket whose contents are not a Claude Code transcript. */
function writeForeignJsonl(claudeHome: string, bucket: string, fileName: string): string {
  const directory = path.join(claudeHome, 'projects', bucket);
  mkdirSync(directory, { recursive: true });
  const filePath = path.join(directory, fileName);
  writeFileSync(filePath, '{"a":1}\n{"b":2}\n');
  return filePath;
}

/** A subagent transcript filed under `<bucket>/<session-id>/subagents/`. */
function writeSubagentTranscript(
  claudeHome: string,
  bucket: string,
  sessionId: string,
  agentFileName: string,
): string {
  const directory = path.join(claudeHome, 'projects', bucket, sessionId, 'subagents');
  mkdirSync(directory, { recursive: true });
  const filePath = path.join(directory, agentFileName);
  writeFileSync(filePath, transcriptText(sessionId, DEMO_DIRECTORY));
  return filePath;
}

// ---------------------------------------------------------------------------
// Claude home resolution
// ---------------------------------------------------------------------------

describe('resolveClaudeHome', () => {
  const original = process.env[CLAUDE_HOME_ENV_VAR];

  beforeEach(() => {
    delete process.env[CLAUDE_HOME_ENV_VAR];
  });

  afterEach(() => {
    if (original === undefined) delete process.env[CLAUDE_HOME_ENV_VAR];
    else process.env[CLAUDE_HOME_ENV_VAR] = original;
  });

  it('prefers the explicit argument over the environment variable', () => {
    process.env[CLAUDE_HOME_ENV_VAR] = '/from/env';
    expect(resolveClaudeHome('/from/argument')).toBe('/from/argument');
  });

  it('uses the environment variable when no argument is given', () => {
    process.env[CLAUDE_HOME_ENV_VAR] = '/from/env';
    expect(resolveClaudeHome()).toBe('/from/env');
  });

  it('falls back to ~/.claude when neither is set', () => {
    expect(resolveClaudeHome()).toBe(path.join(homedir(), '.claude'));
  });

  it('treats a blank argument as unset and falls through', () => {
    process.env[CLAUDE_HOME_ENV_VAR] = '/from/env';
    expect(resolveClaudeHome('   ')).toBe('/from/env');

    delete process.env[CLAUDE_HOME_ENV_VAR];
    expect(resolveClaudeHome('')).toBe(path.join(homedir(), '.claude'));
  });

  it('expands a leading ~ that no shell expanded', () => {
    expect(resolveClaudeHome('~')).toBe(homedir());
    expect(resolveClaudeHome('~/elsewhere/.claude')).toBe(
      path.join(homedir(), 'elsewhere/.claude'),
    );
  });

  it('places the projects root under the resolved home', () => {
    expect(projectsRoot('/from/argument')).toBe(path.join('/from/argument', 'projects'));
  });
});

// ---------------------------------------------------------------------------
// Project buckets
// ---------------------------------------------------------------------------

describe('findProjectBuckets', () => {
  it('lists each bucket sorted by name with its decoded directory', async () => {
    await withTempDir(async (dir) => {
      writeSession(dir, { bucket: OTHER_BUCKET, sessionId: 'sess-b', modifiedAt: '2026-01-01' });
      writeSession(dir, { bucket: DEMO_BUCKET, sessionId: 'sess-a', modifiedAt: '2026-01-01' });

      const buckets = findProjectBuckets(dir);
      expect(buckets.map((bucket) => bucket.bucket)).toEqual([DEMO_BUCKET, OTHER_BUCKET]);
      expect(buckets[0]?.path).toBe(path.join(dir, 'projects', DEMO_BUCKET));
      // The encoding does not escape a literal `-`, so decoding a bucket cannot recover
      // `/home/dev/demo-app`; the result is a candidate, which is why a transcript `cwd` wins.
      expect(buckets[0]?.decodedProjectDirectory).toBe('/home/dev/demo/app');
    });
  });

  it('returns nothing when the projects root does not exist', async () => {
    await withTempDir((dir) => {
      expect(findProjectBuckets(path.join(dir, 'missing'))).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------
// Probing
// ---------------------------------------------------------------------------

describe('probeTranscript', () => {
  it('lifts the envelope off the head of a transcript', async () => {
    await withTempDir(async (dir) => {
      const filePath = writeSession(dir, {
        sessionId: 'sess-probe-0001',
        modifiedAt: '2026-01-01',
      });

      expect(await probeTranscript(filePath)).toEqual({
        looksLikeTranscript: true,
        sessionId: 'sess-probe-0001',
        cwd: DEMO_DIRECTORY,
        claudeVersion: '2.1.240',
        gitBranch: 'main',
        firstTimestamp: '2026-08-30T12:00:00.000Z',
      });
    });
  });

  it('rejects well-formed JSONL that is not a transcript, and never throws on a missing file', async () => {
    await withTempDir(async (dir) => {
      const foreign = writeForeignJsonl(dir, DEMO_BUCKET, 'notes.jsonl');
      expect((await probeTranscript(foreign)).looksLikeTranscript).toBe(false);
      expect(await probeTranscript(path.join(dir, 'absent.jsonl'))).toEqual({
        looksLikeTranscript: false,
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Session discovery
// ---------------------------------------------------------------------------

describe('findSessions', () => {
  const original = process.env[CLAUDE_HOME_ENV_VAR];

  beforeEach(() => {
    delete process.env[CLAUDE_HOME_ENV_VAR];
  });

  afterEach(() => {
    if (original === undefined) delete process.env[CLAUDE_HOME_ENV_VAR];
    else process.env[CLAUDE_HOME_ENV_VAR] = original;
  });

  it('describes every transcript it finds across buckets', async () => {
    await withTempDir(async (dir) => {
      const demo = writeSession(dir, {
        sessionId: 'sess-demo-0001',
        modifiedAt: '2026-02-02T00:00:00.000Z',
      });
      writeSession(dir, {
        bucket: OTHER_BUCKET,
        sessionId: 'sess-other-0001',
        cwd: OTHER_DIRECTORY,
        modifiedAt: '2026-01-01T00:00:00.000Z',
      });

      const sessions = await findSessions({ claudeHome: dir });

      expect(sessions.map((session) => session.sessionId)).toEqual([
        'sess-demo-0001',
        'sess-other-0001',
      ]);
      const first = sessions[0];
      expect(first?.transcriptPath).toBe(demo);
      expect(first?.projectBucket).toBe(DEMO_BUCKET);
      expect(first?.projectDirectory).toBe(DEMO_DIRECTORY);
      // The directory came out of the transcript, not out of the lossy bucket name.
      expect(first?.projectDirectoryDetection).toBe('observed-cwd');
      expect(first?.sizeBytes).toBeGreaterThan(0);
      expect(first?.modifiedAt.toISOString()).toBe('2026-02-02T00:00:00.000Z');
      expect(first?.subagentDirectory).toBeUndefined();
    });
  });

  it('marks a bucket-derived project directory as such', async () => {
    await withTempDir(async (dir) => {
      writeCwdlessSession(dir, DEMO_BUCKET, 'sess-nocwd-0001');

      const sessions = await findSessions({ claudeHome: dir });
      expect(sessions).toHaveLength(1);
      expect(sessions[0]?.projectDirectory).toBe('/home/dev/demo/app');
      expect(sessions[0]?.projectDirectoryDetection).toBe('bucket-name');
    });
  });

  it('skips .jsonl files in a bucket that are not transcripts', async () => {
    await withTempDir(async (dir) => {
      writeSession(dir, { sessionId: 'sess-real-0001', modifiedAt: '2026-01-01T00:00:00.000Z' });
      writeForeignJsonl(dir, DEMO_BUCKET, 'shopping-list.jsonl');
      writeFileSync(path.join(dir, 'projects', DEMO_BUCKET, 'notes.txt'), 'not jsonl at all');

      const sessions = await findSessions({ claudeHome: dir });
      expect(sessions.map((session) => session.sessionId)).toEqual(['sess-real-0001']);
    });
  });

  it('skips subagent transcripts, which belong to the session that spawned them', async () => {
    await withTempDir(async (dir) => {
      writeSession(dir, { sessionId: 'sess-parent-0001', modifiedAt: '2026-01-01T00:00:00.000Z' });
      const child = writeSubagentTranscript(
        dir,
        DEMO_BUCKET,
        'sess-parent-0001',
        'agent-explore-1.jsonl',
      );

      const sessions = await findSessions({ claudeHome: dir });

      expect(sessions).toHaveLength(1);
      expect(sessions.map((session) => session.transcriptPath)).not.toContain(child);
      // The parent still records where its subagent transcripts live.
      expect(sessions[0]?.subagentDirectory).toBe(path.dirname(child));
    });
  });

  it('orders newest first, breaking ties by transcript path', async () => {
    await withTempDir(async (dir) => {
      writeSession(dir, { sessionId: 'sess-old-0001', modifiedAt: '2026-01-01T00:00:00.000Z' });
      writeSession(dir, { sessionId: 'sess-new-0001', modifiedAt: '2026-03-03T00:00:00.000Z' });
      writeSession(dir, { sessionId: 'sess-mid-0001', modifiedAt: '2026-02-02T00:00:00.000Z' });
      writeSession(dir, {
        sessionId: 'sess-tie-b-0001',
        modifiedAt: '2026-03-03T00:00:00.000Z',
      });
      writeSession(dir, {
        sessionId: 'sess-tie-a-0001',
        modifiedAt: '2026-03-03T00:00:00.000Z',
      });

      const sessions = await findSessions({ claudeHome: dir });
      expect(sessions.map((session) => session.sessionId)).toEqual([
        'sess-new-0001',
        'sess-tie-a-0001',
        'sess-tie-b-0001',
        'sess-mid-0001',
        'sess-old-0001',
      ]);
    });
  });

  it('applies the limit after sorting, so it keeps the newest', async () => {
    await withTempDir(async (dir) => {
      writeSession(dir, { sessionId: 'sess-old-0001', modifiedAt: '2026-01-01T00:00:00.000Z' });
      writeSession(dir, { sessionId: 'sess-new-0001', modifiedAt: '2026-03-03T00:00:00.000Z' });
      writeSession(dir, { sessionId: 'sess-mid-0001', modifiedAt: '2026-02-02T00:00:00.000Z' });

      expect(
        (await findSessions({ claudeHome: dir, limit: 2 })).map((session) => session.sessionId),
      ).toEqual(['sess-new-0001', 'sess-mid-0001']);
      expect(await findSessions({ claudeHome: dir, limit: 0 })).toEqual([]);
      // A limit that states no bound leaves the list alone.
      expect(await findSessions({ claudeHome: dir, limit: -1 })).toHaveLength(3);
    });
  });

  it('reads CLAUDE_CONFIG_DIR when no claudeHome argument is given', async () => {
    await withTempDir(async (dir) => {
      writeSession(dir, { sessionId: 'sess-env-0001', modifiedAt: '2026-01-01T00:00:00.000Z' });
      process.env[CLAUDE_HOME_ENV_VAR] = dir;

      const sessions = await findSessions();
      expect(sessions.map((session) => session.sessionId)).toEqual(['sess-env-0001']);
    });
  });

  it('filters to one project by directory or by bucket name', async () => {
    await withTempDir(async (dir) => {
      writeSession(dir, { sessionId: 'sess-demo-0001', modifiedAt: '2026-01-01T00:00:00.000Z' });
      writeSession(dir, {
        bucket: OTHER_BUCKET,
        sessionId: 'sess-other-0001',
        cwd: OTHER_DIRECTORY,
        modifiedAt: '2026-01-01T00:00:00.000Z',
      });

      const byDirectory = await findSessions({ claudeHome: dir, project: DEMO_DIRECTORY });
      expect(byDirectory.map((session) => session.sessionId)).toEqual(['sess-demo-0001']);

      const byBucket = await findSessions({ claudeHome: dir, project: OTHER_BUCKET });
      expect(byBucket.map((session) => session.sessionId)).toEqual(['sess-other-0001']);

      expect(await findSessions({ claudeHome: dir, project: '/nowhere' })).toEqual([]);
    });
  });

  it('returns nothing when the projects root is missing', async () => {
    await withTempDir(async (dir) => {
      expect(await findSessions({ claudeHome: path.join(dir, 'empty') })).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------
// Resolving a user-supplied session argument
// ---------------------------------------------------------------------------

describe('resolveSessionArgument', () => {
  const original = process.env[CLAUDE_HOME_ENV_VAR];

  beforeEach(() => {
    delete process.env[CLAUDE_HOME_ENV_VAR];
  });

  afterEach(() => {
    if (original === undefined) delete process.env[CLAUDE_HOME_ENV_VAR];
    else process.env[CLAUDE_HOME_ENV_VAR] = original;
  });

  it('resolves an exact session id', async () => {
    await withTempDir(async (dir) => {
      const filePath = writeSession(dir, {
        sessionId: 'sess-alpha-0001',
        modifiedAt: '2026-01-01T00:00:00.000Z',
      });
      writeSession(dir, { sessionId: 'sess-beta-0002', modifiedAt: '2026-01-02T00:00:00.000Z' });

      const descriptor = await resolveSessionArgument('sess-alpha-0001', { claudeHome: dir });
      expect(descriptor.sessionId).toBe('sess-alpha-0001');
      expect(descriptor.transcriptPath).toBe(filePath);
    });
  });

  it('resolves a prefix that matches exactly one session id', async () => {
    await withTempDir(async (dir) => {
      writeSession(dir, { sessionId: 'sess-alpha-0001', modifiedAt: '2026-01-01T00:00:00.000Z' });
      writeSession(dir, { sessionId: 'sess-beta-0002', modifiedAt: '2026-01-02T00:00:00.000Z' });

      const descriptor = await resolveSessionArgument('sess-alpha', { claudeHome: dir });
      expect(descriptor.sessionId).toBe('sess-alpha-0001');
    });
  });

  it('searches every session, not just the newest page, when a limit was requested', async () => {
    await withTempDir(async (dir) => {
      writeSession(dir, { sessionId: 'sess-alpha-0001', modifiedAt: '2026-01-01T00:00:00.000Z' });
      writeSession(dir, { sessionId: 'sess-beta-0002', modifiedAt: '2026-03-03T00:00:00.000Z' });

      const descriptor = await resolveSessionArgument('sess-alpha-0001', {
        claudeHome: dir,
        limit: 1,
      });
      expect(descriptor.sessionId).toBe('sess-alpha-0001');
    });
  });

  it('resolves a filesystem path, including one outside the projects root', async () => {
    await withTempDir(async (dir) => {
      const filePath = path.join(dir, 'exported-session.jsonl');
      writeFileSync(filePath, transcriptText('sess-exported-0001', DEMO_DIRECTORY));

      const descriptor = await resolveSessionArgument(filePath, { claudeHome: dir });
      expect(descriptor.transcriptPath).toBe(filePath);
      // A path is taken at face value, so the id is the file stem rather than the recorded id.
      expect(descriptor.sessionId).toBe('exported-session');
      expect(descriptor.projectDirectory).toBe(DEMO_DIRECTORY);
      expect(descriptor.projectDirectoryDetection).toBe('observed-cwd');
    });
  });

  it('throws for an id nothing matches, naming what was searched', async () => {
    await withTempDir(async (dir) => {
      writeSession(dir, { sessionId: 'sess-alpha-0001', modifiedAt: '2026-01-01T00:00:00.000Z' });

      await expect(
        resolveSessionArgument('sess-missing-9999', { claudeHome: dir }),
      ).rejects.toThrow(/No session matched/);
      await expect(
        resolveSessionArgument('sess-missing-9999', { claudeHome: dir }),
      ).rejects.toThrow(path.join(dir, 'projects'));
    });
  });

  it('throws for a prefix shorter than the accepted minimum', async () => {
    await withTempDir(async (dir) => {
      writeSession(dir, { sessionId: 'sess-alpha-0001', modifiedAt: '2026-01-01T00:00:00.000Z' });

      await expect(resolveSessionArgument('ses', { claudeHome: dir })).rejects.toThrow(
        /at least 4 characters/,
      );
    });
  });

  it('throws for an ambiguous prefix and names the candidates', async () => {
    await withTempDir(async (dir) => {
      writeSession(dir, { sessionId: 'sess-alpha-0001', modifiedAt: '2026-01-01T00:00:00.000Z' });
      writeSession(dir, { sessionId: 'sess-alpha-0002', modifiedAt: '2026-01-02T00:00:00.000Z' });

      const error = await resolveSessionArgument('sess-alpha', { claudeHome: dir }).then(
        () => undefined,
        (thrown: unknown) => thrown as Error,
      );

      expect(error).toBeInstanceOf(Error);
      expect(error?.message).toContain('matches 2 sessions');
      expect(error?.message).toContain('sess-alpha-0001');
      expect(error?.message).toContain('sess-alpha-0002');
      expect(error?.message).toContain('Pass a longer session id');
    });
  });

  it('throws when nothing was passed at all', async () => {
    await withTempDir(async (dir) => {
      await expect(resolveSessionArgument('   ', { claudeHome: dir })).rejects.toThrow(
        /No session was given/,
      );
    });
  });
});
