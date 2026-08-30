# ccsession

**ccsession reconstructs observable Claude Code session activity. It does not determine whether
the observed behavior was correct, efficient, appropriate, or educationally desirable.**

It reads the transcripts Claude Code already writes to your machine and turns them back into a
structured, chronological account of what happened: what you asked for, what was read, searched,
edited, and written, which shell commands ran, which skills and subagents were invoked, and in
what order.

It answers exactly one question — **what happened?** — and stops there.

## What it is not

There is no scoring, grading, ranking, or feedback anywhere in this tool. It will not tell you
that a session was efficient, that a file should have been read first, that an agent was used
well, or that someone relies too heavily on Claude. Those are judgements; this is a reconstruction.

The vocabulary of assessment is deliberately absent from the output, and the test suite asserts
its absence.

## Installation

Requires Node.js 22 or newer.

```bash
pnpm install
pnpm build
node dist/cli/index.js --help
```

To use it as `ccsession` from anywhere:

```bash
pnpm link --global
ccsession --help
```

## Quick start

```bash
ccsession sessions                      # what sessions exist on this machine
ccsession inspect <session-id>          # what happened in one of them
ccsession report <session-id> -o out.md # the same thing as a Markdown document
```

## Finding sessions

```bash
ccsession sessions
ccsession sessions --limit 20
ccsession sessions --project /path/to/project
ccsession sessions --json
```

```
#  Last activity (UTC)  Started (UTC)     Project                    Session   Duration  Prompts  Tool calls
1  2026-08-30 05:42     2026-08-30 04:42  /home/me/dev/my-app        a03f9b21  1h              8          47
2  2026-08-29 22:16     2026-08-29 21:02  /home/me/dev/api           d8fe2104  1h 14m         14         103
```

Sessions are listed by last activity. Timestamps come from the transcript when it records them;
when it does not, the file's modification time is used instead and the row is marked with `*`.
The distinction is preserved in the data (`timestampSource`), not hidden.

Candidates are selected by file modification time before parsing, so `--limit` bounds how much
is read. The listing is then ordered by the last activity it displays.

## Inspecting a session

```bash
ccsession inspect a03f9b21                       # a session id, or a unique prefix of one
ccsession inspect ~/.claude/projects/.../s.jsonl # or a transcript path directly
ccsession inspect a03f9b21 --json                # normalized SessionAnalysis, not raw transcript
ccsession inspect a03f9b21 --timeline-limit 100
ccsession inspect a03f9b21 --no-subagents
ccsession inspect a03f9b21 --redact-paths
```

`--json` emits the normalized `SessionAnalysis` object. It never prints raw transcript lines.

The timeline is the point of this tool. It is what lets you answer:

- What was asked first?
- What was investigated before anything was changed?
- When was code first modified, and what had been read by then?
- What ran after the change, and did it succeed?
- If something failed, what happened next?
- When were subagents invoked, and what did they do?
- What happened after the final modification?

## Generating a Markdown report

```bash
ccsession report a03f9b21
ccsession report a03f9b21 --output session-report.md
ccsession report a03f9b21 --redact-paths
```

Sections: Session Metadata, User Prompts, Assistant Messages, Activity Timeline, Files Read,
Files Searched, Files Modified, Files Created, Shell Commands, Skills, Agents, MCP Activity,
Derived Facts, Parser Warnings.

## Observed, derived, inferred

Every fact carries one of three provenance levels, and the reports say which is which.

**Observed** — explicitly present in the transcript.

Prompts, assistant messages, tool calls and their inputs, file paths, shell command text, skill
invocations made through the Skill tool, agent invocations, MCP tool names, timestamps, and any
success or failure the transcript recorded explicitly.

**Derived** — computed deterministically from observed events.

Counts and metrics, the file-activity grouping, the chronological timeline, and everything under
Derived Facts. Given the same events, the same values come out every time.

**Inferred** — heuristic classification that may be wrong.

Two things only: the file-type label (documentation / test / configuration / source / unknown),
which is guessed from path conventions, and the shell command category (test / lint / typecheck /
build / git / install / run / other), which is guessed from the command text. Skills detected
from an assistant message's skill attribution rather than an explicit Skill tool call are also
marked inferred.

Anything the transcript does not state is reported as `unknown` and is never filled in.

## Derived facts

- How many files had an observed Read before the first modification, and which files were
  observed before it
- Which commands ran after the last modification, and whether a test, lint, typecheck, or build
  command was among them
- Which modified files had no observed direct Read beforehand
- Which commands ran more than once, how many times, and at which points
- For each observed command failure, what activity followed before that same command ran again
- How many tool calls came from the main agent versus subagents

### One phrase that needs care

**"Modified files without an observed direct Read"** means exactly this: _the transcript contains
no Read event for that file before it was modified._

It does **not** mean the file's contents were unknown. Content reaches a session through many
routes this field does not track — search results, shell output such as `cat` or `git diff`,
subagent reports, or context carried from earlier. Read it as a statement about the transcript,
not about anyone's knowledge.

## Privacy

Everything runs locally. There is no network access, no telemetry, no API calls, and no LLM
involvement of any kind — analysis is pure deterministic computation over local files.

Transcripts can nonetheless contain sensitive material: source code, prompts, filesystem paths,
shell output, and credentials a command happened to print. So:

- Tool output is never reproduced in full. At most a 500-character preview is retained.
- Strings inside retained tool inputs are capped at the same 500 characters, so a file body
  written through a `Write` call cannot reach a report or `--json`. The fields the analysis
  depends on — the shell command, target paths, the skill name, the agent prompt — are kept
  whole on their own fields, so the cap never changes a result.
- `--redact-paths` rewrites your project root to `<project>` and your home directory to `~`.

Reports are written where you ask for them and nowhere else. Review a report before sharing it.

## Known limitations

- **The transcript format is not a public API.** Its directory layout, event shapes, tool names,
  and subagent representation vary between Claude Code versions and can change without notice.
  Parsing is deliberately tolerant, and unrecognised data is preserved rather than rejected.
- **A transcript does not record every filesystem access.** Anything a shell command did inside
  its own process is invisible here — `sed -i`, a script that writes files, a build step.
- **Skill invocations are not guaranteed to leave an explicit event.** Explicit `Skill` tool
  calls and slash commands are observed; anything else is inferred and labelled as such.
- **Subagent association is not always possible.** A subagent transcript is linked to its
  invocation by recorded agent id, then by recorded metadata, then by position. When none of
  those is conclusive the link is left empty, and the subagent's activity is still reported.
- **Success and failure are frequently unknown.** Shell results carry no exit code. Only an
  explicit error flag or an interruption recorded in the transcript sets an outcome; a non-empty
  stderr never does. `unknown` is common and is not a defect.
- **Absence of evidence is not evidence of absence.** Nothing here shows what did not happen.

## Claude Code transcript compatibility

Developed against Claude Code 2.1.x transcripts and validated against real local sessions.
Compatibility is maintained by structure, not by assumption:

```
Raw transcript  ->  Parser  ->  Normalization  ->  Domain model  ->  Analysis  ->  Report
```

Only the parser and normalization layers know what a raw transcript looks like. Everything after
them consumes `NormalizedEvent` and is unaffected when the format shifts. Unknown line types
become `UnknownEvent` with a bounded preview, unknown tools fall into the `other` category, and
malformed lines become warnings — a single bad line never aborts an analysis.

When a new Claude Code version changes the format, the fix is confined to those two layers.

## Development

```bash
pnpm test        # vitest
pnpm typecheck   # tsc --noEmit
pnpm lint        # eslint
pnpm build       # tsup
```

Test fixtures are synthetic and sanitized. No real user transcript is committed to this
repository.

## License

MIT
