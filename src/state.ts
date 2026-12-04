/**
 * opencode-unloop-plugin: the state of a session on disk.
 *
 * When a loop reaches level 3 the state of the session is written to
 * `<project>/.unloop/<sessionID>.json`, the way a file-based agent loop
 * keeps its memory in files instead of in the context of the model. The file
 * holds the goal, the slate of what was tried and the journal of the calls.
 *
 * The state is the fallback of a restart: when the memory of the plugin is
 * gone (a restart of OpenCode) the prompt of the restart is built from the
 * file.
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { LoopState } from "./loop-unblock.ts"

export const STATE_DIR = ".unloop"

/** The state directories that were created by this process. */
const made = new Set<string>()

/** The key the state falls back to when the project directory is not known. */
export function storageKey(sessionID: string): string {
  return `relaunch/${sessionID}`
}

/**
 * The key the goal of the last user message is kept under. A reload of the
 * plugin rebuilds its memory, and the restart that follows reads the goal back
 * from here.
 */
export function goalKey(sessionID: string): string {
  return `goal/${sessionID}`
}

/** The goal of a session, if the value under the goal key holds one. */
export function goalFromValue(value: unknown): { goal: string; at: number } | undefined {
  let record: unknown = value
  if (typeof record === "string") {
    try {
      record = JSON.parse(record)
    } catch {
      return undefined
    }
  }
  if (typeof record !== "object" || record === null || Array.isArray(record)) return undefined
  const stored = record as Record<string, unknown>
  if (typeof stored.goal !== "string" || stored.goal.length === 0) return undefined
  return { goal: stored.goal, at: typeof stored.at === "number" ? stored.at : 0 }
}

/** The name of the file of a session: no path can leave the state directory. */
export function stateName(sessionID: string): string {
  const safe = sessionID.replace(/[^A-Za-z0-9._-]/g, "_")
  return `${safe.length > 0 ? safe : "session"}.json`
}

/** The path of the state file of a session. */
export function statePath(directory: string, sessionID: string): string {
  return join(directory, STATE_DIR, stateName(sessionID))
}

/**
 * Writes the state of a session. Returns the path of the file. The write goes
 * through a temporary file and a rename, so a second process reading the state
 * never sees half of it.
 */
export async function writeState(directory: string, sessionID: string, state: LoopState): Promise<string> {
  const path = statePath(directory, sessionID)
  const folder = join(directory, STATE_DIR)
  if (!made.has(folder)) {
    await mkdir(folder, { recursive: true })
    made.add(folder)
  }
  const temporary = path + ".tmp"
  await writeFile(temporary, JSON.stringify(state, null, 2) + "\n", "utf8")
  await rename(temporary, path)
  return path
}

/** Reads the state of a session. A file that is not a state is ignored. */
export async function readState(directory: string, sessionID: string): Promise<LoopState | undefined> {
  try {
    return parseState(await readFile(statePath(directory, sessionID), "utf8"))
  } catch {
    return undefined
  }
}

/** Removes the state file of a session. */
export async function removeState(directory: string, sessionID: string): Promise<void> {
  await rm(statePath(directory, sessionID), { force: true })
}

/** The state of a session, if the text holds one. */
export function parseState(raw: string): LoopState | undefined {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  return stateFromValue(value)
}

/** The state of a session, if the value holds one. */
export function stateFromValue(value: unknown): LoopState | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.v !== 1) return undefined
  if (!Array.isArray(record.slate)) return undefined
  const slate = record.slate.filter((line): line is string => typeof line === "string")
  const journal = Array.isArray(record.journal)
    ? record.journal.filter(isJournalEntry).map((entry) => ({
        tool: entry.tool,
        label: entry.label,
        summary: entry.summary,
        sig: entry.sig,
        result: typeof entry.result === "string" ? entry.result : "",
      }))
    : []
  const attempts =
    typeof record.attempts === "object" && record.attempts !== null && !Array.isArray(record.attempts)
      ? Object.fromEntries(
          Object.entries(record.attempts as Record<string, unknown>).filter(
            (entry): entry is [string, number] => typeof entry[1] === "number",
          ),
        )
      : {}
  return {
    v: 1,
    ...(typeof record.goal === "string" ? { goal: record.goal } : {}),
    slate,
    journal,
    attempts,
    relaunches: typeof record.relaunches === "number" ? record.relaunches : 0,
    updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
  }
}

function isJournalEntry(
  value: unknown,
): value is { tool: string; label: string; summary: string; sig: string; result?: string } {
  if (typeof value !== "object" || value === null) return false
  const entry = value as Record<string, unknown>
  return (
    typeof entry.tool === "string" &&
    typeof entry.label === "string" &&
    typeof entry.summary === "string" &&
    typeof entry.sig === "string"
  )
}
