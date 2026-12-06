import { readdirSync, readFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { refusal } from '../src/cli/mcp.ts'
import { cli, tempDir } from './helpers.ts'

const DOCS = join(import.meta.dirname, '..', 'docs')
const pages = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? pages(join(dir, entry.name)) : entry.name.endsWith('.md') ? [join(dir, entry.name)] : []))
const lines = (text: string) => text.trimEnd().split('\n')

/** A page's heading anchors as the site makes them: the rule `test/docs.test.ts` checks links against. */
function anchors(file: string): Set<string> {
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

describe('mu docs', () => {
  it('with no topic lists every page that ships, by a name without its numbers', async () => {
    const run = await cli(tempDir(), ['docs'])
    expect(run.code).toBe(0)
    const topics = lines(run.stdout).map((line) => line.split(/\s{2,}/)[0])
    expect(topics).toHaveLength(pages(DOCS).length)
    expect(topics).toEqual(expect.arrayContaining(['index', 'quickstart', 'concepts/tasks', 'sync/github', 'guides/coding-agents', 'reference/cli']))
    const json = JSON.parse((await cli(tempDir(), ['docs', '--json'])).stdout)
    expect(json.topics.find((topic: { topic: string }) => topic.topic === 'concepts/tasks')).toMatchObject({ title: 'Tasks', path: '01-concepts/08-tasks.md' })
  })

  it('prints a page as the markdown that ships, by its topic or its last word when that is one page', async () => {
    const dir = tempDir()
    const page = await cli(dir, ['docs', 'concepts/tasks'])
    expect(page.code).toBe(0)
    const shipped = readFileSync(join(DOCS, '01-concepts', '08-tasks.md'), 'utf8')
    expect(lines(page.stdout)[0]).toBe('# Tasks')
    expect(page.stdout).toContain(shipped.slice(shipped.indexOf('## A task is a thread')))
    expect((await cli(dir, ['docs', 'tasks'])).stdout).toBe(page.stdout)
    expect(JSON.parse((await cli(dir, ['docs', 'tasks', '--json'])).stdout)).toMatchObject({ topic: 'concepts/tasks', title: 'Tasks', markdown: shipped })
  })

  it('a topic that is no page is an error as data, with the one that was meant', async () => {
    const dir = tempDir()
    const typo = await cli(dir, ['docs', 'taks'])
    expect([typo.code, typo.stdout]).toEqual([2, ''])
    expect(lines(typo.stderr)).toEqual(['error: No page is called "taks".', '', '  Did you mean mu docs tasks?', '  mu docs'])
    const json = JSON.parse((await cli(dir, ['docs', 'taks', '--json'])).stderr)
    expect(json.error).toMatchObject({ reason: 'unknown_topic', hint: 'Did you mean mu docs tasks?', next: ['mu docs'] })
    const far = JSON.parse((await cli(dir, ['docs', 'zzzz', '--json'])).stderr)
    expect(far.error).toMatchObject({ reason: 'unknown_topic', hint: 'mu docs lists the pages.' })
    // Two pages end in the same word: both are named, and neither is guessed.
    const both = JSON.parse((await cli(dir, ['docs', 'overview', '--json'])).stderr)
    expect(both.error.reason).toBe('ambiguous_topic')
    expect(both.error.hint).toContain('concepts/overview')
    expect(both.error.hint).toContain('sync/overview')
  })

  it('search ranks the sections that match, and prints each page and heading', async () => {
    const dir = tempDir()
    const colour = await cli(dir, ['docs', 'search', 'NO_COLOR', 'FORCE_COLOR'])
    expect(colour.code).toBe(0)
    expect(lines(colour.stdout)[0]).toMatch(/^reference\/cli\s{2,}Colour$/)
    const lease = JSON.parse((await cli(dir, ['docs', 'search', 'a claim from a run that keeps nothing', '--json'])).stdout)
    expect(lease.results[0]).toMatchObject({ topic: 'concepts/tasks', heading: 'A claim from a run that keeps nothing', anchor: 'a-claim-from-a-run-that-keeps-nothing' })
    expect(lease.results.map((result: { score: number }) => result.score)).toEqual([...lease.results.map((result: { score: number }) => result.score)].sort((a, b) => b - a))
    expect(lines((await cli(dir, ['docs', 'search', 'claim', '--limit', '3'])).stdout)).toHaveLength(3)
    // Each result's anchor is one the page has, as the site makes them, so topic#anchor links to it.
    const many = JSON.parse((await cli(dir, ['docs', 'search', 'board', 'task', 'token', 'run', '--limit', '200', '--json'])).stdout).results as { topic: string; anchor: string }[]
    expect(many.length).toBeGreaterThan(100)
    const byTopic = new Map(pages(DOCS).map((path) => [path.slice(DOCS.length + 1).split(sep).join('/').replace(/\.md$/, '').split('/').map((part) => part.replace(/^[0-9]+-/, '')).join('/'), anchors(path)]))
    expect(many.filter((found) => found.anchor !== '' && !byTopic.get(found.topic)?.has(found.anchor))).toEqual([])
    expect((await cli(dir, ['docs', 'search', 'qqqzzzxxx'])).stdout).toBe('nothing found\n')
    const empty = await cli(dir, ['docs', 'search'])
    expect([empty.code, lines(empty.stderr)[0]]).toEqual([2, 'error: Say what to look for: mu docs search <words>.'])
  })

  it('opens no board', async () => {
    const run = await cli(tempDir(), ['docs', 'search', 'lease'], { env: { MUSTER_URL: 'https://board.example' } })
    expect([run.code, run.stderr]).toEqual([0, ''])
  })

  it('an agent on MCP can read and search the docs too', () => {
    expect(refusal(['docs'])).toBeNull()
    expect(refusal(['docs', 'search', 'lease', '--limit', '3'])).toBeNull()
  })
})
