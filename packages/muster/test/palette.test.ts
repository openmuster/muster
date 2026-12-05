import { describe, expect, it } from 'vitest'
import { fuzzy, paletteItems, PER_KIND, said, searchItems } from '../src/inspect/app/palette.ts'
import type { TaskListing } from '../src/core/tasks.ts'
import type { ThreadSummary } from '../src/core/reads.ts'
import type { Message } from '../src/model.ts'

const task = (id: number, text: string, state: TaskListing['state'] = 'ready') => ({ id, state, text, channel: 'work/api', labels: {}, needs: [] }) as unknown as TaskListing
const message = (id: number, channel: string, text: string, thread = id) => ({ id, channel, text, thread }) as unknown as Message
const summary = (id: number, channel: string, text: string) => ({ message: message(id, channel, text), replies: 0, last: null, task: null }) as ThreadSummary
const nothing = { tasks: [], channels: [], threads: {}, open: undefined, actions: [] }

describe('the palette', () => {
  it('matches the letters typed in order, in any case, and ranks a match at a word or a path part first', () => {
    expect(fuzzy('api', 'work/api')).not.toBeNull()
    expect(fuzzy('API', 'work/api')).not.toBeNull()
    expect(fuzzy('wa', 'work/api')).not.toBeNull()
    expect(fuzzy('ipa', 'work/api')).toBeNull()
    expect(fuzzy('api', 'work/api')!).toBeGreaterThan(fuzzy('api', 'rapid')!)
    expect(fuzzy('red', 'Fix the redirect')!).toBeGreaterThan(fuzzy('red', 'Ready for review')!)
  })

  it('jumps to a task by its ID, with or without #, before anything that only contains the digits', () => {
    const known = { ...nothing, tasks: [task(3, 'one'), task(12, 'two'), task(31, 'three')] }
    for (const typed of ['12', '#12']) expect(paletteItems(typed, known)[0]).toMatchObject({ kind: 'task', id: 12 })
    expect(paletteItems('3', known).map((item) => item.key).slice(0, 2)).toEqual(['task-3', 'task-31'])
  })

  it('lists channels, tasks and the threads the page has read, each kind at most a few, and none twice', () => {
    const tasks = Array.from({ length: 20 }, (_, n) => task(n + 1, `redirect step ${n}`))
    const known = { ...nothing, tasks, channels: [{ path: 'work/api' }, { path: 'general' }], threads: { 'work/api': [summary(1, 'work/api', 'redirect step 0'), summary(40, 'work/api', 'the redirect plan')] } }
    const items = paletteItems('redirect', known)
    expect(items.filter((item) => item.kind === 'task')).toHaveLength(PER_KIND)
    // A thread that is a task is listed as the task.
    expect(items.filter((item) => item.kind === 'thread').map((item) => item.key)).toEqual(['thread-40'])
    expect(paletteItems('api', known).filter((item) => item.kind === 'channel').map((item) => item.label)).toEqual(['#work/api'])
    expect(new Set(items.map((item) => item.key)).size).toBe(items.length)
  })

  it('offers the open task\'s actions first, as the pane does, and only those', () => {
    const open = task(7, 'the work', 'claimed')
    const items = paletteItems('', { ...nothing, tasks: [open], open, actions: ['complete', 'release', 'fail'] })
    expect(items.filter((item) => item.kind === 'action').map((item) => item.label)).toEqual(['complete #7', 'release #7', 'fail #7'])
    expect(paletteItems('rel', { ...nothing, tasks: [open], open, actions: ['complete', 'release', 'fail'] })[0]).toMatchObject({ kind: 'action', action: 'release', task: 7 })
    expect(paletteItems('', { ...nothing, tasks: [open], open: undefined, actions: [] }).filter((item) => item.kind === 'action')).toEqual([])
  })

  it('adds what the board found, once each, and nothing the palette already lists', () => {
    const listed = paletteItems('standup', { ...nothing, threads: { general: [summary(5, 'general', 'standup')] } })
    expect(listed.map((item) => item.key)).toEqual(['thread-5'])
    const found = searchItems([message(5, 'general', 'standup'), message(9, 'general', 'standup notes\nmore', 5), message(9, 'general', 'standup notes', 5), message(11, 'work/api', 'the standup')], listed)
    expect(found.map((item) => [item.key, item.label])).toEqual([
      ['message-9', 'standup notes'],
      ['message-11', 'the standup'],
    ])
    expect(found[0]).toMatchObject({ thread: 5, channel: 'general' })
  })

  it('tells a screen reader how many it lists, and when the board is still being searched', () => {
    expect(said(0, false)).toBe('no results')
    expect(said(1, false)).toBe('1 result')
    expect(said(3, true)).toBe('3 results, searching the board')
  })
})
