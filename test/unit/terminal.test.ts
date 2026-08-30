/**
 * Unit tests for `src/report/terminal.ts`.
 *
 * The terminal renderer is the default output, so the contract under test is: every section is
 * printed even when it holds nothing (a reader must be able to tell "the transcript recorded
 * none of this" apart from "this report does not cover that"); truncating the timeline says how
 * much was left out rather than silently shortening it; and nothing but a heading ever carries
 * an ANSI escape, and only when colour was asked for.
 *
 * The vocabulary assertion runs over every fixture in `test/fixtures`: the renderer states what
 * the transcript recorded and does not assess it.
 *
 * Fixtures used are the shared ones; this file adds none of its own.
 */
import { readdirSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { analyzeEvents } from '../../src/analysis/analyze-session.js';
import type { NormalizedEvent, UserPromptEvent } from '../../src/domain/events.js';
import type { SessionDescriptor, SessionSummary } from '../../src/discovery/types.js';
import type { SessionAnalysis } from '../../src/domain/session.js';
import { renderSessionList, renderTerminal } from '../../src/report/terminal.js';
import {
  analyzeFixture,
  findBannedVocabulary,
  fixtureDescriptor,
  fixturePath,
} from '../helpers/fixtures.js';

/** Section order of the terminal report. */
const SECTION_TITLES = [
  'Session',
  'Observed Activity',
  'Timeline',
  'Files Read',
  'Files Searched',
  'Files Modified',
  'Files Created',
  'Commands',
  'Skills',
  'Agents',
  'MCP Activity',
  'Derived Facts',
  'Warnings',
];

/** What an empty section prints instead of vanishing. */
const NONE_OBSERVED = '(none observed)';

/**
 * The escape byte. Matching it with a plain string rather than a regular expression keeps a
 * control character out of a pattern, which the lint rules forbid.
 */
const ESC = '\u001b';
const BOLD = `${ESC}[1m`;
const RESET = `${ESC}[0m`;

/** Whether the output carries any ANSI escape at all. */
function hasAnsi(output: string): boolean {
  return output.includes(ESC);
}

/** The same output with the heading escapes removed. */
function stripAnsi(output: string): string {
  return output.split(BOLD).join('').split(RESET).join('');
}

interface Section {
  title: string;
  divider: string;
  body: string[];
}

/** Splits the report into its sections: a heading, its underline, then indented body lines. */
function sections(output: string): Section[] {
  return output
    .trimEnd()
    .split('\n\n')
    .map((block) => {
      const [title = '', divider = '', ...body] = block.split('\n');
      return { title, divider, body };
    });
}

function bodyOf(output: string, title: string): string[] {
  const found = sections(output).find((section) => section.title === title);
  expect(found, `section "${title}" is missing`).toBeDefined();
  return found?.body ?? [];
}

/** An analysis assembled from hand-built events, so a single field can be put under test. */
function analysisOf(events: NormalizedEvent[]): SessionAnalysis {
  return analyzeEvents({
    descriptor: fixtureDescriptor('terminal-inline.jsonl'),
    mainEvents: events,
    subagentBundles: [],
    warnings: [],
  });
}

function prompt(text: string, sequence: number): UserPromptEvent {
  return {
    id: `prompt-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'user_prompt',
    text,
    detection: 'plain_text',
  };
}

function descriptor(sessionId: string, projectDirectory: string): SessionDescriptor {
  return {
    sessionId,
    transcriptPath: `/home/dev/.claude/projects/-home-dev-demo-app/${sessionId}.jsonl`,
    projectDirectory,
    projectDirectoryDetection: 'observed-cwd',
    modifiedAt: new Date('2026-03-04T05:06:07.000Z'),
    sizeBytes: 128,
  };
}

function fixtureNames(): string[] {
  return readdirSync(fixturePath())
    .filter((name) => name.endsWith('.jsonl'))
    .sort();
}

describe('renderTerminal section structure', () => {
  it('prints every section, in order, for a populated session', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');

    expect(sections(renderTerminal(analysis)).map((section) => section.title)).toEqual(
      SECTION_TITLES,
    );
  });

  it('prints every section, in order, for a session with no observed activity', () => {
    expect(sections(renderTerminal(analysisOf([]))).map((section) => section.title)).toEqual(
      SECTION_TITLES,
    );
  });

  it('underlines each heading to its own width and indents the body', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');

    for (const section of sections(renderTerminal(analysis))) {
      expect(section.divider, section.title).toBe('─'.repeat(section.title.length));
      for (const line of section.body) {
        expect(line.startsWith('  '), `${section.title}: ${line}`).toBe(true);
      }
    }
  });

  it('ends with a newline', () => {
    expect(renderTerminal(analysisOf([])).endsWith('\n')).toBe(true);
  });
});

describe('renderTerminal empty sections', () => {
  it('says "(none observed)" instead of dropping a section', () => {
    const output = renderTerminal(analysisOf([]));

    // Session, Observed Activity and Derived Facts always have content to print.
    const alwaysPopulated = new Set(['Session', 'Observed Activity', 'Derived Facts']);
    for (const title of SECTION_TITLES) {
      if (alwaysPopulated.has(title)) continue;

      expect(bodyOf(output, title), title).toEqual([`  ${NONE_OBSERVED}`]);
    }
  });

  it('keeps the empty sections of a populated report', async () => {
    const output = renderTerminal(await analyzeFixture('tool-session.jsonl'));

    expect(bodyOf(output, 'Files Searched')).toEqual([`  ${NONE_OBSERVED}`]);
    expect(bodyOf(output, 'Files Created')).toEqual([`  ${NONE_OBSERVED}`]);
    expect(bodyOf(output, 'Skills')).toEqual([`  ${NONE_OBSERVED}`]);
    expect(bodyOf(output, 'Agents')).toEqual([`  ${NONE_OBSERVED}`]);
    expect(bodyOf(output, 'MCP Activity')).toEqual([`  ${NONE_OBSERVED}`]);
    expect(bodyOf(output, 'Warnings')).toEqual([`  ${NONE_OBSERVED}`]);
    expect(bodyOf(output, 'Files Modified')).not.toEqual([`  ${NONE_OBSERVED}`]);
  });

  it('prints zero counts rather than omitting the activity section', () => {
    const activity = bodyOf(renderTerminal(analysisOf([])), 'Observed Activity').join('\n');

    expect(activity).toContain('Prompts         0');
    expect(activity).toContain('Tool Calls      0');
    expect(activity).toContain('MCP Calls       0');
  });
});

describe('renderTerminal timeline truncation', () => {
  it('states how many items were omitted', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');
    expect(analysis.timeline).toHaveLength(11);

    const timeline = bodyOf(renderTerminal(analysis, { timelineLimit: 3 }), 'Timeline');

    expect(timeline.at(-1)).toBe('  8 of 11 timeline items not shown (limit 3)');
    expect(timeline.some((line) => line.includes('Implement login'))).toBe(true);
    expect(timeline.some((line) => line.includes('pnpm typecheck'))).toBe(false);
  });

  it('reports every item as omitted when the limit is zero', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');

    expect(bodyOf(renderTerminal(analysis, { timelineLimit: 0 }), 'Timeline')).toEqual([
      '  11 of 11 timeline items not shown (limit 0)',
    ]);
  });

  it('says nothing about omissions when the limit covers every item', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');

    for (const timelineLimit of [11, 40, undefined]) {
      const output = renderTerminal(analysis, timelineLimit === undefined ? {} : { timelineLimit });

      expect(output, String(timelineLimit)).not.toContain('not shown');
      expect(output, String(timelineLimit)).toContain('pnpm typecheck');
    }
  });

  it('prints every item when the limit is negative or non-finite', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');

    for (const timelineLimit of [-1, Number.POSITIVE_INFINITY, Number.NaN]) {
      const timeline = bodyOf(renderTerminal(analysis, { timelineLimit }), 'Timeline');

      expect(timeline.join('\n'), String(timelineLimit)).not.toContain('not shown');
      expect(timeline.join('\n'), String(timelineLimit)).toContain('pnpm typecheck');
    }
  });

  it('leaves an empty timeline saying "(none observed)" rather than counting omissions', () => {
    expect(bodyOf(renderTerminal(analysisOf([]), { timelineLimit: 0 }), 'Timeline')).toEqual([
      `  ${NONE_OBSERVED}`,
    ]);
  });
});

describe('renderTerminal colour', () => {
  it('emits no ANSI escape codes when colour is not requested', async () => {
    for (const name of fixtureNames()) {
      const analysis = await analyzeFixture(name);

      expect(hasAnsi(renderTerminal(analysis)), name).toBe(false);
      expect(hasAnsi(renderTerminal(analysis, {})), name).toBe(false);
      expect(hasAnsi(renderTerminal(analysis, { color: false })), name).toBe(false);
    }
  });

  it('emits no ANSI escape codes for an empty session', () => {
    expect(hasAnsi(renderTerminal(analysisOf([])))).toBe(false);
    expect(hasAnsi(renderTerminal(analysisOf([]), { color: false }))).toBe(false);
  });

  it('wraps only the headings when colour is requested', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');
    const colored = renderTerminal(analysis, { color: true });

    expect(colored).toContain(`${BOLD}Session${RESET}`);
    expect(colored).toContain(`${BOLD}Derived Facts${RESET}`);
    // Stripping the heading escapes must reproduce the uncoloured report exactly.
    expect(stripAnsi(colored)).toBe(renderTerminal(analysis));
  });
});

describe('renderTerminal content', () => {
  it('reports the observed activity of the canonical tool session', async () => {
    const output = renderTerminal(await analyzeFixture('tool-session.jsonl'));

    expect(bodyOf(output, 'Timeline').join('\n')).toContain('0009  COMMAND    pnpm test');
    expect(bodyOf(output, 'Timeline').join('\n')).toContain('RESULT: failed');
    expect(bodyOf(output, 'Commands').join('\n')).toContain('0017  typecheck  pnpm typecheck');
    expect(bodyOf(output, 'Commands').at(-1)).toBe(
      '  (command category is inferred from the command text)',
    );
    expect(bodyOf(output, 'Files Modified').join('\n')).toContain(
      '/home/dev/demo-app/src/auth.ts — kind: source (inferred)',
    );
    expect(bodyOf(output, 'Derived Facts').join('\n')).toContain(
      'Test command after the last modification: yes',
    );
  });

  it('labels session times as UTC and names the project directory source', async () => {
    const session = bodyOf(renderTerminal(await analyzeFixture('tool-session.jsonl')), 'Session');

    expect(session.join('\n')).toContain('Started               2026-08-30 11:00 UTC');
    expect(session.join('\n')).toContain('(from a cwd recorded in the transcript)');
  });

  it('says "no modification observed" where a boundary flag would be meaningless', () => {
    const facts = bodyOf(renderTerminal(analysisOf([prompt('hello', 1)])), 'Derived Facts');

    expect(facts.join('\n')).toContain('First observed modification: none observed');
    expect(facts.join('\n')).toContain(
      'Test command after the last modification: no modification observed',
    );
  });

  it('lists warnings with the stage that produced them', async () => {
    const warnings = bodyOf(
      renderTerminal(await analyzeFixture('malformed-session.jsonl')),
      'Warnings',
    );

    expect(warnings.join('\n')).toContain('[parse] line 4: expected a JSON object, found number');
  });

  it('applies path redaction to the rendered report', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');
    const output = renderTerminal(analysis, {
      redact: { redactPaths: true, projectDirectory: '/home/dev/demo-app' },
    });

    expect(output).toContain('<project>/src/auth.ts');
    expect(output).not.toContain('/home/dev/demo-app/src/auth.ts');
  });

  it('renders identical output for the same analysis', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');

    expect(renderTerminal(analysis)).toBe(renderTerminal(analysis));
  });
});

describe('renderSessionList', () => {
  const summaries: SessionSummary[] = [
    {
      descriptor: descriptor('aaaaaaaabbbbcccc', '/home/dev/demo-app'),
      startedAt: '2026-03-04T05:00:00.000Z',
      endedAt: '2026-03-04T05:06:00.000Z',
      durationSeconds: 360,
      promptCount: 2,
      toolCallCount: 9,
      timestampSource: 'transcript',
    },
    {
      descriptor: descriptor('ddddddddeeeeffff', '/home/dev/other-app'),
      promptCount: 0,
      toolCallCount: 0,
      timestampSource: 'filesystem',
    },
  ];

  it('says "(none observed)" for an empty listing', () => {
    expect(renderSessionList([])).toBe('(none observed)\n');
  });

  it('lists sessions with shortened ids and no ANSI when colour is not requested', () => {
    const output = renderSessionList(summaries);

    expect(hasAnsi(output)).toBe(false);
    expect(output.split('\n')[0]).toContain('Last activity (UTC)');
    expect(output).toContain('aaaaaaaa');
    expect(output).not.toContain('aaaaaaaabbbbcccc');
    expect(output).toContain('2026-03-04 05:06');
  });

  it('marks rows whose timestamps fall back to filesystem metadata', () => {
    const output = renderSessionList(summaries);

    expect(output).toContain('* timestamps fall back to filesystem metadata');
    const row = output.split('\n').find((line) => line.includes('dddddddd'));
    expect(row?.endsWith('  *')).toBe(true);
  });

  it('paints only the header row when colour is requested', () => {
    const colored = renderSessionList(summaries, { color: true });

    expect(colored.startsWith(BOLD)).toBe(true);
    expect(stripAnsi(colored)).toBe(renderSessionList(summaries));
  });

  it('emits no evaluative vocabulary', () => {
    expect(findBannedVocabulary(renderSessionList(summaries))).toEqual([]);
    expect(findBannedVocabulary(renderSessionList([]))).toEqual([]);
  });
});

describe('renderTerminal vocabulary', () => {
  it('emits no evaluative vocabulary for any fixture', async () => {
    for (const name of fixtureNames()) {
      const analysis = await analyzeFixture(name);

      expect(findBannedVocabulary(renderTerminal(analysis)), name).toEqual([]);
      expect(findBannedVocabulary(renderTerminal(analysis, { color: true })), name).toEqual([]);
    }
  });

  it('emits no evaluative vocabulary for an empty session or a truncated timeline', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');

    expect(findBannedVocabulary(renderTerminal(analysisOf([])))).toEqual([]);
    expect(findBannedVocabulary(renderTerminal(analysis, { timelineLimit: 1 }))).toEqual([]);
  });
});
