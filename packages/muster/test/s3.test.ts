import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { board, env, s3Files } from '../src/index.ts'
import { signV4 } from '../src/files/s3.ts'
import { reason } from './helpers.ts'

const idOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

describe('s3Files', () => {
  it("signs a request as AWS's own Signature Version 4 test suite says (get-vanilla)", () => {
    // From botocore's tests/unit/auth/aws4_testsuite/get-vanilla, with its credentials from tests/unit/auth/test_sigv4.py.
    const signed = signV4({
      method: 'GET',
      url: new URL('https://example.amazonaws.com/'),
      headers: { Host: 'example.amazonaws.com', 'X-Amz-Date': '20150830T123600Z' },
      payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      region: 'us-east-1',
      service: 'service',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    })
    expect(signed.canonical).toBe('GET\n/\n\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(signed.toSign).toBe('AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/service/aws4_request\nbb579772317eb040ac9ed261061d46c1f17a8133879d6129b6e1c25292927e63')
    expect(signed.authorization).toBe('AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31')
  })

  it('puts and gets one object per file, at the URL its endpoint gives, and only a 404 is a file that is not there', async () => {
    const calls: { method: string; url: string; headers: Headers }[] = []
    let answer = (_url: string): Response => new Response(null, { status: 200 })
    const fetcher = (async (url: URL, init: RequestInit) => {
      calls.push({ method: String(init.method), url: String(url), headers: new Headers(init.headers) })
      return answer(String(url))
    }) as unknown as typeof fetch
    const bytes = Buffer.from('hello')
    const id = idOf(bytes)
    const r2 = s3Files({ bucket: 'board-files', region: 'auto', endpoint: 'https://acct.r2.cloudflarestorage.com', prefix: 'main/', accessKeyId: 'k', secretAccessKey: 's', fetch: fetcher })
    expect(r2.name).toBe('s3://acct.r2.cloudflarestorage.com/board-files/main/')
    await r2.put(id, bytes)
    expect(calls[0]).toMatchObject({ method: 'PUT', url: `https://acct.r2.cloudflarestorage.com/board-files/main/${id}` })
    // The body's hash, signed: the store refuses bytes changed on the way.
    expect(calls[0]!.headers.get('x-amz-content-sha256')).toBe(id)
    expect(calls[0]!.headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 Credential=k\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/)
    const aws = s3Files({ bucket: 'board-files', region: 'eu-west-1', accessKeyId: 'k', secretAccessKey: 's', fetch: fetcher })
    answer = () => new Response(bytes)
    expect(Buffer.from((await aws.get(id))!).toString()).toBe('hello')
    expect(calls[1]!.url).toBe(`https://board-files.s3.eu-west-1.amazonaws.com/${id}`)
    answer = () => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 })
    expect(await aws.get(id)).toBeNull()
    // A 403 may be a missing key to one that can't list the bucket, or a key that may not read it: never "gone".
    answer = () => new Response('<Error><Code>AccessDenied</Code><Message>x</Message></Error>', { status: 403 })
    await expect(aws.get(id)).rejects.toThrow('S3 answered 403 AccessDenied')
    answer = () => new Response('', { status: 503 })
    await expect(aws.put(id, bytes)).rejects.toThrow('S3 answered 503')
    answer = () => new Response(null, { status: 301, headers: { location: 'https://elsewhere.example/' } })
    await expect(aws.get(id)).rejects.toThrow('S3 answered 301')
  })

  it('reads env() secrets when a file is first stored, never when the module is read, and names one that is not set', async () => {
    const name = `MUSTER_TEST_S3_SECRET_${Date.now()}`
    let asked = 0
    const store = s3Files({ bucket: 'board-files', endpoint: 'http://127.0.0.1:1', accessKeyId: 'k', secretAccessKey: env(name), fetch: (async () => (asked++, new Response(null))) as unknown as typeof fetch })
    await expect(store.put(idOf(Buffer.from('x')), Buffer.from('x'))).rejects.toThrow(`${name} isn't set, and the S3 store's secretAccessKey names it`)
    expect(asked).toBe(0)
    process.env[name] = 'now-set'
    try {
      await store.put(idOf(Buffer.from('x')), Buffer.from('x'))
      expect(asked).toBe(1)
    } finally {
      delete process.env[name]
    }
  })

  it('refuses a bucket that is not one, a prefix that is not folders, and plain http anywhere but this machine', async () => {
    const base = { accessKeyId: 'k', secretAccessKey: 's' }
    expect(await reason(Promise.resolve().then(() => s3Files({ ...base, bucket: 'Not_A_Bucket' })))).toBe('invalid_files')
    expect(await reason(Promise.resolve().then(() => s3Files({ ...base, bucket: 'files', prefix: '../up' })))).toBe('invalid_files')
    // On AWS's own addresses a dotted bucket fails https; by path, at its endpoint, it doesn't.
    expect(await reason(Promise.resolve().then(() => s3Files({ ...base, bucket: 'acme.files' })))).toBe('invalid_files')
    expect(s3Files({ ...base, bucket: 'acme.files', endpoint: 'https://s3.eu-west-1.amazonaws.com' }).name).toBe('s3://s3.eu-west-1.amazonaws.com/acme.files/')
    expect(await reason(Promise.resolve().then(() => s3Files({ ...base, bucket: 'files', endpoint: 'http://s3.example.com' })))).toBe('invalid_files')
    expect(s3Files({ ...base, bucket: 'files', endpoint: 'http://127.0.0.1:9000' }).name).toBe('s3://127.0.0.1:9000/files/')
  })

  // Against a real store: S3_TEST_ENDPOINT, _BUCKET (which must exist), _REGION, _KEY and _SECRET. Not MUSTER_: the setup clears those.
  const live = process.env.S3_TEST_ENDPOINT
  it.skipIf(!live)('keeps a whole board\'s files in a real S3-compatible store', async () => {
    const files = s3Files({
      endpoint: live!,
      bucket: process.env.S3_TEST_BUCKET!,
      region: process.env.S3_TEST_REGION ?? 'us-east-1',
      prefix: `muster-test-${Date.now()}/`,
      accessKeyId: env('S3_TEST_KEY'),
      secretAccessKey: env('S3_TEST_SECRET'),
    })
    const team = board({ memory: true, files })
    const data = Buffer.from(`a file for a board, ${Date.now()}`)
    const stored = await team.filePut({ name: 'notes.txt', data: data.toString('base64') })
    const message = await team.post({ channel: 'dev', text: 'see', attachments: [stored] })
    expect(Buffer.from((await team.fileGet({ message: message.id, id: stored.id })).data, 'base64')).toEqual(data)
    expect(await files.get('0'.repeat(64))).toBeNull()
    await team.close()
  })
})
