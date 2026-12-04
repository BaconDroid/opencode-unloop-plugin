/**
 * opencode-unloop-plugin: the state of a session, as the plugin keeps it.
 *
 * The state file is the memory a process change would otherwise lose: the
 * journal of the calls, the goal and the slate of the restart that was pending.
 * The file is written to `.unloop/<sessionID>.json` when the project directory
 * is known, and to the plugin storage under `relaunch/<sessionID>` when it is
 * not.
 */
import { goalFromValue, goalKey, parseState, readState, stateFromValue, storageKey, writeState } from "./state.ts"
import type { Context } from "./context.ts"
import type { LoopState } from "./loop-unblock.ts"
import { storageOf } from "./context.ts"

export async function saveState(
  ctx: Context,
  engine: { state: (sessionID: string) => LoopState },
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

export async function loadState(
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

/**
 * Keeps the goal of the last user message where a reload of the plugin still
 * finds it: the plugin is rebuilt on every file change of its own install, and
 * the restart that follows would otherwise read an empty memory.
 */
export async function saveGoal(ctx: Context, sessionID: string, goal: string): Promise<void> {
  const storage = storageOf(ctx)
  if (!storage) return
  try {
    await storage.set(goalKey(sessionID), { goal, at: Date.now() })
  } catch {}
}

export async function loadGoal(ctx: Context, sessionID: string): Promise<string | undefined> {
  const storage = storageOf(ctx)
  if (!storage) return undefined
  try {
    return goalFromValue(await storage.get(goalKey(sessionID)))?.goal
  } catch {
    return undefined
  }
}

/**
 * The state of a session keeps the slate of the restart that was pending. The
 * slate is empty once the restart was done: the rest of the state stays, as
 * the record of the loop. False when the state could not be written, so the
 * claim of this restart stays and a repeated end of turn cannot restart again.
 */
export async function consumeState(
  ctx: Context,
  directory: string | undefined,
  sessionID: string,
): Promise<boolean> {
  try {
    if (directory) {
      const state = await readState(directory, sessionID)
      if (state) await writeState(directory, sessionID, { ...state, slate: [], updatedAt: Date.now() })
      return true
    }
    const storage = storageOf(ctx)
    if (!storage) return true
    const value = await storage.get(storageKey(sessionID))
    const state = typeof value === "string" ? parseState(value) : stateFromValue(value)
    if (state) await storage.set(storageKey(sessionID), { ...state, slate: [], updatedAt: Date.now() })
    return true
  } catch {
    return false
  }
}
