# Changelog

## Unreleased

- Fixes the hash of a result: the timings and the timestamps of a result are
  left out, so two runs of the same call with the same output are the same
  result and a straight repetition is detected from the third call on.
- Renames the package to `opencode-unloop-plugin`.
- Adds three budgets: `maxTurnMinutes` (30), `maxConsecutiveFailures` (10) and `maxTokensPerTurn` (off). A budget stops the call like level 2 does and spends one unit of the restart budget that the loop levels spend.
- Reads the token counts of a session from the `session.usage.updated` event of OpenCode 2.x, and the failures of a call from the `execute.after` status of 2.x and the `message.part.updated` event of 1.x.
- Adds a JSONL replay harness that feeds recorded events through the core offline, and the recordings under `test/fixtures/`.
- Names the call that repeats in the message of level 1 and says that the turn makes no progress. Level 2 offers three ways out of the loop (another tool, other arguments, a question to the user) instead of a `todowrite` prescription: the tool was never verified to exist in the agents this plugin runs on.
- Writes the state of a session to `<project>/.loop-unblock/<sessionID>.json` when a loop reaches level 3, and reads it back when the memory of the plugin is gone, so a restart that was pending survives a restart of OpenCode. The state falls back to the plugin storage under `relaunch/<sessionID>` when the project directory is not known.
- Adds `freshContextRelaunch` (off): the level-3 restart starts a new session and prompts it with the goal and the slate of the state file, instead of restarting the same session.
- Detects a reasoning loop from the `session.reasoning.delta` events: the reasoning of one assistant message is cut into chunks, and three chunk pairs in a row that are 60% alike steer the model with a `session.synthetic` message. A turn may steer twice, the steers are five seconds apart, and every steer spends one unit of the restart budget, so a model that keeps looping runs into the level 3 and level 4 of the tool loop.
- Adds `pruneEnabled` (off): the repeated output of a loop that reached level 3 is marked and cut out of the context of the next model request, with a short marker where it was.
- The 1.x entry keeps the levels, the budgets and the restart of the same session. The state on disk, the fresh session, the reasoning-loop guard and the pruned context need the 2.x API.

## 0.1.0 (2026-12-02)

- Detects a repeated tool call as a cycle of period 1 to 3 that already ran with identical results.
- Escalates the repetition: level 1 shortens the step, level 2 adds a slate of what was tried, level 3 aborts the turn and restarts it at `session.idle`, level 4 stops without a restart.
- Restarts a session at most twice per user message.
- Never blocks a call whose result changed, the commands `sleep`, `watch` and `tail -f`, or anything after a file edit.
