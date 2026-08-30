/**
 * Session counts.
 *
 * Every field is a plain count of something the transcript recorded, over every lane. Nothing
 * is scored, weighted, ranked, or compared against an expectation.
 */
import type {
  NormalizedEvent,
  ToolCategory,
  ToolOperation,
  UserPromptEvent,
} from '../domain/events.js';
import { isAssistantMessage, isUserPrompt } from '../domain/events.js';
import type { CommandActivity, CommandCategory } from '../domain/facts.js';
import type { PromptMetrics, SessionMetrics } from '../domain/metrics.js';
import type { AgentInvocation, FileActivity, McpUsage, SkillUsage } from '../domain/session.js';

/**
 * `agents`, `skills`, and `mcp` are part of the shared builder signature but are not read:
 * `agentCount`, `skillCount`, and `mcpCount` count tool calls in those categories, which is a
 * different quantity from the reconstructed lists (those de-duplicate and add inferred entries).
 */
export function buildMetrics(
  events: NormalizedEvent[],
  operations: ToolOperation[],
  files: FileActivity[],
  commands: CommandActivity[],
  _agents: AgentInvocation[],
  _skills: SkillUsage[],
  _mcp: McpUsage[],
): SessionMetrics {
  const tools = countToolCategories(operations);
  const shell = countCommandCategories(commands);

  return {
    promptCount: events.filter(isUserPrompt).length,
    assistantMessageCount: events.filter(isAssistantMessage).length,
    toolCallCount: operations.length,
    readCount: tools.read,
    searchCount: tools.search,
    editCount: tools.edit,
    writeCount: tools.write,
    shellCount: tools.shell,
    agentCount: tools.agent,
    skillCount: tools.skill,
    mcpCount: tools.mcp,
    webCount: tools.web,
    otherToolCount: tools.other,
    uniqueFilesRead: files.filter((file) => file.reads > 0).length,
    uniqueFilesModified: files.filter((file) => isModified(file)).length,
    testCommandCount: shell.test,
    lintCommandCount: shell.lint,
    typecheckCommandCount: shell.typecheck,
    buildCommandCount: shell.build,
  };
}

/** Descriptive statistics over prompt lengths. `count` says whether the rest means anything. */
export function buildPromptMetrics(prompts: UserPromptEvent[]): PromptMetrics {
  let totalCharacters = 0;
  let shortest = 0;
  let longest = 0;

  for (const [index, prompt] of prompts.entries()) {
    const length = prompt.text.length;
    totalCharacters += length;
    if (index === 0 || length < shortest) shortest = length;
    if (length > longest) longest = length;
  }

  return {
    count: prompts.length,
    totalCharacters,
    averageCharacters: prompts.length === 0 ? 0 : Math.round(totalCharacters / prompts.length),
    shortestPromptCharacters: shortest,
    longestPromptCharacters: longest,
  };
}

function isModified(file: FileActivity): boolean {
  return file.group === 'modified' || file.group === 'created';
}

function countToolCategories(operations: ToolOperation[]): Record<ToolCategory, number> {
  const counts: Record<ToolCategory, number> = {
    read: 0,
    search: 0,
    write: 0,
    edit: 0,
    shell: 0,
    agent: 0,
    skill: 0,
    mcp: 0,
    web: 0,
    other: 0,
  };
  for (const { call } of operations) counts[call.category] += 1;
  return counts;
}

function countCommandCategories(commands: CommandActivity[]): Record<CommandCategory, number> {
  const counts: Record<CommandCategory, number> = {
    test: 0,
    lint: 0,
    typecheck: 0,
    build: 0,
    git: 0,
    install: 0,
    run: 0,
    other: 0,
  };
  for (const command of commands) counts[command.category] += 1;
  return counts;
}
