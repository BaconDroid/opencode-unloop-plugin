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
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          for (;;) {
            while (queue.length) yield queue.shift()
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

  async function idle(sessionID = "s1") {
    queue.push({ id: "e1", created: 0, type: "session.idle", data: { sessionID } })
    wake?.()
    await tick()
  }

  return { run, userMessage, idle, prompts, interrupts, waits }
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
  assert.match(second, /use a different tool/)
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
  const { run, idle, prompts } = await host({ hangWait: true })

  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await tick()
  assert.equal(prompts.length, 0)

  await idle()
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
  assert.match(await run("bash", { command: "npm run lint" }), /use a different tool/)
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
