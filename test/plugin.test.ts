// test-guard: allow the capture of the plugin's own stderr; these are not the code under test
import assert from "node:assert/strict"
import { test } from "node:test"
import plugin, { RESTART_WAIT_TIMEOUT_MS } from "../src/index.ts"
import { RELAUNCH_MARKER } from "../src/loop-unblock.ts"
import { goalFromValue, goalKey, stateFromValue, storageKey } from "../src/state.ts"
import { captureStderr } from "./stderr.ts"

type Hook = (event: never) => Promise<void> | void

type HostOptions = {
  hangWait?: boolean
  parents?: Record<string, string>
  getFails?: boolean
  interruptFails?: boolean
  storage?: Map<string, unknown>
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

async function host({
  hangWait = false,
  parents = {},
  getFails = false,
  interruptFails = false,
  storage,
}: HostOptions = {}) {
  const hooks: Record<string, Hook> = {}
  const prompts: { sessionID: string; text: string }[] = []
  const interrupts: string[] = []
  const waits: string[] = []
  const parentLookups: string[] = []
  const queue: unknown[] = []
  let wake: (() => void) | undefined

  const ctx = {
    tool: { hook: async (name: string, callback: Hook) => void (hooks["tool." + name] = callback) },
    session: {
      hook: async (name: string, callback: Hook) => void (hooks["session." + name] = callback),
      interrupt: async ({ sessionID }: { sessionID: string }) => {
        interrupts.push(sessionID)
        if (interruptFails) throw new Error("the host refused the interruption")
      },
      get: async ({ sessionID }: { sessionID: string }) => {
        parentLookups.push(sessionID)
        if (getFails) throw new Error("no such session: " + sessionID)
        const parentID = parents[sessionID]
        return parentID ? { id: sessionID, parentID } : { id: sessionID }
      },
      wait: async ({ sessionID }: { sessionID: string }) => {
        waits.push(sessionID)
        if (hangWait) await new Promise(() => {})
      },
      prompt: async ({ sessionID, text }: { sessionID: string; text: string }) => void prompts.push({ sessionID, text }),
    },
    ...(storage
      ? {
          storage: {
            get: async (key: string) => storage.get(key),
            set: async (key: string, value: unknown) => void storage.set(key, value),
          },
        }
      : {}),
    event: {
      subscribe: (options?: { types?: string[] }) => ({
        async *[Symbol.asyncIterator]() {
          for (;;) {
            while (queue.length) {
              const event = queue.shift() as { type: string }
              if (options?.types && !options.types.includes(event.type)) continue
              yield event
            }
            await new Promise<void>((resolve) => {
              wake = resolve
            })
          }
        },
      }),
    },
  }

  await plugin.setup(ctx as never)

  let id = 0
  async function start(tool: string, input: unknown, sessionID = "s1") {
    const event = { tool, sessionID, input, id: "call" + ++id, agent: "build", messageID: "m1", codemode: false }
    try {
      await hooks["tool.execute.before"]!(event as never)
    } catch (error) {
      return "BLOCKED: " + (error as Error).message
    }
    return "ran"
  }

  async function run(tool: string, input: unknown, result: unknown = "same output", sessionID = "s1") {
    const event = { tool, sessionID, input, id: "call" + ++id, agent: "build", messageID: "m1", codemode: false }
    try {
      await hooks["tool.execute.before"]!(event as never)
    } catch (error) {
      return "BLOCKED: " + (error as Error).message
    }
    await hooks["tool.execute.after"]!({ ...event, status: "completed", result: { output: result } } as never)
    return "ran"
  }

  async function userMessage(text: string, sessionID = "s1") {
    await hooks["session.prompt"]!({ sessionID, prompt: { text } } as never)
  }

  async function turnEnded(sessionID = "s1", type = "session.execution.succeeded") {
    queue.push({ id: "e1", created: 0, type, data: { sessionID } })
    wake?.()
    await tick()
  }

  async function idle(sessionID = "s1") {
    await turnEnded(sessionID, "session.idle")
  }

  async function endTurnTwice(sessionID = "s1") {
    for (const id of ["e1", "e2"]) {
      queue.push({ id, created: 0, type: "session.execution.succeeded", data: { sessionID } })
    }
    wake?.()
    await tick()
  }

  return {
    run,
    start,
    hooks,
    userMessage,
    idle,
    turnEnded,
    endTurnTwice,
    prompts,
    interrupts,
    waits,
    parentLookups,
  }
}

test("a straight loop is blocked, then escalated, then the turn is aborted and restarted", async () => {
  const { run, userMessage, prompts, interrupts, waits } = await host()
  await userMessage("make the test suite green")

  assert.equal(await run("bash", { command: "npm test" }), "ran")
  assert.equal(await run("bash", { command: "npm test" }), "ran")

  const first = await run("bash", { command: "npm test" })
  assert.match(first, /^BLOCKED: unloop blocked this call/)
  assert.match(first, /use the result you already have/i)

  const second = await run("bash", { command: "npm test" })
  assert.match(second, /todowrite/)
  assert.match(second, /npm test/)

  const third = await run("bash", { command: "npm test" })
  assert.match(third, /stopped this turn/)
  await tick()

  assert.deepEqual(interrupts, ["s1"])
  assert.deepEqual(waits, ["s1"])
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0]?.sessionID, "s1")
  assert.match(prompts[0]?.text ?? "", /\[unloop\]/)
  assert.match(prompts[0]?.text ?? "", /Goal: make the test suite green/)
  assert.match(prompts[0]?.text ?? "", /step 1/)
})

test("the restart waits for the session to go idle", async () => {
  const { run, turnEnded, prompts } = await host({ hangWait: true })

  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await tick()
  assert.equal(prompts.length, 0)

  await turnEnded()
  assert.equal(prompts.length, 1)
  assert.match(prompts[0]?.text ?? "", /\[unloop\]/)
})

// test-guard: allow node:test mock timers drive the 15s restart timeout deterministically; no module is mocked
test("a wait that never settles still reaches the restart within the timeout", async (t) => {
  const stderr = captureStderr()
  t.mock.timers.enable({ apis: ["setTimeout"] })
  try {
    const { run, prompts } = await host({ hangWait: true })
    for (let i = 0; i < 5; i++) await run("bash", { command: "npm test" })

    t.mock.timers.tick(0)
    await flush()
    assert.equal(prompts.length, 0)

    t.mock.timers.tick(RESTART_WAIT_TIMEOUT_MS)
    await flush()
    assert.equal(prompts.length, 1)
    assert.match(prompts[0]?.text ?? "", /\[unloop\]/)
    assert.match(stderr.lines.join(""), /did not go idle in 15000ms/)
  } finally {
    t.mock.timers.reset()
    stderr.restore()
  }
})

test("a wait that settles at once does not wait for the timeout", async (t) => {
  const stderr = captureStderr()
  t.mock.timers.enable({ apis: ["setTimeout"] })
  try {
    const { run, prompts } = await host()
    for (let i = 0; i < 5; i++) await run("bash", { command: "npm test" })

    t.mock.timers.tick(0)
    await flush()
    assert.equal(prompts.length, 1)

    t.mock.timers.tick(RESTART_WAIT_TIMEOUT_MS)
    await flush()
    assert.equal(prompts.length, 1)
    assert.deepEqual(
      stderr.lines.filter((line) => line.includes("did not go idle")),
      [],
    )
  } finally {
    t.mock.timers.reset()
    stderr.restore()
  }
})

test("a repeated end of turn does not restart a loop that was already restarted", async () => {
  const storage = new Map<string, unknown>()
  const { run, turnEnded, prompts } = await host({ storage })
  for (let i = 0; i < 5; i++) await run("bash", { command: "npm test" })
  await tick()
  assert.equal(prompts.length, 1)
  assert.deepEqual(stateFromValue(storage.get(storageKey("s1")))?.slate, [])

  await turnEnded()
  await turnEnded()
  assert.equal(prompts.length, 1)
})

test("two ends of turn for the same restart produce a single prompt", async () => {
  const storage = new Map<string, unknown>()
  storage.set(storageKey("s1"), {
    v: 1,
    slate: ["- bash `npm test` > same output (2x)"],
    journal: [],
    attempts: {},
    relaunches: 1,
    updatedAt: 7,
  })
  const { endTurnTwice, prompts } = await host({ storage })

  await endTurnTwice()
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0]?.sessionID, "s1")
  assert.match(prompts[0]?.text ?? "", /npm test/)
})

test("the goal of the last user message survives a reload of the plugin", async () => {
  const storage = new Map<string, unknown>()
  const first = await host({ storage })
  await first.userMessage("make the test suite green")

  const second = await host({ storage })
  for (let i = 0; i < 5; i++) await second.run("bash", { command: "npm test" })
  await tick()

  assert.equal(second.prompts.length, 1)
  assert.match(second.prompts[0]?.text ?? "", /Goal: make the test suite green/)
})

test("without a storage the restart keeps the placeholder goal", async () => {
  const { run, prompts } = await host()
  for (let i = 0; i < 5; i++) await run("bash", { command: "npm test" })
  await tick()

  assert.equal(prompts.length, 1)
  assert.match(prompts[0]?.text ?? "", /Goal: \(the goal of the current user message\)/)
})

test("a relaunch prompt does not overwrite the stored goal", async () => {
  const storage = new Map<string, unknown>()
  const first = await host({ storage })
  await first.userMessage("make the test suite green")
  await first.userMessage(RELAUNCH_MARKER + " Your previous approach was looping. Drop it.")
  assert.equal(goalFromValue(storage.get(goalKey("s1")))?.goal, "make the test suite green")

  const second = await host({ storage })
  for (let i = 0; i < 5; i++) await second.run("bash", { command: "npm test" })
  await tick()

  assert.match(second.prompts[0]?.text ?? "", /Goal: make the test suite green/)
})

test("a second user message gives the restart budget back", async () => {
  const { run, userMessage, prompts } = await host()

  await userMessage("first task")
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await tick()
  assert.equal(prompts.length, 1)

  await userMessage("second task")
  await run("bash", { command: "npm run build" })
  await run("bash", { command: "npm run build" })
  await run("bash", { command: "npm run build" })
  await run("bash", { command: "npm run build" })
  await run("bash", { command: "npm run build" })
  await tick()
  assert.equal(prompts.length, 2)
  assert.match(prompts[1]?.text ?? "", /Goal: second task/)
})

test("the restart budget is two per user message", async () => {
  const { run, prompts, interrupts } = await host()

  for (const command of ["npm test", "npm run build"]) {
    await run("bash", { command })
    await run("bash", { command })
    await run("bash", { command })
    await run("bash", { command })
    await run("bash", { command })
    await tick()
  }
  assert.equal(prompts.length, 2)

  await run("bash", { command: "npm run lint" })
  await run("bash", { command: "npm run lint" })
  assert.match(await run("bash", { command: "npm run lint" }), /use the result you already have/i)
  assert.match(await run("bash", { command: "npm run lint" }), /todowrite/)
  const blocked = await run("bash", { command: "npm run lint" })
  assert.match(blocked, /stopped this turn/)
  assert.match(blocked, /what you need from the user/i)
  await tick()
  assert.equal(prompts.length, 2)
  assert.equal(interrupts.length, 3)
})

test("sleep, watch and tail -f are never blocked", async () => {
  const { run } = await host()
  for (const command of ["sleep 5", "watch /f", "watch -n1 ls", "tail -f log.txt", "cd a && tail -f x"]) {
    for (let i = 0; i < 5; i++) assert.equal(await run("bash", { command }), "ran", command)
  }
})

test("a command that only looks like a poller is blocked like any other call", async () => {
  for (const command of ["npm run sleep-test", "npm run tail -f", "rsleep 5"]) {
    const { run } = await host()
    assert.equal(await run("bash", { command }), "ran", command)
    assert.equal(await run("bash", { command }), "ran", command)
    assert.match(await run("bash", { command }), /^BLOCKED/, command)
  }
})

test("a file edit resets the journal", async () => {
  const { run } = await host()

  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  assert.match(await run("bash", { command: "npm test" }), /^BLOCKED/)

  assert.equal(await run("edit", { filePath: "a.ts", oldString: "x", newString: "y" }), "ran")
  assert.equal(await run("bash", { command: "npm test" }), "ran")
})

test("sessions are tracked separately", async () => {
  const { run } = await host()

  await run("bash", { command: "npm test" }, "x", "a")
  await run("bash", { command: "npm test" }, "x", "a")
  assert.match(await run("bash", { command: "npm test" }, "x", "a"), /^BLOCKED/)
  assert.equal(await run("bash", { command: "npm test" }, "x", "b"), "ran")
})

test("the 2.x adapter counts a call that is still running as a repetition", async () => {
  const { start } = await host()
  assert.equal(await start("bash", { command: "npm test" }), "ran")
  assert.match(await start("bash", { command: "npm test" }), /^BLOCKED/)
})

test("the end of a turn clears the calls left behind", async () => {
  const { start, turnEnded } = await host()

  assert.equal(await start("bash", { command: "npm test" }), "ran")
  assert.match(await start("bash", { command: "npm test" }), /^BLOCKED/)

  await turnEnded("s1", "session.execution.interrupted")

  assert.equal(await start("bash", { command: "npm test" }), "ran")
})

test("the idle event of the older hosts still clears the calls left behind", async () => {
  const { start, idle } = await host()

  assert.equal(await start("bash", { command: "npm test" }), "ran")
  assert.match(await start("bash", { command: "npm test" }), /^BLOCKED/)

  await idle()

  assert.equal(await start("bash", { command: "npm test" }), "ran")
})

test("the restart clears the calls left behind and keeps the level of the loop", async () => {
  const { run, start, userMessage, prompts } = await host()
  await userMessage("make the test suite green")

  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  assert.match(await run("bash", { command: "npm test" }), /use the result you already have/i)
  assert.match(await run("bash", { command: "npm test" }), /todowrite/)
  assert.match(await run("bash", { command: "npm test" }), /stopped this turn/)

  assert.equal(await start("bash", { command: "npm run build" }), "ran")
  await tick()
  assert.equal(prompts.length, 1)

  const after = await run("bash", { command: "npm test" })
  assert.match(after, /what you need from the user/i)
  assert.doesNotMatch(after, /serial mode/)
})

test("the serial mode survives the restart", async () => {
  const { run, start, userMessage, prompts } = await host()
  await userMessage("make the test suite green")

  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  assert.match(await run("bash", { command: "npm test" }), /use the result you already have/i)
  assert.match(await run("bash", { command: "npm test" }), /todowrite/)
  assert.match(await run("bash", { command: "npm test" }), /stopped this turn/)
  await tick()
  assert.equal(prompts.length, 1)

  assert.equal(await start("bash", { command: "npm run lint" }), "ran")
  assert.match(await start("bash", { command: "npm run lint" }), /serial mode/)
})

test("the 2.x adapter keeps the slate of the loop in a compaction", async () => {
  const { run, hooks } = await host()
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })

  const event = { sessionID: "s1", system: [] as { type: "text"; text: string }[] }
  await hooks["session.compaction"]!(event as never)
  assert.match(event.system[0]?.text ?? "", /already tried/)
  assert.match(event.system[0]?.text ?? "", /npm test/)
})

test("a child session is asked for a report to its caller instead of a restart", async () => {
  const { run, prompts, interrupts } = await host({ parents: { child: "parent" } })

  await run("bash", { command: "npm test" }, "same output", "child")
  await run("bash", { command: "npm test" }, "same output", "child")
  assert.match(await run("bash", { command: "npm test" }, "same output", "child"), /use the result you already have/i)
  assert.match(await run("bash", { command: "npm test" }, "same output", "child"), /todowrite/)
  const report = await run("bash", { command: "npm test" }, "same output", "child")

  assert.match(report, /running as a subagent/)
  assert.match(report, /the orchestrator/)
  assert.match(report, /do not restart yourself/i)
  assert.match(report, /Already tried:/)
  assert.match(report, /- bash `npm test` > same output \(2x\)/)
  assert.match(report, /what you need from the caller/i)
  assert.doesNotMatch(report, /todowrite/)

  await tick()
  assert.deepEqual(interrupts, [])
  assert.deepEqual(prompts, [])
})

test("a child session at the fourth repetition has its turn aborted, still without a restart", async () => {
  const { run, prompts, interrupts } = await host({ parents: { child: "parent" } })

  await run("bash", { command: "npm test" }, "same output", "child")
  await run("bash", { command: "npm test" }, "same output", "child")
  for (let attempt = 1; attempt <= 3; attempt++) {
    assert.match(await run("bash", { command: "npm test" }, "same output", "child"), /^BLOCKED/)
  }
  const stopped = await run("bash", { command: "npm test" }, "same output", "child")
  assert.match(stopped, /stopped this turn/)
  assert.match(stopped, /the turn is aborted/)
  assert.match(stopped, /report the orchestrator receives/)

  await tick()
  assert.deepEqual(interrupts, ["child"])
  assert.deepEqual(prompts, [])
})

test("an orchestrator session still restarts at the third repetition", async () => {
  const { run, prompts, interrupts } = await host({ parents: { child: "parent" } })

  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  assert.match(await run("bash", { command: "npm test" }), /stopped this turn/)

  await tick()
  assert.deepEqual(interrupts, ["s1"])
  assert.equal(prompts.length, 1)
  assert.match(prompts[0]?.text ?? "", /\[unloop\]/)
  assert.match(prompts[0]?.text ?? "", /npm test/)
})

test("a parent lookup that fails leaves the session an orchestrator", async () => {
  const { run, prompts, interrupts, parentLookups } = await host({ getFails: true })

  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  assert.match(await run("bash", { command: "npm test" }), /stopped this turn/)

  await tick()
  assert.deepEqual(interrupts, ["s1"])
  assert.equal(prompts.length, 1)
  assert.match(prompts[0]?.text ?? "", /\[unloop\]/)
  assert.deepEqual(parentLookups, ["s1"])
})

test("a session without a parentID is an orchestrator", async () => {
  const { run, prompts, interrupts } = await host()

  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  assert.match(await run("bash", { command: "npm test" }), /stopped this turn/)

  await tick()
  assert.deepEqual(interrupts, ["s1"])
  assert.equal(prompts.length, 1)
})

test("the parent of a session is looked up once", async () => {
  const { run, start, parentLookups } = await host({ parents: { a: "parent" } })

  await run("bash", { command: "npm test" }, "same output", "a")
  await run("bash", { command: "npm test" }, "same output", "a")
  await start("bash", { command: "npm run build" }, "b")
  await start("bash", { command: "npm run build" }, "b")

  assert.deepEqual(parentLookups, ["a", "b"])
})

test("an interruption that fails is reported and the turn is still stopped", async () => {
  const stderr = captureStderr()
  try {
    const { run, interrupts } = await host({ interruptFails: true })

    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    assert.match(await run("bash", { command: "npm test" }), /stopped this turn/)
    await tick()

    assert.match(await run("bash", { command: "npm test" }), /what you need from the user/i)
    await tick()

    assert.deepEqual(interrupts, ["s1", "s1"])
    const reported = stderr.lines.filter((line) => line.includes("failed"))
    assert.equal(reported.length, 2)
    assert.match(reported[0] ?? "", /\[unloop\] the interruption of session s1 failed/)
  } finally {
    stderr.restore()
  }
})
