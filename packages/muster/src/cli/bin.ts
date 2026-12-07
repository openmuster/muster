#!/usr/bin/env node
import { readFileSync } from 'node:fs'

// Ctrl-C is taken from the first moment: loading the CLI takes a while on a busy machine, and a signal before
// the handler is in place would end the process with no chance to stop cleanly or exit 130.
// A sandboxed `mu` reaches its board through the sandbox's proxy. The sandbox lists the board's address in
// NO_PROXY, which would send it direct and be refused, so the list goes before anything can fetch.
if (process.env.MUSTER_SANDBOXED === '1') {
  delete process.env.NO_PROXY
  delete process.env.no_proxy
}

const stop = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => stop.abort(signal))
// For `mu run`, a closed terminal or a dropped SSH session is a stop too, as SIGTERM: the run then stops its agent, gives its task
// back and revokes the token it made, rather than die with them unsettled. Every other command keeps SIGHUP's default and dies by
// it, so a supervisor still restarts `mu daemon run` and `mu serve`, and the daemon's guard counts it as a crash.
if (process.argv[2] === 'run') process.on('SIGHUP', () => stop.abort('SIGTERM'))
// A stderr nobody reads any more (the terminal or the parent went away) loses what is said there, and nothing
// else: a run still stops its agent and settles its task. A closed pipe says EPIPE, a terminal that hung up EIO.
process.stderr.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE' && error.code !== 'EIO') throw error
})
// So does a stdout whose terminal hung up, so a run stopped by the hangup still settles and revokes its token. A closed pipe
// on stdout keeps failing, so `mu tail | head` ends.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EIO') throw error
})

// Node 22 says on stderr, on every run, that its SQLite is experimental. That is noise for a person and
// breaks `--json` for a program reading stderr, so that one warning is dropped before SQLite loads.
const emitWarning = process.emitWarning
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const text = typeof warning === 'string' ? warning : warning.message
  if (text.includes('SQLite is an experimental feature')) return
  return (emitWarning as (...args: unknown[]) => void).call(process, warning, ...rest)
}) as typeof process.emitWarning

// A command that runs a board module runs it with the module's own muster. When that is another install,
// this process becomes that install's `mu` before loading anything else.
await (await import('./module.ts')).prepare(process.argv.slice(2), process.env)
const { main } = await import('./main.ts')
const { colourWanted } = await import('./colour.ts')

// `mu mcp` isn't a command that runs and ends: it serves the board to an agent over this process's own pipes.
if (process.argv[2] === 'mcp' && process.argv.length === 3) {
  const { mcp } = await import('./mcp.ts')
  await mcp(process.stdin, process.stdout, process.env, main)
  process.exit(0)
}

const code = await main(process.argv.slice(2), {
  out: (text) => void process.stdout.write(text + '\n'),
  err: (text) => void process.stderr.write(text + '\n'),
  stdin: () => readFileSync(0, 'utf8'),
  env: process.env,
  tty: process.stdout.isTTY === true,
  colour: colourWanted(process.env, process.stdout.isTTY === true),
  stop: stop.signal,
})
process.exitCode = code
// Stopped by a signal, a command has already cleaned up: whatever it was still waiting on, such as a
// cloud run's open request, mustn't keep the process alive. Its output is flushed first.
if (stop.signal.aborted) process.stdout.write('', () => process.stderr.write('', () => process.exit(code)))
