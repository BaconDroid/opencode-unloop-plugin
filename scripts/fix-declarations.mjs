/**
 * opencode-unloop-plugin: rewrites the relative `.ts` specifiers of the
 * declaration emit.
 *
 * `rewriteRelativeImportExtensions` rewrites the JavaScript emit only, so
 * `dist/*.d.ts` keeps `from "./loop-unblock.ts"` while no `.ts` file is shipped.
 * A consumer that typechecks the package then hits TS5097 / TS2307, or reads
 * `any` under `skipLibCheck`. The step fails when a specifier is left, so a
 * build cannot ship declarations that do not resolve.
 */
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const dist = join(root, "dist")

const RELATIVE_TS = /(["'])(\.{1,2}\/[^"'\n]*?)\.ts\1/g
const LEFTOVER = /["']\.{1,2}\/[^"'\n]*\.ts["']/

async function declarations(dir) {
  const files = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...(await declarations(path)))
    else if (entry.name.endsWith(".d.ts")) files.push(path)
  }
  return files
}

let files
try {
  files = await declarations(dist)
} catch (error) {
  console.error(`unloop build: cannot read ${dist}: ${error.message}`)
  process.exit(1)
}
if (files.length === 0) {
  console.error(`unloop build: no declaration file in ${dist}`)
  process.exit(1)
}

const broken = new Set()
let rewritten = 0
for (const file of files) {
  const source = await readFile(file, "utf8")
  const next = source.replace(RELATIVE_TS, "$1$2.js$1")
  if (next !== source) {
    await writeFile(file, next, "utf8")
    rewritten += 1
  }
  const leftover = LEFTOVER.exec(next)
  if (leftover) broken.add(`${relative(root, file)}: ${leftover[0]}`)
}

if (broken.size > 0) {
  for (const entry of broken) console.error(`unloop build: relative .ts specifier left: ${entry}`)
  process.exit(1)
}

console.log(`unloop build: ${rewritten} of ${files.length} declaration files rewritten`)
