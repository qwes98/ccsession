/**
 * Unit tests for `src/parser/claude-parser.ts`.
 *
 * Fixtures: only pre-existing files under `test/fixtures/` are read (`simple-session.jsonl`,
 * `malformed-session.jsonl`, `unknown-events.jsonl`, `not-a-transcript.jsonl`, plus the other
 * committed transcripts for the detection table). In-memory `RawLine[]` inputs are built inline
 * and fed through `parseLines`; no new files are added to the fixture directory.
 */
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type {
  AssistantMessageEvent,
  NormalizedEvent,
  ToolCallEvent,
  UnknownEvent,
  UserPromptEvent,
} from '../../src/domain/events.js';
import {
  looksLikeClaudeTranscript,
  parseLines,
  parseTranscript,
} from '../../src/parser/claude-parser.js';
import { readJsonlHead } from '../../src/parser/jsonl-reader.js';
import type { RawLine, RawTranscriptLine } from '../../src/parser/raw-types.js';
import { fixturePath, withTempDir } from '../helpers/fixtures.js';

/** Index an array without a non-null assertion, failing loudly when the item is missing. */
function at<T>(items: readonly T[], index: number): T {
  const value = items[index];
  if (value === undefined) throw new Error(`expected an item at index ${index}`);
  return value;
}

/** The single event with `id`, so assertions do not depend on positional indexes. */
function byId(events: readonly NormalizedEvent[], id: string): NormalizedEvent {
  const matches = events.filter((event) => event.id === id);
  if (matches.length !== 1) {
    throw new Error(`expected exactly one event with id ${id}, found ${matches.length}`);
  }
  return at(matches, 0);
}

function ofKind<K extends NormalizedEvent['kind']>(
  events: readonly NormalizedEvent[],
  kind: K,
): Extract<NormalizedEvent, { kind: K }>[] {
  return events.filter(
    (event): event is Extract<NormalizedEvent, { kind: K }> => event.kind === kind,
  );
}

/** Wrap an inline object as a raw line without repeating the cast at every call site. */
function rawLine(lineNumber: number, value: Record<string, unknown>): RawLine {
  return { lineNumber, value: value as RawTranscriptLine };
}

describe('parseTranscript — simple-session fixture', () => {
  it('records exactly one user prompt and captures the assistant text', async () => {
    const { events, warnings } = await parseTranscript(fixturePath('simple-session.jsonl'));

    expect(warnings).toEqual([]);

    const prompts = ofKind(events, 'user_prompt');
    expect(prompts).toHaveLength(1);
    expect(at(prompts, 0).text).toBe('What does this project do?');
    expect(at(prompts, 0).detection).toBe('origin_field');
    expect(at(prompts, 0).id).toBe('simple-01');

    const messages = ofKind(events, 'assistant_message');
    expect(messages).toHaveLength(1);
    expect(at(messages, 0).text).toBe(
      'demo-app is an HTTP service with a login route in src/auth.ts and a session store in src/session.ts.',
    );
    expect(at(messages, 0).model).toBe('claude-sonnet-4-6');
  });

  it('carries the transcript envelope onto every event', async () => {
    const { events } = await parseTranscript(fixturePath('simple-session.jsonl'));

    for (const event of events) {
      expect(event.sessionId).toBe('sess-simple-0001');
      expect(event.cwd).toBe('/home/dev/demo-app');
      expect(event.source).toBe('main');
      expect(event.origin).toBe('transcript');
      expect(event.timestamp).toMatch(/^2026-08-30T10:00:0\d\.000Z$/);
    }
  });

  it('produces no prompt for the isMeta / turnCompanion injected line', async () => {
    const { events, warnings } = await parseTranscript(fixturePath('simple-session.jsonl'));

    // Line 3 of the fixture is an injected <system-reminder> marked isMeta + turnCompanion.
    expect(events.map((event) => event.id)).not.toContain('simple-03');
    expect(events).toHaveLength(2);
    expect(warnings).toEqual([]);
  });

  it('produces no event and no warning for an attachment line', async () => {
    const { events, warnings } = await parseTranscript(fixturePath('simple-session.jsonl'));

    // Line 2 of the fixture is a control-type `attachment` line.
    expect(events.map((event) => event.id)).not.toContain('simple-02');
    expect(events.map((event) => event.rawType)).toEqual(['user', 'assistant']);
    expect(warnings).toEqual([]);
  });

  it('drops every control line type without warning', () => {
    const controlTypes = [
      'agent-name',
      'ai-title',
      'artifact-autoreact-ledger',
      'artifact-comment-monitor',
      'atis-latch',
      'attachment',
      'bridge-session',
      'cost-state',
      'file-history-delta',
      'file-history-snapshot',
      'fork-context-ref',
      'frame-link',
      'last-prompt',
      'mode',
      'permission-mode',
      'queue-operation',
      'result',
      'started',
      'summary',
    ];
    const lines = controlTypes.map((type, index) =>
      rawLine(index + 1, { type, uuid: `control-${index}`, sessionId: 'sess-control' }),
    );

    const { events, warnings } = parseLines(lines);

    expect(events).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

describe('parseTranscript — malformed-session fixture', () => {
  it('records one warning per unusable line and none for the blank line', async () => {
    const file = fixturePath('malformed-session.jsonl');
    const { warnings } = await parseTranscript(file);

    expect(warnings.map((warning) => warning.line)).toEqual([2, 4, 7]);
    expect(at(warnings, 0).reason).toMatch(/^invalid JSON/);
    expect(at(warnings, 1).reason).toBe('expected a JSON object, found number');
    expect(at(warnings, 2).reason).toBe('expected a JSON object, found array');
    for (const warning of warnings) expect(warning.path).toBe(file);
  });

  it('still yields every valid event around the bad lines', async () => {
    const { events } = await parseTranscript(fixturePath('malformed-session.jsonl'));

    expect(events.map((event) => [event.id, event.kind])).toEqual([
      ['malformed-01', 'user_prompt'],
      ['malformed-02', 'tool_call'],
      ['malformed-03', 'tool_result'],
      ['malformed-04', 'assistant_message'],
    ]);

    const prompt = byId(events, 'malformed-01') as UserPromptEvent;
    expect(prompt.text).toBe('Read the notes file.');

    const call = byId(events, 'malformed-02') as ToolCallEvent;
    expect(call.toolName).toBe('Read');
    expect(call.category).toBe('read');
    expect(call.toolUseId).toBe('malformed-use-01');
    expect(call.targetPaths).toEqual(['/home/dev/demo-app/docs/notes.md']);

    const message = byId(events, 'malformed-04') as AssistantMessageEvent;
    expect(message.text).toBe('The notes point at src/auth.ts for the login route.');
  });

  it('keeps sequence numbers dense and gap-free across the skipped lines', async () => {
    const { events } = await parseTranscript(fixturePath('malformed-session.jsonl'));

    // Skipped physical lines consume no sequence numbers; only emitted events do.
    expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4]);
  });
});

describe('parseTranscript — unknown-events fixture', () => {
  it('turns unrecognized top-level types into unknown events with a preview', async () => {
    const { events, warnings } = await parseTranscript(fixturePath('unknown-events.jsonl'));

    expect(warnings.map((warning) => [warning.line, warning.reason])).toEqual([
      [1, 'unrecognized line type "cosmic-ray-ledger"'],
      [7, 'unrecognized line type "thermal-latch"'],
      [8, 'line has no type field'],
    ]);

    const ledger = byId(events, 'unknown-01') as UnknownEvent;
    expect(ledger.kind).toBe('unknown');
    expect(ledger.rawType).toBe('cosmic-ray-ledger');
    expect(ledger.rawPreview).toMatchObject({ type: 'cosmic-ray-ledger', uuid: 'unknown-01' });

    const latch = byId(events, 'unknown-07') as UnknownEvent;
    expect(latch.rawType).toBe('thermal-latch');
    expect(latch.rawPreview).toMatchObject({ latch: 'open' });
  });

  it('keeps a typeless line as an unknown event with no rawType', async () => {
    const { events } = await parseTranscript(fixturePath('unknown-events.jsonl'));

    const typeless = byId(events, 'unknown-08') as UnknownEvent;
    expect(typeless.kind).toBe('unknown');
    expect(typeless.rawType).toBeUndefined();
    expect(typeless.timestamp).toBe('2026-08-30T16:00:07.000Z');
  });

  it('collapses nested values in a raw preview so bulk data cannot ride along', async () => {
    const { events } = await parseTranscript(fixturePath('unknown-events.jsonl'));

    const ledger = byId(events, 'unknown-01') as UnknownEvent;
    expect((ledger.rawPreview as Record<string, unknown>).ledger).toBe('[object]');

    const typeless = byId(events, 'unknown-08') as UnknownEvent;
    expect((typeless.rawPreview as Record<string, unknown>).message).toBe('[object]');
  });

  it('normalizes a tool call whose name has no category rule', async () => {
    const { events } = await parseTranscript(fixturePath('unknown-events.jsonl'));

    const call = byId(events, 'unknown-03#1') as ToolCallEvent;
    expect(call.toolName).toBe('Frobnicate');
    expect(call.category).toBe('other');
    expect(call.input).toEqual({ widget: 'left', turns: 3 });
  });

  it('keeps a tool call whose input is not an object, with no target paths', async () => {
    const { events } = await parseTranscript(fixturePath('unknown-events.jsonl'));

    const call = byId(events, 'unknown-06') as ToolCallEvent;
    expect(call.toolName).toBe('Edit');
    expect(call.category).toBe('edit');
    expect(call.input).toBe('/home/dev/demo-app/src/auth.ts');
    expect(call.targetPaths).toBeUndefined();
  });

  it('keeps a tool result whose call is absent from the file', async () => {
    const { events } = await parseTranscript(fixturePath('unknown-events.jsonl'));

    const orphan = byId(events, 'unknown-05');
    expect(orphan.kind).toBe('tool_result');
    expect(ofKind(events, 'tool_result').map((event) => event.toolUseId)).toContain(
      'unknown-use-missing',
    );
  });

  it('splits a multi-block assistant line into distinct ids and sequences', async () => {
    const { events } = await parseTranscript(fixturePath('unknown-events.jsonl'));

    const text = byId(events, 'unknown-03');
    const call = byId(events, 'unknown-03#1');
    expect(text.kind).toBe('assistant_message');
    expect(call.kind).toBe('tool_call');
    expect(call.sequence).toBe(text.sequence + 1);
  });
});

describe('parseTranscript — sequencing and stamping', () => {
  it('numbers events from 1 by default, strictly increasing', async () => {
    const { events } = await parseTranscript(fixturePath('unknown-events.jsonl'));

    expect(at(events, 0).sequence).toBe(1);
    for (let i = 1; i < events.length; i += 1) {
      expect(at(events, i).sequence).toBeGreaterThan(at(events, i - 1).sequence);
    }
    expect(events.map((event) => event.sequence)).toEqual(events.map((_, index) => index + 1));
  });

  it('starts at `startSequence` when one is supplied', async () => {
    const { events } = await parseTranscript(fixturePath('unknown-events.jsonl'), {
      startSequence: 100,
    });

    expect(at(events, 0).sequence).toBe(100);
    expect(events.map((event) => event.sequence)).toEqual(events.map((_, index) => 100 + index));
  });

  it('lets two files share one ordering by continuing the sequence', async () => {
    const first = await parseTranscript(fixturePath('simple-session.jsonl'));
    const last = at(first.events, first.events.length - 1).sequence;
    const second = await parseTranscript(fixturePath('malformed-session.jsonl'), {
      startSequence: last + 1,
    });

    expect(at(second.events, 0).sequence).toBe(last + 1);
  });

  it('stamps source and agentId on every event when asked', async () => {
    const { events } = await parseTranscript(fixturePath('simple-session.jsonl'), {
      source: 'subagent',
      agentId: 'explore-9',
    });

    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(event.source).toBe('subagent');
      expect(event.agentId).toBe('explore-9');
    }
  });

  it('marks an isSidechain line as subagent activity inside a main transcript', () => {
    const { events } = parseLines([
      rawLine(1, {
        type: 'user',
        uuid: 'main-1',
        origin: { kind: 'human' },
        message: { role: 'user', content: 'main lane' },
      }),
      rawLine(2, {
        type: 'assistant',
        uuid: 'side-1',
        isSidechain: true,
        agentId: 'explore-1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'sidechain lane' }] },
      }),
    ]);

    expect(events.map((event) => [event.id, event.source, event.agentId])).toEqual([
      ['main-1', 'main', undefined],
      ['side-1', 'subagent', 'explore-1'],
    ]);
  });

  it('synthesizes an id from the line number when the line has no uuid', () => {
    const { events } = parseLines([
      rawLine(7, {
        type: 'user',
        origin: { kind: 'human' },
        message: { role: 'user', content: 'no uuid here' },
      }),
    ]);

    expect(at(events, 0).id).toBe('line-7');
  });
});

describe('parseLines', () => {
  it('produces the same events as parseTranscript for equivalent input', async () => {
    const streamed = await parseTranscript(fixturePath('simple-session.jsonl'));
    const head = await readJsonlHead(fixturePath('simple-session.jsonl'), 10);
    const inMemory = parseLines(
      head.map((value, index) => rawLine(index + 1, value as Record<string, unknown>)),
    );

    expect(inMemory.events).toEqual(streamed.events);
  });

  it('records warnings without a path, because there is no file', () => {
    const { events, warnings } = parseLines([rawLine(1, { type: 'user' })]);

    expect(events).toEqual([]);
    expect(warnings).toEqual([{ line: 1, reason: 'user line has no message' }]);
  });

  it('warns when an assistant line carries no message', () => {
    const { events, warnings } = parseLines([rawLine(3, { type: 'assistant', uuid: 'a-1' })]);

    expect(events).toEqual([]);
    expect(warnings).toEqual([{ line: 3, reason: 'assistant line has no message' }]);
  });

  it('contains a normalization failure as a warning plus an unknown event', () => {
    const value = { type: 'user', uuid: 'boom-1', timestamp: '2026-08-30T10:00:00.000Z' };
    // A line whose `message` cannot be read at all — the harshest shape failure available.
    Object.defineProperty(value, 'message', {
      enumerable: true,
      get(): never {
        throw new Error('exploding getter');
      },
    });

    const { events, warnings } = parseLines([
      rawLine(1, value),
      rawLine(2, {
        type: 'user',
        uuid: 'after-1',
        origin: { kind: 'human' },
        message: { role: 'user', content: 'the read continues' },
      }),
    ]);

    expect(warnings).toEqual([{ line: 1, reason: 'could not normalize line: exploding getter' }]);

    const failed = byId(events, 'boom-1') as UnknownEvent;
    expect(failed.kind).toBe('unknown');
    expect(failed.rawType).toBe('user');
    expect(failed.sequence).toBe(1);
    expect(typeof failed.rawPreview).toBe('string');

    // Parsing carries on past the failure.
    const survivor = byId(events, 'after-1') as UserPromptEvent;
    expect(survivor.text).toBe('the read continues');
    expect(survivor.sequence).toBe(2);
  });

  it('normalizes a system line into a system event', () => {
    const { events, warnings } = parseLines([
      rawLine(1, {
        type: 'system',
        uuid: 'sys-1',
        subtype: 'hook_result',
        content: 'hook   success:\n  Success',
      }),
    ]);

    expect(warnings).toEqual([]);
    const event = at(events, 0);
    expect(event.kind).toBe('system');
    expect(event).toMatchObject({ subtype: 'hook_result', text: 'hook success: Success' });
  });

  it('returns empty results for an empty input', () => {
    expect(parseLines([])).toEqual({ events: [], warnings: [] });
  });
});

describe('parseTranscript — failure containment', () => {
  it('rejects with an error naming the path when the file is missing', async () => {
    await withTempDir(async (dir) => {
      const missing = path.join(dir, 'absent.jsonl');
      await expect(parseTranscript(missing)).rejects.toThrow(
        new RegExp(
          `Cannot read transcript file: ${missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
        ),
      );
    });
  });

  it('parses a file of unrelated JSONL without throwing', async () => {
    const { events, warnings } = await parseTranscript(fixturePath('not-a-transcript.jsonl'));

    expect(events).toHaveLength(4);
    expect(events.every((event) => event.kind === 'unknown')).toBe(true);
    expect(warnings.map((warning) => warning.reason)).toEqual([
      'line has no type field',
      'line has no type field',
      'line has no type field',
      'line has no type field',
    ]);
  });
});

describe('looksLikeClaudeTranscript', () => {
  it('accepts the head of every committed transcript fixture', async () => {
    const transcripts = [
      'simple-session.jsonl',
      'tool-session.jsonl',
      'agent-session.jsonl',
      'skill-session.jsonl',
      'mcp-session.jsonl',
      'malformed-session.jsonl',
      'unknown-events.jsonl',
    ];

    for (const name of transcripts) {
      const head = await readJsonlHead(fixturePath(name), 5);
      expect(head.length).toBeGreaterThan(0);
      expect(looksLikeClaudeTranscript(head)).toBe(true);
    }
  });

  it('rejects well-formed JSONL that is not a transcript', async () => {
    const head = await readJsonlHead(fixturePath('not-a-transcript.jsonl'), 10);

    expect(head).toHaveLength(4);
    expect(looksLikeClaudeTranscript(head)).toBe(false);
  });

  it('rejects an empty head and non-object values', () => {
    expect(looksLikeClaudeTranscript([])).toBe(false);
    expect(looksLikeClaudeTranscript(['{"type":"user"}', 42, null, ['user']])).toBe(false);
  });

  it('requires a message line to carry session or message context', () => {
    expect(looksLikeClaudeTranscript([{ type: 'user' }])).toBe(false);
    expect(looksLikeClaudeTranscript([{ type: 'user', message: { role: 'user' } }])).toBe(true);
    expect(looksLikeClaudeTranscript([{ type: 'assistant', uuid: 'a-1' }])).toBe(true);
    expect(looksLikeClaudeTranscript([{ type: 'system', sessionId: 's-1' }])).toBe(true);
  });

  it('accepts a distinctive control line on its own', () => {
    expect(looksLikeClaudeTranscript([{ type: 'last-prompt' }])).toBe(true);
    expect(looksLikeClaudeTranscript([{ type: 'file-history-snapshot' }])).toBe(true);
  });

  it('accepts a generic control line only when it is session-scoped', () => {
    expect(looksLikeClaudeTranscript([{ type: 'summary' }])).toBe(false);
    expect(looksLikeClaudeTranscript([{ type: 'summary', leafUuid: 'l-1' }])).toBe(true);
    expect(looksLikeClaudeTranscript([{ type: 'result' }])).toBe(false);
    expect(looksLikeClaudeTranscript([{ type: 'result', sessionId: 's-1' }])).toBe(true);
  });

  it('accepts an unknown line type only when it wears the session envelope', () => {
    expect(
      looksLikeClaudeTranscript([
        {
          type: 'brand-new-type',
          sessionId: 's-1',
          uuid: 'u-1',
          timestamp: '2026-01-01T00:00:00Z',
        },
      ]),
    ).toBe(true);
    expect(looksLikeClaudeTranscript([{ type: 'brand-new-type', sessionId: 's-1' }])).toBe(false);
    expect(
      looksLikeClaudeTranscript([{ type: 'brand-new-type', uuid: 'u-1', cwd: '/x', version: '1' }]),
    ).toBe(false);
  });

  it('accepts a head where only a later line carries the signal', () => {
    expect(
      looksLikeClaudeTranscript([
        { a: 1 },
        { b: 2 },
        { type: 'user', message: { role: 'user', content: 'hi' } },
      ]),
    ).toBe(true);
  });
});
