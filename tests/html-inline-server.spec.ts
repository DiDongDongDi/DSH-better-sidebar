import { describe, expect, it } from 'vitest'
import { inlineServerHtmlAssets } from '../src/html-inline-server.ts'

describe('inlineServerHtmlAssets', () => {
  const baseUrl = new URL('http://dsh.internal/sidebar/html/s1/Users/me/notes/images/page.html')

  it('inlines relative stylesheet links including non-ASCII filenames', async () => {
    const html = '<head><link rel="stylesheet" href="2026-12-15-告警截图.css"></head><body>hi</body>'
    const requested: string[] = []
    const out = await inlineServerHtmlAssets(html, baseUrl, async (pathname) => {
      requested.push(pathname)
      return {
        bytes: Buffer.from(':root { --bg: #ededed; }\nbody { background: var(--bg); }', 'utf8'),
        mediaType: 'text/css',
      }
    })
    expect(requested).toEqual(['/sidebar/html/s1/Users/me/notes/images/2026-12-15-%E5%91%8A%E8%AD%A6%E6%88%AA%E5%9B%BE.css'])
    expect(out).toContain('<style>')
    expect(out).toContain('--bg: #ededed')
    expect(out).not.toContain('<link rel="stylesheet"')
  })

  it('leaves external URLs and missing files unchanged', async () => {
    const html = '<link rel="stylesheet" href="https://cdn.example.com/a.css"><link rel="stylesheet" href="missing.css">'
    const out = await inlineServerHtmlAssets(html, baseUrl, async () => undefined)
    expect(out).toBe(html)
  })

  it('inlines relative images as data URLs', async () => {
    const html = '<img src="dot.png" alt="dot">'
    const out = await inlineServerHtmlAssets(html, baseUrl, async () => ({
      bytes: Buffer.from([1, 2, 3]),
      mediaType: 'image/png',
    }))
    expect(out).toBe('<img src="data:image/png;base64,AQID" alt="dot">')
  })
})
