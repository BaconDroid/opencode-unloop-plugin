import assert from "node:assert/strict"
import { test } from "node:test"
import plugin from "../src/index.ts"
import { LoopUnblock, prunePoisonedText } from "../src/loop-unblock.ts"

type Hook = (event: never) => Promise<void> | void

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

const MARKER = "\n[loop-unblock] the repeated output above was cut to break the loop.\n"

async function host(options: Record<string, unknown> = {}) {
  const hooks: Record<string, Hook> = {}
  const prompts: { sessionID: string; text: string }[] = []

  const ctx = {
    tool: { hook: async (name: string, callback: Hook) => void (hooks["tool." + name] = callback) },
    session: {
      hook: async (name: string, callback: Hook) => void (hooks["session." + name] = callback),
      interrupt: async () => {},
      wait: async () => {},
      prompt: async ({ sessionID, text }: { sessionID: string; text: string }) => void prompts.push({ sessionID, text }),
    },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          for (;;) await new Promise<void>(() => {})
        },
      }),
    },
    options,
  }

  await plugin.setup(ctx as never)

  let id = 0
  async function run(tool: string, input: unknown, result: unknown = "same output") {
    const event = { tool, sessionID: "s1", input, id: "call" + ++id, agent: "build", messageID: "m1", codemode: false }
    try {
      await hooks["tool.execute.before"]!(event as never)
    } catch (error) {
      return "BLOCKED: " + (error as Error).message
    }
    await hooks["tool.execute.after"]!({ ...event, status: "completed", result: { output: result } } as never)
    return "ran"
  }

  async function context(messages: unknown[]) {
    await hooks["session.context"]!({ sessionID: "s1", messages } as never)
  }

  return { run, context, hooks, prompts }
}

test("a loop that reaches level 3 marks the repeated output", () => {
  const engine = new LoopUnblock({ pruneEnabled: true })
  const bash = { tool: "bash", input: { command: "npm test" } }
  engine.after("s1", bash, "FAIL: 2 tests failed")
  engine.after("s1", bash, "FAIL: 2 tests failed")
  engine.before("s1", bash)
  engine.before("s1", bash)
  engine.before("s1", bash)

  const marks = engine.poisonMarks("s1")
  assert.equal(marks.length, 1)
  assert.equal(marks[0]?.fingerprint, "FAIL: 2 tests failed")
  assert.equal(marks[0]?.label, "bash `npm test`")
})

test("the marking is off by default", () => {
  const engine = new LoopUnblock()
  const bash = { tool: "bash", input: { command: "npm test" } }
  engine.after("s1", bash, "FAIL")
  engine.after("s1", bash, "FAIL")
  engine.before("s1", bash)
  engine.before("s1", bash)
  engine.before("s1", bash)
  assert.deepEqual(engine.poisonMarks("s1"), [])
})

test("the marked region is cut out of the text and the marker takes its place", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "run the tests" }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "the tests fail" },
        { type: "tool-result", text: "FAIL: 2 tests failed\nmore output\n" },
      ],
    },
  ]
  const marks = [{ fingerprint: "FAIL: 2 tests failed", label: "bash `npm test`", sig: "sig-1" }]
  const pruned = prunePoisonedText(messages, marks, MARKER)

  assert.equal(pruned, 1)
  const text = (messages[1] as { content: { text: string }[] }).content[1]!.text
  assert.equal(text, MARKER)
  assert.equal(marks[0]?.fingerprint, "")
})

test("the output of a tool call is cut out of the context too", () => {
  const messages = [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "call-1",
          name: "shell",
          result: { type: "text", value: "FAIL: 2 tests failed\nmore output\n" },
        },
      ],
    },
  ]
  const marks = [{ fingerprint: "FAIL: 2 tests failed", label: "bash `npm test`", sig: "sig-1" }]
  assert.equal(prunePoisonedText(messages, marks, MARKER), 1)
  const part = (messages[0] as { content: { result: { value: string } }[] }).content[0]!
  assert.equal(part.result.value, MARKER)
})

test("a text that does not hold the fingerprint is left alone", () => {
  const messages = [{ role: "assistant", content: [{ type: "text", text: "something else" }] }]
  const marks = [{ fingerprint: "FAIL: 2 tests failed", label: "bash", sig: "sig-1" }]
  assert.equal(prunePoisonedText(messages, marks, MARKER), 0)
  assert.equal((messages[0] as { content: { text: string }[] }).content[0]!.text, "something else")
})

test("the context of a session is pruned when the loop reaches level 3", async () => {
  const { run, context } = await host({ pruneEnabled: true })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await tick()

  const messages = [
    { role: "assistant", content: [{ type: "text", text: "same output\nand more" }] },
  ]
  await context(messages)
  const text = (messages[0] as { content: { text: string }[] }).content[0]!.text
  assert.match(text, /\[loop-unblock\] the repeated output above was cut/)
  assert.equal(text.includes("same output"), false)
})

test("the context is left alone when the pruning is off", async () => {
  const { run, hooks } = await host()
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await run("bash", { command: "npm test" })
  await tick()

  assert.equal(hooks["session.context"], undefined)
})
