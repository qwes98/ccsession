/**
 * Unit tests for `src/analysis/agents.ts`, plus the two subagent-facing helpers in
 * `src/discovery/find-sessions.ts` that it depends on.
 *
 * Uses the existing `test/fixtures/agent-session.jsonl` and its sidecar directory
 * `test/fixtures/agent-session/subagents/`. Adds no fixture.
 *
 * The fixture's main lane runs 12:00:00–12:00:05 and its subagent lane 12:00:10–12:00:17, so
 * after `analyzeEvents` merges the lanes chronologically the subagent events sort last. Every
 * sequence asserted below is a post-merge sequence.
 */
import { describe, expect, it } from 'vitest';

import type { SubagentBundle } from '../../src/analysis/agents.js';
import {
  buildAgentInvocations,
  loadSubagentBundles,
  summarizeChildActivity,
} from '../../src/analysis/agents.js';
import type {
  AssistantMessageEvent,
  NormalizedEvent,
  ToolCallEvent,
  ToolCategory,
  ToolOperation,
  ToolResultEvent,
} from '../../src/domain/events.js';
import { isToolCall } from '../../src/domain/events.js';
import { findSubagentTranscripts, readSubagentMeta } from '../../src/discovery/find-sessions.js';
import { analyzeFixture, analyzeFixtureMainOnly, fixturePath } from '../helpers/fixtures.js';

const MAIN_TRANSCRIPT = fixturePath('agent-session.jsonl');
const CHILD_TRANSCRIPT = fixturePath('agent-session', 'subagents', 'agent-explore-1.jsonl');

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

function toolCall(
  sequence: number,
  toolName: string,
  category: ToolCategory,
  fields: Partial<ToolCallEvent> = {},
): ToolCallEvent {
  return {
    id: `call-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'tool_call',
    toolUseId: `use-${sequence}`,
    toolName,
    category,
    input: {},
    ...fields,
  };
}

function agentResult(sequence: number, agentId?: string): ToolResultEvent {
  const event: ToolResultEvent = {
    id: `result-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'tool_result',
    toolUseId: `use-${sequence - 1}`,
  };
  if (agentId !== undefined) event.detail = { agentId };
  return event;
}

function assistant(sequence: number, text: string): AssistantMessageEvent {
  return {
    id: `assistant-${sequence}`,
    sequence,
    source: 'subagent',
    origin: 'transcript',
    kind: 'assistant_message',
    text,
  };
}

function bundle(
  filePath: string,
  events: NormalizedEvent[],
  extra: Partial<SubagentBundle> = {},
): SubagentBundle {
  return { path: filePath, events, warnings: [], ...extra };
}

// ---------------------------------------------------------------------------
// Subagent transcript discovery
// ---------------------------------------------------------------------------

describe('subagent transcript discovery', () => {
  it('finds the transcript filed beside the session it belongs to', () => {
    expect(findSubagentTranscripts(MAIN_TRANSCRIPT)).toEqual([CHILD_TRANSCRIPT]);
  });

  it('returns nothing for a session with no sidecar directory', () => {
    expect(findSubagentTranscripts(fixturePath('simple-session.jsonl'))).toEqual([]);
  });

  it('reads the metadata recorded when the agent was spawned', () => {
    expect(readSubagentMeta(CHILD_TRANSCRIPT)).toEqual({
      agentType: 'Explore',
      description: 'Trace cache invalidation',
      name: 'explore-1',
      toolUseId: 'agent-use-02',
      spawnDepth: 1,
      model: 'claude-sonnet-4-6',
      taskKind: 'explore',
    });
  });

  it('returns undefined when no metadata file sits beside the transcript', () => {
    expect(readSubagentMeta(MAIN_TRANSCRIPT)).toBeUndefined();
  });
});

describe('loadSubagentBundles', () => {
  it('parses the child transcript as subagent events numbered from startSequence', async () => {
    const { bundles, nextSequence } = await loadSubagentBundles(MAIN_TRANSCRIPT, 100);

    expect(bundles).toHaveLength(1);
    const only = bundles[0] as SubagentBundle;
    expect(only.path).toBe(CHILD_TRANSCRIPT);
    expect(only.agentId).toBe('explore-1');
    expect(only.warnings).toEqual([]);
    expect(only.meta?.agentType).toBe('Explore');

    // 8 lines, each producing exactly one event: 1 prompt, 4 assistant/tool-call, 3 results.
    expect(only.events).toHaveLength(8);
    expect(only.events.map((event) => event.sequence)).toEqual([
      100, 101, 102, 103, 104, 105, 106, 107,
    ]);
    expect(nextSequence).toBe(108);
  });

  it('stamps every event from the child transcript as subagent activity', async () => {
    const { bundles } = await loadSubagentBundles(MAIN_TRANSCRIPT, 1);
    const events = (bundles[0] as SubagentBundle).events;

    expect(events.every((event) => event.source === 'subagent')).toBe(true);
    expect(events.every((event) => event.agentId === 'explore-1')).toBe(true);
  });

  it('yields no bundles for a session with no subagent transcripts', async () => {
    const { bundles, nextSequence } = await loadSubagentBundles(
      fixturePath('simple-session.jsonl'),
      42,
    );
    expect(bundles).toEqual([]);
    expect(nextSequence).toBe(42);
  });
});

// ---------------------------------------------------------------------------
// The agent-session fixture, end to end
// ---------------------------------------------------------------------------

describe('agent-session analysis', () => {
  it('records the discovered subagent transcript in the metadata', async () => {
    const analysis = await analyzeFixture('agent-session.jsonl');
    expect(analysis.metadata.subagentTranscriptPaths).toEqual([CHILD_TRANSCRIPT]);
    expect(analysis.warnings).toEqual([]);
  });

  it('carries source "subagent" on every event read from the child transcript', async () => {
    const analysis = await analyzeFixture('agent-session.jsonl');

    const subagentCalls = analysis.toolOperations
      .map((operation) => operation.call)
      .filter((call) => call.source === 'subagent');
    expect(subagentCalls.map((call) => call.toolName)).toEqual(['Grep', 'Read', 'Read']);
    expect(subagentCalls.every((call) => call.agentId === 'explore-1')).toBe(true);

    const mainCalls = analysis.toolOperations
      .map((operation) => operation.call)
      .filter((call) => call.source === 'main');
    expect(mainCalls.map((call) => call.toolName)).toEqual(['Read', 'Agent']);
    expect(mainCalls.every((call) => call.agentId === undefined)).toBe(true);

    // The timeline keeps the same lane labelling.
    expect(analysis.timeline.filter((item) => item.source === 'subagent')).toHaveLength(5);
  });

  it('links the child transcript to the invocation and records how the link was made', async () => {
    const analysis = await analyzeFixture('agent-session.jsonl');

    expect(analysis.agents).toHaveLength(1);
    const invocation = analysis.agents[0];
    expect(invocation).toBeDefined();
    expect(invocation?.childTranscriptPath).toBe(CHILD_TRANSCRIPT);
    expect(invocation?.childLinkDetection).toBe('agent-id');
    expect(invocation?.childEventCount).toBe(8);
    expect(invocation?.id).toBe('explore-1');
    expect(invocation?.type).toBe('Explore');
    expect(invocation?.description).toBe('Trace cache invalidation');
    expect(invocation?.reportedToolUseCount).toBe(3);
    expect(invocation?.source).toBe('main');
  });

  it('counts subagent tool calls separately from main-agent ones', async () => {
    const analysis = await analyzeFixture('agent-session.jsonl');
    const { mainAgentToolCallCount, subagentToolCallCount } = analysis.derivedFacts;

    expect(mainAgentToolCallCount).toBe(2);
    expect(subagentToolCallCount).toBe(3);
    expect(mainAgentToolCallCount + subagentToolCallCount).toBe(analysis.toolOperations.length);
    expect(mainAgentToolCallCount + subagentToolCallCount).toBe(analysis.metrics.toolCallCount);
  });

  it('summarises the observed reads, searches and commands of the child', async () => {
    const analysis = await analyzeFixture('agent-session.jsonl');
    const activity = analysis.agents[0]?.childActivity;

    expect(activity).toEqual({
      toolCallCount: 3,
      reads: ['/home/dev/demo-app/src/cache.ts', '/home/dev/demo-app/src/session.ts'],
      searches: ['/home/dev/demo-app/src'],
      modifications: [],
      commands: [],
      summaries: [
        'Searching for invalidate calls.',
        'SessionCache.invalidate is defined in src/cache.ts and called from src/session.ts.',
      ],
    });
    // The count the parent reported and the count observed in the child agree here.
    expect(activity?.toolCallCount).toBe(analysis.agents[0]?.reportedToolUseCount);
  });

  it('leaves the invocation unlinked when the child transcript is not loaded', async () => {
    const analysis = await analyzeFixtureMainOnly('agent-session.jsonl');

    expect(analysis.metadata.subagentTranscriptPaths).toEqual([]);
    expect(analysis.agents).toHaveLength(1);
    expect(analysis.agents[0]?.childTranscriptPath).toBeUndefined();
    expect(analysis.agents[0]?.childLinkDetection).toBeUndefined();
    expect(analysis.agents[0]?.childActivity).toBeUndefined();
    // The reported count survives even with no child transcript to corroborate it.
    expect(analysis.agents[0]?.reportedToolUseCount).toBe(3);

    expect(analysis.derivedFacts.mainAgentToolCallCount).toBe(2);
    expect(analysis.derivedFacts.subagentToolCallCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// summarizeChildActivity
// ---------------------------------------------------------------------------

describe('summarizeChildActivity', () => {
  it('lists each category in first-seen order and de-duplicates repeats', () => {
    const events: NormalizedEvent[] = [
      toolCall(1, 'Read', 'read', { source: 'subagent', targetPaths: ['/a.ts'] }),
      toolCall(2, 'Glob', 'search', { source: 'subagent', targetPaths: ['/src'] }),
      toolCall(3, 'Read', 'read', { source: 'subagent', targetPaths: ['/a.ts'] }),
      toolCall(4, 'Edit', 'edit', { source: 'subagent', targetPaths: ['/b.ts'] }),
      toolCall(5, 'Write', 'write', { source: 'subagent', targetPaths: ['/c.ts'] }),
      toolCall(6, 'Bash', 'shell', { source: 'subagent', command: 'pnpm   test' }),
      toolCall(7, 'Bash', 'shell', { source: 'subagent', command: 'pnpm test' }),
      toolCall(8, 'Read', 'read', { source: 'subagent', targetPaths: ['/d.ts'] }),
    ];

    expect(summarizeChildActivity(events)).toEqual({
      toolCallCount: 8,
      reads: ['/a.ts', '/d.ts'],
      searches: ['/src'],
      modifications: ['/b.ts', '/c.ts'],
      // Whitespace is collapsed before de-duplication, so both Bash calls are one entry.
      commands: ['pnpm test'],
      summaries: [],
    });
  });

  /**
   * When a search names no path, the pattern reaches this layer as `inputSummary` — the field
   * normalization derives from the tool input. The analysis layer never reads the raw input, so
   * the event is built here the way normalization would deliver it.
   */
  it('uses the stated pattern when a search names no path', () => {
    const events: NormalizedEvent[] = [
      toolCall(1, 'Grep', 'search', {
        source: 'subagent',
        input: { pattern: 'invalidate\\(' },
        inputSummary: 'invalidate\\(',
      }),
      toolCall(2, 'WebSearch', 'web', { source: 'subagent', input: { query: 'ignored' } }),
    ];

    const activity = summarizeChildActivity(events);
    expect(activity.searches).toEqual(['invalidate\\(']);
    // A web call is still a tool call even though no list names it.
    expect(activity.toolCallCount).toBe(2);
  });

  it('counts tool calls in categories it does not list', () => {
    const events: NormalizedEvent[] = [
      toolCall(1, 'mcp__github__search_code', 'mcp'),
      toolCall(2, 'Frobnicate', 'other'),
      toolCall(3, 'Skill', 'skill', { skillName: 'verify' }),
    ];

    expect(summarizeChildActivity(events)).toEqual({
      toolCallCount: 3,
      reads: [],
      searches: [],
      modifications: [],
      commands: [],
      summaries: [],
    });
  });

  it('retains at most five assistant summaries', () => {
    const events: NormalizedEvent[] = Array.from({ length: 7 }, (_unused, index) =>
      assistant(index + 1, `line ${index + 1}`),
    );

    expect(summarizeChildActivity(events).summaries).toEqual([
      'line 1',
      'line 2',
      'line 3',
      'line 4',
      'line 5',
    ]);
  });
});

// ---------------------------------------------------------------------------
// buildAgentInvocations
// ---------------------------------------------------------------------------

describe('buildAgentInvocations', () => {
  it('matches a bundle by the metadata recorded when the agent was spawned', () => {
    const call = toolCall(1, 'Agent', 'agent', {
      agentType: 'Explore',
      description: 'Trace cache invalidation',
    });
    const operations: ToolOperation[] = [{ call, result: agentResult(2) }];
    const child = bundle('/tmp/agent-a.jsonl', [assistant(10, 'done')], {
      agentId: 'a',
      meta: { description: 'Trace cache invalidation', agentType: 'Explore' },
    });

    const invocations = buildAgentInvocations(operations, [child], []);

    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.childLinkDetection).toBe('metadata-match');
    expect(invocations[0]?.childTranscriptPath).toBe('/tmp/agent-a.jsonl');
    // The bundle's id fills the invocation's, which the result never stated.
    expect(invocations[0]?.id).toBe('a');
  });

  it('pairs positionally when a single invocation and a single bundle remain', () => {
    const call = toolCall(1, 'Task', 'agent', { agentType: 'Explore' });
    const operations: ToolOperation[] = [{ call, result: agentResult(2) }];
    const child = bundle('/tmp/agent-b.jsonl', [assistant(10, 'done')]);

    const invocations = buildAgentInvocations(operations, [child], []);

    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.childLinkDetection).toBe('ordinal');
    expect(invocations[0]?.childEventCount).toBe(1);
  });

  it('reports a bundle no invocation claims as subagent activity in its own right', () => {
    const child = bundle('/tmp/agent-orphan.jsonl', [assistant(10, 'worked alone')], {
      agentId: 'orphan',
      meta: { agentType: 'Explore', description: 'unclaimed lane' },
    });

    const invocations = buildAgentInvocations([], [child], []);

    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.source).toBe('subagent');
    expect(invocations[0]?.id).toBe('orphan');
    expect(invocations[0]?.type).toBe('Explore');
    expect(invocations[0]?.description).toBe('unclaimed lane');
    expect(invocations[0]?.childTranscriptPath).toBe('/tmp/agent-orphan.jsonl');
    // Nothing was linked, so no link detection is claimed.
    expect(invocations[0]?.childLinkDetection).toBeUndefined();
    expect(invocations[0]?.sequence).toBe(10);
  });

  it('reports inline sidechain activity that no invocation covers', () => {
    const inline: NormalizedEvent[] = [
      { ...assistant(20, 'inline lane'), agentId: 'inline-1' },
      toolCall(21, 'Read', 'read', {
        source: 'subagent',
        agentId: 'inline-1',
        targetPaths: ['/inline.ts'],
      }),
    ];

    const invocations = buildAgentInvocations([], [], inline);

    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.id).toBe('inline-1');
    expect(invocations[0]?.source).toBe('subagent');
    expect(invocations[0]?.childEventCount).toBe(2);
    expect(invocations[0]?.childActivity?.reads).toEqual(['/inline.ts']);
    expect(invocations[0]?.childTranscriptPath).toBeUndefined();
  });

  it('reports sidechain lines that name no agent as activity with no identity', () => {
    const inline: NormalizedEvent[] = [
      assistant(20, 'one lane'),
      toolCall(21, 'Read', 'read', { source: 'subagent', targetPaths: ['/inline.ts'] }),
    ];

    const invocations = buildAgentInvocations([], [], inline);

    // How many lanes these lines came from is not recorded, so no agent identity is claimed.
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.id).toBeUndefined();
    expect(invocations[0]?.type).toBeUndefined();
    expect(invocations[0]?.source).toBe('subagent');
    expect(invocations[0]?.sequence).toBe(20);
    expect(invocations[0]?.childEventCount).toBe(2);
    expect(invocations[0]?.childActivity?.reads).toEqual(['/inline.ts']);
  });

  it('keeps lines that name a lane apart from lines that name none', () => {
    const inline: NormalizedEvent[] = [
      { ...assistant(20, 'named lane'), agentId: 'inline-1' },
      assistant(21, 'lane not stated'),
    ];

    const invocations = buildAgentInvocations([], [], inline);

    expect(invocations.map((invocation) => invocation.id)).toEqual(['inline-1', undefined]);
  });

  it('leaves the invocation unlinked when several bundles contain the id it stated', () => {
    const call = toolCall(1, 'Agent', 'agent', { agentType: 'Explore' });
    const operations: ToolOperation[] = [{ call, result: agentResult(2, 'explore') }];
    const first = bundle('/tmp/agent-explore-1.jsonl', [assistant(10, 'a')], {
      agentId: 'explore-1',
    });
    const second = bundle('/tmp/agent-explore-2.jsonl', [assistant(11, 'b')], {
      agentId: 'explore-2',
    });

    const invocations = buildAgentInvocations(operations, [first, second], []);

    expect(invocations[0]?.childTranscriptPath).toBeUndefined();
    expect(invocations[0]?.childLinkDetection).toBeUndefined();
    // Both bundles are still reported, as subagent activity nothing was tied to.
    expect(invocations.filter((invocation) => invocation.source === 'subagent')).toHaveLength(2);
  });

  it('takes the one bundle whose id equals the stated id over wider containment matches', () => {
    const call = toolCall(1, 'Agent', 'agent', { agentType: 'Explore' });
    const operations: ToolOperation[] = [{ call, result: agentResult(2, 'explore-1') }];
    const exact = bundle('/tmp/agent-explore-1.jsonl', [assistant(10, 'a')], {
      agentId: 'explore-1',
    });
    const wider = bundle('/tmp/agent-explore-11.jsonl', [assistant(11, 'b')], {
      agentId: 'explore-11',
    });

    const invocations = buildAgentInvocations(operations, [exact, wider], []);

    expect(invocations[0]?.childTranscriptPath).toBe('/tmp/agent-explore-1.jsonl');
    expect(invocations[0]?.childLinkDetection).toBe('agent-id');
  });

  it('leaves the invocation unlinked when several bundles record the same labels', () => {
    const call = toolCall(1, 'Agent', 'agent', {
      agentType: 'Explore',
      description: 'Trace cache invalidation',
    });
    const operations: ToolOperation[] = [{ call, result: agentResult(2) }];
    const meta = { agentType: 'Explore', description: 'Trace cache invalidation' };
    const first = bundle('/tmp/agent-a.jsonl', [assistant(10, 'a')], { agentId: 'a', meta });
    const second = bundle('/tmp/agent-b.jsonl', [assistant(11, 'b')], { agentId: 'b', meta });

    const invocations = buildAgentInvocations(operations, [first, second], []);

    expect(invocations[0]?.childTranscriptPath).toBeUndefined();
    expect(invocations[0]?.childLinkDetection).toBeUndefined();
    expect(invocations.filter((invocation) => invocation.source === 'subagent')).toHaveLength(2);
  });

  it('declines positional pairing when more than one invocation and bundle remain', () => {
    const operations: ToolOperation[] = [
      { call: toolCall(1, 'Agent', 'agent', { agentType: 'Explore' }) },
      { call: toolCall(3, 'Agent', 'agent', { agentType: 'Explore' }) },
    ];
    const first = bundle('/tmp/agent-x.jsonl', [assistant(10, 'x')], {
      agentId: 'x',
      meta: { agentType: 'Explore' },
    });
    const second = bundle('/tmp/agent-y.jsonl', [assistant(11, 'y')], {
      agentId: 'y',
      meta: { agentType: 'Explore' },
    });

    const invocations = buildAgentInvocations(operations, [first, second], []);

    // Call order and file order are not recorded as the same order, so neither pair is claimed.
    expect(invocations).toHaveLength(4);
    expect(invocations.every((invocation) => invocation.childLinkDetection === undefined)).toBe(
      true,
    );
  });

  it('declines positional pairing when the call and the sidecar name different types', () => {
    const operations: ToolOperation[] = [
      { call: toolCall(1, 'Agent', 'agent', { agentType: 'Explore' }) },
    ];
    const child = bundle('/tmp/agent-z.jsonl', [assistant(10, 'z')], {
      meta: { agentType: 'Plan' },
    });

    const invocations = buildAgentInvocations(operations, [child], []);

    expect(invocations[0]?.childLinkDetection).toBeUndefined();
    expect(invocations).toHaveLength(2);
  });

  it('orders every invocation by sequence', () => {
    const first = toolCall(1, 'Agent', 'agent', { agentType: 'Explore' });
    const operations: ToolOperation[] = [{ call: first, result: agentResult(2, 'explore-9') }];
    const claimed = bundle('/tmp/agent-explore-9.jsonl', [assistant(30, 'claimed')], {
      agentId: 'explore-9',
    });
    const unclaimed = bundle('/tmp/agent-other.jsonl', [assistant(5, 'earlier')], {
      agentId: 'other',
    });

    const invocations = buildAgentInvocations(operations, [claimed, unclaimed], []);

    expect(invocations.map((invocation) => invocation.sequence)).toEqual([1, 5]);
    expect(invocations[0]?.childLinkDetection).toBe('agent-id');
    expect(invocations[1]?.childLinkDetection).toBeUndefined();
  });

  it('ignores operations that are not agent calls', () => {
    const operations: ToolOperation[] = [
      { call: toolCall(1, 'Read', 'read', { targetPaths: ['/a.ts'] }) },
      { call: toolCall(2, 'Bash', 'shell', { command: 'pnpm test' }) },
    ];
    expect(operations.map((operation) => operation.call).every(isToolCall)).toBe(true);
    expect(buildAgentInvocations(operations, [], [])).toEqual([]);
  });
});
