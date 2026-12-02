import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { ReplayError, replay } from "../src/replay.ts"
import type { Verdict } from "../src/loop-unblock.ts"

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
}

function verdicts(steps: ReturnType<typeof replay>): Verdict[] {
  return steps.filter((step) => step.type === "before").map((step) => step.verdict)
}

function levels(steps: ReturnType<typeof replay>): number[] {
  return verdicts(steps).map((verdict) => (verdict.kind === "block" ? verdict.level : 0))
}

function message(verdict: Verdict | undefined): string {
  return verdict?.kind === "block" ? verdict.message : ""
}

test("the recorded loop escalates from level 1 to level 4 in replay", () => {
  const steps = replay(fixture("loop-escalation.jsonl"))
  assert.deepEqual(levels(steps), [1, 2, 3, 4])

  const all = verdicts(steps)
  assert.match(message(all[0]), /use the result you already have/i)
  assert.match(message(all[1]), /use a different tool/)
  assert.match(message(all[2]), /stopped this turn/)
  assert.match(message(all[3]), /what you need from the user/i)
  assert.match(message(all[3]), /npm test/)
})

test("the recorded loop restarts the session at the third attempt", () => {
  const all = verdicts(replay(fixture("loop-escalation.jsonl")))
  assert.equal(all[2]?.kind === "block" ? all[2].level : 0, 3)
})

test("the recorded failures stop the turn at the failure budget", () => {
  const steps = replay(fixture("failure-budget.jsonl"), { maxConsecutiveFailures: 3 })
  assert.deepEqual(levels(steps), [0, 0, 0, 2])

  const last = verdicts(steps).at(-1)
  assert.equal(last?.kind === "block" ? last.budget?.kind : "", "failures")
  assert.match(message(last), /3 failed tool results in a row/)
  assert.match(message(last), /npm run build/)
})

test("the recorded tokens stop the turn at the token budget", () => {
  const steps = replay(fixture("token-budget.jsonl"), { maxTokensPerTurn: 2000 })
  assert.deepEqual(levels(steps), [0, 2])

  const last = verdicts(steps).at(-1)
  assert.equal(last?.kind === "block" ? last.budget?.kind : "", "tokens")
  assert.match(message(last), /used 3000 tokens/)
})

test("the recorded clock stops the turn at the time budget", () => {
  const steps = replay(fixture("time-budget.jsonl"), { maxTurnMinutes: 10 })
  assert.deepEqual(levels(steps), [0, 2])

  const last = verdicts(steps).at(-1)
  assert.equal(last?.kind === "block" ? last.budget?.kind : "", "time")
  assert.match(message(last), /running for 10 minutes/)
})

test("a broken recording names the line", () => {
  assert.throws(
    () => replay('{"type":"user","sessionID":"s1"}\nnot json\n'),
    (error: unknown) => error instanceof ReplayError && error.line === 2,
  )
})

test("an unknown event type names the line", () => {
  assert.throws(
    () => replay('{"type":"nope"}\n'),
    (error: unknown) => error instanceof ReplayError && error.line === 1,
  )
})
