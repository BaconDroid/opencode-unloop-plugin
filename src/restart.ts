/**
 * opencode-unloop-plugin: the restart of a turn.
 *
 * A loop that reaches level 3 aborts the turn and asks the session again, with
 * the goal and the slate of what was tried. The same session is reused, unless
 * `freshContextRelaunch` asks for a new one. Both entries of this module are
 * safe to call twice: a repeated end of turn cannot restart the same turn twice.
 */
import { LoopUnblock, relaunchText } from "./loop-unblock.ts"
import type { Pending } from "./loop-unblock.ts"
import { unloopFailure } from "./log.ts"
import { consumeState, loadGoal, loadState } from "./persist.ts"
import type { Context } from "./context.ts"

/** How long a restart waits for the session to go idle before it goes ahead. */
export const RESTART_WAIT_TIMEOUT_MS = 15_000

export async function abortTurn(ctx: Context, sessionID: string): Promise<void> {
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
export async function restart(
  ctx: Context,
  engine: LoopUnblock,
  directory: string | undefined,
  sessionID: string,
  handled: Map<string, number>,
  agent?: string,
): Promise<void> {
  await abortTurn(ctx, sessionID)
  await waitForIdle(ctx, sessionID)
  await performRestart(ctx, engine, directory, sessionID, handled, agent)
}

/**
 * Waits for the session to go idle, and no longer than the timeout: a wait
 * that never settles would lose the restart silently. A `session.wait` that
 * rejects counts as settled, so a host without a wait gets its restart.
 */
export async function waitForIdle(
  ctx: Context,
  sessionID: string,
  ms: number = RESTART_WAIT_TIMEOUT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    let idle: Promise<void>
    try {
      idle = ctx.session.wait({ sessionID }).then(
        () => undefined,
        () => undefined,
      )
    } catch {
      idle = Promise.resolve()
    }
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        unloopFailure(
          "the session " + sessionID + " did not go idle in " + ms + "ms, the restart goes ahead",
          new Error("session.wait did not settle"),
        )
        resolve()
      }, ms)
      timer.unref?.()
    })
    await Promise.race([idle, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Asks the session again, once. The slate of the memory of the plugin is used
 * when it is there. When it is gone the state on disk takes its place: the
 * file holds the restart that was pending when OpenCode was restarted.
 */
export async function performRestart(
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
  if (await consumeState(ctx, directory, sessionID)) handled.delete(sessionID)
}

type Plan = { text: string; stamp: number }

/**
 * The restart to send and the stamp that tells it apart from the last one. The
 * memory of the plugin goes first, then the state on disk. A pending restart
 * that lost its goal, because the plugin was reloaded, takes the goal of the
 * last user message from the storage.
 */
async function planRestart(
  ctx: Context,
  engine: LoopUnblock,
  directory: string | undefined,
  sessionID: string,
): Promise<Plan | undefined> {
  const relaunch = engine.takeRelaunch(sessionID)
  const state =
    relaunch && relaunch.slate.length > 0 ? undefined : await loadState(ctx, directory, sessionID)
  const pending: Pending | undefined = state && state.slate.length > 0 ? state : relaunch
  if (!pending) return undefined
  const goal = pending.goal ?? (await loadGoal(ctx, sessionID))
  return {
    text: relaunchText({ goal, slate: pending.slate, updatedAt: pending.updatedAt }),
    stamp: pending.updatedAt,
  }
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
