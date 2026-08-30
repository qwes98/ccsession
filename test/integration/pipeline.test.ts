/**
 * End-to-end integration: discovery -> resolution -> analysis -> Markdown.
 *
 * Every test builds its own temporary `.claude` tree with `withTempDir` and points the explicit
 * `claudeHome` argument at it, so the machine's real `~/.claude` is never read and nothing here
 * depends on the environment. The tree's transcripts are written from the *content* of existing
 * fixtures (read and copied, never symlinked), so the temporary layout is self-contained:
 *
 *   <tmp>/.claude/projects/-home-dev-demo-app/session-1.jsonl                     (agent-session)
 *   <tmp>/.claude/projects/-home-dev-demo-app/session-1/subagents/agent-a.jsonl   (its subagent)
 *
 * The subagent's `.meta.json` sidecar is deliberately *not* copied, so the invocation and the
 * child transcript can only be tied together by the agent id the transcript itself states.
 *
 * Adds no fixture file.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { analyzeSession } from '../../src/analysis/analyze-session.js';
import { findSessions, resolveSessionArgument } from '../../src/discovery/find-sessions.js';
import type { SessionDescriptor } from '../../src/discovery/types.js';
import type { SessionAnalysis } from '../../src/domain/session.js';
import { renderMarkdown } from '../../src/report/markdown.js';
import { findBannedVocabulary, fixturePath, withTempDir } from '../helpers/fixtures.js';

// ---------------------------------------------------------------------------
// Temporary tree
// ---------------------------------------------------------------------------

const BUCKET = '-home-dev-demo-app';
const SESSION_STEM = 'session-1';
const SUBAGENT_FILE = 'agent-a.jsonl';

/** Session id stated inside `agent-session.jsonl`; discovery lifts it from the head lines. */
const SESSION_ID = 'sess-agent-0001';

/** `cwd` stated on every line of the fixture. */
const PROJECT_DIRECTORY = '/home/dev/demo-app';

interface Tree {
  claudeHome: string;
  transcriptPath: string;
  subagentPath: string;
}

function buildTree(dir: string): Tree {
  const claudeHome = path.join(dir, '.claude');
  const bucket = path.join(claudeHome, 'projects', BUCKET);
  const subagentDirectory = path.join(bucket, SESSION_STEM, 'subagents');
  mkdirSync(subagentDirectory, { recursive: true });

  const transcriptPath = path.join(bucket, `${SESSION_STEM}.jsonl`);
  const subagentPath = path.join(subagentDirectory, SUBAGENT_FILE);

  copyFixture('agent-session.jsonl', transcriptPath);
  copyFixture(path.join('agent-session', 'subagents', 'agent-explore-1.jsonl'), subagentPath);

  return { claudeHome, transcriptPath, subagentPath };
}

/** Copies fixture bytes into the temporary tree; a link would leave the tree dependent on it. */
function copyFixture(relative: string, target: string): void {
  writeFileSync(target, readFileSync(fixturePath(...relative.split(path.sep)), 'utf8'), 'utf8');
}

/** Runs the whole pipeline for the one session the tree contains. */
async function analyzeOnlySession(tree: Tree): Promise<{
  descriptor: SessionDescriptor;
  analysis: SessionAnalysis;
}> {
  const descriptor = await resolveSessionArgument(SESSION_ID, { claudeHome: tree.claudeHome });
  return { descriptor, analysis: await analyzeSession(descriptor) };
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

describe('discovery over a temporary .claude tree', () => {
  it('finds the bucket transcript and skips the subagent transcript beside it', async () => {
    await withTempDir(async (dir) => {
      const tree = buildTree(dir);
      const sessions = await findSessions({ claudeHome: tree.claudeHome });

      expect(sessions.map((session) => session.transcriptPath)).toEqual([tree.transcriptPath]);

      const [session] = sessions;
      expect(session?.sessionId).toBe(SESSION_ID);
      expect(session?.projectBucket).toBe(BUCKET);
      expect(session?.projectDirectory).toBe(PROJECT_DIRECTORY);
      expect(session?.projectDirectoryDetection).toBe('observed-cwd');
      expect(session?.subagentDirectory).toBe(path.dirname(tree.subagentPath));
      expect(session?.sizeBytes).toBeGreaterThan(0);
    });
  });

  it('resolves the same transcript from a full id, an id prefix and a path', async () => {
    await withTempDir(async (dir) => {
      const tree = buildTree(dir);
      const options = { claudeHome: tree.claudeHome };

      const byId = await resolveSessionArgument(SESSION_ID, options);
      const byPrefix = await resolveSessionArgument('sess-agent', options);
      const byPath = await resolveSessionArgument(tree.transcriptPath, options);

      expect(byId.transcriptPath).toBe(tree.transcriptPath);
      expect(byPrefix.transcriptPath).toBe(tree.transcriptPath);
      expect(byPath.transcriptPath).toBe(tree.transcriptPath);

      // A path is taken at face value, so the id comes from the filename rather than the head.
      expect(byId.sessionId).toBe(SESSION_ID);
      expect(byPath.sessionId).toBe(SESSION_STEM);
    });
  });

  it('reports an unmatched session argument with the searched root named', async () => {
    await withTempDir(async (dir) => {
      const tree = buildTree(dir);
      await expect(
        resolveSessionArgument('sess-nothing-here', { claudeHome: tree.claudeHome }),
      ).rejects.toThrow(/No session matched/);
    });
  });
});

// ---------------------------------------------------------------------------
// Discovery -> analysis
// ---------------------------------------------------------------------------

describe('analysis of a discovered session', () => {
  it('attributes the subagent transcript to the invocation that started it', async () => {
    await withTempDir(async (dir) => {
      const tree = buildTree(dir);
      const { analysis } = await analyzeOnlySession(tree);

      expect(analysis.schemaVersion).toBe(1);
      expect(analysis.metadata.sessionId).toBe(SESSION_ID);
      expect(analysis.metadata.transcriptPath).toBe(tree.transcriptPath);
      expect(analysis.metadata.subagentTranscriptPaths).toEqual([tree.subagentPath]);
      expect(analysis.warnings).toEqual([]);

      expect(analysis.agents).toHaveLength(1);
      const [agent] = analysis.agents;
      expect(agent?.type).toBe('Explore');
      expect(agent?.id).toBe('explore-1');
      expect(agent?.description).toBe('Trace cache invalidation');
      expect(agent?.reportedToolUseCount).toBe(3);
      expect(agent?.childTranscriptPath).toBe(tree.subagentPath);
      // No `.meta.json` was copied, so only the stated agent id can support the link.
      expect(agent?.childLinkDetection).toBe('agent-id');
      expect(agent?.childEventCount).toBe(8);
      expect(agent?.childActivity?.toolCallCount).toBe(3);
      expect(agent?.childActivity?.reads).toEqual([
        '/home/dev/demo-app/src/cache.ts',
        '/home/dev/demo-app/src/session.ts',
      ]);
      expect(agent?.childActivity?.searches).toEqual(['/home/dev/demo-app/src']);
      expect(agent?.childActivity?.modifications).toEqual([]);
    });
  });

  it('keeps main and subagent work in separate lanes', async () => {
    await withTempDir(async (dir) => {
      const tree = buildTree(dir);
      const { analysis } = await analyzeOnlySession(tree);

      // The reported count is the transcript's own claim; the lane count is what was read.
      expect(analysis.derivedFacts.mainAgentToolCallCount).toBe(2);
      expect(analysis.derivedFacts.subagentToolCallCount).toBe(3);
      expect(
        analysis.derivedFacts.mainAgentToolCallCount + analysis.derivedFacts.subagentToolCallCount,
      ).toBe(analysis.metrics.toolCallCount);

      const subagentTimeline = analysis.timeline.filter((item) => item.source === 'subagent');
      expect(subagentTimeline.every((item) => item.agentId === 'explore-1')).toBe(true);
      expect(subagentTimeline.map((item) => item.type)).toEqual([
        'assistant',
        'search',
        'read',
        'read',
        'assistant',
      ]);

      // The subagent's lines are all timestamped after the main transcript's, and the merge
      // orders every lane by observed time, so the subagent block follows the main block.
      const firstSubagentSequence = subagentTimeline[0]?.sequence ?? 0;
      const lastMainSequence = analysis.timeline
        .filter((item) => item.source === 'main')
        .reduce((highest, item) => Math.max(highest, item.sequence), 0);
      expect(firstSubagentSequence).toBeGreaterThan(lastMainSequence);

      // `/home/dev/demo-app/src` is only ever named by the subagent's Grep.
      const searched = analysis.files.find((file) => file.path === '/home/dev/demo-app/src');
      expect(searched?.source).toBe('subagent');
      expect(searched?.searches).toBe(1);

      // `src/session.ts` is only ever read inside the subagent.
      const sessionFile = analysis.files.find(
        (file) => file.path === '/home/dev/demo-app/src/session.ts',
      );
      expect(sessionFile?.source).toBe('subagent');
      expect(sessionFile?.reads).toBe(1);
    });
  });

  it('reads only the main transcript when subagents are excluded', async () => {
    await withTempDir(async (dir) => {
      const tree = buildTree(dir);
      const descriptor = await resolveSessionArgument(SESSION_ID, {
        claudeHome: tree.claudeHome,
      });
      const analysis = await analyzeSession(descriptor, { includeSubagents: false });

      expect(analysis.metadata.subagentTranscriptPaths).toEqual([]);
      expect(analysis.timeline.every((item) => item.source === 'main')).toBe(true);
      expect(analysis.derivedFacts.subagentToolCallCount).toBe(0);

      // The invocation itself is still observed; only the child transcript is missing.
      expect(analysis.agents).toHaveLength(1);
      expect(analysis.agents[0]?.reportedToolUseCount).toBe(3);
      expect(analysis.agents[0]?.childTranscriptPath).toBeUndefined();
      expect(analysis.agents[0]?.childActivity).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// Analysis -> Markdown
// ---------------------------------------------------------------------------

describe('Markdown rendering of a discovered session', () => {
  it('renders every section, including the subagent lane', async () => {
    await withTempDir(async (dir) => {
      const tree = buildTree(dir);
      const { analysis } = await analyzeOnlySession(tree);
      const markdown = renderMarkdown(analysis);

      expect(markdown.startsWith('# Claude Code Session\n')).toBe(true);
      expect(markdown.endsWith('\n')).toBe(true);

      expect(markdown.match(/^## .+$/gm)).toEqual([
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

      expect(markdown).toContain('Where is the session cache invalidated?');
      expect(markdown).toContain(tree.subagentPath);
      expect(markdown).toContain('Trace cache invalidation');
      // The lane column names the agent, so subagent rows are attributable in the rendered table.
      expect(markdown).toContain('| 0009 | search | subagent explore-1 | /home/dev/demo-app/src |');

      // Sections with nothing observed still render, marked as such.
      expect(markdown).toContain('_None observed._');
    });
  });

  it('renders no evaluative vocabulary', async () => {
    await withTempDir(async (dir) => {
      const tree = buildTree(dir);
      const { analysis } = await analyzeOnlySession(tree);
      expect(findBannedVocabulary(renderMarkdown(analysis))).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------

describe('determinism', () => {
  it('produces byte-identical analysis JSON for the same descriptor twice', async () => {
    await withTempDir(async (dir) => {
      const tree = buildTree(dir);
      const descriptor = await resolveSessionArgument(SESSION_ID, {
        claudeHome: tree.claudeHome,
      });

      const first = await analyzeSession(descriptor);
      const second = await analyzeSession(descriptor);

      expect(JSON.parse(JSON.stringify(second))).toEqual(JSON.parse(JSON.stringify(first)));
      expect(JSON.stringify(second)).toBe(JSON.stringify(first));
      expect(renderMarkdown(second)).toBe(renderMarkdown(first));
    });
  });

  it('produces the same analysis from a descriptor resolved by id and by path', async () => {
    await withTempDir(async (dir) => {
      const tree = buildTree(dir);
      const options = { claudeHome: tree.claudeHome };

      const fromId = await analyzeSession(await resolveSessionArgument(SESSION_ID, options));
      const fromPath = await analyzeSession(
        await resolveSessionArgument(tree.transcriptPath, options),
      );

      // The session id differs by construction — a path is not looked up — but everything the
      // transcripts state is identical.
      expect(fromPath.metadata.sessionId).toBe(SESSION_STEM);
      expect(fromId.metadata.sessionId).toBe(SESSION_ID);
      expect({ ...fromPath.metadata, sessionId: SESSION_ID }).toEqual(fromId.metadata);
      expect(JSON.stringify(fromPath.timeline)).toBe(JSON.stringify(fromId.timeline));
      expect(JSON.stringify(fromPath.agents)).toBe(JSON.stringify(fromId.agents));
      expect(JSON.stringify(fromPath.derivedFacts)).toBe(JSON.stringify(fromId.derivedFacts));
    });
  });
});
