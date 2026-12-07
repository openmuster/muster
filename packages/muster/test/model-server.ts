import { createServer, type ServerResponse } from 'node:http'

/** What the model does next: call one tool, or say something and end its turn. */
export type Turn = { tool: { name: 'Bash' | 'Read' | 'Edit' | 'Write' | 'Grep'; input: Record<string, unknown> } } | { text: string }

type Block = { type?: string; text?: string; tool_use_id?: string; content?: unknown }
type Request = { model?: string; stream?: boolean; tools?: unknown[]; system?: unknown; messages?: { role?: string; content?: unknown }[] }

/** The text of a block list or a plain string, as the Messages API carries both. */
const textOf = (value: unknown): string => (typeof value === 'string' ? value : Array.isArray(value) ? value.map((block: Block) => (typeof block?.text === 'string' ? block.text : '')).join('') : '')

/**
 * The Anthropic Messages API as far as Claude Code needs it, answering from a script: each agent-loop request (one that offers tools) gets
 * the next turn, and past the end the model says `done`. What the tools returned is collected once each, in order, from every user message
 * of every request (not only the last); `system` holds each agent-loop request's system text.
 */
export async function modelServer(script: Turn[]): Promise<{ url: string; results: string[]; system: string[]; close(): Promise<void> }> {
  const results: string[] = []
  const system: string[] = []
  const seen = new Set<string>()
  let next = 0
  let sent = 0

  const sse = (res: ServerResponse, events: [string, Record<string, unknown>][]) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    res.end()
  }
  const reply = (model: string, turn: Turn): [string, Record<string, unknown>][] => {
    const id = `msg_${++sent}`
    const block = 'tool' in turn ? { type: 'tool_use', id: `toolu_${sent}`, name: turn.tool.name, input: {} } : { type: 'text', text: '' }
    const delta = 'tool' in turn ? { type: 'input_json_delta', partial_json: JSON.stringify(turn.tool.input) } : { type: 'text_delta', text: turn.text }
    return [
      ['message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: block }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool' in turn ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }],
      ['message_stop', { type: 'message_stop' }],
    ]
  }

  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0]
      if (req.method === 'POST' && path === '/v1/messages/count_tokens') {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end('{"input_tokens":10}')
      }
      if (req.method !== 'POST' || path !== '/v1/messages') {
        res.writeHead(404, { 'content-type': 'application/json' })
        return res.end('{"type":"error","error":{"type":"not_found_error","message":"not here"}}')
      }
      let request: Request = {}
      try {
        request = JSON.parse(body) as Request
      } catch {
        // An empty or broken body is answered like any request without tools.
      }
      const model = request.model ?? 'claude-test'
      for (const message of request.messages ?? []) {
        if (message.role !== 'user' || !Array.isArray(message.content)) continue
        for (const block of message.content as Block[]) {
          if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string' || seen.has(block.tool_use_id)) continue
          seen.add(block.tool_use_id)
          results.push(textOf(block.content))
        }
      }
      // A side request (a title, a summary) is answered without moving the script on.
      if (!Array.isArray(request.tools) || request.tools.length === 0) {
        if (request.stream) return sse(res, reply(model, { text: 'ok' }))
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ id: `msg_${++sent}`, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }))
      }
      system.push(textOf(request.system))
      sse(res, reply(model, script[next++] ?? { text: 'done' }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}`,
    results,
    system,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        // Claude Code keeps its connections alive: without this, close waits on them.
        server.closeAllConnections()
      }),
  }
}
