/**
 * opencode-unloop-plugin: the OpenCode 1.x plugin entry.
 *
 * Same detection core as `index.ts`, wired to the 1.x plugin API: the
 * `tool.execute.before` / `tool.execute.after` hooks, the `chat.message` hook
 * for the user goal and the `session.idle` event for the restart. The 1.x
 * hooks do not say whether a call failed, so the `message.part.updated` event
 * reports the failures.
 */
import type { Hooks, PluginInput, PluginOptions } from "@opencode-ai/plugin"
import { unloopFailure } from "./log.ts"
import { LoopUnblock, RELAUNCH_MARKER } from "./loop-unblock.ts"
import { readOptions } from "./options.ts"

const SEEN_LIMIT = 500

export const LoopUnblockV1 = async (
  { client }: PluginInput,
  options?: PluginOptions,
): Promise<Hooks> => {
  const engine = new LoopUnblock(readOptions(options))
  const reported = new Map<string, string>()

  const hooks: Hooks = {
    "tool.execute.before": async (input, output) => {
      const verdict = engine.before(
        input.sessionID,
        { tool: input.tool, input: output.args },
        input.callID,
      )
      if (verdict.kind === "allow") return
      if (verdict.kind === "block" && (verdict.level === 3 || verdict.level === 4)) {
        setTimeout(() => void abortTurn(client, input.sessionID), 0)
      }
      throw new Error(verdict.message)
    },

    "tool.execute.after": async (input, output) => {
      engine.after(
        input.sessionID,
        { tool: input.tool, input: input.args },
        output.output,
        "unknown",
        input.callID,
      )
    },

    "chat.message": async (input, output) => {
      const text = output.parts
        .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
        .map((part) => part.text)
        .join("\n")
      if (!text || text.includes(RELAUNCH_MARKER)) return
      engine.noteUserMessage(input.sessionID, text)
    },

    "experimental.session.compacting": async (input, output) => {
      const tried = engine.triedText(input.sessionID)
      if (!tried) return
      output.context.push(`unloop - already tried, do not repeat:\n${tried}`)
    },

    event: async ({ event }) => {
      if (event.type === "session.idle") {
        const sessionID = event.properties.sessionID
        engine.noteIdle(sessionID)
        const relaunch = engine.takeRelaunch(sessionID)
        if (!relaunch) return
        const body = { parts: [{ type: "text" as const, text: relaunch.text }] }
        if (typeof client.session.promptAsync === "function") {
          await client.session.promptAsync({ path: { id: sessionID }, body })
          return
        }
        await client.session.prompt({ path: { id: sessionID }, body })
        return
      }
      if (event.type === "message.part.updated") {
        const part = event.properties.part
        if (part.type !== "tool") return
        const state = part.state
        if (state.status !== "error" && state.status !== "completed") return
        if (reported.get(part.callID) === state.status) return
        reported.set(part.callID, state.status)
        if (reported.size > SEEN_LIMIT) {
          const oldest = reported.keys().next().value
          if (oldest !== undefined) reported.delete(oldest)
        }
        if (state.status === "error") {
          engine.noteFailure(part.sessionID, { tool: part.tool, input: state.input }, state.error)
          return
        }
        engine.noteSuccess(part.sessionID)
      }
    },
  }

  return hooks
}

async function abortTurn(client: PluginInput["client"], sessionID: string): Promise<void> {
  try {
    await client.session.abort({ path: { id: sessionID } })
  } catch (error) {
    unloopFailure("the interruption of session " + sessionID + " failed", error)
  }
}

export default LoopUnblockV1
export { LoopUnblock, RELAUNCH_MARKER }
