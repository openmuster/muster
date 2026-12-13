import {it,expect} from 'vitest'
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Readable} from 'node:stream'

const worker=await import(new URL('../scripts/worker.mjs',import.meta.url).href)
// The paired checkout worker requires macOS or Linux (/usr/bin/git and /dev/null).
it.skipIf(process.platform === 'win32')('checks out a pack and runs checks against staged edits',async()=>{
 const root=mkdtempSync(join(tmpdir(),'git-')),dir=mkdtempSync(join(tmpdir(),'worker-'))
 const signal=AbortSignal.timeout(15000)
 const git=(...args:string[])=>execFileSync('/usr/bin/git',['-c','user.name=QA','-c','user.email=test@localhost','-c','commit.gpgsign=false',...args],{cwd:root,encoding:'utf8'}).trim()
 try{
  git('init','-q')
  writeFileSync(join(root,'file.txt'),'original\n')
  git('add','.')
  git('commit','-qm','base')
  const base=git('rev-parse','HEAD')
  const pack=execFileSync('/usr/bin/git',['pack-objects','--stdout','--revs'],{cwd:root,input:base+'\n'})
  await worker.checkout(dir,base,Readable.from([pack]),signal)
  expect(readFileSync(join(dir,'file.txt'),'utf8')).toBe('original\n')
  expect(()=>worker.stage(dir,[{path:'../other',text:'fail'}])).toThrow()
  await worker.stage(dir,[{path:'file.txt',text:'trailing space \n'}])
  expect(await worker.projectCheck(dir,'git diff --cached --check',signal)).not.toBe(0)
  await worker.stage(dir,[{path:'file.txt',text:'fixed\n'}])
  expect(readFileSync(join(dir,'file.txt'),'utf8')).toBe('fixed\n')
  expect(await worker.projectCheck(dir,'git diff --cached --check',signal)).toBe(0)
  await expect(worker.projectCheck(dir,'npm test; id',signal)).rejects.toThrow()
 }finally{for(const path of [dir,root])rmSync(path,{recursive:true,force:true})}
},20000)
