// test-guard: allow the capture of the plugin's own stderr; these are not the code under test
import assert from "node:assert/strict"
import { test } from "node:test"
import LoopUnblockV1 from "../src/v1.ts"
import { captureStderr } from "./stderr.ts"

type Hook = (...args: never[]) => Promise<void> | void

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

async function host({ abortFails = false }: { abortFails?: boolean } = {}) {
  const hooks: Record<string, Hook> = {}
  const aborts: string[] = []
  const prompts: { id: string; text: string }[] = []

  const client = {
    session: {
      abort: async ({ path }: { path: { id: string } }) => {
        aborts.push(path.id)
        if (abortFails) throw new Error("the host refused the interruption")
      },
      promptAsync: async ({ path, body }: { path: { id: string }; body: { parts: { text?: string }[] } }) => {
        prompts.push({ id: path.id, text: body.parts.map((part) => part.text ?? "").join("") })
      },
      prompt: async ({ path, body }: { path: { id: string }; body: { parts: { text?: string }[] } }) => {
        prompts.push({ id: path.id, text: body.parts.map((part) => part.text ?? "").join("") })
      },
    },
  }

  const hooksObject = await LoopUnblockV1({ client } as never)
  for (const [name, callback] of Object.entries(hooksObject)) {
    if (typeof callback === "function") hooks[name] = callback as Hook
  }

  let id = 0
  async function start(tool: string, args: unknown, sessionID = "s1") {
    const event = { tool, sessionID, callID: "call" + ++id }
    try {
      await hooks["tool.execute.before"]!(event as never, { args } as never)
    } catch (error) {
      return "BLOCKED: " + (error as Error).message
    }
    return "ran"
  }

  async function run(tool: string, args: unknown, result = "same output", sessionID = "s1") {
    const event = { tool, sessionID, callID: "call" + ++id }
    try {
      await hooks["tool.execute.before"]!(event as never, { args } as never)
    } catch (error) {
      return "BLOCKED: " + (error as Error).message
    }
    await hooks["tool.execute.after"]!({ ...event, args } as never, { title: tool, output: result, metadata: {} } as never)
    return "ran"
  }

  async function userMessage(text: string, sessionID = "s1") {
    await hooks["chat.message"]!(
      { sessionID } as never,
      { message: { id: "m1" }, parts: [{ id: "p1", type: "text", text }] } as never,
    )
  }

  async function idle(sessionID = "s1") {
    await hooks["event"]!({ event: { type: "session.idle", properties: { sessionID } } } as never)
  }

  return { run, start, hooks, userMessage, idle, aborts, prompts }
}

test("the 1.x adapter blocks a repeated call and restarts the session at idle", async () => {
  const { run, userMessage, idle, aborts, prompts } = await host()
  await userMessage("make the test suite green")

  assert.equal(await run("bash", { command: "npm test" }), "ran")
  assert.equal(await run("bash", { command: "npm test" }), "ran")
  assert.match(await run("bash", { command: "npm test" }), /^BLOCKED: unloop blocked this call/)
  assert.match(await run("bash", { command: "npm test" }), /todowrite/)
  const third = await run("bash", { command: "npm test" })
  assert.match(third, /stopped this turn/)
  await tick()

  assert.deepEqual(aborts, ["s1"])
  assert.equal(prompts.length, 0)

  await idle()
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0]?.id, "s1")
  assert.match(prompts[0]?.text ?? "", /\[unloop\]/)
  assert.match(prompts[0]?.text ?? "", /Goal: make the test suite green/)
  assert.match(prompts[0]?.text ?? "", /step 1/)
})

test("the 1.x adapter never blocks sleep, watch or tail -f", async () => {
  const { run } = await host()
  for (const command of ["sleep 5", "watch -n1 ls", "tail -f log.txt"]) {
    for (let i = 0; i < 5; i++) assert.equal(await run("bash", { command }), "ran", command)
  }
})

// test-guard: allow the 1.x adapter must mirror the 2.x adapter; this is the other entry point, not a duplicate
test("the 1.x adapter counts a call that is still running as a repetition", async () => {
  const { start } = await host()
  assert.equal(await start("bash", { command: "npm test" }), "ran")
  assert.match(await start("bash", { command: "npm test" }), /^BLOCKED/)
})

test("the 1.x adapter reports an interruption that fails", async () => {
  const stderr = captureStderr()
  try {
    const { run, userMessage } = await host({ abortFails: true })
    await userMessage("make the test suite green")

    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    assert.match(await run("bash", { command: "npm test" }), /stopped this turn/)
    await tick()

    assert.match(stderr.lines.join(""), /\[unloop\] the interruption of session s1 failed/)
  } finally {
    stderr.restore()
  }
})

test("the 1.x adapter keeps the slate of the loop in a compaction", async () => {
  const { run, hooks } = await host()
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })

  const output = { context: [] as string[] }
  await hooks["experimental.session.compacting"]!({ sessionID: "s1" } as never, output as never)
  assert.match(output.context[0] ?? "", /already tried/)
  assert.match(output.context[0] ?? "", /npm test/)
})
