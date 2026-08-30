/**
 * Unit tests for `src/analysis/commands.ts`.
 *
 * The classification table is the bulk of this file: it is naming-convention matching, so the
 * cases are spelled out one command string at a time rather than described in prose. The
 * `buildCommandActivity` block asserts the surrounding rules — sequence ordering, and that
 * `success` is copied from the linked result and left unset when the transcript stated nothing.
 *
 * Uses the existing `test/fixtures/tool-session.jsonl`; adds no fixture.
 */
import { describe, expect, it } from 'vitest';

import {
  buildCommandActivity,
  classifyCommand,
  normalizeCommandText,
} from '../../src/analysis/commands.js';
import type { ToolCallEvent, ToolOperation, ToolResultEvent } from '../../src/domain/events.js';
import type { CommandCategory } from '../../src/domain/facts.js';
import { analyzeFixtureMainOnly } from '../helpers/fixtures.js';

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

interface ShellCallSpec {
  sequence: number;
  command?: string;
  toolName?: string;
  category?: ToolCallEvent['category'];
  source?: 'main' | 'subagent';
  agentId?: string;
}

function call(spec: ShellCallSpec): ToolCallEvent {
  const event: ToolCallEvent = {
    id: `call-${spec.sequence}`,
    sequence: spec.sequence,
    source: spec.source ?? 'main',
    origin: 'transcript',
    kind: 'tool_call',
    toolUseId: `use-${spec.sequence}`,
    toolName: spec.toolName ?? 'Bash',
    category: spec.category ?? 'shell',
    input: {},
  };
  if (spec.command !== undefined) event.command = spec.command;
  if (spec.agentId !== undefined) event.agentId = spec.agentId;
  return event;
}

function result(sequence: number, success?: boolean): ToolResultEvent {
  const event: ToolResultEvent = {
    id: `result-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'tool_result',
    toolUseId: `use-${sequence}`,
  };
  if (success !== undefined) event.success = success;
  return event;
}

function operation(spec: ShellCallSpec, resultEvent?: ToolResultEvent): ToolOperation {
  const made = call(spec);
  return resultEvent === undefined ? { call: made } : { call: made, result: resultEvent };
}

// ---------------------------------------------------------------------------
// classifyCommand
// ---------------------------------------------------------------------------

const CLASSIFICATION_CASES: Array<[string, CommandCategory]> = [
  // test
  ['pnpm test', 'test'],
  ['npm test', 'test'],
  ['npm t', 'test'],
  ['yarn test', 'test'],
  ['pytest', 'test'],
  ['pytest -q tests/', 'test'],
  ['cargo test', 'test'],
  ['go test ./...', 'test'],
  ['vitest run', 'test'],
  ['jest --runInBand', 'test'],
  ['python -m pytest', 'test'],
  ['npx vitest run', 'test'],
  ['deno test', 'test'],
  ['pnpm test:unit', 'test'],
  // lint
  ['pnpm lint', 'lint'],
  ['eslint .', 'lint'],
  ['ruff check .', 'lint'],
  ['cargo clippy', 'lint'],
  ['npm run lint', 'lint'],
  ['prettier --check .', 'lint'],
  // typecheck
  ['tsc --noEmit', 'typecheck'],
  ['pnpm typecheck', 'typecheck'],
  ['mypy src', 'typecheck'],
  ['go vet ./...', 'typecheck'],
  ['pnpm type-check', 'typecheck'],
  // build
  ['pnpm build', 'build'],
  ['cargo build', 'build'],
  ['make', 'build'],
  ['make build', 'build'],
  ['docker build .', 'build'],
  // git
  ['git diff', 'git'],
  ['git status', 'git'],
  ['git status --short --branch', 'git'],
  ['gh pr create --fill', 'git'],
  // install
  ['pnpm install', 'install'],
  ['npm ci', 'install'],
  ['pip install -r requirements.txt', 'install'],
  ['cargo add serde', 'install'],
  ['yarn', 'install'],
  // run
  ['node scripts/seed.js', 'run'],
  ['pnpm dev', 'run'],
  ['python scripts/seed.py', 'run'],
  ['./scripts/deploy.sh', 'run'],
  ['npm start', 'run'],
  // other
  ['ls -la', 'other'],
  ['cat notes.txt', 'other'],
  ['echo hello', 'other'],
  ['', 'other'],
  ['   ', 'other'],
];

describe('classifyCommand', () => {
  for (const [command, category] of CLASSIFICATION_CASES) {
    it(`classifies ${JSON.stringify(command)} as ${category}`, () => {
      expect(classifyCommand(command)).toBe(category);
    });
  }

  it('prefers the script name over the run sub-command', () => {
    expect(classifyCommand('pnpm run test')).toBe('test');
    expect(classifyCommand('npm run build')).toBe('build');
    expect(classifyCommand('yarn run lint')).toBe('lint');
  });

  it('sees past a leading environment assignment', () => {
    expect(classifyCommand('CI=1 pnpm test')).toBe('test');
    expect(classifyCommand('NODE_ENV=production FORCE_COLOR=0 pnpm build')).toBe('build');
  });

  it('sees past a transparent wrapper', () => {
    expect(classifyCommand('sudo apt-get install curl')).toBe('install');
    expect(classifyCommand('env pnpm typecheck')).toBe('typecheck');
    expect(classifyCommand('time pnpm test')).toBe('test');
  });

  it('skips a leading directory change and classifies the real command', () => {
    expect(classifyCommand('cd x && pnpm test')).toBe('test');
    expect(classifyCommand('cd packages/app && pnpm run lint')).toBe('lint');
    expect(classifyCommand('cd /repo; git status')).toBe('git');
  });

  it('classifies by the first command in a chain', () => {
    expect(classifyCommand('git status && pnpm test')).toBe('git');
    expect(classifyCommand('pnpm build | tee build.log')).toBe('build');
  });

  it('reads the command carried by a shell -c wrapper', () => {
    expect(classifyCommand('bash -c "pnpm test"')).toBe('test');
    expect(classifyCommand("sh -c 'cargo build'")).toBe('build');
  });

  it('classifies a package-manager filter flag value as part of the invocation', () => {
    expect(classifyCommand('pnpm --filter web test')).toBe('test');
  });

  it('reports other for a command it has no rule for', () => {
    expect(classifyCommand('frobnicate --all')).toBe('other');
  });
});

// ---------------------------------------------------------------------------
// normalizeCommandText
// ---------------------------------------------------------------------------

describe('normalizeCommandText', () => {
  it('collapses whitespace runs and trims', () => {
    expect(normalizeCommandText('  pnpm    test  ')).toBe('pnpm test');
    expect(normalizeCommandText('pnpm\ttest\n')).toBe('pnpm test');
  });

  it('leaves an already-normalized command unchanged', () => {
    expect(normalizeCommandText('pnpm test')).toBe('pnpm test');
  });

  it('returns an empty string for whitespace-only input', () => {
    expect(normalizeCommandText('   \n\t ')).toBe('');
  });
});

// ---------------------------------------------------------------------------
// buildCommandActivity
// ---------------------------------------------------------------------------

describe('buildCommandActivity', () => {
  it('records one entry per shell call that carried a command', () => {
    const activities = buildCommandActivity([
      operation({ sequence: 1, command: 'pnpm test' }),
      operation({ sequence: 2, command: 'git status' }),
    ]);

    expect(activities).toHaveLength(2);
    expect(activities.map((activity) => activity.command)).toEqual(['pnpm test', 'git status']);
    expect(activities.map((activity) => activity.category)).toEqual(['test', 'git']);
    expect(activities.map((activity) => activity.categoryDetection)).toEqual([
      'inferred',
      'inferred',
    ]);
  });

  it('keeps the command text as recorded and normalizes it separately', () => {
    const activities = buildCommandActivity([
      operation({ sequence: 1, command: '  pnpm    test  ' }),
    ]);

    expect(activities[0]?.command).toBe('  pnpm    test  ');
    expect(activities[0]?.normalizedCommand).toBe('pnpm test');
    expect(activities[0]?.category).toBe('test');
  });

  it('orders entries by call sequence regardless of input order', () => {
    const activities = buildCommandActivity([
      operation({ sequence: 7, command: 'pnpm build' }),
      operation({ sequence: 2, command: 'pnpm test' }),
      operation({ sequence: 5, command: 'git diff' }),
    ]);

    expect(activities.map((activity) => activity.sequence)).toEqual([2, 5, 7]);
    expect(activities.map((activity) => activity.command)).toEqual([
      'pnpm test',
      'git diff',
      'pnpm build',
    ]);
  });

  it('copies success from the linked result', () => {
    const activities = buildCommandActivity([
      operation({ sequence: 1, command: 'pnpm test' }, result(1, false)),
      operation({ sequence: 2, command: 'pnpm test' }, result(2, true)),
    ]);

    expect(activities.map((activity) => activity.success)).toEqual([false, true]);
  });

  it('leaves success unset when no result was linked', () => {
    const activities = buildCommandActivity([operation({ sequence: 1, command: 'pnpm test' })]);

    expect(activities[0]).not.toHaveProperty('success');
  });

  it('leaves success unset when the linked result stated no outcome', () => {
    const activities = buildCommandActivity([
      operation({ sequence: 1, command: 'pnpm test' }, result(1)),
    ]);

    expect(activities[0]).not.toHaveProperty('success');
  });

  it('skips calls that are not shell-category', () => {
    const activities = buildCommandActivity([
      operation({ sequence: 1, toolName: 'Read', category: 'read', command: 'pnpm test' }),
      operation({ sequence: 2, command: 'pnpm test' }),
    ]);

    expect(activities).toHaveLength(1);
    expect(activities[0]?.sequence).toBe(2);
  });

  it('skips shell calls with no command and with an empty command', () => {
    const activities = buildCommandActivity([
      operation({ sequence: 1 }),
      operation({ sequence: 2, command: '' }),
      operation({ sequence: 3, command: 'pnpm test' }),
    ]);

    expect(activities.map((activity) => activity.sequence)).toEqual([3]);
  });

  it('carries the lane and agent id of the call', () => {
    const activities = buildCommandActivity([
      operation({ sequence: 1, command: 'pnpm test' }),
      operation({ sequence: 2, command: 'rg todo', source: 'subagent', agentId: 'explore-1' }),
    ]);

    expect(activities[0]?.source).toBe('main');
    expect(activities[0]).not.toHaveProperty('agentId');
    expect(activities[1]?.source).toBe('subagent');
    expect(activities[1]?.agentId).toBe('explore-1');
  });

  it('returns an empty list when no operations were observed', () => {
    expect(buildCommandActivity([])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Through the parser
// ---------------------------------------------------------------------------

describe('command activity on the tool-session fixture', () => {
  it('lists the three observed commands with their categories and outcomes', async () => {
    const analysis = await analyzeFixtureMainOnly('tool-session.jsonl');

    expect(
      analysis.commands.map((activity) => ({
        command: activity.command,
        category: activity.category,
        success: activity.success,
      })),
    ).toEqual([
      { command: 'pnpm test', category: 'test', success: false },
      { command: 'pnpm test', category: 'test', success: true },
      { command: 'pnpm typecheck', category: 'typecheck', success: true },
    ]);
  });

  it('orders commands by sequence and marks every category as inferred', async () => {
    const analysis = await analyzeFixtureMainOnly('tool-session.jsonl');
    const sequences = analysis.commands.map((activity) => activity.sequence);

    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
    expect(new Set(analysis.commands.map((a) => a.categoryDetection))).toEqual(
      new Set(['inferred']),
    );
    expect(new Set(analysis.commands.map((a) => a.source))).toEqual(new Set(['main']));
  });
});
