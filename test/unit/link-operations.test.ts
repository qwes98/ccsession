/**
 * Unit tests for `src/analysis/link-operations.ts`.
 *
 * The contract is that neither half of a pair is ever dropped: a call with no result still
 * becomes an operation, and a result with no call — including one that carried no `toolUseId`
 * at all — is returned as an orphan. Both directions are asserted here.
 *
 * Uses the existing `test/fixtures/unknown-events.jsonl`; adds no fixture.
 */
import { describe, expect, it } from 'vitest';

import { linkOperations } from '../../src/analysis/link-operations.js';
import type {
  NormalizedEvent,
  SystemEvent,
  ToolCallEvent,
  ToolResultEvent,
  UserPromptEvent,
} from '../../src/domain/events.js';
import { parseTranscript } from '../../src/parser/claude-parser.js';
import { fixturePath } from '../helpers/fixtures.js';

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

function call(sequence: number, toolUseId?: string): ToolCallEvent {
  const event: ToolCallEvent = {
    id: `call-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'tool_call',
    toolName: 'Read',
    category: 'read',
    input: {},
  };
  if (toolUseId !== undefined) event.toolUseId = toolUseId;
  return event;
}

function result(sequence: number, toolUseId?: string): ToolResultEvent {
  const event: ToolResultEvent = {
    id: `result-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'tool_result',
  };
  if (toolUseId !== undefined) event.toolUseId = toolUseId;
  return event;
}

function prompt(sequence: number): UserPromptEvent {
  return {
    id: `prompt-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'user_prompt',
    text: 'go',
    detection: 'plain_text',
  };
}

function system(sequence: number): SystemEvent {
  return {
    id: `system-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'system',
  };
}

function ids(events: NormalizedEvent[]): string[] {
  return events.map((event) => event.id);
}

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------

describe('linkOperations pairing', () => {
  it('pairs a call with the result carrying the same toolUseId', () => {
    const { operations, orphanResults } = linkOperations([call(1, 'use-a'), result(2, 'use-a')]);

    expect(operations).toHaveLength(1);
    expect(operations[0]?.call.id).toBe('call-1');
    expect(operations[0]?.result?.id).toBe('result-2');
    expect(orphanResults).toEqual([]);
  });

  it('pairs each call with its own result when several are interleaved', () => {
    const { operations, orphanResults } = linkOperations([
      call(1, 'use-a'),
      call(2, 'use-b'),
      result(3, 'use-b'),
      result(4, 'use-a'),
    ]);

    expect(operations.map((operation) => operation.call.toolUseId)).toEqual(['use-a', 'use-b']);
    expect(operations.map((operation) => operation.result?.id)).toEqual(['result-4', 'result-3']);
    expect(orphanResults).toEqual([]);
  });

  it('orders operations by call sequence regardless of input order', () => {
    const { operations } = linkOperations([
      call(9, 'use-c'),
      result(10, 'use-c'),
      call(3, 'use-a'),
      call(6, 'use-b'),
    ]);

    expect(operations.map((operation) => operation.call.sequence)).toEqual([3, 6, 9]);
  });

  it('ignores events that are neither tool calls nor tool results', () => {
    const { operations, orphanResults } = linkOperations([
      prompt(1),
      call(2, 'use-a'),
      system(3),
      result(4, 'use-a'),
    ]);

    expect(operations).toHaveLength(1);
    expect(orphanResults).toEqual([]);
  });

  it('returns nothing for an empty event list', () => {
    expect(linkOperations([])).toEqual({ operations: [], orphanResults: [] });
  });
});

// ---------------------------------------------------------------------------
// Calls without results
// ---------------------------------------------------------------------------

describe('linkOperations calls without results', () => {
  it('keeps a call whose result never arrived, with no result field', () => {
    const { operations, orphanResults } = linkOperations([call(1, 'use-a')]);

    expect(operations).toHaveLength(1);
    expect(operations[0]?.call.id).toBe('call-1');
    expect(operations[0]).not.toHaveProperty('result');
    expect(orphanResults).toEqual([]);
  });

  it('keeps a call that carried no toolUseId, unpaired', () => {
    const { operations, orphanResults } = linkOperations([call(1), result(2, 'use-a')]);

    expect(operations).toHaveLength(1);
    expect(operations[0]).not.toHaveProperty('result');
    expect(ids(orphanResults)).toEqual(['result-2']);
  });

  it('does not pair a call with a result whose toolUseId differs', () => {
    const { operations, orphanResults } = linkOperations([call(1, 'use-a'), result(2, 'use-b')]);

    expect(operations[0]).not.toHaveProperty('result');
    expect(ids(orphanResults)).toEqual(['result-2']);
  });
});

// ---------------------------------------------------------------------------
// Orphan results
// ---------------------------------------------------------------------------

describe('linkOperations orphan results', () => {
  it('reports a result whose call is absent from the transcript', () => {
    const { operations, orphanResults } = linkOperations([result(5, 'use-missing')]);

    expect(operations).toEqual([]);
    expect(ids(orphanResults)).toEqual(['result-5']);
  });

  it('reports a result that carried no toolUseId', () => {
    const { operations, orphanResults } = linkOperations([call(1, 'use-a'), result(2)]);

    expect(operations[0]).not.toHaveProperty('result');
    expect(ids(orphanResults)).toEqual(['result-2']);
  });

  it('reports a result whose toolUseId is an empty string', () => {
    const { orphanResults } = linkOperations([call(1, 'use-a'), result(2, '')]);

    expect(ids(orphanResults)).toEqual(['result-2']);
  });

  it('orders orphans by sequence, mixing unidentified and unmatched results', () => {
    const { orphanResults } = linkOperations([
      result(8, 'use-missing'),
      result(2),
      result(5, ''),
      result(11, 'use-also-missing'),
    ]);

    expect(orphanResults.map((event) => event.sequence)).toEqual([2, 5, 8, 11]);
  });

  it('does not consume a claimed result twice', () => {
    const { operations, orphanResults } = linkOperations([
      call(1, 'use-a'),
      result(2, 'use-a'),
      result(3, 'use-a'),
    ]);

    expect(operations).toHaveLength(1);
    expect(operations[0]?.result?.id).toBe('result-2');
    expect(ids(orphanResults)).toEqual(['result-3']);
  });

  it('pairs repeated ids in observed order and orphans the surplus', () => {
    const { operations, orphanResults } = linkOperations([
      call(1, 'use-a'),
      result(2, 'use-a'),
      call(3, 'use-a'),
      result(4, 'use-a'),
      result(6, 'use-a'),
    ]);

    expect(operations.map((operation) => operation.result?.id)).toEqual(['result-2', 'result-4']);
    expect(ids(orphanResults)).toEqual(['result-6']);
  });
});

// ---------------------------------------------------------------------------
// Through the parser
// ---------------------------------------------------------------------------

describe('linkOperations on the unknown-events fixture', () => {
  it('keeps the unmatched result as an orphan and the unanswered call as an operation', async () => {
    const parsed = await parseTranscript(fixturePath('unknown-events.jsonl'), { source: 'main' });
    const { operations, orphanResults } = linkOperations(parsed.events);

    expect(operations.map((operation) => operation.call.toolName)).toEqual(['Frobnicate', 'Edit']);
    expect(operations[0]?.result?.toolUseId).toBe('unknown-use-01');
    expect(operations[1]).not.toHaveProperty('result');

    expect(orphanResults).toHaveLength(1);
    expect(orphanResults[0]?.toolUseId).toBe('unknown-use-missing');
  });

  it('accounts for every tool event exactly once', async () => {
    const parsed = await parseTranscript(fixturePath('unknown-events.jsonl'), { source: 'main' });
    const { operations, orphanResults } = linkOperations(parsed.events);

    const callCount = parsed.events.filter((event) => event.kind === 'tool_call').length;
    const resultCount = parsed.events.filter((event) => event.kind === 'tool_result').length;
    const pairedResults = operations.filter((operation) => operation.result !== undefined).length;

    expect(operations).toHaveLength(callCount);
    expect(pairedResults + orphanResults.length).toBe(resultCount);
  });
});
