import DOMPurify from 'dompurify'
import hljs from 'highlight.js/lib/common'
import { Marked, type Token } from 'marked'

/**
 * Model output to safe HTML, one top-level block at a time. A streaming reply
 * only ever changes its last block, so everything above it comes straight from
 * the cache and React leaves those nodes alone.
 */
const escape = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const LOCAL_IMAGE = /^(loca:|data:image\/)/i

const md = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    code({ text, lang }) {
      const name = (lang ?? '').trim().split(/\s+/)[0]
      const known = name && hljs.getLanguage(name)
      const html = known ? hljs.highlight(text, { language: name, ignoreIllegals: true }).value : escape(text)
      return `<div class="md-code"><div class="md-codebar"><span>${escape(name || 'text')}</span><button type="button" data-copy>Copy</button></div><pre tabindex="0"><code>${html}</code></pre></div>`
    },
    // A remote image is a tracking pixel the model can be talked into. Show
    // where it points instead of fetching it.
    image({ href, text }) {
      if (LOCAL_IMAGE.test(href)) return `<img src="${escape(href)}" alt="${escape(text)}">`
      return `<a href="${escape(href)}">${escape(text || href)} (image)</a>`
    },
    table({ header, rows }) {
      const cell = (tag: string, c: (typeof header)[number]): string =>
        `<${tag}${c.align ? ` align="${c.align}"` : ''}>${this.parser.parseInline(c.tokens)}</${tag}>`
      const body = rows.map((r) => `<tr>${r.map((c) => cell('td', c)).join('')}</tr>`).join('')
      return `<div class="md-table"><table><thead><tr>${header.map((c) => cell('th', c)).join('')}</tr></thead><tbody>${body}</tbody></table></div>`
    }
  }
})

const sanitize = (html: string): string =>
  DOMPurify.sanitize(html, {
    ADD_ATTR: ['data-copy'],
    FORBID_TAGS: ['style', 'form', 'iframe', 'video', 'audio', 'source', 'picture', 'svg', 'math'],
    FORBID_ATTR: ['style', 'srcset', 'id', 'name'],
    // DOMPurify runs this over plain attributes too (align, tabindex), so it has
    // to pass anything without a scheme, as the default one does.
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|loca):|data:image\/|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i
  })

// Raw HTML in the markdown can still carry <img src=https://…>.
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'IMG' && !LOCAL_IMAGE.test(node.getAttribute('src') ?? '')) node.removeAttribute('src')
})

const CACHE_MAX = 3000
const cache = new Map<string, string>()

function renderToken(token: Token): string {
  const key = `${token.type}\0${token.raw}`
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  const html = sanitize(md.parser([token]))
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!)
  cache.set(key, html)
  return html
}

export function renderBlocks(text: string): string[] {
  const out: string[] = []
  for (const token of md.lexer(text)) if (token.type !== 'space' && token.type !== 'def') out.push(renderToken(token))
  return out
}
