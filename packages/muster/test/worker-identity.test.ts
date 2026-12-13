import {it,expect} from 'vitest'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mkdtempSync,statSync,rmSync,readFileSync} from 'node:fs'
import {publicEncrypt,createPublicKey} from 'node:crypto'
const {identity}=await import(new URL('../scripts/worker.mjs',import.meta.url).href)
it('only the paired worker can apply or remove a dedicated provider key',async()=>{
 const root=mkdtempSync(join(tmpdir(),'identity-')),other=mkdtempSync(join(tmpdir(),'second-'))
 try{
  const a=identity(root),b=identity(other)
  const key=createPublicKey({key:Buffer.from(a.publicKey,'base64'),type:'spki',format:'der'})
  const wrap=(secret:string)=>publicEncrypt({key,oaepHash:'sha256'},Buffer.from(JSON.stringify({provider:'claude',secret}))).toString('base64')
  await expect(b.apply(wrap('fixture'))).rejects.toThrow()
  await a.apply(wrap('fixture'))
  const file=join(root,'providers.json')
  if (process.platform !== 'win32') expect(statSync(file).mode&0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(file,'utf8')).claude).toBe('fixture')
  expect(identity(root).publicKey).toBe(a.publicKey)
  await a.apply(wrap(''))
  expect(JSON.parse(readFileSync(file,'utf8'))).toEqual({})
 }finally{for(const path of [root,other])rmSync(path,{recursive:true,force:true})}
},20000)
