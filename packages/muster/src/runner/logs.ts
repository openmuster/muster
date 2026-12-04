import type { ChildProcess } from 'node:child_process'
import { closeSync, openSync, writeSync } from 'node:fs'
import { redactor } from '../config/redact.ts'

/** How long, after an agent's process group is gone, its output may take to drain before its log is closed. */
const DRAIN_MS = 2000

/**
 * An agent's log: what it prints to stdout and stderr, in two files only their owner can open, each with
 * every secret this process knows cut out before it is written. The files exist from the start, so a run
 * that never starts still has them. `closed` resolves once both are complete.
 */
export function agentLogs(stdoutPath: string, stderrPath: string): { attach(child: ChildProcess): void; closed(): Promise<void> } {
  const sinks = [stdoutPath, stderrPath].map((path) => {
    const fd = openSync(path, 'w', 0o600)
    return { fd, stream: redactor((bytes) => void writeSync(fd, bytes)), done: false }
  })
  const finish = (sink: (typeof sinks)[number]) => {
    if (sink.done) return
    sink.done = true
    sink.stream.end()
    closeSync(sink.fd)
  }
  let streams: (NodeJS.ReadableStream | null)[] = []
  const ended = (sink: (typeof sinks)[number], stream: NodeJS.ReadableStream | null) =>
    new Promise<void>((resolve) => {
      if (!stream) return resolve()
      stream.on('end', resolve).on('close', resolve).on('error', resolve)
    }).then(() => finish(sink))
  let draining: Promise<unknown> = Promise.resolve()
  return {
    attach(child) {
      streams = [child.stdout, child.stderr]
      streams.forEach((stream, index) => stream?.on('data', (chunk: Buffer) => sinks[index]!.done || sinks[index]!.stream.write(chunk)))
      draining = Promise.all(sinks.map((sink, index) => ended(sink, streams[index] ?? null)))
    },
    async closed() {
      // A process outside the group can hold a pipe open for ever: what came by then is the log.
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([draining, new Promise((resolve) => (timer = setTimeout(resolve, DRAIN_MS)))])
      clearTimeout(timer)
      for (const stream of streams) (stream as { destroy?: () => void } | null)?.destroy?.()
      for (const sink of sinks) finish(sink)
    },
  }
}
