import assert from "node:assert/strict"
import { test } from "node:test"
import { LoopUnblock } from "../src/loop-unblock.ts"

function call(tool: string, input: unknown = {}) {
  return { tool, input }
}

const START = 1_700_000_000_000

test("the time budget stops a turn that produces no new results for its minutes", () => {
  let clock = START
  const unblock = new LoopUnblock({ maxTurnMinutes: 5, now: () => clock })
  const bash = call("bash", { command: "npm test" })

  unblock.noteUserMessage("s1", "fix the failing test")
  clock += 4 * 60_000
  assert.equal(unblock.before("s1", bash).kind, "allow")

  clock += 2 * 60_000
  const verdict = unblock.before("s1", bash)
  assert.equal(verdict.kind, "block")
  assert.equal(verdict.kind === "block" ? verdict.level : 0, 2)
  assert.equal(verdict.kind === "block" ? verdict.budget?.kind : "", "time")
  assert.match(verdict.kind === "block" ? verdict.message : "", /no new results for 6 minutes/)
  assert.match(verdict.kind === "block" ? verdict.message : "", /todowrite/)
})

test("the time budget starts over after the intervention", () => {
  let clock = START
  const unblock = new LoopUnblock({ maxTurnMinutes: 5, now: () => clock })
  const bash = call("bash", { command: "npm test" })

  unblock.noteUserMessage("s1", "fix the failing test")
  clock += 6 * 60_000
  assert.equal(unblock.before("s1", bash).kind, "block")

  clock += 2 * 60_000
  assert.equal(unblock.before("s1", bash).kind, "allow")

  clock += 4 * 60_000
  assert.equal(unblock.before("s1", bash).kind, "block")
})

test("a new user message gives the time budget back", () => {
  let clock = START
  const unblock = new LoopUnblock({ maxTurnMinutes: 5, now: () => clock })
  const bash = call("bash", { command: "npm test" })

  unblock.noteUserMessage("s1", "first task")
  clock += 6 * 60_000
  assert.equal(unblock.before("s1", bash).kind, "block")

  unblock.noteUserMessage("s1", "second task")
  assert.equal(unblock.before("s1", bash).kind, "allow")
})

test("a turn that keeps producing new results never hits the time budget", () => {
  let clock = START
  const unblock = new LoopUnblock({ maxTurnMinutes: 30, now: () => clock })
  unblock.noteUserMessage("s1", "watch the deploy")

  for (let step = 0; step < 40; step++) {
    const status = call("bash", { command: `kubectl get pod app-${step}` })
    clock += 60_000
    assert.equal(unblock.before("s1", status).kind, "allow")
    unblock.after("s1", status, `pod app-${step} is Running`)
  }

  assert.equal(clock - START, 40 * 60_000)
})

test("the time budget stops a turn whose results stop changing", () => {
  let clock = START
  const unblock = new LoopUnblock({ maxTurnMinutes: 30, now: () => clock })
  unblock.noteUserMessage("s1", "watch the deploy")

  const status = call("bash", { command: "kubectl get pods" })
  clock += 60_000
  assert.equal(unblock.before("s1", status).kind, "allow")
  unblock.after("s1", status, "app Running")

  const logs = call("bash", { command: "kubectl logs app" })
  clock += 14 * 60_000
  assert.equal(unblock.before("s1", logs).kind, "allow")
  unblock.after("s1", logs, "app Running")

  clock += 16 * 60_000
  const verdict = unblock.before("s1", call("bash", { command: "kubectl describe pod app" }))
  assert.equal(verdict.kind, "block")
  assert.equal(verdict.kind === "block" ? verdict.level : 0, 2)
  assert.equal(verdict.kind === "block" ? verdict.budget?.kind : "", "time")
  assert.equal(verdict.kind === "block" ? verdict.budget?.observed : 0, 30)
  assert.match(verdict.kind === "block" ? verdict.message : "", /no new results for 30 minutes/)
})

test("a file edit starts the clock of the time budget over", () => {
  let clock = START
  const unblock = new LoopUnblock({ maxTurnMinutes: 30, now: () => clock })
  unblock.noteUserMessage("s1", "watch the deploy")

  const status = call("bash", { command: "kubectl get pods" })
  clock += 60_000
  assert.equal(unblock.before("s1", status).kind, "allow")
  unblock.after("s1", status, "app Running")

  clock += 40 * 60_000
  unblock.after("s1", call("edit", { filePath: "notes.md" }), "edited 1 file")

  clock += 20 * 60_000
  assert.equal(unblock.before("s1", call("bash", { command: "kubectl logs app" })).kind, "allow")
})

test("a turn of zero minutes turns the time budget off", () => {
  let clock = START
  const unblock = new LoopUnblock({ maxTurnMinutes: 0, now: () => clock })
  unblock.noteUserMessage("s1", "watch the deploy")

  const status = call("bash", { command: "kubectl get pods" })
  unblock.after("s1", status, "app Running")

  clock += 120 * 60_000
  assert.equal(unblock.before("s1", call("bash", { command: "kubectl logs app" })).kind, "allow")
})

test("the failure budget stops a turn after the allowed failures", () => {
  const unblock = new LoopUnblock({ maxConsecutiveFailures: 3 })
  const test = call("bash", { command: "npm test" })
  const build = call("bash", { command: "npm run build" })
  const lint = call("bash", { command: "npm run lint" })
  const format = call("bash", { command: "npm run format" })

  unblock.after("s1", test, "FAIL: 2 tests failed", "error")
  unblock.after("s1", build, "FAIL: cannot find module", "error")
  assert.equal(unblock.before("s1", lint).kind, "allow")

  unblock.after("s1", lint, "FAIL: 3 problems", "error")
  const verdict = unblock.before("s1", format)
  assert.equal(verdict.kind, "block")
  assert.equal(verdict.kind === "block" ? verdict.level : 0, 2)
  assert.equal(verdict.kind === "block" ? verdict.budget?.kind : "", "failures")
  assert.match(verdict.kind === "block" ? verdict.message : "", /3 failed tool results in a row/)
  assert.match(verdict.kind === "block" ? verdict.message : "", /Already tried:/)
  assert.match(verdict.kind === "block" ? verdict.message : "", /npm test/)
  assert.match(verdict.kind === "block" ? verdict.message : "", /todowrite/)
})

test("a successful call ends the streak of failures", () => {
  const unblock = new LoopUnblock({ maxConsecutiveFailures: 2 })
  const test = call("bash", { command: "npm test" })
  const build = call("bash", { command: "npm run build" })
  const lint = call("bash", { command: "npm run lint" })

  unblock.after("s1", test, "FAIL", "error")
  unblock.after("s1", build, "ok", "completed")
  assert.equal(unblock.before("s1", lint).kind, "allow")

  unblock.after("s1", lint, "FAIL", "error")
  assert.equal(unblock.before("s1", call("bash", { command: "npm run docs" })).kind, "allow")

  unblock.after("s1", call("bash", { command: "npm run docs" }), "FAIL", "error")
  assert.equal(unblock.before("s1", call("bash", { command: "npm run bench" })).kind, "block")
})

test("the slate of failures keeps the 50 most recent", () => {
  const unblock = new LoopUnblock({ maxConsecutiveFailures: 60 })
  for (let step = 1; step <= 60; step++) {
    unblock.after("s1", call("bash", { command: `step ${step}` }), `FAIL ${step}`, "error")
  }

  const verdict = unblock.before("s1", call("bash", { command: "step 61" }))
  assert.equal(verdict.kind, "block")
  const slate = verdict.kind === "block" ? verdict.slate : []
  assert.equal(slate.length, 50)
  assert.match(slate[0] ?? "", /step 11/)
  assert.match(slate[49] ?? "", /step 60/)
})

test("a budget spends the restart budget that the loop levels spend", () => {
  const unblock = new LoopUnblock({ maxConsecutiveFailures: 1 })
  const one = call("bash", { command: "npm test" })
  const two = call("bash", { command: "npm run build" })
  const three = call("bash", { command: "npm run lint" })
  const four = call("bash", { command: "npm run format" })

  unblock.after("s1", one, "FAIL", "error")
  const first = unblock.before("s1", two)
  assert.equal(first.kind === "block" ? first.level : 0, 2)
  assert.equal(unblock.relaunchCount("s1"), 1)

  unblock.after("s1", two, "FAIL", "error")
  const second = unblock.before("s1", three)
  assert.equal(second.kind === "block" ? second.level : 0, 2)
  assert.equal(unblock.relaunchCount("s1"), 2)

  unblock.after("s1", three, "FAIL", "error")
  const third = unblock.before("s1", four)
  assert.equal(third.kind === "block" ? third.level : 0, 4)
  assert.match(third.kind === "block" ? third.message : "", /what you need from the user/i)
  assert.equal(unblock.relaunchCount("s1"), 2)
})

test("the token budget stops a turn that spends over its tokens", () => {
  const unblock = new LoopUnblock({ maxTokensPerTurn: 1000 })
  unblock.noteUserMessage("s1", "summarize the repository")
  unblock.noteUsage("s1", { input: 600, output: 200, reasoning: 0, cache: { read: 0, write: 0 } })

  assert.equal(unblock.before("s1", call("read", { filePath: "a.ts" })).kind, "allow")

  unblock.noteUsage("s1", { input: 900, output: 400, reasoning: 0, cache: { read: 0, write: 0 } })
  const verdict = unblock.before("s1", call("read", { filePath: "b.ts" }))
  assert.equal(verdict.kind, "block")
  assert.equal(verdict.kind === "block" ? verdict.level : 0, 2)
  assert.equal(verdict.kind === "block" ? verdict.budget?.kind : "", "tokens")
  assert.match(verdict.kind === "block" ? verdict.message : "", /used 1300 tokens/)
})

test("a new user message gives the token budget back", () => {
  const unblock = new LoopUnblock({ maxTokensPerTurn: 1000 })
  const usage = { input: 900, output: 400, reasoning: 0, cache: { read: 0, write: 0 } }

  unblock.noteUserMessage("s1", "first task")
  unblock.noteUsage("s1", usage)
  assert.equal(unblock.before("s1", call("read", { filePath: "a.ts" })).kind, "block")

  unblock.noteUserMessage("s1", "second task")
  assert.equal(unblock.before("s1", call("read", { filePath: "a.ts" })).kind, "allow")
})

test("the time budget is 30 minutes by default", () => {
  let clock = START
  const unblock = new LoopUnblock({ now: () => clock })
  const bash = call("bash", { command: "npm test" })

  unblock.noteUserMessage("s1", "fix the failing test")
  clock += 29 * 60_000
  assert.equal(unblock.before("s1", bash).kind, "allow")

  clock += 2 * 60_000
  assert.equal(unblock.before("s1", bash).kind, "block")
})

test("the failure budget allows 10 failures by default", () => {
  const unblock = new LoopUnblock()
  const commands = [
    "npm test",
    "npm run build",
    "npm run lint",
    "npm run format",
    "npm run check",
    "npm run docs",
    "npm run bench",
    "npm run e2e",
    "npm run audit",
  ]
  for (const command of commands) unblock.after("s1", call("bash", { command }), "FAIL", "error")
  assert.equal(unblock.before("s1", call("bash", { command: "npm run release" })).kind, "allow")

  unblock.after("s1", call("bash", { command: "npm run release" }), "FAIL", "error")
  assert.equal(unblock.before("s1", call("bash", { command: "npm run deploy" })).kind, "block")
})

test("the token budget is off by default", () => {
  const unblock = new LoopUnblock()
  unblock.noteUsage("s1", { input: 10_000_000, output: 5_000_000, reasoning: 0, cache: { read: 0, write: 0 } })
  assert.equal(unblock.before("s1", call("read", { filePath: "a.ts" })).kind, "allow")
})

test("a budget of zero turns the budget off", () => {
  const unblock = new LoopUnblock({
    maxTurnMinutes: 0,
    maxConsecutiveFailures: 0,
    maxTokensPerTurn: 0,
    now: () => 0,
  })
  unblock.after("s1", call("bash", { command: "npm test" }), "FAIL", "error")
  unblock.noteUsage("s1", { input: 10_000_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })
  assert.equal(unblock.before("s1", call("bash", { command: "npm test" })).kind, "allow")
})

test("the budgets never block a command that waits", () => {
  let clock = START
  const unblock = new LoopUnblock({ maxTurnMinutes: 1, maxConsecutiveFailures: 1, now: () => clock })
  const sleep = call("bash", { command: "sleep 5" })

  unblock.after("s1", sleep, "FAIL", "error")
  clock += 10 * 60_000
  assert.equal(unblock.before("s1", sleep).kind, "allow")
})

test("a result that differs only by timings is not new progress", () => {
  let clock = START
  const unblock = new LoopUnblock({ maxTurnMinutes: 10, now: () => clock })
  unblock.noteUserMessage("s1", "rebuild until green")

  unblock.after("s1", call("bash", { command: "cargo build --bin a" }), "error[E0308]: mismatch\nFinished `dev` profile in 1.02s")
  clock += 9 * 60_000
  unblock.after("s1", call("bash", { command: "cargo build --bin b" }), "error[E0308]: mismatch\nFinished `dev` profile in 1.47s")
  clock += 9 * 60_000
  const verdict = unblock.before("s1", call("bash", { command: "cargo build --bin c" }))
  assert.equal(verdict.kind, "block")
  assert.equal(verdict.kind === "block" ? verdict.budget?.kind : "", "time")
})

test("a result whose content changes still counts as progress", () => {
  let clock = START
  const unblock = new LoopUnblock({ maxTurnMinutes: 10, now: () => clock })
  unblock.noteUserMessage("s1", "rebuild until green")
  const build = call("bash", { command: "cargo build" })

  unblock.after("s1", build, "error[E0308]: mismatch\nFinished `dev` profile in 1.02s")
  clock += 9 * 60_000
  unblock.after("s1", build, "error[E0432]: unresolved import\nFinished `dev` profile in 1.47s")
  clock += 9 * 60_000
  assert.equal(unblock.before("s1", build).kind, "allow")
})
