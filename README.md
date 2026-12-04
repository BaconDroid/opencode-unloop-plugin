# opencode-unloop-plugin

[![npm](https://img.shields.io/npm/v/opencode-unloop-plugin)](https://www.npmjs.com/package/opencode-unloop-plugin)

An [OpenCode](https://opencode.ai) plugin that unblocks a model that is stuck in
a repeated tool-call loop.

Local models in long sessions sometimes get stuck re-running one command and
re-reading the same result. OpenCode's built-in `doom_loop` check only fires
after three byte-identical calls inside a single message, then stops for a
permission prompt - which deadlocks headless runs - and V2 core lists it as no
longer a permission action. A call that keeps succeeding with the same output
can loop a hundred times before anything intervenes. This plugin watches every
call, and when the model walks in circles it escalates instead of waiting for
the user to notice.

## What it detects

Every session keeps a journal of the calls it made: tool name, arguments and a
hash of the result. A call is a loop when it extends a cycle of period 1 to 3
that already repeated with identical results, or when it is part of a rotation:
the same call has already run three times in the journal with the same result,
and every result since its first run is one the session already had.

The hash is taken over the text of the result, without the timings and the
timestamps, so two runs of the same call with the same output are the same
result.

- period 1: the same call over and over (`npm test`, `npm test`, `npm test`),
- period 2: two calls that alternate (`read a.ts`, `read b.ts`, `read a.ts`, ...),
- period 3: three calls that rotate,
- a rotation: a set of calls re-run in any order, each returning the same
  result (`git status`, `grep a`, `git diff`, `git status`, `grep a`, ...). A
  model that re-reads four files in a changing order never repeats a suffix of
  three calls, but it is as stuck as one that does, so the rotation is caught
  from the third run of a call with the same result.

A cycle whose results differ is not a loop, so polling until something finishes
still works. A single new result in the span of the rotation cancels it: the
session did learn something, and the time budget is what covers the rest.

## The levels

| Level | When | What the model gets |
|---|---|---|
| 1 | the cycle repeated once | a short error that names the call that repeats and says that the turn makes no progress |
| 2 | the cycle repeated twice | an error with a slate of what was tried and the plan: write 3-5 small steps with todowrite, do them one at a time, and change the input or use another tool |
| 3 | the cycle repeated three times | the turn is aborted, and the session is restarted when the turn ends, with the goal, the slate and "step 1" |
| 4 | the restarts are used up | the turn is aborted without a restart, and the model states what it needs from the user |

A session may be restarted twice per user message. A new user message gives the
budget back.

## Subagent sessions

A session whose `session.get` reports a parent runs as a subagent. Its final
message is the result its caller receives, and nothing outside it restarts it,
so the plugin asks it for a report instead of a restart:

| When | What the subagent gets |
|---|---|
| the cycle repeated three times | an error that says it runs as a subagent, that it must not restart itself, and that it must end its turn with a report: what it already tried, what is blocking it, and what it needs from the caller |
| the cycle repeated four times | the same report, and the turn is aborted |

The report is what reaches the orchestrator: the child's final text is the
answer its task returns. A subagent never spends the restart budget, and the
plugin never restarts or prompts one. The parent is looked up once per session
and remembered; a lookup that fails counts as an orchestrator.

## Serial mode

The calls that are running right now are remembered per session, with the id of
the call the host reports.

The same call with the same arguments, started while an identical one is still
running, counts as a repetition: it walks the levels up like any other loop.

From level 2 on, the session runs in serial mode: one tool call at a time. A
call that starts next to a running one is refused with a short error that asks
the model to wait for the result of the running call. A refusal in serial mode
is not a repetition: it does not count as a step up the levels.

Serial mode ends as soon as the model shows progress again: the first file
edit, or the next user message. The calls that a cut off turn left behind are
forgotten when the turn ends, when the next user message arrives, and after
ten minutes. A restart is not a user message: the calls that the cut off turn
left behind are forgotten when the restart happens, and the serial mode stays
on until the model shows progress again.

## Budgets

A turn can also run away without repeating itself. Three budgets stop it, and
each one is configured in `opencode.json`:

```json
{
  "plugins": [
    { "package": "opencode-unloop-plugin", "options": { "maxTurnMinutes": 30 } }
  ]
}
```

| Option | Default | What it stops |
|---|---|---|
| `maxTurnMinutes` | 30 | a turn that goes this many minutes without producing a new result |
| `maxConsecutiveFailures` | 10 | a turn with this many failed tool results in a row |
| `maxTokensPerTurn` | 0 (off) | a turn that spends more than this many tokens |

A repeated call is caught first: a budget only steps in for a call that is not
a loop.

A budget stops the call the way level 2 does: the model gets an error with the
slate of what was tried, and the plan: write 3-5 small steps with todowrite, do
them one at a time, and change the input or use another tool. It spends one
unit of the restart budget that the loop levels spend, so once that budget is
used up the next breach stops the turn and the model states what it needs from
the user. The budget starts over after an intervention, so the model gets one
more window of the same size.

- `maxTurnMinutes` counts the minutes a turn goes without progress: a result
  the journal of the session does not hold yet, a file edit, or a new user
  message starts the clock over. A result counts once: re-running the same
  calls and re-reading the same output does not restart the clock, which is
  what a rotation of several calls does. A turn that keeps producing new
  results is never stopped, a turn whose results stop changing is.
- `maxConsecutiveFailures` counts from the last user message, and a new message
  gives it back.
- `maxTokensPerTurn` counts the tokens of the turn. OpenCode reports them with
  the `session.usage.updated` event, and they add up over the session. The
  default is off, because the count includes the context that every step sends
  again: a long turn with many steps spends millions of tokens without being
  wrong. Set a number that fits your model.
- The budgets never block `sleep`, `watch` and `tail -f`.
- OpenCode 1.x takes the options of a plugin as a `[package, options]` tuple,
  so the `v1` entry reads them this way:

  ```json
  { "plugin": [["opencode-unloop-plugin/v1", { "maxRelaunches": 2 }]] }
  ```

## What it never blocks

- a call whose result changed since the last time (polling keeps working),
- `sleep`, `watch` and `tail -f`, which wait or follow a stream,
- anything after a file edit: an edit resets the journal, so "edit, run the
  tests, same failure, edit again, run the tests" keeps working.

## The state of a session on disk

The state of a session is written to `<project>/.unloop/<sessionID>.json` only
once a call has already run with the same result - the point where a loop can
start - and then at most once every fifteen seconds, plus immediately on a
block. A session that keeps producing new output writes nothing at all, so the
file costs nothing until there is something to remember. It carries the journal
of the calls, the goal, the slate of what was tried and the counters of the
levels, the way a file-based agent loop keeps its memory in files instead of in
the context of the model:

```json
{
  "v": 1,
  "goal": "make the test suite green",
  "slate": ["- bash `npm test` > FAIL (2x)"],
  "journal": [
    { "tool": "bash", "label": "bash `npm test`", "summary": "FAIL", "sig": "...", "result": "..." }
  ],
  "attempts": { "1:...": 3 },
  "relaunches": 1,
  "updatedAt": 1767225600000
}
```

The file holds the last 30 calls, about 5 KB. It is written through a
temporary file and a rename, so a second process reading it never sees half a
write.

The plugin reloads that file the first time it sees a session, so a journal
survives the two things that used to empty it: the plugin is rebuilt when its
own files change, and two host processes (a desktop app and a background
service, for instance) can serve the same session one after the other. The
file is read once per session and per process, and the in-memory journal is
what the detection uses from then on. Two processes serving the same session at
the same time do not merge their journals: the last write wins, so continuity
covers a hand-over, not a shared turn.

The slate of the file is the restart that is pending: it is empty once the
restart was done, and the rest of the file stays as the record of the loop.
When the memory of the plugin is gone (OpenCode was restarted between the
block and the restart) the restart is built from the file, so the turn comes
back instead of stopping.

Without a project directory the state falls back to the plugin storage, under
the key `relaunch/<sessionID>`.

Add the directory to the `.gitignore` of the project, so the state stays out
of the repository:

```gitignore
.unloop/
```

## A fresh session for the restart

The restart of level 3 asks the same session again, with the goal and the
slate. With `freshContextRelaunch` a new session takes the place of the old
one: the plugin creates it and prompts it with the goal and the slate of the
state file, so the model starts with a clean context.

```json
{
  "plugins": [
    { "package": "opencode-unloop-plugin", "options": { "freshContextRelaunch": true } }
  ]
}
```

The option is off by default: the restart of the same session is the path
that was tested against a live OpenCode.

## The reasoning-loop guard

A model can loop without calling a tool at all: it thinks the same thing over
and over. The plugin watches the `session.reasoning.delta` events of OpenCode
2.x, cuts the reasoning of one assistant message into chunks of 600
characters, and compares the chunks with the Jaccard similarity of their word
bigrams. Three chunk pairs in a row that are 60% alike are a loop.

A loop is steered, not stopped: the plugin sends a `session.synthetic`
message with `delivery: "steer"` and `resume: true`, which reaches the model
before its next model call and tells it to stop thinking in circles.

The guard spends the same budget as the loop levels: a turn may steer twice,
two steers of a session are at least five seconds apart, and every steer uses
one unit of the restart budget. A model that keeps looping therefore runs
into the level 3 and level 4 of the tool loop, and the turn ends with a
question to the user. A steer and a restart never happen in the same breath:
while a steer is fresh, the tool loop only blocks the call.

```json
{
  "plugins": [
    {
      "package": "opencode-unloop-plugin",
      "options": { "reasoningLoop": { "threshold": 0.6, "consecutive": 3, "chunkSize": 600 } }
    }
  ]
}
```

The guard is on by default: steering does not stop the turn, and it only
speaks when the reasoning really repeats itself.

## The pruned context

The repeated output of a loop stays in the context of the session, and the
model reads it again with every step. With `pruneEnabled` the plugin marks
the repeated output when a loop reaches level 3, and cuts it out of the
context of the next model request through the `session.context` hook:

```json
{
  "plugins": [
    { "package": "opencode-unloop-plugin", "options": { "pruneEnabled": true } }
  ]
}
```

The cut leaves a short marker where the repeated output was, so the model
sees that the output is gone instead of a hole in the conversation. The option
is off by default: pruning changes what the model reads.

## The slate of a compaction

A compaction throws the history of a session away and keeps a summary of it.
The slate of the last loop is added to that compaction, so the model reads what
was already tried and does not run the same call again after the summary: the
`session.compaction` hook in 2.x, the `experimental.session.compacting` hook in
1.x.

## The other options

| Option | Default | What it does |
|---|---|---|
| `maxRelaunches` | 2 | the restarts one user message may spend |
| `maxSessions` | 200 | the sessions remembered in memory; the least recently active one is dropped first |
| `window` | 30 | the calls of a session the loop detection keeps |
| `freshContextRelaunch` | false | the level-3 restart starts a new session instead of the same one |
| `pruneEnabled` | false | the repeated output is cut out of the context of a loop that reached level 3 |
| `reasoningLoop.enabled` | true | the reasoning-loop guard |
| `reasoningLoop.threshold` | 0.6 | the similarity two chunks of reasoning need to count as the same |
| `reasoningLoop.consecutive` | 3 | how many chunk pairs in a row must match |
| `reasoningLoop.chunkSize` | 600 | the size of a chunk of reasoning, in characters |

A value that is not a number falls back to the default, so a typo in the
config never stops OpenCode from starting.

## Install

Add it to `opencode.json`:

```json
{ "plugins": ["opencode-unloop-plugin"] }
```

A local copy is a **directory** in the same list, not a file:

```json
{ "plugins": ["/path/to/opencode-unloop-plugin"] }
```

OpenCode 2.4.2 rejects a file path there with
`configured plugin path must be a directory` and never loads the plugin.

Without a config entry, copy the whole package folder (the one with
`package.json` and `dist/`) to `~/.config/opencode/plugins/opencode-unloop-plugin/`.
Copying the loose `dist/*.js` files does not work: OpenCode loads every `.js`
file in that folder as a plugin of its own, and the helper modules fail with
`Plugin must export a default definition`. Restart OpenCode.

OpenCode 1.x uses the older plugin API: point `plugin` at `opencode-unloop-plugin/v1`.

## Limits

- It remembers the last `window` calls (30) of up to `maxSessions` sessions
  (200), in memory only.
- A file edit is recognised by the tool name (`edit`, `write`, `patch`, ...); a
  file written by a shell command is not noticed.
- It relies on OpenCode 2.x's `tool.hook("execute.before" | "execute.after")`
  plugin API, and on the 1.x `tool.execute.before` hook for the `v1` entry.
- The 2.x entry waits for the end of a turn with the `session.execution.succeeded`,
  `session.execution.failed` and `session.execution.interrupted` events. The
  `session.idle` event of the older hosts is still listened to, but OpenCode
  2.4.2 does not publish it any more, and the `experimental.idle` hook of the
  plugin API does not run after an interruption, so it cannot stand in for it.
- The token budget needs the `session.usage.updated` event, which OpenCode 2.x
  sends. The 1.x entry has no token counts, so it has no token budget.
- The state on disk, the fresh session for the restart, the reasoning-loop
  guard and the pruned context need the 2.x API. The 1.x entry keeps the
  levels, the budgets and the restart of the same session, and nothing else:
  its events carry the parts of a message instead of the
  `session.reasoning.delta` stream, so the reasoning guard has nothing to
  read there.
- The pruning needs the repeated output to be in the context as text. A tool
  that returns its output in another shape is not found, and nothing is cut.

## Interference with opencode-compaction-plugin

When [opencode-compaction-plugin](https://github.com/BaconDroid/opencode-compaction-plugin)
runs in the same host, its dedup step used to replace this plugin's marker with
its own `[deduped: ...]` text on repeated calls: measured on a real run, 0 of 9
request bodies kept our marker with compaction enabled, 3 of 10 without it.
Their hook runs after ours (the `plugins` array order decides), and their
`syncPart` writes the deduped output back over ours.

Fixed on their side in `BaconDroid/opencode-compaction-plugin@85c0aee`: dedup
now skips any output that already carries a marker, so the cut text and the
reason for it survive. No configuration is required with that version. On an
older build, either update, or set `dedup.enabled: false` in
`~/.config/opencode/compaction.json`.

The marker is a diagnostic, not a control: losing it never changed what the
model receives, because the repeated output was still cut - it only removed the
explanation of why the text is short. `dedup.protectedTools` remains the
per-tool escape hatch for anyone who wants to exclude a tool entirely.

## Notes

- Level 3 aborts the turn and restarts the session. `opencode run` then exits
  with code 1 (`Error: Session interrupted: user`), even though the restart
  worked and the model answered on the new turn. A script that reads a
  non-zero exit as a failed run reports a false failure.
- The cycle is a suffix of the journal: the same calls with the same results,
  one after the other. A different call in between breaks the suffix, and the
  next identical call is allowed again. That is the design of the period 1 to
  3 rule: a model that does something else in between is not looping.

## Recording and replaying

A session can be recorded as JSONL and replayed offline, without a network and
without OpenCode. The recording is one JSON object per line:

| Line | Meaning |
|---|---|
| `{"type":"user","sessionID":"s1","text":"fix the tests"}` | a user message |
| `{"type":"before","sessionID":"s1","tool":"bash","input":{...}}` | a call that is about to run |
| `{"type":"after","sessionID":"s1","tool":"bash","input":{...},"result":"FAIL","failed":true}` | a call that ran, `failed` marks an error |
| `{"type":"usage","sessionID":"s1","tokens":{"input":10,"output":20,"reasoning":0,"cache":{"read":0,"write":0}}}` | the token counts of a session |

Every line may carry a `ts` in milliseconds. The clock of the replay follows it,
so a recording of a long turn replays the same way every time.

### Record

Drop this file in `~/.config/opencode/plugins/` as `record.ts`, next to the
plugin. OpenCode loads every `.ts` and `.js` file in that folder on its own,
so no entry in `opencode.json` is needed: a name in `plugins` would be read as
a package to install from npm, not as this file.

```ts
import { appendFileSync } from "node:fs"
import type { Plugin } from "@opencode/plugin"

const path = process.env.UNLOOP_RECORD ?? "unloop.jsonl"

const write = (event: unknown) => appendFileSync(path, JSON.stringify(event) + "\n")

const plugin: Plugin.Plugin = {
  id: "record",
  setup: async (ctx) => {
    await ctx.tool.hook("execute.before", async (event) => {
      write({ type: "before", sessionID: event.sessionID, tool: event.tool, input: event.input, ts: Date.now() })
    })
    await ctx.tool.hook("execute.after", async (event) => {
      write({
        type: "after",
        sessionID: event.sessionID,
        tool: event.tool,
        input: event.input,
        result: event.status === "completed" ? event.result : event.error,
        failed: event.status === "error",
        ts: Date.now(),
      })
    })
    await ctx.session.hook("prompt", async (event) => {
      write({ type: "user", sessionID: event.sessionID, text: event.prompt?.text, ts: Date.now() })
    })
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.usage.updated"] })) {
        write({ type: "usage", sessionID: event.data.sessionID, tokens: event.data.tokens, ts: Date.now() })
      }
    })()
  },
}

export default plugin
```

### Replay

```js
// replay.mjs
import { replayFile } from "opencode-unloop-plugin"

for (const step of await replayFile("unloop.jsonl", { maxTurnMinutes: 10 })) {
  if (step.type === "before") console.log(step.verdict)
}
```

```console
$ node replay.mjs
{ kind: 'block', level: 1, message: 'unloop blocked this call: ...' }
```

The replay takes the same options as the plugin, so a recording can be replayed
with tighter budgets than the ones it was recorded with. The recordings under
`test/fixtures/` are the examples: `loop-escalation.jsonl` escalates from level
1 to level 4, and the other three trip a budget.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
```

The shipped declarations import types from `@opencode/plugin` (the 2.x line)
and `@opencode-ai/plugin` (the 1.x line). Both are peer dependencies, so npm
installs them for you. The shipped JavaScript never imports either at runtime -
only the types do. On a package manager that does not auto-install peers,
install the one matching your OpenCode line.

Typechecking this package itself is clean with `skipLibCheck: false`. The
upstream SDK declarations are not: they need `@types/node`, and
`@opencode/plugin` pulls in `@ai-sdk/provider`, which needs
`@types/json-schema`. With `skipLibCheck: true` - the usual default - none of
that appears.

## Credits

Derived from [opencode-loop-guard](https://github.com/amirhakimnejad/opencode-loop-guard)
(MIT), which is the fork base of this project. The original MIT license and its
copyright notice are kept in `LICENSE`.
