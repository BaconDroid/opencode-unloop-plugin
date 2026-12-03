import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { join, relative } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const dist = fileURLToPath(new URL("../dist/", import.meta.url))
const RELATIVE_TS = /["']\.{1,2}\/[^"'\n]*\.ts["']/g

async function declarations(dir: string): Promise<string[]> {
  const files: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...(await declarations(path)))
    else if (entry.name.endsWith(".d.ts")) files.push(path)
  }
  return files
}

test("the declaration files that ship resolve without a .ts file", async (t) => {
  let files: string[]
  try {
    files = await declarations(dist)
  } catch {
    // test-guard: allow dist/ is optional: a fresh clone has no build and npm run check runs before any build
    t.skip("dist/ is not built")
    return
  }
  assert.ok(files.length > 0)

  const broken: string[] = []
  for (const file of files) {
    const source = await readFile(file, "utf8")
    for (const specifier of source.match(RELATIVE_TS) ?? []) {
      broken.push(`${relative(dist, file)}: ${specifier}`)
    }
  }
  assert.deepEqual(broken, [])
})
