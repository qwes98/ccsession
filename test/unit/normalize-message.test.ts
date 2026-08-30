/**
 * Unit tests for `src/normalization/normalize-message.ts`.
 *
 * Every raw line here is built in memory, so this file adds no fixtures. The human-prompt
 * heuristic is the load-bearing decision in the project: each rejection marker, the injected
 * block stripping, the slash-command wrapper, and the detection ranking are covered
 * individually.
 */
import { describe, expect, it } from 'vitest';

import type { HumanPromptDecision } from '../../src/normalization/normalize-message.js';
import {
  classifyUserMessage,
  extractAssistantText,
  stripCommandWrapper,
} from '../../src/normalization/normalize-message.js';
import type { RawContentBlock, RawTranscriptLine } from '../../src/parser/raw-types.js';

type HumanDecision = Extract<HumanPromptDecision, { isHuman: true }>;
type RejectedDecision = Extract<HumanPromptDecision, { isHuman: false }>;

/** A user-role transcript line with the envelope fields a real line carries. */
function line(fields: Record<string, unknown>): RawTranscriptLine {
  return {
    type: 'user',
    uuid: 'u-1',
    timestamp: '2026-01-01T00:00:00.000Z',
    sessionId: 'sess-normalize-message-0001',
    ...fields,
  } as RawTranscriptLine;
}

/** A user-role line whose `message.content` is `content`. */
function userMessage(content: unknown, fields: Record<string, unknown> = {}): RawTranscriptLine {
  return line({ message: { role: 'user', content }, ...fields });
}

function human(decision: HumanPromptDecision): HumanDecision {
  if (!decision.isHuman) throw new Error(`expected a human prompt, rejected: ${decision.reason}`);
  return decision;
}

function rejected(decision: HumanPromptDecision): RejectedDecision {
  if (decision.isHuman) throw new Error(`expected a rejection, got text: ${decision.text}`);
  return decision;
}

describe('classifyUserMessage — human text', () => {
  it('accepts plain string content as plain_text', () => {
    const decision = human(classifyUserMessage(userMessage('Implement login')));

    expect(decision.text).toBe('Implement login');
    expect(decision.detection).toBe('plain_text');
    expect(decision.commandName).toBeUndefined();
  });

  it('trims surrounding whitespace from the prompt text', () => {
    const decision = human(classifyUserMessage(userMessage('   Implement login\n\n')));

    expect(decision.text).toBe('Implement login');
  });

  it('joins text blocks with a newline', () => {
    const decision = human(
      classifyUserMessage(
        userMessage([
          { type: 'text', text: 'first line' },
          { type: 'text', text: 'second line' },
        ]),
      ),
    );

    expect(decision.text).toBe('first line\nsecond line');
    expect(decision.detection).toBe('plain_text');
  });

  it('collapses runs of three or more newlines', () => {
    const decision = human(classifyUserMessage(userMessage('alpha\n\n\n\nbeta')));

    expect(decision.text).toBe('alpha\n\nbeta');
  });
});

describe('classifyUserMessage — detection ranking', () => {
  it('reports origin_field when origin.kind is human', () => {
    const decision = human(
      classifyUserMessage(userMessage('Implement login', { origin: { kind: 'human' } })),
    );

    expect(decision.detection).toBe('origin_field');
    expect(decision.commandName).toBeUndefined();
  });

  it('reports slash_command for a command wrapper with no origin field', () => {
    const decision = human(
      classifyUserMessage(
        userMessage(
          '<command-name>/brainstorm</command-name><command-args>login flow</command-args>',
        ),
      ),
    );

    expect(decision.detection).toBe('slash_command');
    expect(decision.commandName).toBe('brainstorm');
    expect(decision.text).toBe('login flow');
  });

  it('ranks slash_command above origin_field when both signals are present', () => {
    const decision = human(
      classifyUserMessage(
        userMessage(
          '<command-name>/brainstorm</command-name><command-args>login flow</command-args>',
          { origin: { kind: 'human' } },
        ),
      ),
    );

    expect(decision.detection).toBe('slash_command');
    expect(decision.commandName).toBe('brainstorm');
  });

  it('sets commandName whenever a command wrapper was present, alongside typed remainder text', () => {
    const decision = human(
      classifyUserMessage(
        userMessage(
          'please check this\n<command-name>/verify</command-name>\n<command-args>the login change</command-args>',
        ),
      ),
    );

    expect(decision.commandName).toBe('verify');
    expect(decision.detection).toBe('slash_command');
    expect(decision.text).toBe('please check this\n\nthe login change');
  });

  it('keeps /name as the text for a bare invocation so the prompt is never empty', () => {
    const decision = human(
      classifyUserMessage(userMessage('<command-name>/clear-context</command-name>')),
    );

    expect(decision.text).toBe('/clear-context');
    expect(decision.commandName).toBe('clear-context');
    expect(decision.detection).toBe('slash_command');
  });

  it('falls back to plain_text when a command-name wrapper carries no name', () => {
    const decision = human(
      classifyUserMessage(userMessage('<command-name>   </command-name>\nrun the tests')),
    );

    expect(decision.detection).toBe('plain_text');
    expect(decision.commandName).toBeUndefined();
    expect(decision.text).toBe('run the tests');
  });

  it('treats an origin record without a kind field as plain_text', () => {
    const decision = human(
      classifyUserMessage(userMessage('Implement login', { origin: { source: 'cli' } })),
    );

    expect(decision.detection).toBe('plain_text');
  });
});

describe('classifyUserMessage — rejections', () => {
  it('rejects tool_result content', () => {
    const decision = rejected(
      classifyUserMessage(
        userMessage([{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }]),
      ),
    );

    expect(decision.reason).toBe('content contains tool_result blocks');
  });

  it('rejects a line mixing a tool_result block with text', () => {
    const decision = rejected(
      classifyUserMessage(
        userMessage([
          { type: 'text', text: 'here is the output' },
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' },
        ]),
      ),
    );

    expect(decision.reason).toBe('content contains tool_result blocks');
  });

  it('rejects isMeta lines', () => {
    const decision = rejected(
      classifyUserMessage(userMessage('injected context', { isMeta: true })),
    );

    expect(decision.reason).toBe('line is marked isMeta');
  });

  it('rejects turnCompanion lines', () => {
    const decision = rejected(
      classifyUserMessage(userMessage('injected context', { turnCompanion: true })),
    );

    expect(decision.reason).toBe('line is marked turnCompanion');
  });

  it('rejects isSidechain lines', () => {
    const decision = rejected(
      classifyUserMessage(userMessage('Find every caller', { isSidechain: true })),
    );

    expect(decision.reason).toBe('line is marked isSidechain');
  });

  it('rejects lines carrying an agentId', () => {
    const decision = rejected(
      classifyUserMessage(userMessage('Find every caller', { agentId: 'explore-1' })),
    );

    expect(decision.reason).toBe('line carries an agentId');
  });

  it('rejects isCompactSummary lines', () => {
    const decision = rejected(
      classifyUserMessage(userMessage('summary of the session so far', { isCompactSummary: true })),
    );

    expect(decision.reason).toBe('line is marked isCompactSummary');
  });

  it('rejects a non-human origin kind and names the kind in the reason', () => {
    const decision = rejected(
      classifyUserMessage(userMessage('hook output', { origin: { kind: 'hook' } })),
    );

    expect(decision.reason).toBe('line origin kind is "hook"');
  });

  it('rejects whitespace-only text', () => {
    const decision = rejected(classifyUserMessage(userMessage('   \n\t  \n ')));

    expect(decision.reason).toBe('content holds no text outside injected blocks');
  });

  it('rejects a whitespace-only text block array', () => {
    const decision = rejected(classifyUserMessage(userMessage([{ type: 'text', text: '  ' }])));

    expect(decision.reason).toBe('content holds no text outside injected blocks');
  });

  it('rejects content that is only an injected system-reminder block', () => {
    const decision = rejected(
      classifyUserMessage(
        userMessage('<system-reminder>\nThe user opened a new file.\n</system-reminder>'),
      ),
    );

    expect(decision.reason).toBe('content holds no text outside injected blocks');
  });

  it('rejects content that is only local-command output blocks', () => {
    const decision = rejected(
      classifyUserMessage(
        userMessage(
          '<local-command-caveat>caveat</local-command-caveat><local-command-stdout>done</local-command-stdout>',
        ),
      ),
    );

    expect(decision.reason).toBe('content holds no text outside injected blocks');
  });

  it('rejects teammate-message traffic', () => {
    const decision = rejected(
      classifyUserMessage(userMessage('<teammate-message from="alpha">status?</teammate-message>')),
    );

    expect(decision.reason).toBe('content contains a teammate-message block');
  });

  it('rejects task-notification traffic', () => {
    const decision = rejected(
      classifyUserMessage(userMessage('<task-notification id="7">finished</task-notification>')),
    );

    expect(decision.reason).toBe('content contains a task-notification block');
  });

  it('rejects a missing message content field', () => {
    const decision = rejected(classifyUserMessage(line({ message: { role: 'user' } })));

    expect(decision.reason).toBe('message content is missing');
  });

  it('rejects content that is neither a string nor a block array', () => {
    const decision = rejected(classifyUserMessage(userMessage(42)));

    expect(decision.reason).toBe('message content is missing');
  });

  it('rejects an empty content array', () => {
    const decision = rejected(classifyUserMessage(userMessage([])));

    expect(decision.reason).toBe('content holds no text outside injected blocks');
  });

  /**
   * Current behaviour: a text block accompanied by any non-text block (image, thinking) is not
   * counted as a human prompt. Reported as an observation, not asserted as desirable.
   */
  it('rejects a block array containing a non-text block', () => {
    const decision = rejected(
      classifyUserMessage(
        userMessage([
          { type: 'text', text: 'what does this screenshot show?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        ]),
      ),
    );

    expect(decision.reason).toBe('content contains blocks that are not text blocks');
  });
});

describe('classifyUserMessage — injected blocks around real text', () => {
  it('keeps the text a person typed alongside an injected reminder', () => {
    const decision = human(
      classifyUserMessage(
        userMessage(
          'Implement login\n<system-reminder>\nCLAUDE.md was updated.\n</system-reminder>',
        ),
      ),
    );

    expect(decision.text).toBe('Implement login');
    expect(decision.detection).toBe('plain_text');
  });

  it('strips several injected block kinds and keeps the remainder', () => {
    const decision = human(
      classifyUserMessage(
        userMessage(
          '<command-output>build ok</command-output>\nRun the tests\n<bash-stderr>warn</bash-stderr>',
        ),
      ),
    );

    expect(decision.text).toBe('Run the tests');
  });

  it('does not leak an injected block into the prompt across repeated calls', () => {
    const raw = userMessage('<system-reminder>a</system-reminder>Do the thing');

    const first = human(classifyUserMessage(raw));
    const second = human(classifyUserMessage(raw));

    expect(first.text).toBe('Do the thing');
    expect(second.text).toBe(first.text);
  });
});

describe('stripCommandWrapper', () => {
  it('returns the arguments as the prompt text', () => {
    expect(
      stripCommandWrapper(
        '<command-message>plan is running</command-message><command-name>/plan</command-name><command-args>ship login</command-args>',
      ),
    ).toEqual({ text: 'ship login', commandName: 'plan' });
  });

  it('keeps /name when the invocation carries no arguments', () => {
    expect(stripCommandWrapper('<command-name>/plan</command-name>')).toEqual({
      text: '/plan',
      commandName: 'plan',
    });
  });

  it('strips every leading slash from the command name', () => {
    expect(stripCommandWrapper('<command-name>//oh-my:plan</command-name>').commandName).toBe(
      'oh-my:plan',
    );
  });

  it('reports no commandName when the name block is empty', () => {
    const result = stripCommandWrapper('<command-name></command-name>leftover');

    expect(result.commandName).toBeUndefined();
    expect(result.text).toBe('leftover');
  });

  it('joins remainder text and arguments with a blank line', () => {
    expect(
      stripCommandWrapper(
        'typed first\n<command-name>/plan</command-name><command-args>args</command-args>',
      ),
    ).toEqual({ text: 'typed first\n\nargs', commandName: 'plan' });
  });

  it('returns arguments without a commandName when only the args block is present', () => {
    const result = stripCommandWrapper('<command-args>just args</command-args>');

    expect(result).toEqual({ text: 'just args' });
  });

  it('passes text with no wrapper through unchanged apart from tidying', () => {
    expect(stripCommandWrapper('  plain text  ')).toEqual({ text: 'plain text' });
  });

  it('returns empty text when the wrapper holds nothing at all', () => {
    expect(stripCommandWrapper('<command-name></command-name>')).toEqual({ text: '' });
  });
});

describe('extractAssistantText', () => {
  it('concatenates text blocks and skips thinking and tool_use blocks', () => {
    const blocks: RawContentBlock[] = [
      { type: 'thinking', thinking: 'the user wants login' },
      { type: 'text', text: 'Reading the auth module.' },
      { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/repo/src/auth.ts' } },
      { type: 'text', text: 'Editing it now.' },
    ];

    expect(extractAssistantText(blocks)).toBe('Reading the auth module.\n\nEditing it now.');
  });

  it('returns an empty string for undefined blocks', () => {
    expect(extractAssistantText(undefined)).toBe('');
  });

  it('returns an empty string for an empty block array', () => {
    expect(extractAssistantText([])).toBe('');
  });

  it('returns an empty string when only non-text blocks are present', () => {
    expect(
      extractAssistantText([
        { type: 'thinking', thinking: 'hmm' },
        { type: 'tool_use', id: 'toolu_2', name: 'Bash', input: { command: 'pnpm test' } },
      ]),
    ).toBe('');
  });

  it('skips whitespace-only and text-less blocks', () => {
    expect(
      extractAssistantText([
        { type: 'text', text: '   ' },
        { type: 'text' },
        { type: 'text', text: '  kept  ' },
      ]),
    ).toBe('kept');
  });
});
