// The feed reader: a small XML reader that refuses a DOCTYPE, and what an RSS, Atom or JSON Feed entry becomes.
import { describe, expect, it } from 'vitest'
import { childNamed, decodeEntities, parseXml, textOf, XML_DEPTH_MAX } from '../src/sources/feed-xml.ts'
import { entryItem, FIELD_MAX, plainText, readFeed } from '../src/sources/rss.ts'

describe('the XML reader', () => {
  it('reads elements, attributes, text, CDATA, and skips comments and processing instructions', () => {
    const root = parseXml(`﻿<?xml version="1.0" encoding="utf-8"?>
<!-- a comment, <b>not</b> an element -->
<a x="1" y='two &amp; three'>
  <?php echo 'ignored' ?>
  <b>one <!-- gone -->two</b>
  <c><![CDATA[<p>raw & kept</p>]]></c>
  <d/>
</a>`)
    expect(root.name).toBe('a')
    expect(root.attrs).toEqual({ x: '1', y: 'two & three' })
    expect(textOf(childNamed(root, 'b')!)).toBe('one two')
    expect(textOf(childNamed(root, 'c')!)).toBe('<p>raw & kept</p>')
    expect(childNamed(root, 'd')).toEqual({ name: 'd', attrs: {}, children: [] })
  })

  it('decodes the five entities and numeric references once, and leaves what it does not know', () => {
    expect(textOf(parseXml('<t>&lt;&gt;&amp;&quot;&apos; &#8217; &#x1F600; &amp;lt; &nbsp; AT&T &#0; &#x110000;</t>'))).toBe(`<>&"' ’ 😀 &lt; &nbsp; AT&T � �`)
    expect(decodeEntities('&amp;amp;')).toBe('&amp;')
  })

  it('keeps a name with its prefix as written', () => {
    const root = parseXml('<item xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:date>2026-01-01</dc:date><content:encoded>x</content:encoded></item>')
    expect(root.attrs['xmlns:dc']).toBe('http://purl.org/dc/elements/1.1/')
    expect(textOf(childNamed(root, 'dc:date')!)).toBe('2026-01-01')
    expect(textOf(childNamed(root, 'content:encoded')!)).toBe('x')
  })

  it('refuses a DOCTYPE, and so any entity it would declare: nothing is expanded', () => {
    const laughs = `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;">]><lolz>&lol2;</lolz>`
    expect(() => parseXml(laughs)).toThrow(/DOCTYPE/)
    expect(() => parseXml('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><foo>&xxe;</foo>')).toThrow(/DOCTYPE/)
    expect(() => parseXml('<a><!ENTITY x "y"></a>')).toThrow(/DOCTYPE or declaration/)
    // An entity no DOCTYPE declared is left as written.
    expect(textOf(parseXml('<foo>&xxe;</foo>'))).toBe('&xxe;')
  })

  it('refuses what is not well-formed enough to read', () => {
    for (const bad of ['', 'just text', '<a>', '<a></b>', '<a><b></a></b>', '<a x=1/>', '<a x="1"y="2"/>', '<a x="<"/>', '<a/><b/>', '<a/>trailing', '<a><!-- never ends</a>', '<a><![CDATA[ never ends</a>', '</a>']) {
      expect(() => parseXml(bad), bad).toThrow(/not XML a feed reader takes/)
    }
  })

  it('refuses elements nested deeper than it reads, without running out of stack', () => {
    const deep = (n: number) => `${'<a>'.repeat(n)}${'</a>'.repeat(n)}`
    expect(() => parseXml(deep(XML_DEPTH_MAX))).not.toThrow()
    expect(() => parseXml(deep(100_000))).toThrow(/nested more than/)
    // A long, flat document is fine.
    expect(parseXml(`<a>${'<b>x</b>'.repeat(20_000)}</a>`).children).toHaveLength(20_000)
  })
})

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>Example blog</title>
    <link>https://blog.example.com/</link>
    <atom:link href="https://blog.example.com/feed.xml" rel="self" type="application/rss+xml"/>
    <item>
      <title>Caf&#233; &amp;amp; &#x2014;   news
      </title>
      <link>/posts/2</link>
      <guid isPermaLink="false">post-2</guid>
      <pubDate>Tue, 02 Jun 2026 10:00:00 GMT</pubDate>
      <description>&lt;p&gt;Hello &lt;b&gt;world&lt;/b&gt;&lt;/p&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;p&gt;Two &amp;amp;nbsp;paras&lt;/p&gt;</description>
    </item>
    <item>
      <title><![CDATA[Fish & <chips>]]></title>
      <link>https://blog.example.com/posts/1</link>
      <dc:date>2026-06-01T10:00:00Z</dc:date>
      <content:encoded><![CDATA[<div>Inside <em>CDATA</em></div>]]></content:encoded>
    </item>
    <item>
      <description>No title, no link, no guid</description>
    </item>
  </channel>
</rss>`

const ATOM = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/" xml:lang="en-US">
  <id>tag:github.com,2008:https://github.com/acme/widget/releases</id>
  <link type="text/html" rel="alternate" href="https://github.com/acme/widget/releases"/>
  <link type="application/atom+xml" rel="self" href="https://github.com/acme/widget/releases.atom"/>
  <title>Release notes from widget</title>
  <updated>2026-06-02T10:00:00Z</updated>
  <entry>
    <id>tag:github.com,2008:Repository/1/v1.2.0</id>
    <updated>2026-06-02T10:00:00Z</updated>
    <link rel="alternate" type="text/html" href="/acme/widget/releases/tag/v1.2.0"/>
    <title>v1.2.0</title>
    <content type="html">&lt;h2&gt;What&amp;#39;s Changed&lt;/h2&gt;
&lt;ul&gt;&lt;li&gt;Faster &lt;code&gt;build&lt;/code&gt;&lt;/li&gt;&lt;/ul&gt;</content>
    <author><name>octocat</name></author>
    <media:thumbnail height="30" width="30" url="https://avatars.example.com/u/1"/>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/1/v1.1.0</id>
    <updated>2026-05-01T10:00:00Z</updated>
    <link rel="related" href="https://example.com/elsewhere"/>
    <link href="https://github.com/acme/widget/releases/tag/v1.1.0"/>
    <title type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">v1.1.0 <b>beta</b></div></title>
    <summary type="text">Plain &amp; simple</summary>
  </entry>
</feed>`

describe('reading a feed', () => {
  it('RSS 2.0: guid, link made absolute, titles decoded and collapsed, descriptions as plain text', () => {
    const entries = readFeed(RSS, 'https://blog.example.com/feed.xml')
    expect(entries).toEqual([
      { id: 'post-2', link: 'https://blog.example.com/posts/2', title: 'Café & — news', date: 'Tue, 02 Jun 2026 10:00:00 GMT', summary: 'Hello world Two &nbsp;paras' },
      { id: undefined, link: 'https://blog.example.com/posts/1', title: 'Fish & <chips>', date: '2026-06-01T10:00:00Z', summary: 'Inside CDATA' },
      { id: undefined, link: undefined, title: '', date: undefined, summary: 'No title, no link, no guid' },
    ])
  })

  it('Atom, as GitHub releases give it: the alternate link, html and xhtml text, and nothing from other namespaces', () => {
    const entries = readFeed(ATOM, 'https://github.com/acme/widget/releases.atom')
    expect(entries).toEqual([
      { id: 'tag:github.com,2008:Repository/1/v1.2.0', link: 'https://github.com/acme/widget/releases/tag/v1.2.0', title: 'v1.2.0', date: '2026-06-02T10:00:00Z', summary: "What's Changed Faster build" },
      { id: 'tag:github.com,2008:Repository/1/v1.1.0', link: 'https://github.com/acme/widget/releases/tag/v1.1.0', title: 'v1.1.0 beta', date: '2026-05-01T10:00:00Z', summary: 'Plain & simple' },
    ])
    // An Atom feed whose names carry a prefix reads the same.
    const prefixed = '<atom:feed xmlns:atom="http://www.w3.org/2005/Atom"><atom:entry><atom:id>x</atom:id><atom:title>T</atom:title></atom:entry></atom:feed>'
    expect(readFeed(prefixed, 'https://example.com/')).toEqual([{ id: 'x', link: undefined, title: 'T', date: undefined, summary: undefined }])
  })

  it('RSS 1.0 (RDF)', () => {
    const rdf = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/"><channel><title>c</title></channel><item rdf:about="https://e.com/1"><title>One</title><link>https://e.com/1</link></item></rdf:RDF>'
    expect(readFeed(rdf, 'https://e.com/')).toEqual([{ id: undefined, link: 'https://e.com/1', title: 'One', date: undefined, summary: undefined }])
  })

  it('JSON Feed: a number id, no title, content_html as plain text', () => {
    const json = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'j',
      items: [
        { id: 7, url: 'https://j.example/7', title: 'Seven &amp; up', date_published: '2026-06-02T00:00:00Z', content_html: '<p>Seven <i>is</i> here</p>' },
        { id: 'eight', content_text: 'Only text,\n\nno title' },
        'not an item',
      ],
    })
    expect(readFeed(json, 'https://j.example/feed.json')).toEqual([
      { id: '7', link: 'https://j.example/7', title: 'Seven & up', date: '2026-06-02T00:00:00Z', summary: 'Seven is here' },
      { id: 'eight', link: undefined, title: '', date: undefined, summary: 'Only text, no title' },
    ])
  })

  it('what is no feed is a parse failure', () => {
    const code = (body: string) => {
      try {
        readFeed(body, 'https://e.com/')
        return 'read'
      } catch (error) {
        return [(error as { code?: string }).code, (error as Error).message]
      }
    }
    expect(code('<html><body>hi</body></html>')).toEqual(['parse', expect.stringMatching(/root element is <html>/)])
    expect(code('<rss version="2.0"></rss>')).toEqual(['parse', expect.stringMatching(/no <channel>/)])
    expect(code('{"items": []}')).toEqual(['parse', expect.stringMatching(/not a JSON Feed/)])
    expect(code('{nope')).toEqual(['parse', expect.stringMatching(/does not parse/)])
    expect(code('<!DOCTYPE rss><rss/>')).toEqual(['parse', expect.stringMatching(/DOCTYPE/)])
  })
})

describe('what an entry becomes', () => {
  it('its key is its guid or id, else its link, else its title and date hashed', () => {
    expect(entryItem({ id: 'g', link: 'https://e.com/a', title: 'T' }).key).toBe('g')
    expect(entryItem({ link: 'https://e.com/a', title: 'T' }).key).toBe('https://e.com/a')
    const hashed = entryItem({ title: 'T', date: 'D' }).key
    expect(hashed).toMatch(/^hash:[0-9a-f]{32}$/)
    expect(entryItem({ title: 'T', date: 'D' }).key).toBe(hashed)
    expect(entryItem({ title: 'T', date: 'E' }).key).not.toBe(hashed)
  })

  it('its title is cut to 200; its body is the link and a summary cut to 500; with no title, the summary or link stands in', () => {
    const item = entryItem({ id: 'x', link: 'https://e.com/a', title: 't'.repeat(300), summary: 's'.repeat(800) })
    expect(item.title).toHaveLength(200)
    expect(item.title.endsWith('…')).toBe(true)
    const [link, summary] = item.body!.split('\n\n')
    expect(link).toBe('https://e.com/a')
    expect(summary).toHaveLength(500)
    expect(entryItem({ id: 'y', title: '', summary: 'A summary' }).title).toBe('A summary')
    expect(entryItem({ id: 'y', title: '', link: 'https://e.com/b' })).toEqual({ key: 'y', title: 'https://e.com/b', body: 'https://e.com/b' })
    expect(entryItem({ id: 'z', title: '' })).toEqual({ key: 'z', title: 'An entry with no title' })
  })

  it('plain text takes linear time on hostile HTML: an unclosed script, comment or tag drops the rest', () => {
    const started = performance.now()
    for (const bad of ['<script'.repeat(200_000), '<!--'.repeat(200_000), '<a'.repeat(200_000), '<'.repeat(400_000), `${'<script>'.repeat(50_000)}x`, `${'<style>x</style'.repeat(50_000)}`]) plainText(`ok ${bad}`)
    expect(performance.now() - started).toBeLessThan(1000)
    expect(plainText('ok <script>alert(1) never closed')).toBe('ok')
    expect(plainText('ok <!-- never closed')).toBe('ok')
    expect(plainText('a < b and <b>c</b>')).toBe('a < b and c')
    expect(plainText('x'.repeat(10_000))).toHaveLength(FIELD_MAX)
  })

  it('a parse error says a name from the feed only when it is plain', () => {
    expect(() => parseXml('<a\u202Eevil></b>')).toThrow(/<\/b> closes no open element/)
    expect(() => readFeed('<html\u200Bx/>', 'https://e.com/')).toThrow(/root element is <…>/)
  })

  it('plain text drops scripts, styles, comments and tags, and decodes what HTML escapes', () => {
    expect(plainText('<style>p{}</style><p>a&nbsp;b</p><!-- c --><br/>d&mdash;e &#169; <span>f</span>g')).toBe('a b d—e © fg')
  })
})
