/**
 * Pairing of tool calls with their results.
 *
 * The transcript records a call and its result as separate lines joined only by
 * `toolUseId`. Everything downstream reads operations rather than loose events, so this is
 * where the two halves are rejoined — without losing either half when they do not match.
 */
import type {
  NormalizedEvent,
  ToolCallEvent,
  ToolOperation,
  ToolResultEvent,
} from '../domain/events.js';

export interface LinkedOperations {
  /** One entry per tool call, in call-sequence order. `result` is unset when none was found. */
  operations: ToolOperation[];
  /**
   * Results that matched no call, in sequence order. A result can end up here because its
   * call was truncated out of the transcript or because it carried no `toolUseId` at all.
   * They are returned rather than dropped so no observed activity disappears.
   */
  orphanResults: ToolResultEvent[];
}

export function linkOperations(events: NormalizedEvent[]): LinkedOperations {
  const calls: ToolCallEvent[] = [];
  const resultsByToolUseId = new Map<string, ToolResultEvent[]>();
  const unidentifiedResults: ToolResultEvent[] = [];

  for (const event of events) {
    if (event.kind === 'tool_call') {
      calls.push(event);
      continue;
    }
    if (event.kind !== 'tool_result') continue;

    const toolUseId = event.toolUseId;
    if (toolUseId === undefined || toolUseId.length === 0) {
      unidentifiedResults.push(event);
      continue;
    }
    const bucket = resultsByToolUseId.get(toolUseId);
    if (bucket) bucket.push(event);
    else resultsByToolUseId.set(toolUseId, [event]);
  }

  calls.sort(bySequence);
  for (const bucket of resultsByToolUseId.values()) bucket.sort(bySequence);

  const claimed = new Set<ToolResultEvent>();
  const operations = calls.map((call) => {
    const result = takeResult(resultsByToolUseId, claimed, call.toolUseId, call.sequence);
    return result ? { call, result } : { call };
  });

  const orphanResults = [...unidentifiedResults];
  for (const bucket of resultsByToolUseId.values()) {
    for (const result of bucket) if (!claimed.has(result)) orphanResults.push(result);
  }
  orphanResults.sort(bySequence);

  return { operations, orphanResults };
}

/**
 * Claim the earliest unclaimed result that *follows* a call.
 *
 * Ids are expected to be unique, but a resumed or forked transcript can replay one. Requiring
 * the result to come after the call keeps a replayed id from attaching an earlier outcome to a
 * later call; an earlier result with the same id stays an orphan rather than being misreported.
 */
function takeResult(
  resultsByToolUseId: Map<string, ToolResultEvent[]>,
  claimed: Set<ToolResultEvent>,
  toolUseId: string | undefined,
  callSequence: number,
): ToolResultEvent | undefined {
  if (toolUseId === undefined) return undefined;
  const bucket = resultsByToolUseId.get(toolUseId);
  if (!bucket) return undefined;

  for (const result of bucket) {
    if (claimed.has(result)) continue;
    if (result.sequence <= callSequence) continue;
    claimed.add(result);
    return result;
  }
  return undefined;
}

function bySequence(a: NormalizedEvent, b: NormalizedEvent): number {
  return a.sequence - b.sequence;
}
