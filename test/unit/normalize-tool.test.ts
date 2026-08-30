/**
 * Unit tests for `src/normalization/normalize-tool.ts`.
 *
 * Blocks and result payloads are built in memory, so this file adds no fixtures. The success
 * rules matter most: `success` is set only when the transcript states the outcome, so the
 * negative cases (stderr text, a non-boolean `is_error`, a bare stdout) are asserted as
 * explicitly as the positive ones.
 */
import { describe, expect, it } from 'vitest';

import type { BaseEvent, ToolCategory } from '../../src/domain/events.js';
import { OUTPUT_PREVIEW_LIMIT } from '../../src/domain/events.js';
import {
  categorizeTool,
  extractAgentFields,
  extractCommand,
  extractSkillName,
  extractTargetPaths,
  normalizeToolResult,
  normalizeToolUse,
  parseMcpToolName,
} from '../../src/normalization/normalize-tool.js';
import type { RawContentBlock, RawTranscriptLine } from '../../src/parser/raw-types.js';

function base(overrides: Partial<BaseEvent> = {}): BaseEvent {
  return {
    id: 'evt-1',
    sequence: 7,
    timestamp: '2026-01-01T00:00:00.000Z',
    sessionId: 'sess-normalize-tool-0001',
    source: 'main',
    origin: 'transcript',
    ...overrides,
  };
}

function block(fields: Record<string, unknown>): RawContentBlock {
  return fields as RawContentBlock;
}

function resultLine(toolUseResult: unknown): RawTranscriptLine {
  return { type: 'user', uuid: 'u-1', toolUseResult } as RawTranscriptLine;
}

const CATEGORY_CASES: Array<[string, ToolCategory]> = [
  ['Read', 'read'],
  ['NotebookRead', 'read'],
  ['Glob', 'search'],
  ['Grep', 'search'],
  ['ToolSearch', 'search'],
  ['Write', 'write'],
  ['Edit', 'edit'],
  ['MultiEdit', 'edit'],
  ['NotebookEdit', 'edit'],
  ['Bash', 'shell'],
  ['BashOutput', 'shell'],
  ['KillShell', 'shell'],
  ['Agent', 'agent'],
  ['Task', 'agent'],
  ['Skill', 'skill'],
  ['WebSearch', 'web'],
  ['WebFetch', 'web'],
  ['mcp__github__search_code', 'mcp'],
  ['Frobnicate', 'other'],
  ['', 'other'],
];

describe('categorizeTool', () => {
  it.each(CATEGORY_CASES)('maps %s to %s', (toolName, expected) => {
    expect(categorizeTool(toolName)).toBe(expected);
  });

  it('matches tool names case-insensitively', () => {
    expect(categorizeTool('READ')).toBe('read');
    expect(categorizeTool('bAsH')).toBe('shell');
  });

  it('ignores surrounding whitespace', () => {
    expect(categorizeTool('  Edit  ')).toBe('edit');
  });

  it('gives the mcp__ prefix priority over a name that would otherwise map elsewhere', () => {
    expect(categorizeTool('mcp__bash')).toBe('mcp');
    expect(categorizeTool('mcp__server__Read')).toBe('mcp');
    expect(categorizeTool('MCP__Server__Tool')).toBe('mcp');
  });

  it('does not treat a name that merely contains mcp__ as an mcp tool', () => {
    expect(categorizeTool('wrap_mcp__github__search')).toBe('other');
  });
});

describe('parseMcpToolName', () => {
  it('splits server and tool', () => {
    expect(parseMcpToolName('mcp__github__search_code')).toEqual({
      server: 'github',
      tool: 'search_code',
    });
  });

  it('treats only the first separator as the server boundary', () => {
    expect(parseMcpToolName('mcp__a__b__c')).toEqual({ server: 'a', tool: 'b__c' });
  });

  it('keeps a deeply segmented tool name intact', () => {
    expect(parseMcpToolName('mcp__plugin_oh__lsp__find__references')).toEqual({
      server: 'plugin_oh',
      tool: 'lsp__find__references',
    });
  });

  it('returns undefined for a non-mcp tool name', () => {
    expect(parseMcpToolName('Read')).toBeUndefined();
    expect(parseMcpToolName('wrap_mcp__github__search')).toBeUndefined();
  });

  it('omits the tool when the name carries no second separator', () => {
    const parsed = parseMcpToolName('mcp__github');

    expect(parsed?.server).toBe('github');
    expect(parsed?.tool).toBeUndefined();
  });

  it('omits the tool when the tool segment is empty', () => {
    expect(parseMcpToolName('mcp__github__')).toEqual({ server: 'github' });
  });

  it('returns an empty record for the bare prefix', () => {
    expect(parseMcpToolName('mcp__')).toEqual({});
  });

  it('preserves the original casing of the server segment', () => {
    expect(parseMcpToolName('MCP__GitHub__Search')).toEqual({
      server: 'GitHub',
      tool: 'Search',
    });
  });
});

describe('extractTargetPaths', () => {
  it('reads file_path', () => {
    expect(extractTargetPaths('Read', { file_path: '/home/dev/demo-app/src/auth.ts' })).toEqual([
      '/home/dev/demo-app/src/auth.ts',
    ]);
  });

  it('reads the camelCase and notebook path keys', () => {
    expect(extractTargetPaths('Read', { filePath: '/repo/a.ts' })).toEqual(['/repo/a.ts']);
    expect(extractTargetPaths('NotebookEdit', { notebook_path: '/repo/nb.ipynb' })).toEqual([
      '/repo/nb.ipynb',
    ]);
  });

  it('reads a bare path key', () => {
    expect(extractTargetPaths('Grep', { path: '/repo/src' })).toEqual(['/repo/src']);
  });

  it('reads path arrays', () => {
    expect(extractTargetPaths('Read', { file_paths: ['/repo/a.ts', '/repo/b.ts'] })).toEqual([
      '/repo/a.ts',
      '/repo/b.ts',
    ]);
  });

  it('reads paths out of an edits array of objects', () => {
    expect(
      extractTargetPaths('MultiEdit', {
        edits: [
          { file_path: '/repo/a.ts', old_string: 'x', new_string: 'y' },
          { file_path: '/repo/b.ts', old_string: 'p', new_string: 'q' },
        ],
      }),
    ).toEqual(['/repo/a.ts', '/repo/b.ts']);
  });

  it('reads an edits array of plain strings', () => {
    expect(extractTargetPaths('MultiEdit', { edits: ['/repo/a.ts'] })).toEqual(['/repo/a.ts']);
  });

  it('de-duplicates repeated paths', () => {
    expect(
      extractTargetPaths('Edit', {
        file_path: '/repo/a.ts',
        path: '/repo/a.ts',
        edits: [{ file_path: '/repo/a.ts' }],
      }),
    ).toEqual(['/repo/a.ts']);
  });

  it('normalizes separators and relative segments', () => {
    expect(extractTargetPaths('Read', { file_path: '/repo/src/./nested/../auth.ts' })).toEqual([
      '/repo/src/auth.ts',
    ]);
    expect(extractTargetPaths('Read', { file_path: 'C:\\repo\\src\\auth.ts' })).toEqual([
      'C:/repo/src/auth.ts',
    ]);
  });

  it('returns an empty array when the input names no path', () => {
    expect(extractTargetPaths('Bash', { command: 'pnpm test' })).toEqual([]);
  });

  it('returns an empty array for a non-object input', () => {
    expect(extractTargetPaths('Read', 'src/auth.ts')).toEqual([]);
    expect(extractTargetPaths('Read', undefined)).toEqual([]);
    expect(extractTargetPaths('Read', null)).toEqual([]);
  });

  it('ignores blank and non-string path values', () => {
    expect(extractTargetPaths('Read', { file_path: '   ', path: 42 })).toEqual([]);
  });

  it('collects a search pattern that looks like a path glob', () => {
    expect(extractTargetPaths('Glob', { pattern: 'src/**/*.ts' })).toEqual(['src/**/*.ts']);
  });

  it('ignores a search pattern that looks like a regular expression', () => {
    expect(extractTargetPaths('Grep', { pattern: 'foo|bar' })).toEqual([]);
    expect(extractTargetPaths('Grep', { pattern: 'src/(a|b)' })).toEqual([]);
    expect(extractTargetPaths('Grep', { pattern: 'export function foo' })).toEqual([]);
  });

  it('ignores a pattern key on a tool that is not Glob or Grep', () => {
    expect(extractTargetPaths('Read', { pattern: 'src/**/*.ts' })).toEqual([]);
  });
});

describe('extractCommand', () => {
  it('reads the command of a shell tool', () => {
    expect(extractCommand('Bash', { command: 'pnpm test' })).toBe('pnpm test');
  });

  it('returns undefined for a non-shell tool', () => {
    expect(extractCommand('Read', { command: 'pnpm test' })).toBeUndefined();
  });

  it('returns undefined for a blank or missing command', () => {
    expect(extractCommand('Bash', { command: '   ' })).toBeUndefined();
    expect(extractCommand('Bash', {})).toBeUndefined();
    expect(extractCommand('Bash', 'pnpm test')).toBeUndefined();
  });

  it('returns the command text verbatim, leaving whitespace normalization to the analysis layer', () => {
    expect(extractCommand('Bash', { command: '  pnpm test  ' })).toBe('  pnpm test  ');
  });
});

describe('extractSkillName', () => {
  it('reads the skill key', () => {
    expect(extractSkillName('Skill', { skill: 'brainstorming' })).toBe('brainstorming');
  });

  it('falls back to name and command keys in order', () => {
    expect(extractSkillName('Skill', { name: 'verify' })).toBe('verify');
    expect(extractSkillName('Skill', { command: 'oh-my-claudecode:plan' })).toBe(
      'oh-my-claudecode:plan',
    );
    expect(extractSkillName('Skill', { skill: 'first', name: 'second' })).toBe('first');
  });

  it('returns undefined for a non-skill tool', () => {
    expect(extractSkillName('Bash', { skill: 'brainstorming' })).toBeUndefined();
  });

  it('returns undefined when no key carries a value', () => {
    expect(extractSkillName('Skill', { args: 'x' })).toBeUndefined();
    expect(extractSkillName('Skill', undefined)).toBeUndefined();
  });
});

describe('extractAgentFields', () => {
  it('reads the agent type, prompt and description', () => {
    expect(
      extractAgentFields('Task', {
        subagent_type: 'Explore',
        prompt: 'Find every caller of login()',
        description: 'Explore auth',
      }),
    ).toEqual({
      agentType: 'Explore',
      agentPrompt: 'Find every caller of login()',
      description: 'Explore auth',
    });
  });

  it('accepts the camelCase spellings of the agent type', () => {
    expect(extractAgentFields('Agent', { agentType: 'Plan' }).agentType).toBe('Plan');
    expect(extractAgentFields('Agent', { subagentType: 'Plan' }).agentType).toBe('Plan');
  });

  it('returns an empty object for a non-agent tool or a non-object input', () => {
    expect(extractAgentFields('Read', { subagent_type: 'Explore' })).toEqual({});
    expect(extractAgentFields('Task', 'Explore')).toEqual({});
  });
});

describe('normalizeToolUse', () => {
  it('normalizes a Read call', () => {
    const event = normalizeToolUse(
      block({
        type: 'tool_use',
        id: 'toolu_01',
        name: 'Read',
        input: { file_path: '/repo/src/auth.ts' },
      }),
      base(),
    );

    expect(event.kind).toBe('tool_call');
    expect(event.toolName).toBe('Read');
    expect(event.category).toBe('read');
    expect(event.toolUseId).toBe('toolu_01');
    expect(event.targetPaths).toEqual(['/repo/src/auth.ts']);
    expect(event.sequence).toBe(7);
    expect(event.source).toBe('main');
  });

  it('lifts the shell command onto the event', () => {
    const event = normalizeToolUse(
      block({ type: 'tool_use', id: 'toolu_02', name: 'Bash', input: { command: 'pnpm test' } }),
      base(),
    );

    expect(event.command).toBe('pnpm test');
    expect(event.category).toBe('shell');
    expect(event.targetPaths).toBeUndefined();
  });

  it('lifts skill and agent fields onto the event', () => {
    const skill = normalizeToolUse(
      block({ type: 'tool_use', name: 'Skill', input: { skill: 'brainstorming' } }),
      base(),
    );
    const agent = normalizeToolUse(
      block({
        type: 'tool_use',
        name: 'Task',
        input: { subagent_type: 'Explore', prompt: 'look around', description: 'Explore auth' },
      }),
      base(),
    );

    expect(skill.skillName).toBe('brainstorming');
    expect(agent.agentType).toBe('Explore');
    expect(agent.agentPrompt).toBe('look around');
    expect(agent.description).toBe('Explore auth');
  });

  it('keeps a description supplied by a non-agent tool', () => {
    const event = normalizeToolUse(
      block({
        type: 'tool_use',
        name: 'Bash',
        input: { command: 'ls', description: 'List files' },
      }),
      base(),
    );

    expect(event.description).toBe('List files');
  });

  it('tolerates a missing name and a non-object input', () => {
    const event = normalizeToolUse(block({ type: 'tool_use', input: 'bare string' }), base());

    expect(event.toolName).toBe('');
    expect(event.category).toBe('other');
    expect(event.toolUseId).toBeUndefined();
    expect(event.input).toBe('bare string');
  });

  it('caps long strings inside the retained input while keeping the lifted fields whole', () => {
    const body = 'x'.repeat(5000);
    const event = normalizeToolUse(
      block({
        type: 'tool_use',
        id: 'toolu_03',
        name: 'Write',
        input: { file_path: '/repo/src/generated.ts', content: body },
      }),
      base(),
    );

    // One documented limit governs everything that can echo file content, so the retained
    // input is capped at the same length as a tool output preview.
    const input = event.input as { content: string; file_path: string };
    expect(input.content.length).toBe(OUTPUT_PREVIEW_LIMIT);
    expect(input.content.endsWith('…')).toBe(true);
    expect(event.targetPaths).toEqual(['/repo/src/generated.ts']);
  });

  it('summarizes a search call from its pattern and the path it named', () => {
    const scoped = normalizeToolUse(
      block({
        type: 'tool_use',
        name: 'Grep',
        input: { pattern: 'invalidateSessionCache', path: '/repo/src' },
      }),
      base(),
    );
    const unscoped = normalizeToolUse(
      block({ type: 'tool_use', name: 'Grep', input: { pattern: 'invalidateSessionCache' } }),
      base(),
    );

    expect(scoped.inputSummary).toBe('invalidateSessionCache in /repo/src');
    expect(unscoped.inputSummary).toBe('invalidateSessionCache');
  });

  it('summarizes a web call from its url, and from its query when it states no url', () => {
    const fetched = normalizeToolUse(
      block({
        type: 'tool_use',
        name: 'WebFetch',
        input: { url: 'https://example.test/a', prompt: 'read the page' },
      }),
      base(),
    );
    const searched = normalizeToolUse(
      block({ type: 'tool_use', name: 'WebSearch', input: { query: 'session cache' } }),
      base(),
    );

    expect(fetched.inputSummary).toBe('https://example.test/a');
    expect(searched.inputSummary).toBe('session cache');
  });

  it('summarizes an agent call from its description, then its name', () => {
    const described = normalizeToolUse(
      block({
        type: 'tool_use',
        name: 'Task',
        input: { subagent_type: 'Explore', prompt: 'look around', description: 'Trace the cache' },
      }),
      base(),
    );
    const named = normalizeToolUse(
      block({
        type: 'tool_use',
        name: 'Task',
        input: { subagent_type: 'Explore', name: 'explore-1' },
      }),
      base(),
    );

    expect(described.inputSummary).toBe('Trace the cache');
    expect(named.inputSummary).toBe('explore-1');
  });

  it('labels an unrecognised tool from a known key and leaves the summary unset otherwise', () => {
    const labelled = normalizeToolUse(
      block({ type: 'tool_use', name: 'Frobnicate', input: { query: 'session cache' } }),
      base(),
    );
    const unlabelled = normalizeToolUse(
      block({ type: 'tool_use', name: 'Frobnicate', input: { widget: 'left', turns: 3 } }),
      base(),
    );
    const nonObject = normalizeToolUse(
      block({ type: 'tool_use', name: 'Frobnicate', input: 'bare string' }),
      base(),
    );

    expect(labelled.inputSummary).toBe('session cache');
    expect(unlabelled.inputSummary).toBeUndefined();
    expect(nonObject.inputSummary).toBeUndefined();
  });

  it('renders the summary on one line, capped at 120 characters', () => {
    const event = normalizeToolUse(
      block({
        type: 'tool_use',
        name: 'WebSearch',
        input: { query: `session\n\n   cache ${'x'.repeat(300)}` },
      }),
      base(),
    );

    const summary = event.inputSummary ?? '';
    expect(summary.length).toBe(120);
    expect(summary).not.toContain('\n');
    expect(summary.startsWith('session cache ')).toBe(true);
    expect(summary.endsWith('…')).toBe(true);
  });
});

describe('normalizeToolResult — outcome', () => {
  it('reports success false when is_error is true', () => {
    const event = normalizeToolResult(
      block({ type: 'tool_result', tool_use_id: 'toolu_01', content: 'boom', is_error: true }),
      resultLine(undefined),
      base(),
    );

    expect(event.success).toBe(false);
    expect(event.isError).toBe(true);
    expect(event.toolUseId).toBe('toolu_01');
  });

  it('reports success true when is_error is false', () => {
    const event = normalizeToolResult(
      block({ type: 'tool_result', tool_use_id: 'toolu_01', content: 'ok', is_error: false }),
      resultLine(undefined),
      base(),
    );

    expect(event.success).toBe(true);
    expect(event.isError).toBe(false);
  });

  it('reports success false when the result states interrupted', () => {
    const event = normalizeToolResult(
      block({ type: 'tool_result', tool_use_id: 'toolu_01', content: '' }),
      resultLine({ stdout: '', stderr: '', interrupted: true }),
      base(),
    );

    expect(event.success).toBe(false);
    expect(event.isError).toBeUndefined();
    expect(event.detail?.interrupted).toBe(true);
  });

  it('leaves success undefined when the transcript states no outcome', () => {
    const event = normalizeToolResult(
      block({ type: 'tool_result', tool_use_id: 'toolu_01', content: 'some output' }),
      resultLine({ stdout: 'some output', stderr: '', interrupted: false }),
      base(),
    );

    expect(event.success).toBeUndefined();
    expect(event.isError).toBeUndefined();
    expect(event.detail?.interrupted).toBe(false);
  });

  it('does NOT set success from a non-empty stderr alone', () => {
    const event = normalizeToolResult(
      block({ type: 'tool_result', tool_use_id: 'toolu_01', content: '' }),
      resultLine({
        stdout: '',
        stderr: 'error: 3 tests failed\nTypeError: cannot read property',
        interrupted: false,
        isImage: false,
      }),
      base(),
    );

    expect(event.success).toBeUndefined();
    expect(event.isError).toBeUndefined();
  });

  it('does NOT set success from error-looking output text', () => {
    const event = normalizeToolResult(
      block({ type: 'tool_result', tool_use_id: 'toolu_01', content: 'FAIL src/auth.test.ts' }),
      resultLine(undefined),
      base(),
    );

    expect(event.success).toBeUndefined();
  });

  it('ignores a non-boolean is_error flag', () => {
    const event = normalizeToolResult(
      block({ type: 'tool_result', tool_use_id: 'toolu_01', content: 'x', is_error: 'true' }),
      resultLine(undefined),
      base(),
    );

    expect(event.success).toBeUndefined();
    expect(event.isError).toBeUndefined();
  });

  it('lets an explicit is_error false outrank an interrupted flag', () => {
    const event = normalizeToolResult(
      block({ type: 'tool_result', tool_use_id: 'toolu_01', content: 'x', is_error: false }),
      resultLine({ interrupted: true }),
      base(),
    );

    expect(event.success).toBe(true);
    expect(event.detail?.interrupted).toBe(true);
  });
});

describe('normalizeToolResult — output preview', () => {
  it('reads a string content block', () => {
    const event = normalizeToolResult(
      block({ type: 'tool_result', content: '  4 tests passed  ' }),
      resultLine(undefined),
      base(),
    );

    expect(event.outputPreview).toBe('4 tests passed');
  });

  it('joins the text blocks of an array content', () => {
    const event = normalizeToolResult(
      block({
        type: 'tool_result',
        content: [
          { type: 'text', text: 'line one' },
          { type: 'image', source: { data: 'AAAA' } },
          { type: 'text', text: 'line two' },
        ],
      }),
      resultLine(undefined),
      base(),
    );

    expect(event.outputPreview).toBe('line one\nline two');
  });

  it('falls back to stdout when the block carries no content', () => {
    const event = normalizeToolResult(
      block({ type: 'tool_result', content: '   ' }),
      resultLine({ stdout: '  built in 2s  ', stderr: '' }),
      base(),
    );

    expect(event.outputPreview).toBe('built in 2s');
  });

  it('leaves outputPreview undefined when there is no output at all', () => {
    const event = normalizeToolResult(
      block({ type: 'tool_result' }),
      resultLine({ stdout: '', stderr: '' }),
      base(),
    );

    expect(event.outputPreview).toBeUndefined();
  });

  it('never exceeds OUTPUT_PREVIEW_LIMIT characters for block content', () => {
    const event = normalizeToolResult(
      block({ type: 'tool_result', content: 'y'.repeat(5000) }),
      resultLine(undefined),
      base(),
    );

    expect(event.outputPreview).toBeDefined();
    expect(event.outputPreview?.length).toBe(OUTPUT_PREVIEW_LIMIT);
    expect(event.outputPreview?.endsWith('…')).toBe(true);
  });

  it('never exceeds OUTPUT_PREVIEW_LIMIT characters for stdout', () => {
    const event = normalizeToolResult(
      block({ type: 'tool_result' }),
      resultLine({ stdout: 'z'.repeat(4000), stderr: '' }),
      base(),
    );

    expect(event.outputPreview?.length).toBeLessThanOrEqual(OUTPUT_PREVIEW_LIMIT);
    expect(event.outputPreview?.length).toBe(OUTPUT_PREVIEW_LIMIT);
  });

  it('never exceeds OUTPUT_PREVIEW_LIMIT characters for joined text blocks', () => {
    const event = normalizeToolResult(
      block({
        type: 'tool_result',
        content: [
          { type: 'text', text: 'a'.repeat(400) },
          { type: 'text', text: 'b'.repeat(400) },
        ],
      }),
      resultLine(undefined),
      base(),
    );

    expect(event.outputPreview?.length).toBe(OUTPUT_PREVIEW_LIMIT);
  });
});

describe('normalizeToolResult — detail', () => {
  it('reads a top-level filePath and normalizes it', () => {
    const event = normalizeToolResult(
      block({ type: 'tool_result', content: 'edited' }),
      resultLine({ filePath: '/repo/src/./auth.ts', oldString: 'a', newString: 'b' }),
      base(),
    );

    expect(event.detail?.filePath).toBe('/repo/src/auth.ts');
  });

  it('reads a nested file.filePath', () => {
    const event = normalizeToolResult(
      block({ type: 'tool_result', content: 'read' }),
      resultLine({ type: 'text', file: { filePath: '/repo/CLAUDE.md', numLines: 12 } }),
      base(),
    );

    expect(event.detail?.filePath).toBe('/repo/CLAUDE.md');
  });

  it('reads agent fields and the reported tool-use count', () => {
    const event = normalizeToolResult(
      block({ type: 'tool_result', content: 'done' }),
      resultLine({ agentId: 'explore-1', agentType: 'Explore', totalToolUseCount: 3 }),
      base(),
    );

    expect(event.detail?.agentId).toBe('explore-1');
    expect(event.detail?.agentType).toBe('Explore');
    expect(event.detail?.agentToolUseCount).toBe(3);
  });

  it('records writeType only for the observed create and update values', () => {
    const created = normalizeToolResult(
      block({ type: 'tool_result', content: 'written' }),
      resultLine({ type: 'create', filePath: '/repo/src/new.ts' }),
      base(),
    );
    const updated = normalizeToolResult(
      block({ type: 'tool_result', content: 'written' }),
      resultLine({ type: 'update', filePath: '/repo/src/old.ts' }),
      base(),
    );
    const other = normalizeToolResult(
      block({ type: 'tool_result', content: 'written' }),
      resultLine({ type: 'text', filePath: '/repo/src/old.ts' }),
      base(),
    );

    expect(created.detail?.writeType).toBe('create');
    expect(updated.detail?.writeType).toBe('update');
    expect(other.detail?.writeType).toBeUndefined();
  });

  it('leaves detail undefined for an unrecognised result payload', () => {
    const unknownShape = normalizeToolResult(
      block({ type: 'tool_result', content: 'x' }),
      resultLine({ somethingElse: true }),
      base(),
    );
    const noPayload = normalizeToolResult(
      block({ type: 'tool_result', content: 'x' }),
      resultLine(undefined),
      base(),
    );
    const stringPayload = normalizeToolResult(
      block({ type: 'tool_result', content: 'x' }),
      resultLine('plain string result'),
      base(),
    );

    expect(unknownShape.detail).toBeUndefined();
    expect(noPayload.detail).toBeUndefined();
    expect(stringPayload.detail).toBeUndefined();
  });

  it('carries the base event fields through unchanged', () => {
    const event = normalizeToolResult(
      block({ type: 'tool_result' }),
      resultLine(undefined),
      base({ id: 'evt-9', sequence: 42, source: 'subagent', agentId: 'explore-1' }),
    );

    expect(event.kind).toBe('tool_result');
    expect(event.id).toBe('evt-9');
    expect(event.sequence).toBe(42);
    expect(event.source).toBe('subagent');
    expect(event.agentId).toBe('explore-1');
    expect(event.origin).toBe('transcript');
  });
});
