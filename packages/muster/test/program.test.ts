import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { generic, runLocal } from '../src/index.ts'
import { findProgram, programFor } from '../src/runner/program.ts'
import { tempDir, WINDOWS } from './helpers.ts'

const NAME = 'fakeagent'
const FILE = WINDOWS ? `${NAME}.exe` : NAME
// Each program leaves `<itself>.ran` beside it, so the test sees which one ran. On Windows each is a copy of node.
const ARGS = ['-e', "require('fs').writeFileSync(process.execPath + '.ran', '')"]

/** A program called `fakeagent` in `dir`, that marks that it ran. */
function program(dir: string): string {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, FILE)
  if (WINDOWS) copyFileSync(process.execPath, path)
  else writeFileSync(path, '#!/bin/sh\ncat >/dev/null\ntouch "$0.ran"\n')
  chmodSync(path, 0o755)
  return path
}

const PATH = process.env.PATH
afterEach(() => {
  process.env.PATH = PATH
})

describe('a program muster starts by name, with its cwd in the agent\'s tree', () => {
  it('is never one the tree holds: a program left there, first on PATH, is passed over for the one outside', async () => {
    const tree = tempDir()
    const planted = program(tree)
    const real = program(join(tempDir(), 'bin'))
    // `.` and an empty entry name the working folder, as the tree's own path does.
    process.env.PATH = ['.', '', tree, join(real, '..'), PATH].join(delimiter)
    const ran = await runLocal({ agent: generic(NAME, ARGS), prompt: 'go', cwd: tree, logDir: join(tempDir(), 'logs') }).done
    expect(ran.notStarted).toBeUndefined()
    expect(existsSync(`${real}.ran`)).toBe(true)
    expect(existsSync(`${planted}.ran`)).toBe(false)
  })

  it('is refused, and never started, when the only one is inside the tree', async () => {
    const tree = tempDir()
    const planted = program(join(tree, 'node_modules', '.bin'))
    process.env.PATH = [join(tree, 'node_modules', '.bin'), PATH].join(delimiter)
    const ran = await runLocal({ agent: generic(NAME, ARGS), prompt: 'go', cwd: tree, logDir: join(tempDir(), 'logs') }).done
    expect(ran).toMatchObject({ kind: 'crash', notStarted: true, refused: { kind: 'program_in_tree', message: expect.stringContaining(planted) } })
    expect(readFileSync(ran.stderrPath, 'utf8')).toContain('inside the folder the agent works in')
    expect(existsSync(`${planted}.ran`)).toBe(false)
    // Nowhere at all: not started either, as before, and it says so.
    process.env.PATH = PATH
    expect((await runLocal({ agent: generic('no-such-agent-cli'), prompt: '', cwd: tree, logDir: join(tempDir(), 'logs') }).done).refused?.kind).toBe('program_not_found')
  })

  it('may be named outright by an absolute path outside the tree, as MUSTER_CLAUDE does', () => {
    const tree = tempDir()
    const planted = program(tree)
    const real = program(join(tempDir(), 'bin'))
    const setting = 'MUSTER_CLAUDE'
    expect(programFor('claude', [tree], { setting, from: { MUSTER_CLAUDE: real, PATH: tree } })).toEqual({ path: real })
    expect(programFor('claude', [tree], { setting, from: { MUSTER_CLAUDE: planted } })).toMatchObject({ refused: { kind: 'program_in_tree' } })
    expect(programFor('claude', [tree], { setting, from: { MUSTER_CLAUDE: FILE } })).toMatchObject({ refused: { kind: 'program_setting_invalid' } })
    expect(programFor('claude', [tree], { setting, from: { MUSTER_CLAUDE: join(tree, 'gone') } })).toMatchObject({ refused: { kind: 'program_not_found' } })
    // Unset, it is found on PATH like any other.
    expect(programFor(NAME, [tree], { setting, from: { PATH: [tree, join(real, '..')].join(delimiter) } })).toEqual({ path: real })
  })

  it('is found through a link only when what the link names is outside the tree too', () => {
    const tree = tempDir()
    const real = program(join(tempDir(), 'bin'))
    expect(findProgram(NAME, [tree], { PATH: join(real, '..') })).toEqual({ found: real })
    expect(findProgram(NAME, [join(real, '..', '..')], { PATH: join(real, '..') })).toEqual({ inside: real })
    // A name with a folder in it is the caller's own path, answered as given.
    expect(findProgram(`./${NAME}`, [tree], { PATH: '' })).toEqual({ found: `./${NAME}` })
  })

  it.runIf(WINDOWS)('on Windows, takes PATHEXT\'s .exe and .com in its order, never a .cmd, and reads Path in any case', () => {
    const dir = join(tempDir(), 'bin')
    mkdirSync(dir)
    writeFileSync(join(dir, 'claude.cmd'), '@echo off\r\n')
    expect(findProgram('claude', [], { Path: dir, PATHEXT: '.CMD;.EXE' })).toBeNull()
    writeFileSync(join(dir, 'claude.exe'), '')
    writeFileSync(join(dir, 'claude.com'), '')
    expect(findProgram('claude', [], { Path: dir, PATHEXT: '.CMD;.EXE;.COM' })).toEqual({ found: join(dir, 'claude.exe') })
    expect(findProgram('claude', [], { PATH: `"${dir}"`, PATHEXT: '.COM;.EXE' })).toEqual({ found: join(dir, 'claude.com') })
  })
})
