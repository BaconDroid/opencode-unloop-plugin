import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import plugin from "../src/index.ts"
import { LoopUnblock } from "../src/loop-unblock.ts"
import { parseState, readState, stateFromValue, statePath, writeState } from "../src/state.ts"
import { captureStderr } from "./stderr.ts"

type Hook = (event: never) => Promise<void> | void

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out waiting for " + what)), ms)
  })
  try {
    for (;;) {
      if (await Promise.race([check(), timeout])) return
      if (Date.now() > deadline) throw new Error("timed out waiting for " + what)
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  } finally {
    clearTimeout(timer)
  }
}

async function host(
  options: Record<string, unknown> = {},
  directory?: string,
  hangWait = false,
  promptFails = false,
) {
  const hooks: Record<string, Hook> = {}
  const prompts: { sessionID: string; text: string }[] = []
  const interrupts: string[] = []
  const created: unknown[] = []
  const storage = new Map<string, unknown>()
  const queue: unknown[] = []
  let wake: (() => void) | undefined

  const ctx = {
    location: directory ? { project: { directory } } : undefined,
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => void storage.set(key, value),
      remove: async (key: string) => void storage.delete(key),
    },
    tool: { hook: async (name: string, callback: Hook) => void (hooks["tool." + name] = callback) },
    session: {
      hook: async (name: string, callback: Hook) => void (hooks["session." + name] = callback),
      interrupt: async ({ sessionID }: { sessionID: string }) => void interrupts.push(sessionID),
      wait: async () => {
        if (hangWait) await new Promise(() => {})
      },
      prompt: async ({ sessionID, text }: { sessionID: string; text: string }) => {
        if (promptFails) throw new Error("the host refused the prompt")
        prompts.push({ sessionID, text })
      },
      create: async (input: unknown) => {
        created.push(input)
        return { id: "fresh-1" }
      },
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
    options,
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
    queue.push({ id: "e1", created: 0, type: "session.execution.succeeded", data: { sessionID } })
    wake?.()
    await tick()
  }

  return { run, userMessage, idle, prompts, interrupts, created, storage, hooks }
}

async function loop(session: Awaited<ReturnType<typeof host>>) {
  await session.userMessage("make the test suite green")
  await session.run("bash", { command: "npm test" })
  await session.run("bash", { command: "npm test" })
  await session.run("bash", { command: "npm test" })
  await session.run("bash", { command: "npm test" })
  return session.run("bash", { command: "npm test" })
}

test("until ends a check that never settles with its timeout", async () => {
  await assert.rejects(
    until(() => new Promise<boolean>(() => {}), "the stuck check", 40),
    /timed out waiting for the stuck check/,
  )
})

test("a restart whose prompt fails keeps the slate and reports the failure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "unloop-"))
  const stderr = captureStderr()
  try {
    const { run, userMessage } = await host({}, directory, false, true)
    await userMessage("make the test suite green")
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    const blocked = await run("bash", { command: "npm test" })
    assert.match(blocked, /stopped this turn/)

    await until(() => stderr.lines.some((line) => line.includes("[unloop]")), "the failure to be reported")
    assert.match(stderr.lines.join(""), /\[unloop\] the restart of session s1 failed/)

    const raw = JSON.parse(await readFile(statePath(directory, "s1"), "utf8"))
    assert.deepEqual(raw.slate, ["- bash `npm test` > same output (2x)"])
    assert.equal(raw.goal, "make the test suite green")
  } finally {
    stderr.restore()
    await rm(directory, { recursive: true, force: true })
  }
})

test("a session that keeps producing new results writes no state file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "unloop-"))
  try {
    const { run, userMessage } = await host({}, directory, true)
    await userMessage("make the test suite green")
    for (let index = 0; index < 6; index++) {
      await run("bash", { command: `command ${index}` }, `output ${index}`)
    }
    await assert.rejects(readFile(statePath(directory, "s1"), "utf8"), /ENOENT/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("the state is written once a call repeats, without waiting for a block", async () => {
  const directory = await mkdtemp(join(tmpdir(), "unloop-"))
  try {
    const { run, userMessage } = await host({}, directory, true)
    await userMessage("make the test suite green")
    await run("bash", { command: "npm test" }, "FAIL: 1 test")
    await run("bash", { command: "npm test" }, "FAIL: 1 test")

    const raw = await until(
      async () => {
        try {
          return JSON.parse(await readFile(statePath(directory, "s1"), "utf8"))
        } catch {
          return false
        }
      },
      "the state file",
    ).then(() => readFile(statePath(directory, "s1"), "utf8"))
    const state = JSON.parse(raw)
    assert.equal(state.journal.length, 2)
    assert.equal(state.journal[0].result, state.journal[1].result)
    assert.equal(state.slate.length, 0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("a block writes the state at once, even inside the write interval", async () => {
  const directory = await mkdtemp(join(tmpdir(), "unloop-"))
  try {
    const { run, userMessage } = await host({}, directory, true)
    await userMessage("make the test suite green")
    for (let index = 0; index < 3; index++) await run("bash", { command: "npm test" }, "FAIL")
    const blocked = await run("bash", { command: "npm test" }, "FAIL")
    assert.match(blocked, /blocked this call/)

    const raw = await until(
      async () => {
        try {
          return JSON.parse(await readFile(statePath(directory, "s1"), "utf8"))
        } catch {
          return false
        }
      },
      "the state file after the block",
    ).then(() => readFile(statePath(directory, "s1"), "utf8"))
    const state = JSON.parse(raw)
    assert.equal(state.goal, "make the test suite green")
    assert.ok(state.attempts && Object.keys(state.attempts).length > 0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("the state of a session is written when a loop reaches level 3", async () => {
  const directory = await mkdtemp(join(tmpdir(), "unloop-"))
  try {
    const { run, userMessage } = await host({}, directory, true)
    await userMessage("make the test suite green")
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    const blocked = await run("bash", { command: "npm test" })
    assert.match(blocked, /stopped this turn/)

    const raw = JSON.parse(await readFile(statePath(directory, "s1"), "utf8"))
    assert.equal(raw.v, 1)
    assert.equal(raw.goal, "make the test suite green")
    assert.deepEqual(raw.slate, ["- bash `npm test` > same output (2x)"])
    assert.equal(raw.journal.length, 2)
    assert.deepEqual(Object.keys(raw.journal[0]).sort(), ["label", "result", "sig", "summary", "tool"])
    assert.equal(raw.journal[0].tool, "bash")
    assert.equal(raw.journal[0].label, "bash `npm test`")
    assert.equal(raw.journal[0].summary, "same output")
    assert.equal(typeof raw.journal[0].sig, "string")
    assert.equal(typeof raw.journal[0].result, "string")
    assert.equal(typeof raw.attempts["1:" + raw.journal[0].sig], "number")
    assert.equal(raw.relaunches, 1)
    assert.equal(typeof raw.updatedAt, "number")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("the state of a session is kept as a record once the restart is done", async () => {
  const directory = await mkdtemp(join(tmpdir(), "unloop-"))
  try {
    const { run, userMessage } = await host({}, directory)
    await userMessage("make the test suite green")
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    const before = await readFile(statePath(directory, "s1"), "utf8")
    await until(
      async () => (await readFile(statePath(directory, "s1"), "utf8")) !== before,
      "the restart to rewrite the state",
    )

    const raw = JSON.parse(await readFile(statePath(directory, "s1"), "utf8"))
    assert.deepEqual(raw.slate, [])
    assert.equal(raw.goal, "make the test suite green")
    assert.equal(raw.journal.length, 2)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("the state is read back when the memory of the plugin is gone", async () => {
  const directory = await mkdtemp(join(tmpdir(), "unloop-"))
  try {
    const first = await host({}, directory, true)
    await loop(first)
    await until(() => first.interrupts.length === 1, "the first host to abort its turn")

    const second = await host({}, directory)
    await second.idle("s1")
    await until(() => second.prompts.length === 1, "the restart to be injected")
    assert.equal(second.prompts.length, 1)
    assert.equal(second.prompts[0]?.sessionID, "s1")
    assert.match(second.prompts[0]?.text ?? "", /\[unloop\]/)
    assert.match(second.prompts[0]?.text ?? "", /Goal: make the test suite green/)
    assert.match(second.prompts[0]?.text ?? "", /npm test/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("the restart of the same session is the default", async () => {
  const directory = await mkdtemp(join(tmpdir(), "unloop-"))
  try {
    const { run, userMessage, prompts, created } = await host({}, directory)
    await userMessage("make the test suite green")
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await until(() => prompts.length === 1, "the restart to be injected")

    assert.equal(created.length, 0)
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0]?.sessionID, "s1")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("a fresh session takes the place of the restart of the same session", async () => {
  const directory = await mkdtemp(join(tmpdir(), "unloop-"))
  try {
    const { run, userMessage, prompts, created, interrupts } = await host(
      { freshContextRelaunch: true },
      directory,
    )
    await userMessage("make the test suite green")
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await run("bash", { command: "npm test" })
    await until(() => created.length === 1 && prompts.length === 1, "the fresh session to be prompted")

    assert.deepEqual(interrupts, ["s1"])
    assert.equal(created.length, 1)
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0]?.sessionID, "fresh-1")
    assert.match(prompts[0]?.text ?? "", /Goal: make the test suite green/)
    assert.match(prompts[0]?.text ?? "", /npm test/)
    assert.match(prompts[0]?.text ?? "", /step 1/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("the state falls back to the storage when the project directory is not known", async () => {
  const { run, userMessage, storage } = await host({}, undefined, true)
  await userMessage("make the test suite green")
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await until(() => storage.has("relaunch/s1"), "the state to reach the storage")

  const stored = storage.get("relaunch/s1")
  assert.ok(stored)
  const state = stateFromValue(stored)
  assert.equal(state?.v, 1)
  assert.equal(state?.goal, "make the test suite green")
  assert.deepEqual(state?.slate, ["- bash `npm test` > same output (2x)"])
})

test("the state file of a session is written and read", async () => {
  const directory = await mkdtemp(join(tmpdir(), "unloop-"))
  try {
    const engine = new LoopUnblock()
    engine.noteUserMessage("s1", "fix the tests")
    engine.after("s1", { tool: "bash", input: { command: "npm test" } }, "FAIL")
    engine.after("s1", { tool: "bash", input: { command: "npm test" } }, "FAIL")
    engine.before("s1", { tool: "bash", input: { command: "npm test" } })

    const path = await writeState(directory, "s1", engine.state("s1"))
    assert.equal(path, statePath(directory, "s1"))
    const state = await readState(directory, "s1")
    assert.equal(state?.goal, "fix the tests")
    assert.deepEqual(state?.slate, ["- bash `npm test` > FAIL (2x)"])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("a text that is not a state is not a state", () => {
  assert.equal(parseState("not json"), undefined)
  assert.equal(parseState("[]"), undefined)
  assert.equal(parseState('{"v":2,"slate":[]}'), undefined)
  assert.equal(parseState('{"v":1}'), undefined)
  assert.equal(stateFromValue(undefined), undefined)
  assert.equal(stateFromValue({ v: 1, slate: ["- a"], relaunches: 2 })?.relaunches, 2)
})

test("the name of a session cannot leave the state directory", () => {
  assert.equal(statePath("/tmp/project", "../../etc/passwd"), "/tmp/project/.unloop/.._.._etc_passwd.json")
})
