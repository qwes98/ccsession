/**
 * Unit tests for `src/analysis/mcp.ts`.
 *
 * Uses the existing `test/fixtures/mcp-session.jsonl`, which holds `mcp__github__search_code`,
 * `mcp__linear__list_issues` and the multi-segment `mcp__a__b__c`. Adds no fixture.
 */
import { describe, expect, it } from 'vitest';

import { buildMcpUsage } from '../../src/analysis/mcp.js';
import type { ToolCallEvent, ToolOperation, ToolResultEvent } from '../../src/domain/events.js';
import { analyzeFixture } from '../helpers/fixtures.js';

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

function call(
  sequence: number,
  toolName: string,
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
    category: toolName.startsWith('mcp__') ? 'mcp' : 'other',
    input: {},
    ...fields,
  };
}

function result(sequence: number, success?: boolean): ToolResultEvent {
  const event: ToolResultEvent = {
    id: `result-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'tool_result',
    toolUseId: `use-${sequence - 1}`,
  };
  if (success !== undefined) event.success = success;
  return event;
}

// ---------------------------------------------------------------------------
// Server / tool splitting
// ---------------------------------------------------------------------------

describe('buildMcpUsage name splitting', () => {
  it('splits a two-segment name into server and tool', () => {
    const usages = buildMcpUsage([{ call: call(1, 'mcp__github__search_code') }]);
    expect(usages).toEqual([
      {
        toolName: 'mcp__github__search_code',
        sequence: 1,
        source: 'main',
        server: 'github',
        tool: 'search_code',
      },
    ]);
  });

  it('splits only at the first separator, so the tool segment may contain "__"', () => {
    const usages = buildMcpUsage([{ call: call(1, 'mcp__a__b__c') }]);
    expect(usages[0]?.server).toBe('a');
    expect(usages[0]?.tool).toBe('b__c');
    expect(usages[0]?.toolName).toBe('mcp__a__b__c');
  });

  it('reports the server alone when the name has no tool segment', () => {
    const usages = buildMcpUsage([{ call: call(1, 'mcp__solo') }]);
    expect(usages[0]?.server).toBe('solo');
    expect(usages[0]?.tool).toBeUndefined();
  });

  it('reports neither part when the name is the bare prefix', () => {
    const usages = buildMcpUsage([{ call: call(1, 'mcp__') }]);
    expect(usages).toHaveLength(1);
    expect(usages[0]?.server).toBeUndefined();
    expect(usages[0]?.tool).toBeUndefined();
  });

  it('ignores calls in every other category', () => {
    const operations: ToolOperation[] = [
      { call: call(1, 'Read', { category: 'read' }) },
      { call: call(2, 'Bash', { category: 'shell' }) },
      { call: call(3, 'mcp__github__search_code') },
    ];
    expect(buildMcpUsage(operations).map((usage) => usage.sequence)).toEqual([3]);
  });
});

// ---------------------------------------------------------------------------
// Outcome and ordering
// ---------------------------------------------------------------------------

describe('buildMcpUsage outcome', () => {
  it('carries a stated success through from the linked result', () => {
    const succeeded = buildMcpUsage([
      { call: call(1, 'mcp__github__search_code'), result: result(2, true) },
    ]);
    expect(succeeded[0]?.success).toBe(true);

    const failed = buildMcpUsage([
      { call: call(1, 'mcp__github__search_code'), result: result(2, false) },
    ]);
    expect(failed[0]?.success).toBe(false);
  });

  it('leaves success unset when the result states no outcome', () => {
    const usages = buildMcpUsage([
      { call: call(1, 'mcp__github__search_code'), result: result(2) },
    ]);
    expect(usages[0]?.success).toBeUndefined();
    expect('success' in (usages[0] ?? {})).toBe(false);
  });

  it('leaves success unset when no result was linked at all', () => {
    const usages = buildMcpUsage([{ call: call(1, 'mcp__github__search_code') }]);
    expect(usages[0]?.success).toBeUndefined();
  });

  it('carries the lane the call was observed in', () => {
    const usages = buildMcpUsage([
      { call: call(1, 'mcp__github__search_code', { source: 'subagent' }) },
    ]);
    expect(usages[0]?.source).toBe('subagent');
  });

  it('orders by sequence, then by tool name for a shared sequence', () => {
    const operations: ToolOperation[] = [
      { call: call(9, 'mcp__zeta__run') },
      { call: call(2, 'mcp__beta__run') },
      { call: call(2, 'mcp__alpha__run') },
    ];
    expect(buildMcpUsage(operations).map((usage) => usage.toolName)).toEqual([
      'mcp__alpha__run',
      'mcp__beta__run',
      'mcp__zeta__run',
    ]);
  });
});

// ---------------------------------------------------------------------------
// The mcp-session fixture
// ---------------------------------------------------------------------------

describe('mcp-session fixture', () => {
  it('reports one record per observed MCP call, split and dated', async () => {
    const analysis = await analyzeFixture('mcp-session.jsonl');

    expect(analysis.mcp).toEqual([
      {
        toolName: 'mcp__github__search_code',
        sequence: 3,
        source: 'main',
        server: 'github',
        tool: 'search_code',
        success: true,
      },
      {
        toolName: 'mcp__linear__list_issues',
        sequence: 5,
        source: 'main',
        server: 'linear',
        tool: 'list_issues',
        success: true,
      },
      {
        toolName: 'mcp__a__b__c',
        sequence: 7,
        source: 'main',
        server: 'a',
        tool: 'b__c',
      },
    ]);
  });

  it('leaves the outcome of the call whose result states none unset', async () => {
    const analysis = await analyzeFixture('mcp-session.jsonl');
    const deep = analysis.mcp.find((usage) => usage.toolName === 'mcp__a__b__c');
    expect(deep?.success).toBeUndefined();
  });

  it('counts the MCP calls in the metrics and reports the section as observed', async () => {
    const analysis = await analyzeFixture('mcp-session.jsonl');
    expect(analysis.metrics.mcpCount).toBe(3);
    expect(analysis.provenance.mcp).toBe('observed');
  });
});
