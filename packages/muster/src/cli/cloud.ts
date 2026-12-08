// What a cloud run does here before and after its sandbox: the runner it starts on (E2B, Vercel or Cloudflare), the token and
// repository it is handed, the agent's claim, the wait for it to exit, and the pull request `--push` opens from what it left.
// A local run is in main.ts; the two share only what sits in context.ts and run-guards.ts, so neither loads the other.
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DESCRIPTION_READ_MAX, descriptionFile, imagePaths, pullDescription, pullRefs, pullTitle, pushesTask } from '../daemon/steps.ts'
import { keepSecret } from '../config/redact.ts'
import { Failure, misuse } from '../failure.ts'
import { parseCause } from '../model.ts'
import { AGENTS } from '../runner/agents.ts'
import { SANDBOX_ENV, cloudflare, vercel, type BaseRecord, type CloudRun, type CloudRunner } from '../runner/cloud.ts'
import { e2b } from '../runner/e2b.ts'
import { BUNDLE, BUNDLE_MAX, branchState, commentOnPullRequest, githubRepo, openPullRequest, pushBundle } from '../runner/github.ts'
import { githubApp, installationToken, type GithubApp } from '../runner/github-app.ts'
import { gitIn } from '../runner/worktrees.ts'
import { RELEASE_HOSTS, releaseTarball } from '../version.ts'
import { duration, id, list, on, str, type Parsed } from './args.ts'
import { configDir } from './claims.ts'
import { filled, print, sleep, stopCode, type Run } from './context.ts'
import { heldUnpushed, runToken } from './run-guards.ts'

/**
 * Whether a token is one to hand an agent in a sandbox. The sandbox's requests carry it, so whatever it
 * may do, anything that steers the agent may do: it has to be held to a profile and to named channels.
 * Read from the token itself, unverified: the board verifies it, and this is about what it would allow.
 */
function agentToken(token: string | undefined): asserts token is string {
  const made = 'On the machine that serves the board: mu token create --as <profile> --can \'<channel>/=read,post,react,label\' --ttl 2h'
  if (!token) throw new Failure('agent_token_missing', 'A cloud run needs a token made for the agent: set MUSTER_AGENT_TOKEN.', { hint: `Your own token is never passed on. ${made}` })
  let claims: { profile?: unknown; can?: unknown }
  try {
    claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as typeof claims
  } catch {
    throw new Failure('agent_token_too_wide', "MUSTER_AGENT_TOKEN isn't a muster token.", { hint: made })
  }
  const can = claims.can && typeof claims.can === 'object' ? (claims.can as Record<string, unknown>) : null
  const wide =
    typeof claims.profile !== 'string' || claims.profile === ''
      ? "isn't held to a profile, so its bearer could write as anyone"
      : !can || Object.keys(can).length === 0
        ? 'may do everything on the board'
        : Object.keys(can).includes('*')
          ? 'reaches every channel'
          : Object.values(can).some((permissions) => Array.isArray(permissions) && permissions.includes('manage'))
            ? 'may manage a channel'
            : null
  if (wide) throw new Failure('agent_token_too_wide', `MUSTER_AGENT_TOKEN ${wide}.`, { hint: `A sandbox gets a token for one profile and its own channels. ${made}` })
}

/** A repository a sandbox may be handed: an HTTPS address with no credential in it. */
function repoUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw misuse('invalid_repo', `"${value}" isn't a repository URL.`, 'Use its HTTPS clone address: https://github.com/acme/web.git')
  }
  if (url.protocol !== 'https:') throw misuse('invalid_repo', 'A sandbox clones over HTTPS only.', 'Use the HTTPS clone address: https://github.com/acme/web.git')
  if (url.username || url.password) throw misuse('invalid_repo', "A repository URL can't carry a credential: everything in the sandbox could read it.")
  return url.href
}

/**
 * Starts an agent on a task in a cloud sandbox and returns: the agent claims and settles the task
 * itself, through the board at MUSTER_URL, which the sandbox must be able to reach.
 */
export async function runInCloud(run: Run, parsed: Parsed, where: string, agent: (typeof AGENTS)[string]): Promise<number> {
  // --template names the E2B template for this run, in place of MUSTER_E2B_TEMPLATE: a workflow's own, say.
  const template = str(parsed.flags, 'template')
  if (template !== undefined) {
    if (where !== 'e2b') throw misuse('unknown_flag', `--template names an E2B template, and this run is on ${where}.`, 'Use it with --runner e2b, or leave it out.')
    run = { ...run, io: { ...run.io, env: { ...run.io.env, MUSTER_E2B_TEMPLATE: template } } }
  }
  // --ready --loop is a worker here with a sandbox (on Cloudflare, a container) per task; --ready alone is one sandbox that takes task after task.
  if (str(parsed.flags, 'ready') !== undefined && on(parsed.flags, 'loop')) return cloudWorker(run, parsed, where, agent)
  return cloudTask(run, parsed, where, agent)
}

/**
 * A worker that stays here and gives each task a sandbox of its own, as a swarm wants: it claims the
 * next ready task, as the agent, under a claim token made for it, and runs that one task in a new sandbox
 * with the token, so `mu run` there holds the same claim and no other worker can take it. Each task gets
 * its own checkout, so --push makes one pull request per task. Each run is waited on and ended before the
 * next task is claimed. It ends when nothing is ready for --wait.
 */
async function cloudWorker(run: Run, parsed: Parsed, where: string, agent: (typeof AGENTS)[string]): Promise<number> {
  const ready = str(parsed.flags, 'ready')!
  const profile = str(parsed.flags, 'as') ?? run.io.env.MUSTER_PROFILE
  if (!profile) throw new Failure('agent_token_missing', 'A worker needs to know who its agents are: pass --as <name>.', { hint: 'Each task gets a token made for that name, held to its channel.' })
  if (on(parsed.flags, 'detach')) throw misuse('push_unsupported', "A worker can't --detach: it stays to start each task's sandbox.")
  // A runner that can't start, or a --push with nothing to push to, is said once, before any task is claimed for it.
  repoAndPush(parsed, run.io.env)
  await cloudRunner(where, run.io.env, agent)
  const idle = duration(str(parsed.flags, 'wait') ?? '10m', 'wait') * 1000
  // As a worker here would: --label narrows which ready tasks it takes, and --by to whose.
  const labels = list(parsed.flags, 'label')
  const by = str(parsed.flags, 'by')
  const { ready: _, loop: __, wait: ___, push: ____, ...flags } = parsed.flags
  const push = on(parsed.flags, 'push')
  const owner = (await run.team.whoami()).principal
  let quietSince = Date.now()
  let failed = 0
  let worked = 0
  // Runs that failed to start, or were lost, in a row: each waits longer, and a few end the worker, as the next would likely fail too.
  let streak = 0
  while (!run.io.stop.aborted) {
    // One token per task: what the sandbox holds settles that task and no other.
    const claimToken = randomBytes(32).toString('base64url')
    let claimed: number | undefined
    try {
      claimed = (await run.team.as(profile).taskClaim({ ready, ...(labels.length ? { labels } : {}), ...(by !== undefined ? { by } : {}), token: claimToken })).task.id
    } catch (error) {
      if (!(error instanceof Failure && error.reason === 'nothing_ready')) throw error
    }
    if (claimed === undefined) {
      if (Date.now() - quietSince >= idle) break
      await sleep(Math.min(5000, idle), run.io.stop)
      continue
    }
    // Before its sandbox starts: the earlier steps' results quoted into it, and whether it pushes, from what
    // the daemon made it with. A task whose results couldn't be quoted is failed, and never run. A board that
    // couldn't answer gets the claim back and is tried again, as a run that couldn't start is.
    let pushing: boolean
    try {
      const unfilled = await filled(run, claimed, owner, claimToken, run.team.as(profile))
      if (unfilled !== null) {
        run.io.err(`failed   #${claimed}  ${unfilled}`)
        quietSince = Date.now()
        worked += 1
        failed += 1
        continue
      }
      pushing = await pushesTask(run.team, claimed, owner, push).catch(async (error: unknown) => {
        await run.team.as(profile).taskRelease({ id: claimed, token: claimToken }).catch(() => {})
        throw error
      })
    } catch (error) {
      streak += 1
      if (streak >= START_TRIES) throw error
      run.io.err(`not done  #${claimed}  ${error instanceof Error ? error.message : String(error)}; trying again`)
      await sleep(Math.min(1000 * 2 ** (streak - 1), 30_000), run.io.stop)
      continue
    }
    let unstarted: (Error & { worker?: 'retry' | 'stop' }) | undefined
    const code = await cloudTask(run, { ...parsed, positionals: [String(claimed)], flags: { ...flags, as: profile, ...(pushing ? { push: true } : {}) } }, where, agent, { claimToken }).catch((error: unknown) => {
      if (error instanceof Error && 'worker' in error) unstarted = error as Error & { worker: 'retry' | 'stop' }
      else run.io.err(`failed   #${claimed}  ${error instanceof Error ? error.message : String(error)}`)
      return 1
    })
    quietSince = Date.now()
    if (unstarted) {
      // Its claim was given back: the task is ready again for whoever can start it.
      streak += 1
      if (unstarted.worker === 'stop' || streak >= START_TRIES) {
        if (unstarted instanceof Failure) throw unstarted
        throw new Failure('runner_start_failed', `#${claimed} couldn't be run, so this worker stopped: ${unstarted.message}. Its claim was given back.`, { hint: unstarted.worker === 'stop' ? 'Check the runner\'s settings, such as MUSTER_CF_SECRET, before starting it again.' : 'Try again later.' })
      }
      run.io.err(`not done  #${claimed}  ${unstarted.message}; trying again`)
      await sleep(Math.min(1000 * 2 ** (streak - 1), 30_000), run.io.stop)
      continue
    }
    streak = 0
    worked += 1
    if (code !== 0) failed += 1
  }
  if (run.io.stop.aborted) return stopCode(run.io.stop)
  if (!run.json) run.io.out(`nothing more is ready: worked ${worked} ${worked === 1 ? 'task' : 'tasks'}${failed ? `, ${failed} of them not cleanly` : ''}`)
  return failed ? 1 : 0
}

/** A package name as it is, a file path as a file URL: `import('C:\\...')` reads the drive letter as a URL scheme. */
const specifier = (name: string) => (isAbsolute(name) ? pathToFileURL(name).href : name)

/** The runner a cloud run starts on, from this machine's settings: a misuse or a config error before anything is claimed or started. */
async function cloudRunner(where: string, env: Run['io']['env'], agent: (typeof AGENTS)[string]): Promise<CloudRunner> {
  if (where === 'cloudflare') {
    if (!env.MUSTER_CF_WORKER || !env.MUSTER_CF_SECRET) throw new Failure('runner_not_configured', 'The Cloudflare runner needs MUSTER_CF_WORKER (your Worker\'s URL) and MUSTER_CF_SECRET.', { hint: 'Deploy templates/cloudflare-runner first.' })
    return cloudflare({ worker: env.MUSTER_CF_WORKER, secret: env.MUSTER_CF_SECRET })
  } else if (where === 'vercel') {
    let sdk: { Sandbox?: unknown }
    try {
      sdk = (await import(/* @vite-ignore */ specifier(env.MUSTER_VERCEL_SDK ?? '@vercel/sandbox'))) as { Sandbox?: unknown }
    } catch {
      throw new Failure('runner_not_installed', "The Vercel runner needs @vercel/sandbox, which isn't installed.", { hint: 'npm i @vercel/sandbox' })
    }
    // GitHub is open only while mu installs; the agent starts with it closed.
    // A kept base with muster installed is forked for each run, unless MUSTER_VERCEL_BASE=off.
    return vercel({ Sandbox: sdk.Sandbox as never, setupHosts: RELEASE_HOSTS, credentials: vercelCredentials(env), base: env.MUSTER_VERCEL_BASE !== 'off', bases: fileBases(join(configDir(), 'vercel-bases.json')) })
  } else if (where === 'e2b') {
    if (!env.E2B_API_KEY || !env.MUSTER_E2B_TEMPLATE) throw new Failure('runner_not_configured', 'The E2B runner needs E2B_API_KEY and MUSTER_E2B_TEMPLATE (a template with the agent\'s CLI in it).', { hint: 'Build the template in templates/e2b-runner first.' })
    let sdk: { Sandbox?: unknown; Secret?: unknown }
    try {
      sdk = (await import(/* @vite-ignore */ specifier(env.MUSTER_E2B_SDK ?? 'e2b'))) as typeof sdk
    } catch {
      throw new Failure('runner_not_installed', "The E2B runner needs the e2b package, which isn't installed.", { hint: 'npm i e2b' })
    }
    // Said here, before a task is claimed or a token made for it: a worker would otherwise be refused once per task.
    const keyed = agent.model && (env.MUSTER_E2B_MODEL_SECRET ? 'MUSTER_E2B_MODEL_SECRET' : env[agent.model.keyEnv] ? agent.model.keyEnv : undefined)
    if (agent.model && keyed && env.MUSTER_E2B_KEY_ANY_PATH !== '1') {
      throw Object.assign(new Failure('model_key_unscoped', `E2B adds the model's key to every request to ${agent.model.host}, not only the ones that ask the model: an agent that is steered could use it for anything that key can do there.`, { hint: `Set MUSTER_E2B_KEY_ANY_PATH=1 to accept that, with a key made for this alone. Or unset ${keyed} and sign the agent in inside your template.` }), { worker: 'stop' as const })
    }
    if (!sdk.Sandbox || !sdk.Secret) throw new Failure('runner_too_old', "This e2b package can't store a secret for a sandbox's requests, so the board's token would have to go inside the sandbox.", { hint: 'npm i e2b@latest' })
    // A kept snapshot with muster installed is what each run starts from, unless MUSTER_E2B_BASE=off.
    // GitHub is open only while mu installs; the agent starts with it closed. E2B adds a credential to every request
    // to its host, so a model key is used there only when that is asked for by name.
    return e2b({ sdk: sdk as never, apiKey: env.E2B_API_KEY, template: env.MUSTER_E2B_TEMPLATE, setupHosts: RELEASE_HOSTS, keyAnyPath: env.MUSTER_E2B_KEY_ANY_PATH === '1', base: env.MUSTER_E2B_BASE !== 'off', bases: fileBases(join(configDir(), 'e2b-bases.json')), ...(env.E2B_DOMAIN ? { domain: env.E2B_DOMAIN } : {}), ...(env.MUSTER_E2B_MODEL_SECRET ? { modelSecret: env.MUSTER_E2B_MODEL_SECRET } : {}) })
  } else throw misuse('unknown_runner', `No runner "${where}".`, 'One of: local, vercel, cloudflare, e2b.')
}

/** The repository a cloud run clones, and with --push what pushing needs: checked before anything is claimed, started or loaded. */
function repoAndPush(parsed: Parsed, env: Run['io']['env']) {
  const asked = str(parsed.flags, 'repo')
  const repo = asked === undefined ? undefined : repoUrl(asked)
  const gh = repo ? githubRepo(repo) : null
  const push = on(parsed.flags, 'push')
  if (push) {
    if (!gh) throw misuse('invalid_repo', '--push needs --repo with a github.com repository: https://github.com/acme/web.git')
    if (on(parsed.flags, 'detach')) throw misuse('push_unsupported', "--push can't --detach: the push happens here, once the agent is done.")
  }
  // The GitHub App mints each token here, for this repository alone, and none of it enters the sandbox.
  const app = gh ? githubApp(env) : undefined
  if (push && !app) throw new Failure('runner_not_configured', '--push needs a GitHub App installed on the repository: set GITHUB_APP_ID and GITHUB_APP_KEY_FILE.', { hint: 'The App needs Contents and Pull requests, read and write. Its tokens last an hour and reach one repository.' })
  // The git that pushes, found now as `pushBundle` finds it: when the only one is where an agent could have put it,
  // the run is refused before a sandbox starts, not once the agent's work is done and can't be pushed.
  if (push) gitIn([])
  return { repo, gh, push, app }
}

async function cloudTask(run: Run, parsed: Parsed, where: string, agent: (typeof AGENTS)[string], held: { claimToken?: string } = {}): Promise<number> {
  const env = run.io.env
  // Where the sandbox reaches the board. MUSTER_SANDBOX_URL is for a machine that has the board itself and
  // serves it to sandboxes at another address, such as a tunnel's.
  const url = env.MUSTER_SANDBOX_URL ?? env.MUSTER_URL
  // A token made for the agent, held to its profile and channels, is better than your own. A worker's task
  // has one made for it, since the claim it brings is the profile's, and a token handed in may be another's.
  const given = held.claimToken ? undefined : env.MUSTER_AGENT_TOKEN
  if (!url) throw new Failure('board_not_reachable', 'A cloud runner needs the board at a URL: set MUSTER_URL, or MUSTER_SANDBOX_URL where this machine has the board itself.', { hint: 'Serve the board with mu serve behind a public HTTPS name.' })
  const named = str(parsed.flags, 'as') ?? env.MUSTER_PROFILE
  // Either you hand over a token made for the agent, or you name the agent and one is made for this run.
  if (given !== undefined) agentToken(given)
  else if (!named) throw new Failure('agent_token_missing', 'A cloud run needs to know who the agent is: pass --as <name>, and a token is made for it.', { hint: 'Your own token is never passed on. Or set MUSTER_AGENT_TOKEN to one you made.' })
  // Checked before anything is started or loaded: a bad address should cost nothing.
  // A run nobody stays with is never ended by this machine, and on E2B what is stored for it would stay stored.
  if (where === 'e2b' && on(parsed.flags, 'detach')) throw misuse('detach_unsupported', "An E2B run can't be detached: its credentials are stored at E2B until mu run ends it, and nothing would.", 'Leave --detach out. Run it under mu daemon, or in a terminal that stays open.')
  if (on(parsed.flags, 'push') && str(parsed.flags, 'ready') !== undefined) {
    throw misuse('push_unsupported', '--push with --ready needs --loop: each task then gets a sandbox, and a pull request, of its own.')
  }
  const { repo, gh, push: pushAsked, app } = repoAndPush(parsed, env)
  const githubApi = env.MUSTER_GITHUB_API ? { api: env.MUSTER_GITHUB_API } : {}
  // The token made for this run, once it is, and what undoes a start that didn't happen: that token goes, and a
  // claim a worker made for this task is given back, so the task is ready again and burns no attempt.
  let made: string | undefined
  const claimed = held.claimToken ? Number(parsed.positionals[0]) : 0
  const giveBack = async () => {
    if (claimed) await run.team.as(named!).taskRelease({ id: claimed, token: held.claimToken }).catch(() => {})
  }
  const undo = async () => {
    if (made) await run.team.backend.tokens.revoke({ id: made }).catch(() => {})
    made = undefined
    await giveBack()
  }
  const starting = <T>(step: Promise<T>): Promise<T> => step.catch(async (error: unknown) => {
    await undo()
    throw startFailed(error)
  })
  // To clone: read only, and only while Vercel clones. A public repository the App isn't on is cloned without one.
  let cloneToken: string | undefined
  if (app && gh) {
    try {
      cloneToken = (await installationToken(app, gh, { contents: 'read' }, githubApi)).token
    } catch (error) {
      if (pushAsked || !(error instanceof Failure && error.reason === 'github_app_not_installed')) {
        await undo()
        throw startFailed(error)
      }
    }
  }
  const runner = await cloudRunner(where, env, agent)
  const ready = str(parsed.flags, 'ready')
  const profile = str(parsed.flags, 'as') ?? env.MUSTER_PROFILE ?? null
  const task = ready === undefined ? id(parsed.positionals[0], 'a task') : 0
  // A workflow's task run by ID rather than by its worker is pushed only if the daemon made it to be, as a
  // worker's is. (Its steps' results aren't filled in here: `mu run` in the sandbox can't write as the
  // daemon, so it fails such a task rather than start an agent on it. Its worker fills them in.)
  const push = pushAsked && task !== 0 && !held.claimToken ? await pushesTask(run.team, task, (await run.team.whoami()).principal, true) : pushAsked
  // Where the task's branch stands, read here before anything starts: a task pushed before carries on from its
  // branch, so a second round adds to the first and its pull request stays the same one.
  let branches: { defaultBranch: string; head: string | null } | undefined
  if (push && task !== 0 && gh && cloneToken) branches = await starting(branchState({ repo: gh, token: cloneToken, branch: `mu/task-${task}`, ...githubApi }))
  // One length of time sets them all. The agent gets `timeout`; a Vercel sandbox outlives it by the time it
  // takes to set up and to settle the task, so the task is always settled by mu run and never cut off; and
  // the agent's token outlives the sandbox. A worker takes task after task, so its sandbox lives longer.
  const limit = str(parsed.flags, 'timeout')
  // A Cloudflare run is waited on with --push, and as one of a worker's tasks: the worker starts the next
  // once it has ended. A Vercel or an E2B run always is.
  const waited = push || held.claimToken !== undefined
  // A run that is waited on has a bound.
  const timeout = limit ?? (where === 'vercel' || where === 'e2b' || waited ? DEFAULT_CLOUD_TIMEOUT : undefined)
  const seconds = timeout ? duration(timeout, 'timeout') : undefined
  // A --timeout you give is the bound, for a worker too; without one a worker gets time for several tasks.
  // E2B ends a sandbox at its plan's longest run, an hour unless MUSTER_E2B_MAX_LIFETIME says the plan allows more:
  // a worker there gets what fits, and a run that wouldn't fit is refused here, not cut off there.
  const cap = where === 'e2b' ? duration(env.MUSTER_E2B_MAX_LIFETIME ?? '1h', 'MUSTER_E2B_MAX_LIFETIME') : undefined
  const lifetime = seconds === undefined ? undefined : ready !== undefined && limit === undefined ? (cap === undefined ? WORKER_LIFETIME : Math.min(WORKER_LIFETIME, cap - SETTLE)) : seconds + SETTLE
  // What a run stores at E2B is taken for left behind once it is older than a run can be: no run may be that old.
  if (cap !== undefined && cap > 24 * 60 * 60) throw misuse('timeout_too_long', 'MUSTER_E2B_MAX_LIFETIME is 24h at most: no E2B plan runs a sandbox longer.', 'Set it to 24h or less.')
  if (cap !== undefined && lifetime !== undefined && lifetime > cap) {
    await giveBack()
    throw Object.assign(new Failure('timeout_too_long', `An E2B sandbox lives ${env.MUSTER_E2B_MAX_LIFETIME ?? '1h'} at most here, and this run needs ${Math.ceil(lifetime / 60)} minutes: the agent's time and ten more to set up and settle the task.`, { hint: 'Pass a shorter --timeout, such as 45m. On a plan that allows longer runs, set MUSTER_E2B_MAX_LIFETIME, to 24h say.' }), { worker: 'stop' as const })
  }
  // A token for this run alone: this agent's name, the task's own channel, gone soon after the run should be,
  // and what it writes stays on the board. It is made by the board, from your token, and can make no others.
  let token = given
  if (token === undefined) {
    const minted = await starting(
      (async () => {
        const channel = ready ?? (await run.team.readThread({ id: task })).message.channel
        return runToken(run.team, {
          // A worker's task is claimed here before its sandbox starts: the token is that run's, and marked as it.
          task: claimed || null,
          profile: named!,
          can: { [channel]: ['read', 'post', 'react', 'label'] },
          ttl: (lifetime ?? 30 * 60) + 10 * 60,
          noSync: true,
          // The board holds it to the routes a sandbox may call, whatever the sandbox's network lets through.
          sandbox: true,
        })
      })(),
    )
    token = minted.token
    made = minted.record.id
  }
  // The agent holds it, and what this process writes about the run must not repeat it.
  keepSecret(token)
  // The model's key is read here and added to the sandbox's requests on the way out: it never enters the sandbox.
  // A secret of yours at E2B, named, is the model's key there: none is read here, and none passes through this machine.
  const storedKey = where === 'e2b' && Boolean(env.MUSTER_E2B_MODEL_SECRET)
  const modelKey = agent.model && !storedKey ? env[agent.model.keyEnv] : undefined
  if (agent.model && !modelKey && !storedKey) run.io.err(`warning: ${agent.model.keyEnv} is not set here, so the agent can't reach its model unless the sandbox has a sign-in of its own`)
  const safe = on(parsed.flags, 'safe')
  if (!safe) run.io.err("note: in the sandbox the agent runs without its permission prompts; its network policy is the boundary (--safe keeps them)")
  // What runs in the sandbox is `mu run` itself, as it runs here: it claims the task, keeps the claim alive
  // while the agent works, settles what the agent leaves open, and records what the run cost. With --ready
  // it is a worker that takes one task after another until none is ready.
  const chosen = str(parsed.flags, 'agent')
  const inner = [
    'run',
    // A worker there takes only what --label, --from and --by let one here take.
    ...(ready === undefined ? [String(task)] : ['--ready', ready, '--loop', '--wait', '2m', ...list(parsed.flags, 'label').flatMap((label) => ['--label', label]), ...list(parsed.flags, 'from').flatMap((owner) => ['--from', owner]), ...(str(parsed.flags, 'by') !== undefined ? ['--by', str(parsed.flags, 'by')!] : [])]),
    ...(profile ? ['--as', profile] : []),
    ...(safe ? [] : ['--bypass-permissions']),
    ...(timeout ? ['--timeout', timeout] : []),
    ...(str(parsed.flags, 'model') ? ['--model', str(parsed.flags, 'model')!] : []),
    ...(str(parsed.flags, 'budget') ? ['--budget', str(parsed.flags, 'budget')!] : []),
    ...(chosen !== undefined ? ['--agent', chosen] : ['--', ...parsed.rest]),
  ]
  // The agent's small, clean environment must still hold what the sandbox set for it and what its model needs.
  const passed = [...SANDBOX_ENV, ...Object.keys(agent.model?.env('') ?? {})]
  // Stopped before it started: nothing is started, and the claim goes back.
  if (run.io.stop.aborted) {
    await undo()
    return stopCode(run.io.stop)
  }
  const started = await starting(runner.start({
    task,
    agent: { ...agent, command: () => ({ bin: 'mu', args: inner }) },
    prompt: '',
    // A claim made for it here is the one it takes there: the claim's token, for this task alone.
    env: { MUSTER_AGENT_ENV: passed.join(','), MUSTER_RUNNER: runner.name, ...(held.claimToken ? { MUSTER_CLAIM_TOKEN: held.claimToken } : {}), ...(parseCause(run.io.env.MUSTER_CAUSE) ? { MUSTER_CAUSE: run.io.env.MUSTER_CAUSE! } : {}) },
    board: { url, token },
    ...(modelKey ? { model: { key: modelKey } } : {}),
    ...(repo ? { repo, install: !on(parsed.flags, 'no-install') } : {}),
    // Only for cloning, and only for this repository's git routes: never in the agent's policy.
    ...(cloneToken ? { github: { token: cloneToken } } : {}),
    ...(branches?.head ? { ref: { branch: `mu/task-${task}`, sha: branches.head } } : {}),
    // In a sandbox the agent's own prompts would stop a headless run at its first command, and the sandbox with
    // its network policy is the boundary. --safe keeps the prompts on for an agent that can work that way.
    permissionMode: safe ? 'safe' : 'bypass',
    // A Vercel sandbox gets the same release as this CLI, from its tarball: never a package looked up by name.
    // A Cloudflare container has no internet: mu is in the image you built.
    ...(where === 'vercel' || where === 'e2b' ? { setup: [['npm', 'install', '-g', env.MUSTER_INSTALL ?? releaseTarball()]] } : {}),
    ...(lifetime ? { timeoutMs: lifetime * 1000 } : {}),
    // --push reads the agent's changes out once it exits, so the run is waited on and its sandbox kept until then.
    // A worker's task is waited on too. Either way it is stopped below once it is done, not left to the Worker's keep.
    ...(waited ? { attach: true } : {}),
  }))
  if (task) await run.team.label({ id: task, set: { runner: runner.name, run: started.id.slice(0, 200), ...(started.installed ? { deps: started.installed } : {}) } }).catch(() => {})
  if (started.installed?.startsWith('failed')) {
    run.io.err(`warning: the repository's dependencies didn't install (${started.installed}); the agent starts without them`)
    if (task) await run.team.reply({ to: task, text: `The sandbox's dependency install ${started.installed}, so tests may not run. Installing reaches no registry from here.` }).catch(() => {})
  }
  const what = { ...(task ? { task } : { ready }), runner: runner.name, run: started.id }
  const line = `${task ? `#${task}` : ready}  ${runner.name} ${started.id}`
  // A worker starts the next task once this one has ended: a run it can't wait on would have it start one per ready task at once.
  if (claimed && !started.wait) {
    await started.stop().catch(() => {})
    await undo()
    throw Object.assign(new Failure('runner_too_old', "This runner can't be waited on, so a worker can't give each task a sandbox of its own: the run was stopped.", { hint: 'For Vercel: npm i @vercel/sandbox@latest. For Cloudflare: deploy the current templates/cloudflare-runner. For E2B: npm i e2b@latest.' }), { worker: 'stop' as const })
  }
  if (on(parsed.flags, 'detach') || !started.wait) {
    print(run, what, () => `started  ${line}`)
    return 0
  }
  // Attached: the sandbox is ended when what runs in it exits, or when this is stopped, so nothing of it
  // idles until its timeout with the agent's token in its policy. Its timeout is still there for a CLI that dies.
  if (!run.json) run.io.out(`started  ${line}`)
  const deadline = Date.now() + (lifetime ?? 30 * 60) * 1000 + 60_000
  let exitCode: number | null = null
  let pr: string | null = null
  let unpushed: Failure | undefined
  try {
    exitCode = await attend(started.wait.bind(started), run.io.stop, deadline)
    if (push && exitCode !== null && !run.io.stop.aborted) {
      pr = await pushChanges(run, started, { task, repo: gh!, app: app!, profile: profile ?? 'agent', runner: where === 'vercel' ? 'Vercel' : where === 'e2b' ? 'E2B' : 'Cloudflare', ...(branches ? { branches } : {}), ...githubApi, ...(env.MUSTER_GITHUB_REMOTE ? { remote: env.MUSTER_GITHUB_REMOTE } : {}) }).catch(async (error: unknown) => {
        // Anything that stopped the change reaching its branch. A pull request that wasn't opened has its branch pushed.
        if (!(error instanceof Failure) || error.reason === 'pull_request_failed') throw error
        // The agent may have completed its task already: what waits on it is held, so nothing goes on from a change that isn't on the branch.
        await heldUnpushed(run, task, error)
        unpushed = error
        return null
      })
    }
  } finally {
    await started.stop().catch(() => {})
    // The token made for this run has nothing left to do: it goes now, not when it would have expired.
    if (made) await run.team.backend.tokens.revoke({ id: made }).catch(() => {})
    // Stopped, or ended with no word on how: what ran there didn't settle the task, so a worker's claim goes back.
    if (run.io.stop.aborted || exitCode === null) await giveBack()
  }
  if (run.io.stop.aborted) {
    run.io.err(`stopped  ${line}  removed`)
    return stopCode(run.io.stop)
  }
  // Said on the board already (heldUnpushed), and an error here like any other: one document under --json.
  if (unpushed) throw unpushed
  const state = task ? ((await run.team.readThread({ id: task }).catch(() => null))?.task?.state ?? null) : null
  print(run, { ...what, exit: exitCode, ...(state ? { state } : {}), ...(push ? { pr } : {}) }, () => `ended    ${line}  exit ${exitCode ?? 'unknown'}${state ? `  task ${state}` : ''}${pr ? `\npr       ${pr}` : push ? `\npr       none: ${exitCode === null ? "the run ended before it could be read" : 'nothing changed'}` : ''}`)
  // A worker's run that ended with no word on how gave its claim back: the worker tries the task again, a few times.
  if (claimed && exitCode === null) throw Object.assign(new Error('the run ended without saying how: its sandbox may have been removed'), { worker: 'retry' as const })
  return exitCode === 0 ? 0 : 1
}

/**
 * What the agent changed, as a pull request. The sandbox is first closed to every host: whatever the
 * agent left running there reaches nothing. Its changes are committed there and read out as a git bundle,
 * then pushed to `mu/task-<id>` from this machine, from a repository that never ran anything of the
 * agent's, and the pull request opened from here. No sandbox the agent ran in ever holds the token. Null
 * when nothing changed.
 *
 * A description the agent wrote to descriptionFile(task), made inert, follows muster's own line: as the body of a
 * pull request this run opens, or as a comment on one an earlier round opened, whose body is never changed. The
 * body this run opens ends with the step's `refs` (`pullRefs`), as `Refs ENG-123`; a later round's comment doesn't.
 */
async function pushChanges(run: Run, started: CloudRun, options: { task: number; runner: string; repo: { slug: string; owner: string; name: string }; app: GithubApp; profile: string; branches?: { defaultBranch: string; head: string | null }; api?: string; remote?: string }): Promise<string | null> {
  if (!started.exec || !started.close || !started.readFile) throw new Failure('push_unsupported', "This sandbox can't be pushed from: its SDK can't change its policy, run a command in it, or read a file from it.", { hint: 'For Vercel: npm i @vercel/sandbox@latest. For Cloudflare: deploy the current templates/cloudflare-runner.' })
  if (!started.checkout) throw new Failure('push_failed', "Where the checkout started couldn't be read from the sandbox, so its changes can't be told apart: nothing was pushed.")
  const owner = (await run.team.whoami()).principal
  const title = await pullTitle(run.team, options.task, owner)
  const refs = await pullRefs(run.team, options.task, owner)
  const branch = `mu/task-${options.task}`
  await started.close()
  const out = `/tmp/mu-task-${options.task}.bundle`
  const made = await started.exec({
    cmd: 'sh',
    args: ['-c', BUNDLE],
    env: { MU_TITLE: title, MU_BODY: `Task #${options.task} on the board, worked by ${options.profile}.`, MU_BASE: started.checkout.sha, MU_OUT: out, MU_NAME: options.profile, MU_EMAIL: `${options.profile.replace(/[^A-Za-z0-9._-]/g, '-')}@users.noreply.github.com` },
  })
  const said = made.stdout.trim().split('\n').pop()
  if (made.exitCode !== 0 || !said) throw new Failure('push_failed', `Reading the agent's changes out of the sandbox failed (exit ${made.exitCode}).`)
  if (said === 'unchanged') return null
  if (said !== 'bundle') throw new Failure('push_failed', "The sandbox didn't hand back the agent's changes.")
  // Read with this side's limit: what the sandbox says about its size is not taken on trust.
  const bundle = await started.readFile(out, BUNDLE_MAX)
  if (!bundle) throw new Failure('push_failed', `The agent's changes are missing, or over ${BUNDLE_MAX / 1024 / 1024} MB as a bundle: nothing was pushed.`)
  // Read like the bundle, and optional: a file that is missing, too big or unreadable leaves muster's line alone.
  const described = descriptionFile(options.task)
  const written = (await started.readFile(described, DESCRIPTION_READ_MAX).catch(() => null))?.toString('utf8') ?? ''
  // Gone once read, whatever comes of the push: a later round in the same sandbox starts with no description.
  await started.exec({ cmd: 'rm', args: ['-f', described] }).catch(() => {})
  // Made now, on this machine, for this repository, to write its contents and open the pull request.
  const { token } = await installationToken(options.app, options.repo, { contents: 'write', pull_requests: 'write' }, options.api ? { api: options.api } : {})
  // The branch moves only from where it was when the run started: no branch then, or the commit the sandbox began on.
  const pushed = await pushBundle({ repo: options.repo, token, bundle, base: started.checkout.sha, branch, expect: options.branches?.head ?? null, paths: imagePaths(written), ...(options.remote ? { remote: options.remote } : {}) })
  // Its images of files in the commit just pushed are shown from that commit.
  const description = pullDescription(written, options.repo, { sha: pushed.head, files: pushed.files })
  // Against the default branch, also when the checkout started on the task's own branch.
  const line = `Task #${options.task} on the board, worked by ${options.profile} in a ${options.runner} sandbox.`
  const body = description ? `${line}\n\n${description}` : line
  // The step's issue references, checked keys alone, close the body that opens it, outside what was made inert, so
  // they link. `Refs`, never `Fixes`: the issue's status is the workflow's to set, and a closing word would set it on merge.
  const opening = refs.length > 0 ? `${body}\n\nRefs ${refs.join(', ')}` : body
  const { url, number, created } = await openPullRequest({ repo: options.repo, token, head: branch, base: options.branches?.defaultBranch ?? started.checkout.branch, title, body: opening, ...(options.api ? { api: options.api } : {}) })
  // A later round's description is a comment: the body, and anything a person wrote in it, stays as it is.
  if (!created && description && !(number !== null && (await commentOnPullRequest({ repo: options.repo, token, number, body, ...(options.api ? { api: options.api } : {}) })))) {
    run.io.err(`warning: the agent's description wasn't posted on ${url} (comment_failed); the change is pushed`)
    await run.team.reply({ to: options.task, text: `The agent's description for this round wasn't posted on the pull request (comment_failed). The change is pushed.` }).catch(() => {})
  }
  // A refusal said on an earlier run is over: the change is on the branch now.
  await run.team.label({ id: options.task, set: { pr: url }, unset: ['push'] }).catch(() => {})
  await run.team.reply({ to: options.task, text: `Pull request: ${url}` }).catch(() => {})
  return url
}

/** How long a cloud agent may work when no --timeout says, and how much longer its sandbox lives to set up and settle the task. */
const DEFAULT_CLOUD_TIMEOUT = '30m'
const SETTLE = 10 * 60
/** A --ready worker's sandbox: long enough for several tasks. It is ended as soon as the worker finds none. */
const WORKER_LIFETIME = 2 * 60 * 60
/** Starts that may fail in a row before a worker gives up. */
const START_TRIES = 3

/**
 * A start that failed, marked for a worker: `retry` when nothing was started (this side failed first, or the
 * runner answered with a server error), `stop` when the runner refused (a 4xx won't get better) or the outcome
 * is unknown (a connection lost after the request went out may have started a run).
 */
function startFailed(error: unknown): Error {
  const failure = error instanceof Error ? error : new Error(String(error))
  const status = (failure as { status?: unknown }).status
  const retry = failure instanceof Failure || (typeof status === 'number' && status >= 500)
  return Object.assign(failure, { worker: retry ? ('retry' as const) : ('stop' as const) })
}

/**
 * Waits for a cloud run to exit. A wait that fails is a dropped connection, not an exit: it is asked
 * again, less often each time, until `deadline`, the sandbox's own timeout. Null when stopped or out of time.
 */
export async function attend(wait: () => Promise<{ exitCode: number | null }>, stop: AbortSignal, deadline: number): Promise<number | null> {
  let pause = 2000
  while (!stop.aborted && Date.now() < deadline) {
    const stopped = new Promise<null>((resolve) => (stop.aborted ? resolve(null) : stop.addEventListener('abort', () => resolve(null), { once: true })))
    // A wait that never answers (a runner that keeps failing) still ends at the deadline.
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()))))
    const outcome = await Promise.race([wait().then((done) => ({ done }), (error: unknown) => ({ error })), stopped, late]).finally(() => clearTimeout(timer))
    if (outcome === null) return null
    if ('done' in outcome) return outcome.done.exitCode
    await sleep(Math.min(pause, Math.max(0, deadline - Date.now())), stop)
    pause = Math.min(pause * 2, 30_000)
  }
  return null
}

/** The Vercel bases this machine made, written down in its config folder: the only ones its runs fork. */
function fileBases(path: string): BaseRecord {
  const read = (): Record<string, string> => {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {}
    } catch {
      return {}
    }
  }
  const write = (bases: Record<string, string>) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(`${path}.tmp`, JSON.stringify(bases, null, 2), { mode: 0o600 })
    renameSync(`${path}.tmp`, path)
  }
  return {
    get: (key) => read()[key],
    set: (key, name) => write({ ...read(), [key]: name }),
    entries: () => Object.entries(read()),
    forget: (name) => write(Object.fromEntries(Object.entries(read()).filter(([, value]) => value !== name))),
  }
}

/**
 * A Vercel token, team and project from the environment. @vercel/sandbox takes them only as arguments, so
 * they are read here. None of the three leaves it to the SDK's own sign-in, a linked project's VERCEL_OIDC_TOKEN.
 */
function vercelCredentials(env: NodeJS.ProcessEnv) {
  const names = ['VERCEL_TOKEN', 'VERCEL_TEAM_ID', 'VERCEL_PROJECT_ID'] as const
  const missing = names.filter((name) => !env[name])
  if (missing.length === names.length) return undefined
  if (missing.length) throw new Failure('runner_not_configured', `The Vercel runner signs in with VERCEL_TOKEN, VERCEL_TEAM_ID and VERCEL_PROJECT_ID together, and ${missing.join(' and ')} ${missing.length === 1 ? "isn't" : "aren't"} set.`, { hint: 'Set all three, or none and use a linked project\'s VERCEL_OIDC_TOKEN.' })
  return { token: env.VERCEL_TOKEN!, teamId: env.VERCEL_TEAM_ID!, projectId: env.VERCEL_PROJECT_ID! }
}
