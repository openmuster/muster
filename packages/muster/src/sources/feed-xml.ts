/**
 * A small XML reader for feeds: elements, attributes, text, CDATA, comments and processing instructions, the five
 * XML entities and numeric references, and names with a prefix (`dc:date`, `content:encoded`) kept as written.
 * It refuses a DOCTYPE, and so every entity a document would declare: nothing is expanded but what XML itself
 * defines, so a feed can't read a file or grow a few bytes into a gigabyte. It is no validator. A bare `&`, or a
 * named entity it doesn't know, is left as it is, because real feeds have them.
 */

/** One element: its name as written, prefix and all, its attributes, and what is inside it in order. */
export type XmlElement = { name: string; attrs: Record<string, string>; children: (XmlElement | string)[] }

/** How deep elements may nest: deeper is no feed, and a reader that recurses over it stays safe. */
export const XML_DEPTH_MAX = 256
/** The most elements one document may have. */
export const XML_ELEMENTS_MAX = 200_000

/** A name from a document as an error may say it: plain ASCII and short, or not at all, since the words go to the log. */
export const shown = (name: string) => (/^[A-Za-z0-9_.:-]{1,40}$/.test(name) ? name : '…')

/** Why a document isn't one this reader takes. Its words say where, never what the document says. */
export class XmlError extends Error {
  readonly code = 'parse'
}

const NAME = /[A-Za-z_:À-￿][-A-Za-z0-9_.:·À-￿]*/y
const SPACE = /[ \t\r\n]*/y
const XML_ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }

/** A code point as text, or U+FFFD for one that isn't a character: never a throw. */
function codePoint(value: number): string {
  if (!Number.isInteger(value) || value <= 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return '�'
  return String.fromCodePoint(value)
}

/** Decodes numeric references and the named entities in `named`, in one pass: `&amp;lt;` is `&lt;`, never `<`. */
export function decodeEntities(text: string, named: Record<string, string> = XML_ENTITIES): string {
  if (!text.includes('&')) return text
  return text.replace(/&(#[xX][0-9a-fA-F]{1,8}|#[0-9]{1,10}|[A-Za-z][A-Za-z0-9]{0,31});/g, (whole, ref: string) => {
    if (ref[0] === '#') return codePoint(ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10))
    return Object.hasOwn(named, ref) ? named[ref]! : whole
  })
}

/** Reads a document into its root element. Throws `XmlError` for what isn't well-formed enough to read, or declares a DOCTYPE. */
export function parseXml(input: string): XmlElement {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input
  const top: XmlElement = { name: '', attrs: {}, children: [] }
  const stack: XmlElement[] = [top]
  let count = 0
  let at = 0
  const fail = (why: string): never => {
    throw new XmlError(`not XML a feed reader takes: ${why} (at character ${at})`)
  }
  const skipTo = (end: string, what: string) => {
    const found = text.indexOf(end, at)
    if (found === -1) fail(`${what} that never ends`)
    const inside = text.slice(at, found)
    at = found + end.length
    return inside
  }
  const addText = (value: string) => {
    if (value === '') return
    if (stack.length === 1) {
      if (value.trim() !== '') fail('text outside the root element')
      return
    }
    const children = stack.at(-1)!.children
    if (typeof children.at(-1) === 'string') children[children.length - 1] += value
    else children.push(value)
  }
  const name = () => {
    NAME.lastIndex = at
    const match = NAME.exec(text)
    if (!match) fail('a name expected')
    at = NAME.lastIndex
    return match![0]
  }
  const space = () => {
    SPACE.lastIndex = at
    SPACE.exec(text)
    const moved = SPACE.lastIndex !== at
    at = SPACE.lastIndex
    return moved
  }
  while (at < text.length) {
    const open = text.indexOf('<', at)
    if (open === -1) {
      addText(decodeEntities(text.slice(at)))
      break
    }
    addText(decodeEntities(text.slice(at, open)))
    at = open
    if (text.startsWith('<!--', at)) {
      at += 4
      skipTo('-->', 'a comment')
    } else if (text.startsWith('<![CDATA[', at)) {
      at += 9
      if (stack.length === 1) fail('CDATA outside the root element')
      addText(skipTo(']]>', 'a CDATA section'))
    } else if (text.startsWith('<?', at)) {
      at += 2
      skipTo('?>', 'a processing instruction')
    } else if (text.startsWith('<!', at)) {
      // <!DOCTYPE, and with it <!ENTITY: refused, never expanded.
      fail('a DOCTYPE or declaration, which a feed has no need of and this reader refuses')
    } else if (text.startsWith('</', at)) {
      at += 2
      const closed = name()
      space()
      if (text[at] !== '>') fail(`"</${shown(closed)}" not closed by ">"`)
      at += 1
      if (stack.length === 1 || stack.at(-1)!.name !== closed) fail(`</${shown(closed)}> closes no open element of that name`)
      stack.pop()
    } else {
      at += 1
      const element: XmlElement = { name: name(), attrs: {}, children: [] }
      if (stack.length === 1 && top.children.length > 0) fail('a second root element')
      if (++count > XML_ELEMENTS_MAX) fail(`more than ${XML_ELEMENTS_MAX} elements`)
      let empty = false
      for (;;) {
        const spaced = space()
        if (text.startsWith('/>', at)) {
          at += 2
          empty = true
          break
        }
        if (text[at] === '>') {
          at += 1
          break
        }
        if (at >= text.length) fail(`<${shown(element.name)} that never ends`)
        if (!spaced) fail(`<${shown(element.name)} has no space before an attribute`)
        const attr = name()
        space()
        if (text[at] !== '=') fail(`attribute "${shown(attr)}" with no value`)
        at += 1
        space()
        const quote = text[at]
        if (quote !== '"' && quote !== "'") fail(`attribute "${shown(attr)}" not in quotes`)
        at += 1
        const value = skipTo(quote!, `attribute "${shown(attr)}"`)
        if (value.includes('<')) fail(`attribute "${shown(attr)}" has "<" in it`)
        element.attrs[attr] = decodeEntities(value)
      }
      stack.at(-1)!.children.push(element)
      if (!empty) {
        if (stack.length > XML_DEPTH_MAX) fail(`elements nested more than ${XML_DEPTH_MAX} deep`)
        stack.push(element)
      }
    }
  }
  if (stack.length > 1) fail(`<${shown(stack.at(-1)!.name)}> never closed`)
  const root = top.children.find((child): child is XmlElement => typeof child !== 'string')
  if (!root) fail('no root element')
  return root!
}

/** The part of a name after its prefix: `dc:date` is `date`. */
export const localName = (name: string) => name.slice(name.indexOf(':') + 1)

/** The direct children with this name, exactly as written. */
export const childrenNamed = (element: XmlElement, name: string) => element.children.filter((child): child is XmlElement => typeof child !== 'string' && child.name === name)

/** The first direct child with this name, or undefined. */
export const childNamed = (element: XmlElement, name: string) => childrenNamed(element, name)[0]

/** All the text inside an element, its descendants' included, in order. Iterative, so depth never matters. */
export function textOf(element: XmlElement): string {
  const out: string[] = []
  const todo: (XmlElement | string)[] = [element]
  while (todo.length > 0) {
    const next = todo.pop()!
    if (typeof next === 'string') out.push(next)
    else for (let index = next.children.length - 1; index >= 0; index--) todo.push(next.children[index]!)
  }
  return out.join('')
}

/**
 * An element's contents written back as XML-ish markup: for Atom's `type="xhtml"`, whose text is markup to be
 * stripped like HTML. Iterative too.
 */
export function markupOf(element: XmlElement): string {
  const out: string[] = []
  const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  const todo: (XmlElement | string | { close: string })[] = [...element.children].reverse()
  while (todo.length > 0) {
    const next = todo.pop()!
    if (typeof next === 'string') out.push(escape(next))
    else if ('close' in next) out.push(`</${next.close}>`)
    else {
      out.push(`<${localName(next.name)}>`)
      todo.push({ close: localName(next.name) })
      for (let index = next.children.length - 1; index >= 0; index--) todo.push(next.children[index]!)
    }
  }
  return out.join('')
}
