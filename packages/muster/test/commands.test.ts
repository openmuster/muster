import { describe, expect, it } from 'vitest'
import { joined, type Command } from '../src/cli/context.ts'
import { SPECS } from '../src/cli/main.ts'

const command = (): Command => ({ spec: {}, run: async () => 0 })

describe('the commands table', () => {
  it('joins the tables the command files hold, in the order given', () => {
    const a = command()
    const b = command()
    const c = command()
    const all = joined({ whoami: a }, { read: b, post: c })
    expect(Object.keys(all)).toEqual(['whoami', 'read', 'post'])
    expect(all.read).toBe(b)
  })

  it('refuses a name two tables both give, so one command never quietly stands in for another', () => {
    expect(() => joined({ read: command() }, { post: command() }, { read: command() })).toThrow('Two commands are named read.')
    expect(() => joined({ constructor: command() })).not.toThrow()
  })

  it('the CLI loads its table, joined without a clash', () => {
    expect(Object.keys(SPECS)).toEqual(expect.arrayContaining(['whoami', 'read', 'run', 'serve', 'daemon', 'tasks', 'mcp']))
  })
})
