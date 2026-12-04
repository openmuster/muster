import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { HELP } from '../src/cli/help.ts'
import { cli, tempDir } from './helpers.ts'

const SHELLS = ['zsh', 'bash', 'fish'] as const
const has = (shell: string) => {
  try {
    execFileSync('sh', ['-c', `command -v ${shell}`], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

// What the help names, read from it here and not by the code under test.
const COMMANDS = [...new Set([...HELP.matchAll(/^ {2}([a-z][a-z-]*)\b/gm)].map((match) => match[1]!))]
const FLAGS = [...new Set([...HELP.matchAll(/--([a-z][a-z-]*)/g)].map((match) => match[1]!))]

async function script(shell: string) {
  const dir = tempDir()
  const run = await cli(dir, ['completion', shell])
  expect([shell, run.code, run.stderr]).toEqual([shell, 0, ''])
  const path = join(dir, `mu.${shell}`)
  writeFileSync(path, run.stdout)
  return { text: run.stdout, path, dir }
}

/** What bash completes for a command line typed so far: the script loaded, the words given, _mu run. */
function bashCompletes(path: string, words: string[]) {
  const line = `source ${JSON.stringify(path)}; COMP_WORDS=(${words.map((word) => JSON.stringify(word)).join(' ')}); COMP_CWORD=${words.length - 1}; _mu; printf '%s\\n' "\${COMPREPLY[@]}"`
  return execFileSync('bash', ['--norc', '--noprofile', '-c', line], { encoding: 'utf8' }).split('\n').filter(Boolean)
}

describe('mu completion', () => {
  it('reads the help as this test does: a command and a flag in every group', () => {
    expect(COMMANDS.length).toBeGreaterThan(30)
    expect(COMMANDS).toEqual(expect.arrayContaining(['tasks', 'run', 'serve', 'completion']))
    expect(FLAGS).toEqual(expect.arrayContaining(['json', 'ready', 'idempotency-key', 'fresh', 'no-module']))
  })

  for (const shell of SHELLS) {
    it(`${shell}: every command and flag in the help is in the script`, async () => {
      const { text } = await script(shell)
      const word = (name: string) => new RegExp(`(^|[\\s'"(|])${name.replace(/-/g, '\\-')}($|[\\s'")|])`, 'm')
      expect(COMMANDS.filter((name) => !word(name).test(text))).toEqual([])
      const flag = (name: string) => (shell === 'fish' ? new RegExp(`-l ${name}\\b`) : new RegExp(`--${name}\\b`))
      expect(FLAGS.filter((name) => !flag(name).test(text))).toEqual([])
      // Both names the CLI installs as.
      expect(text).toContain('muster')
    })
  }

  it('bash: the script parses, and completes commands, a command\'s forms and its flags', async () => {
    const { text, path } = await script('bash')
    execFileSync('bash', ['-n', path])
    expect(text).toContain('complete')
    expect(bashCompletes(path, ['mu', 'tas'])).toEqual(['tasks'])
    expect(bashCompletes(path, ['mu', 'tasks', 'cl'])).toEqual(['claim'])
    expect(bashCompletes(path, ['mu', 'daemon', 'un'])).toEqual(['uninstall'])
    expect(bashCompletes(path, ['mu', 'tasks', 'claim', '--read'])).toEqual(['--ready'])
    expect(bashCompletes(path, ['mu', 'post', 'general', '--idem'])).toEqual(['--idempotency-key'])
    // What every command takes.
    expect(bashCompletes(path, ['mu', 'whoami', '--js'])).toEqual(['--json'])
    expect(bashCompletes(path, ['mu', 'completion', ''])).toEqual(['zsh', 'bash', 'fish'])
  })

  it.skipIf(!has('zsh'))('zsh: the script parses', async () => {
    execFileSync('zsh', ['-n', (await script('zsh')).path])
  })

  it.skipIf(!has('fish'))('fish: the script parses', async () => {
    execFileSync('fish', ['--no-execute', (await script('fish')).path])
  })

  it('a shell it has no script for is misuse, with the one that was meant', async () => {
    const dir = tempDir()
    const none = await cli(dir, ['completion'])
    expect([none.code, none.stdout, none.stderr.split('\n')[0]]).toEqual([2, '', 'error: Name a shell: mu completion zsh, bash or fish.'])
    const typo = await cli(dir, ['completion', 'zhs', '--json'])
    expect(typo.code).toBe(2)
    expect(JSON.parse(typo.stderr).error).toMatchObject({ reason: 'unknown_shell', hint: 'Did you mean mu completion zsh?' })
    const json = await cli(dir, ['completion', 'bash', '--json'])
    expect(JSON.parse(json.stdout)).toEqual({ shell: 'bash', script: (await script('bash')).text.replace(/\n$/, '') })
  })

  it('opens no board: it works with a board URL set and no token', async () => {
    const run = await cli(tempDir(), ['completion', 'fish'], { env: { MUSTER_URL: 'https://board.example' } })
    expect([run.code, run.stderr]).toEqual([0, ''])
  })
})
