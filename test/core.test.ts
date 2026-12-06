import assert from "node:assert/strict"
import { test } from "node:test"
import { LoopUnblock, RELAUNCH_MARKER, resultText, CHILD_BLOCK_LIMIT } from "../src/loop-unblock.ts"

function engine() {
  return new LoopUnblock()
}

function call(tool: string, input: unknown = {}) {
  return { tool, input }
}

test("a repeated call is blocked, then escalated from level 1 to level 4", () => {
  const unblock = engine()
  const bash = call("bash", { command: "npm test" })

  unblock.after("s1", bash, "FAIL: 2 tests failed")
  unblock.after("s1", bash, "FAIL: 2 tests failed")

  const first = unblock.before("s1", bash)
  assert.equal(first.kind, "block")
  assert.equal(first.kind === "block" ? first.level : 0, 1)
  assert.match(first.kind === "block" ? first.message : "", /use the result you already have/i)

  const second = unblock.before("s1", bash)
  assert.equal(second.kind === "block" ? second.level : 0, 2)
  assert.match(second.kind === "block" ? second.message : "", /todowrite/)
  assert.match(second.kind === "block" ? second.message : "", /one tool call at a time/)
  assert.match(second.kind === "block" ? second.message : "", /Already tried:/)

  const third = unblock.before("s1", bash)
  assert.equal(third.kind === "block" ? third.level : 0, 3)
  assert.match(third.kind === "block" ? third.message : "", /stopped this turn/)

  const fourth = unblock.before("s1", bash)
  assert.equal(fourth.kind === "block" ? fourth.level : 0, 4)
  assert.match(fourth.kind === "block" ? fourth.message : "", /what you need from the user/i)
})

test("a call whose result changes is not a loop", () => {
  const unblock = engine()
  const bash = call("bash", { command: "cat log.txt" })

  for (let i = 0; i < 8; i++) {
    unblock.after("s1", bash, "line " + i)
    assert.equal(unblock.before("s1", bash).kind, "allow")
  }
})

test("a call blocked while it runs continues its ladder once the journal shows the cycle", () => {
  const unblock = engine()
  const bash = call("bash", { command: "npm test" })

  assert.equal(unblock.before("s1", bash, "c1").kind, "allow")
  const first = unblock.before("s1", bash)
  assert.equal(first.kind === "block" ? first.level : 0, 1)
  assert.match(first.kind === "block" ? first.message : "", /already running/)

  unblock.after("s1", bash, "same output")
  const second = unblock.before("s1", bash)
  assert.equal(second.kind === "block" ? second.level : 0, 2)

  unblock.noteIdle("s1")
  unblock.after("s1", bash, "same output")
  const third = unblock.before("s1", bash)
  assert.equal(third.kind === "block" ? third.attempt : 0, 3)
  assert.equal(third.kind === "block" ? third.level : 0, 3)
  assert.deepEqual(
    Object.keys(unblock.state("s1").attempts).filter((key) => key.startsWith("running:")),
    [],
  )
})

test("a cycle keeps its ladder when the same call is also seen as running", () => {
  const unblock = engine()
  const bash = call("bash", { command: "npm test" })

  assert.equal(unblock.before("s1", bash, "c1").kind, "allow")
  unblock.after("s1", bash, "same output")
  unblock.after("s1", bash, "same output")

  const first = unblock.before("s1", bash)
  assert.equal(first.kind === "block" ? first.attempt : 0, 1)
  const second = unblock.before("s1", bash)
  assert.equal(second.kind === "block" ? second.attempt : 0, 2)
  assert.equal(second.kind === "block" ? second.level : 0, 2)
  assert.deepEqual(
    Object.keys(unblock.state("s1").attempts).filter((key) => key.startsWith("running:")),
    [],
  )
})

test("the move to the cycle key never lowers a higher counter", () => {
  const unblock = engine()
  const bash = call("bash", { command: "npm test" })

  unblock.noteChild("kid")
  assert.equal(unblock.before("kid", bash, "c1").kind, "allow")
  unblock.after("kid", bash, "same output")
  const running = unblock.before("kid", bash)
  assert.equal(running.kind === "block" ? running.attempt : 0, 1)

  unblock.after("kid", bash, "same output")
  const first = unblock.before("kid", bash)
  assert.equal(first.kind === "block" ? first.attempt : 0, 2)
  const second = unblock.before("kid", bash)
  assert.equal(second.kind === "block" ? second.attempt : 0, 3)

  unblock.after("kid", bash, "a different output")
  const back = unblock.before("kid", bash)
  assert.equal(back.kind === "block" ? back.attempt : 0, 1)

  unblock.after("kid", bash, "same output")
  unblock.after("kid", bash, "same output")
  const migrated = unblock.before("kid", bash)
  assert.equal(migrated.kind === "block" ? migrated.attempt : 0, 4)
  assert.deepEqual(
    Object.keys(unblock.state("kid").attempts).filter((key) => key.startsWith("running:")),
    [],
  )
})

test("an A, B, A, B cycle is detected with period 2", () => {
  const unblock = engine()
  const a = call("read", { filePath: "a.ts" })
  const b = call("read", { filePath: "b.ts" })

  unblock.after("s1", a, "A")
  unblock.after("s1", b, "B")
  unblock.after("s1", a, "A")
  unblock.after("s1", b, "B")

  const verdict = unblock.before("s1", a)
  assert.equal(verdict.kind, "block")
  assert.equal(verdict.kind === "block" ? verdict.period : 0, 2)
  assert.equal(verdict.kind === "block" ? verdict.level : 0, 1)
  assert.deepEqual(verdict.kind === "block" ? verdict.slate : [], ["- read a.ts > A (2x)", "- read b.ts > B (2x)"])
})

test("an A, B, A, B cycle escalates as one ladder", () => {
  const unblock = engine()
  const a = call("read", { filePath: "a.ts" })
  const b = call("read", { filePath: "b.ts" })

  unblock.after("s1", a, "A")
  unblock.after("s1", b, "B")
  unblock.after("s1", a, "A")
  unblock.after("s1", b, "B")

  const first = unblock.before("s1", a)
  assert.equal(first.kind === "block" ? first.level : 0, 1)
  const second = unblock.before("s1", a)
  assert.equal(second.kind === "block" ? second.level : 0, 2)
  const third = unblock.before("s1", a)
  assert.equal(third.kind === "block" ? third.level : 0, 3)
  assert.equal(third.kind === "block" ? third.period : 0, 2)
  const fourth = unblock.before("s1", a)
  assert.equal(fourth.kind === "block" ? fourth.attempt : 0, 4)
  assert.equal(fourth.kind === "block" ? fourth.level : 0, 4)
})

test("an A, B, C, A, B, C cycle is detected with period 3", () => {
  const unblock = engine()
  const a = call("read", { filePath: "a.ts" })
  const b = call("read", { filePath: "b.ts" })
  const c = call("read", { filePath: "c.ts" })

  unblock.after("s1", a, "A")
  unblock.after("s1", b, "B")
  unblock.after("s1", c, "C")
  unblock.after("s1", a, "A")
  unblock.after("s1", b, "B")
  unblock.after("s1", c, "C")

  const verdict = unblock.before("s1", a)
  assert.equal(verdict.kind === "block" ? verdict.period : 0, 3)
  assert.equal(verdict.kind === "block" ? verdict.level : 0, 1)
})

test("a cycle whose results differ is not a loop", () => {
  const unblock = engine()
  const a = call("read", { filePath: "a.ts" })
  const b = call("read", { filePath: "b.ts" })

  unblock.after("s1", a, "A")
  unblock.after("s1", b, "B")
  unblock.after("s1", a, "A changed")
  unblock.after("s1", b, "B")

  assert.equal(unblock.before("s1", a).kind, "allow")
})

test("sleep, watch and tail -f are never blocked", () => {
  const unblock = engine()
  for (const command of ["sleep 5", "watch /f", "watch -n1 ls", "tail -f log.txt", "cd a && tail -f x"]) {
    const bash = call("bash", { command })
    for (let i = 0; i < 5; i++) {
      unblock.after("s1", bash, "same output")
      assert.equal(unblock.before("s1", bash).kind, "allow", command)
    }
  }
})

test("a command that only looks like a poller is graded like any other call", () => {
  for (const command of ["npm run sleep-test", "npm run tail -f", "rsleep 5"]) {
    const unblock = engine()
    const bash = call("bash", { command })
    unblock.after("s1", bash, "same output")
    unblock.after("s1", bash, "same output")
    assert.equal(unblock.state("s1").journal.length, 2, command)

    const verdict = unblock.before("s1", bash)
    assert.equal(verdict.kind, "block", command)
    assert.match(verdict.kind === "block" ? verdict.message : "", /use the result you already have/i, command)
  }
})

test("a file edit resets the journal", () => {
  const unblock = engine()
  const bash = call("bash", { command: "npm test" })
  const edit = call("edit", { filePath: "a.ts", oldString: "x", newString: "y" })

  unblock.after("s1", bash, "FAIL")
  unblock.after("s1", bash, "FAIL")
  assert.equal(unblock.before("s1", bash).kind, "block")

  unblock.after("s1", edit, "ok")
  assert.equal(unblock.before("s1", bash).kind, "allow")

  unblock.after("s1", bash, "FAIL")
  assert.equal(unblock.before("s1", bash).kind, "allow")
})

test("the restart budget is two per user message", () => {
  const unblock = engine()

  const loop = (tool: string) => {
    const bash = call("bash", { command: tool })
    unblock.after("s1", bash, "FAIL")
    unblock.after("s1", bash, "FAIL")
    const levels = [
      unblock.before("s1", bash),
      unblock.before("s1", bash),
      unblock.before("s1", bash),
    ]
    return levels.map((verdict) => (verdict.kind === "block" ? verdict.level : 0))
  }

  assert.deepEqual(loop("first"), [1, 2, 3])
  assert.equal(unblock.relaunchCount("s1"), 1)
  assert.ok(unblock.takeRelaunch("s1"))

  assert.deepEqual(loop("second"), [1, 2, 3])
  assert.equal(unblock.relaunchCount("s1"), 2)
  assert.ok(unblock.takeRelaunch("s1"))

  assert.deepEqual(loop("third"), [1, 2, 4])
  assert.equal(unblock.relaunchCount("s1"), 2)
  assert.equal(unblock.takeRelaunch("s1"), undefined)
})

test("a new user message gives the restart budget back", () => {
  const unblock = engine()
  const bash = call("bash", { command: "npm test" })

  unblock.after("s1", bash, "FAIL")
  unblock.after("s1", bash, "FAIL")
  unblock.before("s1", bash)
  unblock.before("s1", bash)
  unblock.before("s1", bash)
  assert.equal(unblock.relaunchCount("s1"), 1)

  unblock.noteUserMessage("s1", "fix the failing test")
  assert.equal(unblock.relaunchCount("s1"), 0)

  unblock.before("s1", bash)
  const after = unblock.before("s1", bash)
  assert.equal(after.kind === "block" ? after.level : 0, 2)
})

test("the restart prompt carries the goal, the slate and step 1", () => {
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
  assert.match(relaunch.text, new RegExp(RELAUNCH_MARKER))
  assert.match(relaunch.text, /Goal: make the test suite green/)
  assert.match(relaunch.text, /npm test/)
  assert.match(relaunch.text, /FAIL: 2 tests failed/)
  assert.match(relaunch.text, /step 1/)
  assert.match(relaunch.text, /todowrite/)
  assert.match(relaunch.text, /one tool call at a time/)
})

test("sessions are tracked separately", () => {
  const unblock = engine()
  const bash = call("bash", { command: "npm test" })

  unblock.after("a", bash, "FAIL")
  unblock.after("a", bash, "FAIL")
  assert.equal(unblock.before("a", bash).kind, "block")
  assert.equal(unblock.before("b", bash).kind, "allow")
})

test("different arguments are a different call, a reworded description is the same call", () => {
  const unblock = engine()
  unblock.after("s1", call("bash", { command: "ls", description: "List files" }), "a")
  unblock.after("s1", call("bash", { command: "ls", description: "Show the files", timeout: 5000 }), "a")
  assert.equal(unblock.before("s1", call("bash", { command: "ls", description: "Again" })).kind, "block")
  assert.equal(unblock.before("s1", call("bash", { command: "ls -la" })).kind, "allow")
})

test("results that differ only in their timings are the same result", () => {
  const unblock = engine()
  const shell = call("bash", { command: "echo probe" })
  const result = (wallTimeSeconds: number) => ({
    output: { exitCode: 0, wallTimeSeconds, output: "probe\n" },
    content: [{ type: "text", text: "probe\n" }],
    metadata: { status: "completed", truncated: false, exit: 0 },
  })

  assert.equal(resultText(result(0.001)), resultText(result(0)))
  assert.equal(resultText(result(0.001)), "probe\n")

  unblock.after("s1", shell, result(0.001))
  unblock.after("s1", shell, result(0))

  const third = unblock.before("s1", shell)
  assert.equal(third.kind, "block")
  assert.equal(third.kind === "block" ? third.level : 0, 1)
})

test("the same output in a different shape is the same result", () => {
  const unblock = engine()
  const shell = call("bash", { command: "echo probe" })

  assert.equal(
    resultText({ output: "probe\n" }),
    resultText({ content: [{ type: "text", text: "probe\n" }] }),
  )
  assert.equal(
    resultText({ output: { exitCode: 0, wallTimeSeconds: 0.001, output: "probe\n" } }),
    resultText({ output: { output: "probe\n", wallTimeSeconds: 7, exitCode: 0 } }),
  )
  assert.equal(
    resultText({ content: [{ type: "text", text: "probe\n" }] }),
    resultText({ content: [{ text: "probe\n", type: "text" }] }),
  )

  unblock.after("s1", shell, {
    output: { exitCode: 0, wallTimeSeconds: 0.001, output: "probe\n" },
    content: [{ type: "text", text: "probe\n" }],
    metadata: { status: "completed", truncated: false, exit: 0 },
  })
  unblock.after("s1", shell, {
    metadata: { status: "completed", truncated: false, exit: 0 },
    content: [{ text: "probe\n", type: "text" }],
    output: { output: "probe\n", wallTimeSeconds: 2.5, exitCode: 0 },
  })

  const third = unblock.before("s1", shell)
  assert.equal(third.kind, "block")
  assert.equal(third.kind === "block" ? third.level : 0, 1)
})

test("a result whose output changed is still not a loop", () => {
  const unblock = engine()
  const shell = call("bash", { command: "cat log.txt" })

  unblock.after("s1", shell, {
    output: { exitCode: 0, wallTimeSeconds: 0.001, output: "line 1\n" },
    content: [{ type: "text", text: "line 1\n" }],
  })
  unblock.after("s1", shell, {
    output: { exitCode: 0, wallTimeSeconds: 0.002, output: "line 2\n" },
    content: [{ type: "text", text: "line 2\n" }],
  })

  assert.equal(unblock.before("s1", shell).kind, "allow")
})

test("a result that points at itself does not hang the hash", () => {
  const unblock = engine()
  const shell = call("bash", { command: "echo probe" })
  const result: Record<string, unknown> = { output: "probe\n" }
  result.self = result

  unblock.after("s1", shell, result)
  unblock.after("s1", shell, result)

  assert.equal(unblock.before("s1", shell).kind, "block")
})

test("a child session keeps the orchestrator levels of the first two repetitions", () => {
  const child = engine()
  child.noteChild("s1")
  const parent = engine()
  const bash = call("bash", { command: "npm test" })

  for (const unblock of [child, parent]) {
    unblock.after("s1", bash, "FAIL: 2 tests failed")
    unblock.after("s1", bash, "FAIL: 2 tests failed")
  }

  const messages: string[] = []
  for (const unblock of [child, parent]) {
    for (let i = 0; i < 2; i++) {
      const verdict = unblock.before("s1", bash)
      messages.push(verdict.kind === "block" ? verdict.level + " " + verdict.message : "allow")
    }
  }
  assert.deepEqual(messages.slice(0, 2), messages.slice(2))
})

test("a child session at the third repetition is asked to report to its caller", () => {
  const unblock = engine()
  unblock.noteChild("s1")
  const bash = call("bash", { command: "npm test" })

  unblock.after("s1", bash, "FAIL: 2 tests failed")
  unblock.after("s1", bash, "FAIL: 2 tests failed")
  unblock.before("s1", bash)
  unblock.before("s1", bash)

  const third = unblock.before("s1", bash)
  const message = third.kind === "block" ? third.message : ""
  assert.equal(third.kind === "block" ? third.level : 0, 2)
  assert.match(message, /unloop blocked this call/)
  assert.match(message, /running as a subagent/)
  assert.match(message, /the orchestrator/)
  assert.match(message, /do not restart yourself/i)
  assert.match(message, /Already tried:/)
  assert.match(message, /- bash `npm test` > FAIL: 2 tests failed \(2x\)/)
  assert.match(message, /what you need from the caller/i)
  assert.doesNotMatch(message, /todowrite/)
  assert.deepEqual(third.kind === "block" ? third.slate : [], ["- bash `npm test` > FAIL: 2 tests failed (2x)"])

  const fourth = unblock.before("s1", bash)
  assert.equal(fourth.kind === "block" ? fourth.level : 0, 4)
  assert.match(fourth.kind === "block" ? fourth.message : "", /the turn is aborted/)
  assert.match(fourth.kind === "block" ? fourth.message : "", /report the orchestrator receives/)
})

test("a child session never spends the restart budget", () => {
  const unblock = engine()
  unblock.noteChild("s1")
  const bash = call("bash", { command: "npm test" })

  unblock.after("s1", bash, "FAIL: 2 tests failed")
  unblock.after("s1", bash, "FAIL: 2 tests failed")
  for (let i = 0; i < 4; i++) unblock.before("s1", bash)

  assert.equal(unblock.state("s1").relaunches, 0)
  assert.equal(unblock.takeRelaunch("s1"), undefined)
  assert.equal(unblock.relaunchCount("s1"), 0)
})

test("a child is aborted after CHILD_BLOCK_LIMIT blocks across changing cycles", () => {
  const unblock = engine()
  unblock.noteChild("s1")

  for (let index = 0; index < CHILD_BLOCK_LIMIT; index++) {
    const probe = call("bash", { command: `probe-${index}` })
    unblock.after("s1", probe, `out-${index}`)
    unblock.after("s1", probe, `out-${index}`)
    const verdict = unblock.before("s1", probe)
    assert.equal(verdict.kind, "block", `block ${index + 1}`)
    if (index < CHILD_BLOCK_LIMIT - 1) {
      assert.ok(verdict.kind === "block" && verdict.level < 4, `block ${index + 1} stayed below L4`)
    } else {
      assert.equal(verdict.kind === "block" ? verdict.level : 0, 4)
      assert.match(verdict.kind === "block" ? verdict.message : "", /blocked calls this turn/)
      assert.match(verdict.kind === "block" ? verdict.message : "", /the turn is aborted/)
    }
  }
})

test("a user message gives a child its block budget back", () => {
  const unblock = engine()
  unblock.noteChild("s1")
  for (let index = 0; index < CHILD_BLOCK_LIMIT; index++) {
    const probe = call("bash", { command: `probe-${index}` })
    unblock.after("s1", probe, `out-${index}`)
    unblock.after("s1", probe, `out-${index}`)
    unblock.before("s1", probe)
  }
  unblock.noteUserMessage("s1", "next task")
  const fresh = call("bash", { command: "probe-fresh" })
  unblock.after("s1", fresh, "out")
  unblock.after("s1", fresh, "out")
  const verdict = unblock.before("s1", fresh)
  assert.equal(verdict.kind, "block")
  assert.equal(verdict.kind === "block" ? verdict.level : 0, 1)
})
