/** The reconstructed session: the top-level domain model produced by the analysis layer. */
import type {
  AssistantMessageEvent,
  Provenance,
  ToolOperation,
  UserPromptEvent,
} from './events.js';
import type { CommandActivity, DerivedFacts } from './facts.js';
import type { PromptMetrics, SessionMetrics } from './metrics.js';

export interface SessionMetadata {
  sessionId: string;
  transcriptPath: string;
  projectDirectory?: string;
  /**
   * How `projectDirectory` was obtained. `bucket-name` means it was decoded from the
   * `~/.claude/projects` directory name, which is a lossy encoding and therefore a
   * candidate rather than a fact.
   */
  projectDirectoryDetection?: 'observed-cwd' | 'bucket-name';
  startedAt?: string;
  endedAt?: string;
  durationSeconds?: number;
  claudeVersion?: string;
  gitBranch?: string;
  /**
   * Set when a timestamp came from filesystem metadata rather than the transcript itself.
   * Consumers can distinguish observed timestamps from fallbacks.
   */
  timestampSource: 'transcript' | 'filesystem' | 'unknown';
  /** Subagent transcript files discovered next to the main transcript. */
  subagentTranscriptPaths: string[];
}

/** Heuristic file-role classification. Never a judgement about the file's value. */
export type FileKind = 'documentation' | 'test' | 'configuration' | 'source' | 'unknown';

/**
 * How a file was touched.
 *
 * `created` requires observed evidence that a write produced a new file — file-writing tool
 * results report whether they created or updated the path. A write with no such evidence is
 * reported as `modified` rather than assumed to be a creation.
 */
export type FileGroup = 'read-only' | 'modified' | 'created';

export interface FileActivity {
  path: string;
  reads: number;
  searches: number;
  edits: number;
  writes: number;
  firstSeenSequence: number;
  lastSeenSequence: number;
  group: FileGroup;
  kind: FileKind;
  /** `kind` is always heuristic; `group` is always derived from observed events. */
  kindDetection: 'inferred';
  source: 'main' | 'subagent';
}

export interface SkillUsage {
  name: string;
  sequence: number;
  detection: 'explicit' | 'inferred';
  /** What the detection was based on, in plain terms. */
  evidence: string;
  source: 'main' | 'subagent';
}

export interface AgentInvocation {
  id?: string;
  type?: string;
  prompt?: string;
  description?: string;
  sequence: number;
  /** Number of tool calls the agent result reported, when reported. */
  reportedToolUseCount?: number;
  childTranscriptPath?: string;
  /** How the child transcript was associated with this invocation. */
  childLinkDetection?: 'agent-id' | 'metadata-match' | 'ordinal';
  childEventCount?: number;
  /** Observed activity inside the subagent, summarised for reporting. */
  childActivity?: AgentChildActivity;
  source: 'main' | 'subagent';
}

export interface AgentChildActivity {
  toolCallCount: number;
  reads: string[];
  searches: string[];
  modifications: string[];
  commands: string[];
  summaries: string[];
}

export interface McpUsage {
  /** Raw tool name, e.g. `mcp__github__search_code`. */
  toolName: string;
  server?: string;
  tool?: string;
  sequence: number;
  success?: boolean;
  source: 'main' | 'subagent';
}

export type TimelineItemType =
  | 'prompt'
  | 'assistant'
  | 'read'
  | 'search'
  | 'edit'
  | 'write'
  | 'command'
  | 'skill'
  | 'agent'
  | 'mcp'
  | 'web'
  | 'tool';

export interface TimelineItem {
  sequence: number;
  type: TimelineItemType;
  summary: string;
  source: 'main' | 'subagent';
  agentId?: string;
  success?: boolean;
  timestamp?: string;
  /** Extra line rendered under the summary, e.g. an agent prompt excerpt. */
  detail?: string;
}

export interface AnalysisWarning {
  stage: 'discovery' | 'parse' | 'normalize' | 'analyze';
  reason: string;
  /** Source line number, when the warning came from a specific transcript line. */
  line?: number;
  path?: string;
}

/** Declares how each top-level section of the analysis was produced. */
export interface ProvenanceMap {
  metadata: Provenance;
  prompts: Provenance;
  assistantMessages: Provenance;
  toolOperations: Provenance;
  fileGroups: Provenance;
  fileKinds: Provenance;
  commandCategories: Provenance;
  skills: Provenance;
  agents: Provenance;
  mcp: Provenance;
  metrics: Provenance;
  promptMetrics: Provenance;
  derivedFacts: Provenance;
  timeline: Provenance;
}

export interface SessionAnalysis {
  /** Schema version of this analysis object. */
  schemaVersion: 1;
  metadata: SessionMetadata;
  prompts: UserPromptEvent[];
  assistantMessages: AssistantMessageEvent[];
  toolOperations: ToolOperation[];
  files: FileActivity[];
  commands: CommandActivity[];
  skills: SkillUsage[];
  agents: AgentInvocation[];
  mcp: McpUsage[];
  metrics: SessionMetrics;
  promptMetrics: PromptMetrics;
  derivedFacts: DerivedFacts;
  timeline: TimelineItem[];
  warnings: AnalysisWarning[];
  provenance: ProvenanceMap;
}
