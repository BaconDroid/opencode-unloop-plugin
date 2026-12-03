/**
 * opencode-unloop-plugin: the OpenCode 2.x plugin entry.
 *
 * Wires the detection core to the 2.x plugin API: `tool.hook` for the calls,
 * `session.interrupt` to abort a turn, `session.prompt` to restart it and the
 * events of the end of a turn to know when the session is ready for that
 * restart. The `session.usage.updated` event carries the token counts of a
 * session. The `session.reasoning.delta` event carries the thinking of the
 * model: a repeated reasoning is steered with `session.synthetic`, and the
 * `session.context` hook prunes the repeated output of the context.
 */
import type { Plugin } from "@opencode/plugin"
import { LoopUnblock, RELAUNCH_MARKER, prunePoisonedText, relaunchText } from "./loop-unblock.ts"
import type { LoopState, ReasoningLoop } from "./loop-unblock.ts"
import { unloopFailure } from "./log.ts"
import { readOptions } from "./options.ts"
import { parseState, readState, stateFromValue, storageKey, writeState } from "./state.ts"

type Context = Parameters<Plugin.Plugin["setup"]>[0]

type Storage = {
  get: (key: string) => Promise<unknown>
  set: (key: string, value: unknown) => Promise<void>
}

const PRUNE_MARKER = "\n[unloop] the repeated output above was cut to break the loop.\n"

const MAX_PARENT_LOOKUPS = 500

const plugin: Plugin.Plugin = {
  id: "unloop",

  setup: async (ctx) => {
    const options = readOptions(ctx.options)
    const engine = new LoopUnblock(options)
    const abort = new AbortController()
    const directory = projectDirectory(ctx)
    const handled = new Map<string, number>()
    const parents = new Map<string, Promise<boolean>>()

    await ctx.tool.hook("execute.before", async (event) => {
      if (await isChildSession(ctx, parents, event.sessionID)) engine.noteChild(event.sessionID)
      const verdict = engine.before(
        event.sessionID,
        { tool: event.tool, input: event.input },
        event.id,
      )
      if (verdict.kind === "allow") return
      if (verdict.kind === "block" && verdict.level === 3) {
        await saveState(ctx, engine, directory, event.sessionID)
        setTimeout(() => void restart(ctx, engine, directory, event.sessionID, handled, event.agent), 0)
      } else if (verdict.kind === "block" && verdict.level === 4) {
        setTimeout(() => void abortTurn(ctx, event.sessionID), 0)
      }
      throw new Error(verdict.message)
    })

    await ctx.tool.hook("execute.after", async (event) => {
      const failed = event.status === "error"
      const result = failed ? event.error : event.result
      engine.after(
        event.sessionID,
        { tool: event.tool, input: event.input },
        result,
        failed ? "error" : "completed",
        event.id,
      )
    })

    await ctx.session.hook("prompt", async (event) => {
      const text = event.prompt?.text ?? ""
      if (!text || text.includes(RELAUNCH_MARKER)) return
      engine.noteUserMessage(event.sessionID, text)
    })

    if (options.pruneEnabled) {
      await ctx.session.hook("context", async (event) => {
        const marks = engine.poisonMarks(event.sessionID)
        if (marks.length === 0) return
        try {
          if (prunePoisonedText(event.messages, marks, PRUNE_MARKER) > 0) {
            engine.clearPoisonMarks(event.sessionID)
          }
        } catch {}
      })
    }

    await ctx.session.hook("compaction", async (event) => {
      const tried = engine.triedText(event.sessionID)
      if (!tried) return
      event.system.push({ type: "text", text: `unloop - already tried, do not repeat:\n${tried}` })
    })

    void (async () => {
      const events = ctx.event.subscribe({
        // The end of a turn is the idle signal of OpenCode 2.x: `session.idle`
        // is not published by 2.4.2 any more, and the `experimental.idle` hook
        // does not run after an interruption.
        types: [
          "session.idle",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.usage.updated",
          "session.reasoning.delta",
        ],
        signal: abort.signal,
      })
      for await (const event of events) {
        if (event.type === "session.usage.updated") {
          engine.noteUsage(event.data.sessionID, event.data.tokens)
          continue
        }
        if (event.type === "session.reasoning.delta") {
          const data = event.data
          const loop = engine.noteReasoning(data.sessionID, data.assistantMessageID, data.ordinal, data.delta)
          if (!loop) continue
          if (!engine.claimReasoningIntervention(data.sessionID)) continue
          try {
            await ctx.session.synthetic({
              sessionID: data.sessionID,
              text: steerText(loop),
              delivery: "steer",
              resume: true,
            })
          } catch (error) {
            engine.releaseReasoningIntervention(data.sessionID)
            unloopFailure("the reasoning steer of session " + data.sessionID + " failed", error)
          }
          continue
        }
        const sessionID = event.data?.sessionID
        if (!sessionID) continue
        engine.noteIdle(sessionID)
        await performRestart(ctx, engine, directory, sessionID, handled)
      }
    })()

    return () => {
      abort.abort()
    }
  },
}

function projectDirectory(ctx: Context): string | undefined {
  const directory = ctx.location?.project?.directory
  return typeof directory === "string" && directory.length > 0 ? directory : undefined
}

/**
 * True when the host reports a parent session for this one: the call runs in a
 * subagent. The answer never changes, so it is looked up once, and a lookup
 * that fails counts as an orchestrator: a session is never mistaken for a
 * child.
 */
async function isChildSession(
  ctx: Context,
  parents: Map<string, Promise<boolean>>,
  sessionID: string,
): Promise<boolean> {
  let known = parents.get(sessionID)
  if (!known) {
    known = resolveParent(ctx, sessionID)
    parents.set(sessionID, known)
    if (parents.size > MAX_PARENT_LOOKUPS) parents.delete(parents.keys().next().value!)
  } else {
    parents.delete(sessionID)
    parents.set(sessionID, known)
  }
  return known
}

async function resolveParent(ctx: Context, sessionID: string): Promise<boolean> {
  if (typeof ctx.session.get !== "function") return false
  try {
    const info = await ctx.session.get({ sessionID })
    const parentID: string | undefined = info?.parentID
    return typeof parentID === "string" && parentID.length > 0
  } catch {
    return false
  }
}

function storageOf(ctx: Context): Storage | undefined {
  const storage = ctx.storage as Storage | undefined
  if (!storage || typeof storage.get !== "function" || typeof storage.set !== "function") return undefined
  return storage
}

async function saveState(
  ctx: Context,
  engine: LoopUnblock,
  directory: string | undefined,
  sessionID: string,
): Promise<void> {
  const state = engine.state(sessionID)
  try {
    if (directory) {
      await writeState(directory, sessionID, state)
      return
    }
    const storage = storageOf(ctx)
    if (storage) await storage.set(storageKey(sessionID), JSON.parse(JSON.stringify(state)))
  } catch {}
}

async function loadState(
  ctx: Context,
  directory: string | undefined,
  sessionID: string,
): Promise<LoopState | undefined> {
  if (directory) {
    const state = await readState(directory, sessionID)
    if (state) return state
  }
  const storage = storageOf(ctx)
  if (!storage) return undefined
  try {
    const value = await storage.get(storageKey(sessionID))
    if (typeof value === "string") return parseState(value)
    return stateFromValue(value)
  } catch {
    return undefined
  }
}

async function abortTurn(ctx: Context, sessionID: string): Promise<void> {
  try {
    await ctx.session.interrupt({ sessionID })
  } catch (error) {
    unloopFailure("the interruption of session " + sessionID + " failed", error)
  }
}

/**
 * Restarts the turn. The same session is asked again, with the goal and the
 * slate of what was tried. With `freshContextRelaunch` a new session takes
 * the place of the old one.
 */
async function restart(
  ctx: Context,
  engine: LoopUnblock,
  directory: string | undefined,
  sessionID: string,
  handled: Map<string, number>,
  agent?: string,
): Promise<void> {
  await abortTurn(ctx, sessionID)
  try {
    await ctx.session.wait({ sessionID })
  } catch {}
  await performRestart(ctx, engine, directory, sessionID, handled, agent)
}

/**
 * Asks the session again, once. The slate of the memory of the plugin is used
 * when it is there. When it is gone the state on disk takes its place: the
 * file holds the restart that was pending when OpenCode was restarted.
 */
async function performRestart(
  ctx: Context,
  engine: LoopUnblock,
  directory: string | undefined,
  sessionID: string,
  handled: Map<string, number>,
  agent?: string,
): Promise<void> {
  engine.clearLiveCalls(sessionID)
  const plan = await planRestart(ctx, engine, directory, sessionID)
  if (!plan) return
  if (!claim(handled, sessionID, plan.stamp)) return
  if (engine.usesFreshContext) {
    const fresh = await createSession(ctx, agent)
    if (!fresh) return
    if (!(await promptText(ctx, fresh, plan.text))) return
  } else {
    if (!(await promptText(ctx, sessionID, plan.text))) return
  }
  await consumeState(ctx, directory, sessionID)
}

type Plan = { text: string; stamp: number }

async function planRestart(
  ctx: Context,
  engine: LoopUnblock,
  directory: string | undefined,
  sessionID: string,
): Promise<Plan | undefined> {
  const relaunch = engine.takeRelaunch(sessionID)
  if (relaunch && relaunch.slate.length > 0) return { text: relaunch.text, stamp: relaunch.updatedAt }
  const state = await loadState(ctx, directory, sessionID)
  if (state && state.slate.length > 0) return { text: relaunchText(state), stamp: state.updatedAt }
  if (relaunch) return { text: relaunch.text, stamp: relaunch.updatedAt }
  return undefined
}

/** True when this restart was not done yet. */
function claim(handled: Map<string, number>, sessionID: string, stamp: number): boolean {
  if (handled.get(sessionID) === stamp) return false
  handled.set(sessionID, stamp)
  return true
}

/**
 * Asks the session again. False when the host refused the prompt: the turn was
 * already aborted and no restart arrived, so the slate of the restart must stay
 * where it is instead of being emptied.
 */
async function promptText(ctx: Context, sessionID: string, text: string): Promise<boolean> {
  try {
    await ctx.session.prompt({ sessionID, text })
    return true
  } catch (error) {
    unloopFailure("the restart of session " + sessionID + " failed", error)
    return false
  }
}

/**
 * The state of a session keeps the slate of the restart that was pending. The
 * slate is empty once the restart was done: the rest of the state stays, as
 * the record of the loop.
 */
async function consumeState(
  ctx: Context,
  directory: string | undefined,
  sessionID: string,
): Promise<void> {
  try {
    if (directory) {
      const state = await readState(directory, sessionID)
      if (state) await writeState(directory, sessionID, { ...state, slate: [], updatedAt: Date.now() })
      return
    }
    const storage = storageOf(ctx)
    if (!storage) return
    const value = await storage.get(storageKey(sessionID))
    const state = typeof value === "string" ? parseState(value) : stateFromValue(value)
    if (state) await storage.set(storageKey(sessionID), { ...state, slate: [], updatedAt: Date.now() })
  } catch {}
}

async function createSession(ctx: Context, agent?: string): Promise<string | undefined> {
  try {
    const created = await ctx.session.create(agent ? { agent } : {})
    return created.id
  } catch {
    try {
      const created = await ctx.session.create({})
      return created.id
    } catch {
      return undefined
    }
  }
}

function steerText(loop: ReasoningLoop): string {
  return [
    `${RELAUNCH_MARKER} Your reasoning repeats itself: ${loop.consecutive} chunks of your thinking in a row look the same (similarity ${loop.similarity.toFixed(2)}).`,
    "",
    "Stop thinking in circles. Do one of these now:",
    "- answer the user with what you already know,",
    "- name the one next step and do it,",
    "- say what you are stuck on and ask the user.",
  ].join("\n")
}

export default plugin
export { LoopUnblock, RELAUNCH_MARKER }
export type {
  LoopState,
  Pending,
  PoisonMark,
  ReasoningLoop,
  ReasoningLoopOptions,
} from "./loop-unblock.ts"
export { replay, replayFile, ReplayError } from "./replay.ts"
export type { ReplayEvent, ReplayStep } from "./replay.ts"
