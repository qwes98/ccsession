/**
 * Path redaction.
 *
 * A report is meant to be shareable, so machine-specific path prefixes are replaced with stable
 * placeholders before rendering: the project root becomes `<project>` and anything else under
 * the home directory becomes `~`. The redacted analysis is always a copy — the object a caller
 * holds keeps the paths the transcript recorded.
 */
import { homedir } from 'node:os';

import type {
  AssistantMessageEvent,
  BaseEvent,
  ToolCallEvent,
  ToolOperation,
  ToolResultEvent,
  UserPromptEvent,
} from '../domain/events.js';
import type {
  CommandActivity,
  DerivedFacts,
  FailedCommandFollowup,
  RepeatedCommandFact,
} from '../domain/facts.js';
import type {
  AgentChildActivity,
  AgentInvocation,
  AnalysisWarning,
  FileActivity,
  SessionAnalysis,
  SessionMetadata,
  SkillUsage,
  TimelineItem,
} from '../domain/session.js';
import type { RedactionOptions } from '../utils/paths.js';
import { redactPaths } from '../utils/paths.js';

export interface RedactOptions {
  /** Redaction is applied unless this is explicitly `false`. */
  redactPaths?: boolean;
  /** Project root, replaced with `<project>`. */
  projectDirectory?: string;
}

export type Redactor = (value: string) => string;

/** Depth bound for walking retained tool inputs, mirroring the cap applied at normalization. */
const MAX_INPUT_DEPTH = 6;

/**
 * Builds the string transform used across a report.
 *
 * The project prefix is registered alongside the home prefix and `redactPaths` replaces the
 * longest match first, so a project inside the home directory is labelled as the project.
 */
export function makeRedactor(options: RedactOptions): Redactor {
  if (options.redactPaths === false) return (value) => value;

  const redactionOptions: RedactionOptions = {};
  if (options.projectDirectory !== undefined) {
    redactionOptions.projectDirectory = options.projectDirectory;
  }
  const home = safeHomedir();
  if (home !== undefined) redactionOptions.home = home;

  return (value) => redactPaths(value, redactionOptions);
}

/** Returns a copy of `analysis` with the redactor applied to every human-visible string. */
export function redactAnalysis(analysis: SessionAnalysis, options: RedactOptions): SessionAnalysis {
  const redact = makeRedactor(options);

  return {
    schemaVersion: analysis.schemaVersion,
    metadata: redactMetadata(analysis.metadata, redact),
    prompts: analysis.prompts.map((prompt) => redactPrompt(prompt, redact)),
    assistantMessages: analysis.assistantMessages.map((message) =>
      redactAssistant(message, redact),
    ),
    toolOperations: analysis.toolOperations.map((operation) => redactOperation(operation, redact)),
    files: analysis.files.map((file) => redactFile(file, redact)),
    commands: analysis.commands.map((command) => redactCommand(command, redact)),
    skills: analysis.skills.map((skill) => redactSkill(skill, redact)),
    agents: analysis.agents.map((agent) => redactAgent(agent, redact)),
    mcp: analysis.mcp.map((usage) => ({ ...usage })),
    metrics: { ...analysis.metrics },
    promptMetrics: { ...analysis.promptMetrics },
    derivedFacts: redactFacts(analysis.derivedFacts, redact),
    timeline: analysis.timeline.map((item) => redactTimelineItem(item, redact)),
    warnings: analysis.warnings.map((warning) => redactWarning(warning, redact)),
    provenance: { ...analysis.provenance },
  };
}

function redactMetadata(metadata: SessionMetadata, redact: Redactor): SessionMetadata {
  const copy: SessionMetadata = {
    ...metadata,
    transcriptPath: redact(metadata.transcriptPath),
    subagentTranscriptPaths: metadata.subagentTranscriptPaths.map((path) => redact(path)),
  };
  if (copy.projectDirectory !== undefined) copy.projectDirectory = redact(copy.projectDirectory);
  return copy;
}

/** `cwd` rides on every event; it is redacted in place on an already-copied event. */
function applyCwd(copy: BaseEvent, redact: Redactor): void {
  if (copy.cwd !== undefined) copy.cwd = redact(copy.cwd);
}

function redactPrompt(prompt: UserPromptEvent, redact: Redactor): UserPromptEvent {
  const copy: UserPromptEvent = { ...prompt, text: redact(prompt.text) };
  applyCwd(copy, redact);
  return copy;
}

function redactAssistant(message: AssistantMessageEvent, redact: Redactor): AssistantMessageEvent {
  const copy: AssistantMessageEvent = { ...message, text: redact(message.text) };
  applyCwd(copy, redact);
  return copy;
}

function redactOperation(operation: ToolOperation, redact: Redactor): ToolOperation {
  const copy: ToolOperation = { call: redactToolCall(operation.call, redact) };
  if (operation.result !== undefined) copy.result = redactToolResult(operation.result, redact);
  return copy;
}

function redactToolCall(call: ToolCallEvent, redact: Redactor): ToolCallEvent {
  const copy: ToolCallEvent = {
    ...call,
    input: redactUnknown(call.input, redact, MAX_INPUT_DEPTH),
  };
  applyCwd(copy, redact);
  if (copy.targetPaths !== undefined) copy.targetPaths = copy.targetPaths.map((p) => redact(p));
  if (copy.command !== undefined) copy.command = redact(copy.command);
  if (copy.agentPrompt !== undefined) copy.agentPrompt = redact(copy.agentPrompt);
  if (copy.description !== undefined) copy.description = redact(copy.description);
  if (copy.inputSummary !== undefined) copy.inputSummary = redact(copy.inputSummary);
  return copy;
}

function redactToolResult(result: ToolResultEvent, redact: Redactor): ToolResultEvent {
  const copy: ToolResultEvent = { ...result };
  applyCwd(copy, redact);
  if (copy.outputPreview !== undefined) copy.outputPreview = redact(copy.outputPreview);
  if (copy.detail !== undefined) {
    copy.detail = { ...copy.detail };
    if (copy.detail.filePath !== undefined) copy.detail.filePath = redact(copy.detail.filePath);
  }
  return copy;
}

function redactFile(file: FileActivity, redact: Redactor): FileActivity {
  return { ...file, path: redact(file.path) };
}

function redactCommand(command: CommandActivity, redact: Redactor): CommandActivity {
  return {
    ...command,
    command: redact(command.command),
    normalizedCommand: redact(command.normalizedCommand),
  };
}

function redactSkill(skill: SkillUsage, redact: Redactor): SkillUsage {
  return { ...skill, name: redact(skill.name), evidence: redact(skill.evidence) };
}

function redactAgent(agent: AgentInvocation, redact: Redactor): AgentInvocation {
  const copy: AgentInvocation = { ...agent };
  if (copy.prompt !== undefined) copy.prompt = redact(copy.prompt);
  if (copy.description !== undefined) copy.description = redact(copy.description);
  if (copy.childTranscriptPath !== undefined) {
    copy.childTranscriptPath = redact(copy.childTranscriptPath);
  }
  if (copy.childActivity !== undefined)
    copy.childActivity = redactChild(copy.childActivity, redact);
  return copy;
}

function redactChild(activity: AgentChildActivity, redact: Redactor): AgentChildActivity {
  return {
    toolCallCount: activity.toolCallCount,
    reads: activity.reads.map((value) => redact(value)),
    searches: activity.searches.map((value) => redact(value)),
    modifications: activity.modifications.map((value) => redact(value)),
    commands: activity.commands.map((value) => redact(value)),
    summaries: activity.summaries.map((value) => redact(value)),
  };
}

function redactTimelineItem(item: TimelineItem, redact: Redactor): TimelineItem {
  const copy: TimelineItem = { ...item, summary: redact(item.summary) };
  if (copy.detail !== undefined) copy.detail = redact(copy.detail);
  return copy;
}

function redactWarning(warning: AnalysisWarning, redact: Redactor): AnalysisWarning {
  const copy: AnalysisWarning = { ...warning, reason: redact(warning.reason) };
  if (copy.path !== undefined) copy.path = redact(copy.path);
  return copy;
}

function redactFacts(facts: DerivedFacts, redact: Redactor): DerivedFacts {
  return {
    ...facts,
    filesObservedBeforeFirstModification: facts.filesObservedBeforeFirstModification.map((path) =>
      redact(path),
    ),
    commandsAfterLastModification: facts.commandsAfterLastModification.map((command) =>
      redactCommand(command, redact),
    ),
    modifiedFilesWithoutObservedDirectRead: facts.modifiedFilesWithoutObservedDirectRead.map(
      (path) => redact(path),
    ),
    repeatedCommands: facts.repeatedCommands.map((repeated) => redactRepeated(repeated, redact)),
    failedCommandFollowups: facts.failedCommandFollowups.map((followup) =>
      redactFollowup(followup, redact),
    ),
  };
}

function redactRepeated(fact: RepeatedCommandFact, redact: Redactor): RepeatedCommandFact {
  return { ...fact, command: redact(fact.command), sequences: [...fact.sequences] };
}

function redactFollowup(followup: FailedCommandFollowup, redact: Redactor): FailedCommandFollowup {
  return {
    ...followup,
    command: redact(followup.command),
    activitiesBeforeNextSameCommand: followup.activitiesBeforeNextSameCommand.map((item) =>
      redactTimelineItem(item, redact),
    ),
  };
}

/** Walks a retained tool input, redacting every string it holds. */
function redactUnknown(value: unknown, redact: Redactor, depth: number): unknown {
  if (typeof value === 'string') return redact(value);
  if (depth <= 0) return value;
  if (Array.isArray(value)) return value.map((entry) => redactUnknown(entry, redact, depth - 1));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = redactUnknown(entry, redact, depth - 1);
    }
    return out;
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeHomedir(): string | undefined {
  try {
    return homedir();
  } catch {
    return undefined;
  }
}
