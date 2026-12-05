import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Failure, misuse } from '../failure.ts'
import { distance } from './args.ts'

/** A page of the docs that ship in the package, named by its path without the numbers that order it. */
export type Page = { topic: string; path: string; title: string; description: string; markdown: string }

/** A section a search found: its page, its heading and the heading's anchor, and how well it matched. */
export type Found = { topic: string; heading: string; anchor: string; score: number }

/** The docs folder: beside `dist` in an install, two folders up from `src/cli` in the repository. */
export function docsDir(): string {
  const here = fileURLToPath(new URL('.', import.meta.url))
  const found = [join(here, '..', 'docs'), join(here, '..', '..', 'docs')].find((path) => existsSync(join(path, 'index.md')))
  if (!found) throw new Failure('no_docs', "This install doesn't carry the docs.", { hint: 'They are in the repository under packages/muster/docs.' })
  return found
}

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => (entry.isDirectory() ? files(join(dir, entry.name)) : entry.name.endsWith('.md') ? [join(dir, entry.name)] : []))

const field = (front: string, key: string) => new RegExp(`^${key}: (.*)$`, 'm').exec(front)?.[1]?.trim() ?? ''

/** Every page, the index first, then in the order the folders give. */
export function readPages(dir = docsDir()): Page[] {
  const pages = files(dir).map((path) => {
    const markdown = readFileSync(path, 'utf8')
    const front = /^---\n([\s\S]*?)\n---\n/.exec(markdown)?.[1] ?? ''
    const name = relative(dir, path).split('\\').join('/')
    const topic = name.replace(/\.md$/, '').split('/').map((part) => part.replace(/^[0-9]+-/, '')).join('/')
    return { topic, path: name, title: field(front, 'title') || topic, description: field(front, 'description'), markdown }
  })
  return [...pages.filter((page) => page.topic === 'index'), ...pages.filter((page) => page.topic !== 'index')]
}

/** A page's markdown to read in a terminal: its title as a heading and its summary, in place of the frontmatter. */
export const pageText = (page: Page): string => [`# ${page.title}`, page.description, page.markdown.replace(/^---\n[\s\S]*?\n---\n/, '').trim()].filter(Boolean).join('\n\n')

const last = (topic: string) => topic.slice(topic.lastIndexOf('/') + 1)

/**
 * The page a name means: its topic (`concepts/tasks`), or its last word (`tasks`) when only one page ends in
 * it. Two pages that end in it are named, and neither is guessed. A name that is no page is an error with
 * the one most likely meant: a slip of the keys, or a page whose name holds it.
 */
export function findPage(pages: readonly Page[], name: string): Page {
  const asked = name.toLowerCase().replace(/^\/+|\/+$/g, '').replace(/\.md$/, '')
  const exact = pages.find((page) => page.topic === asked)
  if (exact) return exact
  const ending = pages.filter((page) => last(page.topic) === asked)
  if (ending.length === 1) return ending[0]!
  if (ending.length > 1) throw misuse('ambiguous_topic', `More than one page is called "${name}".`, `It is one of: ${ending.map((page) => page.topic).join(', ')}.`)
  const short = (page: Page) => (pages.filter((other) => last(other.topic) === last(page.topic)).length === 1 ? last(page.topic) : page.topic)
  const near = pages
    .flatMap((page) => [page.topic, last(page.topic)].map((said) => [page, distance(asked, said)] as const))
    .sort((a, b) => a[1] - b[1])[0]
  const meant = near && near[1] <= Math.min(2, Math.floor(asked.length / 2)) ? near[0] : asked.length >= 3 ? pages.find((page) => page.topic.includes(asked)) : undefined
  if (meant) throw new Failure('unknown_topic', `No page is called "${name}".`, { exit: 2, hint: `Did you mean mu docs ${short(meant)}?`, next: ['mu docs'] })
  throw misuse('unknown_topic', `No page is called "${name}".`, 'mu docs lists the pages.')
}

/** A heading as the site anchors it: no backticks, lower case, each space a dash, what isn't a letter, digit, dash or underscore dropped. */
const anchorOf = (heading: string) =>
  heading
    .replace(/`/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
    .replace(/ /g, '-')

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []

/**
 * Each `##` and `###` section of a page, outside code fences; what is above the first is under the page's
 * title. A heading's anchor is the site's: a second heading with the same anchor on a page gets `-1`.
 */
function sections(page: Page) {
  const out: { heading: string; anchor: string; body: string[] }[] = [{ heading: page.title, anchor: '', body: [page.description] }]
  const seen = new Map<string, number>()
  let fenced = false
  for (const line of page.markdown.replace(/^---\n[\s\S]*?\n---\n/, '').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    const heading = fenced ? null : /^(#{1,6})\s+(.+?)\s*#*$/.exec(line)
    if (!heading) {
      out.at(-1)!.body.push(line)
      continue
    }
    const base = anchorOf(heading[2]!)
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    const anchor = count ? `${base}-${count}` : base
    if (heading[1]!.length === 2 || heading[1]!.length === 3) out.push({ heading: heading[2]!, anchor, body: [] })
    else out.at(-1)!.body.push(heading[2]!)
  }
  return out
}

/** How much more a word in a section's heading or its page's title counts than one in its text. */
const HEADING_WEIGHT = 3
const K1 = 1.2
const B = 0.75

/**
 * The sections that best match some words, ranked by BM25: each section is a document, a word counts for
 * less the more sections have it, and for less in a long section than in a short one. The words of a heading
 * and its page's title count `HEADING_WEIGHT` times. Sections no word is in are left out.
 */
export function searchDocs(pages: readonly Page[], query: string, limit = 10): Found[] {
  const asked = [...new Set(words(query))]
  if (asked.length === 0) return []
  const docs = pages.flatMap((page) =>
    sections(page).map((section) => {
      const terms = [...words(section.body.join('\n')), ...Array.from({ length: HEADING_WEIGHT }, () => [...words(section.heading), ...words(page.title)]).flat()]
      const counts = new Map<string, number>()
      for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1)
      return { topic: page.topic, heading: section.heading, anchor: section.anchor, length: terms.length, counts }
    }),
  )
  const average = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length
  const idf = new Map(asked.map((word) => [word, docs.filter((doc) => doc.counts.has(word)).length] as const).map(([word, df]) => [word, Math.log(1 + (docs.length - df + 0.5) / (df + 0.5))]))
  return docs
    .map((doc) => {
      let score = 0
      for (const word of asked) {
        const tf = doc.counts.get(word) ?? 0
        if (tf) score += idf.get(word)! * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * doc.length) / average)))
      }
      return { topic: doc.topic, heading: doc.heading, anchor: doc.anchor, score: Math.round(score * 1000) / 1000 }
    })
    .filter((found) => found.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
}
