/** Path normalization, heuristic file classification, and redaction. */
import { homedir } from 'node:os';
import type { FileKind } from '../domain/session.js';

/** Matches a Windows drive root such as `C:` or `C:/`. */
const WINDOWS_DRIVE = /^([A-Za-z]):[/\\]?/;

/**
 * Normalize separators and resolve `.` / `..` segments without touching the filesystem.
 *
 * Windows drive roots (`C:\x`) and UNC roots (`\\server\share`) are preserved rather than
 * being flattened into POSIX paths, so distinct paths are never conflated. Path content is
 * not trimmed — a filename may legitimately contain leading or trailing spaces.
 */
export function normalizePath(input: string): string {
  if (input.length === 0) return input;

  let rest = input.replace(/\\/g, '/');
  let prefix = '';

  const unc = /^\/\/([^/]+)\/([^/]+)/.exec(rest);
  const drive = WINDOWS_DRIVE.exec(rest);
  if (unc) {
    prefix = `//${unc[1]}/${unc[2]}`;
    rest = rest.slice(unc[0].length);
  } else if (drive) {
    prefix = `${drive[1]}:`;
    rest = rest.slice(drive[0].length);
    if (!rest.startsWith('/')) rest = `/${rest}`;
  }

  const absolute = rest.startsWith('/');
  const out: string[] = [];
  for (const segment of rest.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      const last = out[out.length - 1];
      if (out.length > 0 && last !== '..') out.pop();
      else if (!absolute) out.push('..');
      continue;
    }
    out.push(segment);
  }

  const joined = out.join('/');
  if (prefix) return `${prefix}/${joined}`.replace(/\/$/, prefix.endsWith(':') ? '/' : '');
  if (absolute) return `/${joined}`;
  return joined || '.';
}

/** Basename of a path, tolerating either separator style. */
export function baseName(input: string): string {
  const normalized = normalizePath(input);
  const index = normalized.lastIndexOf('/');
  return index === -1 ? normalized : normalized.slice(index + 1);
}

/** Directory segments of a normalized path, excluding the filename. */
function directorySegments(normalized: string): string[] {
  const index = normalized.lastIndexOf('/');
  if (index === -1) return [];
  return normalized
    .slice(0, index)
    .split('/')
    .filter((s) => s.length > 0);
}

/** Conventional documentation filenames, matched against the whole filename stem. */
const DOC_STEM =
  /^(readme|changelog|changes|contributing|license|licence|notice|authors|claude|agents|gemini)$/i;
const DOC_EXT = /\.(md|mdx|rst|adoc|txt)$/i;
const TEST_FILE = /\.(test|spec)\.[^.]+$/i;
const TEST_DIR = /^(tests?|__tests__|spec|specs|e2e|__mocks__)$/i;
const DOC_DIR = /^(docs?|documentation)$/i;
const CONFIG_DIR = /^\.(claude|github|vscode|omc|idea|circleci|husky)$/i;

/** Exact configuration filenames. Checked before any directory-based rule. */
const CONFIG_FILE =
  /^(package\.json|package-lock\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb|dockerfile|containerfile|makefile|justfile|procfile|go\.mod|go\.sum|cargo\.toml|cargo\.lock|pyproject\.toml|requirements\.txt|setup\.cfg|setup\.py|gemfile|podfile|\.gitignore|\.gitattributes|\.npmrc|\.nvmrc|\.editorconfig|\.dockerignore)$/i;
/** Configuration filenames identified by stem, e.g. `tsconfig.build.json`, `eslint.config.js`. */
const CONFIG_STEM =
  /^(tsconfig|jsconfig|eslint|prettier|vitest|jest|babel|rollup|vite|webpack|tsup|biome|nodemon|tailwind|postcss|commitlint|lint-staged|renovate|turbo)(\..+)?$/i;
const CONFIG_DOTFILE = /^\.env(\..+)?$/i;
const CONFIG_EXT = /\.(ya?ml|toml|ini|cfg|conf|properties)$/i;
const SOURCE_EXT =
  /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|py|rb|go|rs|java|kt|kts|swift|m|mm|c|h|cc|cpp|hpp|cs|php|scala|clj|ex|exs|erl|hs|lua|pl|r|dart|sh|bash|zsh|fish|sql|vue|svelte|astro|css|scss|sass|less|html|htm)$/i;

/**
 * Classify a file path into a coarse role.
 *
 * This is a naming-convention heuristic and nothing more. Callers must surface it as
 * `inferred`. Specific filename rules are applied before broad directory rules so that, for
 * example, `docs/package.json` is configuration rather than documentation.
 */
export function classifyFileKind(filePath: string): FileKind {
  const normalized = normalizePath(filePath);
  const name = baseName(normalized);
  const stem = name.replace(/\.[^.]+$/, '');
  const hasExtension = /\.[^.]+$/.test(name);
  const segments = directorySegments(normalized);

  // 1. Unambiguous filename patterns, most specific first.
  if (TEST_FILE.test(name)) return 'test';
  if (CONFIG_FILE.test(name) || CONFIG_DOTFILE.test(name)) return 'configuration';
  if (CONFIG_STEM.test(name) || /\.config\.[^.]+$/i.test(name)) return 'configuration';
  if (DOC_EXT.test(name)) return 'documentation';

  // 2. Directory conventions, before extension families so `tests/helper.ts` reads as a test.
  if (segments.some((s) => TEST_DIR.test(s))) return 'test';
  if (segments.some((s) => CONFIG_DIR.test(s))) return 'configuration';
  if (segments.some((s) => DOC_DIR.test(s))) return 'documentation';

  // 3. A source extension outranks a conventional documentation name: `AGENTS.md` is
  //    documentation, but `src/agents.ts` is a module that happens to share the name.
  if (SOURCE_EXT.test(name)) return 'source';
  if (!hasExtension && DOC_STEM.test(stem)) return 'documentation';
  if (CONFIG_EXT.test(name)) return 'configuration';
  return 'unknown';
}

export interface RedactionOptions {
  /** Project root, replaced with `<project>`. */
  projectDirectory?: string;
  /** Home directory, replaced with `~`. Defaults to the current user's home. */
  home?: string;
}

/**
 * Replace machine-specific path prefixes with stable placeholders.
 *
 * Applied to arbitrary strings, so it also covers paths embedded in commands and previews.
 * Prefixes are replaced longest-first, and a replacement only fires at a path boundary, so
 * `/home/alice2` never becomes `~2`.
 */
export function redactPaths(value: string, options: RedactionOptions = {}): string {
  if (!value) return value;

  const replacements: Array<{ prefix: string; placeholder: string }> = [];
  const push = (raw: string | undefined, placeholder: string) => {
    if (!raw) return;
    const normalized = normalizePath(raw);
    if (!normalized || normalized === '/' || normalized === '.') return;
    replacements.push({ prefix: normalized, placeholder });
    // Windows-style spelling of the same prefix, so backslash paths are redacted too.
    const backslash = normalized.replace(/\//g, '\\');
    if (backslash !== normalized) replacements.push({ prefix: backslash, placeholder });
  };

  push(options.projectDirectory, '<project>');
  push(options.home ?? safeHomedir(), '~');
  if (replacements.length === 0) return value;

  // Longest prefix wins, so a project inside the home directory is labelled as the project.
  replacements.sort((a, b) => b.prefix.length - a.prefix.length);

  let out = '';
  let i = 0;
  outer: while (i < value.length) {
    for (const { prefix, placeholder } of replacements) {
      if (prefix.length > 0 && value.startsWith(prefix, i)) {
        const next = value[i + prefix.length];
        // Only replace at a path boundary: end of string, a separator, or a non-path character.
        if (next === undefined || next === '/' || next === '\\' || !isPathChar(next)) {
          out += placeholder;
          i += prefix.length;
          continue outer;
        }
      }
    }
    out += value[i];
    i += 1;
  }
  return out;
}

function isPathChar(ch: string): boolean {
  return /[A-Za-z0-9._-]/.test(ch);
}

function safeHomedir(): string | undefined {
  try {
    return homedir();
  } catch {
    return undefined;
  }
}

/** Make a path relative to the project root when it lives inside it. */
export function relativeToProject(filePath: string, projectDirectory?: string): string {
  const normalized = normalizePath(filePath);
  if (!projectDirectory) return normalized;
  const root = normalizePath(projectDirectory);
  if (normalized === root) return '.';
  if (normalized.startsWith(`${root}/`)) return normalized.slice(root.length + 1);
  return normalized;
}

/**
 * Best-effort decoding of a `~/.claude/projects` bucket name back into a filesystem path.
 *
 * The encoding replaces path separators with `-` and does not escape literal `-`, so the
 * original path cannot be recovered: `-home-me-my-project` decodes to `/home/me/my/project`
 * whether the real directory was `my-project` or `my/project`. Callers must treat the result
 * as an inferred candidate and prefer a `cwd` observed inside the transcript.
 */
export function decodeProjectBucket(bucket: string): string | undefined {
  if (!bucket || !bucket.startsWith('-')) return undefined;
  return bucket.replace(/-/g, '/');
}
