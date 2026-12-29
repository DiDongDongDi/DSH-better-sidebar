// @vitest-environment jsdom
/**
 * Quoting a rendered picture's markdown.
 *
 * The token the author wrote (`![cat](./cat.png)`, `![[diagram.png]]`) is
 * recovered from the original source. A fence that only demonstrates the
 * syntax is not that token. With no source, a media-route image becomes
 * `![alt](path)` and a blob URL is refused.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  authoredImageMarkdown,
  fallbackImageMarkdown,
  matchAuthoredImageMarkdown,
} from '../src/client/image-markdown.ts'
import { markdownFromImageMenuTarget, registerImageMarkdownMenu, type ImageMenuValue } from '../src/client/image-markdown-menu.ts'
import { bindImageMarkdownSource } from '../src/client/image-markdown-source.tsx'

const SRC = 'http://localhost:3080/sidebar/file?sessionId=s1&path=%2Fproj%2Fimages%2Fcat.png'

let disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers) dispose()
  disposers = []
  document.body.innerHTML = ''
})

describe('authored image markdown', () => {
  it('keeps inline, wiki and reference tokens in source order and skips fences', () => {
    const source = [
      '![cat](./cat.png)',
      '',
      '![[diagram.png|流程]]',
      '',
      '![remote][pic]',
      '',
      '[pic]: https://cdn.example/a.png',
      '',
      '```md',
      '![skip](./cat.png)',
      '```',
    ].join('\n')
    expect(authoredImageMarkdown(source).map((hit) => hit.markdown)).toEqual([
      '![cat](./cat.png)',
      '![[diagram.png|流程]]',
      '![remote][pic]',
    ])
  })

  it('picks the authored token by file name and document order', () => {
    const source = '![one](./cat.png)\n\n![two](<./cat.png>)'
    expect(matchAuthoredImageMarkdown(source, { alt: 'one', src: SRC }, 0)).toBe('![one](./cat.png)')
    expect(matchAuthoredImageMarkdown(source, { alt: 'two', src: SRC }, 1)).toBe('![two](<./cat.png>)')
  })

  it('quotes an Obsidian embed as written', () => {
    const source = 'See ![[cat.png]] in the note.'
    expect(matchAuthoredImageMarkdown(source, { alt: 'cat.png', src: SRC }, 0)).toBe('![[cat.png]]')
  })

  it('rebuilds markdown from a media URL and refuses blob sources', () => {
    expect(fallbackImageMarkdown('cat', SRC)).toBe('![cat](/proj/images/cat.png)')
    expect(fallbackImageMarkdown('remote', 'https://cdn.example/a.png')).toBe('![remote](https://cdn.example/a.png)')
    expect(fallbackImageMarkdown('shot', 'blob:https://app/1')).toBeUndefined()
  })

  it('wraps a destination that contains spaces', () => {
    const src = 'http://localhost:3080/sidebar/file?path=%2Fproj%2Fmy%20cat.png'
    expect(fallbackImageMarkdown('cat', src)).toBe('![cat](</proj/my cat.png>)')
  })
})

describe('image markdown menu', () => {
  function surface(source: string, src = SRC, alt = 'cat'): HTMLImageElement {
    const host = document.createElement('div')
    host.setAttribute('data-dsh-md-surface', '')
    host.innerHTML = `<img src="${src}" alt="${alt}">`
    bindImageMarkdownSource(host, source)
    document.body.appendChild(host)
    return host.querySelector('img') as HTMLImageElement
  }

  function contextMenu(image: HTMLImageElement): MouseEvent {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 20 })
    image.dispatchEvent(event)
    return event
  }

  it('quotes the authored token from the fallback menu', () => {
    const quote = vi.fn()
    disposers.push(registerImageMarkdownMenu({
      quote,
      sessionId: () => 'session-1',
    }))
    const image = surface('before ![cat](./cat.png) after')
    const event = contextMenu(image)
    expect(event.defaultPrevented).toBe(true)
    const item = document.body.querySelector<HTMLButtonElement>('[data-dsh-image-markdown-menu] [role="menuitem"]')
    expect(item?.textContent).toBe('Quote Markdown into the conversation')
    item?.click()
    expect(quote).toHaveBeenCalledWith('session-1', '![cat](./cat.png)')
    expect(document.body.querySelector('[data-dsh-image-markdown-menu]')).toBeNull()
  })

  it('opens the host image menu with the authored token when that service exists', () => {
    const quote = vi.fn()
    const open = vi.fn()
    let resolve: ((target: ImageMenuValue) => ReadonlyArray<{ id: string; run: () => void }>) | undefined
    disposers.push(registerImageMarkdownMenu({
      quote,
      sessionId: () => 'session-1',
      menus: {
        register: (contribution) => {
          resolve = contribution.resolve
          return () => {}
        },
        open,
      },
    }))
    const image = surface('![[cat.png]]')
    contextMenu(image)
    expect(document.body.querySelector('[data-dsh-image-markdown-menu]')).toBeNull()
    expect(open).toHaveBeenCalledWith(
      { kind: 'image', value: { url: SRC, sessionId: 'session-1', markdown: '![[cat.png]]', name: 'cat' } },
      { x: 12, y: 20 },
    )
    const actions = resolve?.({ url: 'https://cdn.example/a.png', name: 'remote', sessionId: 'session-1' })
    expect(actions?.[0]?.id).toBe('quote-markdown')
    actions?.[0]?.run()
    expect(quote).toHaveBeenCalledWith('session-1', '![remote](https://cdn.example/a.png)')
  })

  it('leaves a decorative icon and an outside image to the browser menu', () => {
    const quote = vi.fn()
    disposers.push(registerImageMarkdownMenu({ quote, sessionId: () => 'session-1' }))
    const icon = surface('![icon](./cat.png)')
    icon.alt = ''
    icon.setAttribute('width', '14')
    icon.setAttribute('height', '14')
    const iconEvent = contextMenu(icon)
    expect(iconEvent.defaultPrevented).toBe(false)

    const outside = document.createElement('img')
    outside.src = SRC
    outside.alt = 'cat'
    document.body.appendChild(outside)
    const outsideEvent = contextMenu(outside)
    expect(outsideEvent.defaultPrevented).toBe(false)
    expect(quote).not.toHaveBeenCalled()
  })

  it('rebuilds markdown from a host image path', () => {
    expect(markdownFromImageMenuTarget({
      url: 'blob:https://app/1',
      path: '/proj/images/cat.png',
      name: 'cat',
    })).toBe('![cat](/proj/images/cat.png)')
    expect(markdownFromImageMenuTarget({ url: 'blob:https://app/1' })).toBeUndefined()
  })

  it('offers preview image in fallback menu on markdown live-mode image', () => {
    const quote = vi.fn()
    const preview = vi.fn()
    disposers.push(registerImageMarkdownMenu({
      quote,
      preview,
      sessionId: () => 'session-1',
    }))
    const root = document.createElement('div')
    root.setAttribute('data-dsh-better-sidebar', '')
    const editor = document.createElement('div')
    editor.setAttribute('data-editor-mode', 'live')
    editor.innerHTML = `<span class="cm-live-image-frame"><img class="cm-live-image" src="${SRC}" alt="cat"></span>`
    root.appendChild(editor)
    document.body.appendChild(root)
    const image = editor.querySelector('img') as HTMLImageElement

    const event = contextMenu(image)
    expect(event.defaultPrevented).toBe(true)
    const items = [...document.body.querySelectorAll<HTMLButtonElement>('[data-dsh-image-markdown-menu] [role="menuitem"]')]
    expect(items.map((item) => item.textContent)).toEqual([
      'Preview image',
      'Quote Markdown into the conversation',
    ])
    items[0]?.click()
    expect(preview).toHaveBeenCalledWith({
      src: SRC,
      alt: 'cat',
      markdown: '![cat](/proj/images/cat.png)',
    })
    expect(quote).not.toHaveBeenCalled()
    expect(document.body.querySelector('[data-dsh-image-markdown-menu]')).toBeNull()
  })

  it('offers preview-image in host menu and omits it inside fullscreen preview overlay', () => {
    const quote = vi.fn()
    const preview = vi.fn()
    const open = vi.fn()
    let resolve: ((target: ImageMenuValue) => ReadonlyArray<{ id: string; label: string; run: () => void }>) | undefined
    disposers.push(registerImageMarkdownMenu({
      quote,
      preview,
      sessionId: () => 'session-1',
      menus: {
        register: (contribution) => {
          resolve = contribution.resolve
          return () => {}
        },
        open,
      },
    }))

    const actions = resolve?.({ url: SRC, name: 'cat', sessionId: 'session-1', markdown: '![cat](./cat.png)' })
    expect(actions?.map((a) => a.id)).toEqual(['preview-image', 'quote-markdown'])
    actions?.[0]?.run()
    expect(preview).toHaveBeenCalledWith({ src: SRC, alt: 'cat', markdown: '![cat](./cat.png)' })

    const overlay = document.createElement('div')
    overlay.setAttribute('data-dsh-image-preview', '')
    overlay.innerHTML = `<img src="${SRC}" alt="cat">`
    document.body.appendChild(overlay)
    const overlayImg = overlay.querySelector('img') as HTMLImageElement
    contextMenu(overlayImg)
    expect(open).toHaveBeenCalledWith(
      {
        kind: 'image',
        value: {
          url: SRC,
          sessionId: 'session-1',
          markdown: '![cat](/proj/images/cat.png)',
          name: 'cat',
          inPreview: true,
        },
      },
      { x: 12, y: 20 },
    )
    const overlayActions = resolve?.({
      url: SRC,
      name: 'cat',
      sessionId: 'session-1',
      markdown: '![cat](/proj/images/cat.png)',
      inPreview: true,
    })
    expect(overlayActions?.map((a) => a.id)).toEqual(['quote-markdown'])
  })
})
