import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { source, type SourceApi, type SourceTo } from './source.ts'

export type DeliveryKind = 'linear' | 'github' | 'ci'

/** One authenticated producer, one fixed destination. Payloads never choose a command,
 * author or channel. Keep the receiver separate from the board's owner API. */
export function signedSource(kind: DeliveryKind, secret: string, to: SourceTo) {
  if (secret.length < 16 || to.ready) throw new Error('Use a signing secret and a held destination.')
  let active: SourceApi | undefined
  const declaration = source.custom({
    to, perMinute: 30,
    start(api) {
      active = api
      return () => { if (active === api) active = undefined }
    },
  })
  async function receive(raw: Buffer, headers: Headers, now = Date.now()) {
    if (raw.length > 2 * 1024 * 1024) return 413
    const linear = kind === 'linear'
    const signature = headers.get(linear ? 'linear-signature' : 'x-hub-signature-256') ?? ''
    const expected = (linear ? '' : 'sha256=') + createHmac('sha256', secret).update(raw).digest('hex')
    if (Buffer.byteLength(signature) !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return 401
    let event
    try { event = JSON.parse(raw.toString()) } catch { return 400 }
    if (!event || typeof event !== 'object') return 400
    if (linear && (!Number.isSafeInteger(event.webhookTimestamp) || Math.abs(now - event.webhookTimestamp) > 60000)) return 400
    const part = linear ? event.data : kind === 'ci' ? event.workflow_run : event.issue
    const matches = linear ? event.type === 'Issue' && event.action === 'create'
      : kind === 'ci' ? event.action === 'completed' && part?.conclusion === 'failure'
      : event.action === 'opened' && !part?.pull_request
    if (!matches || !part) return 204
    const title = kind === 'ci' ? part.name : part.title
    if (typeof title !== 'string' || !title.trim() || !part.id) return 400
    if (!active || active.signal.aborted) return 503
    // The body is signed. Delivery headers are not, so they cannot define replay identity.
    const key = createHash('sha256').update(JSON.stringify([kind,part.id,part.run_attempt ?? null])).digest('hex')
    const link = linear ? part.url : part.html_url
    const written = await active.emit({ key, title: '[' + kind + '] ' + title.replace(/[\p{C}\p{Z}]+/gu,' ').slice(0,160),
      ...(typeof link === 'string' && /^https:\/\/[a-zA-Z0-9.-]+\/\S+$/.test(link) ? { body: link.slice(0,500) } : {}) })
    return written.id === null ? 429 : 202
  }
  return { declaration, receive }
}
