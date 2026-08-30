/**
 * Unit tests for `src/analysis/files.ts`.
 *
 * Most cases build `ToolOperation`s in memory so a single rule can be isolated. Two cases run
 * through the parser instead, to prove the observed-creation evidence survives the real
 * transcript shapes:
 *
 * - `test/fixtures/tool-session.jsonl` (existing) — reads and edits, no creation evidence.
 * - `test/fixtures/files-created-session.jsonl` (added by this file) — three `Write` calls whose
 *   results state `type: "create"`, `type: "update"`, and nothing at all, plus a later `Edit` on
 *   the created path.
 */
import { describe, expect, it } from 'vitest';

import { buildFileActivity } from '../../src/analysis/files.js';
import type {
  ToolCallEvent,
  ToolCategory,
  ToolOperation,
  ToolResultDetail,
  ToolResultEvent,
} from '../../src/domain/events.js';
import type { FileActivity, FileKind } from '../../src/domain/session.js';
import { analyzeFixtureMainOnly } from '../helpers/fixtures.js';

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

interface CallSpec {
  sequence: number;
  toolName: string;
  category: ToolCategory;
  targetPaths?: string[];
  source?: 'main' | 'subagent';
}

function call(spec: CallSpec): ToolCallEvent {
  const event: ToolCallEvent = {
    id: `call-${spec.sequence}`,
    sequence: spec.sequence,
    source: spec.source ?? 'main',
    origin: 'transcript',
    kind: 'tool_call',
    toolUseId: `use-${spec.sequence}`,
    toolName: spec.toolName,
    category: spec.category,
    input: {},
  };
  if (spec.targetPaths !== undefined) event.targetPaths = spec.targetPaths;
  return event;
}

function result(sequence: number, detail?: ToolResultDetail): ToolResultEvent {
  const event: ToolResultEvent = {
    id: `result-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'tool_result',
    toolUseId: `use-${sequence}`,
  };
  if (detail !== undefined) event.detail = detail;
  return event;
}

/** A call plus, optionally, the result detail its paired result carried. */
function operation(spec: CallSpec, detail?: ToolResultDetail): ToolOperation {
  const made = call(spec);
  return detail === undefined
    ? { call: made }
    : { call: made, result: result(spec.sequence, detail) };
}

function build(operations: ToolOperation[]): FileActivity[] {
  return buildFileActivity([], operations);
}

function activityFor(files: FileActivity[], path: string): FileActivity {
  const found = files.find((file) => file.path === path);
  if (found === undefined) {
    throw new Error(`no file activity for ${path}; got ${files.map((f) => f.path).join(', ')}`);
  }
  return found;
}

/** Group produced by a single write whose result carried `detail`. */
function groupForWrite(detail?: ToolResultDetail): string {
  const files = build([
    operation(
      { sequence: 1, toolName: 'Write', category: 'write', targetPaths: ['/p/a.ts'] },
      detail,
    ),
  ]);
  return activityFor(files, '/p/a.ts').group;
}

/** Kind assigned to `path` when it is the target of a single read. */
function kindOf(path: string): FileKind {
  const files = build([
    operation({ sequence: 1, toolName: 'Read', category: 'read', targetPaths: [path] }),
  ]);
  return activityFor(files, path).kind;
}

// ---------------------------------------------------------------------------
// Counts
// ---------------------------------------------------------------------------

describe('buildFileActivity counts', () => {
  it('attributes read, search, edit and write counts per path', () => {
    const files = build([
      operation({ sequence: 1, toolName: 'Read', category: 'read', targetPaths: ['/p/a.ts'] }),
      operation({ sequence: 2, toolName: 'Read', category: 'read', targetPaths: ['/p/a.ts'] }),
      operation({ sequence: 3, toolName: 'Grep', category: 'search', targetPaths: ['/p/a.ts'] }),
      operation({ sequence: 4, toolName: 'Edit', category: 'edit', targetPaths: ['/p/a.ts'] }),
      operation({ sequence: 5, toolName: 'Write', category: 'write', targetPaths: ['/p/b.ts'] }),
      operation({ sequence: 6, toolName: 'Read', category: 'read', targetPaths: ['/p/b.ts'] }),
    ]);

    expect(activityFor(files, '/p/a.ts')).toMatchObject({
      reads: 2,
      searches: 1,
      edits: 1,
      writes: 0,
      firstSeenSequence: 1,
      lastSeenSequence: 4,
    });
    expect(activityFor(files, '/p/b.ts')).toMatchObject({
      reads: 1,
      searches: 0,
      edits: 0,
      writes: 1,
      firstSeenSequence: 5,
      lastSeenSequence: 6,
    });
  });

  it('counts every path a single call named', () => {
    const files = build([
      operation({
        sequence: 1,
        toolName: 'MultiEdit',
        category: 'edit',
        targetPaths: ['/p/a.ts', '/p/b.ts'],
      }),
    ]);

    expect(files.map((file) => file.path)).toEqual(['/p/a.ts', '/p/b.ts']);
    expect(activityFor(files, '/p/a.ts').edits).toBe(1);
    expect(activityFor(files, '/p/b.ts').edits).toBe(1);
  });

  it('counts a path named twice by one call once', () => {
    const files = build([
      operation({
        sequence: 1,
        toolName: 'MultiEdit',
        category: 'edit',
        targetPaths: ['/p/a.ts', '/p/a.ts'],
      }),
    ]);

    expect(files).toHaveLength(1);
    expect(activityFor(files, '/p/a.ts').edits).toBe(1);
  });

  it('ignores empty path strings', () => {
    const files = build([
      operation({ sequence: 1, toolName: 'Read', category: 'read', targetPaths: ['', '/p/a.ts'] }),
    ]);

    expect(files.map((file) => file.path)).toEqual(['/p/a.ts']);
  });

  it('records no file for tool categories that name no path', () => {
    const files = build([
      operation({ sequence: 1, toolName: 'Bash', category: 'shell' }),
      operation({ sequence: 2, toolName: 'Agent', category: 'agent' }),
      operation({ sequence: 3, toolName: 'mcp__github__search_code', category: 'mcp' }),
      operation({ sequence: 4, toolName: 'WebFetch', category: 'web' }),
      operation({ sequence: 5, toolName: 'Frobnicate', category: 'other' }),
    ]);

    expect(files).toEqual([]);
  });

  it('ignores a path named by a call whose category attributes no file activity', () => {
    const files = build([
      operation({ sequence: 1, toolName: 'Bash', category: 'shell', targetPaths: ['/p/a.ts'] }),
    ]);

    expect(files).toEqual([]);
  });

  it('falls back to the path a result resolved when the call named none', () => {
    const files = build([
      operation({ sequence: 1, toolName: 'Read', category: 'read' }, { filePath: '/p/a.ts' }),
    ]);

    expect(files.map((file) => file.path)).toEqual(['/p/a.ts']);
    expect(activityFor(files, '/p/a.ts').reads).toBe(1);
  });

  it('does not add the result path when the call already named one', () => {
    const files = build([
      operation(
        { sequence: 1, toolName: 'Read', category: 'read', targetPaths: ['relative/a.ts'] },
        { filePath: '/p/relative/a.ts' },
      ),
    ]);

    expect(files.map((file) => file.path)).toEqual(['relative/a.ts']);
  });
});

// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------

describe('buildFileActivity ordering', () => {
  it('orders entries by firstSeenSequence ascending', () => {
    const files = build([
      operation({ sequence: 9, toolName: 'Read', category: 'read', targetPaths: ['/p/c.ts'] }),
      operation({ sequence: 3, toolName: 'Read', category: 'read', targetPaths: ['/p/a.ts'] }),
      operation({ sequence: 6, toolName: 'Read', category: 'read', targetPaths: ['/p/b.ts'] }),
      operation({ sequence: 12, toolName: 'Edit', category: 'edit', targetPaths: ['/p/a.ts'] }),
    ]);

    expect(files.map((file) => file.path)).toEqual(['/p/a.ts', '/p/b.ts', '/p/c.ts']);
    expect(files.map((file) => file.firstSeenSequence)).toEqual([3, 6, 9]);
  });

  it('keeps the earliest sequence as firstSeenSequence when operations arrive out of order', () => {
    const files = build([
      operation({ sequence: 8, toolName: 'Edit', category: 'edit', targetPaths: ['/p/a.ts'] }),
      operation({ sequence: 2, toolName: 'Read', category: 'read', targetPaths: ['/p/a.ts'] }),
    ]);

    expect(activityFor(files, '/p/a.ts')).toMatchObject({
      firstSeenSequence: 2,
      lastSeenSequence: 8,
    });
  });

  it('breaks a firstSeenSequence tie by path so output is stable', () => {
    const files = build([
      operation({
        sequence: 4,
        toolName: 'MultiEdit',
        category: 'edit',
        targetPaths: ['/p/z.ts', '/p/a.ts', '/p/m.ts'],
      }),
    ]);

    expect(files.map((file) => file.path)).toEqual(['/p/a.ts', '/p/m.ts', '/p/z.ts']);
  });
});

// ---------------------------------------------------------------------------
// Grouping
// ---------------------------------------------------------------------------

describe('buildFileActivity grouping', () => {
  it('reports read-only when only reads and searches were observed', () => {
    const files = build([
      operation({ sequence: 1, toolName: 'Read', category: 'read', targetPaths: ['/p/a.ts'] }),
      operation({ sequence: 2, toolName: 'Grep', category: 'search', targetPaths: ['/p/a.ts'] }),
    ]);

    expect(activityFor(files, '/p/a.ts').group).toBe('read-only');
  });

  it('reports modified when only edits were observed', () => {
    const files = build([
      operation({ sequence: 1, toolName: 'Edit', category: 'edit', targetPaths: ['/p/a.ts'] }),
    ]);

    expect(activityFor(files, '/p/a.ts').group).toBe('modified');
  });

  it('reports created only when a write result stated a create', () => {
    expect(groupForWrite({ writeType: 'create' })).toBe('created');
  });

  it('reports modified for a write result that stated an update', () => {
    expect(groupForWrite({ writeType: 'update' })).toBe('modified');
  });

  it('reports modified for a write whose result stated no write type', () => {
    expect(groupForWrite({ filePath: '/p/a.ts' })).toBe('modified');
  });

  it('reports modified for a write with no result at all', () => {
    expect(groupForWrite()).toBe('modified');
  });

  it('keeps created once creation evidence was observed, even after a later edit', () => {
    const files = build([
      operation(
        { sequence: 1, toolName: 'Write', category: 'write', targetPaths: ['/p/a.ts'] },
        { writeType: 'create' },
      ),
      operation({ sequence: 2, toolName: 'Edit', category: 'edit', targetPaths: ['/p/a.ts'] }),
    ]);

    expect(activityFor(files, '/p/a.ts')).toMatchObject({
      group: 'created',
      writes: 1,
      edits: 1,
    });
  });

  it('reports created when a later write states the create', () => {
    const files = build([
      operation({ sequence: 1, toolName: 'Write', category: 'write', targetPaths: ['/p/a.ts'] }),
      operation(
        { sequence: 2, toolName: 'Write', category: 'write', targetPaths: ['/p/a.ts'] },
        { writeType: 'create' },
      ),
    ]);

    expect(activityFor(files, '/p/a.ts').group).toBe('created');
  });

  it('does not treat create evidence on an edit result as a creation', () => {
    const files = build([
      operation(
        { sequence: 1, toolName: 'Edit', category: 'edit', targetPaths: ['/p/a.ts'] },
        { writeType: 'create' },
      ),
    ]);

    expect(activityFor(files, '/p/a.ts').group).toBe('modified');
  });

  it('does not treat create evidence on a read result as a creation', () => {
    const files = build([
      operation(
        { sequence: 1, toolName: 'Read', category: 'read', targetPaths: ['/p/a.ts'] },
        { writeType: 'create' },
      ),
    ]);

    expect(activityFor(files, '/p/a.ts').group).toBe('read-only');
  });
});

// ---------------------------------------------------------------------------
// Kind
// ---------------------------------------------------------------------------

describe('buildFileActivity kind', () => {
  const CASES: Array<[string, FileKind]> = [
    ['/repo/README.md', 'documentation'],
    ['/repo/docs/architecture.md', 'documentation'],
    ['/repo/CHANGELOG.md', 'documentation'],
    ['/repo/src/index.ts', 'source'],
    ['/repo/src/vitestHelpers.ts', 'source'],
    ['/repo/src/auth.py', 'source'],
    ['/repo/test/unit/files.test.ts', 'test'],
    ['/repo/src/auth.spec.ts', 'test'],
    ['/repo/tests/helper.ts', 'test'],
    ['/repo/package.json', 'configuration'],
    ['/repo/docs/package.json', 'configuration'],
    ['/repo/test/vite.config.ts', 'configuration'],
    ['/repo/tsconfig.build.json', 'configuration'],
    ['/repo/.claude/settings.json', 'configuration'],
    ['/repo/deploy/values.yaml', 'configuration'],
    ['/repo/data/blob.xyz', 'unknown'],
    ['/repo/bin/tool', 'unknown'],
  ];

  for (const [path, kind] of CASES) {
    it(`classifies ${path} as ${kind}`, () => {
      expect(kindOf(path)).toBe(kind);
    });
  }

  /**
   * A conventional documentation name only means documentation when the file is not obviously
   * source. The stem list (`readme`, `claude`, `agents`, …) is meant for `AGENTS.md` and
   * `CLAUDE.md`; `src/agents.ts` is a module that happens to share the name.
   */
  it('classifies src/agents.ts as source', () => {
    expect(kindOf('/repo/src/agents.ts')).toBe('source');
  });

  it('marks kindDetection as inferred on every entry', () => {
    const files = build([
      operation({ sequence: 1, toolName: 'Read', category: 'read', targetPaths: ['/repo/a.ts'] }),
      operation({ sequence: 2, toolName: 'Write', category: 'write', targetPaths: ['/repo/b.md'] }),
      operation({ sequence: 3, toolName: 'Read', category: 'read', targetPaths: ['/repo/c.zzz'] }),
    ]);

    expect(files).toHaveLength(3);
    for (const file of files) expect(file.kindDetection).toBe('inferred');
  });
});

// ---------------------------------------------------------------------------
// Source lane
// ---------------------------------------------------------------------------

describe('buildFileActivity source lane', () => {
  it('reports subagent when every observation came from a subagent', () => {
    const files = build([
      operation({
        sequence: 1,
        toolName: 'Read',
        category: 'read',
        targetPaths: ['/p/a.ts'],
        source: 'subagent',
      }),
    ]);

    expect(activityFor(files, '/p/a.ts').source).toBe('subagent');
  });

  it('reports main when any observation came from the main lane', () => {
    const files = build([
      operation({
        sequence: 1,
        toolName: 'Read',
        category: 'read',
        targetPaths: ['/p/a.ts'],
        source: 'subagent',
      }),
      operation({ sequence: 2, toolName: 'Edit', category: 'edit', targetPaths: ['/p/a.ts'] }),
    ]);

    expect(activityFor(files, '/p/a.ts').source).toBe('main');
  });
});

// ---------------------------------------------------------------------------
// Through the parser
// ---------------------------------------------------------------------------

describe('file activity on the tool-session fixture', () => {
  it('lists the three observed paths in first-observation order', async () => {
    const analysis = await analyzeFixtureMainOnly('tool-session.jsonl');

    expect(analysis.files.map((file) => file.path)).toEqual([
      '/home/dev/demo-app/CLAUDE.md',
      '/home/dev/demo-app/src/auth.ts',
      '/home/dev/demo-app/tests/auth.test.ts',
    ]);
    expect(analysis.files.map((file) => file.firstSeenSequence)).toEqual(
      [...analysis.files].map((file) => file.firstSeenSequence).sort((a, b) => a - b),
    );
  });

  it('reports the edited file as modified, because no result stated a create', async () => {
    const analysis = await analyzeFixtureMainOnly('tool-session.jsonl');

    expect(activityFor(analysis.files, '/home/dev/demo-app/src/auth.ts')).toMatchObject({
      reads: 1,
      searches: 0,
      edits: 2,
      writes: 0,
      group: 'modified',
      kind: 'source',
      kindDetection: 'inferred',
      source: 'main',
    });
  });

  it('reports the untouched reads as read-only with their inferred kinds', async () => {
    const analysis = await analyzeFixtureMainOnly('tool-session.jsonl');

    expect(activityFor(analysis.files, '/home/dev/demo-app/CLAUDE.md')).toMatchObject({
      reads: 1,
      group: 'read-only',
      kind: 'documentation',
    });
    expect(activityFor(analysis.files, '/home/dev/demo-app/tests/auth.test.ts')).toMatchObject({
      reads: 1,
      group: 'read-only',
      kind: 'test',
    });
  });
});

describe('file activity on the files-created-session fixture', () => {
  it('reports created only for the write whose result stated type "create"', async () => {
    const analysis = await analyzeFixtureMainOnly('files-created-session.jsonl');

    expect(
      analysis.files.map((file) => ({ path: file.path, group: file.group, writes: file.writes })),
    ).toEqual([
      { path: '/home/dev/demo-app/src/config.ts', group: 'created', writes: 1 },
      { path: '/home/dev/demo-app/src/legacy.ts', group: 'modified', writes: 1 },
      { path: '/home/dev/demo-app/docs/notes.md', group: 'modified', writes: 1 },
    ]);
  });

  it('keeps the created group after a later edit on the same path', async () => {
    const analysis = await analyzeFixtureMainOnly('files-created-session.jsonl');

    expect(activityFor(analysis.files, '/home/dev/demo-app/src/config.ts')).toMatchObject({
      writes: 1,
      edits: 1,
      group: 'created',
      kind: 'source',
    });
  });

  it('classifies the written markdown file as documentation', async () => {
    const analysis = await analyzeFixtureMainOnly('files-created-session.jsonl');

    expect(activityFor(analysis.files, '/home/dev/demo-app/docs/notes.md').kind).toBe(
      'documentation',
    );
  });
});
