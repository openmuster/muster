import { createHmac } from 'node:crypto'
import { join } from 'node:path'
import { board } from '../src/index.ts'
import { tempDir } from './helpers.ts'
import { expect, it, vi } from 'vitest'
import { signedSource } from '../src/sources/delivery.ts'

it('rejects invalid signatures, replays outside the Linear timestamp and irrelevant actions', async () => {
  const key = 'a-test-secret-for-sources'
  const { receive } = signedSource('linear',key,{channel:'test',creates:'task'})
  const raw = Buffer.from(JSON.stringify({type:'Issue',action:'create',data:{title:'test',id:1},webhookTimestamp:10}))
  const headers = new Headers({'linear-signature':createHmac('sha256',key).update(raw).digest('hex')})
  expect(await receive(raw,new Headers(),10)).toBe(401)
  expect(await receive(raw,headers,90000)).toBe(400)
  expect(await receive(raw,headers,10)).toBe(503)
  const other = Buffer.from('{}')
  expect(await receive(other,headers,10)).toBe(401)
  expect(()=>signedSource('ci',key,{channel:'test',creates:'task',ready:true})).toThrow()
})

it.each(['github','linear','ci'] as const)('records signed %s events once as held outside work', async kind => {
  const secret = 'fixture-signing-secret'
  const source = signedSource(kind,secret,{ channel:'qa',creates:'task' })
  const team = board({dir:join(tempDir(),'board'),principal:'local:user:ada',sources:{incoming:source.declaration}})
  const host = team.start({log:()=>{}})
  try {
    const issue = { id: 1, title: 'Review @[ada]' }
    const raw = Buffer.from(JSON.stringify(kind==='github' ? {action:'opened',issue} : kind==='ci' ?
      {action:'completed',workflow_run:{id:3,name:'Build',conclusion:'failure'}} : {action:'create',type:'Issue',data:issue,webhookTimestamp:100}))
    const hash = createHmac('sha256',secret).update(raw).digest('hex')
    const headers = new Headers(kind==='linear' ? {'linear-signature':hash} : {'x-hub-signature-256':'sha256='+hash})
    await vi.waitFor(async()=>expect(await source.receive(raw,headers,100)).toBe(202),{timeout:5000})
    expect(await source.receive(raw,headers,100)).toBe(202)
    const {threads}=await team.readChannel({channel:'qa'})
    expect(threads).toHaveLength(1)
    expect(threads[0]!.message.mentions).toEqual([])
    expect(threads[0]!.message.by.principal).toBe('source:incoming')
    expect((await team.task(threads[0]!.message.id))?.state).toBe('blocked')
  } finally { host.stop();await host.done;team.close() }
})
