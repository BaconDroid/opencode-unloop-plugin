/**
 * opencode-unloop-plugin: reads the plugin options.
 *
 * The options come from the `plugin` section of `opencode.json`. Unknown keys
 * are ignored and a value that is not a number falls back to the default, so a
 * typo in the config never stops OpenCode from starting.
 */
import type { Options, ReasoningLoopOptions } from "./loop-unblock.ts"

function count(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined
  return value
}

function flag(value: unknown): boolean | undefined {
  if (typeof value !== "boolean") return undefined
  return value
}

function ratio(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) return undefined
  return value
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function reasoning(input: unknown): ReasoningLoopOptions | undefined {
  const values = record(input)
  if (!values) return undefined
  const enabled = flag(values.enabled)
  const threshold = ratio(values.threshold)
  const consecutive = count(values.consecutive)
  const chunkSize = count(values.chunkSize)
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(threshold === undefined ? {} : { threshold }),
    ...(consecutive === undefined ? {} : { consecutive }),
    ...(chunkSize === undefined ? {} : { chunkSize }),
  }
}

/** Reads the options of the plugin. */
export function readOptions(input: Record<string, unknown> | undefined): Options {
  if (!input) return {}
  const guard = reasoning(input.reasoningLoop)
  return {
    maxRelaunches: count(input.maxRelaunches),
    maxSessions: count(input.maxSessions),
    window: count(input.window),
    maxTurnMinutes: count(input.maxTurnMinutes),
    maxConsecutiveFailures: count(input.maxConsecutiveFailures),
    maxTokensPerTurn: count(input.maxTokensPerTurn),
    freshContextRelaunch: flag(input.freshContextRelaunch),
    pruneEnabled: flag(input.pruneEnabled),
    reasoningLoop: guard,
  }
}
