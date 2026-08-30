/**
 * Shell command activity and command classification.
 *
 * Classification answers "what kind of command was run" from the command text alone, using a
 * fixed rule table. It is naming-convention matching, nothing more, and callers surface it as
 * `inferred`. It says nothing about the command beyond its kind.
 */
import type { ToolOperation } from '../domain/events.js';
import type { CommandActivity, CommandCategory } from '../domain/facts.js';
import { collapseWhitespace } from '../utils/text.js';

/** Collapse whitespace runs and trim, so the same command written differently compares equal. */
export function normalizeCommandText(command: string): string {
  return collapseWhitespace(command);
}

/** Bound on commands that wrap another command (`npx …`, `pnpm exec …`, `bash -c "…"`). */
const MAX_FORWARD_DEPTH = 3;

export function classifyCommand(command: string): CommandCategory {
  return classifyCommandText(command, 0);
}

function classifyCommandText(command: string, depth: number): CommandCategory {
  const text = normalizeCommandText(command);
  if (text.length === 0) return 'other';

  for (const segment of splitSegments(text)) {
    const tokens = stripPrefixTokens(tokenize(segment));
    const [head] = tokens;
    if (head === undefined) continue;
    // `cd somewhere && real-command`: the directory change is not the command being run.
    if (DIRECTORY_CHANGES.has(head)) continue;
    return classifySegment(tokens, depth);
  }
  return 'other';
}

const DIRECTORY_CHANGES = new Set(['cd', 'pushd', 'popd']);

// ---------------------------------------------------------------------------
// Splitting
// ---------------------------------------------------------------------------

/**
 * Split a command line on `&&`, `||`, `;` and `|`, ignoring separators inside quotes.
 * A single `&` is not a separator here: it appears in redirections such as `2>&1`.
 */
function splitSegments(text: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: string | undefined;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === undefined) continue;

    if (quote !== undefined) {
      current += char;
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === '\\') {
      const next = text[i + 1];
      current += char;
      if (next !== undefined) {
        current += next;
        i += 1;
      }
      continue;
    }
    if ((char === '&' || char === '|') && text[i + 1] === char) {
      segments.push(current);
      current = '';
      i += 1;
      continue;
    }
    if (char === ';' || char === '|') {
      segments.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  segments.push(current);

  return segments.map((segment) => segment.trim()).filter((segment) => segment.length > 0);
}

/** Split a segment into argv-style tokens, honouring quotes and backslash escapes. */
function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let started = false;
  let quote: string | undefined;

  for (let i = 0; i < segment.length; i += 1) {
    const char = segment[i];
    if (char === undefined) continue;

    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else current += char;
      started = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
      continue;
    }
    if (char === '\\') {
      const next = segment[i + 1];
      if (next !== undefined) {
        current += next;
        started = true;
        i += 1;
        continue;
      }
    }
    if (char === ' ' || char === '\t') {
      if (started) {
        tokens.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }
  if (started) tokens.push(current);

  return tokens;
}

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Wrappers that run another command without changing what kind of command it is. */
const TRANSPARENT_PREFIXES = new Set(['sudo', 'env', 'command', 'nohup', 'time', 'exec']);

/** Drop `FOO=bar` assignments and pass-through wrappers so the real command surfaces. */
function stripPrefixTokens(tokens: string[]): string[] {
  let index = 0;
  let consumed = false;

  while (index < tokens.length) {
    const token = tokens[index];
    if (token === undefined) break;
    if (ENV_ASSIGNMENT.test(token)) {
      index += 1;
      consumed = true;
      continue;
    }
    if (TRANSPARENT_PREFIXES.has(token)) {
      index += 1;
      consumed = true;
      continue;
    }
    // Flags belonging to a wrapper already consumed, e.g. `sudo -E npm ci`.
    if (consumed && token.startsWith('-')) {
      index += 1;
      continue;
    }
    break;
  }
  return tokens.slice(index);
}

// ---------------------------------------------------------------------------
// Rule tables
// ---------------------------------------------------------------------------

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const EXEC_RUNNERS = new Set(['npx', 'pnpx', 'bunx', 'uvx']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish']);
const PYTHON_INTERPRETERS = new Set(['python', 'python3', 'py']);
const MAKE_TOOLS = new Set(['make', 'gmake']);

const INSTALL_SUBCOMMANDS = new Set([
  'install',
  'i',
  'ci',
  'add',
  'remove',
  'rm',
  'uninstall',
  'un',
  'update',
  'upgrade',
  'link',
]);
const EXEC_SUBCOMMANDS = new Set(['run', 'run-script', 'exec', 'dlx', 'x', 'create']);
const START_SUBCOMMANDS = new Set(['start', 'dev', 'serve', 'preview', 'watch']);

/** Package-manager flags that take a separate value, e.g. `pnpm --filter web test`. */
const VALUE_FLAGS = new Set([
  '--filter',
  '-F',
  '--dir',
  '-C',
  '--prefix',
  '--workspace',
  '-w',
  '--registry',
  '--cwd',
]);

const PRETTIER_CHECK_FLAGS = new Set(['--check', '-c', '--list-different', '-l']);

/** Words used in npm-style script names, matched against the colon-separated parts. */
const SCRIPT_WORDS = new Map<string, CommandCategory>([
  ['test', 'test'],
  ['tests', 'test'],
  ['e2e', 'test'],
  ['lint', 'lint'],
  ['typecheck', 'typecheck'],
  ['type-check', 'typecheck'],
  ['types', 'typecheck'],
  ['check-types', 'typecheck'],
  ['tsc', 'typecheck'],
  ['build', 'build'],
]);

/** Executables whose category does not depend on their arguments. */
const DIRECT_BINARIES = new Map<string, CommandCategory>([
  ['vitest', 'test'],
  ['jest', 'test'],
  ['mocha', 'test'],
  ['pytest', 'test'],
  ['py.test', 'test'],
  ['rspec', 'test'],
  ['phpunit', 'test'],
  ['jasmine', 'test'],
  ['ava', 'test'],
  ['eslint', 'lint'],
  ['biome', 'lint'],
  ['ruff', 'lint'],
  ['flake8', 'lint'],
  ['pylint', 'lint'],
  ['rubocop', 'lint'],
  ['golangci-lint', 'lint'],
  ['gofmt', 'lint'],
  ['stylelint', 'lint'],
  ['oxlint', 'lint'],
  ['shellcheck', 'lint'],
  ['tsc', 'typecheck'],
  ['mypy', 'typecheck'],
  ['pyright', 'typecheck'],
  ['tsup', 'build'],
  ['rollup', 'build'],
  ['esbuild', 'build'],
  ['parcel', 'build'],
  ['git', 'git'],
  ['gh', 'git'],
  ['node', 'run'],
  ['ruby', 'run'],
  ['perl', 'run'],
  ['php', 'run'],
  ['ts-node', 'run'],
  ['tsx', 'run'],
  ['nodemon', 'run'],
]);

interface SubcommandTable {
  subcommands: Record<string, CommandCategory>;
  /** Category for a sub-command the table does not list. */
  fallback: CommandCategory;
}

const SUBCOMMAND_TABLES = new Map<string, SubcommandTable>([
  [
    'go',
    {
      subcommands: {
        test: 'test',
        build: 'build',
        vet: 'typecheck',
        run: 'run',
        get: 'install',
        install: 'install',
      },
      fallback: 'run',
    },
  ],
  [
    'cargo',
    {
      subcommands: {
        test: 'test',
        nextest: 'test',
        clippy: 'lint',
        check: 'typecheck',
        build: 'build',
        add: 'install',
        install: 'install',
        run: 'run',
      },
      fallback: 'run',
    },
  ],
  [
    'dotnet',
    {
      subcommands: {
        test: 'test',
        build: 'build',
        publish: 'build',
        restore: 'install',
        add: 'install',
        run: 'run',
      },
      fallback: 'run',
    },
  ],
  [
    'mvn',
    {
      subcommands: { test: 'test', package: 'build', compile: 'build' },
      fallback: 'run',
    },
  ],
  [
    'gradle',
    {
      subcommands: { test: 'test', build: 'build', assemble: 'build' },
      fallback: 'run',
    },
  ],
  ['docker', { subcommands: { build: 'build' }, fallback: 'run' }],
  ['pip', { subcommands: { install: 'install', uninstall: 'install' }, fallback: 'run' }],
  [
    'poetry',
    {
      subcommands: {
        add: 'install',
        install: 'install',
        remove: 'install',
        update: 'install',
        run: 'run',
      },
      fallback: 'run',
    },
  ],
  [
    'brew',
    {
      subcommands: {
        install: 'install',
        uninstall: 'install',
        reinstall: 'install',
        upgrade: 'install',
      },
      fallback: 'other',
    },
  ],
  [
    'apt-get',
    {
      subcommands: {
        install: 'install',
        remove: 'install',
        purge: 'install',
        update: 'install',
        upgrade: 'install',
      },
      fallback: 'other',
    },
  ],
  [
    'deno',
    {
      subcommands: {
        test: 'test',
        bench: 'test',
        lint: 'lint',
        check: 'typecheck',
        install: 'install',
        run: 'run',
        task: 'run',
      },
      fallback: 'run',
    },
  ],
  [
    'vite',
    {
      subcommands: { build: 'build', dev: 'run', serve: 'run', preview: 'run' },
      fallback: 'run',
    },
  ],
  ['webpack', { subcommands: { serve: 'run' }, fallback: 'build' }],
]);

/** Names that share a table with another spelling of the same tool. */
const TABLE_ALIASES = new Map<string, string>([
  ['pip3', 'pip'],
  ['mvnw', 'mvn'],
  ['gradlew', 'gradle'],
  ['apt', 'apt-get'],
]);

// ---------------------------------------------------------------------------
// Segment classification
// ---------------------------------------------------------------------------

function classifySegment(tokens: string[], depth: number): CommandCategory {
  const [raw, ...args] = tokens;
  if (raw === undefined) return 'other';
  const name = commandName(raw);

  if (PACKAGE_MANAGERS.has(name)) return classifyPackageManager(name, args, depth);
  if (EXEC_RUNNERS.has(name)) return classifyRunTarget(args, depth);
  if (name === 'uv') return classifyUv(args, depth);
  if (SHELLS.has(name)) return classifyShell(args, depth);
  if (PYTHON_INTERPRETERS.has(name)) return classifyPython(args);
  if (MAKE_TOOLS.has(name)) return classifyMake(args);
  if (name === 'prettier') return hasAnyFlag(args, PRETTIER_CHECK_FLAGS) ? 'lint' : 'other';
  if (name === 'flow') return firstOperand(args) === 'check' ? 'typecheck' : 'other';

  const table = SUBCOMMAND_TABLES.get(TABLE_ALIASES.get(name) ?? name);
  if (table) {
    const subcommand = firstOperand(args);
    const mapped = subcommand === undefined ? undefined : table.subcommands[subcommand];
    return mapped ?? table.fallback;
  }

  const direct = DIRECT_BINARIES.get(name);
  if (direct !== undefined) return direct;

  // A path written out in the command line is an explicit execution of that file.
  return raw.includes('/') ? 'run' : 'other';
}

/**
 * Package-manager invocation.
 *
 * The sub-command decides the category, and a script or binary name behind `run`/`exec` is
 * looked at too, so `pnpm run test` lands on `test` rather than on `run`.
 */
function classifyPackageManager(manager: string, args: string[], depth: number): CommandCategory {
  const rest = dropFlags(args);
  const [subcommand] = rest;
  // `yarn` alone installs dependencies; the other managers print help.
  if (subcommand === undefined) return manager === 'yarn' ? 'install' : 'other';

  const lower = subcommand.toLowerCase();
  if (INSTALL_SUBCOMMANDS.has(lower)) return 'install';
  if (EXEC_SUBCOMMANDS.has(lower)) return classifyRunTarget(rest.slice(1), depth);
  if (lower === 'test' || (manager === 'npm' && lower === 't')) return 'test';
  if (START_SUBCOMMANDS.has(lower)) return 'run';
  return classifyRunTarget(rest, depth);
}

/** Classify what a runner was asked to execute, falling back to `run`. */
function classifyRunTarget(rest: string[], depth: number): CommandCategory {
  const forwarded = dropFlags(rest);
  const [target] = forwarded;
  if (target === undefined) return 'run';

  const script = scriptCategory(target);
  if (script !== undefined) return script;

  if (depth < MAX_FORWARD_DEPTH) {
    const nested = classifySegment(forwarded, depth + 1);
    if (nested !== 'other') return nested;
  }
  return 'run';
}

function classifyUv(args: string[], depth: number): CommandCategory {
  const rest = dropFlags(args);
  const [subcommand] = rest;
  if (subcommand === undefined) return 'other';

  const lower = subcommand.toLowerCase();
  if (lower === 'run' || lower === 'tool') return classifyRunTarget(rest.slice(1), depth);
  if (lower === 'pip') {
    const sub = firstOperand(rest.slice(1));
    return sub === 'install' || sub === 'uninstall' ? 'install' : 'run';
  }
  if (INSTALL_SUBCOMMANDS.has(lower) || lower === 'sync') return 'install';
  return 'run';
}

/** `bash -c "…"` carries the real command in its argument. */
function classifyShell(args: string[], depth: number): CommandCategory {
  const flagIndex = args.indexOf('-c');
  const inline = flagIndex === -1 ? undefined : args[flagIndex + 1];
  if (inline !== undefined && depth < MAX_FORWARD_DEPTH) {
    return classifyCommandText(inline, depth + 1);
  }
  return firstOperand(args) === undefined ? 'other' : 'run';
}

const PYTHON_MODULES = new Map<string, CommandCategory>([
  ['pytest', 'test'],
  ['unittest', 'test'],
  ['nose2', 'test'],
  ['mypy', 'typecheck'],
  ['ruff', 'lint'],
  ['flake8', 'lint'],
  ['pylint', 'lint'],
  ['build', 'build'],
]);

function classifyPython(args: string[]): CommandCategory {
  const flagIndex = args.indexOf('-m');
  const moduleName = flagIndex === -1 ? undefined : args[flagIndex + 1]?.toLowerCase();
  if (moduleName === undefined) return 'run';

  if (moduleName === 'pip') {
    const sub = firstOperand(args.slice(flagIndex + 2));
    return sub === 'install' || sub === 'uninstall' ? 'install' : 'run';
  }
  return PYTHON_MODULES.get(moduleName) ?? 'run';
}

/** A make target named after a known script word takes that word's category. */
function classifyMake(args: string[]): CommandCategory {
  const target = firstOperand(args);
  const named = target === undefined ? undefined : scriptCategory(target);
  return named ?? 'build';
}

/** npm-style script names are colon-separated, e.g. `test:unit`, `ci:lint`. */
function scriptCategory(name: string): CommandCategory | undefined {
  const parts = name.toLowerCase().split(':');
  const head = parts[0];
  const tail = parts[parts.length - 1];

  const byHead = head === undefined ? undefined : SCRIPT_WORDS.get(head);
  if (byHead !== undefined) return byHead;
  return tail === undefined ? undefined : SCRIPT_WORDS.get(tail);
}

// ---------------------------------------------------------------------------
// Token helpers
// ---------------------------------------------------------------------------

/** Executable name without its directory, lowercased. */
function commandName(raw: string): string {
  const withoutDirectory = raw.slice(raw.lastIndexOf('/') + 1);
  return withoutDirectory.toLowerCase().replace(/\.exe$/, '');
}

/** Drop leading flags, consuming the value of flags known to take one. */
function dropFlags(args: string[]): string[] {
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === undefined || !arg.startsWith('-')) break;
    index += 1;
    if (VALUE_FLAGS.has(arg) && index < args.length) index += 1;
  }
  return args.slice(index);
}

/** First non-flag argument, lowercased. */
function firstOperand(args: string[]): string | undefined {
  for (const arg of args) {
    if (arg.startsWith('-')) continue;
    return arg.toLowerCase();
  }
  return undefined;
}

function hasAnyFlag(args: string[], flags: Set<string>): boolean {
  return args.some((arg) => flags.has(arg));
}

// ---------------------------------------------------------------------------
// Command activity
// ---------------------------------------------------------------------------

/** One entry per shell tool call that carried a command, in sequence order. */
export function buildCommandActivity(operations: ToolOperation[]): CommandActivity[] {
  const activities: CommandActivity[] = [];

  for (const operation of [...operations].sort((a, b) => a.call.sequence - b.call.sequence)) {
    const { call, result } = operation;
    if (call.category !== 'shell') continue;

    const command = call.command;
    if (command === undefined || command.length === 0) continue;

    const activity: CommandActivity = {
      command,
      normalizedCommand: normalizeCommandText(command),
      category: classifyCommand(command),
      categoryDetection: 'inferred',
      sequence: call.sequence,
      source: call.source,
    };
    // Left unset when the transcript did not state an outcome.
    if (result?.success !== undefined) activity.success = result.success;
    if (result !== undefined) activity.resultSequence = result.sequence;
    if (call.agentId !== undefined) activity.agentId = call.agentId;

    activities.push(activity);
  }

  return activities;
}
