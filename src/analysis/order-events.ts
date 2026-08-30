/**
 * Chronological ordering across agent lanes.
 *
 * Each transcript file is read in file order, but a subagent runs *concurrently* with the main
 * agent — its transcript is a separate file whose events interleave in time with the main
 * lane's. Numbering one lane after another would report that all subagent work happened after
 * all main work, which is not what the timestamps show.
 *
 * Lanes are therefore merged by observed time. The merge only ever compares the *heads* of the
 * lanes, so a lane can never be advanced out of its own file order — even when its timestamps
 * regress or tie. That guarantee matters: a tool result must never be placed before the call it
 * answers, and within one transcript file order is the only ordering evidence there is.
 */
import type { NormalizedEvent } from '../domain/events.js';
import { parseTimestamp } from '../utils/time.js';

export interface OrderedEvents {
  /** Every event, chronologically merged and renumbered from 1. */
  ordered: NormalizedEvent[];
  /** The same renumbered events, still grouped by their originating lane. */
  lanes: NormalizedEvent[][];
}

interface Lane {
  index: number;
  events: NormalizedEvent[];
  /** Ordering timestamp per event; see `effectiveTimestamps`. */
  times: Array<number | undefined>;
  cursor: number;
}

/**
 * Merge per-lane event streams into one chronologically ordered, renumbered stream.
 *
 * Every lane keeps its file order. Events whose own timestamp is missing inherit the nearest
 * one from their lane so they stay beside their neighbours; a lane with no timestamps at all
 * has no evidence of where it belongs, so it is emitted after everything that does.
 */
export function orderEventsChronologically(laneEvents: NormalizedEvent[][]): OrderedEvents {
  const lanes: Lane[] = laneEvents.map((events, index) => ({
    index,
    events,
    times: effectiveTimestamps(events),
    cursor: 0,
  }));

  const ordered: NormalizedEvent[] = [];
  const renumbered: NormalizedEvent[][] = laneEvents.map(() => []);

  const emit = (lane: Lane): void => {
    const event = lane.events[lane.cursor];
    lane.cursor += 1;
    if (!event) return;
    const next = { ...event, sequence: ordered.length + 1 } as NormalizedEvent;
    ordered.push(next);
    renumbered[lane.index]?.push(next);
  };

  // Lanes with no placeable timestamp anywhere are held back; there is nothing to interleave on.
  const placeable = lanes.filter((lane) => lane.times.some((t) => t !== undefined));
  const unplaceable = lanes.filter((lane) => lane.times.every((t) => t === undefined));

  for (;;) {
    const next = pickNextLane(placeable);
    if (!next) break;
    emit(next);
  }
  for (const lane of unplaceable) {
    while (lane.cursor < lane.events.length) emit(lane);
  }

  return { ordered, lanes: renumbered };
}

/** The lane whose head is earliest. Ties keep the lower lane index, which keeps output stable. */
function pickNextLane(lanes: Lane[]): Lane | undefined {
  let best: Lane | undefined;
  let bestAt: number | undefined;

  for (const lane of lanes) {
    if (lane.cursor >= lane.events.length) continue;
    const at = lane.times[lane.cursor];
    if (best === undefined) {
      best = lane;
      bestAt = at;
      continue;
    }
    // An event with no usable timestamp sorts after one that has a timestamp.
    if (at === undefined) continue;
    if (bestAt === undefined || at < bestAt) {
      best = lane;
      bestAt = at;
    }
  }
  return best;
}

/**
 * Timestamp used to order each event: its own when it has one, otherwise the nearest timestamp
 * earlier in the same lane, otherwise the nearest one later in the lane.
 *
 * Inheriting a neighbour's timestamp only affects where an event interleaves against *other*
 * lanes. Its position within its own lane is fixed by file order regardless.
 */
function effectiveTimestamps(events: NormalizedEvent[]): Array<number | undefined> {
  const own = events.map((event) => parseTimestamp(event.timestamp));
  const filled: Array<number | undefined> = own.slice();

  let previous: number | undefined;
  for (let i = 0; i < filled.length; i += 1) {
    const value = filled[i];
    if (value !== undefined) previous = value;
    else filled[i] = previous;
  }

  let next: number | undefined;
  for (let i = filled.length - 1; i >= 0; i -= 1) {
    const value = own[i];
    if (value !== undefined) next = value;
    else if (filled[i] === undefined) filled[i] = next;
  }

  return filled;
}
