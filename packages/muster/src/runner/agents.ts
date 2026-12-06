import { isModelId, modelUsage, type ModelUsage } from '../model.ts'

/** How a run ended, as far as the board cares. */
export type ExitKind = 'ok' | 'quota' | 'auth' | 'bad_resume' | 'crash' | 'timeout' | 'idle_timeout' | 'stopped'

export type Usage = { input: number; output: number }
/** `models` are the models the agent said answered it, in the shape of a `model.used` event, the one that used the most tokens first. */
export type Parsed = { sessionId?: string; usage?: Usage; costUsd?: number; models?: ModelUsage[]; terminal: boolean; error?: string }

/** `safe` passes no flag that widens what the agent may do. `bypass` is the agent's own skip-permissions flag, and is always asked for by name. */
export type PermissionMode = 'safe' | 'bypass'

/**
 * How to run one agent CLI headlessly and read what it printed. It is code, not config: every agent
 * needed its own parsing state and its own error text.
 */
export type Agent = {
  name: string
  /** `full` loads everything the person's own setup has: plugins, skills, connected tools. The default is lean. */
  command(options: { resume?: string; permissionMode: PermissionMode; model?: string; full?: boolean; writable?: string[] }): { bin: string; args: string[] }
  /** Environment the agent needs beyond PATH and HOME, by name: its own keys and config folders. */
  envKeys: string[]
  /**
   * How the agent reaches its model from a sandbox: the provider's host, the variable its key is read
   * from on the machine that starts the run, the headers that carry the key, and what the sandbox's
   * environment holds instead of it. `paths` are the only requests the key is added to, as regular
   * expressions over the path of a POST: asking the model, and nothing else that key can do. Absent for an agent whose model isn't ours to know.
   */
  model?: { host: string; keyEnv: string; paths: string[]; headers(key: string): Record<string, string>; env(placeholder: string): Record<string, string> }
  parse(stdout: string): Parsed
  classify(result: { code: number | null; signal: NodeJS.Signals | null; parsed: Parsed; stderr: string }): ExitKind
}

/**
 * Whether a string is safe to hand an agent as the session to resume. It comes from a label anyone
 * who can label may set, so it is held to the shape of an ID and can never be read as a flag.
 */
export const isSessionId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)

/** What a lean Claude Code worker keeps: enough to read, change and run things. */
export const LEAN_TOOLS = 'Bash,Read,Edit,Write,Grep,Glob'

const jsonLines = (stdout: string): Record<string, any>[] =>
  stdout
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, any>]
      } catch {
        return []
      }
    })

/**
 * The models a run reported, the one that used the most tokens first, each in the shape of a `model.used` event.
 * They are ranked as reported, then checked: when the one that used the most isn't a model's ID with whole token
 * counts, none is recorded, rather than a smaller one in its place. Nothing reported is nothing.
 */
const reported = (models: { model: unknown; input: unknown; output: unknown; cost?: unknown }[]): ModelUsage[] | undefined => {
  const used = (model: (typeof models)[number]) => (Number(model.input) || 0) + (Number(model.output) || 0)
  const checked = [...models].sort((a, b) => used(b) - used(a)).map((model) => modelUsage(model))
  if (!checked[0]) return undefined
  return checked.filter((model): model is ModelUsage => model !== null)
}

const QUOTA = /usage limit|rate limit|quota|5-hour limit|too many requests|credit balance/i
const AUTH = /not logged in|please run \/login|invalid api key|authentication|unauthorized|invalid_grant|refresh token/i

function classifyBy(resume: RegExp) {
  return ({ code, signal, parsed, stderr }: Parameters<Agent['classify']>[0]): ExitKind => {
    if (signal === 'SIGTERM' || signal === 'SIGKILL' || signal === 'SIGINT') return 'stopped'
    if (code === 0 && parsed.terminal && !parsed.error) return 'ok'
    // Only what the agent itself reported as its failure is matched: never the model's own prose.
    const said = `${parsed.error ?? ''}\n${stderr}`
    if (resume.test(said)) return 'bad_resume'
    if (QUOTA.test(said)) return 'quota'
    if (AUTH.test(said)) return 'auth'
    return 'crash'
  }
}

export const claude: Agent = {
  name: 'claude',
  command({ resume, permissionMode, model, full }) {
    const args = ['--print', '--output-format', 'stream-json', '--verbose']
    // A worker needs a shell and files, not the person's whole setup. Measured on one machine: a session starts
    // at about 13,000 tokens this way, against about 52,000 with every plugin, skill and connected tool loaded.
    if (!full) args.push('--strict-mcp-config', '--disable-slash-commands', '--tools', LEAN_TOOLS)
    if (resume) args.push('--resume', resume)
    if (model) args.push('--model', model)
    if (permissionMode === 'bypass') args.push('--dangerously-skip-permissions')
    return { bin: 'claude', args }
  },
  // The last four are what its user set to stop it reporting home: a clean environment mustn't turn that back on.
  envKeys: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'AWS_PROFILE', 'AWS_REGION', 'DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', 'DISABLE_AUTOUPDATER', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'],
  model: {
    host: 'api.anthropic.com',
    keyEnv: 'ANTHROPIC_API_KEY',
    paths: ['^/v1/messages(/count_tokens)?(\\?.*)?$'],
    headers: (key) => ({ 'x-api-key': key }),
    // Only the model's host is open to the sandbox, so the calls that go elsewhere (telemetry, updates) are turned off.
    env: (placeholder) => ({ ANTHROPIC_API_KEY: placeholder, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' }),
  },
  parse(stdout) {
    const out: Parsed = { terminal: false }
    for (const event of jsonLines(stdout)) {
      if (typeof event.session_id === 'string') out.sessionId = event.session_id
      if (event.type !== 'result') continue
      out.terminal = true
      if (typeof event.total_cost_usd === 'number') out.costUsd = event.total_cost_usd
      // Per-model usage counts subagents too; the top-level figure doesn't.
      const models = Object.values((event.modelUsage ?? {}) as Record<string, any>)
      const usage = models.length
        ? models.reduce((sum, model) => ({ input: sum.input + (model.inputTokens ?? 0) + (model.cacheCreationInputTokens ?? 0) + (model.cacheReadInputTokens ?? 0), output: sum.output + (model.outputTokens ?? 0) }), { input: 0, output: 0 })
        : event.usage
          ? { input: (event.usage.input_tokens ?? 0) + (event.usage.cache_creation_input_tokens ?? 0) + (event.usage.cache_read_input_tokens ?? 0), output: event.usage.output_tokens ?? 0 }
          : undefined
      if (usage) out.usage = usage
      // The models that answered, as Claude Code names them: the keys of its per-model usage.
      const named = reported(
        Object.entries((event.modelUsage ?? {}) as Record<string, any>).map(([model, used]) => ({
          model,
          input: (used?.inputTokens ?? 0) + (used?.cacheCreationInputTokens ?? 0) + (used?.cacheReadInputTokens ?? 0),
          output: used?.outputTokens ?? 0,
          ...(typeof used?.costUSD === 'number' ? { cost: used.costUSD } : {}),
        })),
      )
      if (named) out.models = named
      if (event.is_error === true || (typeof event.subtype === 'string' && event.subtype.startsWith('error'))) out.error = String(event.result ?? event.subtype)
    }
    return out
  },
  classify: classifyBy(/no conversation found with session id/i),
}

export const codex: Agent = {
  name: 'codex',
  command({ resume, permissionMode, model, writable }) {
    // Found by running it: outside a Git repository Codex refuses to start without the first flag, and its
    // default sandbox can write nowhere, so it could neither do the work nor reach the board's file.
    const args = ['exec', '--json', '--skip-git-repo-check']
    if (model) args.push('--model', model)
    if (permissionMode === 'bypass') args.push('--dangerously-bypass-approvals-and-sandbox')
    else {
      args.push('--sandbox', 'workspace-write')
      for (const dir of writable ?? []) args.push('--add-dir', dir)
    }
    if (resume) args.push('resume', resume)
    args.push('-')
    return { bin: 'codex', args }
  },
  // Codex reads its sign-in from its home folder, not from a key in the environment.
  envKeys: ['CODEX_HOME', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'],
  model: {
    host: 'api.openai.com',
    keyEnv: 'OPENAI_API_KEY',
    paths: ['^/v1/(responses|chat/completions)(\\?.*)?$'],
    headers: (key) => ({ authorization: `Bearer ${key}` }),
    env: (placeholder) => ({ OPENAI_API_KEY: placeholder }),
  },
  parse(stdout) {
    const out: Parsed = { terminal: false }
    // The model, if the thread or a turn names one: what Codex prints of itself, never what it was asked for.
    let model: string | undefined
    for (const event of jsonLines(stdout)) {
      if ((event.type === 'thread.started' || event.type === 'turn.started' || event.type === 'turn.completed') && isModelId(event.model)) model = event.model
      if (event.type === 'thread.started' && typeof event.thread_id === 'string') out.sessionId = event.thread_id
      if (event.type === 'turn.completed') {
        out.terminal = true
        const usage = event.usage ?? {}
        out.usage = { input: Math.max(0, (usage.input_tokens ?? 0) - (usage.cached_input_tokens ?? 0)) + (usage.cached_input_tokens ?? 0), output: usage.output_tokens ?? 0 }
      }
      if (event.type === 'turn.failed' || event.type === 'error') out.error = String(event.error?.message ?? event.message ?? 'failed')
    }
    const models = model ? reported([{ model, input: out.usage?.input ?? 0, output: out.usage?.output ?? 0 }]) : undefined
    if (models) out.models = models
    return out
  },
  classify: classifyBy(/no rollout found for thread id/i),
}

/** Any command: the prompt on stdin, and how it exits is all there is to know. */
export const generic = (bin: string, args: string[] = []): Agent => ({
  name: bin,
  command: () => ({ bin, args }),
  envKeys: [],
  parse: () => ({ terminal: true }),
  classify: ({ code, signal }) => (signal ? 'stopped' : code === 0 ? 'ok' : 'crash'),
})

export const AGENTS: Record<string, Agent> = { claude, codex }
