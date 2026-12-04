/**
 * opencode-unloop-plugin: what the plugin reads from the host context.
 *
 * The plugin context carries more than the plugin uses. These helpers narrow it
 * to the few things the rest of the code needs, and answer the two questions
 * that are asked on every tool call: which directory the project is in, and
 * whether the session runs as a subagent.
 */
import type { Plugin } from "@opencode/plugin"

export type Context = Parameters<Plugin.Plugin["setup"]>[0]

export type Storage = {
  get: (key: string) => Promise<unknown>
  set: (key: string, value: unknown) => Promise<void>
}

const MAX_PARENT_LOOKUPS = 500

export function projectDirectory(ctx: Context): string | undefined {
  const directory = ctx.location?.project?.directory
  return typeof directory === "string" && directory.length > 0 ? directory : undefined
}

/**
 * True when the host reports a parent session for this one: the call runs in a
 * subagent. The answer never changes, so it is looked up once, and a lookup
 * that fails counts as an orchestrator: a session is never mistaken for a
 * child.
 */
export async function isChildSession(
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

export function storageOf(ctx: Context): Storage | undefined {
  const storage = ctx.storage as Storage | undefined
  if (!storage || typeof storage.get !== "function" || typeof storage.set !== "function") return undefined
  return storage
}
