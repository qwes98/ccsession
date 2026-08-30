/** Types for locating Claude Code sessions on the local filesystem. */

export interface ProjectBucket {
  /** Directory name under `~/.claude/projects`, e.g. `-home-me-dev-app`. */
  bucket: string;
  /** Absolute path of the bucket directory. */
  path: string;
  /**
   * Best-effort decoding of the bucket name back to a project path.
   *
   * The encoding replaces path separators with `-`, which is lossy when a real directory
   * name contains `-`. Prefer `cwd` observed inside a transcript when one is available.
   */
  decodedProjectDirectory?: string;
}

export interface SessionDescriptor {
  sessionId: string;
  transcriptPath: string;
  /** Project directory, preferring a `cwd` observed in the transcript over bucket decoding. */
  projectDirectory?: string;
  /** Whether `projectDirectory` was observed in the transcript or decoded from the bucket name. */
  projectDirectoryDetection?: 'observed-cwd' | 'bucket-name';
  projectBucket?: string;
  modifiedAt: Date;
  sizeBytes: number;
  subagentDirectory?: string;
  toolResultsDirectory?: string;
}

/** Cheap header-derived facts, read from the first lines of a transcript. */
export interface SessionProbe {
  /** Whether the file looks like a Claude Code transcript. */
  looksLikeTranscript: boolean;
  sessionId?: string;
  cwd?: string;
  claudeVersion?: string;
  gitBranch?: string;
  firstTimestamp?: string;
}

export interface SessionSummary {
  descriptor: SessionDescriptor;
  startedAt?: string;
  endedAt?: string;
  durationSeconds?: number;
  /** Left undefined when the transcript could not be read; zero means zero were observed. */
  promptCount?: number;
  /** Left undefined when the transcript could not be read; zero means zero were observed. */
  toolCallCount?: number;
  /** Set when the transcript could not be read, naming why. */
  unreadableReason?: string;
  /** `filesystem` when times fall back to file mtime because the transcript had none. */
  timestampSource: 'transcript' | 'filesystem' | 'unknown';
}
