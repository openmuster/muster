import { X } from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { Connected } from '../connect.ts'
import { ICON } from './style.ts'

/** How the page asks the inspector's server: `call` in main.tsx, whose refusals carry the board's own words. */
type Call = <T>(route: string, args?: unknown[]) => Promise<T>

/**
 * Connects an agent muster doesn't start to a channel, as `mu connect` does: a name and where the agent reaches the
 * board, then the prompt to paste into its session, with Copy and Revoke. The prompt holds the agent's token, so it
 * lives in this dialog's state alone: never in storage or the address, gone when the dialog closes. A token the
 * board makes after the dialog was closed is one nobody will see, so it is revoked as it arrives.
 *
 * It lies over the page like the palette, and keeps its keys: Esc closes it, Enter makes the prompt, and the
 * page under it hears nothing.
 */
export function Connect(props: { channel: string; call: Call; onClose: () => void }) {
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [made, setMade] = useState<Connected | null>(null)
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<string | null>(null)
  const [copied, setCopied] = useState<'copy' | 'copied' | 'selected'>('copy')
  const open = useRef(true)
  const prompt = useRef<HTMLTextAreaElement>(null)
  const copyButton = useRef<HTMLButtonElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => {
    open.current = true
    // Where the agent reaches the board, when the inspector knows: it does for a served board it opened by its URL.
    void props.call<string | null>('connectUrl').then(
      (known) => open.current && known && setUrl((typed) => typed || known),
      () => {},
    )
    return () => {
      open.current = false
      clearTimeout(timer.current)
    }
  }, [])
  // The prompt replaces the form, and the focus goes to what you do with it next.
  useEffect(() => {
    if (made) copyButton.current?.focus()
  }, [made])

  const make = async () => {
    if (busy || !name.trim()) return
    setBusy(true)
    setSaid(null)
    try {
      const done = await props.call<Connected>('connect', [{ channel: props.channel, name: name.trim(), url: url.trim() || null }])
      if (!open.current) return void props.call('connectRevoke', [{ id: done.id }]).catch(() => {})
      setMade(done)
    } catch (error) {
      if (open.current) setSaid((error as Error).message)
    } finally {
      if (open.current) setBusy(false)
    }
  }
  const revoke = async () => {
    if (!made) return
    try {
      await props.call('connectRevoke', [{ id: made.id }])
      setMade(null)
      setSaid(`revoked: ${made.profile}'s token no longer works`)
    } catch (error) {
      setSaid((error as Error).message)
    }
  }
  // A browser that won't let the page write to the clipboard gets the prompt selected, to copy by hand.
  const copy = () => {
    if (!made) return
    const say = (word: typeof copied) => {
      setCopied(word)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied('copy'), 2000)
    }
    void navigator.clipboard.writeText(made.prompt).then(
      () => say('copied'),
      () => {
        prompt.current?.select()
        say('selected')
      },
    )
  }
  // Its keys are its own: Esc closes it from anywhere in it, and no key reaches the page's.
  const keys = (event: KeyboardEvent) => {
    event.stopPropagation()
    if (event.key !== 'Escape') return
    event.preventDefault()
    props.onClose()
  }

  return (
    <>
      <div className="veil" onClick={props.onClose} />
      <section className="connect" role="dialog" aria-modal="true" aria-label={`connect an agent to #${props.channel}`} onKeyDown={keys}>
        <header>
          <b>connect an agent</b>
          <span>#{props.channel}</span>
          <button className="icon" aria-label="close" onClick={props.onClose}><X size={ICON} /></button>
        </header>
        {made ? (
          <div className="body">
            <p className="meta">
              {made.profile} in #{made.channel} until {new Date(made.exp * 1000).toLocaleString()}. Paste this into the agent's session:
            </p>
            <textarea className="prompt" ref={prompt} readOnly aria-label="prompt" value={made.prompt} />
            <div className="bar">
              <button className="quiet copy" ref={copyButton} onClick={copy}>
                <span aria-live="polite">{copied}</span>
              </button>
              <button className="quiet" onClick={() => void revoke()}>revoke</button>
            </div>
          </div>
        ) : (
          <form
            className="body"
            onSubmit={(event) => {
              event.preventDefault()
              void make()
            }}
          >
            <label>
              <span>name</span>
              <input autoFocus value={name} placeholder="helper" autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={(event) => setName(event.target.value)} />
            </label>
            <label>
              <span>url</span>
              <input value={url} placeholder="the URL mu serve printed" autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={(event) => setUrl(event.target.value)} />
            </label>
            <div className="bar">
              <span className="hint">a token for #{props.channel}, as mu connect makes one</span>
              <button type="submit" disabled={busy || !name.trim()}>make the prompt</button>
            </div>
          </form>
        )}
        {said && <p className="said" role="alert">{said}</p>}
      </section>
    </>
  )
}
