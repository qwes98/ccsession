/**
 * Unit tests for `src/report/markdown.ts`.
 *
 * The Markdown report is the shareable artefact, so three properties matter and are asserted
 * here: it always carries the same fourteen sections in the same order (a report can be diffed
 * against another report only if its shape is fixed); a section with nothing in it says so
 * rather than disappearing; and transcript content can never break the structure it sits in.
 *
 * The vocabulary assertion runs over every fixture in `test/fixtures`: the renderer is only
 * allowed to state what the transcript recorded, never to assess it.
 *
 * Fixtures used are the shared ones; this file adds none of its own. The one snapshot has the
 * absolute transcript path masked out, so it does not depend on where the repo is checked out.
 */
import { readdirSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { analyzeEvents } from '../../src/analysis/analyze-session.js';
import type {
  AssistantMessageEvent,
  NormalizedEvent,
  UserPromptEvent,
} from '../../src/domain/events.js';
import type { SessionAnalysis } from '../../src/domain/session.js';
import { renderMarkdown } from '../../src/report/markdown.js';
import {
  analyzeFixture,
  findBannedVocabulary,
  fixtureDescriptor,
  fixturePath,
} from '../helpers/fixtures.js';

/** The section order the project specifies. Every report carries all of them. */
const REQUIRED_HEADINGS = [
  'Session Metadata',
  'User Prompts',
  'Assistant Messages',
  'Activity Timeline',
  'Files Read',
  'Files Searched',
  'Files Modified',
  'Files Created',
  'Shell Commands',
  'Skills',
  'Agents',
  'MCP Activity',
  'Derived Facts',
  'Parser Warnings',
];

/** What an empty section prints instead of vanishing. */
const NONE_OBSERVED = '_None observed._';

/** H2 headings only: an `### Agent 1` sub-heading and quoted transcript text must not match. */
function headings(markdown: string): string[] {
  return [...markdown.matchAll(/^## (.+)$/gm)].map((match) => match[1] ?? '');
}

/** The body of one H2 section, up to the next H2 or the closing note. */
function sectionBody(markdown: string, title: string): string {
  const lines = markdown.split('\n');
  const start = lines.indexOf(`## ${title}`);
  expect(start, `section "${title}" is missing`).toBeGreaterThanOrEqual(0);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('## ') || line === '---');
  return (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
}

/** An analysis assembled from hand-built events, so a single field can be put under test. */
function analysisOf(events: NormalizedEvent[]): SessionAnalysis {
  return analyzeEvents({
    descriptor: fixtureDescriptor('markdown-inline.jsonl'),
    mainEvents: events,
    subagentBundles: [],
    warnings: [],
  });
}

function prompt(text: string, sequence = 1): UserPromptEvent {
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

function assistant(text: string, sequence = 2): AssistantMessageEvent {
  return {
    id: `assistant-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'assistant_message',
    text,
  };
}

/** Every fixture transcript, so the vocabulary rule is checked against all of them. */
function fixtureNames(): string[] {
  return readdirSync(fixturePath())
    .filter((name) => name.endsWith('.jsonl'))
    .sort();
}

describe('renderMarkdown section structure', () => {
  it('emits every required H2 heading, in the project order', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');

    expect(headings(renderMarkdown(analysis))).toEqual(REQUIRED_HEADINGS);
  });

  it('emits the same headings for a session with no observed activity', () => {
    const markdown = renderMarkdown(analysisOf([]));

    expect(headings(markdown)).toEqual(REQUIRED_HEADINGS);
  });

  it('emits the same headings for every fixture', async () => {
    for (const name of fixtureNames()) {
      const analysis = await analyzeFixture(name);

      expect(headings(renderMarkdown(analysis)), name).toEqual(REQUIRED_HEADINGS);
    }
  });

  it('opens with the report title and closes with the no-assessment note', () => {
    const markdown = renderMarkdown(analysisOf([]));

    expect(markdown.startsWith('# Claude Code Session\n')).toBe(true);
    expect(markdown).toContain(
      'This report describes activity observed in the session transcript. It states what the ' +
        'transcript recorded and makes no assessment of it.',
    );
    expect(markdown.endsWith('\n')).toBe(true);
  });
});

describe('renderMarkdown empty sections', () => {
  it('prints "None observed" rather than dropping a section', () => {
    const markdown = renderMarkdown(analysisOf([]));

    // Metadata and Derived Facts always have content; Parser Warnings has its own wording.
    const alwaysPopulated = new Set(['Session Metadata', 'Derived Facts', 'Parser Warnings']);
    for (const title of REQUIRED_HEADINGS) {
      if (alwaysPopulated.has(title)) continue;

      expect(sectionBody(markdown, title), title).toBe(NONE_OBSERVED);
    }
  });

  it('states that no parser warnings were recorded when there are none', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');

    expect(sectionBody(renderMarkdown(analysis), 'Parser Warnings')).toBe(
      '_No parser warnings were recorded._',
    );
  });

  it('keeps the empty sections of a populated report', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');
    const markdown = renderMarkdown(analysis);

    expect(sectionBody(markdown, 'Files Searched')).toBe(NONE_OBSERVED);
    expect(sectionBody(markdown, 'Files Created')).toBe(NONE_OBSERVED);
    expect(sectionBody(markdown, 'Skills')).toBe(NONE_OBSERVED);
    expect(sectionBody(markdown, 'Agents')).toBe(NONE_OBSERVED);
    expect(sectionBody(markdown, 'MCP Activity')).toBe(NONE_OBSERVED);
    expect(sectionBody(markdown, 'Files Modified')).not.toBe(NONE_OBSERVED);
  });
});

describe('renderMarkdown content', () => {
  it('reports the observed activity of the canonical tool session', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');
    const markdown = renderMarkdown(analysis);

    expect(sectionBody(markdown, 'User Prompts')).toContain('> Implement login');
    expect(sectionBody(markdown, 'Activity Timeline')).toContain(
      '| 0009 | command | main | pnpm test | failed |',
    );
    expect(sectionBody(markdown, 'Shell Commands')).toContain(
      '| 0017 | pnpm typecheck | typecheck | success |',
    );
    expect(sectionBody(markdown, 'Files Modified')).toContain(
      '- /home/dev/demo-app/src/auth.ts — kind: source (inferred) — ' +
        'reads 1, searches 0, edits 2, writes 0 — lane: main',
    );
    expect(sectionBody(markdown, 'Derived Facts')).toContain(
      '- Files with an observed Read before the first modification: 2',
    );
  });

  it('labels metadata times as UTC and names the project directory source', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');
    const metadata = sectionBody(renderMarkdown(analysis), 'Session Metadata');

    expect(metadata).toContain('| Started (UTC) | 2026-08-30 11:00 UTC |');
    expect(metadata).toContain('| Project directory source | a cwd recorded in the transcript |');
    expect(metadata).toContain(
      'Every value shown as `unknown` was not recorded in the transcript.',
    );
  });

  it('records the agent link basis and the observed child activity', async () => {
    const analysis = await analyzeFixture('agent-session.jsonl');
    const agents = sectionBody(renderMarkdown(analysis), 'Agents');

    expect(agents).toContain('### Agent 1 — Explore');
    expect(agents).toContain('- Agent id: explore-1');
    expect(agents).toContain('(matched on agent id)');
    expect(agents).toContain('- Tool calls: 3');
    expect(agents).toContain('    - /home/dev/demo-app/src/cache.ts');
  });

  it('splits MCP tool names into server and tool', async () => {
    const analysis = await analyzeFixture('mcp-session.jsonl');
    const mcp = sectionBody(renderMarkdown(analysis), 'MCP Activity');

    expect(mcp).toContain('| 0003 | github | search\\_code |');
    // The transcript stated no outcome for this call, so the Result cell stays empty.
    expect(mcp).toContain('| 0007 | a | b\\_\\_c | mcp\\_\\_a\\_\\_b\\_\\_c | main |  |');
  });

  it('tabulates parser warnings with their stage and line', async () => {
    const analysis = await analyzeFixture('malformed-session.jsonl');
    const warnings = sectionBody(renderMarkdown(analysis), 'Parser Warnings');

    expect(warnings).toContain('| Stage | Line | Path | Reason |');
    expect(warnings).toContain('| parse | 4 |');
    expect(warnings).toContain('expected a JSON object, found number');
  });

  it('states how much of a long assistant message it kept', () => {
    const long = 'x'.repeat(700);
    const markdown = renderMarkdown(analysisOf([prompt('go'), assistant(long)]));

    expect(markdown).toContain('_Truncated to 500 characters; the message holds 700._');
    expect(markdown).not.toContain('x'.repeat(501));
  });
});

describe('renderMarkdown escaping', () => {
  it('escapes table-breaking characters so a timeline row keeps its five cells', () => {
    const markdown = renderMarkdown(analysisOf([prompt('add | pipe [bracket] *star*')]));
    const row = markdown.split('\n').find((line) => line.startsWith('| 0001 | prompt |'));

    expect(row).toBeDefined();
    expect(row).toContain('add \\| pipe \\[bracket\\] \\*star\\*');
    // Leading and trailing empties plus the five cells.
    expect(row?.split(/(?<!\\)\|/)).toHaveLength(7);
  });

  it('escapes quoted prompt text line by line and marks an empty prompt', () => {
    const markdown = renderMarkdown(analysisOf([prompt('first _line_\n\nthird `line`')]));
    const prompts = sectionBody(markdown, 'User Prompts');

    expect(prompts).toContain('> first \\_line\\_');
    expect(prompts).toContain('> third \\`line\\`');
    expect(prompts).toContain(
      'Prompt text is reproduced as recorded, with Markdown control characters escaped.',
    );
  });

  it('marks a whitespace-only assistant message rather than printing a bare quote', () => {
    const markdown = renderMarkdown(analysisOf([assistant('   ')]));

    expect(sectionBody(markdown, 'Assistant Messages')).toContain('> _(no text recorded)_');
  });
});

describe('renderMarkdown options', () => {
  it('applies path redaction to the rendered report', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');
    const markdown = renderMarkdown(analysis, {
      redact: { redactPaths: true, projectDirectory: '/home/dev/demo-app' },
    });

    // `<` and `>` are Markdown control characters, so the placeholder arrives escaped.
    expect(markdown).toContain('\\<project\\>/src/auth.ts');
    expect(markdown).toContain('| Project directory | \\<project\\> |');
    expect(markdown).not.toContain('/home/dev/demo-app/src/auth.ts');
  });

  it('leaves paths alone when no redact option is given', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');

    expect(renderMarkdown(analysis)).toContain('/home/dev/demo-app/src/auth.ts');
  });

  it('renders identical output for the same analysis', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');

    expect(renderMarkdown(analysis)).toBe(renderMarkdown(analysis));
  });
});

describe('renderMarkdown vocabulary', () => {
  it('emits no evaluative vocabulary for any fixture', async () => {
    for (const name of fixtureNames()) {
      const analysis = await analyzeFixture(name);

      expect(findBannedVocabulary(renderMarkdown(analysis)), name).toEqual([]);
    }
  });

  it('emits no evaluative vocabulary for an empty session or a redacted report', async () => {
    const analysis = await analyzeFixture('agent-session.jsonl');

    expect(findBannedVocabulary(renderMarkdown(analysisOf([])))).toEqual([]);
    expect(
      findBannedVocabulary(
        renderMarkdown(analysis, { redact: { projectDirectory: '/home/dev/demo-app' } }),
      ),
    ).toEqual([]);
  });
});

describe('renderMarkdown snapshot', () => {
  it('matches the recorded report for the tool session', async () => {
    const analysis = await analyzeFixture('tool-session.jsonl');
    // The transcript path is absolute and therefore checkout-specific; everything else in the
    // report comes from the fixture and is stable.
    const markdown = renderMarkdown(analysis).replace(
      /^\| Transcript \| .*$/m,
      '| Transcript | <fixture transcript> |',
    );

    expect(markdown).not.toContain(fixturePath());
    expect(markdown).toMatchSnapshot();
  });
});
