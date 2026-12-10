// Which client a `mu` call runs under, from a variable that client documents setting for the commands it runs. One of
// the places muster may name an agent's variables (AGENTS.md, "No favourite agent"): only `mu` reads it, to fill in a
// client claim nobody gave outright, and the board acts on nothing the claim says.
import type { ClientClaim } from '../model.ts'

/**
 * Each documented signal, and the client it names. A client that documents none has no entry here: it can say what
 * it is with `--client` or `MUSTER_CLIENT`. Nothing is guessed from a variable a client doesn't document for this.
 */
const SIGNALS: readonly { variable: string; value: string; client: string }[] = [
  // Claude Code sets it for the commands its Bash tool, hooks and MCP servers run: code.claude.com/docs/en/env-vars.
  { variable: 'CLAUDECODE', value: '1', client: 'claude-code' },
  // Gemini CLI sets it for the shell commands it runs.
  { variable: 'GEMINI_CLI', value: '1', client: 'gemini-cli' },
]

/** The client the environment's documented signals name, as a claim from `env`, or null when none is set. */
export function clientFromEnv(env: NodeJS.ProcessEnv): ClientClaim | null {
  const found = SIGNALS.find((signal) => env[signal.variable] === signal.value)
  return found ? { name: found.client, source: 'env' } : null
}
