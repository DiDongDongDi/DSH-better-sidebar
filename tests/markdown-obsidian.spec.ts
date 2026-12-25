/**
 * Obsidian wiki-embed images: `![[name.png]]` becomes a standard markdown
 * image whose absolute path sits in the configured directory (default
 * `<project>/images`), and that path is one the existing media vocabulary
 * already knows how to serve.
 */
import { describe, expect, it } from 'vitest'
import { createMarkdownPathImages, rewriteProseLocalImageUrls } from '../src/client/editor/markdown-images.ts'
import { obsidianImageRoot, rewriteObsidianImageEmbeds } from '../src/client/markdown-obsidian.ts'
import { parseMarkdownImageDir } from '../src/shared/prefs-shared.ts'
import type { SessionScope } from '../src/client/shell/api.ts'

const CWD = '/repo/notes'
const FILE = '2026-11-28-热水器自动点火接线图.png'

describe('parseMarkdownImageDir', () => {
  it('falls back to images for an empty, blank, or non-string value', () => {
    expect(parseMarkdownImageDir(undefined)).toBe('images')
    expect(parseMarkdownImageDir('')).toBe('images')
    expect(parseMarkdownImageDir('   ')).toBe('images')
    expect(parseMarkdownImageDir(12)).toBe('images')
    expect(parseMarkdownImageDir('images\n/etc')).toBe('images')
  })

  it('rejects a URL and keeps a drive path, a home path, and a relative folder', () => {
    expect(parseMarkdownImageDir('https://example.com/images')).toBe('images')
    expect(parseMarkdownImageDir('C:\\pics')).toBe('C:\\pics')
    expect(parseMarkdownImageDir('~/vault/images')).toBe('~/vault/images')
    expect(parseMarkdownImageDir(' assets/img/ ')).toBe('assets/img')
    expect(parseMarkdownImageDir('images/')).toBe('images')
    expect(parseMarkdownImageDir('.')).toBe('.')
  })
})

describe('obsidianImageRoot', () => {
  it('joins a relative directory onto the project root and keeps an absolute one', () => {
    expect(obsidianImageRoot(undefined, CWD)).toBe('/repo/notes/images')
    expect(obsidianImageRoot('assets/img', CWD)).toBe('/repo/notes/assets/img')
    expect(obsidianImageRoot('/var/vault/images', CWD)).toBe('/var/vault/images')
    expect(obsidianImageRoot('images', undefined)).toBeUndefined()
  })
})

describe('rewriteObsidianImageEmbeds', () => {
  it('resolves a bare filename under the default images directory', () => {
    expect(rewriteObsidianImageEmbeds(`see ![[${FILE}]]`, undefined, CWD)).toBe(
      `see ![${FILE}](</repo/notes/images/${FILE}>)`,
    )
  })

  it('joins a subpath and a configured relative or absolute directory', () => {
    expect(rewriteObsidianImageEmbeds('![[wiring/a.png]]', 'attachments', CWD)).toBe(
      '![a.png](</repo/notes/attachments/wiring/a.png>)',
    )
    expect(rewriteObsidianImageEmbeds(`![[${FILE}]]`, '/var/vault/images', undefined)).toBe(
      `![${FILE}](</var/vault/images/${FILE}>)`,
    )
  })

  it('uses a caption as alt text and a pixel size as the filename', () => {
    expect(rewriteObsidianImageEmbeds('![[a.png|接线图]]', 'images', CWD)).toBe(
      '![接线图](</repo/notes/images/a.png>)',
    )
    expect(rewriteObsidianImageEmbeds('![[a.png|100]]', 'images', CWD)).toBe(
      '![a.png](</repo/notes/images/a.png>)',
    )
    expect(rewriteObsidianImageEmbeds('![[a.png|100x200]]', 'images', CWD)).toBe(
      '![a.png](</repo/notes/images/a.png>)',
    )
  })

  it('angle-brackets a name that contains spaces and drops a heading fragment', () => {
    expect(rewriteObsidianImageEmbeds('![[my diagram.png]]', 'images', CWD)).toBe(
      '![my diagram.png](</repo/notes/images/my diagram.png>)',
    )
    expect(rewriteObsidianImageEmbeds('![[a.png#section]]', 'images', CWD)).toBe(
      '![a.png](</repo/notes/images/a.png>)',
    )
  })

  it('leaves notes, plain wiki links, remote targets, and escapes as text', () => {
    const source = [
      '![[Some note]]',
      '[[a.png]]',
      '![[https://example.com/a.png]]',
      '\\![[a.png]]',
    ].join('\n')
    expect(rewriteObsidianImageEmbeds(source, 'images', CWD)).toBe(source)
  })

  it('refuses a target that leaves the configured directory', () => {
    expect(rewriteObsidianImageEmbeds('![[../../etc/passwd.png]]', 'images', CWD)).toBe(
      '![[../../etc/passwd.png]]',
    )
    expect(rewriteObsidianImageEmbeds('![[/etc/passwd.png]]', 'images', CWD)).toBe(
      '![[/etc/passwd.png]]',
    )
  })

  it('does not rewrite an example inside a fence or an inline code span', () => {
    const fenced = '```md\n![[a.png]]\n```\n\n![[b.png]]'
    expect(rewriteObsidianImageEmbeds(fenced, 'images', CWD)).toBe(
      '```md\n![[a.png]]\n```\n\n![b.png](</repo/notes/images/b.png>)',
    )
    expect(rewriteObsidianImageEmbeds('use `![[a.png]]` here', 'images', CWD)).toBe(
      'use `![[a.png]]` here',
    )
  })

  it('stays unchanged when the project root is unknown and the directory is relative', () => {
    expect(rewriteObsidianImageEmbeds('![[a.png]]', 'images', undefined)).toBe('![[a.png]]')
  })

  it('is idempotent', () => {
    const once = rewriteObsidianImageEmbeds(`![[${FILE}]]`, 'images', CWD)
    expect(rewriteObsidianImageEmbeds(once, 'images', CWD)).toBe(once)
  })

  it('feeds the editor image vocabulary and the side-chat prose rewriter', () => {
    const scope: SessionScope = { sessionId: 'abc', cwd: CWD }
    const rewritten = rewriteObsidianImageEmbeds(`![[${FILE}]]`, 'images', CWD)
    const destination = `/repo/notes/images/${FILE}`
    expect(createMarkdownPathImages(scope, '/repo/notes/readme.md', 'http://127.0.0.1:3080').resolve(destination)).toBe(
      `http://127.0.0.1:3080/sidebar/file?sessionId=abc&path=${encodeURIComponent(destination)}&cwd=${encodeURIComponent(CWD)}`,
    )
    expect(rewritten).toContain(`(<${destination}>)`)
    const prose = rewriteProseLocalImageUrls(rewritten, scope, CWD, 'http://127.0.0.1:3080')
    expect(prose).toContain('/sidebar/file?')
    expect(prose).toContain(encodeURIComponent(destination))
    expect(prose).not.toContain('![[')
  })

  it('rewrites HTML embeds into clickable markdown links within the configured directory', () => {
    expect(rewriteObsidianImageEmbeds('![[2026-12-15-告警截图-1.html]]', 'images', CWD)).toBe(
      '[2026-12-15-告警截图-1.html](</repo/notes/images/2026-12-15-告警截图-1.html>)',
    )
    expect(rewriteObsidianImageEmbeds('![[report.htm|告警报告]]', 'images', CWD)).toBe(
      '[告警报告](</repo/notes/images/report.htm>)',
    )
    expect(rewriteObsidianImageEmbeds('![[../escape.html]]', 'images', CWD)).toBe(
      '![[../escape.html]]',
    )
  })

  it('rewrites Obsidian Excalidraw embeds into markdown images', () => {
    expect(
      rewriteObsidianImageEmbeds('![[Drawing 2026-08-11 19.34.55.excalidraw|1425]]', 'images', CWD),
    ).toBe(
      '![Drawing 2026-08-11 19.34.55.excalidraw](</repo/notes/images/Drawing 2026-08-11 19.34.55.excalidraw>)',
    )
    expect(
      rewriteObsidianImageEmbeds('![[arch.excalidraw|系统架构]]', 'images', CWD),
    ).toBe(
      '![系统架构](</repo/notes/images/arch.excalidraw>)',
    )
    expect(
      rewriteObsidianImageEmbeds('![[arch.excalidraw.md|800]]', 'images', CWD),
    ).toBe(
      '![arch.excalidraw.md](</repo/notes/images/arch.excalidraw.md>)',
    )
    expect(
      rewriteObsidianImageEmbeds('![[../escape.excalidraw]]', 'images', CWD),
    ).toBe('![[../escape.excalidraw]]')
  })
})
