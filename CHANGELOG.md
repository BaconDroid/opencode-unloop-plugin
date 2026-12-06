# Changelog

## Unreleased

- Normalizes timings and clock stamps out of a result's text before hashing it: two runs of the same call that differ only by a duration (`1.02s` vs `1.47s`), a `Finished ... profile in ...` line, or an ISO timestamp now count as the same result. Cycles close on a rebuild that only reprints a wall time, and the time budget no longer restarts on that "new" output. Counts, exit codes and line numbers are kept; the prune fingerprint still uses the original text the context holds.
- Aborts a subagent's turn after `CHILD_BLOCK_LIMIT` (6) blocked calls in one turn, across every cycle, not only at the fourth repetition of one cycle. A child that keeps changing its calls never reached the per-cycle L4 and could run for hours; the ceiling asks for the same report and stops the turn. A new user message or a file edit gives the budget back. Orchestrator levels are unchanged.

## 0.4.0 (2026-12-04)

- Splits the entry into what changes together: `index.ts` keeps the hooks and the event stream, `restart.ts` takes the restart of a turn, `persist.ts` the state of a session and `context.ts` what the plugin reads from the host context. `index.ts` goes from 505 lines to 218 and the detection core is untouched. Nothing changes at runtime: the package still exports the same names, `RESTART_WAIT_TIMEOUT_MS` moved module but is still exported from the entry.
- Removes the OpenCode 1.x entry: `src/v1.ts`, its `./v1` export, its tests and the `@opencode-ai/plugin` peer dependency are gone. Only OpenCode 2.x is supported, and two engine methods that existed for the 1.x adapter (`noteFailure`, `noteSuccess`) went with it. A host on OpenCode 1.x no longer loads the plugin; nothing else changes for 2.x.

## 0.3.0 (2026-12-04)

- Catches a rotation, not only a cycle: a call that has already run three times in the journal with the same result, in a session whose results since its first run are all results it already had, is a loop. A model that re-reads four files in a changing order never repeats a suffix of three calls, so the period-1-to-3 rule never matched it, and a real session spent twenty minutes rotating over eleven commands without one intervention. The rotation keeps the same four levels and the same slates.
- Counts a result as progress once, not every time it differs from the previous one: re-reading output the journal already holds no longer restarts the `maxTurnMinutes` clock, so a rotation now reaches the time budget even when no single call repeats back to back. The clock still starts over on a genuinely new result, a file edit or a new user message.
- Keeps the journal across processes and reloads: the state of a session is written to `.unloop/<sessionID>.json` once a call has already run with the same result - the point where a loop can start - at most once every fifteen seconds, and immediately on a block. A session that keeps producing new output writes nothing, and a loop costs about eleven writes over five minutes and 3 KB on disk. The journal used to live in memory only, so a plugin rebuild or a second host process serving the same session started from an empty journal and detected nothing. The write goes through a temporary file and a rename, the file keeps the last 30 calls, and the stored journal carries the result hash; a file written by an earlier version still loads.
- Records the reproducing case in the tests: a four-call rotation, its escalation, a rotation cancelled by one new result, the time budget over repeated results, and the journal surviving a restore from the stored state.

## 0.2.0 (2026-12-02)

- A session whose `session.get` reports a parent runs as a subagent: at the third repetition it gets a report to its caller (what it already tried, what is blocking it, what it needs) instead of a restart, and from the fourth repetition on the turn is aborted. A subagent never spends the restart budget and is never prompted or restarted by the plugin, so its final message is what reaches the orchestrator. The parent is looked up once per session; a lookup that fails counts as an orchestrator. Orchestrator sessions keep their levels and their restarts.
- Renames the user-visible brand to `unloop`: the plugin id, the relaunch and prune markers, the state directory `.unloop/`, the env var `UNLOOP_RECORD` and the messages the model reads. The package name `opencode-unloop-plugin` was already renamed.
- Waits for the end of a turn with the events of OpenCode 2.x that really fire: `session.execution.succeeded`, `session.execution.failed` and `session.execution.interrupted`. The `session.idle` event is not published by OpenCode 2.4.2 any more, so the calls that a cut off turn left behind were never forgotten on 2.x. The `experimental.idle` hook of the plugin API does not run after an interruption, so it cannot stand in for the event.
- Forgets the calls that a cut off turn left behind when the restart happens: a restart is not a user message, so the calls of the turn that was aborted survived it and refused the first call of the new turn. The loop counters and the serial mode keep their meaning: the serial mode still ends with the first file edit or with the next user message.

- Adds serial mode: from the second repetition on, a session runs one tool call at a time. A call that starts next to a call that is still running is refused with a short error that asks the model to wait for its result, and that refusal does not count as a repetition. Serial mode ends with the first file edit or with the next user message.
- Counts a call that is still running as a repetition: the same call with the same arguments, started while an identical one runs, walks the levels up like any other loop. The running calls are remembered per session; the ones a cut off turn left behind are forgotten when the turn ends, with the next user message, and after ten minutes.
- Restores the `todowrite` prescription of level 2 and of the restart prompt: the model writes 3-5 small steps, does them one at a time and checks the result of every step before the next one, then changes the input or uses another tool.
- Keeps the slate of the last loop in a compaction, so the model reads what was already tried after the history of the session was summarized.
- Fixes the hash of a result: the timings and the timestamps of a result are
  left out, so two runs of the same call with the same output are the same
  result and a straight repetition is detected from the third call on.
- Renames the package to `opencode-unloop-plugin`.
- Proved against a real host, not only unit-tested: the goal survives a plugin
  reload (mid-turn reload at 15:04:11, relaunch at 15:04:36 carried the real
  prompt text, placeholder count 0), the pruning holds for the second request
  of a loop too (marker in both the level-3 and the relaunched request), and a
  new user message turns serial mode off (prompt 1 refused a parallel pair,
  prompt 2 ran both calls). Evidence in `e2e/REPORT-evidence-gaps.md`.
- Documents a conflict with `opencode-compaction-plugin`: when both run, its
  dedup replaces our marker with `[deduped: ...]` on repeated calls - 0 of 9
  request bodies kept our marker with compaction, 3 of 10 without. The fix
  belongs on their side (`dedup.protectedTools`, or a guard around the marker
  of another plugin) because the last plugin in the chain writes last and we
  run first.
- Documents three budgets: `maxTurnMinutes` (30), `maxConsecutiveFailures` (10) and `maxTokensPerTurn` (off). A budget stops the call like level 2 does and spends one unit of the restart budget that the loop levels spend.
- Reads the token counts of a session from the `session.usage.updated` event of OpenCode 2.x, and the failures of a call from the `execute.after` status of 2.x and the `message.part.updated` event of 1.x.
- Adds a JSONL replay harness that feeds recorded events through the core offline, and the recordings under `test/fixtures/`.
- Names the call that repeats in the message of level 1 and says that the turn makes no progress.
- Writes the state of a session to `<project>/.unloop/<sessionID>.json` when a loop reaches level 3, and reads it back when the memory of the plugin is gone, so a restart that was pending survives a restart of OpenCode. The state falls back to the plugin storage under `relaunch/<sessionID>` when the project directory is not known.
- Adds `freshContextRelaunch` (off): the level-3 restart starts a new session and prompts it with the goal and the slate of the state file, instead of restarting the same session.
- Detects a reasoning loop from the `session.reasoning.delta` events: the reasoning of one assistant message is cut into chunks, and three chunk pairs in a row that are 60% alike steer the model with a `session.synthetic` message. A turn may steer twice, the steers are five seconds apart, and every steer spends one unit of the restart budget, so a model that keeps looping runs into the level 3 and level 4 of the tool loop.
- Adds `pruneEnabled` (off): the repeated output of a loop that reached level 3 is marked and cut out of the context of the next model request, with a short marker where it was.
- The 1.x entry keeps the levels, the budgets and the restart of the same session. The state on disk, the fresh session, the reasoning-loop guard and the pruned context need the 2.x API.

## 0.1.0 (2026-12-02)

- Detects a repeated tool call as a cycle of period 1 to 3 that already ran with identical results.
- Escalates the repetition: level 1 shortens the step, level 2 adds a slate of what was tried, level 3 aborts the turn and restarts it at `session.idle`, level 4 stops without a restart.
- Restarts a session at most twice per user message.
- Never blocks a call whose result changed, the commands `sleep`, `watch` and `tail -f`, or anything after a file edit.
