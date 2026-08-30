/**
 * Markdown rendering.
 *
 * A fixed section order, so two reports can be diffed against each other. Sections that rest on
 * a heuristic say so where the reader meets the value rather than in a footnote. Table cells are
 * escaped and flattened onto one line, so no transcript content can break the table it sits in.
 */
import type { AssistantMessageEvent, UserPromptEvent } from '../domain/events.js';
import type { CommandActivity, DerivedFacts } from '../domain/facts.js';
import type {
  AgentInvocation,
  AnalysisWarning,
  FileActivity,
  McpUsage,
  SessionAnalysis,
  SessionMetadata,
  SkillUsage,
  TimelineItem,
} from '../domain/session.js';
import { collapseWhitespace, escapeMarkdown, truncate } from '../utils/text.js';
import { formatDuration, formatTimestamp } from '../utils/time.js';

import type { RedactOptions } from './redact.js';
import { redactAnalysis } from './redact.js';

export interface MarkdownOptions {
  redact?: RedactOptions;
}

/** Characters kept from each assistant message before an explicit truncation marker. */
const ASSISTANT_TEXT_LIMIT = 500;

/** Characters kept from an agent prompt excerpt. */
const AGENT_PROMPT_LIMIT = 500;

const CELL_LIMIT = 200;
const UNKNOWN = 'unknown';
const NOT_RECORDED = 'not recorded';
const NONE_OBSERVED = '_None observed._';
const NO_BOUNDARY = 'no modification observed';
const MIN_SEQUENCE_WIDTH = 4;

const FILE_KIND_NOTE = 'File type classification is inferred from path conventions.';
const COMMAND_CATEGORY_NOTE = 'Command category is inferred from the command text.';

const CLOSING_NOTE =
  '---\n\n' +
  'This report describes activity observed in the session transcript. It states what the ' +
  'transcript recorded and makes no assessment of it.';

export function renderMarkdown(analysis: SessionAnalysis, options: MarkdownOptions = {}): string {
  const view = options.redact ? redactAnalysis(analysis, options.redact) : analysis;

  const blocks: string[] = [
    '# Claude Code Session',
    section('Session Metadata', metadataLines(view.metadata)),
    section('User Prompts', promptLines(view.prompts)),
    section('Assistant Messages', assistantLines(view.assistantMessages)),
    section('Activity Timeline', timelineLines(view.timeline)),
    section('Files Read', fileLines(view.files.filter((file) => file.reads > 0))),
    section('Files Searched', fileLines(view.files.filter((file) => file.searches > 0))),
    section('Files Modified', fileLines(view.files.filter((file) => file.group === 'modified'))),
    section('Files Created', fileLines(view.files.filter((file) => file.group === 'created'))),
    section('Shell Commands', commandLines(view.commands)),
    section('Skills', skillLines(view.skills)),
    section('Agents', agentLines(view.agents)),
    section('MCP Activity', mcpLines(view.mcp)),
    section('Derived Facts', derivedFactLines(view.derivedFacts)),
    section('Parser Warnings', warningLines(view.warnings)),
    CLOSING_NOTE,
  ];

  return `${blocks.join('\n\n')}\n`;
}

function section(title: string, body: string[]): string {
  const lines = body.length > 0 ? body : [NONE_OBSERVED];
  return `## ${title}\n\n${lines.join('\n')}`;
}

function metadataLines(metadata: SessionMetadata): string[] {
  const rows: string[][] = [
    ['Session ID', cell(orUnknown(metadata.sessionId))],
    ['Project directory', cell(metadata.projectDirectory ?? UNKNOWN)],
    ['Project directory source', cell(projectDetectionLabel(metadata))],
    ['Started (UTC)', cell(timeLabel(metadata.startedAt))],
    ['Ended (UTC)', cell(timeLabel(metadata.endedAt))],
    [
      'Duration',
      cell(
        metadata.durationSeconds === undefined ? UNKNOWN : formatDuration(metadata.durationSeconds),
      ),
    ],
    ['Claude version', cell(metadata.claudeVersion ?? UNKNOWN)],
    ['Git branch', cell(metadata.gitBranch ?? UNKNOWN)],
    ['Timestamp source', cell(timestampSourceLabel(metadata.timestampSource))],
    ['Transcript', cell(orUnknown(metadata.transcriptPath))],
    ['Subagent transcripts', cell(String(metadata.subagentTranscriptPaths.length))],
  ];

  const lines = table(['Field', 'Value'], rows);
  if (metadata.subagentTranscriptPaths.length > 0) {
    lines.push('');
    for (const path of metadata.subagentTranscriptPaths) lines.push(`- ${escapeMarkdown(path)}`);
  }
  lines.push('');
  lines.push('Every value shown as `unknown` was not recorded in the transcript.');
  return lines;
}

function projectDetectionLabel(metadata: SessionMetadata): string {
  switch (metadata.projectDirectoryDetection) {
    case 'observed-cwd':
      return 'a cwd recorded in the transcript';
    case 'bucket-name':
      return 'decoded from the project directory name (a lossy encoding)';
    default:
      return UNKNOWN;
  }
}

function timestampSourceLabel(source: SessionMetadata['timestampSource']): string {
  switch (source) {
    case 'transcript':
      return 'recorded in the transcript';
    case 'filesystem':
      return 'partly from file modification time';
    default:
      return UNKNOWN;
  }
}

function promptLines(prompts: UserPromptEvent[]): string[] {
  if (prompts.length === 0) return [];

  const blocks = prompts.map((prompt, index) => {
    const meta = [
      `**${index + 1}.** sequence ${padSequence(prompt.sequence)}`,
      timeLabel(prompt.timestamp),
      `detection: ${prompt.detection}`,
      ...(prompt.commandName === undefined
        ? []
        : [`command: ${escapeMarkdown(prompt.commandName)}`]),
      ...(prompt.source === 'subagent' ? ['lane: subagent'] : []),
    ].join(' · ');

    return [meta, '', ...quote(prompt.text)];
  });

  const lines = joinBlocks(blocks);
  lines.push('');
  lines.push('Prompt text is reproduced as recorded, with Markdown control characters escaped.');
  return lines;
}

function assistantLines(messages: AssistantMessageEvent[]): string[] {
  if (messages.length === 0) return [];

  const blocks = messages.map((message, index) => {
    const meta = [
      `**${index + 1}.** sequence ${padSequence(message.sequence)}`,
      timeLabel(message.timestamp),
      `model: ${message.model === undefined ? NOT_RECORDED : escapeMarkdown(message.model)}`,
      ...(message.attributionSkill === undefined
        ? []
        : [`skill attribution: ${escapeMarkdown(message.attributionSkill)}`]),
      ...(message.source === 'subagent' ? ['lane: subagent'] : []),
    ].join(' · ');

    const block = [meta, '', ...quote(truncate(message.text, ASSISTANT_TEXT_LIMIT))];
    if (message.text.length > ASSISTANT_TEXT_LIMIT) {
      block.push('');
      block.push(
        `_Truncated to ${ASSISTANT_TEXT_LIMIT} characters; the message holds ` +
          `${message.text.length}._`,
      );
    }
    return block;
  });

  return joinBlocks(blocks);
}

function timelineLines(items: TimelineItem[]): string[] {
  if (items.length === 0) return [];

  const rows = items.map((item) => [
    padSequence(item.sequence),
    cell(item.type),
    cell(laneLabel(item.source, item.agentId)),
    cell(summaryWithDetail(item)),
    resultLabel(item.success),
  ]);

  const lines = table(['Seq', 'Type', 'Source', 'Summary', 'Result'], rows);
  lines.push('');
  lines.push(
    'The timeline is derived from observed events: one item per user prompt, assistant ' +
      'message, and tool call. `Result` is blank where the transcript stated no outcome.',
  );
  return lines;
}

function summaryWithDetail(item: TimelineItem): string {
  if (item.detail === undefined || item.detail.length === 0) return item.summary;
  return `${item.summary} — ${item.detail}`;
}

function fileLines(files: FileActivity[]): string[] {
  if (files.length === 0) return [];

  const lines = files.map(
    (file) =>
      `- ${escapeMarkdown(file.path)} — kind: ${file.kind} (inferred) — ` +
      `reads ${file.reads}, searches ${file.searches}, edits ${file.edits}, ` +
      `writes ${file.writes} — lane: ${laneLabel(file.source)}`,
  );
  lines.push('');
  lines.push(`_${FILE_KIND_NOTE}_`);
  return lines;
}

function commandLines(commands: CommandActivity[]): string[] {
  if (commands.length === 0) return [];

  const rows = commands.map((command) => [
    padSequence(command.sequence),
    cell(command.command),
    cell(command.category),
    resultLabel(command.success),
  ]);

  const lines = table(['Seq', 'Command', 'Category', 'Result'], rows);
  lines.push('');
  lines.push(`_${COMMAND_CATEGORY_NOTE}_`);
  return lines;
}

function skillLines(skills: SkillUsage[]): string[] {
  if (skills.length === 0) return [];

  const lines = skills.map(
    (skill) =>
      `- ${escapeMarkdown(skill.name)} — sequence ${padSequence(skill.sequence)} — ` +
      `${skill.detection} — evidence: ${escapeMarkdown(skill.evidence)} — ` +
      `lane: ${laneLabel(skill.source)}`,
  );
  lines.push('');
  lines.push(
    '_Explicit entries come from a `Skill` tool call or a slash command in a prompt. ' +
      'Inferred entries come from a skill attribution recorded on an assistant message._',
  );
  return lines;
}

/**
 * Label for one entry in the Agents section.
 *
 * A subagent lane observed inline with no recorded id, type, or child transcript is real
 * activity whose owner the transcript never named. Calling it an agent of "unknown" type would
 * suggest a named agent whose type went unrecorded, so it is labelled for what it is.
 */
function agentLabel(agent: AgentInvocation): string {
  if (isUnidentifiedSubagentActivity(agent)) return 'unidentified subagent activity';
  return agent.type ?? UNKNOWN;
}

/** True when nothing in the transcript identifies which agent produced this activity. */
function isUnidentifiedSubagentActivity(agent: AgentInvocation): boolean {
  return (
    agent.source === 'subagent' &&
    agent.id === undefined &&
    agent.type === undefined &&
    agent.childTranscriptPath === undefined
  );
}

function agentLines(agents: AgentInvocation[]): string[] {
  if (agents.length === 0) return [];

  const blocks = agents.map((agent, index) => {
    const heading = `### Agent ${index + 1} — ${escapeMarkdown(agentLabel(agent))}`;
    const block: string[] = [heading, ''];

    block.push(`- Sequence: ${padSequence(agent.sequence)}`);
    block.push(`- Agent id: ${agent.id === undefined ? NOT_RECORDED : escapeMarkdown(agent.id)}`);
    if (agent.description !== undefined) {
      block.push(`- Description: ${escapeMarkdown(collapseWhitespace(agent.description))}`);
    }
    block.push(
      `- Tool calls reported by the result: ${agent.reportedToolUseCount ?? NOT_RECORDED}`,
    );
    block.push(`- Child transcript: ${childTranscriptLabel(agent)}`);
    if (agent.childEventCount !== undefined) {
      block.push(`- Events read from the child transcript: ${agent.childEventCount}`);
    }
    block.push(`- Lane: ${laneLabel(agent.source)}`);
    block.push(...childActivityLines(agent));

    if (agent.prompt !== undefined && agent.prompt.trim().length > 0) {
      block.push('');
      block.push('Prompt excerpt:');
      block.push('');
      block.push(...quote(truncate(agent.prompt, AGENT_PROMPT_LIMIT)));
      if (agent.prompt.length > AGENT_PROMPT_LIMIT) {
        block.push('');
        block.push(
          `_Truncated to ${AGENT_PROMPT_LIMIT} characters; the prompt holds ` +
            `${agent.prompt.length}._`,
        );
      }
    }

    return block;
  });

  const lines = joinBlocks(blocks);
  lines.push('');
  lines.push(
    '_A child transcript is linked only where the transcript supports the link; how each ' +
      'link was made is stated above._',
  );
  return lines;
}

function childTranscriptLabel(agent: AgentInvocation): string {
  if (agent.childTranscriptPath === undefined) return 'not linked';
  return `${escapeMarkdown(agent.childTranscriptPath)} (${linkDetectionLabel(agent.childLinkDetection)})`;
}

function linkDetectionLabel(detection: AgentInvocation['childLinkDetection']): string {
  switch (detection) {
    case 'agent-id':
      return 'matched on agent id';
    case 'metadata-match':
      return 'matched on recorded agent metadata';
    case 'ordinal':
      return 'matched on position';
    default:
      return 'link basis not recorded';
  }
}

function childActivityLines(agent: AgentInvocation): string[] {
  const activity = agent.childActivity;
  if (activity === undefined) return [`- Observed child activity: ${NOT_RECORDED}`];

  const lines = ['- Observed child activity'];
  lines.push(`  - Tool calls: ${activity.toolCallCount}`);

  const groups: Array<[string, string[]]> = [
    ['Reads', activity.reads],
    ['Searches', activity.searches],
    ['Modifications', activity.modifications],
    ['Commands', activity.commands],
    ['Assistant message excerpts', activity.summaries],
  ];

  for (const [label, values] of groups) {
    if (values.length === 0) continue;
    lines.push(`  - ${label} (${values.length})`);
    for (const value of values) {
      lines.push(`    - ${escapeMarkdown(collapseWhitespace(value))}`);
    }
  }
  return lines;
}

function mcpLines(usages: McpUsage[]): string[] {
  if (usages.length === 0) return [];

  const rows = usages.map((usage) => [
    padSequence(usage.sequence),
    cell(usage.server ?? NOT_RECORDED),
    cell(usage.tool ?? NOT_RECORDED),
    cell(usage.toolName),
    cell(laneLabel(usage.source)),
    resultLabel(usage.success),
  ]);

  const lines = table(['Seq', 'Server', 'Tool', 'Raw Name', 'Source', 'Result'], rows);
  lines.push('');
  lines.push('_Server and tool are split from the `mcp__<server>__<tool>` naming convention._');
  return lines;
}

function derivedFactLines(facts: DerivedFacts): string[] {
  const lines: string[] = [];
  const boundary = facts.lastModificationSequence !== undefined;

  lines.push(
    '- Files with an observed Read before the first modification: ' +
      `${facts.filesReadBeforeFirstModification}`,
  );

  lines.push(
    '- Files observed (read or searched) before the first modification: ' +
      `${facts.filesObservedBeforeFirstModification.length}`,
  );
  for (const path of facts.filesObservedBeforeFirstModification) {
    lines.push(`  - ${escapeMarkdown(path)}`);
  }

  lines.push(`- First observed modification: ${sequenceOrNone(facts.firstModificationSequence)}`);
  lines.push(`- Last observed modification: ${sequenceOrNone(facts.lastModificationSequence)}`);

  lines.push(
    '- Commands observed after the last modification: ' +
      `${boundary ? facts.commandsAfterLastModification.length : NO_BOUNDARY}`,
  );
  for (const command of facts.commandsAfterLastModification) {
    lines.push(
      `  - ${padSequence(command.sequence)} — ${command.category} — ` +
        `${escapeMarkdown(collapseWhitespace(command.command))}`,
    );
  }

  lines.push(
    '- Test command after the last modification: ' +
      flag(facts.testObservedAfterLastModification, boundary),
  );
  lines.push(
    '- Lint command after the last modification: ' +
      flag(facts.lintObservedAfterLastModification, boundary),
  );
  lines.push(
    '- Typecheck command after the last modification: ' +
      flag(facts.typecheckObservedAfterLastModification, boundary),
  );
  lines.push(
    '- Build command after the last modification: ' +
      flag(facts.buildObservedAfterLastModification, boundary),
  );

  lines.push(
    '- Modified files without an observed direct Read: ' +
      `${facts.modifiedFilesWithoutObservedDirectRead.length}`,
  );
  for (const path of facts.modifiedFilesWithoutObservedDirectRead) {
    lines.push(`  - ${escapeMarkdown(path)}`);
  }

  lines.push(`- Repeated commands: ${facts.repeatedCommands.length}`);
  for (const repeated of facts.repeatedCommands) {
    lines.push(
      `  - ${repeated.count} runs — ${escapeMarkdown(collapseWhitespace(repeated.command))} — ` +
        `sequences ${repeated.sequences.map((s) => padSequence(s)).join(', ')}`,
    );
  }

  lines.push(`- Commands recorded as failed: ${facts.failedCommandFollowups.length}`);
  for (const followup of facts.failedCommandFollowups) {
    lines.push(
      `  - ${padSequence(followup.failedCommandSequence)} — ` +
        `${escapeMarkdown(collapseWhitespace(followup.command))}`,
    );
    lines.push(
      `    - Next run of the same command: ${sequenceOrNone(followup.nextSameCommandSequence)}`,
    );
    lines.push(`    - Activity recorded in between: ${followup.activitiesTotalCount}`);
    for (const item of followup.activitiesBeforeNextSameCommand) {
      lines.push(`      - ${padSequence(item.sequence)} — ${item.type} — ${cell(item.summary)}`);
    }
    if (followup.activitiesOmittedCount > 0) {
      lines.push(`      - ${followup.activitiesOmittedCount} further item(s) not listed`);
    }
  }

  lines.push(`- Tool calls recorded in the main lane: ${facts.mainAgentToolCallCount}`);
  lines.push(`- Tool calls recorded in subagent lanes: ${facts.subagentToolCallCount}`);

  lines.push('');
  lines.push(
    '_Every value in this section is computed from observed events. "Modified files without ' +
      'an observed direct Read" means only that no such Read event appears in the transcript: ' +
      'file content can reach a session through search results, shell output, or other tool ' +
      'output that this field does not track._',
  );

  return lines;
}

function warningLines(warnings: AnalysisWarning[]): string[] {
  if (warnings.length === 0) return ['_No parser warnings were recorded._'];

  const rows = warnings.map((warning) => [
    cell(warning.stage),
    warning.line === undefined ? '' : String(warning.line),
    cell(warning.path ?? ''),
    cell(warning.reason),
  ]);

  return table(['Stage', 'Line', 'Path', 'Reason'], rows);
}

function table(headers: string[], rows: string[][]): string[] {
  const head = `| ${headers.join(' | ')} |`;
  const divider = `| ${headers.map(() => '---').join(' | ')} |`;
  return [head, divider, ...rows.map((row) => `| ${row.join(' | ')} |`)];
}

/** Table cells are flattened onto one line, bounded, and escaped so they cannot break a row. */
function cell(value: string, limit = CELL_LIMIT): string {
  const flattened = truncate(collapseWhitespace(value), limit);
  return escapeMarkdown(flattened);
}

/** Quoted text is escaped line by line, so transcript content renders as written. */
function quote(text: string): string[] {
  const body = text.replace(/\r\n/g, '\n');
  if (body.trim().length === 0) return ['> _(no text recorded)_'];
  return body.split('\n').map((line) => (line.length > 0 ? `> ${escapeMarkdown(line)}` : '>'));
}

function joinBlocks(blocks: string[][]): string[] {
  const out: string[] = [];
  blocks.forEach((block, index) => {
    if (index > 0) out.push('');
    out.push(...block);
  });
  return out;
}

function laneLabel(source: 'main' | 'subagent', agentId?: string): string {
  if (source !== 'subagent') return 'main';
  return agentId === undefined ? 'subagent' : `subagent ${agentId}`;
}

function resultLabel(success: boolean | undefined): string {
  if (success === undefined) return '';
  return success ? 'success' : 'failed';
}

/** `yes` / `no` only carry meaning when a modification boundary exists. */
function flag(value: boolean, boundary: boolean): string {
  if (!boundary) return NO_BOUNDARY;
  return value ? 'yes' : 'no';
}

function sequenceOrNone(sequence: number | undefined): string {
  return sequence === undefined ? 'none observed' : `sequence ${padSequence(sequence)}`;
}

function timeLabel(iso: string | undefined): string {
  return iso === undefined ? UNKNOWN : `${formatTimestamp(iso)} UTC`;
}

function orUnknown(value: string): string {
  return value.length > 0 ? value : UNKNOWN;
}

function padSequence(sequence: number): string {
  return String(Math.trunc(sequence)).padStart(MIN_SEQUENCE_WIDTH, '0');
}
