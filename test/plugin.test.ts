import assert from "node:assert/strict"
import { test } from "node:test"
import plugin from "../src/index.ts"

type Hook = (event: never) => Promise<void> | void

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

async function host({ hangWait = false } = {}) {
  const hooks: Record<string, Hook> = {}
  const prompts: { sessionID: string; text: string }[] = []
  const interrupts: string[] = []
  const waits: string[] = []
  const queue: unknown[] = []
  let wake: (() => void) | undefined

  const ctx = {
    tool: { hook: async (name: string, callback: Hook) => void (hooks["tool." + name] = callback) },
    session: {
      hook: async (name: string, callback: Hook) => void (hooks["session." + name] = callback),
      interrupt: async ({ sessionID }: { sessionID: string }) => void interrupts.push(sessionID),
      wait: async ({ sessionID }: { sessionID: string }) => {
        waits.push(sessionID)
        if (hangWait) await new Promise(() => {})
      },
      prompt: async ({ sessionID, text }: { sessionID: string; text: string }) => void prompts.push({ sessionID, text }),
    },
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

  return { run, start, hooks, userMessage, idle, turnEnded, prompts, interrupts, waits }
}

test("a straight loop is blocked, then escalated, then the turn is aborted and restarted", async () => {
  const { run, userMessage, prompts, interrupts, waits } = await host()
  await userMessage("make the test suite green")

  assert.equal(await run("bash", { command: "npm test" }), "ran")
  assert.equal(await run("bash", { command: "npm test" }), "ran")

  const first = await run("bash", { command: "npm test" })
  assert.match(first, /^BLOCKED: loop-unblock blocked this call/)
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
  assert.match(prompts[0]?.text ?? "", /\[loop-unblock\]/)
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
  assert.match(prompts[0]?.text ?? "", /\[loop-unblock\]/)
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
  for (const command of ["sleep 5", "watch -n1 ls", "tail -f log.txt"]) {
    for (let i = 0; i < 5; i++) assert.equal(await run("bash", { command }), "ran", command)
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
