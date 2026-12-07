import { describe, expect, it } from 'vitest'
import { claude, vercel } from '../src/index.ts'
import { pullRequests, type PullRequest } from '@openmuster/muster'
import type { VercelRule } from '../src/runner/cloud.ts'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { Failure } from '../src/failure.ts'
import { keepSecret } from '../src/config/redact.ts'
import { BUNDLE, BUNDLE_MAX, commentOnPullRequest, gitRules, githubRepo, openPullRequest, pushBundle } from '../src/runner/github.ts'
import { DESCRIPTION_MAX, pullDescription } from '../src/daemon/steps.ts'
import { programFor } from '../src/runner/program.ts'
import { tempDir, WINDOWS } from './helpers.ts'

/** What Vercel Sandbox's proxy does with one request under these rules: the first that matches handles it. */
function proxy(rules: Record<string, VercelRule[]>, request: { url: string; method: string }): { headers: Record<string, string> } | { status: number } | 'unreachable' {
  const url = new URL(request.url)
  const list = rules[url.host] ?? rules['*']
  if (!list) return 'unreachable'
  // The path as sent, before any normalising, without its query, as the proxy matches it.
  const path = request.url.slice(request.url.indexOf(url.host) + url.host.length).split('?')[0]!
  for (const rule of list) {
    const match = 'match' in rule ? rule.match : undefined
    if (match?.method && !match.method.includes(request.method)) continue
    if (match?.path && !new RegExp(match.path.regex).test(path)) continue
    return 'transform' in rule ? { headers: Object.assign({}, ...rule.transform.map((step) => step.headers)) } : { status: rule.response.statusCode }
  }
  return { headers: {} }
}

const repo = { owner: 'acme', name: 'web', slug: 'acme/web' }
const auth = `Basic ${Buffer.from('x-access-token:ghp_secret').toString('base64')}`

describe('GitHub in a sandbox', () => {
  it('reads a github.com repository from its clone address, and nothing else as one', () => {
    expect(githubRepo('https://github.com/acme/web.git')).toEqual(repo)
    expect(githubRepo('https://github.com/acme/web')).toEqual(repo)
    for (const other of ['https://gitlab.com/acme/web.git', 'http://github.com/acme/web.git', 'https://github.com/acme', 'https://github.com/acme/web/tree/main', 'https://github.com/acme/..', 'not a url']) expect(githubRepo(other)).toBeNull()
  })

  it('the token goes on this repository\'s git fetch routes alone, and never on a push', () => {
    const rules = gitRules(repo, 'ghp_secret')
    const at = (path: string) => `https://github.com${path}`
    expect(proxy(rules, { url: at('/acme/web.git/info/refs?service=git-upload-pack'), method: 'GET' })).toEqual({ headers: { authorization: auth, host: 'github.com' } })
    expect(proxy(rules, { url: at('/acme/web.git/git-upload-pack'), method: 'POST' })).toEqual({ headers: { authorization: auth, host: 'github.com' } })
    expect(proxy(rules, { url: at('/acme/web/git-upload-pack'), method: 'POST' })).toMatchObject({ headers: { authorization: auth } })
    // A path can't say which branch a push writes, so no push is ever let through: pushes are made from this machine.
    expect(proxy(rules, { url: at('/acme/web.git/git-receive-pack'), method: 'POST' })).toEqual({ status: 403 })
    // Never another repository, a page, or a path written to look like this one's.
    for (const path of ['/acme/other.git/git-upload-pack', '/acme/web.git.evil/git-upload-pack', '/acme/web/../../acme/other.git/git-upload-pack', '/acme/web.git/%2e%2e/x/git-upload-pack', '/acme/web/settings', '/acme/web.git/git-upload-pack/x', '/login']) {
      expect(proxy(rules, { url: at(path), method: 'POST' })).toEqual({ status: 403 })
    }
    // Nor GitHub's API, or any other host.
    expect(proxy(rules, { url: 'https://api.github.com/repos/acme/web/pulls', method: 'POST' })).toBe('unreachable')
  })

  it('vercel: the token is in the policy only while the repository is cloned, and never in the agent\'s', async () => {
    const policies: any[] = []
    const sha = 'a'.repeat(40)
    const made = { name: 'sbx-gh', runCommand: async () => ({ exitCode: 0, stdout: async () => `${sha}\nmain` }), update: async (options: any) => void policies.push(options.networkPolicy), stop: async () => {} }
    const run = await vercel({ Sandbox: { create: async (options: any) => (policies.push(options.networkPolicy), made) }, setupHosts: ['objects.githubusercontent.com'] }).start({
      task: 7,
      agent: claude,
      prompt: '',
      board: { url: 'https://board.example.com/api/board', token: 'mu1.secret' },
      repo: 'https://github.com/acme/web.git',
      install: true,
      github: { token: 'ghp_secret' },
      setup: [['npm', 'install', '-g', 'https://example.com/muster.tgz']],
    })
    // Made with the token, to read this repository; then the install's open policy, without it; then the agent's, without it.
    expect(JSON.stringify(policies[0])).toContain(auth)
    expect(policies[0].allow['*']).toBeUndefined()
    expect(policies[1]).toEqual({ allow: { '*': [] } })
    expect(JSON.stringify(policies.slice(1))).not.toContain(auth)
    expect(Object.keys(policies.at(-1).allow)).toEqual(['board.example.com'])
    expect(run.checkout).toEqual({ sha, branch: 'main' })
  })

  it('opens the pull request from here, or answers with the one already open for the branch', async () => {
    const asked: { url: string; method: string; auth: string | null; body: any }[] = []
    let answer = 201
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      asked.push({ url: String(url), method: init?.method ?? 'GET', auth: new Headers(init?.headers).get('authorization'), body: init?.body ? JSON.parse(String(init.body)) : null })
      if (init?.method === 'POST') return answer === 201 ? Response.json({ html_url: 'https://github.com/acme/web/pull/5' }, { status: 201 }) : new Response('{}', { status: answer })
      return Response.json([{ html_url: 'https://github.com/acme/web/pull/4', number: 4 }])
    }) as typeof fetch
    const options = { repo, token: 'ghp_secret', head: 'mu/task-12', base: 'main', title: 'Fix the login redirect', body: 'Task #12', fetch: fetcher }
    expect(await openPullRequest(options)).toEqual({ url: 'https://github.com/acme/web/pull/5', number: null, created: true })
    expect(asked[0]).toMatchObject({ url: 'https://api.github.com/repos/acme/web/pulls', method: 'POST', auth: 'Bearer ghp_secret', body: { head: 'mu/task-12', base: 'main', title: 'Fix the login redirect' } })
    answer = 422
    // Found, not made: the caller is told, so it never takes the body it sent as written.
    expect(await openPullRequest(options)).toEqual({ url: 'https://github.com/acme/web/pull/4', number: 4, created: false })
    expect(asked.at(-1)!.url).toBe('https://api.github.com/repos/acme/web/pulls?state=open&head=acme%3Amu%2Ftask-12')
    answer = 403
    expect(await openPullRequest(options).catch((error) => error.reason)).toBe('pull_request_failed')
  })

  it('comments on a pull request from here, and says when GitHub didn\'t take it rather than failing', async () => {
    const asked: { url: string; method: string; body: any }[] = []
    let answer: number | 'down' = 201
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      asked.push({ url: String(url), method: init?.method ?? 'GET', body: JSON.parse(String(init?.body)) })
      if (answer === 'down') throw new TypeError('fetch failed')
      return new Response('{}', { status: answer })
    }) as typeof fetch
    const options = { repo, token: 'ghp_secret', number: 4, body: 'round two', fetch: fetcher }
    expect(await commentOnPullRequest(options)).toBe(true)
    expect(asked[0]).toEqual({ url: 'https://api.github.com/repos/acme/web/issues/4/comments', method: 'POST', body: { body: 'round two' } })
    answer = 403
    expect(await commentOnPullRequest(options)).toBe(false)
    answer = 'down'
    expect(await commentOnPullRequest(options)).toBe(false)
  })

  describe('the description an agent writes for its pull request', () => {
    const made = (text: string) => pullDescription(text, repo)

    it('is nothing when the file holds nothing', () => {
      expect(made('')).toBeNull()
      expect(made(' \n\r\n\t')).toBeNull()
    })

    it('keeps what the agent wrote as text', () => {
      expect(made('## What changed\n\nThe inbox shows a count.\r\n\n- `pnpm test` passes')).toBe('## What changed\n\nThe inbox shows a count.\n\n- `pnpm test` passes')
    })

    it('mentions nobody, and renders no HTML or link', () => {
      const text = made('Thanks @octocat and @acme/core. <img src="https://evil.example/t.png"> <!-- hi --> [docs](https://evil.example)')!
      expect(text).not.toMatch(/@|<|>|\]\(/)
      expect(text).toContain('octocat')
    })

    it('refers to no issue or pull request, so no closing keyword closes one', () => {
      const text = made('Fixes #12. closes acme/web#3, resolves: other/repo#9\nFixed GH-7 and gh-8.\nResolves https://github.com/acme/web/issues/4 and see https://github.com/other/repo/pull/5#issuecomment-1 or github.com/acme/web/discussions/6')!
      // GitHub reads a reference as #<digits>, GH-<digits>, or an address ending /issues/<n>, /pull/<n> or /discussions/<n>.
      expect(text).not.toMatch(/#\d|\bGH-\d|\/(issues|pulls?|discussions)\/\d/i)
      expect(text).toContain('Fixes ＃12')
      // A heading is still a heading.
      expect(made('# 1. Step one\n## Notes')).toBe('# 1. Step one\n## Notes')
    })

    it("names no issue by its key, in any case or length, so Linear's integration links and closes nothing", () => {
      // Linear reads a key as letters and digits, a hyphen, and a number; after "Fixes" it closes the issue on merge.
      for (const said of ['Fixes ENG-999', 'closes ABC1-2', 'Refs X-1', 'fixes eng-123', 'see _ENG-1', 'Fixes VERYLONGTEAMKEY-1']) {
        const text = made(said)!
        expect(text).not.toMatch(/[A-Za-z][A-Za-z0-9]*-\d/)
        expect(text).toBe(said.replace('-', '\u2011'))
      }
      // Lower case text in that shape too: the hyphen looks the same, and a description is read, not copied.
      expect(made('Runs on node-22.')).toBe('Runs on node\u201122.')
      // A hyphen that follows no letter is left: 2026-11-28, -1.
      expect(made('On 2026-11-28, -1.')).toBe('On 2026-11-28, -1.')
      // Nor through an image muster shows: its alt text, or its path, which GitHub reads back from %2D.
      const sha = 'c'.repeat(40)
      const shown = pullDescription('![Fixes ENG-999](docs/ENG-999.png)', repo, { sha, files: new Set(['docs/ENG-999.png']) })!
      expect(shown).toBe(`![Fixes ENG\u2011999](https://github.com/acme/web/blob/${sha}/docs/ENG%2D999.png?raw=true)`)
      expect(shown).not.toMatch(/\b[A-Z][A-Z0-9]{0,9}-\d/)
    })

    it('drops an image on any other host for its alt text, so GitHub fetches nothing the agent chose', () => {
      const text = made('![the inbox](https://evil.example/track.png) ![a](http://acme.github.io/x.png "t") ![b](//evil.example/y.png) ![c](https://github.com/acme/web-evil/raw/main/z.png) ![d](https://github.com.evil.example/acme/web/z.png) ![e](https://github.com/acme/web/../../other/repo/raw/main/z.png)')!
      expect(text).not.toMatch(/evil\.example|github\.io|web-evil|other\/repo/)
      expect(text).toBe('the inbox a b c d e')
      // A path in the repository stays as text, and one on this repository's own address is dropped too: no image renders.
      expect(made('![shot](https://github.com/ACME/Web/blob/abc/shot.png?raw=true)')).toBe('shot')
      expect(made('![shot](docs/shot.png)')).toBe('！［shot］ (docs/shot.png)')
    })

    it('shows an image by its path only when that path is a file in the commit pushed, from that commit', () => {
      const sha = 'c'.repeat(40)
      const pushed = { sha, files: new Set(['docs/shot one.png', 'b.png']) }
      const pin = (path: string) => `https://github.com/acme/web/blob/${sha}/${path}?raw=true`
      expect(pullDescription('![the inbox @ 12](./docs/shot%20one.png "t") and ![b](b.png)', repo, pushed)).toBe(`![the inbox  12](${pin('docs/shot%20one.png')}) and ![b](${pin('b.png')})`)
      // Not in the commit: left as text, like any other path.
      expect(pullDescription('![gone](docs/gone.png)', repo, pushed)).toBe('！［gone］ (docs/gone.png)')
      // A path that climbs out, or starts at a root, is never one of the repository's, whatever the commit holds.
      const escaping = { sha, files: new Set(['b.png', '../b.png', 'x/../b.png']) }
      for (const url of ['../b.png', 'x/../b.png', 'x/%2e%2e/b.png', '/b.png', '//evil.example/b.png', '\\\\evil\\b.png']) expect(pullDescription(`![b](${url})`, repo, escaping)).not.toContain('raw=true')
      // An image on another host is still dropped, and an odd commit ID shows nothing.
      expect(pullDescription('![x](https://evil.example/b.png) ![b](b.png)', repo, pushed)).toBe(`x ![b](${pin('b.png')})`)
      expect(pullDescription('![b](b.png)', repo, { sha: 'HEAD', files: pushed.files })).toBe('！［b］ (b.png)')
      // A path whose characters would close the link early, or a long one, isn't shown: nothing follows a link GitHub reads.
      for (const name of ['a)(www.evil.example', 'a)(GH-12', "a'b", 'a*b', 'x'.repeat(201)]) {
        const url = name.replaceAll('(', '%28').replaceAll(')', '%29')
        expect(pullDescription(`![b](${url})`, repo, { sha, files: new Set([name]) })).not.toContain('raw=true')
      }
      // At most 20 are shown; the rest stay as text.
      expect(pullDescription('![b](b.png) '.repeat(25), repo, pushed)!.match(/raw=true/g)).toHaveLength(20)
      // The marks they are held aside with are nothing the text itself can write.
      expect(pullDescription('\u00000\u0000 ![b](b.png)', repo, pushed)).toBe(`0 ![b](${pin('b.png')})`)
    })

    it('reads no character reference GitHub would turn back into a mention, a reference or markup', () => {
      const text = made('&#64;octocat &commat;octocat &#x40;acme/core &#35;12 &num;12 acme/web&#x23;3 https:&#x2F;&#47;evil.example &lt;img src=x&gt; &#60;b&#62;')!
      // Each reference is left as text: no & is left for GitHub to read one from.
      expect(text).not.toContain('&')
      expect(text).toContain('＆#64;octocat'.replace('#', '＃'))
    })

    it('links nothing: no reference-style link or image, and no bare address GitHub would link', () => {
      const text = made('![y][x] and [z][x] and [w] and [v]\n\n[x]: https://evil.example/img.png\n   [w]: <https://evil.example/w>\n- [v]: //evil.example/v\nSee https://evil.example/a, http://evil.example/b, www.evil.example/c and <https://evil.example/d>.')!
      // A definition, a reference to one, an autolink and a bare address are all broken.
      expect(text).not.toMatch(/[[\]]|:\/\/|www\./i)
    })

    it('lets no bracket through, wherever it sits, nor an address GitHub links after _, *, ~ or (', () => {
      for (const written of ['> [x]: https://evil.example/q\n[x]', '- [x]: //evil.example/l\n[x]', '[a\\]b]: https://evil.example/e\n[a\\]b]', 'a footnote[^1]\n\n[^1]: https://evil.example/f']) {
        expect(made(written)).not.toMatch(/[[\]]/)
      }
      for (const written of ['_https://x.y_', '(www.x.y)', '*www.x.y*', '~http://x.y~', 'WWW.x.y', 'mailto:ada@x.y', 'xmpp:ada@x.y/home', 'write to ada@x.y']) {
        expect(made(written)).not.toMatch(/:\/\/|www\.|mailto:|xmpp:|@/i)
      }
    })

    it('shows only the images muster rewrote: one the agent wrote as a pinned address shows nothing', () => {
      const sha = 'c'.repeat(40)
      const pushed = { sha, files: new Set(['b.png']) }
      for (const forged of [`![b](https://github.com/acme/web/blob/${sha}/b.png?raw=true)`, `![b](https://github.com/other/repo/blob/${sha}/b.png?raw=true)`, `![b](https://github.com/acme/web/blob/${sha}/../secret.png?raw=true)`, `![b][p]\n[p]: https://github.com/acme/web/blob/${sha}/b.png?raw=true`]) {
        expect(pullDescription(forged, repo, pushed)).not.toMatch(/!\[[^\]]*\]\(https:\/\/|^\s*\[[^\]]+\]:/m)
      }
      // The one muster rewrote renders, under an alt text of letters, digits, spaces and . - _ alone, at most 100
      // of them, with an issue key's hyphen made the lookalike one.
      const shown = (alt: string) => pullDescription(`![${alt}](b.png)`, repo, pushed)
      expect(shown('&#64;x www.evil.example')).toBe(`![64x www.evil.example](https://github.com/acme/web/blob/${sha}/b.png?raw=true)`)
      for (const alt of ['owner/repo#1', 'https://github.com/o/r/issues/1', 'Fixes GH-1', '@octocat', '&commat;x', '<b>x</b>', 'café 1_2-3.png']) {
        expect(shown(alt)!.match(/^!\[([^\]]*)\]\(/)![1]).toMatch(/^[\p{L}\p{N} ._\u2011-]*$/u)
      }
      expect(shown('Fixes GH-1')).toMatch(/^!\[Fixes GH\u20111\]/)
      expect(shown('owner/repo#1')).toMatch(/^!\[ownerrepo1\]/)
      expect(shown('a'.repeat(150))!.match(/^!\[(a*)\]/)![1]).toHaveLength(100)
    })

    it('is cut at its limit, whatever the agent wrote', () => {
      const text = made('é'.repeat(DESCRIPTION_MAX + 50))!
      expect(Array.from(text)).toHaveLength(DESCRIPTION_MAX)
      expect(text.endsWith('\u2026')).toBe(true)
      expect(made('a'.repeat(DESCRIPTION_MAX))).toBe('a'.repeat(DESCRIPTION_MAX))
    })
  })

  // Windows: a fresh clone there reads as changed to the bundle script (`bundle`, not `unchanged`). The script runs in a
  // Linux sandbox, so that isn't worked out here.
  it.skipIf(WINDOWS)('reads the agent\'s changes out as a bundle without running the hooks or config it left, and the bundle pushes from here', async () => {
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@e', ...args], { encoding: 'utf8' }).trim()
    const origin = tempDir()
    git(origin, 'init', '-q', '-b', 'main')
    writeFileSync(join(origin, 'a.txt'), 'one\n')
    git(origin, 'add', '-A')
    git(origin, 'commit', '-q', '-m', 'base')
    const base = git(origin, 'rev-parse', 'HEAD')
    const remote = join(tempDir(), 'web.git')
    execFileSync('git', ['clone', '-q', '--bare', origin, remote])
    // The sandbox's checkout, after an agent: a change, and a hook and an fsmonitor of its own.
    const checkout = tempDir()
    execFileSync('git', ['clone', '-q', remote, checkout])
    writeFileSync(join(checkout, 'a.txt'), 'two\n')
    const marker = join(tempDir(), 'ran')
    for (const hook of ['pre-commit', 'commit-msg', 'post-commit']) {
      writeFileSync(join(checkout, '.git', 'hooks', hook), `#!/bin/sh\necho ${hook} >> ${marker}\n`)
      chmodSync(join(checkout, '.git', 'hooks', hook), 0o755)
    }
    writeFileSync(join(checkout, 'monitor.sh'), `#!/bin/sh\necho fsmonitor >> ${marker}\n`)
    chmodSync(join(checkout, 'monitor.sh'), 0o755)
    git(checkout, 'config', 'core.fsmonitor', join(checkout, 'monitor.sh'))
    const file = join(tempDir(), 'mu.bundle')
    const out = execFileSync('sh', ['-c', BUNDLE], { cwd: checkout, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tempDir(), MU_OUT: file, MU_BASE: base, MU_TITLE: 'the fix', MU_BODY: 'Task #12', MU_NAME: 'fixer', MU_EMAIL: 'fixer@users.noreply.github.com' } })
    expect(out.trim()).toBe('bundle')
    expect(existsSync(marker)).toBe(false)
    const bundle = readFileSync(file)
    // What reaches git here as an argument can't be an option, and the bundle is held to its size here too.
    expect(await pushBundle({ repo, token: 'ghp_secret', bundle, base: '--upload-pack=touch /tmp/x', branch: 'mu/task-12', expect: null, remote }).catch((error) => error.reason)).toBe('push_failed')
    expect(await pushBundle({ repo, token: 'ghp_secret', bundle, base, branch: 'main', expect: null, remote }).catch((error) => error.reason)).toBe('push_failed')
    expect(await pushBundle({ repo, token: 'ghp_secret', bundle: Buffer.alloc(BUNDLE_MAX + 1), base, branch: 'mu/task-12', expect: null, remote }).catch((error) => error.reason)).toBe('push_failed')
    // A push the remote refuses says why in the remote's own words, all of them, and names a permission only
    // when the remote says access was refused.
    const hook = join(remote, 'hooks', 'pre-receive')
    const refuse = (words: string) => {
      writeFileSync(hook, `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' ${words} >&2\nexit 1\n`)
      chmodSync(hook, 0o755)
    }
    // Another secret this process read, such as a sync token named with env(), is cut out too.
    keepSecret('another-known-secret')
    refuse(`'error: GH013: Repository rule violations found for refs/heads/mu/task-12.' '- Commits must have verified signatures.' 'key ghp_secret' 'also another-known-secret'`)
    const ruled = (await pushBundle({ repo, token: 'ghp_secret', bundle, base, branch: 'mu/task-12', expect: null, remote }).catch((error) => error)) as Failure
    expect(ruled.reason).toBe('push_failed')
    expect(ruled.message).toContain('GH013: Repository rule violations found for refs/heads/mu/task-12.')
    expect(ruled.message).toContain('Commits must have verified signatures.')
    expect(ruled.message).toContain('pre-receive hook declined')
    expect(ruled.message).not.toContain('ghp_secret')
    expect(ruled.message).toContain('also [REDACTED]')
    expect(ruled.hint).toBeUndefined()
    refuse(`'Permission to acme/web.git denied to muster[bot].'`)
    const denied = (await pushBundle({ repo, token: 'ghp_secret', bundle, base, branch: 'mu/task-12', expect: null, remote }).catch((error) => error)) as Failure
    expect([denied.reason, denied.hint]).toEqual(['push_failed', 'The token needs Contents: write on the repository.'])
    rmSync(hook)
    await pushBundle({ repo, token: 'ghp_secret', bundle, base, branch: 'mu/task-12', expect: null, remote })
    expect(execFileSync('git', ['-C', remote, 'show', 'refs/heads/mu/task-12:a.txt'], { encoding: 'utf8' })).toBe('two\n')
    expect(execFileSync('git', ['-C', remote, 'log', '-1', '--format=%an %s', 'refs/heads/mu/task-12'], { encoding: 'utf8' }).trim()).toBe('fixer the fix')
    // main is as it was: the push writes the branch this machine names, and no other.
    expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(base)
    // Nothing changed: it says so, and makes no bundle.
    const clean = tempDir()
    execFileSync('git', ['clone', '-q', remote, clean])
    expect(execFileSync('sh', ['-c', BUNDLE], { cwd: clean, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tempDir(), MU_OUT: join(tempDir(), 'x.bundle'), MU_BASE: base, MU_TITLE: 't', MU_BODY: 'b', MU_NAME: 'n', MU_EMAIL: 'n@e' } }).trim()).toBe('unchanged')
  })

  it.skipIf(WINDOWS)('pushes with your git, never one an agent left first on PATH in the folder mu runs in: it would get the token', async () => {
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@e', ...args], { encoding: 'utf8' }).trim()
    const origin = tempDir()
    git(origin, 'init', '-q', '-b', 'main')
    writeFileSync(join(origin, 'a.txt'), 'one\n')
    git(origin, 'add', '-A')
    git(origin, 'commit', '-q', '-m', 'base')
    const remote = join(tempDir(), 'web.git')
    execFileSync('git', ['clone', '-q', '--bare', origin, remote])
    const checkout = tempDir()
    execFileSync('git', ['clone', '-q', remote, checkout])
    const base = git(checkout, 'rev-parse', 'HEAD')
    writeFileSync(join(checkout, 'b.txt'), 'two\n')
    const out = join(tempDir(), 'mu.bundle')
    execFileSync('sh', ['-c', BUNDLE], { cwd: checkout, env: { PATH: process.env.PATH, HOME: tempDir(), MU_OUT: out, MU_BASE: base, MU_TITLE: 't', MU_BODY: 'Task #12', MU_NAME: 'fixer', MU_EMAIL: 'f@e' } })
    const made = git(checkout, 'rev-parse', 'HEAD')
    // A git that notes each run in `log`, then runs the real one: the agent's, in the folder mu runs in, and yours, outside it.
    const real = programFor('git', [])
    if (!('path' in real)) throw new Error('this test needs git on PATH')
    const logging = (bin: string, log: string) => {
      mkdirSync(bin, { recursive: true })
      writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${real.path}' "$@"\n`)
      chmodSync(join(bin, 'git'), 0o755)
    }
    const ran = (log: string) => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [])
    const worked = tempDir()
    const planted = join(tempDir(), 'planted')
    logging(join(worked, 'node_modules', '.bin'), planted)
    const yours = join(tempDir(), 'bin')
    const installed = join(tempDir(), 'installed')
    logging(yours, installed)
    const push = () => pushBundle({ repo, token: 'ghp_secret', bundle: readFileSync(out), base, branch: 'mu/task-12', expect: null, remote })
    const before = { cwd: process.cwd(), path: process.env.PATH }
    let alone: unknown
    try {
      // mu runs in the folder an agent worked in, with its node_modules/.bin first on PATH, as direnv, mise or npx put it.
      process.chdir(worked)
      process.env.PATH = [join(worked, 'node_modules', '.bin'), yours, before.path].join(delimiter)
      await push()
      // When the agent's is the only git, nothing runs.
      process.env.PATH = join(worked, 'node_modules', '.bin')
      alone = await push().catch((error: Failure) => error.reason)
    } finally {
      process.chdir(before.cwd)
      process.env.PATH = before.path
    }
    expect(ran(planted)).toEqual([])
    expect(ran(installed).filter((line) => /^-C \S+ push /.test(line))).toHaveLength(1)
    expect(git(remote, 'rev-parse', 'refs/heads/mu/task-12')).toBe(made)
    expect(alone).toBe('program_in_tree')
  })

  it('a second round adds to the branch the first one pushed, and a branch that moved meanwhile is left as it is', async () => {
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@e', ...args], { encoding: 'utf8' }).trim()
    const origin = tempDir()
    git(origin, 'init', '-q', '-b', 'main')
    writeFileSync(join(origin, 'a.txt'), 'one\n')
    git(origin, 'add', '-A')
    git(origin, 'commit', '-q', '-m', 'base')
    const remote = join(tempDir(), 'web.git')
    execFileSync('git', ['clone', '-q', '--bare', origin, remote])
    /** A sandbox's round: a checkout of `ref`, one file written, read out as a bundle. */
    const round = (ref: string, file: string) => {
      const checkout = tempDir()
      execFileSync('git', ['clone', '-q', '--branch', ref, remote, checkout])
      const start = git(checkout, 'rev-parse', 'HEAD')
      writeFileSync(join(checkout, file), `${file}\n`)
      const out = join(tempDir(), 'mu.bundle')
      execFileSync('sh', ['-c', BUNDLE], { cwd: checkout, env: { PATH: process.env.PATH, HOME: tempDir(), MU_OUT: out, MU_BASE: start, MU_TITLE: file, MU_BODY: 'Task #12', MU_NAME: 'fixer', MU_EMAIL: 'f@e' } })
      return { start, bundle: readFileSync(out) }
    }
    const push = (made: { start: string; bundle: Buffer }, expected: string | null) => pushBundle({ repo, token: 'ghp_secret', bundle: made.bundle, base: made.start, branch: 'mu/task-12', expect: expected, remote })
    // Round one starts from main and makes the branch.
    const first = round('main', 'one.txt')
    await push(first, null)
    const afterFirst = git(remote, 'rev-parse', 'refs/heads/mu/task-12')
    // Round two starts from the branch and adds to it: the first round's file is still there.
    const second = round('mu/task-12', 'two.txt')
    expect(second.start).toBe(afterFirst)
    await push(second, afterFirst)
    const files = git(remote, 'ls-tree', '--name-only', 'refs/heads/mu/task-12').split('\n')
    expect(files).toEqual(expect.arrayContaining(['a.txt', 'one.txt', 'two.txt']))
    expect(git(remote, 'rev-list', '--count', 'main..refs/heads/mu/task-12')).toBe('2')
    // Someone pushes to the branch while round three works: round three's push is refused, and theirs stays.
    const third = round('mu/task-12', 'three.txt')
    const theirs = round('mu/task-12', 'theirs.txt')
    await push(theirs, third.start)
    const moved = git(remote, 'rev-parse', 'refs/heads/mu/task-12')
    expect(await push(third, third.start).catch((error) => error.reason)).toBe('push_conflict')
    expect(git(remote, 'rev-parse', 'refs/heads/mu/task-12')).toBe(moved)
    // A run that started from main while the branch already exists doesn't replace it either.
    const stale = round('main', 'stale.txt')
    expect(await push(stale, null).catch((error) => error.reason)).toBe('push_conflict')
    expect(git(remote, 'rev-parse', 'refs/heads/mu/task-12')).toBe(moved)
  })

  it('vercel: what a sandbox prints or hands back is read no further than this side\'s limits, and a checkout it describes oddly is not taken', async () => {
    const { Readable } = await import('node:stream')
    const sha = 'b'.repeat(40)
    let head = `${sha}\nmain`
    const made = {
      name: 'sbx-big',
      runCommand: async () => ({ exitCode: 0, logs: () => Readable.from([{ stream: 'stdout', data: head }, { stream: 'stdout', data: 'x'.repeat(200_000) }]) as any }),
      readFile: async () => Readable.from([Buffer.alloc(6), Buffer.alloc(6)]),
      update: async () => {},
      stop: async () => {},
    }
    const request = { task: 7, agent: claude, prompt: '', board: { url: 'https://board.example.com/api/board', token: 'mu1.secret' }, repo: 'https://github.com/acme/web.git' }
    const run = await vercel({ Sandbox: { create: async () => made } }).start(request)
    expect((await run.exec!({ cmd: 'sh', args: [] })).stdout.length).toBe(64 * 1024)
    expect(await run.readFile!('/tmp/x', 12)).toHaveLength(12)
    expect(await run.readFile!('/tmp/x', 11)).toBeNull()
    // A commit or branch that git could read as an option is no checkout at all.
    for (const odd of ['--upload-pack=x\nmain', `${sha}\n--force`, `${sha.slice(1)}\nmain`, `${sha}\na..b`]) {
      head = odd
      expect((await vercel({ Sandbox: { create: async () => made } }).start(request)).checkout).toBeUndefined()
    }
  })

  it("pullRequests, from '@openmuster/muster', reads a branch's pull requests newest first, and the default branch, and nothing else", async () => {
    const asked: string[] = []
    const fake = (async (url: string, init: RequestInit) => {
      asked.push(`${init.method ?? 'GET'} ${url} ${new Headers(init.headers).get('authorization')}`)
      if (url === 'https://gh.example/repos/acme/web') return Response.json({ default_branch: 'main' })
      const pull = (number: number, at: string, extra: object = {}) => ({ number, state: 'closed', merged_at: null, base: { ref: 'main' }, head: { ref: 'mu/task-12', repo: { full_name: 'acme/web' } }, created_at: at, html_url: `https://github.com/acme/web/pull/${number}`, ...extra })
      // Out of order, and one from a fork's branch of the same name, which isn't this repository's.
      return Response.json([pull(3, '2026-01-01T00:00:00Z', { merged_at: '2026-01-02T00:00:00Z' }), pull(5, '2026-01-03T00:00:00Z', { state: 'open' }), pull(4, '2026-01-02T00:00:00Z', { head: { ref: 'mu/task-12', repo: { full_name: 'evil/web' } } })])
    }) as typeof fetch
    const read = await pullRequests({ repo: 'https://github.com/acme/web', head: 'mu/task-12', token: 'ghs_x', api: 'https://gh.example', fetch: fake })
    expect(read.defaultBranch).toBe('main')
    expect(read.pulls.map((each: PullRequest) => [each.number, each.state, each.merged, each.base])).toEqual([[5, 'open', false, 'main'], [3, 'closed', true, 'main']])
    expect(asked).toEqual(['GET https://gh.example/repos/acme/web Bearer ghs_x', 'GET https://gh.example/repos/acme/web/pulls?state=all&head=acme%3Amu%2Ftask-12&sort=created&direction=desc&per_page=100&page=1 Bearer ghs_x'])
    // A refusal is a Failure with a reason, and nothing GitHub said.
    const refused = (async () => Response.json({ message: 'secret' }, { status: 403 })) as unknown as typeof fetch
    await expect(pullRequests({ repo: 'https://github.com/acme/web', head: 'mu/task-12', token: 'ghs_x', api: 'https://gh.example', fetch: refused })).rejects.toMatchObject({ reason: 'github_read_failed' })
    await expect(pullRequests({ repo: 'https://github.com/acme/web', head: 'mu/task-12', env: {}, fetch: refused })).rejects.toMatchObject({ reason: 'github_app_missing' })
  })
})
