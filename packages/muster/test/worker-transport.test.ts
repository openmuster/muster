import {it,expect} from 'vitest'
import {mkdtempSync,symlinkSync,rmSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const {coordinator}=await import(new URL('../scripts/worker.mjs',import.meta.url).href) as {coordinator:(url:string)=>string}

it('accepts loopback and HTTPS coordinators only',()=>{
  expect(coordinator('http://127.0.0.1:4310')).toBe('http://127.0.0.1:4310/api/fleet')
  expect(coordinator('https://mac.example')).toBe('https://mac.example/api/fleet')
  for(const s of ['http://lan.example','https://user@host','https://host/foo']) expect(()=>coordinator(s)).toThrow()
})
it('runs from a symlinked dependency and rejects insecure pairing before connecting',()=>{
  const dir=mkdtempSync(join(tmpdir(),'worker-test-'))
  try{
    const path=join(dir,'worker.mjs')
    symlinkSync(new URL('../scripts/worker.mjs',import.meta.url),path)
    const result=spawnSync(process.execPath,[path],{encoding:'utf8',env:{MUSTER_PAIR:JSON.stringify({url:'http://example.org',dir})}})
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Use a private HTTPS coordinator address')
  }finally{rmSync(dir,{recursive:true,force:true})}
})
