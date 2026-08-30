/**
 * Finds session transcripts on disk and turns a user-supplied argument into one descriptor.
 *
 * Discovery is best effort throughout: an unreadable bucket, a file that cannot be stat-ed,
 * or a `.jsonl` that turns out to hold something other than a transcript is skipped rather
 * than raised. The only errors thrown are for an argument that resolves to no session or to
 * more than one, because there the caller has to choose.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import type { Dirent, Stats } from 'node:fs';
import path from 'node:path';

import { looksLikeClaudeTranscript } from '../parser/claude-parser.js';
import { readJsonlHead } from '../parser/jsonl-reader.js';
import { decodeProjectBucket, normalizePath } from '../utils/paths.js';

import { projectsRoot } from './claude-home.js';
import { findProjectBuckets } from './find-projects.js';
import type { ProjectBucket, SessionDescriptor, SessionProbe } from './types.js';

export interface FindSessionsOptions {
  claudeHome?: string;
  /** Project directory, normalized project directory, or encoded bucket name. */
  project?: string;
  /** Maximum number of descriptors returned, applied after sorting. */
  limit?: number;
}

const TRANSCRIPT_EXTENSION = '.jsonl';
const SUBAGENT_META_EXTENSION = '.meta.json';
const SUBAGENT_DIRECTORY = 'subagents';
const TOOL_RESULTS_DIRECTORY = 'tool-results';

/** Head lines read when probing; every observed transcript states its envelope well inside this. */
const PROBE_LINE_LIMIT = 40;

/** Shortest accepted session-id prefix. */
const MIN_SESSION_ID_PREFIX = 4;

/** Cap on candidates spelled out in an ambiguity message. */
const MAX_LISTED_CANDIDATES = 10;

/** Levels below `subagents/` that are searched; workflow agents sit two levels down. */
const SUBAGENT_SEARCH_DEPTH = 3;

/**
 * Discovers transcripts across every bucket, newest first.
 *
 * Only `.jsonl` files sitting directly in a bucket are session transcripts; the ones under
 * `<session-id>/subagents/` belong to a parent session and are reached through it instead.
 */
export async function findSessions(
  options: FindSessionsOptions = {},
): Promise<SessionDescriptor[]> {
  const descriptors: SessionDescriptor[] = [];

  for (const bucket of findProjectBuckets(options.claudeHome)) {
    const candidates = transcriptCandidates(bucket.path);
    const described = await Promise.all(
      candidates.map((filePath) => describeBucketSession(filePath, bucket)),
    );
    for (const descriptor of described) {
      if (descriptor) descriptors.push(descriptor);
    }
  }

  const matching =
    options.project === undefined
      ? descriptors
      : descriptors.filter((descriptor) => matchesProject(descriptor, options.project as string));

  matching.sort(byNewestFirst);
  return applyLimit(matching, options.limit);
}

/**
 * Reads the head of a file to decide whether it is a transcript and to lift its envelope.
 *
 * Never throws: an unreadable or truncated file simply produces a probe that reports nothing.
 */
export async function probeTranscript(filePath: string): Promise<SessionProbe> {
  const lines = await readHead(filePath);
  const probe: SessionProbe = { looksLikeTranscript: looksLikeClaudeTranscript(lines) };

  for (const line of lines) {
    if (!isRecord(line)) continue;
    for (const field of PROBE_FIELDS) {
      if (probe[field.key] !== undefined) continue;
      const value = firstString(line, field.sources);
      if (value !== undefined) probe[field.key] = value;
    }
  }

  return probe;
}

/**
 * Resolves a session argument: a transcript path, a full session id, or a unique id prefix.
 *
 * A path is taken at face value — the caller pointed at a specific file. Anything else is
 * looked up among discovered sessions.
 */
export async function resolveSessionArgument(
  arg: string,
  options: FindSessionsOptions = {},
): Promise<SessionDescriptor> {
  const target = arg?.trim() ?? '';
  if (target.length === 0) {
    throw new Error(
      'No session was given. Pass a session id, a session id prefix, or a path to a .jsonl transcript.',
    );
  }

  const fromPath = await describeTranscriptFile(target);
  if (fromPath) return fromPath;

  const sessions = await findSessions(withoutLimit(options));

  const exact = sessions.filter((session) => session.sessionId === target);
  if (exact.length === 1) return exact[0] as SessionDescriptor;
  if (exact.length > 1) {
    throw new Error(ambiguityMessage(`Session id "${target}"`, exact));
  }

  if (target.length >= MIN_SESSION_ID_PREFIX) {
    const prefixed = sessions.filter((session) => session.sessionId.startsWith(target));
    if (prefixed.length === 1) return prefixed[0] as SessionDescriptor;
    if (prefixed.length > 1) {
      throw new Error(ambiguityMessage(`Session id prefix "${target}"`, prefixed));
    }
  }

  throw new Error(noMatchMessage(target, sessions.length, options.claudeHome));
}

/**
 * Absolute paths of the subagent transcripts recorded beside a session, sorted by filename.
 *
 * Most land directly in `<session-id>/subagents/`, but workflow-spawned agents are filed one
 * or more directories deeper (`subagents/workflows/<workflow-id>/`), so the directory is
 * walked to a bounded depth rather than listed flat.
 */
export function findSubagentTranscripts(transcriptPath: string): string[] {
  const directory = sessionSidecarDirectory(transcriptPath, SUBAGENT_DIRECTORY);
  const found: string[] = [];
  collectTranscripts(directory, SUBAGENT_SEARCH_DEPTH, found);
  return found.sort(
    (a, b) => compareStrings(path.basename(a), path.basename(b)) || compareStrings(a, b),
  );
}

/** Collects `.jsonl` files under `directory`, descending at most `depth` further levels. */
function collectTranscripts(directory: string, depth: number, found: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.name.endsWith(TRANSCRIPT_EXTENSION) && isFileEntry(entry, directory)) {
      found.push(entryPath);
    } else if (depth > 0 && entry.isDirectory()) {
      collectTranscripts(entryPath, depth - 1, found);
    }
  }
}

/**
 * Reads the `.meta.json` written beside a subagent transcript.
 *
 * The file records what Claude Code knew when it spawned the agent (type, description, name,
 * team, model). Its shape varies by version, so it is handed back unvalidated; anything that
 * cannot be read or is not a JSON object yields `undefined`.
 */
export function readSubagentMeta(
  subagentTranscriptPath: string,
): Record<string, unknown> | undefined {
  try {
    const metaPath = path.join(
      path.dirname(subagentTranscriptPath),
      `${transcriptStem(subagentTranscriptPath)}${SUBAGENT_META_EXTENSION}`,
    );
    const parsed: unknown = JSON.parse(readFileSync(metaPath, 'utf8'));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Probe fields, each filled from the first head line that carries one of its source keys. */
const PROBE_FIELDS: ReadonlyArray<{
  key: 'sessionId' | 'cwd' | 'claudeVersion' | 'gitBranch' | 'firstTimestamp';
  sources: readonly string[];
}> = [
  { key: 'sessionId', sources: ['sessionId', 'session_id'] },
  { key: 'cwd', sources: ['cwd'] },
  { key: 'claudeVersion', sources: ['version'] },
  { key: 'gitBranch', sources: ['gitBranch'] },
  { key: 'firstTimestamp', sources: ['timestamp'] },
];

/** `.jsonl` files sitting directly in a bucket, in a stable order. */
function transcriptCandidates(bucketPath: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(bucketPath, { withFileTypes: true });
  } catch {
    return [];
  }

  return entries
    .filter((entry) => entry.name.endsWith(TRANSCRIPT_EXTENSION) && isFileEntry(entry, bucketPath))
    .map((entry) => path.join(bucketPath, entry.name))
    .sort(compareStrings);
}

async function describeBucketSession(
  filePath: string,
  bucket: ProjectBucket,
): Promise<SessionDescriptor | undefined> {
  const stats = statOrUndefined(filePath);
  if (!stats?.isFile()) return undefined;

  const probe = await probeTranscript(filePath);
  if (!probe.looksLikeTranscript) return undefined;

  const descriptor: SessionDescriptor = {
    sessionId: probe.sessionId ?? transcriptStem(filePath),
    transcriptPath: filePath,
    projectBucket: bucket.bucket,
    modifiedAt: stats.mtime,
    sizeBytes: stats.size,
  };

  attachProjectDirectory(descriptor, probe.cwd, bucket.decodedProjectDirectory);
  attachSidecarDirectories(descriptor);
  return descriptor;
}

/** Wraps an existing transcript file, wherever it lives, in a descriptor. */
async function describeTranscriptFile(candidate: string): Promise<SessionDescriptor | undefined> {
  const absolute = path.resolve(candidate);
  const stats = statOrUndefined(absolute);
  if (!stats?.isFile()) return undefined;

  const probe = await probeTranscript(absolute);
  const descriptor: SessionDescriptor = {
    sessionId: transcriptStem(absolute),
    transcriptPath: absolute,
    modifiedAt: stats.mtime,
    sizeBytes: stats.size,
  };

  const enclosing = path.basename(path.dirname(absolute));
  const decoded = decodeProjectBucket(enclosing);
  if (decoded !== undefined) descriptor.projectBucket = enclosing;

  attachProjectDirectory(descriptor, probe.cwd, decoded);
  attachSidecarDirectories(descriptor);
  return descriptor;
}

/**
 * Records the project directory along with where it came from.
 *
 * A `cwd` read out of the transcript is a statement the session made about itself; a directory
 * decoded from the bucket name is a reconstruction of a lossy encoding. Callers need to be able
 * to tell the two apart, so the provenance travels with the value.
 */
function attachProjectDirectory(
  descriptor: SessionDescriptor,
  observedCwd: string | undefined,
  decodedFromBucket: string | undefined,
): void {
  if (observedCwd !== undefined) {
    descriptor.projectDirectory = observedCwd;
    descriptor.projectDirectoryDetection = 'observed-cwd';
    return;
  }
  if (decodedFromBucket !== undefined) {
    descriptor.projectDirectory = decodedFromBucket;
    descriptor.projectDirectoryDetection = 'bucket-name';
  }
}

/** Records the per-session sidecar directories, but only the ones that are actually there. */
function attachSidecarDirectories(descriptor: SessionDescriptor): void {
  const subagents = sessionSidecarDirectory(descriptor.transcriptPath, SUBAGENT_DIRECTORY);
  if (isDirectory(subagents)) descriptor.subagentDirectory = subagents;

  const toolResults = sessionSidecarDirectory(descriptor.transcriptPath, TOOL_RESULTS_DIRECTORY);
  if (isDirectory(toolResults)) descriptor.toolResultsDirectory = toolResults;
}

/** `/x/<id>.jsonl` plus `name` becomes `/x/<id>/<name>`. */
function sessionSidecarDirectory(transcriptPath: string, name: string): string {
  return path.join(path.dirname(transcriptPath), transcriptStem(transcriptPath), name);
}

function transcriptStem(transcriptPath: string): string {
  return path.basename(transcriptPath, TRANSCRIPT_EXTENSION);
}

/**
 * Matches a descriptor against a requested project.
 *
 * Callers hand over whatever they have: the directory as typed, a differently-normalized form
 * of it, or the encoded bucket name straight out of the projects root.
 */
function matchesProject(descriptor: SessionDescriptor, requested: string): boolean {
  const target = requested.trim();
  if (target.length === 0) return true;

  const known = new Set<string>();
  if (descriptor.projectDirectory !== undefined) {
    known.add(descriptor.projectDirectory);
    known.add(normalizePath(descriptor.projectDirectory));
  }
  if (descriptor.projectBucket !== undefined) known.add(descriptor.projectBucket);

  if (known.has(target) || known.has(normalizePath(target))) return true;
  return descriptor.projectBucket === encodeProjectBucket(target);
}

/**
 * Encodes a project directory the way the projects root does: every character outside
 * `[A-Za-z0-9]` becomes `-`. Unlike decoding, this direction is exact.
 */
function encodeProjectBucket(projectDirectory: string): string {
  return normalizePath(projectDirectory).replace(/[^A-Za-z0-9]/g, '-');
}

function applyLimit(
  descriptors: SessionDescriptor[],
  limit: number | undefined,
): SessionDescriptor[] {
  if (limit === undefined || !Number.isFinite(limit) || limit < 0) return descriptors;
  return descriptors.slice(0, Math.trunc(limit));
}

/** Resolving an id must search every session, not just the newest page of them. */
function withoutLimit(options: FindSessionsOptions): FindSessionsOptions {
  const { limit: _limit, ...rest } = options;
  return rest;
}

function byNewestFirst(a: SessionDescriptor, b: SessionDescriptor): number {
  const delta = modifiedTime(b) - modifiedTime(a);
  if (delta !== 0) return delta;
  return compareStrings(a.transcriptPath, b.transcriptPath);
}

function modifiedTime(descriptor: SessionDescriptor): number {
  const time = descriptor.modifiedAt.getTime();
  return Number.isFinite(time) ? time : 0;
}

function ambiguityMessage(subject: string, candidates: SessionDescriptor[]): string {
  const listed = candidates.slice(0, MAX_LISTED_CANDIDATES).map(describeCandidate);
  const remaining = candidates.length - listed.length;
  const overflow = remaining > 0 ? [`  … ${remaining} more`] : [];
  return [
    `${subject} matches ${candidates.length} sessions:`,
    ...listed,
    ...overflow,
    'Pass a longer session id or the path to a .jsonl transcript.',
  ].join('\n');
}

function describeCandidate(descriptor: SessionDescriptor): string {
  const where =
    descriptor.projectDirectory ?? descriptor.projectBucket ?? descriptor.transcriptPath;
  return `  ${descriptor.sessionId}  ${where}`;
}

function noMatchMessage(target: string, searched: number, claudeHome?: string): string {
  const reasons = [`"${target}" is not a readable file path`];
  reasons.push(
    target.length >= MIN_SESSION_ID_PREFIX
      ? 'and no discovered session id starts with it'
      : `and a session id prefix must be at least ${MIN_SESSION_ID_PREFIX} characters`,
  );
  return `No session matched: ${reasons.join(' ')}. Searched ${searched} session(s) under ${projectsRoot(claudeHome)}.`;
}

async function readHead(filePath: string): Promise<unknown[]> {
  try {
    return await readJsonlHead(filePath, PROBE_LINE_LIMIT);
  } catch {
    return [];
  }
}

/** Accepts real files and symlinks that resolve to one. */
function isFileEntry(entry: Dirent, parent: string): boolean {
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  return statOrUndefined(path.join(parent, entry.name))?.isFile() ?? false;
}

function isDirectory(candidate: string): boolean {
  return statOrUndefined(candidate)?.isDirectory() ?? false;
}

function statOrUndefined(candidate: string): Stats | undefined {
  try {
    return statSync(candidate, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
