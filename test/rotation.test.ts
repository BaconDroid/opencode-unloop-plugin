import assert from "node:assert/strict"
import { test } from "node:test"
import { LoopUnblock, MIN_ROTATION_OCCURRENCES, findRotation } from "../src/loop-unblock.ts"
import { parseState, stateFromValue } from "../src/state.ts"

type Call = { tool: string; input: unknown }

function call(tool: string, input: unknown = {}): Call {
  return { tool, input }
}

const START = 1_700_000_000_000

/** The four diagnostics of a session that keeps re-checking the same files. */
const diagnostics: Call[] = [
  call("bash", { command: "git status" }),
  call("bash", { command: "grep -n foo src/a.rs" }),
  call("bash", { command: "grep -n bar src/b.rs" }),
  call("bash", { command: "git diff --stat" }),
]

const output: Record<string, string> = {
  "git status": "nothing to commit, working tree clean",
  "grep -n foo src/a.rs": "12:foo",
  "grep -n bar src/b.rs": "8:bar",
  "git diff --stat": " 0 files changed",
}

const outputOf = (target: Call) => output[(target.input as { command: string }).command]!

function rotate(unblock: LoopUnblock, rounds: number): void {
  for (let round = 0; round < rounds; round++) {
    for (const target of diagnostics) unblock.after("s1", target, outputOf(target))
  }
}

test("a rotation over more calls than a suffix cycle still counts as a loop", () => {
  const unblock = new LoopUnblock()
  rotate(unblock, MIN_ROTATION_OCCURRENCES)

  const verdict = unblock.before("s1", diagnostics[0]!)
  assert.equal(verdict.kind, "block")
  assert.equal(verdict.kind === "block" ? verdict.level : 0, 1)
  assert.match(verdict.kind === "block" ? verdict.message : "", /making no progress/i)
})

test("the rotation is caught on any of its calls, not just the first", () => {
  for (const target of diagnostics) {
    const unblock = new LoopUnblock()
    rotate(unblock, MIN_ROTATION_OCCURRENCES)
    const verdict = unblock.before("s1", target)
    assert.equal(verdict.kind, "block", target.input as string)
  }
})

test("a rotation is allowed for one round and blocked on the third", () => {
  const unblock = new LoopUnblock()
  rotate(unblock, 1)
  for (const target of diagnostics) assert.equal(unblock.before("s1", target).kind, "allow")

  const later = new LoopUnblock()
  rotate(later, 2)
  const verdict = later.before("s1", diagnostics[0]!)
  assert.equal(verdict.kind, "block")
  assert.equal(verdict.kind === "block" ? verdict.level : 0, 1)
})

test("distinct calls that each ran once are not a rotation", () => {
  const unblock = new LoopUnblock()
  for (const target of diagnostics) unblock.after("s1", target, outputOf(target))
  for (const target of diagnostics) assert.equal(unblock.before("s1", target).kind, "allow")
})

test("a call whose result changes is not a rotation", () => {
  const unblock = new LoopUnblock()
  const bash = call("bash", { command: "npm test" })
  unblock.after("s1", bash, "FAIL: 1 test")
  unblock.after("s1", bash, "FAIL: 2 tests")
  unblock.after("s1", bash, "FAIL: 3 tests")
  assert.equal(unblock.before("s1", bash).kind, "allow")
})

test("a new result after the first run cancels the rotation", () => {
  const unblock = new LoopUnblock()
  const bash = call("bash", { command: "npm test" })
  unblock.after("s1", bash, "FAIL")
  unblock.after("s1", bash, "FAIL")
  unblock.after("s1", call("bash", { command: "make" }), "building")
  unblock.after("s1", bash, "FAIL")
  assert.equal(unblock.before("s1", bash).kind, "allow")
})

test("a rotation escalates like any other loop", () => {
  const unblock = new LoopUnblock()
  rotate(unblock, MIN_ROTATION_OCCURRENCES)
  const levels = [0, 1, 2, 3].map(() => {
    const verdict = unblock.before("s1", diagnostics[1]!)
    return verdict.kind === "block" ? verdict.level : 0
  })
  assert.deepEqual(levels, [1, 2, 3, 4])
})

test("findRotation sees the set of calls the model keeps re-running", () => {
  const unblock = new LoopUnblock()
  rotate(unblock, MIN_ROTATION_OCCURRENCES)
  const state = unblock.state("s1")
  const journal = state.journal.map((entry) => ({
    tool: entry.tool,
    sig: entry.sig,
    result: entry.result,
    label: entry.label,
    summary: entry.summary,
    head: "",
  }))
  const rotation = findRotation(journal, journal[journal.length - 1]!.sig)
  assert.ok(rotation)
  assert.equal(rotation!.entries.length, diagnostics.length)
  assert.equal(rotation!.rotation, true)
  assert.equal(rotation!.entries[0]!.sig, journal[journal.length - 1]!.sig)
})

test("a repeated result no longer counts as progress, so the time budget still runs", () => {
  let clock = START
  const unblock = new LoopUnblock({ maxTurnMinutes: 10, now: () => clock })
  unblock.noteUserMessage("s1", "make the tests pass")

  const first = call("bash", { command: "git status" })
  const second = call("bash", { command: "grep -n foo src/a.rs" })
  unblock.after("s1", first, "clean")
  clock += 2 * 60_000
  unblock.after("s1", second, "12:foo")
  clock += 20 * 60_000
  unblock.after("s1", first, "clean")
  clock += 60_000

  const verdict = unblock.before("s1", call("bash", { command: "git log --oneline" }))
  assert.equal(verdict.kind, "block")
  assert.equal(verdict.kind === "block" ? verdict.budget?.kind : "", "time")
})

test("a new result restarts the time budget", () => {
  let clock = START
  const unblock = new LoopUnblock({ maxTurnMinutes: 10, now: () => clock })
  unblock.noteUserMessage("s1", "make the tests pass")
  const bash = call("bash", { command: "npm test" })

  unblock.after("s1", bash, "FAIL")
  clock += 9 * 60_000
  unblock.after("s1", bash, "PASS")
  clock += 9 * 60_000
  assert.equal(unblock.before("s1", bash).kind, "allow")
})

test("the journal of a rotation survives a process boundary", () => {
  const first = new LoopUnblock()
  rotate(first, MIN_ROTATION_OCCURRENCES)

  const stored = JSON.parse(JSON.stringify(first.state("s1")))
  const parsed = stateFromValue(stored)
  assert.ok(parsed)
  assert.equal(parsed!.journal.length, diagnostics.length * MIN_ROTATION_OCCURRENCES)

  const second = new LoopUnblock()
  second.restore("s1", parsed!)
  const verdict = second.before("s1", diagnostics[2]!)
  assert.equal(verdict.kind, "block")
  assert.equal(verdict.kind === "block" ? verdict.level : 0, 1)
})

test("a state written by an older plugin still loads", () => {
  const legacy = {
    v: 1,
    slate: ["- bash `npm test` > same output (2x)"],
    journal: [{ tool: "bash", label: "bash `npm test`", summary: "same output", sig: "abc" }],
    attempts: { "1:abc": 2 },
    relaunches: 1,
    updatedAt: START,
  }
  const parsed = parseState(JSON.stringify(legacy))
  assert.ok(parsed)
  assert.equal(parsed!.journal[0]!.result, "")

  const unblock = new LoopUnblock()
  unblock.restore("s1", parsed!)
  assert.equal(unblock.state("s1").journal.length, 1)
})

test("outputs that differ only by a duration still form a cycle", () => {
  const unblock = new LoopUnblock()
  const build = call("bash", { command: "cargo build" })
  unblock.after("s1", build, "error[E0308]: mismatch\nFinished `dev` profile in 1.02s")
  unblock.after("s1", build, "error[E0308]: mismatch\nFinished `dev` profile in 1.47s")
  const verdict = unblock.before("s1", build)
  assert.equal(verdict.kind, "block")
  assert.equal(verdict.kind === "block" ? verdict.level : 0, 1)
  assert.match(verdict.kind === "block" ? verdict.message : "", /making no progress/i)
})
