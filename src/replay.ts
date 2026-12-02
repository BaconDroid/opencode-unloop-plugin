/**
 * opencode-unloop-plugin: the JSONL replay harness.
 *
 * Feeds recorded events through the detection core, offline and without a
 * network. The recording is one JSON object per line:
 *
 * - `{"type":"user","sessionID":"s1","text":"fix the tests"}` a user message,
 * - `{"type":"before","sessionID":"s1","tool":"bash","input":{...}}` a call that is about to run,
 * - `{"type":"after","sessionID":"s1","tool":"bash","input":{...},"result":"FAIL","failed":true}` a call that ran,
 * - `{"type":"usage","sessionID":"s1","tokens":{"input":10,"output":20,"reasoning":0,"cache":{"read":0,"write":0}}}` the token counts of a session.
 *
 * Every line may carry a `ts` in milliseconds: the clock of the replay follows
 * it, so the time budget replays the same way every time.
 */
import { readFile } from "node:fs/promises"
import { LoopUnblock, type Options, type TokenUsage, type Verdict } from "./loop-unblock.ts"

export type ReplayEvent = {
  type: "user" | "before" | "after" | "usage"
  sessionID?: string
  tool?: string
  input?: unknown
  text?: string
  result?: unknown
  failed?: boolean
  tokens?: TokenUsage
  ts?: number
}

export type ReplayStep =
  | { line: number; type: "user" }
  | { line: number; type: "before"; verdict: Verdict }
  | { line: number; type: "after" }
  | { line: number; type: "usage" }

export class ReplayError extends Error {
  readonly line: number

  constructor(line: number, message: string) {
    super(`line ${line}: ${message}`)
    this.name = "ReplayError"
    this.line = line
  }
}

/** Feeds the recorded events through the core and returns what it decided, line by line. */
export function replay(text: string, options: Options = {}): ReplayStep[] {
  let clock = 0
  const engine = new LoopUnblock({ ...options, now: () => clock })
  const steps: ReplayStep[] = []
  const lines = text.split("\n")
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]!.trim()
    if (!raw) continue
    const line = index + 1
    let event: ReplayEvent
    try {
      event = JSON.parse(raw) as ReplayEvent
    } catch (error) {
      throw new ReplayError(line, (error as Error).message)
    }
    if (typeof event.ts === "number") clock = event.ts
    steps.push(apply(engine, event, line))
  }
  return steps
}

/** Feeds a recorded JSONL file through the core. */
export async function replayFile(path: string, options: Options = {}): Promise<ReplayStep[]> {
  return replay(await readFile(path, "utf8"), options)
}

function apply(engine: LoopUnblock, event: ReplayEvent, line: number): ReplayStep {
  const sessionID = event.sessionID ?? "session"
  if (event.type === "user") {
    engine.noteUserMessage(sessionID, event.text)
    return { line, type: "user" }
  }
  if (event.type === "before") {
    const call = { tool: event.tool ?? "", input: event.input }
    return { line, type: "before", verdict: engine.before(sessionID, call) }
  }
  if (event.type === "after") {
    const call = { tool: event.tool ?? "", input: event.input }
    engine.after(sessionID, call, event.result, event.failed ? "error" : "completed")
    return { line, type: "after" }
  }
  if (event.type === "usage") {
    engine.noteUsage(sessionID, event.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })
    return { line, type: "usage" }
  }
  throw new ReplayError(line, `unknown event type ${JSON.stringify(event.type)}`)
}
