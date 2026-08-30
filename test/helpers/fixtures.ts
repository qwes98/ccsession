/** Shared helpers for tests. All fixtures are synthetic; see test/fixtures/README.md. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzeEvents, analyzeSession } from '../../src/analysis/analyze-session.js';
import type { SessionDescriptor } from '../../src/discovery/types.js';
import type { SessionAnalysis } from '../../src/domain/session.js';
import { parseTranscript } from '../../src/parser/claude-parser.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Absolute path of a file under `test/fixtures`. */
export function fixturePath(...segments: string[]): string {
  return path.join(here, '..', 'fixtures', ...segments);
}

/** A descriptor pointing at a fixture transcript, with fixed metadata so tests stay stable. */
export function fixtureDescriptor(name: string): SessionDescriptor {
  const transcriptPath = fixturePath(name);
  return {
    sessionId: name.replace(/\.jsonl$/, ''),
    transcriptPath,
    projectDirectory: '/home/dev/demo-app',
    projectDirectoryDetection: 'observed-cwd',
    modifiedAt: new Date('2026-01-01T00:00:00.000Z'),
    sizeBytes: 0,
  };
}

/** Parse and analyse a fixture, including any subagent transcripts filed beside it. */
export function analyzeFixture(name: string): Promise<SessionAnalysis> {
  return analyzeSession(fixtureDescriptor(name));
}

/** Analyse a fixture's main transcript only, ignoring subagent transcripts. */
export async function analyzeFixtureMainOnly(name: string): Promise<SessionAnalysis> {
  const descriptor = fixtureDescriptor(name);
  const parsed = await parseTranscript(descriptor.transcriptPath, { source: 'main' });
  return analyzeEvents({
    descriptor,
    mainEvents: parsed.events,
    subagentBundles: [],
    warnings: [],
  });
}

/** Run a callback with a fresh temporary directory that is always cleaned up. */
export async function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), 'ccsession-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Vocabulary this project must never emit.
 *
 * ccsession reports what happened and does not assess it, so report output is asserted against
 * this list. Matching is case-insensitive and word-bounded.
 */
export const BANNED_VOCABULARY = [
  'efficient',
  'inefficient',
  'good practice',
  'bad practice',
  'best practice',
  'properly',
  'improperly',
  'correctly',
  'incorrectly',
  'should have',
  'unnecessary',
  'appropriate',
  'inappropriate',
  'score',
  'grade',
  'rating',
  'recommend',
  'recommendation',
  'suggestion',
  'well done',
  'poorly',
  'dependency on claude',
  'over-reliance',
];

/** Banned words present in `text`, for a readable assertion failure. */
export function findBannedVocabulary(text: string): string[] {
  const lower = text.toLowerCase();
  return BANNED_VOCABULARY.filter((word) => {
    const pattern = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    return pattern.test(lower);
  });
}
