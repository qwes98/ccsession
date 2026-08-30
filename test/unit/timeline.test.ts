/**
 * Unit tests for `src/analysis/timeline.ts`.
 *
 * The timeline is the merged trajectory of a session, so the tests cover three things: the
 * ordering (strictly by sequence, whatever order the inputs arrive in), the category-to-type
 * mapping, and what each item is allowed to say — a summary in the tool's own terms, a
 * `success` only where the transcript stated one, and the lane the item came from.
 */
import { describe, expect, it } from 'vitest';

import { buildTimeline } from '../../src/analysis/timeline.js';
import type {
  AssistantMessageEvent,
  EventSource,
  NormalizedEvent,
  ToolCallEvent,
  ToolCategory,
  ToolOperation,
  ToolResultEvent,
  UserPromptEvent,
} from '../../src/domain/events.js';
import type { AgentInvocation, TimelineItemType } from '../../src/domain/session.js';
import { analyzeFixture } from '../helpers/fixtures.js';

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

interface CallFields {
  sequence: number;
  category: ToolCategory;
  toolName?: string;
  targetPaths?: string[];
  command?: string;
  skillName?: string;
  agentType?: string;
  agentPrompt?: string;
  input?: unknown;
  inputSummary?: string;
  source?: EventSource;
  agentId?: string;
  timestamp?: string;
}

function call(fields: CallFields): ToolCallEvent {
  const event: ToolCallEvent = {
    id: `call-${fields.sequence}`,
    sequence: fields.sequence,
    source: fields.source ?? 'main',
    origin: 'transcript',
    kind: 'tool_call',
    toolName: fields.toolName ?? fields.category,
    category: fields.category,
    input: fields.input ?? {},
  };
  if (fields.targetPaths !== undefined) event.targetPaths = fields.targetPaths;
  if (fields.command !== undefined) event.command = fields.command;
  if (fields.skillName !== undefined) event.skillName = fields.skillName;
  if (fields.agentType !== undefined) event.agentType = fields.agentType;
  if (fields.agentPrompt !== undefined) event.agentPrompt = fields.agentPrompt;
  if (fields.inputSummary !== undefined) event.inputSummary = fields.inputSummary;
  if (fields.agentId !== undefined) event.agentId = fields.agentId;
  if (fields.timestamp !== undefined) event.timestamp = fields.timestamp;
  return event;
}

function result(sequence: number, success?: boolean): ToolResultEvent {
  const event: ToolResultEvent = {
    id: `result-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'tool_result',
  };
  if (success !== undefined) event.success = success;
  return event;
}

function operation(fields: CallFields, success?: boolean, withResult = true): ToolOperation {
  const event = call(fields);
  if (!withResult) return { call: event };
  return { call: event, result: result(fields.sequence + 1, success) };
}

function prompt(sequence: number, text: string): UserPromptEvent {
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

function assistant(
  sequence: number,
  text: string,
  source: EventSource = 'main',
): AssistantMessageEvent {
  return {
    id: `assistant-${sequence}`,
    sequence,
    source,
    origin: 'transcript',
    kind: 'assistant_message',
    text,
  };
}

const TYPE_CASES: Array<[ToolCategory, TimelineItemType]> = [
  ['read', 'read'],
  ['search', 'search'],
  ['edit', 'edit'],
  ['write', 'write'],
  ['shell', 'command'],
  ['skill', 'skill'],
  ['agent', 'agent'],
  ['mcp', 'mcp'],
  ['web', 'web'],
  ['other', 'tool'],
];

// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------

describe('buildTimeline ordering', () => {
  it('orders items strictly by sequence on the tool-session fixture', async () => {
    const { timeline } = await analyzeFixture('tool-session.jsonl');
    const sequences = timeline.map((item) => item.sequence);
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
    for (let i = 1; i < sequences.length; i += 1) {
      expect(sequences[i]).toBeGreaterThan(sequences[i - 1] ?? -1);
    }
  });

  it('reconstructs the canonical trajectory in order', async () => {
    const { timeline } = await analyzeFixture('tool-session.jsonl');
    expect(timeline.map((item) => item.type)).toEqual([
      'prompt',
      'assistant',
      'read',
      'read',
      'edit',
      'command',
      'read',
      'edit',
      'command',
      'command',
      'assistant',
    ]);
  });

  it('sorts inputs that arrive out of order', () => {
    const items = buildTimeline(
      [assistant(6, 'later'), prompt(1, 'first')],
      [
        operation({ sequence: 4, category: 'edit', targetPaths: ['/p/a.ts'] }),
        operation({ sequence: 2, category: 'read', targetPaths: ['/p/a.ts'] }),
      ],
      [],
    );
    expect(items.map((item) => item.sequence)).toEqual([1, 2, 4, 6]);
    expect(items.map((item) => item.type)).toEqual(['prompt', 'read', 'edit', 'assistant']);
  });

  it('returns an empty timeline for an empty session', () => {
    expect(buildTimeline([], [], [])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Type mapping
// ---------------------------------------------------------------------------

describe('buildTimeline type mapping', () => {
  for (const [category, type] of TYPE_CASES) {
    it(`maps a ${category} call to a ${type} item`, () => {
      const items = buildTimeline([], [operation({ sequence: 1, category })], []);
      expect(items).toHaveLength(1);
      expect(items[0]?.type).toBe(type);
    });
  }

  it('maps a user prompt to a prompt item and an assistant message to an assistant item', () => {
    const items = buildTimeline([prompt(1, 'do the thing'), assistant(2, 'doing it')], [], []);
    expect(items.map((item) => item.type)).toEqual(['prompt', 'assistant']);
    expect(items.map((item) => item.summary)).toEqual(['do the thing', 'doing it']);
  });

  it('ignores tool results, system events and unknown events', () => {
    const events: NormalizedEvent[] = [
      result(1, true),
      { id: 's-2', sequence: 2, source: 'main', origin: 'transcript', kind: 'system' },
      { id: 'u-3', sequence: 3, source: 'main', origin: 'transcript', kind: 'unknown' },
    ];
    expect(buildTimeline(events, [], [])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Outcome
// ---------------------------------------------------------------------------

describe('buildTimeline outcomes', () => {
  it('surfaces the stated outcome on command items', async () => {
    const { timeline } = await analyzeFixture('tool-session.jsonl');
    const commands = timeline.filter((item) => item.type === 'command');
    expect(commands.map((item) => [item.summary, item.success])).toEqual([
      ['pnpm test', false],
      ['pnpm test', true],
      ['pnpm typecheck', true],
    ]);
  });

  it('leaves success unset when the result stated no outcome', () => {
    const items = buildTimeline(
      [],
      [operation({ sequence: 1, category: 'shell', command: 'ls -la' })],
      [],
    );
    expect(items[0]?.success).toBeUndefined();
    expect('success' in (items[0] ?? {})).toBe(false);
  });

  it('leaves success unset when no result was linked at all', () => {
    const items = buildTimeline(
      [],
      [operation({ sequence: 1, category: 'shell', command: 'ls -la' }, undefined, false)],
      [],
    );
    expect('success' in (items[0] ?? {})).toBe(false);
  });

  it('carries a false outcome onto a non-command item', () => {
    const items = buildTimeline(
      [],
      [operation({ sequence: 1, category: 'read', targetPaths: ['/p/a.ts'] }, false)],
      [],
    );
    expect(items[0]?.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Lane attribution
// ---------------------------------------------------------------------------

describe('buildTimeline lane attribution', () => {
  it('keeps subagent items marked as subagent activity', async () => {
    const { timeline } = await analyzeFixture('agent-session.jsonl');
    const subagentItems = timeline.filter((item) => item.source === 'subagent');
    expect(subagentItems.length).toBeGreaterThan(0);
    for (const item of subagentItems) {
      expect(item.agentId).toBe('explore-1');
    }
    expect(timeline.filter((item) => item.source === 'main').length).toBeGreaterThan(0);
  });

  it('preserves the source and agent id of both messages and tool calls', () => {
    const items = buildTimeline(
      [assistant(1, 'main lane'), assistant(3, 'sub lane', 'subagent')],
      [
        operation({
          sequence: 5,
          category: 'read',
          targetPaths: ['/p/a.ts'],
          source: 'subagent',
          agentId: 'explore-1',
        }),
      ],
      [],
    );
    expect(items.map((item) => item.source)).toEqual(['main', 'subagent', 'subagent']);
    expect(items[2]?.agentId).toBe('explore-1');
    expect('agentId' in (items[0] ?? {})).toBe(false);
  });

  it('carries the timestamp when the event had one and omits it otherwise', () => {
    const items = buildTimeline(
      [],
      [
        operation({
          sequence: 1,
          category: 'read',
          targetPaths: ['/p/a.ts'],
          timestamp: '2026-08-30T11:00:00.000Z',
        }),
        operation({ sequence: 3, category: 'read', targetPaths: ['/p/b.ts'] }),
      ],
      [],
    );
    expect(items[0]?.timestamp).toBe('2026-08-30T11:00:00.000Z');
    expect('timestamp' in (items[1] ?? {})).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------

describe('buildTimeline summaries', () => {
  it('lists the paths a file tool named', () => {
    const items = buildTimeline(
      [],
      [operation({ sequence: 1, category: 'edit', targetPaths: ['/p/a.ts', '/p/b.ts'] })],
      [],
    );
    expect(items[0]?.summary).toBe('/p/a.ts, /p/b.ts');
  });

  it('falls back to the tool name when a file tool named no path', () => {
    const items = buildTimeline(
      [],
      [operation({ sequence: 1, category: 'read', toolName: 'Read' })],
      [],
    );
    expect(items[0]?.summary).toBe('Read');
  });

  it('falls back to the item type when the call recorded no tool name either', () => {
    const items = buildTimeline(
      [],
      [operation({ sequence: 1, category: 'read', toolName: '  ' })],
      [],
    );
    expect(items[0]?.summary).toBe('read');
  });

  it('shows the command text for a shell call', () => {
    const items = buildTimeline(
      [],
      [operation({ sequence: 1, category: 'shell', toolName: 'Bash', command: 'pnpm test' })],
      [],
    );
    expect(items[0]?.summary).toBe('pnpm test');
  });

  it('shows the skill name for a skill call', () => {
    const items = buildTimeline(
      [],
      [
        operation({
          sequence: 1,
          category: 'skill',
          toolName: 'Skill',
          skillName: 'brainstorming',
        }),
      ],
      [],
    );
    expect(items[0]?.summary).toBe('brainstorming');
  });

  it('splits an mcp tool name into server and tool', () => {
    const items = buildTimeline(
      [],
      [
        operation({ sequence: 1, category: 'mcp', toolName: 'mcp__github__search_code' }),
        operation({ sequence: 3, category: 'mcp', toolName: 'mcp__a__b__c' }),
      ],
      [],
    );
    expect(items.map((item) => item.summary)).toEqual(['github / search_code', 'a / b__c']);
  });

  it('keeps an unsplittable mcp name raw', () => {
    const items = buildTimeline(
      [],
      [operation({ sequence: 1, category: 'mcp', toolName: 'mcp__github' })],
      [],
    );
    expect(items[0]?.summary).toBe('mcp__github');
  });

  it('adds the normalized input summary to an uncategorised tool', () => {
    const items = buildTimeline(
      [],
      [
        operation({
          sequence: 1,
          category: 'other',
          toolName: 'WebThing',
          inputSummary: 'https://example.test/a',
        }),
        operation({
          sequence: 3,
          category: 'other',
          toolName: 'Finder',
          inputSummary: 'session cache',
        }),
        operation({ sequence: 5, category: 'other', toolName: 'Frobnicate' }),
      ],
      [],
    );
    expect(items.map((item) => item.summary)).toEqual([
      'WebThing https://example.test/a',
      'Finder session cache',
      'Frobnicate',
    ]);
  });

  it('renders a summary on one line, capped at 120 characters', () => {
    const items = buildTimeline([prompt(1, `line one\n\n   line ${'x'.repeat(200)}`)], [], []);
    const summary = items[0]?.summary ?? '';
    expect(summary.length).toBe(120);
    expect(summary).not.toContain('\n');
    expect(summary.startsWith('line one line ')).toBe(true);
    expect(summary.endsWith('…')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Agent items
// ---------------------------------------------------------------------------

function invocation(fields: Partial<AgentInvocation> & { sequence: number }): AgentInvocation {
  return { source: 'main', ...fields };
}

describe('buildTimeline agent items', () => {
  it('names the agent from the call, then the invocation, then a placeholder', () => {
    const items = buildTimeline(
      [],
      [
        operation({ sequence: 1, category: 'agent', agentType: 'Explore' }),
        operation({ sequence: 3, category: 'agent' }),
        operation({ sequence: 5, category: 'agent' }),
      ],
      [invocation({ sequence: 3, type: 'Plan' })],
    );
    expect(items.map((item) => item.summary)).toEqual(['Explore', 'Plan', 'agent']);
  });

  it('puts the agent prompt on the detail line', () => {
    const items = buildTimeline(
      [],
      [
        operation({
          sequence: 1,
          category: 'agent',
          agentType: 'Explore',
          agentPrompt: 'Find the cache',
        }),
        operation({ sequence: 3, category: 'agent', agentType: 'Explore' }),
      ],
      [invocation({ sequence: 3, prompt: 'From the invocation' })],
    );
    expect(items[0]?.detail).toBe('Find the cache');
    expect(items[1]?.detail).toBe('From the invocation');
  });

  it('gives no detail line to a non-agent item', () => {
    const items = buildTimeline(
      [],
      [operation({ sequence: 1, category: 'shell', command: 'pnpm test' })],
      [],
    );
    expect('detail' in (items[0] ?? {})).toBe(false);
  });

  it('shows the agent type and prompt on the agent-session fixture', async () => {
    const { timeline } = await analyzeFixture('agent-session.jsonl');
    const agentItem = timeline.find((item) => item.type === 'agent');
    expect(agentItem?.summary).toBe('Explore');
    expect(agentItem?.detail).toBe(
      'Find every place the session cache is invalidated and report the file paths.',
    );
  });
});

// ---------------------------------------------------------------------------
// Calls with no linked result
// ---------------------------------------------------------------------------

describe('buildTimeline unlinked calls', () => {
  it('keeps a tool call that is present only in the event list', () => {
    const unlinked = call({ sequence: 5, category: 'read', targetPaths: ['/p/unlinked.ts'] });
    const items = buildTimeline(
      [prompt(1, 'go'), unlinked],
      [operation({ sequence: 3, category: 'read', targetPaths: ['/p/linked.ts'] })],
      [],
    );
    expect(items.map((item) => item.sequence)).toEqual([1, 3, 5]);
    expect(items[2]?.summary).toBe('/p/unlinked.ts');
    expect('success' in (items[2] ?? {})).toBe(false);
  });

  it('does not duplicate a call that is in both the event list and the operations', () => {
    const shared = call({ sequence: 3, category: 'read', targetPaths: ['/p/a.ts'] });
    const items = buildTimeline([shared], [{ call: shared, result: result(4, true) }], []);
    expect(items).toHaveLength(1);
    expect(items[0]?.success).toBe(true);
  });
});
