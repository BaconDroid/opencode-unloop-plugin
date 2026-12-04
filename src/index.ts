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
 *
 * The pieces this entry composes live beside it: `context.ts` narrows the host
 * context, `persist.ts` owns the state of a session and `restart.ts` the
 * restart of a turn.
 */
import type { Plugin } from "@opencode/plugin"
import { LoopUnblock, RELAUNCH_MARKER, prunePoisonedText } from "./loop-unblock.ts"
import type { ReasoningLoop } from "./loop-unblock.ts"
import { isChildSession, projectDirectory } from "./context.ts"
import type { Context } from "./context.ts"
import { unloopFailure } from "./log.ts"
import { readOptions } from "./options.ts"
import { loadState, saveGoal, saveState } from "./persist.ts"
import { abortTurn, performRestart, restart } from "./restart.ts"

const PRUNE_MARKER = "\n[unloop] the repeated output above was cut to break the loop.\n"

/** The least time between two writes of the state of a session. */
const SAVE_INTERVAL_MS = 15_000

const plugin: Plugin.Plugin = {
  id: "unloop",

  setup: async (ctx) => {
    const options = readOptions(ctx.options)
    const engine = new LoopUnblock(options)
    const abort = new AbortController()
    const directory = projectDirectory(ctx)
    const handled = new Map<string, number>()
    const parents = new Map<string, Promise<boolean>>()
    const hydrated = new Set<string>()
    const lastSaved = new Map<string, number>()
    const writes = new Map<string, Promise<void>>()

    /**
     * Queues a write of the state of a session. The writes of one session run
     * in the order they were asked for, and the snapshot is taken when the
     * write runs, so the file never ends up holding an older state.
     */
    const enqueueSave = (sessionID: string): Promise<void> => {
      const previous = writes.get(sessionID) ?? Promise.resolve()
      const next = previous
        .then(() => saveState(ctx, engine, directory, sessionID))
        .catch(() => {})
      writes.set(sessionID, next)
      return next
    }

    /**
     * Loads a session from where the last process left it. The plugin is
     * rebuilt when its own files change, and two host processes can share a
     * session, so the journal cannot live in memory alone.
     */
    const hydrate = async (sessionID: string): Promise<void> => {
      if (hydrated.has(sessionID)) return
      hydrated.add(sessionID)
      const state = await loadState(ctx, directory, sessionID)
      if (state) engine.restore(sessionID, state)
    }

    /** Writes the state of a session, at most once per interval, and only once a call has repeated. */
    const persistSoon = (sessionID: string, force = false): void => {
      if (!force && !engine.hasRepetition(sessionID)) return
      const now = Date.now()
      if (!force && now - (lastSaved.get(sessionID) ?? 0) < SAVE_INTERVAL_MS) return
      lastSaved.set(sessionID, now)
      void enqueueSave(sessionID)
    }

    await ctx.tool.hook("execute.before", async (event) => {
      await hydrate(event.sessionID)
      if (await isChildSession(ctx, parents, event.sessionID)) engine.noteChild(event.sessionID)
      const verdict = engine.before(
        event.sessionID,
        { tool: event.tool, input: event.input },
        event.id,
      )
      if (verdict.kind === "allow") return
      if (verdict.kind === "block" && verdict.level === 3) {
        await enqueueSave(event.sessionID)
        setTimeout(() => {
          void restart(ctx, engine, directory, event.sessionID, handled, event.agent).catch((error) =>
            unloopFailure("the restart of session " + event.sessionID + " failed", error),
          )
        }, 0)
      } else if (verdict.kind === "block" && verdict.level === 4) {
        setTimeout(() => void abortTurn(ctx, event.sessionID), 0)
      } else {
        persistSoon(event.sessionID, true)
      }
      throw new Error(verdict.message)
    })

    await ctx.tool.hook("execute.after", async (event) => {
      await hydrate(event.sessionID)
      const failed = event.status === "error"
      const result = failed ? event.error : event.result
      engine.after(
        event.sessionID,
        { tool: event.tool, input: event.input },
        result,
        failed ? "error" : "completed",
        event.id,
      )
      persistSoon(event.sessionID)
    })

    await ctx.session.hook("prompt", async (event) => {
      const text = event.prompt?.text ?? ""
      if (!text || text.includes(RELAUNCH_MARKER)) return
      await hydrate(event.sessionID)
      const goal = engine.noteUserMessage(event.sessionID, text)
      if (goal) await saveGoal(ctx, event.sessionID, goal)
    })

    if (options.pruneEnabled) {
      await ctx.session.hook("context", async (event) => {
        await hydrate(event.sessionID)
        const marks = engine.poisonMarks(event.sessionID)
        if (marks.length === 0) return
        try {
          prunePoisonedText(event.messages, marks, PRUNE_MARKER)
        } catch {}
      })
    }

    await ctx.session.hook("compaction", async (event) => {
      await hydrate(event.sessionID)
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
          void steer(ctx, data.sessionID, steerText(loop)).catch((error) => {
            engine.releaseReasoningIntervention(data.sessionID)
            unloopFailure("the reasoning steer of session " + data.sessionID + " failed", error)
          })
          continue
        }
        const sessionID = event.data?.sessionID
        if (!sessionID) continue
        engine.noteIdle(sessionID)
        void performRestart(ctx, engine, directory, sessionID, handled).catch((error) =>
          unloopFailure("the restart of session " + sessionID + " failed", error),
        )
      }
    })()

    return () => {
      abort.abort()
    }
  },
}

/** Sends the steering message. The caller does not await it: a slow host must not delay the other sessions. */
async function steer(ctx: Context, sessionID: string, text: string): Promise<void> {
  await ctx.session.synthetic({ sessionID, text, delivery: "steer", resume: true })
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

export { RESTART_WAIT_TIMEOUT_MS } from "./restart.ts"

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
