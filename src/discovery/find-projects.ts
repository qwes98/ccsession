/**
 * Lists the per-project buckets under the Claude projects root.
 *
 * A bucket name is an encoded project path, and the encoding is lossy, so the decoded
 * directory is offered as a hint only — a `cwd` read out of a transcript always wins.
 */
import { readdirSync, statSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import path from 'node:path';

import { decodeProjectBucket } from '../utils/paths.js';

import { projectsRoot } from './claude-home.js';
import type { ProjectBucket } from './types.js';

/**
 * Returns one entry per readable directory under the projects root, sorted by bucket name.
 *
 * A missing or unreadable root yields an empty list; individual entries that cannot be
 * inspected are skipped so one unreadable directory does not hide the rest.
 */
export function findProjectBuckets(claudeHome?: string): ProjectBucket[] {
  const root = projectsRoot(claudeHome);

  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const buckets: ProjectBucket[] = [];
  for (const entry of entries) {
    if (!isDirectoryEntry(entry, root)) continue;
    const bucket: ProjectBucket = { bucket: entry.name, path: path.join(root, entry.name) };
    const decoded = decodeProjectBucket(entry.name);
    if (decoded !== undefined) bucket.decodedProjectDirectory = decoded;
    buckets.push(bucket);
  }

  // readdir order is platform-dependent; sorting keeps discovery output stable.
  return buckets.sort((a, b) => (a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0));
}

/** Accepts real directories and symlinks that resolve to one. */
function isDirectoryEntry(entry: Dirent, parent: string): boolean {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    const target = statSync(path.join(parent, entry.name), { throwIfNoEntry: false });
    return target?.isDirectory() ?? false;
  } catch {
    return false;
  }
}
