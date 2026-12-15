import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createHtmlPreviewServer } from '../src/html-preview-server.ts'

describe('html preview loopback server', () => {
  it('serves a published HTML file and its sibling stylesheet, and refuses everything else', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-html-preview-'))
    const page = join(dir, 'page.html')
    writeFileSync(page, '<link rel="stylesheet" href="告警.css"><p>ok</p>')
    writeFileSync(join(dir, '告警.css'), 'body { background: #ededed }')
    const outside = join(tmpdir(), `dsh-html-outside-${Date.now()}.txt`)
    writeFileSync(outside, 'secret')
    const server = createHtmlPreviewServer()
    try {
      const url = await server.publish(page)
      expect(new URL(url).hostname).toBe('127.0.0.1')
      expect(new URL(url).port).not.toBe('3080')
      const pageResponse = await fetch(url)
      expect(pageResponse.status).toBe(200)
      expect(pageResponse.headers.get('content-type')).toContain('text/html')
      expect(pageResponse.headers.get('content-security-policy')).toBeNull()
      expect(await pageResponse.text()).toContain('<p>ok</p>')
      const css = await fetch(new URL('告警.css', url))
      expect(css.status).toBe(200)
      expect(await css.text()).toContain('#ededed')
      const blocked = await fetch(new URL(outside, url))
      expect(blocked.status).toBe(403)
    } finally {
      await server.close()
    }
  })
})
