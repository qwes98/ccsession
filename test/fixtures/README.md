# Test fixtures

Every file in this directory is **synthetic and sanitized**. Each line was authored by hand for
this test suite: the paths, prompts, commands, tool inputs and tool outputs are invented.

**No real user transcript is committed to this repository.** Nothing here was copied from
`~/.claude/projects` or from any other machine. The line *shapes* mirror what real Claude Code
transcripts (2.1.x) look like — envelope fields, content-block arrays, `tool_use` blocks,
`tool_result` blocks paired with a top-level `toolUseResult` — so the parser is exercised against
the real format, but every value is fictional.

Conventions used throughout:

- fictional home `/home/dev`, fictional project root `/home/dev/demo-app`
- session ids of the form `sess-<name>-0001`, uuids of the form `<prefix>-NN`
- timestamps start at a fixed instant per fixture and advance one second per line, so they are
  monotonic and the fixtures stay deterministic

Regenerating is not required: the files are the source of truth and are edited directly.

## Files

### `simple-session.jsonl`
One human prompt and one assistant reply, plus two lines that carry no observable activity:

- an `isMeta` + `turnCompanion` user line holding injected context (not a human prompt)
- an `attachment` line (a control line, dropped without a warning)

Supports asserting a prompt count of 1 and an assistant-message count of 1.

### `tool-session.jsonl`
The canonical scenario, in this order:

1. user prompt `Implement login`
2. `Read` `/home/dev/demo-app/CLAUDE.md`
3. `Read` `/home/dev/demo-app/src/auth.ts`
4. `Edit` `/home/dev/demo-app/src/auth.ts`
5. `Bash` `pnpm test` — result `is_error: true`
6. `Read` `/home/dev/demo-app/tests/auth.test.ts`
7. `Edit` `/home/dev/demo-app/src/auth.ts`
8. `Bash` `pnpm test` — result `is_error: false`
9. `Bash` `pnpm typecheck` — result `is_error: false`

Supports asserting: prompt count 1; files read before the first modification 2; modified files
`[/home/dev/demo-app/src/auth.ts]` (group `modified`, because no `Edit` result states a
`create`); test command count 2; typecheck command count 1; a test command observed after the
last modification; a typecheck command observed after the last modification; and a repeated
command fact for `pnpm test` with a count of 2.

`Read` results carry the `{type, file:{…}}` shape, `Edit` results the
`{filePath, oldString, newString, structuredPatch, …}` shape, and `Bash` results the
`{stdout, stderr, interrupted, …}` shape with an explicit `is_error` flag on the result block.

### `agent-session.jsonl` (+ `agent-session/subagents/`)
A user prompt, a `Read`, and an `Agent` tool call with `subagent_type: "Explore"`, a
`description` and a `prompt`. The result carries `agentId`, `agentType` and
`totalToolUseCount: 3`.

The transcript is named so that `findSubagentTranscripts` resolves the sidecar directory:
`agent-session.jsonl` sits next to `agent-session/subagents/`.

- `agent-session/subagents/agent-explore-1.jsonl` — `isSidechain: true`, `agentId: "explore-1"`,
  one `Grep` and two `Read` calls, matching the reported tool-use count of 3.
- `agent-session/subagents/agent-explore-1.meta.json` — `agentType`, `description`, `name`,
  `toolUseId`, `spawnDepth`, `model`, `taskKind`.

Supports asserting that the invocation links to the child transcript by `agent-id`. The `Grep`
call names a directory in its `path` input, so that directory appears in the file activity as a
search target.

### `skill-session.jsonl`
Three skill signals in one file:

- a slash-command user prompt (`<command-name>/brainstorm</command-name>` plus
  `<command-args>`) — explicit, evidence `slash command invocation`
- an explicit `Skill` tool call for `brainstorming` with a `{success, commandName}` result —
  explicit, evidence `Skill tool call`
- assistant messages carrying `attributionSkill` — inferred, evidence
  `assistant message skill attribution`

The first `attributionSkill: "brainstorming"` message appears **before** the `Skill` tool call,
so the de-duplication rule (explicit outranks inferred regardless of order) is exercised. A
third message attributes `verify`, which has no explicit counterpart and stays inferred.

### `mcp-session.jsonl`
`mcp__github__search_code` and `mcp__linear__list_issues`, each with a result carrying
`is_error: false`, plus `mcp__a__b__c` whose result states no outcome. Supports asserting the
server/tool split (`a` / `b__c` for the deeply-named tool) and that `success` stays undefined
when the transcript does not state one.

### `malformed-session.jsonl`
Valid lines interleaved with, in order:

- line 2: a truncated JSON line
- line 4: a bare JSON number (`42`)
- line 6: an empty line
- line 7: valid JSON that is not an object (an array)

Lines 1, 3, 5 and 8 form a complete prompt → `Read` → result → reply sequence and still analyse
cleanly. Lines 2, 4 and 7 each produce one warning; the empty line produces none.

### `unknown-events.jsonl`
Data the reader has no rule for:

- two lines with unknown top-level types (`cosmic-ray-ledger`, `thermal-latch`)
- an assistant `tool_use` for a tool name that does not exist (`Frobnicate`)
- a `tool_result` whose `tool_use_id` matches no call in the file
- a `tool_use` whose `input` is a bare string instead of an object
- a line with no `type` field at all

Supports asserting that unknown data becomes warnings and `unknown` events rather than an error,
and that the orphan result is reported separately instead of being discarded.

### `not-a-transcript.jsonl`
Well-formed JSONL that is unrelated to Claude Code (`{"a":1}`-style records with no `type`
field). Supports asserting that transcript detection rejects it.
