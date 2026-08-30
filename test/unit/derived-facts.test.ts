/**
 * Unit tests for `src/analysis/derived-facts.ts`.
 *
 * The `tool-session.jsonl` block is the project's acceptance criteria stated as assertions:
 * what the canonical scenario must reconstruct to, field by field.
 *
 * Fixture introduced by this file: `test/fixtures/facts-blind-edit.jsonl` (synthetic, like every
 * fixture in that directory). It reads `src/server.ts` before editing it, writes a new
 * `src/rate-limit.ts`, edits `src/config.ts` with no Read at all, and edits `src/late.ts` before
 * reading it. That covers both ways a path reaches
 * `modifiedFilesWithoutObservedDirectRead` — never read, and read only after the modification —
 * neither of which the canonical fixture contains.
 */
import { describe, expect, it } from 'vitest';

import { buildCommandActivity } from '../../src/analysis/commands.js';
import { buildDerivedFacts } from '../../src/analysis/derived-facts.js';
import { buildFileActivity } from '../../src/analysis/files.js';
import { buildTimeline } from '../../src/analysis/timeline.js';
import type {
  EventSource,
  NormalizedEvent,
  ToolCallEvent,
  ToolCategory,
  ToolOperation,
  ToolResultEvent,
} from '../../src/domain/events.js';
import type { DerivedFacts } from '../../src/domain/facts.js';
import { analyzeFixture } from '../helpers/fixtures.js';

// ---------------------------------------------------------------------------
// Synthetic operation builders
// ---------------------------------------------------------------------------

interface CallFields {
  sequence: number;
  category: ToolCategory;
  toolName?: string;
  targetPaths?: string[];
  command?: string;
  source?: EventSource;
  agentId?: string;
}

const DEFAULT_TOOL_NAME: Record<ToolCategory, string> = {
  read: 'Read',
  search: 'Grep',
  write: 'Write',
  edit: 'Edit',
  shell: 'Bash',
  agent: 'Agent',
  skill: 'Skill',
  mcp: 'mcp__demo__call',
  web: 'WebFetch',
  other: 'Frobnicate',
};

function toolCall(fields: CallFields): ToolCallEvent {
  const call: ToolCallEvent = {
    id: `call-${fields.sequence}`,
    sequence: fields.sequence,
    source: fields.source ?? 'main',
    origin: 'transcript',
    kind: 'tool_call',
    toolName: fields.toolName ?? DEFAULT_TOOL_NAME[fields.category],
    category: fields.category,
    input: {},
  };
  if (fields.targetPaths !== undefined) call.targetPaths = fields.targetPaths;
  if (fields.command !== undefined) call.command = fields.command;
  if (fields.agentId !== undefined) call.agentId = fields.agentId;
  return call;
}

interface ResultFields {
  success?: boolean;
  filePath?: string;
  writeType?: 'create' | 'update';
}

function toolResult(sequence: number, fields: ResultFields = {}): ToolResultEvent {
  const result: ToolResultEvent = {
    id: `result-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'tool_result',
  };
  if (fields.success !== undefined) result.success = fields.success;
  if (fields.filePath !== undefined || fields.writeType !== undefined) {
    result.detail = {};
    if (fields.filePath !== undefined) result.detail.filePath = fields.filePath;
    if (fields.writeType !== undefined) result.detail.writeType = fields.writeType;
  }
  return result;
}

function operation(fields: CallFields, result?: ResultFields): ToolOperation {
  const call = toolCall(fields);
  return result === undefined ? { call } : { call, result: toolResult(call.sequence + 1, result) };
}

/**
 * Build the facts the way `analyzeEvents` does: files, commands and timeline all come from the
 * same operations, so the inputs stay mutually consistent.
 */
function factsFrom(operations: ToolOperation[], events: NormalizedEvent[] = []): DerivedFacts {
  const files = buildFileActivity(events, operations);
  const commands = buildCommandActivity(operations);
  const timeline = buildTimeline(events, operations, []);
  return buildDerivedFacts(events, operations, files, commands, timeline);
}

// ---------------------------------------------------------------------------
// The canonical scenario
// ---------------------------------------------------------------------------

const AUTH = '/home/dev/demo-app/src/auth.ts';
const CLAUDE_MD = '/home/dev/demo-app/CLAUDE.md';
const AUTH_TEST = '/home/dev/demo-app/tests/auth.test.ts';

describe('buildDerivedFacts on the tool-session fixture', () => {
  it('counts one human prompt', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');
    expect(analysis.metrics.promptCount).toBe(1);
  });

  it('reports 2 files read before the first modification', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');
    expect(analysis.derivedFacts.filesReadBeforeFirstModification).toBe(2);
  });

  it('lists CLAUDE.md then src/auth.ts as observed before the first modification', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');
    expect(analysis.derivedFacts.filesObservedBeforeFirstModification).toEqual([CLAUDE_MD, AUTH]);
  });

  it('reports exactly one modified file, src/auth.ts', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');
    expect(analysis.metrics.uniqueFilesModified).toBe(1);
    const modified = analysis.files.filter(
      (file) => file.group === 'modified' || file.group === 'created',
    );
    expect(modified.map((file) => file.path)).toEqual([AUTH]);
    // No Edit result states a creation, so the group stays `modified`.
    expect(modified.map((file) => file.group)).toEqual(['modified']);
  });

  it('counts 2 test commands and 1 typecheck command', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');
    expect(analysis.metrics.testCommandCount).toBe(2);
    expect(analysis.metrics.typecheckCommandCount).toBe(1);
  });

  it('observes a test and a typecheck after the last modification, and no lint or build', async () => {
    const { derivedFacts } = await analyzeFixture('tool-session.jsonl');
    expect(derivedFacts.testObservedAfterLastModification).toBe(true);
    expect(derivedFacts.typecheckObservedAfterLastModification).toBe(true);
    expect(derivedFacts.lintObservedAfterLastModification).toBe(false);
    expect(derivedFacts.buildObservedAfterLastModification).toBe(false);
  });

  it('lists pnpm test then pnpm typecheck after the last modification', async () => {
    const { derivedFacts } = await analyzeFixture('tool-session.jsonl');
    expect(derivedFacts.commandsAfterLastModification.map((command) => command.command)).toEqual([
      'pnpm test',
      'pnpm typecheck',
    ]);
    expect(derivedFacts.commandsAfterLastModification.map((command) => command.category)).toEqual([
      'test',
      'typecheck',
    ]);
  });

  it('records the modification boundary sequences', async () => {
    const { derivedFacts } = await analyzeFixture('tool-session.jsonl');
    expect(derivedFacts.firstModificationSequence).toBe(7);
    expect(derivedFacts.lastModificationSequence).toBe(13);
    for (const command of derivedFacts.commandsAfterLastModification) {
      expect(command.sequence).toBeGreaterThan(13);
    }
  });

  it('reports pnpm test as repeated twice', async () => {
    const { derivedFacts } = await analyzeFixture('tool-session.jsonl');
    expect(derivedFacts.repeatedCommands).toEqual([
      { command: 'pnpm test', count: 2, sequences: [9, 15] },
    ]);
  });

  it('reports one failed-command followup listing the Read then the Edit before the retry', async () => {
    const { derivedFacts } = await analyzeFixture('tool-session.jsonl');
    expect(derivedFacts.failedCommandFollowups).toHaveLength(1);

    const [followup] = derivedFacts.failedCommandFollowups;
    expect(followup?.command).toBe('pnpm test');
    expect(followup?.failedCommandSequence).toBe(9);
    expect(followup?.nextSameCommandSequence).toBe(15);
    expect(
      followup?.activitiesBeforeNextSameCommand.map((item) => [item.type, item.summary]),
    ).toEqual([
      ['read', AUTH_TEST],
      ['edit', AUTH],
    ]);
  });

  it('lists no modified file without an observed direct read', async () => {
    const { derivedFacts } = await analyzeFixture('tool-session.jsonl');
    expect(derivedFacts.modifiedFilesWithoutObservedDirectRead).toEqual([]);
  });

  it('records no warnings', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');
    expect(analysis.warnings).toEqual([]);
  });

  it('splits the tool calls into main and subagent lanes that add up to the total', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');
    const { mainAgentToolCallCount, subagentToolCallCount } = analysis.derivedFacts;
    expect(mainAgentToolCallCount).toBe(8);
    expect(subagentToolCallCount).toBe(0);
    expect(mainAgentToolCallCount + subagentToolCallCount).toBe(analysis.toolOperations.length);
  });
});

describe('buildDerivedFacts across agent lanes', () => {
  it('counts main and subagent tool calls separately and totals the operations', async () => {
    const analysis = await analyzeFixture('agent-session.jsonl');
    const { mainAgentToolCallCount, subagentToolCallCount } = analysis.derivedFacts;
    expect(mainAgentToolCallCount).toBe(2);
    expect(subagentToolCallCount).toBe(3);
    expect(mainAgentToolCallCount + subagentToolCallCount).toBe(analysis.toolOperations.length);
  });
});

// ---------------------------------------------------------------------------
// Modifications with no observed read
// ---------------------------------------------------------------------------

const SERVER = '/home/dev/demo-app/src/server.ts';
const RATE_LIMIT = '/home/dev/demo-app/src/rate-limit.ts';
const CONFIG = '/home/dev/demo-app/src/config.ts';
const LATE = '/home/dev/demo-app/src/late.ts';

describe('modifiedFilesWithoutObservedDirectRead on the facts-blind-edit fixture', () => {
  it('lists every modified path the transcript never read beforehand', async () => {
    const { derivedFacts } = await analyzeFixture('facts-blind-edit.jsonl');
    expect(derivedFacts.modifiedFilesWithoutObservedDirectRead).toEqual([RATE_LIMIT, CONFIG, LATE]);
  });

  it('omits the path that was read before it was edited', async () => {
    const { derivedFacts } = await analyzeFixture('facts-blind-edit.jsonl');
    expect(derivedFacts.modifiedFilesWithoutObservedDirectRead).not.toContain(SERVER);
  });

  it('covers created files as well as edited ones', async () => {
    const analysis = await analyzeFixture('facts-blind-edit.jsonl');
    const created = analysis.files.find((file) => file.path === RATE_LIMIT);
    expect(created?.group).toBe('created');
    expect(analysis.derivedFacts.modifiedFilesWithoutObservedDirectRead).toContain(RATE_LIMIT);
  });

  it('parses without warnings', async () => {
    const analysis = await analyzeFixture('facts-blind-edit.jsonl');
    expect(analysis.warnings).toEqual([]);
  });

  it('does not list read-only files', async () => {
    const analysis = await analyzeFixture('facts-blind-edit.jsonl');
    const readOnly = analysis.files
      .filter((file) => file.group === 'read-only')
      .map((file) => file.path);
    for (const path of readOnly) {
      expect(analysis.derivedFacts.modifiedFilesWithoutObservedDirectRead).not.toContain(path);
    }
  });

  it('lists a path whose only Read came after the modification', () => {
    const facts = factsFrom([
      operation({ sequence: 1, category: 'edit', targetPaths: ['/p/a.ts'] }),
      operation({ sequence: 3, category: 'read', targetPaths: ['/p/a.ts'] }),
    ]);
    expect(facts.modifiedFilesWithoutObservedDirectRead).toEqual(['/p/a.ts']);
  });

  it('does not treat a search as a read', () => {
    const facts = factsFrom([
      operation({ sequence: 1, category: 'search', targetPaths: ['/p/a.ts'] }),
      operation({ sequence: 3, category: 'edit', targetPaths: ['/p/a.ts'] }),
    ]);
    expect(facts.modifiedFilesWithoutObservedDirectRead).toEqual(['/p/a.ts']);
  });
});

// ---------------------------------------------------------------------------
// Boundaries
// ---------------------------------------------------------------------------

describe('buildDerivedFacts modification boundary', () => {
  it('leaves the boundary sequences unset when no modification was observed', () => {
    const facts = factsFrom([
      operation({ sequence: 1, category: 'read', targetPaths: ['/p/a.ts'] }),
      operation({ sequence: 3, category: 'shell', command: 'pnpm test' }),
    ]);
    expect(facts.firstModificationSequence).toBeUndefined();
    expect(facts.lastModificationSequence).toBeUndefined();
    expect('firstModificationSequence' in facts).toBe(false);
    expect('lastModificationSequence' in facts).toBe(false);
  });

  it('reports nothing before or after a boundary that does not exist', () => {
    const facts = factsFrom([
      operation({ sequence: 1, category: 'read', targetPaths: ['/p/a.ts'] }),
      operation({ sequence: 3, category: 'shell', command: 'pnpm test' }),
    ]);
    expect(facts.filesReadBeforeFirstModification).toBe(0);
    expect(facts.filesObservedBeforeFirstModification).toEqual([]);
    expect(facts.commandsAfterLastModification).toEqual([]);
    expect(facts.testObservedAfterLastModification).toBe(false);
    expect(facts.lintObservedAfterLastModification).toBe(false);
    expect(facts.typecheckObservedAfterLastModification).toBe(false);
    expect(facts.buildObservedAfterLastModification).toBe(false);
  });

  it('takes the boundary from the first and last of several modifications', () => {
    const facts = factsFrom([
      operation({ sequence: 2, category: 'edit', targetPaths: ['/p/a.ts'] }),
      operation({ sequence: 4, category: 'write', targetPaths: ['/p/b.ts'] }),
      operation({ sequence: 6, category: 'edit', targetPaths: ['/p/a.ts'] }),
    ]);
    expect(facts.firstModificationSequence).toBe(2);
    expect(facts.lastModificationSequence).toBe(6);
  });

  it('separates searched paths from read paths before the first modification', () => {
    const facts = factsFrom([
      operation({ sequence: 1, category: 'search', targetPaths: ['/p/src'] }),
      operation({ sequence: 3, category: 'read', targetPaths: ['/p/a.ts'] }),
      operation({ sequence: 5, category: 'read', targetPaths: ['/p/a.ts'] }),
      operation({ sequence: 7, category: 'shell', command: 'ls -la' }),
      operation({ sequence: 9, category: 'edit', targetPaths: ['/p/a.ts'] }),
      operation({ sequence: 11, category: 'read', targetPaths: ['/p/late.ts'] }),
    ]);
    expect(facts.filesObservedBeforeFirstModification).toEqual(['/p/src', '/p/a.ts']);
    expect(facts.filesReadBeforeFirstModification).toBe(1);
  });

  it('falls back to the path a result resolved when the call named none', () => {
    const facts = factsFrom([
      operation({ sequence: 1, category: 'read' }, { filePath: '/p/resolved.ts' }),
      operation({ sequence: 3, category: 'edit', targetPaths: ['/p/other.ts'] }),
    ]);
    expect(facts.filesObservedBeforeFirstModification).toEqual(['/p/resolved.ts']);
    expect(facts.filesReadBeforeFirstModification).toBe(1);
  });

  it('sorts the commands observed after the last modification by sequence', () => {
    const facts = factsFrom([
      operation({ sequence: 1, category: 'edit', targetPaths: ['/p/a.ts'] }),
      operation({ sequence: 9, category: 'shell', command: 'pnpm build' }),
      operation({ sequence: 3, category: 'shell', command: 'pnpm lint' }),
      operation({ sequence: 6, category: 'shell', command: 'tsc --noEmit' }),
    ]);
    expect(facts.commandsAfterLastModification.map((command) => command.command)).toEqual([
      'pnpm lint',
      'tsc --noEmit',
      'pnpm build',
    ]);
    expect(facts.lintObservedAfterLastModification).toBe(true);
    expect(facts.typecheckObservedAfterLastModification).toBe(true);
    expect(facts.buildObservedAfterLastModification).toBe(true);
    expect(facts.testObservedAfterLastModification).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Repetition
// ---------------------------------------------------------------------------

describe('repeatedCommands', () => {
  it('matches on the whitespace-collapsed text and reports the text as first written', () => {
    const facts = factsFrom([
      operation({ sequence: 1, category: 'shell', command: 'pnpm   test' }),
      operation({ sequence: 3, category: 'shell', command: 'pnpm test' }),
    ]);
    expect(facts.repeatedCommands).toEqual([
      { command: 'pnpm   test', count: 2, sequences: [1, 3] },
    ]);
  });

  it('omits commands that ran once', () => {
    const facts = factsFrom([
      operation({ sequence: 1, category: 'shell', command: 'pnpm test' }),
      operation({ sequence: 3, category: 'shell', command: 'pnpm lint' }),
    ]);
    expect(facts.repeatedCommands).toEqual([]);
  });

  it('orders repeated commands by their first run', () => {
    const facts = factsFrom([
      operation({ sequence: 1, category: 'shell', command: 'pnpm lint' }),
      operation({ sequence: 3, category: 'shell', command: 'pnpm test' }),
      operation({ sequence: 5, category: 'shell', command: 'pnpm test' }),
      operation({ sequence: 7, category: 'shell', command: 'pnpm lint' }),
    ]);
    expect(facts.repeatedCommands.map((fact) => fact.command)).toEqual(['pnpm lint', 'pnpm test']);
    expect(facts.repeatedCommands.map((fact) => fact.sequences)).toEqual([
      [1, 7],
      [3, 5],
    ]);
  });
});

// ---------------------------------------------------------------------------
// Failed commands
// ---------------------------------------------------------------------------

describe('failedCommandFollowups', () => {
  it('reports nothing for a command whose outcome the transcript did not state', () => {
    const facts = factsFrom([
      operation({ sequence: 1, category: 'shell', command: 'pnpm test' }),
      operation({ sequence: 3, category: 'shell', command: 'pnpm test' }, { success: true }),
    ]);
    expect(facts.failedCommandFollowups).toEqual([]);
  });

  it('runs to the end of the timeline when the command never ran again', () => {
    const facts = factsFrom([
      operation({ sequence: 1, category: 'shell', command: 'pnpm test' }, { success: false }),
      operation({ sequence: 3, category: 'read', targetPaths: ['/p/a.ts'] }),
      operation({ sequence: 5, category: 'edit', targetPaths: ['/p/a.ts'] }),
    ]);
    expect(facts.failedCommandFollowups).toHaveLength(1);

    const [followup] = facts.failedCommandFollowups;
    expect(followup?.nextSameCommandSequence).toBeUndefined();
    expect(followup?.activitiesBeforeNextSameCommand.map((item) => item.sequence)).toEqual([3, 5]);
  });

  it('excludes the failed command item itself', () => {
    const facts = factsFrom([
      operation({ sequence: 1, category: 'shell', command: 'pnpm test' }, { success: false }),
      operation({ sequence: 3, category: 'shell', command: 'pnpm test' }, { success: true }),
    ]);
    const [followup] = facts.failedCommandFollowups;
    expect(followup?.activitiesBeforeNextSameCommand).toEqual([]);
    expect(followup?.nextSameCommandSequence).toBe(3);
  });

  it('records one followup per failure of the same command', () => {
    const facts = factsFrom([
      operation({ sequence: 1, category: 'shell', command: 'pnpm test' }, { success: false }),
      operation({ sequence: 3, category: 'shell', command: 'pnpm test' }, { success: false }),
      operation({ sequence: 5, category: 'shell', command: 'pnpm test' }, { success: true }),
    ]);
    expect(facts.failedCommandFollowups.map((followup) => followup.failedCommandSequence)).toEqual([
      1, 3,
    ]);
    expect(
      facts.failedCommandFollowups.map((followup) => followup.nextSameCommandSequence),
    ).toEqual([3, 5]);
  });

  it('caps the retained slice at 40 items', () => {
    const operations: ToolOperation[] = [
      operation({ sequence: 1, category: 'shell', command: 'pnpm test' }, { success: false }),
    ];
    for (let i = 0; i < 60; i += 1) {
      operations.push(
        operation({ sequence: 10 + i, category: 'read', targetPaths: [`/p/f${i}.ts`] }),
      );
    }
    operations.push(
      operation({ sequence: 500, category: 'shell', command: 'pnpm test' }, { success: true }),
    );

    const facts = factsFrom(operations);
    const [followup] = facts.failedCommandFollowups;
    expect(followup?.activitiesBeforeNextSameCommand).toHaveLength(40);
    expect(followup?.nextSameCommandSequence).toBe(500);
  });

  it('matches the next run on collapsed text rather than raw text', () => {
    const facts = factsFrom([
      operation({ sequence: 1, category: 'shell', command: 'pnpm test' }, { success: false }),
      operation({ sequence: 3, category: 'shell', command: 'pnpm   test' }, { success: true }),
    ]);
    const [followup] = facts.failedCommandFollowups;
    expect(followup?.nextSameCommandSequence).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Lane counts
// ---------------------------------------------------------------------------

describe('tool call counts per lane', () => {
  it('counts calls by the lane they were recorded in', () => {
    const facts = factsFrom([
      operation({ sequence: 1, category: 'read', targetPaths: ['/p/a.ts'] }),
      operation({
        sequence: 3,
        category: 'read',
        targetPaths: ['/p/b.ts'],
        source: 'subagent',
        agentId: 'explore-1',
      }),
      operation({
        sequence: 5,
        category: 'search',
        targetPaths: ['/p'],
        source: 'subagent',
        agentId: 'explore-1',
      }),
    ]);
    expect(facts.mainAgentToolCallCount).toBe(1);
    expect(facts.subagentToolCallCount).toBe(2);
  });

  it('reports zero for both lanes when nothing was observed', () => {
    const facts = factsFrom([]);
    expect(facts.mainAgentToolCallCount).toBe(0);
    expect(facts.subagentToolCallCount).toBe(0);
    expect(facts.filesObservedBeforeFirstModification).toEqual([]);
    expect(facts.repeatedCommands).toEqual([]);
    expect(facts.failedCommandFollowups).toEqual([]);
  });
});
