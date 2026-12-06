/**
 * opencode-unloop-plugin: the detection core.
 *
 * One journal per session (tool name, arguments, hash of the result). Before a
 * call runs, the core decides whether it extends a cycle of period 1 to 3 that
 * already repeated with identical results, and which level of the escalation
 * applies.
 *
 * The core knows nothing about OpenCode: the adapters in `index.ts` (OpenCode
 * 2.x) feeds it calls and acts on its verdicts.
 */
import { createHash } from "node:crypto"

/** Marks the prompt the plugin injects itself, so it is not read as a user message. */
export const RELAUNCH_MARKER = "[unloop]"

export type ToolCall = { tool: string; input?: unknown }

export type Level = 1 | 2 | 3 | 4

/** How a tool call ended. "unknown" leaves the failure streak alone. */
export type ResultStatus = "completed" | "error" | "unknown"

/** The token counts the host reports for a session. */
export type TokenUsage = {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

/** The budget that stopped a call. */
export type BudgetKind = "failures" | "tokens" | "time"

export type Verdict =
  | { kind: "allow" }
  | {
      /**
       * The call was refused because serial mode is on. This is not a
       * repetition: it does not count as a strike.
       */
      kind: "serial"
      message: string
    }
  | {
      kind: "block"
      /**
       * What the adapter does with the call: levels 1 and 2 refuse it, level 3
       * refuses it and restarts the turn, level 4 refuses it and aborts the
       * turn. A child session reports to its caller instead of restarting, so
       * its third repetition is refused at level 2.
       */
      level: Level
      /** The text the model sees as the tool error. */
      message: string
      /** What has been tried so far, one line per call of the cycle. */
      slate: string[]
      /** Length of the repeated cycle (1 = straight repetition), 0 for a budget. */
      period: number
      /** How often the model has repeated this cycle so far, 0 for a budget. */
      attempt: number
      /** Set when a budget, not a repeated cycle, stopped the call. */
      budget?: { kind: BudgetKind; limit: number; observed: number }
    }

/** The reasoning-loop guard: the model repeats its own thinking. */
export type ReasoningLoopOptions = {
  /** Turns the guard off. On by default: a steer does not stop the turn. */
  enabled?: boolean
  /** The similarity two chunks of reasoning need to count as the same. */
  threshold?: number
  /** How many chunk pairs in a row must match. */
  consecutive?: number
  /** The size of a chunk of reasoning text, in characters. */
  chunkSize?: number
}

export type Options = {
  /** Automatic restarts per user message. */
  maxRelaunches?: number
  /** Sessions kept in memory. */
  maxSessions?: number
  /** Calls kept in the journal of a session. */
  window?: number
  /** Minutes one turn may go without progress. 0 turns the budget off. */
  maxTurnMinutes?: number
  /** Failed tool results in a row that are allowed. 0 turns the budget off. */
  maxConsecutiveFailures?: number
  /** Tokens one turn may spend. 0 turns the budget off. */
  maxTokensPerTurn?: number
  /** Starts a fresh session for the level-3 restart instead of the same one. */
  freshContextRelaunch?: boolean
  /** Prunes the repeated output from the context of a loop that reached level 3. */
  pruneEnabled?: boolean
  /** The reasoning-loop guard. */
  reasoningLoop?: ReasoningLoopOptions
  /** The clock, in milliseconds. Defaults to `Date.now`. */
  now?: () => number
}

/** What a level-3 restart needs, and what the state file keeps. */
export type LoopState = {
  v: 1
  goal?: string
  slate: string[]
  journal: { tool: string; label: string; summary: string; sig: string; result: string }[]
  attempts: Record<string, number>
  relaunches: number
  updatedAt: number
}

/** A repeated region of the context, and the text that marks it. */
export type PoisonMark = {
  /**
   * The text that starts the repeated region. A mark keeps its fingerprint for
   * as long as the loop state lives: every request of the loop holds the same
   * repeated output again, and a text that is already cut holds no fingerprint.
   */
  fingerprint: string
  /** The call the repeated output belongs to. */
  label: string
  /** The signature of that call. */
  sig: string
}

/** A reasoning loop that was detected. */
export type ReasoningLoop = {
  /** The lowest similarity of the matching chunk pairs. */
  similarity: number
  /** How many chunk pairs matched in a row. */
  consecutive: number
  /** The offset in the reasoning text where the repeated region starts. */
  cut: number
}

type Entry = {
  tool: string
  sig: string
  result: string
  label: string
  summary: string
  /** The first characters of the output: the fingerprint of a repeated region. */
  head: string
}

type Cycle = {
  period: number
  entries: Entry[]
  /**
   * The block is not a suffix cycle but a set of calls the model keeps
   * re-running in any order, each returning a result it already has.
   */
  rotation?: boolean
}

/** A tool call that is running right now. */
type Live = {
  sessionID: string
  sig: string
  label: string
  ts: number
}

export type Pending = {
  goal?: string
  slate: string[]
  /** The stamp of this restart. It tells two restarts of a session apart. */
  updatedAt: number
}

/** The reasoning of the assistant message that is being streamed. */
type Reasoning = {
  messageID: string
  ordinal: number
  /** The text that is not chunked yet. */
  tail: string
  /** The offset of the tail in the whole reasoning text. */
  offset: number
  /** The last chunks of reasoning, oldest first. */
  chunks: string[]
  /** The offset of every chunk in the whole reasoning text. */
  starts: number[]
  /** The bigrams of each chunk, kept so a delta does not re-read the chunks before it. */
  sets: Set<string>[]
  /** How similar each neighbouring pair of chunks is, oldest pair first. */
  similarities: number[]
}

function emptyReasoning(): Reasoning {
  return { messageID: "", ordinal: -1, tail: "", offset: 0, chunks: [], starts: [], sets: [], similarities: [] }
}

type Session = {
  journal: Entry[]
  attempts: Map<string, number>
  relaunches: number
  goal?: string
  pending?: Pending
  /** The slate of the last blocked call. */
  slate: string[]
  /**
   * When the turn last made progress: a tool result that differs from the
   * previous recorded one, a file edit, or a new user message. The time budget
   * counts from here.
   */
  lastProgressAt: number
  consecutiveFailures: number
  failures: Entry[]
  tokens: number
  tokenBaseline: number
  reasoning: Reasoning
  /** The reasoning interventions of this turn. */
  interventions: number
  /** When the last reasoning steer happened. */
  lastSteerAt: number
  /** When the last restart of the turn happened. */
  lastRestartAt: number
  /** The repeated regions of the context that are still to be pruned. */
  poison: PoisonMark[]
  /** The last stamp of a restart of this session. */
  stamp: number
  /** One tool call at a time, until the model shows progress again. */
  serial: boolean
  /** The host reports a parent session: this session runs as a subagent. */
  child: boolean
  /**
   * Blocks this child has taken this turn, across every cycle. A child that
   * varies its calls never reaches the fourth repetition of one cycle, so the
   * per-cycle ladder alone can run for hours; this ceiling stops the turn.
   */
  childBlocks: number
}

const DEFAULT_WINDOW = 30
const DEFAULT_MAX_SESSIONS = 200
const DEFAULT_MAX_RELAUNCHES = 2
const DEFAULT_MAX_TURN_MINUTES = 30
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 10
const DEFAULT_MAX_TOKENS_PER_TURN = 0
/**
 * Blocks a child may take in one turn before its turn is aborted, whatever
 * cycle each block belongs to. Six covers a report on a cycle that then
 * changes shape twice; past that the child is not converging.
 */
export const CHILD_BLOCK_LIMIT = 6
/** The failed calls the slate keeps: the newest ones, so a session that never succeeds stays bounded. */
const MAX_FAILURES = 50
const MAX_PERIOD = 3
/**
 * How many times a call must already appear in the journal with the same
 * result before the window counts as a rotation. Two occurrences plus the call
 * being decided is the third run, the point where a suffix cycle of one call is
 * caught as well.
 */
export const MIN_ROTATION_OCCURRENCES = 2

/**
 * How many calls the rotation looks back over. A rotation fills this window
 * with results it already had: the larger it is, the more calls a session must
 * spend re-reading the same output before it counts.
 */
export const ROTATION_LOOKBACK = 8

const DEFAULT_REASONING_THRESHOLD = 0.6
const DEFAULT_REASONING_CONSECUTIVE = 3
const DEFAULT_REASONING_CHUNK_SIZE = 600
/** The chunks kept for the comparison. */
const REASONING_WINDOW = 4
/** The reasoning interventions one turn may spend. */
const MAX_INTERVENTIONS = 2
/** The milliseconds two interventions of a session are apart. */
const INTERVENTION_COOLDOWN_MS = 5000
/** The characters of the repeated output that mark it in the context. */
const FINGERPRINT_CHARS = 64

/** How deep the walk over a result goes, so a cyclic result cannot loop forever. */
const MAX_DEPTH = 8

/** How long a call that never reported back is remembered, in milliseconds. */
const LIVE_TTL_MS = 10 * 60_000

const IGNORED_FIELDS = new Set(["description", "timeout", "title", "reason"])

/**
 * Fields of a result that differ between two runs of the same call: how long
 * it took and when it ran. They must not change the hash of a result, or two
 * runs of the same call never look the same.
 */
const VOLATILE_FIELDS = new Set([
  "wallTimeSeconds",
  "walltimeSeconds",
  "wallTime",
  "time",
  "duration",
  "durationMs",
  "elapsed",
  "elapsedMs",
  "timestamp",
  "timestamps",
  "startedAt",
  "finishedAt",
  "createdAt",
  "updatedAt",
  "ts",
])

/**
 * Durations and clock stamps inside a result's text. Two runs of the same
 * call differ only by them - a rebuild that prints a new wall time, a log
 * line with a timestamp - and must still look like the same result, or a
 * cycle never closes and the time budget keeps restarting on "new" output.
 * Numbers that carry content (counts, exit codes, line numbers) are kept.
 */
const VOLATILE_TEXT: RegExp[] = [
  /\b\d+(?:\.\d+)?(?:ms|µs|us)\b/g,
  /\b\d+\.\d+s\b/g,
  /\bFinished (?:`[^`]*` )?profile in [^\n]*/g,
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g,
]

function stableResultText(output: string): string {
  let stable = output
  for (const pattern of VOLATILE_TEXT) stable = stable.replace(pattern, "#")
  return stable
}

const WRITE_TOOL = /(^|[_.-])(edit|multiedit|write|patch|apply_patch)$/i

// A poller is exempt only where a command starts: `npm run sleep-test` is work, not polling.
const COMMAND_START = "(?:^|[;&|(])\\s*"
const EXEMPT_SLEEP = new RegExp(COMMAND_START + "sleep(?![\\w-])")
const EXEMPT_WATCH = new RegExp(COMMAND_START + "watch(?![\\w-])")
const EXEMPT_TAIL = new RegExp(COMMAND_START + "tail(?![\\w-])[^;&|]*\\s-f(\\s|$)")

function text(value: unknown): string {
  if (typeof value === "string") return value
  try {
    const encoded = JSON.stringify(value)
    return encoded ?? String(value)
  } catch {
    return String(value)
  }
}

function hash(value: string): string {
  return createHash("sha1").update(value).digest("hex")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeInput(input: unknown): unknown {
  if (!isRecord(input)) return input
  const entries = Object.entries(input)
    .filter(([key]) => !IGNORED_FIELDS.has(key))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return Object.fromEntries(entries)
}

/** Hash of the tool and its arguments: two calls with the same hash do the same thing. */
export function signature(call: ToolCall): string {
  return hash(call.tool + "" + text(normalizeInput(call.input)))
}

/** The text of a content part, whatever the host calls it. */
function partText(part: unknown): string | undefined {
  if (typeof part === "string") return part
  if (!isRecord(part)) return undefined
  for (const key of ["text", "content", "output"]) {
    const value = part[key]
    if (typeof value === "string") return value
  }
  return undefined
}

/** The value without the fields that differ between two runs of the same call. */
function stableValue(value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) {
    if (depth > MAX_DEPTH) return String(value)
    return value.map((item) => stableValue(item, depth + 1))
  }
  if (!isRecord(value)) return value
  const stable: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) {
    if (VOLATILE_FIELDS.has(key)) continue
    stable[key] = stableValue(value[key], depth + 1)
  }
  return stable
}

/**
 * The text of a result, whatever shape the host hands over. The text is
 * stable: timings and timestamps are left out, so two runs of the same call
 * with the same output give the same text and the same hash.
 */
export function resultText(result: unknown): string {
  if (result == null) return ""
  if (typeof result === "string") return result
  if (!isRecord(result)) return text(result)

  const content = result.content
  if (Array.isArray(content)) {
    const parts = content.map(partText).filter((part): part is string => part !== undefined)
    if (parts.length > 0) return parts.join("\n")
  }
  if (typeof content === "string") return content
  if (isRecord(content)) {
    const part = partText(content)
    if (part !== undefined) return part
  }

  const output = result.output
  if (typeof output === "string") return output

  for (const key of ["text", "message"]) {
    const value = result[key]
    if (typeof value === "string") return value
  }

  return text(stableValue(result))
}

function truncate(value: string, limit: number): string {
  const flat = value.replace(/\s+/g, " ").trim()
  return flat.length > limit ? flat.slice(0, limit - 1) + "..." : flat
}

/** A short description of a call, for the slate. */
export function describe(call: ToolCall): string {
  if (isRecord(call.input)) {
    for (const key of ["command", "cmd"]) {
      const value = call.input[key]
      if (typeof value === "string" && value.trim()) return `${call.tool} \`${truncate(value, 80)}\``
    }
    for (const key of ["filePath", "path", "file", "pattern", "url"]) {
      const value = call.input[key]
      if (typeof value === "string" && value.trim()) return `${call.tool} ${truncate(value, 80)}`
    }
  }
  return call.tool
}

/** True for commands that wait or follow a stream: they are never blocked. */
export function isExempt(call: ToolCall): boolean {
  if (!isRecord(call.input)) return false
  const command = call.input.command ?? call.input.cmd
  if (typeof command !== "string") return false
  return EXEMPT_SLEEP.test(command) || EXEMPT_WATCH.test(command) || EXEMPT_TAIL.test(command)
}

/** True for tools that change files. */
export function isEdit(call: ToolCall): boolean {
  return WRITE_TOOL.test(call.tool)
}

/**
 * Finds the cycle a call extends: a tail of the journal that repeats one
 * block of `period` calls with identical results, where the call continues the
 * repetition.
 */
export function findCycle(journal: Entry[], sig: string): Cycle | undefined {
  const total = journal.length
  for (let period = 1; period <= MAX_PERIOD; period++) {
    for (let start = total - period * 2; start >= 0; start -= period) {
      const suffix = journal.slice(start)
      const block = suffix.slice(0, period)
      const repeats = suffix.length / period
      let same = true
      for (let round = 1; round < repeats && same; round++) {
        for (let index = 0; index < period; index++) {
          const entry = suffix[round * period + index]!
          if (entry.sig !== block[index]!.sig || entry.result !== block[index]!.result) {
            same = false
            break
          }
        }
      }
      if (!same) continue
      if (block[0]!.sig !== sig) continue
      return { period, entries: block }
    }
  }
  return undefined
}

function cycleKey(cycle: Cycle): string {
  return cycle.period + ":" + cycle.entries.map((entry) => entry.sig).join(",")
}

/**
 * The rotation a call continues: the call has already run `MIN_ROTATION_OCCURRENCES`
 * times in the window with the same result, and no result after its first run
 * was new. A model that re-runs a set of diagnostics in a changing order never
 * repeats a suffix of three calls, but it is as stuck as one that does.
 */
export function findRotation(journal: Entry[], sig: string): Cycle | undefined {
  const window = journal.slice(-Math.min(journal.length, ROTATION_LOOKBACK))
  const same = window.filter((entry) => entry.sig === sig)
  if (same.length < MIN_ROTATION_OCCURRENCES) return undefined
  const result = same[same.length - 1]!.result
  if (!same.every((entry) => entry.result === result)) return undefined

  const counts = new Map<string, number>()
  for (const entry of window) counts.set(entry.result, (counts.get(entry.result) ?? 0) + 1)
  for (const count of counts.values()) if (count < 2) return undefined

  const entries: Entry[] = []
  for (let index = window.length - 1; index >= 0; index--) {
    const entry = window[index]!
    if (entries.some((kept) => kept.sig === entry.sig)) continue
    entries.push(entry)
  }
  const current = entries.findIndex((entry) => entry.sig === sig)
  if (current > 0) entries.unshift(...entries.splice(current, 1))
  return { period: entries.length, entries, rotation: true }
}

/** One line per call of the cycle, with how often it ran with the same result. */
export function slateFor(journal: Entry[], cycle: Cycle): string[] {
  return cycle.entries.map((entry) => {
    const count = journal.filter((other) => other.sig === entry.sig && other.result === entry.result).length
    return `- ${entry.label} > ${entry.summary} (${count}x)`
  })
}

/** One line per distinct failed call, with how often it failed. */
function failureSlate(failures: Entry[]): string[] {
  const counted = new Map<string, { entry: Entry; count: number }>()
  for (const entry of failures) {
    const key = entry.sig + ":" + entry.result
    const seen = counted.get(key)
    if (seen) seen.count += 1
    else counted.set(key, { entry, count: 1 })
  }
  return [...counted.values()].map(
    ({ entry, count }) => `- ${entry.label} > ${entry.summary} (${count}x)`,
  )
}

/** Every token the host counted, cache reads and writes included. */
export function totalTokens(usage: TokenUsage): number {
  const cache = usage.cache ?? { read: 0, write: 0 }
  return usage.input + usage.output + usage.reasoning + cache.read + cache.write
}

/** What the journal and the slate remember about a call. */
function entryOf(call: ToolCall, result: unknown): Entry {
  const output = resultText(result)
  return {
    tool: call.tool,
    sig: signature(call),
    result: hash(stableResultText(output)),
    label: describe(call),
    summary: truncate(output, 120) || "(no output)",
    head: output.slice(0, FINGERPRINT_CHARS),
  }
}

/** The pairs of words that follow each other in a text. */
export function bigrams(text: string): Set<string> {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean)
  const result = new Set<string>()
  for (let index = 0; index < words.length - 1; index++) {
    result.add(words[index] + " " + words[index + 1])
  }
  return result
}

/** How much two sets of bigrams overlap, from 0 to 1. */
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const item of a) if (b.has(item)) shared += 1
  return shared / (a.size + b.size - shared)
}

/**
 * Cuts the repeated region out of the messages of a context: the text that
 * holds the fingerprint is truncated there and the marker takes its place.
 * Every occurrence of every mark is cut, in every text of the context, until
 * none is left. The marks keep their fingerprints, so the next request of the
 * loop is cut the same way; a text that is already cut holds no fingerprint
 * and is left alone. Returns the number of regions that were cut.
 */
export function prunePoisonedText(messages: unknown[], marks: PoisonMark[], marker: string): number {
  if (marks.length === 0) return 0
  let pruned = 0
  const cut = (text: string): string => {
    let out = text
    for (const mark of marks) {
      const fingerprint = mark.fingerprint
      // A marker that held a fingerprint would put it back after every cut.
      if (!fingerprint || marker.includes(fingerprint)) continue
      for (;;) {
        const index = out.lastIndexOf(fingerprint)
        if (index < 0) break
        out = out.slice(0, index) + marker
        pruned += 1
      }
    }
    return out
  }
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    const record = node as Record<string, unknown>
    if (typeof record.text === "string") {
      record.text = cut(record.text)
      return
    }
    const result = record.result
    if (isRecord(result) && result.type === "text" && typeof result.value === "string") {
      result.value = cut(result.value)
      return
    }
    for (const value of Object.values(record)) {
      if (value && typeof value === "object") walk(value)
    }
  }
  walk(messages)
  return pruned
}

/** The prompt the plugin injects to restart a stuck task. */
export function relaunchText(pending: Pending): string {
  return [
    `${RELAUNCH_MARKER} Your previous approach was looping. Drop it.`,
    "",
    `Goal: ${pending.goal ?? "(the goal of the current user message)"}`,
    "",
    "Already tried (same calls, same results):",
    ...pending.slate,
    "",
    "Do not repeat the calls above. " + RELAUNCH_STEPS + " " + ONE_AT_A_TIME + " " + HELP_TAIL,
  ].join("\n")
}

/** The steps the model writes down when it keeps running into the same result. */
const PLAN_STEPS =
  "Now: write 3-5 small steps with todowrite, do them one at a time, check each result before the next step. " +
  "Do ONLY step 1, mark it done and check the result before step 2. " +
  "If a step needs this call, change the input or use another tool."

/** The same steps, for the restart of a turn that was stopped. */
const RELAUNCH_STEPS =
  "Split the goal into 3-5 small steps with todowrite, then do them one by one, starting with step 1."

const ONE_AT_A_TIME =
  "Work one step and one tool call at a time: no parallel tool calls, no background tasks. " +
  "Check each result before starting the next step."

const HELP_TAIL = "If you are truly blocked, say exactly what you need from the user."

const SERIAL_MESSAGE =
  "unloop: serial mode. Run ONE tool call at a time and wait for its result before the next."

export class LoopUnblock {
  private readonly sessions = new Map<string, Session>()
  private readonly live = new Map<string, Live>()
  private readonly maxRelaunches: number
  private readonly maxSessions: number
  private readonly window: number
  private readonly maxTurnMinutes: number
  private readonly maxConsecutiveFailures: number
  private readonly maxTokensPerTurn: number
  private readonly freshContextRelaunch: boolean
  private readonly pruneEnabled: boolean
  private readonly reasoningEnabled: boolean
  private readonly reasoningThreshold: number
  private readonly reasoningConsecutive: number
  private readonly reasoningChunkSize: number
  private readonly now: () => number

  constructor(options: Options = {}) {
    this.maxRelaunches = options.maxRelaunches ?? DEFAULT_MAX_RELAUNCHES
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS
    this.window = options.window ?? DEFAULT_WINDOW
    this.maxTurnMinutes = options.maxTurnMinutes ?? DEFAULT_MAX_TURN_MINUTES
    this.maxConsecutiveFailures = options.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES
    this.maxTokensPerTurn = options.maxTokensPerTurn ?? DEFAULT_MAX_TOKENS_PER_TURN
    this.freshContextRelaunch = options.freshContextRelaunch ?? false
    this.pruneEnabled = options.pruneEnabled ?? false
    const reasoning = options.reasoningLoop ?? {}
    this.reasoningEnabled = reasoning.enabled ?? true
    this.reasoningThreshold = reasoning.threshold ?? DEFAULT_REASONING_THRESHOLD
    this.reasoningConsecutive = reasoning.consecutive ?? DEFAULT_REASONING_CONSECUTIVE
    this.reasoningChunkSize = reasoning.chunkSize ?? DEFAULT_REASONING_CHUNK_SIZE
    this.now = options.now ?? Date.now
  }

  private session(sessionID: string): Session {
    let session = this.sessions.get(sessionID)
    if (!session) {
      session = {
        journal: [],
        attempts: new Map(),
        relaunches: 0,
        slate: [],
        lastProgressAt: this.now(),
        consecutiveFailures: 0,
        failures: [],
        tokens: 0,
        tokenBaseline: 0,
        reasoning: emptyReasoning(),
        interventions: 0,
        lastSteerAt: -1,
        lastRestartAt: -1,
        poison: [],
        stamp: 0,
        serial: false,
        child: false,
        childBlocks: 0,
      }
      this.sessions.set(sessionID, session)
      if (this.sessions.size > this.maxSessions) this.sessions.delete(this.sessions.keys().next().value!)
    } else {
      // Re-insert so the most recently active session is dropped last.
      this.sessions.delete(sessionID)
      this.sessions.set(sessionID, session)
    }
    return session
  }

  /** `allow` lets the call run, `block` refuses it and hands the model a message. */
  before(sessionID: string, call: ToolCall, callID?: string): Verdict {
    if (isExempt(call)) return { kind: "allow" }
    const session = this.session(sessionID)
    const sig = signature(call)
    const calls = this.running(sessionID)
    if (session.serial && calls.length > 0) {
      return { kind: "serial", message: SERIAL_MESSAGE }
    }
    const duplicate = calls.find((live) => live.sig === sig)
    if (duplicate) {
      return this.duplicateVerdict(session, sig, call.tool, duplicate.label)
    }
    const cycle = findCycle(session.journal, sig)
    if (cycle) {
      return this.cycleVerdict(session, cycle)
    }
    const rotation = findRotation(session.journal, sig)
    if (rotation) {
      return this.rotationVerdict(session, rotation, sig)
    }
    const verdict = this.budgetVerdict(session)
    if (verdict.kind === "allow") this.track(sessionID, callID, sig, call)
    return verdict
  }

  /** Records a call that ran. A file edit starts the journal over. */
  after(
    sessionID: string,
    call: ToolCall,
    result: unknown,
    status: ResultStatus = "unknown",
    callID?: string,
  ): void {
    if (callID) this.live.delete(callID)
    if (isExempt(call)) return
    const session = this.session(sessionID)
    if (isEdit(call)) {
      session.journal = []
      session.attempts.clear()
      session.consecutiveFailures = 0
      session.failures = []
      session.poison = []
      session.serial = false
      session.childBlocks = 0
      session.lastProgressAt = this.now()
      return
    }
    const entry = entryOf(call, result)
    const seen = session.journal.some((other) => other.result === entry.result)
    if (!seen) session.lastProgressAt = this.now()
    session.journal.push(entry)
    if (session.journal.length > this.window) session.journal.shift()
    if (status === "error") this.pushFailure(session, entry)
    else if (status === "completed") this.clearFailures(session)
  }

  /**
   * A new user message: the budget of automatic restarts and the levels start
   * over. Returns the goal the session keeps, so a host can keep it where a
   * reload of the plugin still finds it.
   */
  noteUserMessage(sessionID: string, goal?: string): string | undefined {
    const session = this.session(sessionID)
    session.relaunches = 0
    session.attempts.clear()
    session.consecutiveFailures = 0
    session.failures = []
    session.poison = []
    session.lastProgressAt = this.now()
    session.tokenBaseline = session.tokens
    session.interventions = 0
    session.reasoning = emptyReasoning()
    session.serial = false
    session.childBlocks = 0
    this.clearLive(sessionID)
    if (!goal) return undefined
    session.goal = truncate(goal, 500)
    return session.goal
  }

  /** The session is idle: the calls left behind by an aborted turn are gone. */
  noteIdle(sessionID: string): void {
    this.clearLiveCalls(sessionID)
  }

  /**
   * The host reports a parent for this session: it runs as a subagent, and its
   * caller reads its final message. The adapter resolves this once and reports
   * it here; a session without a parent is an orchestrator.
   */
  noteChild(sessionID: string): void {
    this.session(sessionID).child = true
  }

  /**
   * The calls of the turn that just ended are gone. An aborted turn leaves its
   * calls behind and they must not block the turn that starts now. The loop
   * counters and the serial mode keep their meaning: a restart is not a user
   * message.
   */
  clearLiveCalls(sessionID: string): void {
    this.clearLive(sessionID)
  }

  /** The token totals the host reports for a session: they add up over the session. */
  noteUsage(sessionID: string, usage: TokenUsage): void {
    const session = this.session(sessionID)
    session.tokens = totalTokens(usage)
  }

  /** The restart waiting for the session to go idle, if there is one. */
  takeRelaunch(sessionID: string): { text: string; slate: string[]; goal?: string; updatedAt: number } | undefined {
    const session = this.sessions.get(sessionID)
    const pending = session?.pending
    if (!session || !pending) return undefined
    session.pending = undefined
    return {
      text: relaunchText(pending),
      slate: pending.slate,
      goal: pending.goal,
      updatedAt: pending.updatedAt,
    }
  }

  /** The number of automatic restarts used since the last user message. */
  relaunchCount(sessionID: string): number {
    return this.sessions.get(sessionID)?.relaunches ?? 0
  }

  /** The state of a session: what a restart needs, and what the state file keeps. */
  state(sessionID: string): LoopState {
    const session = this.session(sessionID)
    return {
      v: 1,
      ...(session.goal ? { goal: session.goal } : {}),
      slate: session.slate,
      journal: session.journal.map((entry) => ({
        tool: entry.tool,
        label: entry.label,
        summary: entry.summary,
        sig: entry.sig,
        result: entry.result,
      })),
      attempts: Object.fromEntries(session.attempts),
      relaunches: session.relaunches,
      updatedAt: session.pending?.updatedAt ?? this.now(),
    }
  }

  /** What has been tried, as text: the slate that survives a compaction. */
  triedText(sessionID: string): string {
    return this.sessions.get(sessionID)?.slate.join("\n") ?? ""
  }

  /**
   * True once the journal holds a call that already ran with the same result:
   * the point from which the session is worth writing to disk. A session that
   * keeps producing new output is never written, so the state file only costs
   * something where a loop can start.
   */
  hasRepetition(sessionID: string): boolean {
    const journal = this.sessions.get(sessionID)?.journal ?? []
    const seen = new Set<string>()
    for (const entry of journal) {
      const key = entry.sig + "\u0000" + entry.result
      if (seen.has(key)) return true
      seen.add(key)
    }
    return false
  }

  /**
   * Loads a session from its stored state. The plugin is rebuilt on every file
   * change of its own install and two host processes can share a session, so
   * the journal has to survive the process that recorded it.
   */
  restore(sessionID: string, state: LoopState): void {
    const session = this.session(sessionID)
    if (state.goal) session.goal = state.goal
    session.slate = [...state.slate]
    session.journal = state.journal
      .map((entry) => ({
        tool: entry.tool,
        sig: entry.sig,
        result: entry.result,
        label: entry.label,
        summary: entry.summary,
        head: "",
      }))
      .slice(-this.window)
    session.attempts = new Map(Object.entries(state.attempts))
    session.relaunches = state.relaunches
    session.lastProgressAt = this.now()
  }

  /**
   * Feeds a piece of reasoning in. The text of one assistant message is cut
   * into chunks, and a loop is a run of chunk pairs that look the same.
   */
  noteReasoning(sessionID: string, messageID: string, ordinal: number, delta: string): ReasoningLoop | undefined {
    if (!this.reasoningEnabled) return undefined
    if (!delta) return undefined
    const session = this.session(sessionID)
    const reasoning = session.reasoning
    if (reasoning.messageID !== messageID || reasoning.ordinal !== ordinal) {
      reasoning.messageID = messageID
      reasoning.ordinal = ordinal
      reasoning.tail = ""
      reasoning.offset = 0
      reasoning.chunks = []
      reasoning.starts = []
    }
    reasoning.tail += delta
    while (reasoning.tail.length >= this.reasoningChunkSize) {
      reasoning.starts.push(reasoning.offset)
      reasoning.chunks.push(reasoning.tail.slice(0, this.reasoningChunkSize))
      reasoning.sets.push(bigrams(reasoning.chunks[reasoning.chunks.length - 1]!))
      reasoning.tail = reasoning.tail.slice(this.reasoningChunkSize)
      reasoning.offset += this.reasoningChunkSize
      const last = reasoning.chunks.length - 1
      if (last > 0) {
        reasoning.similarities.push(jaccard(reasoning.sets[last - 1]!, reasoning.sets[last]!))
      }
      if (reasoning.chunks.length > REASONING_WINDOW) {
        reasoning.chunks.shift()
        reasoning.starts.shift()
        reasoning.sets.shift()
        reasoning.similarities.shift()
      }
    }
    if (reasoning.similarities.length < this.reasoningConsecutive) return undefined
    const run = reasoning.similarities.slice(reasoning.similarities.length - this.reasoningConsecutive)
    if (!run.every((similarity) => similarity >= this.reasoningThreshold)) return undefined
    const first = reasoning.starts[reasoning.starts.length - this.reasoningConsecutive - 1] ?? 0
    return { similarity: Math.min(...run), consecutive: this.reasoningConsecutive, cut: first }
  }

  /**
   * Claims the right to steer a reasoning loop. A turn may spend two of them,
   * and two interventions of a session are at least the cooldown apart. The
   * claim spends one unit of the restart budget, so repeated loops end in the
   * level 3 and level 4 of the tool loop.
   */
  claimReasoningIntervention(sessionID: string): boolean {
    if (!this.reasoningEnabled) return false
    const session = this.session(sessionID)
    if (session.interventions >= MAX_INTERVENTIONS) return false
    const now = this.now()
    if (session.lastSteerAt >= 0 && now - session.lastSteerAt < INTERVENTION_COOLDOWN_MS) return false
    if (session.lastRestartAt >= 0 && now - session.lastRestartAt < INTERVENTION_COOLDOWN_MS) return false
    session.interventions += 1
    session.lastSteerAt = now
    session.relaunches += 1
    return true
  }

  /**
   * Gives a claimed intervention back: the steer never reached the model, so it
   * must not spend the budget that the loop levels escalate on.
   */
  releaseReasoningIntervention(sessionID: string): void {
    const session = this.session(sessionID)
    if (session.interventions > 0) session.interventions -= 1
    if (session.relaunches > 0) session.relaunches -= 1
    session.lastSteerAt = -1
  }

  /** The repeated regions of the context of a session, as long as its loop state lives. */
  poisonMarks(sessionID: string): PoisonMark[] {
    return this.sessions.get(sessionID)?.poison ?? []
  }

  /** Forgets the repeated regions of a session. */
  clearPoisonMarks(sessionID: string): void {
    const session = this.sessions.get(sessionID)
    if (session) session.poison = []
  }

  /** True when the fresh session takes the place of the restart of the same session. */
  get usesFreshContext(): boolean {
    return this.freshContextRelaunch
  }

  private stamp(session: Session): number {
    const now = this.now()
    const stamp = now > session.stamp ? now : session.stamp + 1
    session.stamp = stamp
    return stamp
  }

  private level(attempt: number, relaunches: number): Level {
    if (attempt >= 4) return 4
    if (attempt === 3) return relaunches < this.maxRelaunches ? 3 : 4
    if (attempt === 2) return 2
    return 1
  }

  private running(sessionID: string): Live[] {
    const now = this.now()
    for (const [id, live] of this.live) {
      if (now - live.ts > LIVE_TTL_MS) this.live.delete(id)
    }
    const calls: Live[] = []
    for (const live of this.live.values()) {
      if (live.sessionID === sessionID) calls.push(live)
    }
    return calls
  }

  private track(sessionID: string, callID: string | undefined, sig: string, call: ToolCall): void {
    if (!callID) return
    this.live.set(callID, { sessionID, sig, label: describe(call), ts: this.now() })
  }

  private clearLive(sessionID: string): void {
    for (const [id, live] of this.live) {
      if (live.sessionID === sessionID) this.live.delete(id)
    }
  }

  private cycleVerdict(session: Session, cycle: Cycle): Verdict {
    const attempt = this.bumpCycle(session, cycle)
    return this.block(session, attempt, slateFor(session.journal, cycle), cycle, false)
  }

  private rotationVerdict(session: Session, rotation: Cycle, sig: string): Verdict {
    const attempt = this.bump(session, "rotation:" + sig)
    return this.block(session, attempt, slateFor(session.journal, rotation), rotation, false)
  }

  private duplicateVerdict(session: Session, sig: string, tool: string, label: string): Verdict {
    const cycle = findCycle(session.journal, sig)
    const attempt = cycle ? this.bumpCycle(session, cycle) : this.bump(session, "running:" + sig)
    const slate = cycle
      ? slateFor(session.journal, cycle)
      : [`- ${label} > this exact call is already running (${attempt}x)`]
    const shape: Cycle = cycle ?? {
      period: 1,
      entries: [{ tool, sig, result: "", label, summary: "(running now)", head: "" }],
    }
    return this.block(session, attempt, slate, shape, true)
  }

  private bump(session: Session, key: string): number {
    const attempt = (session.attempts.get(key) ?? 0) + 1
    session.attempts.set(key, attempt)
    return attempt
  }

  /**
   * One ladder per blocked call. A call first blocked while it was running is
   * counted under `running:<sig>`; once the journal shows the same call as a
   * cycle the attempt already reached moves to the key of the cycle, at the
   * higher of the two, and the running entry is dropped so a stale value
   * cannot pull the ladder back down.
   */
  private bumpCycle(session: Session, cycle: Cycle): number {
    const key = cycleKey(cycle)
    let reached = session.attempts.get(key) ?? 0
    for (const entry of cycle.entries) {
      const running = "running:" + entry.sig
      const carried = session.attempts.get(running)
      if (carried === undefined) continue
      session.attempts.delete(running)
      if (carried > reached) reached = carried
    }
    const attempt = reached + 1
    session.attempts.set(key, attempt)
    return attempt
  }

  private block(
    session: Session,
    attempt: number,
    slate: string[],
    cycle: Cycle,
    stillRunning: boolean,
  ): Verdict {
    session.slate = slate
    if (session.child) return this.childBlock(session, attempt, slate, cycle, stillRunning)
    let level = this.level(attempt, session.relaunches)
    if (level === 3 && this.steeredRecently(session)) {
      // A steer just happened: blocking the call is enough, a restart in the
      // same breath would fight the steer.
      level = 2
    }
    if (level === 3) {
      session.relaunches += 1
      session.pending = { goal: session.goal, slate, updatedAt: this.stamp(session) }
      session.lastRestartAt = this.now()
    }
    if (level >= 2) session.serial = true
    if (attempt >= 3) this.markPoison(session, cycle)
    return {
      kind: "block",
      level,
      message: this.message(level, cycle, slate, attempt, stillRunning),
      slate,
      period: cycle.period,
      attempt,
    }
  }

  /**
   * A child session has no turn of its own to restart: its caller reads its
   * final message. The third repetition, where an orchestrator is restarted,
   * asks the child for a report instead, and the repetitions after it stop the
   * turn. Neither spends the restart budget.
   */
  private childBlock(
    session: Session,
    attempt: number,
    slate: string[],
    cycle: Cycle,
    stillRunning: boolean,
  ): Verdict {
    session.childBlocks += 1
    const overLimit = session.childBlocks >= CHILD_BLOCK_LIMIT
    const level: Level = overLimit || attempt >= 4 ? 4 : attempt >= 2 ? 2 : 1
    if (attempt >= 3 || overLimit) this.markPoison(session, cycle)
    const message =
      attempt >= 3 || overLimit
        ? this.childMessage(level, cycle, slate, attempt, stillRunning, overLimit)
        : this.message(level, cycle, slate, attempt, stillRunning)
    return { kind: "block", level, message, slate, period: cycle.period, attempt }
  }

  private steeredRecently(session: Session): boolean {
    if (session.lastSteerAt < 0) return false
    return this.now() - session.lastSteerAt < INTERVENTION_COOLDOWN_MS
  }

  private markPoison(session: Session, cycle: Cycle): void {
    if (!this.pruneEnabled) return
    for (const entry of cycle.entries) {
      if (!entry.head) continue
      if (session.poison.some((mark) => mark.sig === entry.sig)) continue
      session.poison.push({ fingerprint: entry.head, label: entry.label, sig: entry.sig })
    }
  }

  private pushFailure(session: Session, entry: Entry): void {
    session.failures.push(entry)
    if (session.failures.length > MAX_FAILURES) session.failures.shift()
    session.consecutiveFailures += 1
  }

  private clearFailures(session: Session): void {
    session.consecutiveFailures = 0
    session.failures = []
  }

  /** The budget that stopped the call, if any. The budgets are the backstop for turns that do not repeat. */
  private budgetVerdict(session: Session): Verdict {
    const failures = this.failureBudget(session)
    if (failures) return failures
    const tokens = this.tokenBudget(session)
    if (tokens) return tokens
    const time = this.timeBudget(session)
    if (time) return time
    return { kind: "allow" }
  }

  private failureBudget(session: Session): Verdict | undefined {
    const limit = this.maxConsecutiveFailures
    if (limit <= 0) return undefined
    if (session.consecutiveFailures < limit) return undefined
    return this.budgetBlock(
      session,
      "failures",
      limit,
      session.consecutiveFailures,
      failureSlate(session.failures),
      `you have had ${session.consecutiveFailures} failed tool results in a row, over the budget of ${limit}.`,
    )
  }

  private tokenBudget(session: Session): Verdict | undefined {
    const limit = this.maxTokensPerTurn
    if (limit <= 0) return undefined
    const used = session.tokens - session.tokenBaseline
    if (used < limit) return undefined
    return this.budgetBlock(
      session,
      "tokens",
      limit,
      used,
      [],
      `this turn has used ${used} tokens, over the budget of ${limit}.`,
    )
  }

  private timeBudget(session: Session): Verdict | undefined {
    const limit = this.maxTurnMinutes
    if (limit <= 0) return undefined
    const elapsed = Math.floor((this.now() - session.lastProgressAt) / 60_000)
    if (elapsed < limit) return undefined
    return this.budgetBlock(
      session,
      "time",
      limit,
      elapsed,
      [],
      `the turn has produced no new results for ${elapsed} minutes, over the budget of ${limit}.`,
    )
  }

  /**
   * A budget stops the call like level 2 does, and spends one unit of the
   * restart budget that the loop levels spend. Once that budget is used up the
   * call stops the turn instead.
   */
  private budgetBlock(
    session: Session,
    kind: BudgetKind,
    limit: number,
    observed: number,
    slate: string[],
    reason: string,
  ): Verdict {
    const level: Level = session.relaunches < this.maxRelaunches ? 2 : 4
    if (level === 2) {
      session.relaunches += 1
      this.restartWindow(session, kind)
    }
    return {
      kind: "block",
      level,
      message: this.budgetMessage(level, reason, slate),
      slate,
      period: 0,
      attempt: 0,
      budget: { kind, limit, observed },
    }
  }

  /** After an intervention the budget starts over, so the model gets one more window of the same size. */
  private restartWindow(session: Session, kind: BudgetKind): void {
    if (kind === "failures") {
      this.clearFailures(session)
      return
    }
    if (kind === "tokens") {
      session.tokenBaseline = session.tokens
      return
    }
    session.lastProgressAt = this.now()
  }

  private budgetMessage(level: Level, reason: string, slate: string[]): string {
    const tried = slate.length > 0 ? ["Already tried:", ...slate].join("\n") + "\n" : ""
    if (level === 2) {
      return (
        `unloop blocked this call: ${reason}\n` +
        `${tried}` +
        `${PLAN_STEPS} ${ONE_AT_A_TIME} ${HELP_TAIL}`
      )
    }
    return (
      `unloop stopped this turn: ${reason} and the automatic restarts are used up. Do not keep going.\n` +
      `${tried}` +
      `State what you need from the user: the goal, what you already tried, and one short question. Then wait.`
    )
  }

  private message(
    level: Level,
    cycle: Cycle,
    slate: string[],
    attempt: number,
    stillRunning = false,
  ): string {
    const shape = cycle.period === 1 ? "this exact call" : `a cycle of ${cycle.period} calls`
    const tried = ["Already tried:", ...slate].join("\n")
    const offending = cycle.entries[0]?.label ?? shape
    const reason = stillRunning
      ? `you have started ${shape} ${attempt} times, the last one is still running`
      : cycle.rotation
        ? `you have re-run the same ${cycle.entries.length} calls ${attempt} times, each returning a result you already had`
        : `you have repeated ${shape} ${attempt} times with identical results`
    if (level === 1) {
      if (stillRunning) {
        return (
          `unloop blocked this call: ${offending} is already running with the same input. ` +
          `Wait for the running call to finish and use the result you already have, or take a different next step.`
        )
      }
      if (cycle.rotation) {
        return (
          `unloop blocked this call: you have already run ${offending} with the same input and it keeps returning ` +
          `the same result, and you are making no progress. Use a result you already have, or take a different next step.`
        )
      }
      return (
        `unloop blocked this call: you already ran ${offending} with the same input and got the same result, ` +
        `and you are making no progress. Use the result you already have, or take a different next step.`
      )
    }
    if (level === 2) {
      return (
        `unloop blocked this call: ${reason}.\n` +
        `${tried}\n` +
        `${PLAN_STEPS} ${ONE_AT_A_TIME} ${HELP_TAIL}`
      )
    }
    if (level === 3) {
      return (
        `unloop stopped this turn: ${reason}.\n` +
        `${tried}\n` +
        `The turn is aborted and restarted from step 1 with the list above.`
      )
    }
    return (
      `unloop stopped this turn: ${reason}, ` +
      `and the automatic restarts are used up. Do not run it again.\n` +
      `${tried}\n` +
      `State what you need from the user: the goal, what you already tried, and one short question. Then wait.`
    )
  }

  /**
   * The text a child session gets once it repeats a cycle. The report is the
   * only way out: the child cannot restart itself, and its final message is
   * what the orchestrator that started it receives.
   */
  private childMessage(
    level: Level,
    cycle: Cycle,
    slate: string[],
    attempt: number,
    stillRunning: boolean,
    overLimit = false,
  ): string {
    const shape = cycle.period === 1 ? "this exact call" : `a cycle of ${cycle.period} calls`
    const reason = overLimit
      ? `you have taken ${CHILD_BLOCK_LIMIT} blocked calls this turn across changing cycles`
      : stillRunning
        ? `you have started ${shape} ${attempt} times, the last one is still running`
        : `you have repeated ${shape} ${attempt} times with identical results`
    const head =
      level >= 4
        ? `unloop stopped this turn: ${reason}, and the turn is aborted here.\n`
        : `unloop blocked this call: ${reason}.\n`
    return (
      head +
      `You are running as a subagent, in a session the orchestrator started. The orchestrator is waiting for your result, ` +
      `and nothing here restarts you: do not restart yourself and do not start this task over on your own.\n` +
      ["Already tried:", ...slate].join("\n") +
      `\nEnd your turn now and make your final message the report the orchestrator receives:\n` +
      `- what you already tried, from the list above,\n` +
      `- what is blocking you,\n` +
      `- what you need from the caller to finish.`
    )
  }
}
