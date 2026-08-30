/**
 * Unit tests for `src/analysis/skills.ts`.
 *
 * Uses the existing `test/fixtures/skill-session.jsonl`, whose first `attributionSkill`
 * message for `brainstorming` appears one line BEFORE the explicit `Skill` tool call, so the
 * de-duplication rule ("explicit outranks inferred regardless of order") is exercised against
 * real parsed events rather than only against hand-built ones. Adds no fixture.
 */
import { describe, expect, it } from 'vitest';

import { buildSkillUsage } from '../../src/analysis/skills.js';
import type {
  AssistantMessageEvent,
  NormalizedEvent,
  ToolCallEvent,
  ToolOperation,
  UserPromptEvent,
} from '../../src/domain/events.js';
import { analyzeFixture } from '../helpers/fixtures.js';

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

function skillCall(sequence: number, skillName?: string): ToolOperation {
  const call: ToolCallEvent = {
    id: `call-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'tool_call',
    toolName: 'Skill',
    category: 'skill',
    input: {},
  };
  if (skillName !== undefined) call.skillName = skillName;
  return { call };
}

function slashPrompt(sequence: number, commandName?: string): UserPromptEvent {
  const event: UserPromptEvent = {
    id: `prompt-${sequence}`,
    sequence,
    source: 'main',
    origin: 'transcript',
    kind: 'user_prompt',
    text: 'do the thing',
    detection: commandName === undefined ? 'plain_text' : 'slash_command',
  };
  if (commandName !== undefined) event.commandName = commandName;
  return event;
}

function attributed(
  sequence: number,
  attributionSkill?: string,
  source: 'main' | 'subagent' = 'main',
): AssistantMessageEvent {
  const event: AssistantMessageEvent = {
    id: `assistant-${sequence}`,
    sequence,
    source,
    origin: 'transcript',
    kind: 'assistant_message',
    text: 'reply',
  };
  if (attributionSkill !== undefined) event.attributionSkill = attributionSkill;
  return event;
}

// ---------------------------------------------------------------------------
// Detection kinds
// ---------------------------------------------------------------------------

describe('buildSkillUsage detection', () => {
  it('reports a Skill tool call as explicit', () => {
    expect(buildSkillUsage([], [skillCall(4, 'brainstorming')])).toEqual([
      {
        name: 'brainstorming',
        sequence: 4,
        detection: 'explicit',
        evidence: 'Skill tool call',
        source: 'main',
      },
    ]);
  });

  it('reports a slash-command prompt as explicit', () => {
    expect(buildSkillUsage([slashPrompt(2, 'verify')], [])).toEqual([
      {
        name: 'verify',
        sequence: 2,
        detection: 'explicit',
        evidence: 'slash command invocation',
        source: 'main',
      },
    ]);
  });

  it('reports an assistant attribution as inferred', () => {
    expect(buildSkillUsage([attributed(7, 'ultrawork')], [])).toEqual([
      {
        name: 'ultrawork',
        sequence: 7,
        detection: 'inferred',
        evidence: 'assistant message skill attribution',
        source: 'main',
      },
    ]);
  });

  it('carries the lane the signal was observed in', () => {
    const usages = buildSkillUsage([attributed(3, 'explore', 'subagent')], []);
    expect(usages[0]?.source).toBe('subagent');
  });

  it('ignores signals that name no skill', () => {
    const events: NormalizedEvent[] = [
      slashPrompt(1),
      attributed(2),
      attributed(3, '   '),
      // A user prompt that is not a slash command names no skill even with text.
      slashPrompt(4),
    ];
    expect(buildSkillUsage(events, [skillCall(5), skillCall(6, '  ')])).toEqual([]);
  });

  it('ignores tool calls that are not skill calls', () => {
    const call: ToolCallEvent = {
      id: 'call-1',
      sequence: 1,
      source: 'main',
      origin: 'transcript',
      kind: 'tool_call',
      toolName: 'Read',
      category: 'read',
      input: {},
      skillName: 'not-a-skill-call',
    };
    expect(buildSkillUsage([], [{ call }])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Name normalization
// ---------------------------------------------------------------------------

describe('buildSkillUsage name normalization', () => {
  it('drops the leading slash of a command name', () => {
    expect(buildSkillUsage([slashPrompt(1, '/verify')], [])[0]?.name).toBe('verify');
  });

  it('keeps a plugin qualifier, which is part of the invoked name', () => {
    const usages = buildSkillUsage([slashPrompt(1, '/oh-my-claudecode:ralph')], []);
    expect(usages[0]?.name).toBe('oh-my-claudecode:ralph');
  });
});

// ---------------------------------------------------------------------------
// De-duplication
// ---------------------------------------------------------------------------

describe('buildSkillUsage de-duplication', () => {
  it('keeps one entry per skill and lets explicit win over an earlier inferred one', () => {
    const events: NormalizedEvent[] = [
      attributed(1, 'brainstorming'),
      attributed(5, 'brainstorming'),
    ];
    const usages = buildSkillUsage(events, [skillCall(3, 'brainstorming')]);

    expect(usages).toHaveLength(1);
    expect(usages[0]).toEqual({
      name: 'brainstorming',
      sequence: 3,
      detection: 'explicit',
      evidence: 'Skill tool call',
      source: 'main',
    });
  });

  it('lets explicit win over a later inferred one too', () => {
    const usages = buildSkillUsage(
      [attributed(9, 'brainstorming')],
      [skillCall(2, 'brainstorming')],
    );
    expect(usages).toHaveLength(1);
    expect(usages[0]?.sequence).toBe(2);
    expect(usages[0]?.detection).toBe('explicit');
  });

  it('keeps the earliest occurrence within one detection kind', () => {
    const explicit = buildSkillUsage(
      [slashPrompt(6, 'verify')],
      [skillCall(2, 'verify'), skillCall(8, 'verify')],
    );
    expect(explicit).toHaveLength(1);
    expect(explicit[0]?.sequence).toBe(2);
    expect(explicit[0]?.evidence).toBe('Skill tool call');

    const inferred = buildSkillUsage([attributed(9, 'verify'), attributed(4, 'verify')], []);
    expect(inferred).toHaveLength(1);
    expect(inferred[0]?.sequence).toBe(4);
  });

  it('treats differently named skills as separate entries, ordered by sequence then name', () => {
    const events: NormalizedEvent[] = [attributed(5, 'zeta'), attributed(5, 'alpha')];
    const usages = buildSkillUsage(events, [skillCall(1, 'omega')]);
    expect(usages.map((usage) => usage.name)).toEqual(['omega', 'alpha', 'zeta']);
  });
});

// ---------------------------------------------------------------------------
// The skill-session fixture
// ---------------------------------------------------------------------------

describe('skill-session fixture', () => {
  it('reconstructs one entry per named skill', async () => {
    const analysis = await analyzeFixture('skill-session.jsonl');

    expect(analysis.skills).toEqual([
      {
        name: 'brainstorm',
        sequence: 1,
        detection: 'explicit',
        evidence: 'slash command invocation',
        source: 'main',
      },
      {
        name: 'brainstorming',
        sequence: 3,
        detection: 'explicit',
        evidence: 'Skill tool call',
        source: 'main',
      },
      {
        name: 'verify',
        sequence: 6,
        detection: 'inferred',
        evidence: 'assistant message skill attribution',
        source: 'main',
      },
    ]);
  });

  it('prefers the Skill call over the attribution that preceded it', async () => {
    const analysis = await analyzeFixture('skill-session.jsonl');

    // Line 2 attributes `brainstorming` before the Skill call on line 3 …
    const firstAttribution = analysis.assistantMessages.find(
      (message) => message.attributionSkill === 'brainstorming',
    );
    expect(firstAttribution?.sequence).toBe(2);

    // … and the reported entry is still the explicit one from line 3.
    const brainstorming = analysis.skills.filter((skill) => skill.name === 'brainstorming');
    expect(brainstorming).toHaveLength(1);
    expect(brainstorming[0]?.detection).toBe('explicit');
    expect(brainstorming[0]?.sequence).toBe(3);
  });

  it('marks the skills section inferred while any entry rests on attribution', async () => {
    const analysis = await analyzeFixture('skill-session.jsonl');
    expect(analysis.skills.some((skill) => skill.detection === 'inferred')).toBe(true);
    expect(analysis.provenance.skills).toBe('inferred');
  });

  it('keys slash-command reconstruction on a prompt that carries a command name', async () => {
    const analysis = await analyzeFixture('skill-session.jsonl');

    // Normalization sets `detection: "slash_command"` exactly when a command name was present,
    // which is what makes the two spellings of this rule interchangeable in skills.ts.
    for (const prompt of analysis.prompts) {
      expect(prompt.commandName !== undefined).toBe(prompt.detection === 'slash_command');
    }
    expect(analysis.prompts[0]?.commandName).toBe('brainstorm');
  });
});
