import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, posix, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { cli, tempDir } from './helpers.ts'
import { GLOBAL } from '../src/cli/args.ts'
import { HELP, startHelp } from '../src/cli/help.ts'
import { SPECS } from '../src/cli/main.ts'
import { FILE_MAX } from '../src/core/files.ts'
import { LEASE_DEFAULT_S, LEASE_MAX_S, LEASE_MIN_S, NEEDS_MAX, PLAN_MAX, RESULT_MAX } from '../src/core/tasks.ts'
import { LIMITS } from '../src/model.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
/** A path with `/` between its parts, as links and TypeScript write it, on Windows too. */
const slashed = (path: string) => path.split(sep).join('/')
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : entry.name.endsWith('.md') ? [join(dir, entry.name)] : []))
const pages = [...walk(join(root, 'packages/muster/docs')), ...walk(join(root, 'skills')), ...['swarm/README.md', 'swarm/JOIN.md', 'factory/README.md', 'factory/AGENT.md', 'queue/README.md', 'cloudflare-runner/README.md', 'e2b-runner/README.md'].map((page) => join(root, 'templates', page))]

/** Every `mu ...` command line in a page's code: fenced blocks and inline code. */
function commandLines(text: string): string[] {
  const out: string[] = []
  for (const block of text.matchAll(/```(?:bash|text)?[^\n]*\n([\s\S]*?)```/g)) {
    for (const line of block[1]!.split('\n')) {
      const at = line.search(/(^|[\s=])mu [a-z]/)
      if (at !== -1 && !line.trim().startsWith('#')) out.push(line.slice(line.indexOf('mu ', at)).replace(/\s+#.*$/, ''))
    }
  }
  for (const inline of text.matchAll(/`(mu [a-z][^`]*)`/g)) out.push(inline[1]!)
  return out
}

describe('docs and skills', () => {
  it('there are pages to check', () => {
    expect(pages.length).toBeGreaterThanOrEqual(10)
  })

  it('frontmatter is YAML a strict parser reads: a value with ": " or " #" in it is quoted', () => {
    const wrong: string[] = []
    for (const page of pages) {
      const lines = readFileSync(page, 'utf8').split('\n')
      if (lines[0] !== '---') continue
      for (const line of lines.slice(1, lines.indexOf('---', 1))) {
        const value = line.replace(/^[A-Za-z_-]+: /, '')
        if (!/^["']/.test(value) && /: | #|^[[{>|*&!%@`]/.test(value)) wrong.push(`${page}: ${line.slice(0, 60)}`)
      }
    }
    expect(wrong).toEqual([])
  })

  it('every command and flag they show exists in the CLI', () => {
    const wrong: string[] = []
    for (const page of pages) {
      for (const line of commandLines(readFileSync(page, 'utf8'))) {
        const words = line.split(/\s+/)
        const name = words[1]!
        if (name === 'help') continue
        const spec = SPECS[name]
        if (!spec) {
          wrong.push(`${page}: unknown command in "${line}"`)
          continue
        }
        const known = new Set([...GLOBAL.value, ...GLOBAL.bool, ...(spec.value ?? []), ...(spec.many ?? []), ...(spec.bool ?? [])])
        for (const word of words.slice(2)) {
          if (word === '--') break
          const flag = /^--([a-z][a-z-]*)/.exec(word)?.[1]
          if (flag && !known.has(flag)) wrong.push(`${page}: unknown flag --${flag} in "${line}"`)
        }
      }
    }
    expect(wrong).toEqual([])
  })

  it('every relative link points at a file that exists', () => {
    const broken: string[] = []
    for (const page of pages) {
      for (const link of readFileSync(page, 'utf8').matchAll(/\]\((\.{1,2}\/[^)#]+)(?:#[^)]*)?\)/g)) {
        if (!existsSync(resolve(dirname(page), link[1]!))) broken.push(`${page}: ${link[1]}`)
      }
    }
    expect(broken).toEqual([])
  })

  it('every link to a heading lands on a heading that exists', () => {
    // The site slugs headings as github-slugger does: lowercase, punctuation dropped, spaces to
    // dashes, and a repeat gets -1, -2. A renamed heading would otherwise break its links silently.
    const anchors = (file: string): Set<string> => {
      const seen = new Map<string, number>()
      const out = new Set<string>()
      const text = readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '')
      for (const heading of text.matchAll(/^#{1,6}\s+(.+?)\s*#*$/gm)) {
        const base = heading[1]!.replace(/`/g, '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '').replace(/ /g, '-')
        const count = seen.get(base) ?? 0
        seen.set(base, count + 1)
        out.add(count ? `${base}-${count}` : base)
      }
      return out
    }
    const sources = [...pages, join(root, 'README.md'), join(root, 'templates/loop/README.md')]
    const broken: string[] = []
    for (const page of sources) {
      for (const link of readFileSync(page, 'utf8').matchAll(/\]\((\.{1,2}\/[^)#]+\.md)#([^)]+)\)/g)) {
        const target = resolve(dirname(page), link[1]!)
        if (existsSync(target) && !anchors(target).has(link[2]!)) broken.push(`${page.slice(root.length + 1)}: ${link[1]}#${link[2]}`)
      }
    }
    expect(broken).toEqual([])
  })

  it('the CLI reference page is what mu help and mu help --all print', () => {
    const page = readFileSync(join(root, 'packages/muster/docs/04-reference/01-cli.md'), 'utf8')
    expect(page).toContain(HELP)
    expect(page).toContain(startHelp())
  })

  it('every reason the code refuses with is on the errors page', () => {
    const page = readFileSync(join(root, 'packages/muster/docs/04-reference/05-errors.md'), 'utf8')
    const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(join(dir, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(dir, entry.name)] : []))
    const reasons = new Set<string>()
    for (const file of sources(join(root, 'packages/muster/src'))) for (const match of readFileSync(file, 'utf8').matchAll(/(?:new Failure|misuse)\('([a-z_]+)'/g)) reasons.add(match[1]!)
    expect(reasons.size).toBeGreaterThan(60)
    expect([...reasons].filter((reason) => !page.includes('`' + reason + '`')).sort()).toEqual([])
  })

  it('every file the code keeps in the config folder is on the files page', () => {
    const page = readFileSync(join(root, 'packages/muster/docs/04-reference/08-files.md'), 'utf8')
    const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(join(dir, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(dir, entry.name)] : []))
    const names = new Set<string>()
    for (const file of sources(join(root, 'packages/muster/src'))) {
      const text = readFileSync(file, 'utf8')
      for (const match of text.matchAll(/join\((?:configDir\(\)|folder|dir), '([a-z0-9][a-z0-9_.-]*)'/g)) if (!/^(main\.db|mu\.bundle|package\.json|node_modules)$/.test(match[1]!)) names.add(match[1]!)
      for (const match of text.matchAll(/'muster'\), '([a-z0-9][a-z0-9_.-]*\.json)'\)/g)) names.add(match[1]!)
    }
    expect(names.size).toBeGreaterThan(8)
    expect([...names].filter((name) => !page.includes('`' + name) ).sort()).toEqual([])
  })

  it('every kind of event the board writes is on the events page', () => {
    const page = readFileSync(join(root, 'packages/muster/docs/04-reference/04-events.md'), 'utf8')
    const log = readFileSync(join(root, 'packages/muster/src/store/log.ts'), 'utf8')
    const types = [...log.matchAll(/case '([a-z_.]+)':/g)].map((match) => match[1]!)
    expect(types.length).toBeGreaterThan(25)
    expect(types.filter((type) => !page.includes('`' + type + '`'))).toEqual([])
  })

  it('no two pages in a section share a number: the number orders them, and gives each its own place', () => {
    const docs = join(root, 'packages/muster/docs')
    const shared: string[] = []
    for (const section of readdirSync(docs, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
      const byNumber = new Map<string, string[]>()
      for (const name of readdirSync(join(docs, section.name))) {
        const number = /^(\d+)-/.exec(name)?.[1]
        if (number) byNumber.set(number, [...(byNumber.get(number) ?? []), name])
      }
      for (const names of byNumber.values()) if (names.length > 1) shared.push(`${section.name}: ${names.join(', ')}`)
    }
    expect(shared).toEqual([])
  })

  it('every page the index links to exists, and every page is linked from the index', () => {
    const index = readFileSync(join(root, 'packages/muster/docs/index.md'), 'utf8')
    const linked = new Set([...index.matchAll(/\]\(\.\/([^)#]+)\)/g)].map((match) => match[1]!))
    const all = walk(join(root, 'packages/muster/docs')).map((page) => slashed(page.slice(join(root, 'packages/muster/docs').length + 1))).filter((page) => page !== 'index.md')
    expect(all.filter((page) => !linked.has(page))).toEqual([])
  })

  it('every flag a command takes is in the help, but for the ones kept out on purpose', () => {
    // --once ends `mu demo` when its script does, for tests; --no-count is how `mu run` fails a task without using up an attempt.
    const hidden = ['once', 'no-count']
    const missing = Object.entries(SPECS).flatMap(([name, spec]) =>
      [...(spec.value ?? []), ...(spec.many ?? []), ...(spec.bool ?? [])].filter((flag) => !hidden.includes(flag) && !HELP.includes(`--${flag}`)).map((flag) => `${name} --${flag}`),
    )
    expect(missing).toEqual([])
  })

  it('every command the CLI has is in the help', () => {
    for (const name of Object.keys(SPECS)) expect([name, new RegExp(`^  ${name}[ \\n]`, 'm').test(HELP)]).toEqual([name, true])
  })

  it('the skill and the guide name channels the same way', () => {
    // An agent reads the skill and a person the guide; if one says `<area>/<feature>` and the other
    // `<project>/<feature>`, a board gets both kinds of group side by side.
    const skill = readFileSync(join(root, 'skills/board/SKILL.md'), 'utf8')
    const guide = readFileSync(join(root, 'packages/muster/docs/03-guides/32-organise-work.md'), 'utf8')
    for (const text of [skill, guide]) {
      expect(text).toContain('`<group>/<feature>`')
      expect(text).not.toMatch(/`<(area|project)>\/<feature>`/)
      expect(text).toMatch(/a\s+board\s+for\s+one\s+project/i)
      expect(text).toMatch(/a\s+board\s+for\s+several\s+projects/i)
    }
  })

  it("the skill's limits are the ones the code enforces", () => {
    const skill = readFileSync(join(root, 'skills/board/SKILL.md'), 'utf8')
    const table = skill.slice(skill.indexOf('## Limits'), skill.indexOf('## Coming back later'))
    const n = (value: number) => value.toLocaleString('en-US')
    const span = (seconds: number) => (seconds % 3600 === 0 ? `${seconds / 3600} hour` : seconds % 60 === 0 ? `${seconds / 60} minutes` : `${seconds} seconds`)
    const said = [
      `text is at most ${n(LIMITS.text)} characters`,
      `at most ${LIMITS.attachments} files, each up to ${FILE_MAX / 1024 / 1024} MB`,
      `is at most ${n(RESULT_MAX)} characters`,
      `label key is up to ${LIMITS.labelKey} lowercase`,
      `label value is up to ${LIMITS.labelValue} characters; a message holds up to ${LIMITS.labels} labels`,
      `lease is ${span(LEASE_MIN_S)} to ${span(LEASE_MAX_S)}, ${span(LEASE_DEFAULT_S)} unless`,
      `waits for at most ${NEEDS_MAX} others; a plan holds at most ${PLAN_MAX} tasks`,
      `lists ${LIMITS.read} threads, up to ${LIMITS.readMax} with`,
    ]
    expect(said.filter((line) => !table.includes(line))).toEqual([])
    // Each row is one limit: a number the table states and no check covers would go stale unseen.
    expect(table.split('\n').filter((line) => /^\| A /.test(line))).toHaveLength(said.length + 1)
  })
})

/** Every TypeScript block a page shows, with the file name its fence gives it. */
type Block = { page: string; at: number; name: string; source: string }
const blocks: Block[] = pages.flatMap((page) =>
  [...readFileSync(page, 'utf8').matchAll(/```ts([^\n]*)\n([\s\S]*?)```/g)].map((match, at) => ({ page, at, name: match[1]!.trim() || `block-${at}.ts`, source: match[2]! })),
)
const PACKAGE = join(root, 'packages/muster')
/** A block that is a board module: what `mu` loads with --module. */
const isModule = (block: Block) => /export (default board\(|const team = board\()/.test(block.source)
const where = (block: Block) => `${block.page.slice(root.length + 1)}, block ${block.at + 1} (${block.name})`

/**
 * Writes a block where it would be, with the blocks it imports from earlier on its page beside it: a
 * page shows `lib/board.ts`, then a `host.ts` that imports it. `@/` is the project's root, as in Next.js.
 */
function project(block: Block): string {
  const dir = tempDir()
  const write = (each: Block) => {
    mkdirSync(dirname(join(dir, each.name)), { recursive: true })
    writeFileSync(join(dir, each.name), each.source)
  }
  write(block)
  const earlier = blocks.filter((each) => each.page === block.page && each.at < block.at).reverse()
  for (const [, spec] of block.source.matchAll(/(?:from |import\()'((?:\.{1,2}|@)\/[^']+)'/g)) {
    // A block's name and what it imports are written with `/`, on Windows too.
    const wanted = (spec!.startsWith('@/') ? spec!.slice(2) : posix.join(posix.dirname(block.name), spec!)).replace(/\.tsx?$/, '')
    const found = earlier.find((each) => each.name.replace(/\.tsx?$/, '') === wanted)
    // A template's README shows code beside the template's own files: those are what it imports.
    const own = join(dirname(block.page), `${wanted}.ts`)
    if (found) write(found)
    else if (slashed(block.page).includes('/templates/') && existsSync(own)) write({ ...block, name: `${wanted}.ts`, source: readFileSync(own, 'utf8') })
  }
  return dir
}

describe('the TypeScript the docs show', () => {
  it('there are blocks, and board modules among them', () => {
    expect(blocks.length).toBeGreaterThanOrEqual(20)
    expect(blocks.filter(isModule).length).toBeGreaterThanOrEqual(8)
  })

  it('every block type-checks against muster as it is, with what it imports from the page', () => {
    const options = (dir: string): ts.CompilerOptions => ({
      target: ts.ScriptTarget.ES2023,
      lib: ['lib.es2024.d.ts', 'lib.dom.d.ts'],
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      erasableSyntaxOnly: true,
      types: ['node'],
      typeRoots: [join(PACKAGE, 'node_modules', '@types')],
      paths: { '@openmuster/muster': [join(PACKAGE, 'src', 'index.ts')], '@/*': [join(dir, '*')] },
    })
    // Parsed once for every block: muster's own files and Node's types are the same each time.
    const parsed = new Map<string, ts.SourceFile | undefined>()
    const failed: string[] = []
    for (const block of blocks) {
      const dir = project(block)
      const host = ts.createCompilerHost(options(dir))
      const read = host.getSourceFile.bind(host)
      host.getSourceFile = (file, language, onError, fresh) => {
        if (slashed(file).startsWith(slashed(dir))) return read(file, language, onError, fresh)
        if (!parsed.has(file)) parsed.set(file, read(file, language, onError, fresh))
        return parsed.get(file)
      }
      const program = ts.createProgram([join(dir, block.name)], options(dir), host)
      // Only the block's own files are checked: muster's source is checked once by `pnpm typecheck`, and
      // checking all of it again for every block is what made this test take minutes on a busy machine.
      // What a block does with muster's types is still an error in the block's file.
      // TypeScript names files with forward slashes, on Windows too.
      const own = program.getSourceFiles().filter((file) => [dir, realpathSync(dir)].some((at) => file.fileName.startsWith(`${slashed(at)}/`)))
      expect(own.map((file) => file.fileName)).toContainEqual(expect.stringMatching(new RegExp(`/${block.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)))
      const diagnostics = [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics(), ...own.flatMap((file) => [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)])]
      for (const diagnostic of diagnostics) {
        failed.push(`${where(block)}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`)
      }
    }
    expect(failed).toEqual([])
  }, 120_000)

  it('every board module a page shows loads in mu, with nothing set', async () => {
    const loaded = await Promise.all(
      blocks.filter(isModule).map(async (block) => {
        const dir = project(block)
        const ran = await cli(dir, ['daemon', 'status', '--json', '--module', join(dir, block.name)])
        const module = (JSON.parse(ran.stdout || '{}') as { module?: { error?: { message: string } } }).module
        return module && !module.error ? null : `${where(block)}: ${module?.error?.message ?? ran.stderr}`
      }),
    )
    expect(loaded.filter(Boolean)).toEqual([])
  }, 120_000)
})
