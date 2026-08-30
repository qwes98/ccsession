/**
 * Unit tests for `src/report/redact.ts`.
 *
 * Redaction exists so a report can be shared: the project root becomes `<project>`, anything
 * else under the home directory becomes `~`, and the analysis the caller holds is never
 * touched. The rules that are easy to get wrong are the ones asserted hardest here — the
 * longest prefix has to win when the project sits inside the home directory, and a replacement
 * may only fire at a path boundary, so `/home/alice2` must never become `~2`.
 *
 * `node:os` is mocked to a fixed home directory: the report layer reads the real one, and a
 * test that depended on the machine's home would not be deterministic. No fixture file is
 * added by this suite; the shared `agent-session.jsonl` fixture is used read-only.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => '/home/alice' };
});

import { analyzeEvents } from '../../src/analysis/analyze-session.js';
import type {
  AssistantMessageEvent,
  NormalizedEvent,
  ToolCallEvent,
  ToolResultEvent,
  UserPromptEvent,
} from '../../src/domain/events.js';
import type { SessionDescriptor } from '../../src/discovery/types.js';
import type { AnalysisWarning, SessionAnalysis } from '../../src/domain/session.js';
import { makeRedactor, redactAnalysis } from '../../src/report/redact.js';
import { analyzeFixture, findBannedVocabulary } from '../helpers/fixtures.js';

/** The home directory the mock above reports. */
const HOME = '/home/alice';
/** A project root that sits *inside* the home directory, which is the interesting case. */
const PROJECT = '/home/alice/work/demo-app';

// ---------------------------------------------------------------------------
// Event builders
// ---------------------------------------------------------------------------

function base(sequence: number, id: string) {
  return {
    id,
    sequence,
    source: 'main' as const,
    origin: 'transcript' as const,
    cwd: PROJECT,
    timestamp: `2026-05-05T09:00:${String(sequence).padStart(2, '0')}.000Z`,
  };
}

function prompt(sequence: number, text: string): UserPromptEvent {
  return { ...base(sequence, `p-${sequence}`), kind: 'user_prompt', text, detection: 'plain_text' };
}

function assistant(sequence: number, text: string): AssistantMessageEvent {
  return { ...base(sequence, `a-${sequence}`), kind: 'assistant_message', text };
}

interface CallFields {
  sequence: number;
  toolUseId: string;
  toolName: string;
  category: ToolCallEvent['category'];
  input: unknown;
  targetPaths?: string[];
  command?: string;
}

function call(fields: CallFields): ToolCallEvent {
  const event: ToolCallEvent = {
    ...base(fields.sequence, `c-${fields.sequence}`),
    kind: 'tool_call',
    toolUseId: fields.toolUseId,
    toolName: fields.toolName,
    category: fields.category,
    input: fields.input,
  };
  if (fields.targetPaths !== undefined) event.targetPaths = fields.targetPaths;
  if (fields.command !== undefined) event.command = fields.command;
  return event;
}

interface ResultFields {
  sequence: number;
  toolUseId: string;
  success?: boolean;
  outputPreview?: string;
  filePath?: string;
}

function result(fields: ResultFields): ToolResultEvent {
  const event: ToolResultEvent = {
    ...base(fields.sequence, `r-${fields.sequence}`),
    kind: 'tool_result',
    toolUseId: fields.toolUseId,
  };
  if (fields.success !== undefined) event.success = fields.success;
  if (fields.outputPreview !== undefined) event.outputPreview = fields.outputPreview;
  if (fields.filePath !== undefined) event.detail = { filePath: fields.filePath };
  return event;
}

const AUTH = `${PROJECT}/src/auth.ts`;
const NOTES = `${HOME}/notes.md`;
const TEST_COMMAND = `pnpm test --reporter ${PROJECT}/tools/rep.js > ${HOME}/tmp/out.log`;

const DESCRIPTOR: SessionDescriptor = {
  sessionId: 'redact-session',
  transcriptPath: `${PROJECT}/.claude/transcript.jsonl`,
  projectDirectory: PROJECT,
  projectDirectoryDetection: 'observed-cwd',
  modifiedAt: new Date('2026-05-05T09:00:30.000Z'),
  sizeBytes: 0,
};

const WARNING: AnalysisWarning = {
  stage: 'parse',
  reason: `invalid JSON in ${PROJECT}/.claude/transcript.jsonl`,
  line: 4,
  path: `${PROJECT}/.claude/transcript.jsonl`,
};

/**
 * A session whose every redactable surface holds a path: prompt and assistant text, tool
 * inputs, target paths, result previews, a shell command, a repeated and failed command, and
 * a warning.
 */
function buildAnalysis(): SessionAnalysis {
  const events: NormalizedEvent[] = [
    prompt(1, `Update ${AUTH} and check ${NOTES}`),
    assistant(2, `Reading ${AUTH} first.`),
    call({
      sequence: 3,
      toolUseId: 'tool-read-1',
      toolName: 'Read',
      category: 'read',
      input: { file_path: AUTH },
      targetPaths: [AUTH],
    }),
    result({
      sequence: 4,
      toolUseId: 'tool-read-1',
      outputPreview: `contents of ${AUTH}`,
      filePath: AUTH,
    }),
    call({
      sequence: 5,
      toolUseId: 'tool-edit-1',
      toolName: 'Edit',
      category: 'edit',
      input: { file_path: AUTH, new_string: `import '${PROJECT}/src/token.ts';` },
      targetPaths: [AUTH],
    }),
    result({ sequence: 6, toolUseId: 'tool-edit-1', filePath: AUTH }),
    call({
      sequence: 7,
      toolUseId: 'tool-bash-1',
      toolName: 'Bash',
      category: 'shell',
      input: { command: TEST_COMMAND },
      command: TEST_COMMAND,
    }),
    result({ sequence: 8, toolUseId: 'tool-bash-1', success: false }),
    call({
      sequence: 9,
      toolUseId: 'tool-read-2',
      toolName: 'Read',
      category: 'read',
      input: { file_path: NOTES },
      targetPaths: [NOTES],
    }),
    result({ sequence: 10, toolUseId: 'tool-read-2', filePath: NOTES }),
    call({
      sequence: 11,
      toolUseId: 'tool-bash-2',
      toolName: 'Bash',
      category: 'shell',
      input: { command: TEST_COMMAND },
      command: TEST_COMMAND,
    }),
    result({ sequence: 12, toolUseId: 'tool-bash-2', success: true }),
  ];

  return analyzeEvents({
    descriptor: DESCRIPTOR,
    mainEvents: events,
    subagentBundles: [],
    warnings: [WARNING],
  });
}

let analysis: SessionAnalysis;

beforeEach(() => {
  analysis = buildAnalysis();
});

// ---------------------------------------------------------------------------
// makeRedactor
// ---------------------------------------------------------------------------

describe('makeRedactor prefixes', () => {
  it('replaces the project prefix with <project>', () => {
    const redact = makeRedactor({ projectDirectory: PROJECT });

    expect(redact(`${PROJECT}/src/auth.ts`)).toBe('<project>/src/auth.ts');
    expect(redact(PROJECT)).toBe('<project>');
  });

  it('replaces the home prefix with ~', () => {
    const redact = makeRedactor({});

    expect(redact(`${HOME}/notes.md`)).toBe('~/notes.md');
    expect(redact(HOME)).toBe('~');
  });

  it('lets the longer prefix win when the project sits inside the home directory', () => {
    const redact = makeRedactor({ projectDirectory: PROJECT });

    expect(redact(`${PROJECT}/src/auth.ts`)).toBe('<project>/src/auth.ts');
    expect(redact(`${HOME}/other/scratch.ts`)).toBe('~/other/scratch.ts');
    // Same string, both prefixes registered: the project label must be the one that lands.
    expect(redact(`ran ${PROJECT} from ${HOME}`)).toBe('ran <project> from ~');
  });

  it('does not redact a sibling directory whose name merely starts with the prefix', () => {
    const redact = makeRedactor({ projectDirectory: PROJECT });

    expect(redact('/home/alice2/notes.md')).toBe('/home/alice2/notes.md');
    expect(redact('/home/alice2')).toBe('/home/alice2');
    expect(redact('/home/aliceandbob/notes.md')).toBe('/home/aliceandbob/notes.md');
    expect(redact(`${PROJECT}ricot/src/x.ts`)).toBe('~/work/demo-appricot/src/x.ts');
  });

  it('replaces only at a path boundary', () => {
    const redact = makeRedactor({ projectDirectory: PROJECT });

    // A `.` continues the directory name, so the project prefix does not fire; home does.
    expect(redact(`${PROJECT}.bak/src/x.ts`)).toBe('~/work/demo-app.bak/src/x.ts');
    // A separator, the end of the string, and punctuation are all boundaries.
    expect(redact(`ran in ${PROJECT}, then exited`)).toBe('ran in <project>, then exited');
    expect(redact(`${PROJECT}/`)).toBe('<project>/');
  });

  it('redacts the backslash spelling of a prefix', () => {
    const redact = makeRedactor({ projectDirectory: PROJECT });

    expect(redact('\\home\\alice\\work\\demo-app\\src\\auth.ts')).toBe('<project>\\src\\auth.ts');
    expect(redact('\\home\\alice\\notes.md')).toBe('~\\notes.md');
  });

  it('leaves unrelated paths and empty strings alone', () => {
    const redact = makeRedactor({ projectDirectory: PROJECT });

    expect(redact('/srv/build/output.log')).toBe('/srv/build/output.log');
    expect(redact('')).toBe('');
    expect(redact('pnpm test')).toBe('pnpm test');
  });

  it('handles a project root outside the home directory', () => {
    const redact = makeRedactor({ projectDirectory: '/srv/app' });

    expect(redact('/srv/app/src/main.ts')).toBe('<project>/src/main.ts');
    expect(redact(`${HOME}/notes.md`)).toBe('~/notes.md');
  });

  it('is the identity function when redactPaths is explicitly false', () => {
    const redact = makeRedactor({ redactPaths: false, projectDirectory: PROJECT });

    expect(redact(`${PROJECT}/src/auth.ts`)).toBe(`${PROJECT}/src/auth.ts`);
    expect(redact(`${HOME}/notes.md`)).toBe(`${HOME}/notes.md`);
  });

  it('redacts when redactPaths is omitted or true', () => {
    expect(makeRedactor({ projectDirectory: PROJECT })(AUTH)).toBe('<project>/src/auth.ts');
    expect(makeRedactor({ redactPaths: true, projectDirectory: PROJECT })(AUTH)).toBe(
      '<project>/src/auth.ts',
    );
  });
});

// ---------------------------------------------------------------------------
// redactAnalysis
// ---------------------------------------------------------------------------

describe('redactAnalysis immutability', () => {
  it('does not mutate its input', () => {
    const before = structuredClone(analysis);

    redactAnalysis(analysis, { projectDirectory: PROJECT });

    expect(analysis).toEqual(before);
    expect(analysis.metadata.projectDirectory).toBe(PROJECT);
    expect(analysis.files[0]?.path).toBe(AUTH);
    expect(analysis.commands[0]?.command).toBe(TEST_COMMAND);
    expect(analysis.timeline[0]?.summary).toContain(AUTH);
  });

  it('returns fresh objects rather than the ones it was given', () => {
    const redacted = redactAnalysis(analysis, { projectDirectory: PROJECT });

    expect(redacted).not.toBe(analysis);
    expect(redacted.metadata).not.toBe(analysis.metadata);
    expect(redacted.files[0]).not.toBe(analysis.files[0]);
    expect(redacted.timeline[0]).not.toBe(analysis.timeline[0]);
    expect(redacted.derivedFacts).not.toBe(analysis.derivedFacts);
    expect(redacted.toolOperations[0]?.call).not.toBe(analysis.toolOperations[0]?.call);
  });

  it('does not mutate its input when redaction is switched off', () => {
    const before = structuredClone(analysis);
    const redacted = redactAnalysis(analysis, { redactPaths: false, projectDirectory: PROJECT });

    expect(analysis).toEqual(before);
    expect(redacted).toEqual(before);
    expect(redacted).not.toBe(analysis);
  });
});

describe('redactAnalysis coverage', () => {
  it('redacts session metadata', () => {
    const redacted = redactAnalysis(analysis, { projectDirectory: PROJECT });

    expect(redacted.metadata.projectDirectory).toBe('<project>');
    expect(redacted.metadata.transcriptPath).toBe('<project>/.claude/transcript.jsonl');
    expect(redacted.metadata.sessionId).toBe('redact-session');
  });

  it('redacts file paths', () => {
    const redacted = redactAnalysis(analysis, { projectDirectory: PROJECT });

    expect(redacted.files.map((file) => file.path)).toEqual([
      '<project>/src/auth.ts',
      '~/notes.md',
    ]);
    // Everything else about the file activity survives untouched.
    expect(redacted.files[0]?.edits).toBe(1);
    expect(redacted.files[0]?.group).toBe('modified');
  });

  it('redacts command text and its normalized form', () => {
    const redacted = redactAnalysis(analysis, { projectDirectory: PROJECT });

    for (const command of redacted.commands) {
      expect(command.command).toBe('pnpm test --reporter <project>/tools/rep.js > ~/tmp/out.log');
      expect(command.normalizedCommand).toBe(command.command);
      expect(command.category).toBe('test');
    }
    expect(redacted.commands).toHaveLength(2);
  });

  it('redacts timeline summaries', () => {
    const redacted = redactAnalysis(analysis, { projectDirectory: PROJECT });
    const summaries = redacted.timeline.map((item) => item.summary);

    expect(summaries).toContain('<project>/src/auth.ts');
    expect(summaries).toContain('~/notes.md');
    expect(summaries[0]).toBe('Update <project>/src/auth.ts and check ~/notes.md');
    for (const summary of summaries) {
      expect(summary).not.toContain(PROJECT);
      expect(summary).not.toContain(HOME);
    }
  });

  it('redacts prompts, assistant text, tool inputs, and tool results', () => {
    const redacted = redactAnalysis(analysis, { projectDirectory: PROJECT });

    expect(redacted.prompts[0]?.text).toBe('Update <project>/src/auth.ts and check ~/notes.md');
    expect(redacted.assistantMessages[0]?.text).toBe('Reading <project>/src/auth.ts first.');

    const read = redacted.toolOperations[0];
    expect(read?.call.targetPaths).toEqual(['<project>/src/auth.ts']);
    expect(read?.call.cwd).toBe('<project>');
    expect(read?.call.input).toEqual({ file_path: '<project>/src/auth.ts' });
    expect(read?.result?.outputPreview).toBe('contents of <project>/src/auth.ts');
    expect(read?.result?.detail?.filePath).toBe('<project>/src/auth.ts');

    const edit = redacted.toolOperations[1];
    expect(edit?.call.input).toEqual({
      file_path: '<project>/src/auth.ts',
      new_string: "import '<project>/src/token.ts';",
    });
  });

  it('redacts derived facts, including repeated and failed command entries', () => {
    const redacted = redactAnalysis(analysis, { projectDirectory: PROJECT });
    const facts = redacted.derivedFacts;

    expect(facts.filesObservedBeforeFirstModification).toEqual(['<project>/src/auth.ts']);
    expect(facts.commandsAfterLastModification.map((c) => c.command)).toEqual([
      'pnpm test --reporter <project>/tools/rep.js > ~/tmp/out.log',
      'pnpm test --reporter <project>/tools/rep.js > ~/tmp/out.log',
    ]);
    expect(facts.repeatedCommands[0]?.command).toBe(
      'pnpm test --reporter <project>/tools/rep.js > ~/tmp/out.log',
    );
    expect(facts.repeatedCommands[0]?.count).toBe(2);

    const followup = facts.failedCommandFollowups[0];
    expect(followup?.command).toBe('pnpm test --reporter <project>/tools/rep.js > ~/tmp/out.log');
    expect(followup?.activitiesBeforeNextSameCommand.map((item) => item.summary)).toEqual([
      '~/notes.md',
    ]);
  });

  it('redacts warnings', () => {
    const redacted = redactAnalysis(analysis, { projectDirectory: PROJECT });
    const warning = redacted.warnings[0];

    expect(warning?.reason).toBe('invalid JSON in <project>/.claude/transcript.jsonl');
    expect(warning?.path).toBe('<project>/.claude/transcript.jsonl');
    expect(warning?.line).toBe(4);
  });

  it('leaves no unredacted absolute path anywhere in the serialized analysis', () => {
    const redacted = redactAnalysis(analysis, { projectDirectory: PROJECT });
    const serialized = JSON.stringify(redacted);

    expect(serialized).not.toContain(PROJECT);
    expect(serialized).not.toContain(HOME);
    expect(serialized).toContain('<project>');
    expect(serialized).toContain('~/notes.md');
  });

  it('carries counts, provenance, and the schema version through unchanged', () => {
    const redacted = redactAnalysis(analysis, { projectDirectory: PROJECT });

    expect(redacted.schemaVersion).toBe(1);
    expect(redacted.metrics).toEqual(analysis.metrics);
    expect(redacted.promptMetrics).toEqual(analysis.promptMetrics);
    expect(redacted.provenance).toEqual(analysis.provenance);
    expect(redacted.mcp).toEqual(analysis.mcp);
  });

  it('redacts agent prompts and observed child activity', async () => {
    const agentAnalysis = await analyzeFixture('agent-session.jsonl');
    const redacted = redactAnalysis(agentAnalysis, { projectDirectory: '/home/dev/demo-app' });
    const agent = redacted.agents[0];

    expect(agent?.prompt).toBeDefined();
    expect(agent?.childActivity?.reads).toEqual([
      '<project>/src/cache.ts',
      '<project>/src/session.ts',
    ]);
    expect(agent?.childActivity?.searches).toEqual(['<project>/src']);
    expect(JSON.stringify(redacted)).not.toContain('/home/dev/demo-app');
  });

  it('emits no evaluative vocabulary through redaction', () => {
    const redacted = redactAnalysis(analysis, { projectDirectory: PROJECT });

    expect(findBannedVocabulary(JSON.stringify(redacted))).toEqual([]);
  });
});
