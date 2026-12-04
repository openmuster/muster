import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { colourWanted } from '../src/cli/colour.ts'
import { main } from '../src/cli/main.ts'
import { cli, tempDir } from './helpers.ts'

const ESC = '\u001b'
// Every SGR sequence, ours or not: what is left once they are gone is what a person reads.
// eslint-disable-next-line no-control-regex
const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '')

/** Runs a command in this process and returns what it printed on stdout. `colour` is what bin.ts decided. */
async function out(dir: string, args: string[], colour: boolean) {
  const lines: string[] = []
  const code = await main(args, {
    out: (text) => void lines.push(text),
    err: (text) => void lines.push(text),
    stdin: () => '',
    tty: colour,
    colour,
    stop: new AbortController().signal,
    env: { HOME: dir, MUSTER_DIR: join(dir, 'board'), MUSTER_CONFIG: join(dir, 'config'), USER: 'ada' },
  })
  expect(code, lines.join("\n")).toBe(0)
  return lines.join('\n')
}

describe('colour', () => {
  it('is on at a terminal, off when piped, and NO_COLOR and FORCE_COLOR decide as Node does', () => {
    expect(colourWanted({}, true)).toBe(true)
    expect(colourWanted({}, false)).toBe(false)
    expect(colourWanted({ NO_COLOR: '1' }, true)).toBe(false)
    // An empty NO_COLOR is no request at all.
    expect(colourWanted({ NO_COLOR: '' }, true)).toBe(true)
    expect(colourWanted({ FORCE_COLOR: '1' }, false)).toBe(true)
    expect(colourWanted({ FORCE_COLOR: '' }, false)).toBe(true)
    expect(colourWanted({ FORCE_COLOR: 'true' }, false)).toBe(true)
    expect(colourWanted({ FORCE_COLOR: '3' }, false)).toBe(true)
    expect(colourWanted({ FORCE_COLOR: '0' }, true)).toBe(false)
    expect(colourWanted({ FORCE_COLOR: 'false' }, true)).toBe(false)
    // Both set: NO_COLOR wins.
    expect(colourWanted({ FORCE_COLOR: '1', NO_COLOR: '1' }, true)).toBe(false)
    expect(colourWanted({ TERM: 'dumb' }, true)).toBe(false)
    expect(colourWanted({ TERM: 'dumb', FORCE_COLOR: '1' }, false)).toBe(true)
  })

  describe('in what a command prints', () => {
    const dir = tempDir()
    beforeAll(async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-06-01T10:00:00Z'))
      // ready, claimed, blocked, failed, completed: one task in each state, and one whose text tries to colour itself.
      for (const text of ['ready one', 'claimed one', 'blocked one', 'failed one', 'completed one', `red \u001b[31mtext\u001b[0m and \ue000 a marker`]) {
        await out(dir, ['tasks', 'create', 'dev', text], false)
      }
      // A new board's tasks are 1, 3, 5 and on.
      await out(dir, ['tasks', 'claim', '3'], false)
      await out(dir, ['tasks', 'claim', '5'], false)
      await out(dir, ['tasks', 'block', '5', 'needs a key'], false)
      await out(dir, ['tasks', 'claim', '7'], false)
      await out(dir, ['tasks', 'fail', '7', 'broke'], false)
      await out(dir, ['tasks', 'claim', '9'], false)
      await out(dir, ['tasks', 'complete', '9', 'done'], false)
    })
    afterAll(() => void vi.useRealTimers())

    it('colours each state word and dims IDs, and reads the same once the colour is taken out', async () => {
      const coloured = await out(dir, ['tasks', '--state', 'all'], true)
      const flat = await out(dir, ['tasks', '--state', 'all'], false)
      expect(flat).not.toContain(ESC)
      expect(plain(coloured)).toBe(flat)
      for (const state of ['ready', 'claimed', 'blocked', 'failed', 'completed']) expect(coloured).toMatch(new RegExp(`\u001b\\[\\d+m${state}\u001b\\[0m`))
      expect(coloured).toContain(`${ESC}[2m#1${ESC}[0m`)
    })

    it('leaves the columns where they were', async () => {
      const coloured = (await out(dir, ['tasks', '--state', 'all'], true)).split('\n').map(plain)
      expect(coloured.map((line) => line.indexOf('#dev'))).toEqual((await out(dir, ['tasks', '--state', 'all'], false)).split('\n').map((line) => line.indexOf('#dev')))
    })

    it('colours thread reads, task outcomes and the event log the same way', async () => {
      for (const args of [['read', 'dev'], ['read', '5'], ['wait', '--after', '0'], ['tasks', 'unblock', '5'], ['tasks', 'claim', '1']]) {
        const coloured = await out(dir, args, true)
        expect(coloured, args.join(' ')).toContain(ESC)
        if (args[1] !== 'unblock' && args[1] !== 'claim') expect(plain(coloured), args.join(' ')).toBe(await out(dir, args, false))
      }
    })

    it("never lets a board's text colour itself: its escapes stay pictures and a marker of its own stays text", async () => {
      const coloured = await out(dir, ['read', '11'], true)
      expect(coloured).toContain('red \u241b[31mtext\u241b[0m and \ue000 a marker')
      // Only the colours muster chose are escapes; the text's own are not.
      // eslint-disable-next-line no-control-regex
      expect(coloured.replace(/\u001b\[(?:0|2|3[1-6])m/g, '')).not.toContain(ESC)
    })

    it('never colours --json', async () => {
      const json = await out(dir, ['tasks', '--state', 'all', '--json'], true)
      expect(json).not.toContain(ESC)
      expect(JSON.parse(json).tasks).toHaveLength(6)
    })
  })

  it('is off when piped, on with FORCE_COLOR, and off again with NO_COLOR or --json', async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'dev', 'one'])
    expect((await cli(dir, ['tasks'])).stdout).not.toContain(ESC)
    expect((await cli(dir, ['tasks'], { env: { FORCE_COLOR: '1' } })).stdout).toContain(`${ESC}[32mready${ESC}[0m`)
    expect((await cli(dir, ['tasks'], { env: { FORCE_COLOR: '1', NO_COLOR: '1' } })).stdout).not.toContain(ESC)
    expect((await cli(dir, ['tasks', '--json'], { env: { FORCE_COLOR: '1' } })).stdout).not.toContain(ESC)
    // stderr is for errors and stays plain.
    expect((await cli(dir, ['tasks', 'complete', '1'], { env: { FORCE_COLOR: '1' } })).stderr).not.toContain(ESC)
  })
})
