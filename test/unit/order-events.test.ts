/**
 * Unit tests for `src/analysis/order-events.ts`.
 *
 * A subagent runs concurrently with the main agent, and its transcript is a separate file, so
 * numbering one file after another would report all subagent work as happening after all main
 * work. This module merges the lanes by observed timestamp and renumbers. The tests pin the
 * four rules that make the merge legible: timestamped lanes interleave, an untimed event stays
 * beside its lane neighbours, a lane with no timestamps at all goes last in file order, and the
 * result is a dense 1..N run.
 */
import { describe, expect, it } from 'vitest';

import { orderEventsChronologically } from '../../src/analysis/order-events.js';
import type {
  AssistantMessageEvent,
  EventSource,
  NormalizedEvent,
} from '../../src/domain/events.js';

/** An event carrying only what the ordering reads: an id, a lane, and maybe a timestamp. */
function event(id: string, timestamp?: string, source: EventSource = 'main'): NormalizedEvent {
  const built: AssistantMessageEvent = {
    id,
    // Deliberately not 1-based: the merge assigns the real sequence numbers.
    sequence: 0,
    source,
    origin: 'transcript',
    kind: 'assistant_message',
    text: id,
  };
  if (timestamp !== undefined) built.timestamp = timestamp;
  return built;
}

/** `2026-08-30T10:00:SS.000Z`, so the cases read as clock offsets. */
function at(second: number): string {
  return `2026-08-30T10:00:${String(second).padStart(2, '0')}.000Z`;
}

function ids(events: NormalizedEvent[]): string[] {
  return events.map((e) => e.id);
}

describe('orderEventsChronologically interleaving', () => {
  it('interleaves a subagent lane whose timestamps fall inside the main lane span', () => {
    const main = [event('m1', at(0)), event('m2', at(2)), event('m3', at(4))];
    const sub = [event('s1', at(1), 'subagent'), event('s2', at(3), 'subagent')];

    const { ordered } = orderEventsChronologically([main, sub]);

    expect(ids(ordered)).toEqual(['m1', 's1', 'm2', 's2', 'm3']);
  });

  it('does not append the subagent lane wholesale after the main lane', () => {
    const main = [event('m1', at(0)), event('m2', at(10))];
    const sub = [event('s1', at(5), 'subagent')];

    const { ordered } = orderEventsChronologically([main, sub]);

    expect(ids(ordered)).toEqual(['m1', 's1', 'm2']);
    expect(ids(ordered)).not.toEqual(['m1', 'm2', 's1']);
  });

  it('interleaves three lanes by timestamp', () => {
    const a = [event('a1', at(0)), event('a2', at(6))];
    const b = [event('b1', at(2), 'subagent')];
    const c = [event('c1', at(4), 'subagent'), event('c2', at(8), 'subagent')];

    const { ordered } = orderEventsChronologically([a, b, c]);

    expect(ids(ordered)).toEqual(['a1', 'b1', 'c1', 'a2', 'c2']);
  });

  /**
   * A transcript is append-only, so within one file the recorded order IS the order things
   * happened. A timestamp that goes backwards is a clock artefact, not evidence that the events
   * occurred in the other order — and reordering a lane could separate a tool call from the
   * result that answers it. File order therefore wins inside a lane.
   */
  it('keeps file order within a lane even when its timestamps regress', () => {
    const main = [event('late', at(9)), event('early', at(1))];

    const { ordered } = orderEventsChronologically([main]);

    expect(ids(ordered)).toEqual(['late', 'early']);
  });

  it('never places a tool result before the call it answers, despite a regressing timestamp', () => {
    const main = [event('call', at(9)), event('result', at(1))];
    const other = [event('other', at(5), 'subagent')];

    const { ordered } = orderEventsChronologically([main, other]);

    expect(ordered.findIndex((e) => e.id === 'call')).toBeLessThan(
      ordered.findIndex((e) => e.id === 'result'),
    );
  });

  it('keeps file order for events recorded at the same instant in one lane', () => {
    const main = [event('m1', at(3)), event('m2', at(3)), event('m3', at(3))];

    const { ordered } = orderEventsChronologically([main]);

    expect(ids(ordered)).toEqual(['m1', 'm2', 'm3']);
  });

  it('puts the earlier lane first when two lanes share an instant', () => {
    const main = [event('m1', at(3))];
    const sub = [event('s1', at(3), 'subagent')];

    expect(ids(orderEventsChronologically([main, sub]).ordered)).toEqual(['m1', 's1']);
    expect(ids(orderEventsChronologically([sub, main]).ordered)).toEqual(['s1', 'm1']);
  });
});

describe('orderEventsChronologically untimed events', () => {
  it('keeps an untimed event beside the lane neighbour before it', () => {
    const main = [event('m1', at(0)), event('m-untimed'), event('m3', at(10))];
    const sub = [event('s1', at(5), 'subagent')];

    const { ordered } = orderEventsChronologically([main, sub]);

    expect(ids(ordered)).toEqual(['m1', 'm-untimed', 's1', 'm3']);
  });

  it('uses the following timestamp for an untimed event with nothing before it', () => {
    const main = [event('m-untimed'), event('m2', at(10))];
    const sub = [event('s1', at(5), 'subagent')];

    const { ordered } = orderEventsChronologically([main, sub]);

    expect(ids(ordered)).toEqual(['s1', 'm-untimed', 'm2']);
  });

  it('keeps a run of untimed events together in file order', () => {
    const main = [event('m1', at(0)), event('u1'), event('u2'), event('u3'), event('m5', at(20))];
    const sub = [event('s1', at(10), 'subagent')];

    const { ordered } = orderEventsChronologically([main, sub]);

    expect(ids(ordered)).toEqual(['m1', 'u1', 'u2', 'u3', 's1', 'm5']);
  });

  it('treats a timestamp that is not ISO-8601 as no timestamp at all', () => {
    const main = [event('m1', at(0)), event('m-bad', 'yesterday afternoon'), event('m3', at(10))];
    const sub = [event('s1', at(5), 'subagent')];

    const { ordered } = orderEventsChronologically([main, sub]);

    expect(ids(ordered)).toEqual(['m1', 'm-bad', 's1', 'm3']);
  });
});

describe('orderEventsChronologically lanes with no timestamps', () => {
  it('places a lane with no timestamps last, in file order', () => {
    const main = [event('m1', at(0)), event('m2', at(2))];
    const sub = [event('s1', undefined, 'subagent'), event('s2', undefined, 'subagent')];

    const { ordered } = orderEventsChronologically([main, sub]);

    expect(ids(ordered)).toEqual(['m1', 'm2', 's1', 's2']);
  });

  it('places an untimed lane after every timestamped event even when it is listed first', () => {
    const untimed = [event('u1'), event('u2')];
    const timed = [event('t1', at(1), 'subagent'), event('t2', at(2), 'subagent')];

    const { ordered } = orderEventsChronologically([untimed, timed]);

    expect(ids(ordered)).toEqual(['t1', 't2', 'u1', 'u2']);
  });

  it('keeps two untimed lanes in lane order, each in file order', () => {
    const first = [event('a1'), event('a2')];
    const second = [event('b1', undefined, 'subagent'), event('b2', undefined, 'subagent')];

    const { ordered } = orderEventsChronologically([first, second]);

    expect(ids(ordered)).toEqual(['a1', 'a2', 'b1', 'b2']);
  });
});

describe('orderEventsChronologically renumbering', () => {
  it('returns a dense 1..N run of sequence numbers', () => {
    const main = [event('m1', at(0)), event('m2'), event('m3', at(6))];
    const sub = [event('s1', at(3), 'subagent'), event('s2', undefined, 'subagent')];

    const { ordered } = orderEventsChronologically([main, sub]);

    expect(ordered.map((e) => e.sequence)).toEqual([1, 2, 3, 4, 5]);
  });

  it('renumbers from 1 even when every input event carried the same sequence', () => {
    const main = [event('m1', at(0)), event('m2', at(1))];

    const { ordered } = orderEventsChronologically([main]);

    expect(ordered.map((e) => e.sequence)).toEqual([1, 2]);
  });

  it('gives every lane the same renumbered events, grouped by lane', () => {
    const main = [event('m1', at(0)), event('m2', at(4))];
    const sub = [event('s1', at(2), 'subagent')];

    const { ordered, lanes } = orderEventsChronologically([main, sub]);

    expect(lanes).toHaveLength(2);
    expect(ids(lanes[0] ?? [])).toEqual(['m1', 'm2']);
    expect(ids(lanes[1] ?? [])).toEqual(['s1']);
    expect((lanes[0] ?? []).map((e) => e.sequence)).toEqual([1, 3]);
    expect((lanes[1] ?? []).map((e) => e.sequence)).toEqual([2]);
    // The lanes hold the same objects the ordered stream holds, not copies of copies.
    expect(lanes[0]?.[0]).toBe(ordered[0]);
    expect(lanes[1]?.[0]).toBe(ordered[1]);
  });

  it('keeps every other field of an event unchanged', () => {
    const main = [event('m1', at(0), 'subagent')];

    const { ordered } = orderEventsChronologically([main]);

    expect(ordered[0]).toEqual({
      id: 'm1',
      sequence: 1,
      source: 'subagent',
      origin: 'transcript',
      kind: 'assistant_message',
      text: 'm1',
      timestamp: at(0),
    });
  });

  it('does not mutate the input events', () => {
    const original = event('m1', at(0));
    const { ordered } = orderEventsChronologically([[original]]);

    expect(original.sequence).toBe(0);
    expect(ordered[0]).not.toBe(original);
  });

  it('returns an empty stream and one empty lane for a lane with no events', () => {
    const { ordered, lanes } = orderEventsChronologically([[]]);
    expect(ordered).toEqual([]);
    expect(lanes).toEqual([[]]);
  });

  it('returns nothing at all when there are no lanes', () => {
    expect(orderEventsChronologically([])).toEqual({ ordered: [], lanes: [] });
  });

  it('keeps every input event exactly once', () => {
    const main = [event('m1', at(0)), event('m2'), event('m3', at(8))];
    const sub = [event('s1', at(4), 'subagent'), event('s2', at(6), 'subagent')];
    const untimed = [event('u1', undefined, 'subagent')];

    const { ordered, lanes } = orderEventsChronologically([main, sub, untimed]);

    expect(ordered).toHaveLength(6);
    expect(new Set(ids(ordered)).size).toBe(6);
    expect(lanes.reduce((total, lane) => total + lane.length, 0)).toBe(6);
  });
});
