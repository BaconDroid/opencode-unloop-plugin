import assert from "node:assert/strict"
import { test } from "node:test"
import plugin from "../src/index.ts"
import { LoopUnblock } from "../src/loop-unblock.ts"
import { captureStderr } from "./stderr.ts"

type Hook = (event: never) => Promise<void> | void

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

const BLOCK = "alpha bravo charlie "

async function host(
  options: Record<string, unknown> = {},
  syntheticFails = false,
  hangingSessions: string[] = [],
) {
  const hooks: Record<string, Hook> = {}
  const steers: { sessionID: string; text: string; delivery?: string; resume?: boolean }[] = []
  const queue: unknown[] = []
  let wake: (() => void) | undefined

  const ctx = {
    tool: { hook: async (name: string, callback: Hook) => void (hooks["tool." + name] = callback) },
    session: {
      hook: async (name: string, callback: Hook) => void (hooks["session." + name] = callback),
      interrupt: async () => {},
      wait: async () => {},
      prompt: async () => {},
      synthetic: async (input: { sessionID: string; text: string; delivery?: string; resume?: boolean }) => {
        steers.push(input)
        if (hangingSessions.includes(input.sessionID)) await new Promise(() => {})
        if (syntheticFails) throw new Error("the host refused the steer")
        return { id: "synthetic-1" }
      },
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

  async function reasoning(text: string, sessionID = "s1", messageID = "m1") {
    queue.push({
      id: "e1",
      created: 0,
      type: "session.reasoning.delta",
      data: { sessionID, assistantMessageID: messageID, ordinal: 0, delta: text },
    })
    wake?.()
    await tick()
  }

  return { reasoning, steers, hooks }
}

test("reasoning that repeats itself is detected", () => {
  const engine = new LoopUnblock({ reasoningLoop: { chunkSize: 20 } })
  assert.equal(engine.noteReasoning("s1", "m1", 0, BLOCK.repeat(3)), undefined)
  const loop = engine.noteReasoning("s1", "m1", 0, BLOCK)
  assert.ok(loop)
  assert.equal(loop.similarity, 1)
  assert.equal(loop.consecutive, 3)
  assert.equal(loop.cut, 0)
})

test("reasoning that moves on is not a loop", () => {
  const engine = new LoopUnblock({ reasoningLoop: { chunkSize: 20 } })
  const text = "alpha bravo charlie delta echo foxtrot golf hotel india juliet "
  assert.equal(engine.noteReasoning("s1", "m1", 0, text.repeat(4)), undefined)
})

test("the chunks of 600 characters are the default", () => {
  const engine = new LoopUnblock()
  const block = BLOCK.repeat(30)
  assert.equal(block.length, 600)
  assert.equal(engine.noteReasoning("s1", "m1", 0, block.repeat(3)), undefined)
  const loop = engine.noteReasoning("s1", "m1", 0, block)
  assert.ok(loop)
  assert.equal(loop.similarity, 1)
})

test("the threshold and the number of pairs are options", () => {
  const engine = new LoopUnblock({ reasoningLoop: { chunkSize: 20, consecutive: 2 } })
  assert.ok(engine.noteReasoning("s1", "m1", 0, BLOCK.repeat(3)))

  const nearly = "alpha bravo charlie alpha bravo charlie!"
  const strict = new LoopUnblock({ reasoningLoop: { chunkSize: 20, threshold: 0.9 } })
  assert.equal(strict.noteReasoning("s1", "m1", 0, nearly.repeat(4)), undefined)
  const loose = new LoopUnblock({ reasoningLoop: { chunkSize: 20, threshold: 0.3 } })
  assert.ok(loose.noteReasoning("s1", "m1", 0, nearly.repeat(4)))
})

test("the guard can be turned off", () => {
  const engine = new LoopUnblock({ reasoningLoop: { enabled: false } })
  assert.equal(engine.noteReasoning("s1", "m1", 0, BLOCK.repeat(8)), undefined)
  assert.equal(engine.claimReasoningIntervention("s1"), false)
})

test("a turn may spend two steering interventions, and they are apart", () => {
  let clock = 0
  const engine = new LoopUnblock({ now: () => clock })
  assert.equal(engine.claimReasoningIntervention("s1"), true)
  clock = 1000
  assert.equal(engine.claimReasoningIntervention("s1"), false)
  clock = 6000
  assert.equal(engine.claimReasoningIntervention("s1"), true)
  clock = 12000
  assert.equal(engine.claimReasoningIntervention("s1"), false)
  assert.equal(engine.relaunchCount("s1"), 2)
})

test("a new user message gives the steering budget back", () => {
  let clock = 0
  const engine = new LoopUnblock({ now: () => clock })
  assert.equal(engine.claimReasoningIntervention("s1"), true)
  clock = 6000
  assert.equal(engine.claimReasoningIntervention("s1"), true)
  clock = 12000
  assert.equal(engine.claimReasoningIntervention("s1"), false)
  engine.noteUserMessage("s1", "a new goal")
  assert.equal(engine.claimReasoningIntervention("s1"), true)
})

test("the steering spends the restart budget, so a repeated loop ends at level 4", () => {
  let clock = 0
  const engine = new LoopUnblock({ now: () => clock })
  const bash = { tool: "bash", input: { command: "npm test" } }

  assert.equal(engine.claimReasoningIntervention("s1"), true)
  clock = 6000
  assert.equal(engine.claimReasoningIntervention("s1"), true)
  clock = 20000

  engine.after("s1", bash, "FAIL")
  engine.after("s1", bash, "FAIL")
  assert.equal(engine.before("s1", bash).kind === "block" ? 1 : 0, 1)
  assert.equal(engine.before("s1", bash).kind === "block" ? 2 : 0, 2)
  const third = engine.before("s1", bash)
  assert.equal(third.kind === "block" ? third.level : 0, 4)
})

test("a steering and a restart do not happen in the same breath", () => {
  let clock = 0
  const engine = new LoopUnblock({ now: () => clock })
  const bash = { tool: "bash", input: { command: "npm test" } }

  assert.equal(engine.claimReasoningIntervention("s1"), true)
  clock = 1000

  engine.after("s1", bash, "FAIL")
  engine.after("s1", bash, "FAIL")
  assert.equal(engine.before("s1", bash).kind === "block" ? 1 : 0, 1)
  assert.equal(engine.before("s1", bash).kind === "block" ? 2 : 0, 2)
  const third = engine.before("s1", bash)
  assert.equal(third.kind === "block" ? third.level : 0, 2)
  assert.equal(engine.relaunchCount("s1"), 1)
  assert.equal(engine.takeRelaunch("s1"), undefined)
})

test("a released intervention gives the budget back", () => {
  let clock = 0
  const engine = new LoopUnblock({ now: () => clock })
  assert.equal(engine.claimReasoningIntervention("s1"), true)
  assert.equal(engine.relaunchCount("s1"), 1)

  engine.releaseReasoningIntervention("s1")
  assert.equal(engine.relaunchCount("s1"), 0)
  assert.equal(engine.claimReasoningIntervention("s1"), true)
  assert.equal(engine.claimReasoningIntervention("s1"), false)
})

test("a steer that fails does not spend the budget", async () => {
  const stderr = captureStderr()
  try {
    const { reasoning, steers } = await host({ reasoningLoop: { chunkSize: 20 } }, true)
    await reasoning(BLOCK.repeat(4))
    assert.equal(steers.length, 1)
    await reasoning(BLOCK.repeat(4))
    assert.equal(steers.length, 2)
    await reasoning(BLOCK.repeat(4))
    assert.equal(steers.length, 3)
    assert.match(stderr.lines.join(""), /\[unloop\] the reasoning steer of session s1 failed/)
  } finally {
    stderr.restore()
  }
})

test("a repeated reasoning is steered with a synthetic message", async () => {
  const { reasoning, steers } = await host({ reasoningLoop: { chunkSize: 20 } })
  await reasoning(BLOCK.repeat(2))
  assert.equal(steers.length, 0)
  await reasoning(BLOCK.repeat(2))
  assert.equal(steers.length, 1)
  assert.equal(steers[0]?.sessionID, "s1")
  assert.equal(steers[0]?.delivery, "steer")
  assert.equal(steers[0]?.resume, true)
  assert.match(steers[0]?.text ?? "", /\[unloop\]/)
  assert.match(steers[0]?.text ?? "", /repeats itself/)
})

test("a turn is steered at most twice", async () => {
  const { reasoning, steers } = await host({ reasoningLoop: { chunkSize: 20 } })
  await reasoning(BLOCK.repeat(4))
  await reasoning(BLOCK.repeat(4))
  assert.equal(steers.length, 1)
  await reasoning(BLOCK.repeat(4))
  assert.equal(steers.length, 1)
})

test("a steer that never settles does not stall the other sessions", async () => {
  const { reasoning, steers } = await host({ reasoningLoop: { chunkSize: 20 } }, false, ["a"])

  await reasoning(BLOCK.repeat(4), "a")
  await reasoning(BLOCK.repeat(4), "b")

  assert.deepEqual(
    steers.map((steer) => steer.sessionID),
    ["a", "b"],
  )
})

test("the guard can be turned off in the config", async () => {
  const { reasoning, steers } = await host({ reasoningLoop: { enabled: false, chunkSize: 20 } })
  await reasoning(BLOCK.repeat(8))
  assert.equal(steers.length, 0)
})
