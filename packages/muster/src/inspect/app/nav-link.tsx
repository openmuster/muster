import type { MouseEvent, ReactNode } from 'react'

/**
 * A link to a view: a real address, so it takes the keyboard's focus and opens in a new tab when asked
 * to. A plain click stays on this page.
 */
export function Link(props: { href: string; go: (href: string) => void; on?: boolean; className?: string; title?: string; label?: string; children: ReactNode }) {
  const follow = (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    props.go(props.href)
  }
  const className = [props.className, props.on ? 'on' : ''].filter(Boolean).join(' ')
  return (
    <a href={props.href} className={className || undefined} title={props.title} aria-label={props.label} aria-current={props.on ? 'page' : undefined} onClick={follow}>
      {props.children}
    </a>
  )
}
