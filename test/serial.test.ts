import assert from "node:assert/strict"
import { test } from "node:test"
import { LoopUnblock } from "../src/loop-unblock.ts"

function engine(now?: () => number) {
  return now ? new LoopUnblock({ now }) : new LoopUnblock()
}

function call(tool: string, input: unknown = {}) {
  return { tool, input }
}

const START = 1_700_000_000_000

function level(verdict: ReturnType<LoopUnblock["before"]>): number {
  return verdict.kind === "block" ? verdict.level : 0
}

function repeated(unblock: LoopUnblock): void {
  const bash = call("bash", { command: "npm test" })
  unblock.after("s1", bash, "FAIL: 2 tests failed")
  unblock.after("s1", bash, "FAIL: 2 tests failed")
  assert.equal(level(unblock.before("s1", bash)), 1)
  assert.equal(level(unblock.before("s1", bash)), 2)
}

test("the same call that is already running counts as a repetition", () => {
  const unblock = engine()
  const bash = call("bash", { command: "npm test" })

  assert.equal(unblock.before("s1", bash, "c1").kind, "allow")

  const duplicate = unblock.before("s1", bash, "c2")
  assert.equal(duplicate.kind, "block")
  assert.equal(level(duplicate), 1)
  assert.match(duplicate.kind === "block" ? duplicate.message : "", /already running/)

  const again = unblock.before("s1", bash, "c3")
  assert.equal(again.kind, "block")
  assert.equal(level(again), 2)
})

test("a duplicate of a call that is running is blocked even without serial mode", () => {
  const unblock = engine()
  const bash = call("bash", { command: "npm test" })
  const other = call("read", { filePath: "a.ts" })

  assert.equal(unblock.before("s1", bash, "c1").kind, "allow")
  assert.equal(unblock.before("s1", other, "c2").kind, "allow")
  assert.equal(unblock.before("s1", bash, "c3").kind, "block")
})

test("serial mode starts at the second repetition, not at the first", () => {
  const unblock = engine()
  const bash = call("bash", { command: "npm test" })
  const read = call("read", { filePath: "a.ts" })
  const other = call("read", { filePath: "b.ts" })

  unblock.after("s1", bash, "FAIL: 2 tests failed")
  unblock.after("s1", bash, "FAIL: 2 tests failed")

  assert.equal(level(unblock.before("s1", bash)), 1)

  assert.equal(unblock.before("s1", read, "c1").kind, "allow")
  assert.equal(unblock.before("s1", other, "c2").kind, "allow")

  assert.equal(level(unblock.before("s1", bash)), 2)

  const refused = unblock.before("s1", call("read", { filePath: "c.ts" }), "c3")
  assert.equal(refused.kind, "serial")
  assert.match(refused.kind === "serial" ? refused.message : "", /serial mode/)
  assert.match(refused.kind === "serial" ? refused.message : "", /ONE tool call at a time/)
  assert.match(refused.kind === "serial" ? refused.message : "", /wait for its result/)
})

test("a serial refusal is not a repetition", () => {
  const unblock = engine()

  repeated(unblock)
  assert.equal(unblock.before("s1", call("read", { filePath: "a.ts" }), "c1").kind, "allow")

  const strikes = unblock.state("s1").attempts
  const refused = unblock.before("s1", call("read", { filePath: "b.ts" }), "c2")
  assert.equal(refused.kind, "serial")
  assert.deepEqual(unblock.state("s1").attempts, strikes)
})

test("a file edit ends serial mode", () => {
  const unblock = engine()

  repeated(unblock)
  assert.equal(unblock.before("s1", call("read", { filePath: "a.ts" }), "c1").kind, "allow")

  unblock.after("s1", call("edit", { filePath: "a.ts", oldString: "x", newString: "y" }), "ok", "completed", "c1")

  assert.equal(unblock.before("s1", call("read", { filePath: "b.ts" }), "c2").kind, "allow")
  assert.equal(unblock.before("s1", call("read", { filePath: "c.ts" }), "c3").kind, "allow")
})

test("a new user message ends serial mode", () => {
  const unblock = engine()

  repeated(unblock)
  assert.equal(unblock.before("s1", call("read", { filePath: "a.ts" }), "c1").kind, "allow")

  unblock.noteUserMessage("s1", "the next task")

  assert.equal(unblock.before("s1", call("read", { filePath: "b.ts" }), "c2").kind, "allow")
  assert.equal(unblock.before("s1", call("read", { filePath: "c.ts" }), "c3").kind, "allow")
})

test("a call left behind by an aborted turn is cleared when the session goes idle", () => {
  const unblock = engine()
  const bash = call("bash", { command: "npm test" })

  assert.equal(unblock.before("s1", bash, "c1").kind, "allow")
  assert.equal(unblock.before("s1", bash, "c2").kind, "block")

  unblock.noteIdle("s1")

  assert.equal(unblock.before("s1", bash, "c3").kind, "allow")
})

test("a new user message clears the calls left behind by an aborted turn", () => {
  const unblock = engine()
  const bash = call("bash", { command: "npm test" })

  assert.equal(unblock.before("s1", bash, "c1").kind, "allow")
  assert.equal(unblock.before("s1", bash, "c2").kind, "block")

  unblock.noteUserMessage("s1", "the next task")

  assert.equal(unblock.before("s1", bash, "c3").kind, "allow")
})

test("a running call that is older than ten minutes is forgotten", () => {
  let clock = START
  const unblock = engine(() => clock)
  const bash = call("bash", { command: "npm test" })

  assert.equal(unblock.before("s1", bash, "c1").kind, "allow")

  clock += 11 * 60_000

  assert.equal(unblock.before("s1", bash, "c2").kind, "allow")
})

test("the second repetition tells the model to write the steps down", () => {
  const unblock = engine()
  const bash = call("bash", { command: "npm test" })

  unblock.after("s1", bash, "FAIL: 2 tests failed")
  unblock.after("s1", bash, "FAIL: 2 tests failed")
  unblock.before("s1", bash)

  const second = unblock.before("s1", bash)
  assert.equal(level(second), 2)
  const message = second.kind === "block" ? second.message : ""
  assert.match(message, /todowrite/)
  assert.match(message, /one tool call at a time/)
  assert.match(message, /change the input or use another tool/)
  assert.match(message, /what you need from the user/)
})

test("the restart prompt tells the model to write the steps down", () => {
  const unblock = engine()
  const bash = call("bash", { command: "npm test" })

  unblock.noteUserMessage("s1", "make the test suite green")
  unblock.after("s1", bash, "FAIL: 2 tests failed")
  unblock.after("s1", bash, "FAIL: 2 tests failed")
  unblock.before("s1", bash)
  unblock.before("s1", bash)
  unblock.before("s1", bash)

  const relaunch = unblock.takeRelaunch("s1")
  assert.ok(relaunch)
  assert.match(relaunch.text, /todowrite/)
  assert.match(relaunch.text, /one tool call at a time/)
  assert.match(relaunch.text, /step 1/)
  assert.match(relaunch.text, /Goal: make the test suite green/)
})
