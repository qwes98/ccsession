/**
 * Tool-shape normalization.
 *
 * Everything that understands the raw `tool_use` / `tool_result` block layout lives here.
 * Values are only reported when the transcript actually carries them.
 */
import type {
  BaseEvent,
  ToolCallEvent,
  ToolCategory,
  ToolResultDetail,
  ToolResultEvent,
} from '../domain/events.js';
import { OUTPUT_PREVIEW_LIMIT } from '../domain/events.js';
import type { RawContentBlock, RawRecord, RawTranscriptLine } from '../parser/raw-types.js';
import { asBoolean, asNumber, asString, isRecord } from '../parser/raw-types.js';
import { normalizePath } from '../utils/paths.js';
import { capStrings, oneLine, truncate } from '../utils/text.js';

/**
 * Cap for string values retained inside `ToolCallEvent.input`.
 *
 * The input is kept so `--json` stays faithful, but a raw Write input can hold an entire file
 * body. The same limit governs tool output previews, so one documented number bounds everything
 * that can echo file content. Every field the analysis relies on — command, target paths, skill
 * name, agent prompt — is lifted onto a dedicated event field before this cap is applied, so
 * capping can never change an analysis result.
 */
const INPUT_STRING_LIMIT = OUTPUT_PREVIEW_LIMIT;

/** Cap for `ToolCallEvent.inputSummary`; it is a one-line hint, not a copy of the input. */
const INPUT_SUMMARY_LIMIT = 120;

const MCP_PREFIX = 'mcp__';

/**
 * Category per exact tool name. Deliberately partial: names that are not listed fall through
 * to `other`, so tools introduced by future Claude Code versions still normalize cleanly.
 */
const CATEGORY_BY_TOOL_NAME = new Map<string, ToolCategory>([
  ['read', 'read'],
  ['notebookread', 'read'],
  ['glob', 'search'],
  ['grep', 'search'],
  ['toolsearch', 'search'],
  ['write', 'write'],
  ['edit', 'edit'],
  ['multiedit', 'edit'],
  ['notebookedit', 'edit'],
  ['bash', 'shell'],
  ['bashoutput', 'shell'],
  ['killshell', 'shell'],
  ['agent', 'agent'],
  ['task', 'agent'],
  ['skill', 'skill'],
  ['websearch', 'web'],
  ['webfetch', 'web'],
]);

export function categorizeTool(toolName: string): ToolCategory {
  const lower = toolName.trim().toLowerCase();
  if (lower.startsWith(MCP_PREFIX)) return 'mcp';
  return CATEGORY_BY_TOOL_NAME.get(lower) ?? 'other';
}

/**
 * Split an `mcp__<server>__<tool>` name. The tool segment may itself contain `__`, so only the
 * first separator after the prefix is treated as the server boundary.
 */
export function parseMcpToolName(toolName: string): { server?: string; tool?: string } | undefined {
  const name = toolName.trim();
  if (!name.toLowerCase().startsWith(MCP_PREFIX)) return undefined;

  const rest = name.slice(MCP_PREFIX.length);
  const separator = rest.indexOf('__');
  const server = separator === -1 ? rest : rest.slice(0, separator);
  const tool = separator === -1 ? '' : rest.slice(separator + 2);

  const parsed: { server?: string; tool?: string } = {};
  if (server) parsed.server = server;
  if (tool) parsed.tool = tool;
  return parsed;
}

const SINGLE_PATH_KEYS = ['file_path', 'filePath', 'path', 'notebook_path', 'notebookPath'];
const PATH_ARRAY_KEYS = ['file_paths', 'filePaths', 'paths', 'notebook_paths'];
const NESTED_PATH_ARRAY_KEYS = ['edits'];
const PATTERN_TOOL_NAMES = new Set(['glob', 'grep']);

/** Characters that appear in regular expressions but not in ordinary path globs. */
const REGEX_ONLY_CHARACTERS = /[|()^$\\+]/;

function looksLikePathGlob(pattern: string): boolean {
  if (!pattern.includes('/')) return false;
  if (/\s/.test(pattern)) return false;
  return !REGEX_ONLY_CHARACTERS.test(pattern);
}

/**
 * Collect file paths named by a tool input, using well-known key names only.
 * Paths are never synthesised from anything the input does not state.
 */
export function extractTargetPaths(toolName: string, input: unknown): string[] {
  if (!isRecord(input)) return [];

  const collected: string[] = [];
  const collect = (value: unknown): void => {
    const text = asString(value)?.trim();
    if (!text) return;
    const normalized = normalizePath(text);
    if (normalized) collected.push(normalized);
  };

  for (const key of SINGLE_PATH_KEYS) collect(input[key]);

  for (const key of PATH_ARRAY_KEYS) {
    const value = input[key];
    if (Array.isArray(value)) for (const item of value) collect(item);
  }

  for (const key of NESTED_PATH_ARRAY_KEYS) {
    const value = input[key];
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      if (typeof item === 'string') {
        collect(item);
      } else if (isRecord(item)) {
        for (const nestedKey of SINGLE_PATH_KEYS) collect(item[nestedKey]);
      }
    }
  }

  if (PATTERN_TOOL_NAMES.has(toolName.trim().toLowerCase())) {
    const pattern = asString(input['pattern'])?.trim();
    if (pattern && looksLikePathGlob(pattern)) collect(pattern);
  }

  return [...new Set(collected)];
}

export function extractCommand(toolName: string, input: unknown): string | undefined {
  if (categorizeTool(toolName) !== 'shell') return undefined;
  if (!isRecord(input)) return undefined;
  return nonEmptyString(input['command']);
}

export function extractSkillName(toolName: string, input: unknown): string | undefined {
  if (categorizeTool(toolName) !== 'skill') return undefined;
  if (!isRecord(input)) return undefined;
  return firstString(input, ['skill', 'name', 'command']);
}

export function extractAgentFields(
  toolName: string,
  input: unknown,
): { agentType?: string; agentPrompt?: string; description?: string; agentName?: string } {
  if (categorizeTool(toolName) !== 'agent' || !isRecord(input)) return {};

  const fields: {
    agentType?: string;
    agentPrompt?: string;
    description?: string;
    agentName?: string;
  } = {};
  const agentName = nonEmptyString(input['name']);
  if (agentName) fields.agentName = agentName;
  const agentType = firstString(input, ['subagent_type', 'agentType', 'subagentType']);
  if (agentType) fields.agentType = agentType;
  const agentPrompt = nonEmptyString(input['prompt']);
  if (agentPrompt) fields.agentPrompt = agentPrompt;
  const description = firstString(input, ['description', 'name']);
  if (description) fields.description = description;
  return fields;
}

/** Keys carrying a short label on tools whose input shape has no category-specific handling. */
const SUMMARY_KEYS = ['description', 'query', 'url', 'pattern', 'name'];

/**
 * A one-line hint describing what a call was aimed at, in the terms its own input used.
 *
 * This is the only place that knows which key a given tool states its target under, so layers
 * above normalization never inspect an input shape. Nothing is invented: an input that states
 * none of the known keys yields no summary. See `ToolCallEvent.inputSummary`.
 */
function extractInputSummary(toolName: string, input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;

  switch (categorizeTool(toolName)) {
    case 'search': {
      const pattern = firstString(input, ['pattern', 'query']);
      if (pattern !== undefined) {
        const path = firstString(input, ['path']);
        return capSummary(path === undefined ? pattern : `${pattern} in ${path}`);
      }
      break;
    }
    case 'web': {
      const target = firstString(input, ['url', 'query']);
      if (target !== undefined) return capSummary(target);
      break;
    }
    case 'agent': {
      // agentType and agentPrompt already have dedicated fields; the label is what is left.
      const label = firstString(input, ['description', 'name']);
      if (label !== undefined) return capSummary(label);
      break;
    }
    default:
      break;
  }

  return capSummary(firstString(input, SUMMARY_KEYS));
}

function capSummary(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const summary = oneLine(value, INPUT_SUMMARY_LIMIT);
  return summary.length > 0 ? summary : undefined;
}

export function normalizeToolUse(block: RawContentBlock, base: BaseEvent): ToolCallEvent {
  const toolName = asString(block.name)?.trim() ?? '';
  const input = block.input;

  const event: ToolCallEvent = {
    ...base,
    kind: 'tool_call',
    toolName,
    category: categorizeTool(toolName),
    input: capStrings(input, INPUT_STRING_LIMIT),
  };

  const toolUseId = nonEmptyString(block.id);
  if (toolUseId) event.toolUseId = toolUseId;

  const targetPaths = extractTargetPaths(toolName, input);
  if (targetPaths.length > 0) event.targetPaths = targetPaths;

  const command = extractCommand(toolName, input);
  if (command) event.command = command;

  const skillName = extractSkillName(toolName, input);
  if (skillName) event.skillName = skillName;

  const agentFields = extractAgentFields(toolName, input);
  if (agentFields.agentType) event.agentType = agentFields.agentType;
  if (agentFields.agentPrompt) event.agentPrompt = agentFields.agentPrompt;
  if (agentFields.agentName) event.agentName = agentFields.agentName;

  const description =
    agentFields.description ?? (isRecord(input) ? nonEmptyString(input['description']) : undefined);
  if (description) event.description = description;

  const inputSummary = extractInputSummary(toolName, input);
  if (inputSummary) event.inputSummary = inputSummary;

  return event;
}

export function normalizeToolResult(
  block: RawContentBlock,
  line: RawTranscriptLine,
  base: BaseEvent,
): ToolResultEvent {
  const event: ToolResultEvent = { ...base, kind: 'tool_result' };

  const toolUseId = nonEmptyString(block.tool_use_id);
  if (toolUseId) event.toolUseId = toolUseId;

  const result = line.toolUseResult;
  applyOutcome(event, block, result);

  const preview = resultPreview(block.content, result);
  if (preview) event.outputPreview = preview;

  const detail = extractResultDetail(result);
  if (detail) event.detail = detail;

  return event;
}

/**
 * `is_error` is the only outcome signal the transcript states directly; `interrupted` is the
 * single documented fallback. Exit codes are not recorded and stderr carries no outcome, so
 * anything else leaves `success` unset.
 */
function applyOutcome(event: ToolResultEvent, block: RawContentBlock, result: unknown): void {
  const isError = asBoolean(block.is_error);
  if (isError === true) {
    event.success = false;
    event.isError = true;
    return;
  }
  if (isError === false) {
    event.success = true;
    event.isError = false;
    return;
  }
  if (isRecord(result) && result['interrupted'] === true) {
    event.success = false;
  }
}

function resultPreview(content: unknown, result: unknown): string | undefined {
  const fromBlock = blockContentText(content);
  if (fromBlock) return truncate(fromBlock, OUTPUT_PREVIEW_LIMIT);

  const stdout = isRecord(result) ? asString(result['stdout'])?.trim() : undefined;
  if (stdout) return truncate(stdout, OUTPUT_PREVIEW_LIMIT);

  return undefined;
}

/** `tool_result.content` is either a string or an array of blocks; only text blocks carry output. */
function blockContentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content.trim() || undefined;
  if (!Array.isArray(content)) return undefined;

  const parts: string[] = [];
  for (const item of content) {
    if (!isRecord(item) || item['type'] !== 'text') continue;
    const text = asString(item['text'])?.trim();
    if (text) parts.push(text);
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

/** Recognise the observed `toolUseResult` payloads. Unrecognised shapes yield no detail. */
function extractResultDetail(result: unknown): ToolResultDetail | undefined {
  if (!isRecord(result)) return undefined;

  const detail: ToolResultDetail = {};

  const nestedFile = result['file'];
  const filePath =
    asString(result['filePath'])?.trim() ??
    (isRecord(nestedFile) ? asString(nestedFile['filePath'])?.trim() : undefined);
  if (filePath) detail.filePath = normalizePath(filePath);

  const agentId = firstString(result, ['agentId', 'agent_id']);
  if (agentId) detail.agentId = agentId;

  const agentType = firstString(result, ['agentType', 'agent_type']);
  if (agentType) detail.agentType = agentType;

  const toolUseCount = asNumber(result['totalToolUseCount']);
  if (toolUseCount !== undefined) detail.agentToolUseCount = toolUseCount;

  const interrupted = asBoolean(result['interrupted']);
  if (interrupted !== undefined) detail.interrupted = interrupted;

  // File-writing results report whether the path was created or updated. That is observed
  // evidence, and it is the only thing that lets file grouping avoid guessing.
  const writeType = asString(result['type']);
  if (writeType === 'create' || writeType === 'update') detail.writeType = writeType;

  return Object.keys(detail).length > 0 ? detail : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  const text = asString(value);
  if (text === undefined) return undefined;
  return text.trim().length > 0 ? text : undefined;
}

function firstString(record: RawRecord, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = nonEmptyString(record[key]);
    if (value !== undefined) return value.trim();
  }
  return undefined;
}
