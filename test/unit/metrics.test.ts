/**
 * Unit tests for `src/analysis/metrics.ts`.
 *
 * Every metric is a plain count, so the tests are mostly arithmetic over synthetic inputs. The
 * empty-input cases matter as much as the populated ones: an average over zero prompts must be
 * 0 rather than NaN, and a session with no activity must report zeros rather than absent fields.
 */
import { describe, expect, it } from 'vitest';

import { buildMetrics, buildPromptMetrics } from '../../src/analysis/metrics.js';
import type {
  AssistantMessageEvent,
  NormalizedEvent,
  ToolCallEvent,
  ToolCategory,
  ToolOperation,
  UserPromptEvent,
} from '../../src/domain/events.js';
import type { CommandActivity, CommandCategory } from '../../src/domain/facts.js';
import type { SessionMetrics } from '../../src/domain/metrics.js';
import type { FileActivity, FileGroup } from '../../src/domain/session.js';
import { analyzeFixture } from '../helpers/fixtures.js';

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

function prompt(text: string, sequence = 1): UserPromptEvent {
  return {
    id: `prompt-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'user_prompt',
    text,
    detection: 'plain_text',
  };
}

function assistant(text: string, sequence: number): AssistantMessageEvent {
  return {
    id: `assistant-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'assistant_message',
    text,
  };
}

function call(sequence: number, category: ToolCategory): ToolCallEvent {
  return {
    id: `call-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'tool_call',
    toolName: category,
    category,
    input: {},
  };
}

function operation(sequence: number, category: ToolCategory): ToolOperation {
  return { call: call(sequence, category) };
}

function file(path: string, group: FileGroup, reads: number): FileActivity {
  return {
    path,
    reads,
    searches: 0,
    edits: group === 'modified' ? 1 : 0,
    writes: group === 'created' ? 1 : 0,
    firstSeenSequence: 1,
    lastSeenSequence: 1,
    group,
    kind: 'source',
    kindDetection: 'inferred',
    source: 'main',
  };
}

function command(sequence: number, category: CommandCategory): CommandActivity {
  return {
    command: category,
    normalizedCommand: category,
    category,
    categoryDetection: 'inferred',
    sequence,
    source: 'main',
  };
}

const ZERO_METRICS: SessionMetrics = {
  promptCount: 0,
  assistantMessageCount: 0,
  toolCallCount: 0,
  readCount: 0,
  searchCount: 0,
  editCount: 0,
  writeCount: 0,
  shellCount: 0,
  agentCount: 0,
  skillCount: 0,
  mcpCount: 0,
  webCount: 0,
  otherToolCount: 0,
  uniqueFilesRead: 0,
  uniqueFilesModified: 0,
  testCommandCount: 0,
  lintCommandCount: 0,
  typecheckCommandCount: 0,
  buildCommandCount: 0,
};

const ALL_TOOL_CATEGORIES: ToolCategory[] = [
  'read',
  'search',
  'write',
  'edit',
  'shell',
  'agent',
  'skill',
  'mcp',
  'web',
  'other',
];

const ALL_COMMAND_CATEGORIES: CommandCategory[] = [
  'test',
  'lint',
  'typecheck',
  'build',
  'git',
  'install',
  'run',
  'other',
];

// ---------------------------------------------------------------------------
// The canonical scenario
// ---------------------------------------------------------------------------

describe('buildMetrics on the tool-session fixture', () => {
  it('reports the counts the canonical scenario contains', async () => {
    const { metrics } = await analyzeFixture('tool-session.jsonl');
    expect(metrics.promptCount).toBe(1);
    expect(metrics.testCommandCount).toBe(2);
    expect(metrics.typecheckCommandCount).toBe(1);
    expect(metrics.uniqueFilesModified).toBe(1);
    expect(metrics.editCount).toBe(2);
  });

  it('reports the remaining tool and file counts', async () => {
    const { metrics } = await analyzeFixture('tool-session.jsonl');
    expect(metrics.assistantMessageCount).toBe(2);
    expect(metrics.toolCallCount).toBe(8);
    expect(metrics.readCount).toBe(3);
    expect(metrics.shellCount).toBe(3);
    expect(metrics.writeCount).toBe(0);
    expect(metrics.searchCount).toBe(0);
    expect(metrics.uniqueFilesRead).toBe(3);
    expect(metrics.lintCommandCount).toBe(0);
    expect(metrics.buildCommandCount).toBe(0);
  });

  it('counts one tool call per linked operation', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');
    expect(analysis.metrics.toolCallCount).toBe(analysis.toolOperations.length);
  });

  it('describes the single prompt', async () => {
    const { promptMetrics } = await analyzeFixture('tool-session.jsonl');
    expect(promptMetrics).toEqual({
      count: 1,
      totalCharacters: 15,
      averageCharacters: 15,
      shortestPromptCharacters: 15,
      longestPromptCharacters: 15,
    });
  });
});

describe('buildMetrics across agent lanes', () => {
  it('counts subagent tool calls alongside main-lane calls', async () => {
    const { metrics } = await analyzeFixture('agent-session.jsonl');
    expect(metrics.toolCallCount).toBe(5);
    expect(metrics.agentCount).toBe(1);
    expect(metrics.readCount).toBe(3);
    expect(metrics.searchCount).toBe(1);
    expect(metrics.assistantMessageCount).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// buildMetrics
// ---------------------------------------------------------------------------

describe('buildMetrics', () => {
  it('returns zeros for an empty session', () => {
    expect(buildMetrics([], [], [], [], [], [], [])).toEqual(ZERO_METRICS);
  });

  it('counts one tool call per operation, in every category', () => {
    const operations = ALL_TOOL_CATEGORIES.map((category, index) => operation(index + 1, category));
    const metrics = buildMetrics([], operations, [], [], [], [], []);

    expect(metrics.toolCallCount).toBe(10);
    expect(metrics.readCount).toBe(1);
    expect(metrics.searchCount).toBe(1);
    expect(metrics.writeCount).toBe(1);
    expect(metrics.editCount).toBe(1);
    expect(metrics.shellCount).toBe(1);
    expect(metrics.agentCount).toBe(1);
    expect(metrics.skillCount).toBe(1);
    expect(metrics.mcpCount).toBe(1);
    expect(metrics.webCount).toBe(1);
    expect(metrics.otherToolCount).toBe(1);
  });

  it('counts repeated calls in the same category', () => {
    const operations = [operation(1, 'edit'), operation(2, 'edit'), operation(3, 'read')];
    const metrics = buildMetrics([], operations, [], [], [], [], []);
    expect(metrics.editCount).toBe(2);
    expect(metrics.readCount).toBe(1);
    expect(metrics.toolCallCount).toBe(3);
  });

  it('counts prompts and assistant messages and ignores other event kinds', () => {
    const events: NormalizedEvent[] = [
      prompt('first', 1),
      assistant('reply', 2),
      call(3, 'read'),
      { id: 'r-4', sequence: 4, source: 'main', origin: 'transcript', kind: 'tool_result' },
      { id: 's-5', sequence: 5, source: 'main', origin: 'transcript', kind: 'system' },
      { id: 'u-6', sequence: 6, source: 'main', origin: 'transcript', kind: 'unknown' },
      prompt('second', 7),
    ];
    const metrics = buildMetrics(events, [], [], [], [], [], []);
    expect(metrics.promptCount).toBe(2);
    expect(metrics.assistantMessageCount).toBe(1);
    expect(metrics.toolCallCount).toBe(0);
  });

  it('counts a file as read when it has at least one read, whatever its group', () => {
    const files = [
      file('/p/read-only.ts', 'read-only', 2),
      file('/p/modified.ts', 'modified', 1),
      file('/p/created.ts', 'created', 0),
      file('/p/searched.ts', 'read-only', 0),
    ];
    const metrics = buildMetrics([], [], files, [], [], [], []);
    expect(metrics.uniqueFilesRead).toBe(2);
  });

  it('counts modified and created files together as modified', () => {
    const files = [
      file('/p/read-only.ts', 'read-only', 1),
      file('/p/modified.ts', 'modified', 0),
      file('/p/created.ts', 'created', 0),
    ];
    const metrics = buildMetrics([], [], files, [], [], [], []);
    expect(metrics.uniqueFilesModified).toBe(2);
  });

  it('counts commands per category', () => {
    const commands = ALL_COMMAND_CATEGORIES.map((category, index) => command(index + 1, category));
    const metrics = buildMetrics([], [], [], commands, [], [], []);
    expect(metrics.testCommandCount).toBe(1);
    expect(metrics.lintCommandCount).toBe(1);
    expect(metrics.typecheckCommandCount).toBe(1);
    expect(metrics.buildCommandCount).toBe(1);
  });

  it('counts several commands in one category', () => {
    const commands = [command(1, 'test'), command(2, 'test'), command(3, 'git')];
    const metrics = buildMetrics([], [], [], commands, [], [], []);
    expect(metrics.testCommandCount).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// buildPromptMetrics
// ---------------------------------------------------------------------------

describe('buildPromptMetrics', () => {
  it('returns zeros, not NaN, for an empty prompt list', () => {
    const metrics = buildPromptMetrics([]);
    expect(metrics).toEqual({
      count: 0,
      totalCharacters: 0,
      averageCharacters: 0,
      shortestPromptCharacters: 0,
      longestPromptCharacters: 0,
    });
    for (const value of Object.values(metrics)) {
      expect(Number.isNaN(value)).toBe(false);
      expect(Number.isFinite(value)).toBe(true);
    }
  });

  it('reports the same length for shortest, longest and average of one prompt', () => {
    expect(buildPromptMetrics([prompt('abcd')])).toEqual({
      count: 1,
      totalCharacters: 4,
      averageCharacters: 4,
      shortestPromptCharacters: 4,
      longestPromptCharacters: 4,
    });
  });

  it('takes the shortest and longest across several prompts', () => {
    const metrics = buildPromptMetrics([prompt('a', 1), prompt('abcd', 2), prompt('ab', 3)]);
    expect(metrics.count).toBe(3);
    expect(metrics.totalCharacters).toBe(7);
    expect(metrics.shortestPromptCharacters).toBe(1);
    expect(metrics.longestPromptCharacters).toBe(4);
  });

  it('rounds the average to the nearest character', () => {
    // 1 + 2 + 4 = 7 over 3 prompts is 2.33…, which rounds to 2.
    expect(
      buildPromptMetrics([prompt('a', 1), prompt('ab', 2), prompt('abcd', 3)]).averageCharacters,
    ).toBe(2);
    // 1 + 4 = 5 over 2 prompts is 2.5, which rounds to 3.
    expect(buildPromptMetrics([prompt('a', 1), prompt('abcd', 2)]).averageCharacters).toBe(3);
  });

  it('handles an empty prompt text without reporting a negative or NaN length', () => {
    const metrics = buildPromptMetrics([prompt('', 1), prompt('abc', 2)]);
    expect(metrics.shortestPromptCharacters).toBe(0);
    expect(metrics.longestPromptCharacters).toBe(3);
    expect(metrics.totalCharacters).toBe(3);
    expect(metrics.averageCharacters).toBe(2);
  });

  it('does not let prompt order change the result', () => {
    const ascending = buildPromptMetrics([prompt('a', 1), prompt('abcd', 2)]);
    const descending = buildPromptMetrics([prompt('abcd', 1), prompt('a', 2)]);
    expect(ascending).toEqual(descending);
  });
});
