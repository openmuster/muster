// The text/event-stream parser `source.stream()` reads SSE with: pure, fed pieces of a stream as they could come.
import { describe, expect, it } from 'vitest'
import { SseParser } from '../src/sources/sse.ts'

/** Every event in `pieces`, fed one after another to one parser. */
const read = (pieces: (string | Uint8Array)[], max = 1024, last = '') => {
  const parser = new SseParser(max, last)
  return { events: pieces.flatMap((piece) => parser.push(piece)), parser }
}

describe('the SSE parser', () => {
  it('reads data, joining its lines, with the event type and ID, and ignores comments and other fields', () => {
    const { events } = read([': a comment\nevent: deploy\ndata: one\ndata:two\nid: 7\nfoo: bar\n\ndata: next\n\n'])
    expect(events).toEqual([
      { data: 'one\ntwo', type: 'deploy', id: '7', lastEventId: '7', oversized: false },
      { data: 'next', type: 'message', id: null, lastEventId: '7', oversized: false },
    ])
  })

  it('takes CRLF, LF and CR line ends, a CRLF split across pieces included', () => {
    expect(read(['data: a\r\n\r\ndata: b\r\rdata: c\n\n']).events.map((event) => event.data)).toEqual(['a', 'b', 'c'])
    // A CR at the end of one piece and its LF at the start of the next are one line end, not two.
    expect(read(['data: a\r', '\ndata: b\r', '\n\r', '\n']).events.map((event) => event.data)).toEqual(['a\nb'])
  })

  it('reads a character split across pieces, and drops a BOM at the start', () => {
    const bytes = new TextEncoder().encode('﻿data: héllo ✓\n\n')
    const pieces = Array.from(bytes, (byte) => Uint8Array.of(byte))
    expect(read(pieces).events.map((event) => event.data)).toEqual(['héllo ✓'])
  })

  it('a field with no colon is that field with no value, and one leading space is taken off a value', () => {
    expect(read(['data\n\ndata:  two spaces\n\n']).events.map((event) => event.data)).toEqual(['', ' two spaces'])
  })

  it('an event with no data is not one, but its ID still moves the stream on', () => {
    const { events, parser } = read(['id: 5\n\nevent: ping\n\ndata: x\n\n'])
    expect(events).toEqual([{ data: 'x', type: 'message', id: null, lastEventId: '5', oversized: false }])
    expect(parser.lastEventId).toBe('5')
  })

  it('an ID is the last ID only once its event ends: one cut off by a drop never is', () => {
    const parser = new SseParser(1024, '1')
    expect(parser.push('id: 5\ndata: par')).toEqual([])
    expect(parser.lastEventId).toBe('1')
    expect(parser.push('t\n\n')).toEqual([{ data: 'part', type: 'message', id: '5', lastEventId: '5', oversized: false }])
    expect(parser.lastEventId).toBe('5')
  })

  it('an ID with NUL in it is ignored, and the last ID starts where it is told to', () => {
    const { events } = read(['id: a\0b\ndata: x\n\n'], 1024, '3')
    expect(events).toEqual([{ data: 'x', type: 'message', id: null, lastEventId: '3', oversized: false }])
  })

  it('keeps retry when it is all digits, and nothing else', () => {
    expect(read(['retry: 2500\n\n']).parser.retry).toBe(2500)
    expect(read(['retry: 2.5\n\nretry: soon\n\n']).parser.retry).toBe(null)
  })

  it('discards an event the stream ended before finishing', () => {
    expect(read(['data: done\n\ndata: not done\n']).events.map((event) => event.data)).toEqual(['done'])
  })

  it('marks an event over the cap, keeping its ID, and goes on with the next', () => {
    const { events } = read([`id: 9\ndata: ${'x'.repeat(600)}\ndata: ${'y'.repeat(600)}\n\ndata: after\n\n`], 1000)
    expect(events).toEqual([
      { data: '', type: 'message', id: '9', lastEventId: '9', oversized: true },
      { data: 'after', type: 'message', id: null, lastEventId: '9', oversized: false },
    ])
  })

  it('drops a line too long to hold as it comes, never keeping it whole, and its tail ends no event', () => {
    const parser = new SseParser(1000)
    const events = [...parser.push('data: '), ...parser.push('z'.repeat(5000)), ...parser.push('z'.repeat(5000)), ...parser.push('\n'), ...parser.push('\ndata: after\n\n')]
    expect(events.map((event) => [event.oversized, event.data])).toEqual([
      [true, ''],
      [false, 'after'],
    ])
  })
})
