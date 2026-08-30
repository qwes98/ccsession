/**
 * Normalized event model.
 *
 * This is the boundary between raw Claude Code transcript structure and the rest of the
 * application. Nothing outside `src/parser` and `src/normalization` may look at raw
 * transcript shapes; everything downstream consumes `NormalizedEvent[]` only.
 */

/** Where an event was reconstructed from. Reserved for a future `"hook"` origin. */
export type EventOrigin = 'transcript';

/** Which agent lane produced the event. */
export type EventSource = 'main' | 'subagent';

/**
 * Epistemic status of a piece of data.
 * - `observed`  — explicitly present in the transcript.
 * - `derived`   — deterministically computed from observed events.
 * - `inferred`  — produced by a heuristic classifier; may be wrong.
 */
export type Provenance = 'observed' | 'derived' | 'inferred';

export interface BaseEvent {
  /** Stable identifier. Transcript `uuid` when available, otherwise a synthesized id. */
  id: string;
  /** Monotonic 1-based ordering index assigned during normalization. */
  sequence: number;
  /** ISO-8601 timestamp, when the transcript recorded one. */
  timestamp?: string;
  sessionId?: string;
  cwd?: string;
  source: EventSource;
  /** Identifier of the subagent lane, when the event belongs to one. */
  agentId?: string;
  /** Raw transcript `type` field, preserved for diagnostics only. */
  rawType?: string;
  origin: EventOrigin;
}

export interface UserPromptEvent extends BaseEvent {
  kind: 'user_prompt';
  text: string;
  /**
   * How the prompt was recognised as human input, most specific first.
   * - `slash_command`    — the message wraps a slash-command invocation (`commandName` set).
   * - `origin_field`     — the transcript carried an explicit human origin marker.
   * - `plain_text`       — a user-role message whose content is plain human text.
   */
  detection: 'origin_field' | 'plain_text' | 'slash_command';
  /** Slash command name when `detection === "slash_command"`. */
  commandName?: string;
}

export interface AssistantMessageEvent extends BaseEvent {
  kind: 'assistant_message';
  text: string;
  model?: string;
  /** Skill the transcript attributed this message to, when present. */
  attributionSkill?: string;
}

export type ToolCategory =
  'read' | 'search' | 'write' | 'edit' | 'shell' | 'agent' | 'skill' | 'mcp' | 'web' | 'other';

export interface ToolCallEvent extends BaseEvent {
  kind: 'tool_call';
  toolUseId?: string;
  toolName: string;
  category: ToolCategory;
  input: unknown;
  /** File paths named by the tool input, when the tool exposes them. */
  targetPaths?: string[];
  /** Shell command text for shell-category tools. */
  command?: string;
  /** Skill name for skill-category tools. */
  skillName?: string;
  /** Subagent type for agent-category tools. */
  agentType?: string;
  /** Prompt handed to the subagent for agent-category tools. */
  agentPrompt?: string;
  /**
   * Name the invocation was given, for agent-category tools. Kept separate from `description`
   * because subagent sidecar metadata records the two independently.
   */
  agentName?: string;
  /** Human-readable label supplied alongside the call, when present. */
  description?: string;
  /**
   * Short human-readable hint describing what the call was aimed at — the search pattern, the
   * fetched url, the agent description, or a label the input stated under a well-known single
   * string key.
   *
   * Derived from the tool input at normalization time, so every layer above normalization can
   * describe a call without knowing the shape of any tool's input. It is for display only:
   * nothing may parse it back into fields. Consumers that need a value read the dedicated
   * fields above, which stay `undefined` when the transcript did not state them.
   */
  inputSummary?: string;
}

export interface ToolResultEvent extends BaseEvent {
  kind: 'tool_result';
  toolUseId?: string;
  /**
   * Derived interpretation of `isError` / `interrupted`.
   *
   * Only set when the transcript states the outcome explicitly, and left `undefined`
   * whenever it does not. Shell results carry no exit code, so a non-empty stderr or
   * error-looking output never influences this field.
   */
  success?: boolean;
  /** The raw `is_error` flag as recorded on the result block, when it was present. */
  isError?: boolean;
  /** Truncated preview of tool output. See `OUTPUT_PREVIEW_LIMIT`. */
  outputPreview?: string;
  /** Structured detail extracted from the result, if the shape was recognised. */
  detail?: ToolResultDetail;
}

export interface ToolResultDetail {
  /** File path the result refers to, when the shape exposes one. */
  filePath?: string;
  /** Subagent identifier reported by an agent-tool result. */
  agentId?: string;
  /** Subagent type reported by an agent-tool result. */
  agentType?: string;
  /** Number of tool calls the subagent reported making. */
  agentToolUseCount?: number;
  /** Whether the transcript recorded the tool run as interrupted. */
  interrupted?: boolean;
  /**
   * For file-writing tools, whether the transcript reported creating a new file or updating
   * an existing one. This is observed evidence, not an inference from the call alone.
   */
  writeType?: 'create' | 'update';
}

export interface SystemEvent extends BaseEvent {
  kind: 'system';
  subtype?: string;
  text?: string;
}

export interface UnknownEvent extends BaseEvent {
  kind: 'unknown';
  /** Preserved raw payload so unrecognised data is never silently dropped. */
  rawPreview?: unknown;
}

export type NormalizedEvent =
  | UserPromptEvent
  | AssistantMessageEvent
  | ToolCallEvent
  | ToolResultEvent
  | SystemEvent
  | UnknownEvent;

/** A tool call paired with its result, when the two could be linked. */
export interface ToolOperation {
  call: ToolCallEvent;
  result?: ToolResultEvent;
}

/** Maximum number of characters retained from any tool output. */
export const OUTPUT_PREVIEW_LIMIT = 500;

export function isUserPrompt(e: NormalizedEvent): e is UserPromptEvent {
  return e.kind === 'user_prompt';
}
export function isAssistantMessage(e: NormalizedEvent): e is AssistantMessageEvent {
  return e.kind === 'assistant_message';
}
export function isToolCall(e: NormalizedEvent): e is ToolCallEvent {
  return e.kind === 'tool_call';
}
export function isToolResult(e: NormalizedEvent): e is ToolResultEvent {
  return e.kind === 'tool_result';
}
