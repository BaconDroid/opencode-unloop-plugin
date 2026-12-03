/**
 * opencode-unloop-plugin: reports a failure the host does not surface.
 *
 * The plugin API has no logger, so a failure the plugin cannot act on is
 * written to stderr with the id of the plugin in front of it. Dropping it
 * would hide a turn that was aborted and never restarted.
 */
export function unloopFailure(what: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error)
  process.stderr.write(`[unloop] ${what}: ${detail}\n`)
}
