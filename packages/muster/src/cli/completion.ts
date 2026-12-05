import { HELP } from './help.ts'

/** The shells `mu completion` writes a script for. */
export const SHELLS = ['zsh', 'bash', 'fish'] as const
export type Shell = (typeof SHELLS)[number]

/** A command as the help lists it: the words that can follow it (`tasks claim`), and the flags it shows. */
type Entry = { name: string; forms: string[]; flags: string[] }

const FLAG = /--([a-z][a-z-]*)/g
const WORD = /^[a-z][a-z-]*$/
const flagsIn = (text: string) => [...text.matchAll(FLAG)].map((match) => match[1]!)
const add = (to: string[], more: readonly string[]) => {
  for (const item of more) if (!to.includes(item)) to.push(item)
}

/**
 * The commands, their forms and their flags, read from `HELP`, so a completion script says what the help
 * says. A command's line runs to its first double space; its forms are the words after the command in
 * each `|`-separated part of that (`daemon install ... | uninstall | status`, `run|check`). Its flags are
 * every `--flag` on its lines, and those of its section's notes, which are about the commands above them;
 * `[same filters]` takes the flags of the command above.
 * `global` is what the usage line shows every command takes, with --help.
 */
export function helpTable(): { commands: Entry[]; global: string[] } {
  const [, usage, ...sections] = HELP.split('\n\n')
  const byName = new Map<string, Entry>()
  for (const section of sections) {
    const [title, ...lines] = section.split('\n')
    if (!title || title.startsWith(' ') || title.includes(':')) continue
    const here: Entry[] = []
    let current: Entry | undefined
    for (const line of lines) {
      if (/^ {2}[A-Z]/.test(line)) {
        current = undefined
        for (const entry of here) add(entry.flags, flagsIn(line))
        continue
      }
      if (/^ {2}[a-z]/.test(line)) {
        const synopsis = line.trim().split(/\s{2,}/)[0]!
        const name = synopsis.split(/\s+/)[0]!
        current = byName.get(name) ?? { name, forms: [], flags: [] }
        byName.set(name, current)
        if (!here.includes(current)) here.push(current)
        for (const part of synopsis.split(' | ')) {
          const words = part.trim().split(/\s+/)
          const form = words[0] === name ? words[1] : words[0]
          if (form !== undefined) add(current.forms, form.split('|').filter((word) => WORD.test(word)))
        }
      }
      if (current) add(current.flags, flagsIn(line))
      // `tail [<channel>] [same filters]`: the filters of the command listed above it.
      if (current && line.includes('[same filters]')) add(current.flags, here.at(-2)?.flags ?? [])
    }
  }
  return { commands: [...byName.values()], global: [...new Set([...flagsIn(usage ?? ''), 'help'])] }
}

const words = (list: readonly string[], prefix = '') => list.map((word) => prefix + word).join(' ')

function bash(commands: Entry[], global: string[], names: string[]): string {
  const cases = commands
    .filter((entry) => entry.forms.length || entry.flags.length)
    .map((entry) => `    ${entry.name}) subs='${words(entry.forms)}'; flags="$flags ${words(entry.flags, '--')}" ;;`)
  return [
    "# mu completion bash: source it from ~/.bashrc, or save it where bash-completion looks.",
    '_mu() {',
    `  local cur=\${COMP_WORDS[COMP_CWORD]} subs='' flags='${words(global, '--')}'`,
    '  COMPREPLY=()',
    '  if [[ $COMP_CWORD -eq 1 ]]; then',
    `    COMPREPLY=($(compgen -W '${words(names)}' -- "$cur"))`,
    '    return',
    '  fi',
    '  case ${COMP_WORDS[1]} in',
    ...cases,
    '  esac',
    '  if [[ $cur == -* ]]; then',
    '    COMPREPLY=($(compgen -W "$flags" -- "$cur"))',
    '  elif [[ $COMP_CWORD -eq 2 && -n $subs ]]; then',
    '    COMPREPLY=($(compgen -W "$subs" -- "$cur"))',
    '  fi',
    '}',
    'complete -o default -F _mu mu muster',
  ].join('\n')
}

function zsh(commands: Entry[], global: string[], names: string[]): string {
  const cases = commands
    .filter((entry) => entry.forms.length || entry.flags.length)
    .map((entry) => `    ${entry.name}) subs=(${words(entry.forms)}); flags+=(${words(entry.flags, '--')}) ;;`)
  return [
    '#compdef mu muster',
    '# mu completion zsh: save it as _mu in a folder on $fpath, or source it after compinit.',
    '_mu() {',
    '  local -a subs flags',
    `  flags=(${words(global, '--')})`,
    '  if (( CURRENT == 2 )); then',
    `    compadd -- ${words(names)}`,
    '    return',
    '  fi',
    '  case $words[2] in',
    ...cases,
    '  esac',
    '  if [[ $PREFIX == -* ]]; then',
    '    compadd -- $flags',
    '  elif (( CURRENT == 3 && $#subs )); then',
    '    compadd -- $subs',
    '  else',
    '    _files',
    '  fi',
    '}',
    'if [[ $funcstack[1] == _mu ]]; then _mu "$@"; else compdef _mu mu muster; fi',
  ].join('\n')
}

function fish(commands: Entry[], global: string[], names: string[]): string {
  const lines = [
    '# mu completion fish: save it as ~/.config/fish/completions/mu.fish.',
    'function __mu_command',
    '    set -l tokens (commandline -opc)',
    '    test (count $tokens) -ge 2; and contains -- $tokens[2] $argv',
    'end',
    'function __mu_at',
    '    test (count (commandline -opc)) -eq $argv[1]',
    'end',
    `complete -c mu -n '__mu_at 1' -f -a '${words(names)}'`,
    `complete -c mu ${words(global, '-l ')}`,
  ]
  for (const entry of commands) {
    if (entry.forms.length) lines.push(`complete -c mu -n '__mu_command ${entry.name}; and __mu_at 2' -f -a '${words(entry.forms)}'`)
    if (entry.flags.length) lines.push(`complete -c mu -n '__mu_command ${entry.name}' ${words(entry.flags, '-l ')}`)
  }
  lines.push('complete -c muster -w mu')
  return lines.join('\n')
}

/** A script that completes `mu` and `muster` in a shell: commands, then a command's forms, and its flags after a dash. */
export function completion(shell: Shell): string {
  const { commands, global } = helpTable()
  const names = [...commands.map((entry) => entry.name), 'help', 'version']
  return { bash, zsh, fish }[shell](commands, global, names)
}
