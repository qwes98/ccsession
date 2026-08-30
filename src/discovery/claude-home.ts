/**
 * Single source of truth for where Claude Code keeps its local state.
 *
 * No other module may hardcode `~/.claude`: everything that needs the directory asks here,
 * so a caller-supplied path, `CLAUDE_CONFIG_DIR`, and the default all take effect uniformly.
 */
import { homedir } from 'node:os';
import path from 'node:path';

/** Environment variable Claude Code uses to relocate its state directory. */
export const CLAUDE_HOME_ENV_VAR = 'CLAUDE_CONFIG_DIR';

/** Directory name holding one bucket per project. */
export const PROJECTS_DIRECTORY = 'projects';

/** Resolves the Claude home: explicit argument, then `CLAUDE_CONFIG_DIR`, then `~/.claude`. */
export function resolveClaudeHome(explicit?: string): string {
  const configured = firstConfigured(explicit, process.env[CLAUDE_HOME_ENV_VAR]);
  if (configured !== undefined) return expandHome(configured);
  return path.join(homedir(), '.claude');
}

/** Directory that contains the per-project transcript buckets. */
export function projectsRoot(claudeHome?: string): string {
  return path.join(resolveClaudeHome(claudeHome), PROJECTS_DIRECTORY);
}

function firstConfigured(...values: (string | undefined)[]): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

/** Shells expand `~` before Node sees it; a hand-written env var or flag may not have been. */
function expandHome(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(homedir(), value.slice(2));
  }
  return value;
}
