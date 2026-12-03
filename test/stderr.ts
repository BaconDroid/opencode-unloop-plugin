type Write = typeof process.stderr.write

/** Keeps what the plugin reports to stderr; the caller restores the stream when it is done. */
export function captureStderr(): { lines: string[]; restore: () => void } {
  const lines: string[] = []
  const original: Write = process.stderr.write
  process.stderr.write = ((chunk: string | Uint8Array) => {
    lines.push(String(chunk))
    return true
  }) as Write
  return { lines, restore: () => void (process.stderr.write = original) }
}
