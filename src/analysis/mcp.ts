/**
 * MCP tool reconstruction.
 *
 * One record per observed `mcp__<server>__<tool>` call. `success` is carried over from the
 * linked result and stays unset whenever the transcript did not state an outcome.
 */
import type { McpUsage } from '../domain/session.js';
import type { ToolOperation } from '../domain/events.js';
import { parseMcpToolName } from '../normalization/normalize-tool.js';

export function buildMcpUsage(operations: ToolOperation[]): McpUsage[] {
  const usages: McpUsage[] = [];

  for (const { call, result } of operations) {
    if (call.category !== 'mcp') continue;

    const usage: McpUsage = {
      toolName: call.toolName,
      sequence: call.sequence,
      source: call.source,
    };

    const parsed = parseMcpToolName(call.toolName);
    if (parsed?.server !== undefined) usage.server = parsed.server;
    if (parsed?.tool !== undefined) usage.tool = parsed.tool;
    if (result?.success !== undefined) usage.success = result.success;

    usages.push(usage);
  }

  return usages.sort(bySequenceThenName);
}

function bySequenceThenName(a: McpUsage, b: McpUsage): number {
  if (a.sequence !== b.sequence) return a.sequence - b.sequence;
  return a.toolName < b.toolName ? -1 : a.toolName > b.toolName ? 1 : 0;
}
