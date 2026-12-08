import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// How long a source file may grow. A file past LIMIT is split by what it does, as cli/main.ts was; the files already past
// it are named in OVER, each with the length it may not pass. A file in OVER may get shorter but never longer, and once it
// is back under LIMIT it leaves the list, so the list only shrinks.

const LIMIT = 1000
const OVER: Record<string, number> = {
  'core/tasks.ts': 1600,
  'runner/worktrees.ts': 1200,
  'cli/run.ts': 1150,
  'inspect/app/main.tsx': 1100,
  'daemon/runs.ts': 1050,
}

const src = join(dirname(fileURLToPath(import.meta.url)), '../src')
const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(join(dir, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(dir, entry.name)] : []))
/** Lines as `wc -l` counts them, with `/` between a path's parts on Windows too. */
const lengths = new Map(sources(src).map((file) => [relative(src, file).split(sep).join('/'), (readFileSync(file, 'utf8').match(/\n/g) ?? []).length]))

describe('source file size', () => {
  it(`no source file is longer than ${LIMIT} lines, or than its cap if it is already past that`, () => {
    expect(lengths.size).toBeGreaterThan(50)
    const long = [...lengths].filter(([file, lines]) => lines > (OVER[file] ?? LIMIT)).map(([file, lines]) => `${file}: ${lines} lines, at most ${OVER[file] ?? LIMIT}`)
    expect(long).toEqual([])
  })

  it('every file with a cap still exists and is still past the limit', () => {
    const stale = Object.keys(OVER).filter((file) => (lengths.get(file) ?? 0) <= LIMIT)
    expect(stale).toEqual([])
  })
})
