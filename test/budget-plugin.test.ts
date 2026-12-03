// test-guard: allow the capture of the plugin's own stderr; these are not the code under test
import assert from "node:assert/strict"
import { test } from "node:test"
import plugin from "../src/index.ts"
import LoopUnblockV1 from "../src/v1.ts"

type Hook = (event: never) => Promise<void> | void
type AnyHook = (...args: never[]) => Promise<void> | void

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

const usage = (input: number, output: number) => ({
  input,
  output,
  reasoning: 0,
  cache: { read: 0, write: 0 },
})

async function host(options: Record<string, unknown> = {}) {
  const hooks: Record<string, Hook> = {}
  const queue: unknown[] = []
  let wake: (() => void) | undefined

  const ctx = {
    tool: { hook: async (name: string, callback: Hook) => void (hooks["tool." + name] = callback) },
    session: {
      hook: async (name: string, callback: Hook) => void (hooks["session." + name] = callback),
      interrupt: async () => {},
      wait: async () => {},
      prompt: async () => {},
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
    options,
  }

  await plugin.setup(ctx as never)

  async function run(tool: string, input: unknown, status: "completed" | "error" = "completed") {
    const event = { tool, sessionID: "s1", input, id: "c1", agent: "build", messageID: "m1", codemode: false }
    try {
      await hooks["tool.execute.before"]!(event as never)
    } catch (error) {
      return "BLOCKED: " + (error as Error).message
    }
    const result = status === "error" ? { message: "boom" } : { output: "same output" }
    await hooks["tool.execute.after"]!({ ...event, status, result } as never)
    return "ran"
  }

  async function report(tokens: { input: number; output: number }) {
    queue.push({
      id: "e1",
      created: 0,
      type: "session.usage.updated",
      data: { sessionID: "s1", cost: 0, tokens: usage(tokens.input, tokens.output) },
    })
    wake?.()
    await tick()
  }

  return { run, report }
}

test("the 2.x adapter counts a failed tool result towards the failure budget", async () => {
  const { run } = await host({ maxConsecutiveFailures: 2 })

  assert.equal(await run("bash", { command: "npm test" }, "error"), "ran")
  assert.equal(await run("bash", { command: "npm run build" }, "error"), "ran")

  const blocked = await run("bash", { command: "npm run lint" }, "error")
  assert.match(blocked, /^BLOCKED: unloop blocked this call/)
  assert.match(blocked, /todowrite/)
  assert.match(blocked, /npm run build/)
})

test("the 2.x adapter reads the token counts of the session", async () => {
  const { run, report } = await host({ maxTokensPerTurn: 1000 })

  await report({ input: 600, output: 200 })
  assert.equal(await run("read", { filePath: "a.ts" }), "ran")

  await report({ input: 900, output: 400 })
  const blocked = await run("read", { filePath: "b.ts" })
  assert.match(blocked, /^BLOCKED: unloop blocked this call/)
  assert.match(blocked, /used 1300 tokens/)
})

test("the 2.x adapter leaves the budgets off by default", async () => {
  const { run, report } = await host()

  await report({ input: 900_000, output: 400_000 })
  assert.equal(await run("read", { filePath: "a.ts" }), "ran")
  assert.equal(await run("bash", { command: "npm test" }, "error"), "ran")
})

async function v1host(options: Record<string, unknown> = {}) {
  const hooks: Record<string, AnyHook> = {}
  const client = {
    session: {
      abort: async () => {},
      prompt: async () => {},
      promptAsync: async () => {},
    },
  }

  const hooksObject = await LoopUnblockV1({ client } as never, options as never)
  for (const [name, callback] of Object.entries(hooksObject)) {
    if (typeof callback === "function") hooks[name] = callback as Hook
  }

  async function run(tool: string, input: unknown) {
    const event = { tool, sessionID: "s1", callID: "c1" }
    try {
      await hooks["tool.execute.before"]!(event as never, { args: input } as never)
    } catch (error) {
      return "BLOCKED: " + (error as Error).message
    }
    await hooks["tool.execute.after"]!({ ...event, args: input } as never, {
      title: tool,
      output: "same output",
      metadata: {},
    } as never)
    return "ran"
  }

  async function part(callID: string, tool: string, input: unknown, status: "error" | "completed") {
    const state =
      status === "error"
        ? { status, input, error: "boom", time: { start: 0, end: 1 } }
        : { status, input, output: "same output", title: tool, metadata: {}, time: { start: 0, end: 1 } }
    await hooks["event"]!({
      event: {
        type: "message.part.updated",
        properties: {
          part: { id: "p1", sessionID: "s1", messageID: "m1", type: "tool", callID, tool, state },
        },
      },
    } as never)
  }

  return { run, part }
}

test("the 1.x adapter counts a failed tool part towards the failure budget", async () => {
  const { run, part } = await v1host({ maxConsecutiveFailures: 2 })

  assert.equal(await run("bash", { command: "npm test" }), "ran")
  await part("c1", "bash", { command: "npm test" }, "error")

  assert.equal(await run("bash", { command: "npm run build" }), "ran")
  await part("c2", "bash", { command: "npm run build" }, "error")

  const blocked = await run("bash", { command: "npm run lint" })
  assert.match(blocked, /^BLOCKED: unloop blocked this call/)
  assert.match(blocked, /todowrite/)
})

test("the 1.x adapter ends the streak of failures on a tool part that succeeded", async () => {
  const { run, part } = await v1host({ maxConsecutiveFailures: 2 })

  assert.equal(await run("bash", { command: "npm test" }), "ran")
  await part("c1", "bash", { command: "npm test" }, "error")

  assert.equal(await run("bash", { command: "npm run build" }), "ran")
  await part("c2", "bash", { command: "npm run build" }, "completed")

  assert.equal(await run("bash", { command: "npm run lint" }), "ran")
})
