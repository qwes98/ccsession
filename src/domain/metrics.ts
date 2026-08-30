/** Observable event counts. Nothing here is scored, weighted, or ranked. */

export interface SessionMetrics {
  promptCount: number;
  assistantMessageCount: number;
  toolCallCount: number;
  readCount: number;
  searchCount: number;
  editCount: number;
  writeCount: number;
  shellCount: number;
  agentCount: number;
  skillCount: number;
  mcpCount: number;
  webCount: number;
  otherToolCount: number;
  uniqueFilesRead: number;
  uniqueFilesModified: number;
  testCommandCount: number;
  lintCommandCount: number;
  typecheckCommandCount: number;
  buildCommandCount: number;
}

/**
 * Descriptive statistics over user prompts.
 *
 * When `count` is 0 every other field is 0 and carries no meaning; `count` is the field that
 * says whether the rest should be read at all.
 */
export interface PromptMetrics {
  count: number;
  totalCharacters: number;
  averageCharacters: number;
  shortestPromptCharacters: number;
  longestPromptCharacters: number;
}
