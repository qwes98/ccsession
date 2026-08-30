/**
 * Message-shape normalization.
 *
 * `classifyUserMessage` decides whether a user-role line is text a person typed. Claude Code
 * reuses the user role for tool results, injected context, hook output, and subagent traffic,
 * so the decision is made from explicit transcript markers and rejected with a stated reason
 * whenever a marker says the line came from somewhere other than a person.
 */
import type { RawContentBlock, RawTranscriptLine } from '../parser/raw-types.js';
import {
  asBoolean,
  asString,
  contentBlocks,
  contentString,
  isRecord,
} from '../parser/raw-types.js';

export type HumanPromptDecision =
  | {
      isHuman: true;
      text: string;
      detection: 'origin_field' | 'plain_text' | 'slash_command';
      commandName?: string;
    }
  | { isHuman: false; reason: string };

/** Blocks whose presence anywhere in the text identifies the message as agent-to-agent traffic. */
const AGENT_TRAFFIC_MARKERS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /<teammate-message\b/i, reason: 'content contains a teammate-message block' },
  { pattern: /<task-notification\b/i, reason: 'content contains a task-notification block' },
];

const INJECTED_BLOCK_NAMES = [
  'system-reminder',
  'local-command-caveat',
  'local-command-stdout',
  'command-output',
  'bash-stdout',
  'bash-stderr',
] as const;

const INJECTED_BLOCK_PATTERN = new RegExp(
  `<(${INJECTED_BLOCK_NAMES.join('|')})>[\\s\\S]*?<\\/\\1>`,
  'gi',
);
const INJECTED_TAG_PATTERN = new RegExp(`<\\/?(${INJECTED_BLOCK_NAMES.join('|')})>`, 'gi');

const COMMAND_BLOCK_NAMES = [
  'command-name',
  'command-message',
  'command-args',
  'command-contents',
  'local-command-stdout',
  'local-command-caveat',
] as const;

const COMMAND_BLOCK_PATTERN = new RegExp(
  `<(${COMMAND_BLOCK_NAMES.join('|')})>[\\s\\S]*?<\\/\\1>`,
  'gi',
);
const COMMAND_NAME_PATTERN = /<command-name>([\s\S]*?)<\/command-name>/i;
const COMMAND_ARGS_PATTERN = /<command-args>([\s\S]*?)<\/command-args>/i;

export function classifyUserMessage(line: RawTranscriptLine): HumanPromptDecision {
  if (line.isSidechain === true) return rejected('line is marked isSidechain');
  if (asString(line.agentId)) return rejected('line carries an agentId');
  if (line.isMeta === true) return rejected('line is marked isMeta');
  if (line.turnCompanion === true) return rejected('line is marked turnCompanion');
  if (asBoolean(line['isCompactSummary']) === true) {
    return rejected('line is marked isCompactSummary');
  }

  const originKind = isRecord(line.origin) ? asString(line.origin['kind']) : undefined;
  if (originKind !== undefined && originKind !== 'human') {
    return rejected(`line origin kind is "${originKind}"`);
  }

  const message = line.message;
  const blocks = contentBlocks(message);
  if (blocks?.some((block) => block.type === 'tool_result')) {
    return rejected('content contains tool_result blocks');
  }

  let rawText: string;
  const stringContent = contentString(message);
  if (stringContent !== undefined) {
    rawText = stringContent;
  } else if (blocks) {
    if (!blocks.every((block) => block.type === 'text')) {
      return rejected('content contains blocks that are not text blocks');
    }
    rawText = blocks.map((block) => asString(block.text) ?? '').join('\n');
  } else {
    return rejected('message content is missing');
  }

  for (const marker of AGENT_TRAFFIC_MARKERS) {
    if (marker.pattern.test(rawText)) return rejected(marker.reason);
  }

  const visible = stripInjectedBlocks(rawText);
  if (visible.length === 0) return rejected('content holds no text outside injected blocks');

  const wrapper = stripCommandWrapper(visible);
  const text = wrapper.text.trim();
  if (text.length === 0) return rejected('content holds no text outside injected blocks');

  // `slash_command` is the most specific label and is what skill reconstruction keys on, so
  // it wins over the weaker `origin_field` evidence when both are present.
  const detection =
    wrapper.commandName !== undefined
      ? 'slash_command'
      : originKind === 'human'
        ? 'origin_field'
        : 'plain_text';

  const decision: HumanPromptDecision = { isHuman: true, text, detection };
  if (wrapper.commandName !== undefined) decision.commandName = wrapper.commandName;
  return decision;
}

/**
 * Remove the `<command-*>` and `<local-command-*>` wrappers around a slash-command invocation.
 * Arguments are the text the person typed, so they become the prompt; a bare invocation keeps
 * `/name` so the prompt is never empty.
 */
export function stripCommandWrapper(text: string): { text: string; commandName?: string } {
  const nameMatch = COMMAND_NAME_PATTERN.exec(text);
  const argsMatch = COMMAND_ARGS_PATTERN.exec(text);

  const rawName = nameMatch?.[1]?.trim().replace(/^\/+/, '') ?? '';
  const commandName = rawName.length > 0 ? rawName : undefined;
  const args = argsMatch?.[1]?.trim() ?? '';

  const remainder = tidy(text.replace(COMMAND_BLOCK_PATTERN, ''));

  const parts: string[] = [];
  if (remainder) parts.push(remainder);
  if (args) parts.push(args);

  let out = parts.join('\n\n');
  if (out.length === 0 && commandName) out = `/${commandName}`;

  const result: { text: string; commandName?: string } = { text: out };
  if (commandName) result.commandName = commandName;
  return result;
}

/** Concatenate assistant text blocks. Thinking and tool_use blocks are not reconstructed. */
export function extractAssistantText(blocks: RawContentBlock[] | undefined): string {
  if (!blocks) return '';

  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type !== 'text') continue;
    const text = asString(block.text)?.trim();
    if (text) parts.push(text);
  }
  return parts.join('\n\n');
}

function stripInjectedBlocks(text: string): string {
  return tidy(text.replace(INJECTED_BLOCK_PATTERN, '').replace(INJECTED_TAG_PATTERN, ''));
}

function tidy(text: string): string {
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

function rejected(reason: string): HumanPromptDecision {
  return { isHuman: false, reason };
}
