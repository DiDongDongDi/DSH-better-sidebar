/**
 * Live preview decorations: the cursor line stays source, every other line
 * hides markdown syntax and (for blocks) swaps in a widget.
 */
// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { EditorSelection, EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import {
  buildLiveDecorations,
  markdownLiveExtensions,
  parseHtmlImageTag,
  serializeResizedImage,
} from '../src/client/markdown-live.ts'

const host = {
  resolveImage: (destination: string) => destination.startsWith('http') ? destination : `/media/${destination}`,
}

function stateFor(doc: string, anchor: number): EditorState {
  return EditorState.create({
    doc,
    selection: EditorSelection.cursor(anchor),
    extensions: [markdown({ base: markdownLanguage })],
  })
}

/** What a reader would see: replaced spans drop out, widgets contribute
 *  their label, mark decorations keep the source they style. */
function rendered(doc: string, anchor: number): { text: string; classes: string } {
  const state = stateFor(doc, anchor)
  const set = buildLiveDecorations(state, [{ from: 0, to: doc.length }], host)
  const pieces: string[] = []
  const classes: string[] = []
  const cursor = set.iter()
  let pos = 0
  while (cursor.value !== null) {
    const isLine = cursor.from === cursor.to
    const isMark = !isLine && typeof cursor.value.spec?.class === 'string'
    if (isLine) {
      const lineClass = cursor.value.spec?.class
      if (typeof lineClass === 'string') classes.push(lineClass)
    } else if (!isMark) {
      if (cursor.from > pos) pieces.push(doc.slice(pos, cursor.from))
      const widget = cursor.value.spec?.widget as { toDOM?: () => HTMLElement } | undefined
      if (widget?.toDOM !== undefined) {
        const node = widget.toDOM()
        const img = node instanceof HTMLImageElement ? node : node.querySelector('img')
        if (img !== null) pieces.push(`[img:${img.getAttribute('src')}]`)
        else if (node instanceof HTMLInputElement && node.type === 'checkbox') pieces.push(node.checked ? '{x}' : '{ }')
        else pieces.push(node.textContent ?? '')
      }
      pos = Math.max(pos, cursor.to)
    }
    cursor.next()
  }
  if (pos < doc.length) pieces.push(doc.slice(pos))
  return { text: pieces.join(''), classes: classes.join(' ') }
}

describe('markdown live preview', () => {
  it('renders a heading and emphasis on lines the cursor is not on', () => {
    const doc = '# Title\n\n**bold** and *em*\n'
    const view = rendered(doc, doc.length)
    expect(view.text).toContain('Title')
    expect(view.text).not.toContain('#')
    expect(view.text).toContain('bold')
    expect(view.text).not.toContain('**')
    expect(view.text).toContain('em')
    expect(view.text).not.toContain('*em*')
    expect(view.classes).toContain('cm-live-h1')
  })

  it('keeps the cursor line as source', () => {
    const doc = '# Title\n\nbody\n'
    const view = rendered(doc, 2)
    expect(view.text).toContain('# Title')
    expect(view.classes).not.toContain('cm-live-h1')
  })

  it('replaces an inactive fence with its code and leaves an active fence as source', () => {
    const doc = 'intro\n\n```ts\nconst a = 1\n```\n'
    const away = rendered(doc, 0)
    expect(away.text).toContain('const a = 1')
    expect(away.text).not.toContain('```')
    const inside = rendered(doc, doc.indexOf('const'))
    expect(inside.text).toContain('```ts')
    expect(inside.text).toContain('const a = 1')
  })

  it('renders a table and an image while the cursor is elsewhere', () => {
    const doc = 'note\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n![alt](https://example.com/a.png)\n'
    const view = rendered(doc, 0)
    expect(view.text).toContain('1')
    expect(view.text).not.toContain('| --- |')
    expect(view.text).toContain('[img:https://example.com/a.png]')
    expect(view.text).not.toContain('![alt]')
  })

  it('turns an inactive task marker into a checkbox and keeps the cursor line raw', () => {
    const doc = '- [ ] open\n- [x] done\n'
    const away = rendered(doc, doc.length)
    expect(away.text).toContain('{ }')
    expect(away.text).toContain('{x}')
    expect(away.text).not.toContain('[ ]')
    expect(away.classes).toContain('cm-live-done')
    const onTask = rendered(doc, 4)
    expect(onTask.text).toContain('- [ ] open')
    expect(onTask.text).not.toContain('{ }')
  })

  it('shows multi-level ordered markers as decimal, alpha, then roman off the cursor line', () => {
    const doc = [
      '1. root one',
      '2. root two',
      '   1. child one',
      '   2. child two',
      '      1. grandchild one',
      '      2. grandchild two',
      '',
      'tail',
      '',
    ].join('\n')
    const view = rendered(doc, doc.length)
    expect(view.text).toContain('1. root one')
    expect(view.text).toContain('2. root two')
    expect(view.text).toContain('a. child one')
    expect(view.text).toContain('b. child two')
    expect(view.text).toContain('i. grandchild one')
    expect(view.text).toContain('ii. grandchild two')
  })

  it('keeps the authored start number and the cursor line raw for ordered markers', () => {
    const doc = '3. third\n4. fourth\n\ntail\n'
    const away = rendered(doc, doc.length)
    expect(away.text).toContain('3. third')
    expect(away.text).toContain('4. fourth')

    const nested = '1. root\n   1. child\n'
    const onChild = rendered(nested, nested.indexOf('child'))
    expect(onChild.text).toContain('   1. child')
  })

  it('counts bullet ancestors toward the ordered marker depth in live preview', () => {
    const doc = '- root\n  1. child one\n  2. child two\n\ntail\n'
    const view = rendered(doc, doc.length)
    expect(view.text).toContain('• root')
    expect(view.text).toContain('a. child one')
    expect(view.text).toContain('b. child two')
  })

  it('hides a closed frontmatter block until the cursor enters it', () => {
    const doc = '---\ntitle: Note\n---\n\n# After\n'
    const away = rendered(doc, doc.length)
    expect(away.text).not.toContain('title:')
    expect(away.text).toContain('After')
    const inside = rendered(doc, 4)
    expect(inside.text).toContain('title: Note')
  })

  it('renders inline markdown, alignments, and empty cells inside tables', () => {
    const doc = [
      'intro',
      '',
      '| 绑定 id | 端口 | OPS 组任务 |',
      '| :--- | :---: | ---: |',
      '| `20260512163713` | 9102 | [71073](https://ops-cf.woa.com/?id=71073)，**重点** |',
      '| `a\\|b` |  | [bad](javascript:alert(1)) <br> https://example.com/x |',
      '',
    ].join('\n')
    const state = stateFor(doc, 0)
    const set = buildLiveDecorations(state, [{ from: 0, to: doc.length }], host)
    let tableEl: HTMLTableElement | null = null
    const cursor = set.iter()
    while (cursor.value !== null) {
      const widget = cursor.value.spec?.widget as { toDOM?: () => HTMLElement } | undefined
      const dom = widget?.toDOM?.()
      const table = dom instanceof HTMLTableElement ? dom : dom?.querySelector('table') ?? null
      if (table !== null) tableEl = table
      cursor.next()
    }
    expect(tableEl).not.toBeNull()
    const rows = tableEl!.querySelectorAll('tr')
    expect(rows).toHaveLength(3)

    const row1Cells = rows[1]!.querySelectorAll('td')
    expect(row1Cells).toHaveLength(3)
    expect(row1Cells[0]!.style.textAlign).toBe('left')
    expect(row1Cells[1]!.style.textAlign).toBe('center')
    expect(row1Cells[2]!.style.textAlign).toBe('right')

    // Inline code in cell 0 has no raw backticks
    expect(row1Cells[0]!.querySelector('code')?.textContent).toBe('20260512163713')
    expect(row1Cells[0]!.textContent).not.toContain('`')

    // Markdown link and strong emphasis in cell 2
    const link = row1Cells[2]!.querySelector('a')
    expect(link?.textContent).toBe('71073')
    expect(link?.getAttribute('href')).toBe('https://ops-cf.woa.com/?id=71073')
    expect(row1Cells[2]!.textContent).not.toContain('[71073]')
    expect(row1Cells[2]!.querySelector('strong')?.textContent).toBe('重点')

    // Escaped pipe, preserved empty middle cell, blocked javascript: link, <br>, bare URL
    const row2Cells = rows[2]!.querySelectorAll('td')
    expect(row2Cells).toHaveLength(3)
    expect(row2Cells[0]!.querySelector('code')?.textContent).toBe('a|b')
    expect(row2Cells[1]!.textContent).toBe('')
    expect(row2Cells[2]!.querySelector('br')).not.toBeNull()
    const row2Links = row2Cells[2]!.querySelectorAll('a')
    expect(row2Links).toHaveLength(1)
    expect(row2Links[0]!.getAttribute('href')).toBe('https://example.com/x')
  })

  it('hides the dash before task checkboxes and renders bullets for unordered lists', () => {
    const doc = '- [ ] open\n- bullet item\n\ntail\n'
    const view = rendered(doc, doc.length)
    expect(view.text).toContain('{ } open')
    expect(view.text).not.toContain('- { }')
    expect(view.text).toContain('• bullet item')
  })

  it('trims the space after hidden heading and quote markers', () => {
    const doc = '## Heading\n\n> Quoted\n\ntail\n'
    const view = rendered(doc, doc.length)
    expect(view.text.startsWith('Heading\n')).toBe(true)
    expect(view.text).toContain('\nQuoted\n')
  })

  it('styles bare URLs in prose as links without trailing punctuation', () => {
    const doc = '表链接：https://doc.weixin.qq.com/sheet/abc，详情见上。\n\ntail\n'
    const state = stateFor(doc, doc.length)
    const set = buildLiveDecorations(state, [{ from: 0, to: doc.length }], host)
    const linkMarks: string[] = []
    const cursor = set.iter()
    while (cursor.value !== null) {
      if (cursor.value.spec?.class === 'cm-live-link') {
        linkMarks.push(doc.slice(cursor.from, cursor.to))
      }
      cursor.next()
    }
    expect(linkMarks).toEqual(['https://doc.weixin.qq.com/sheet/abc'])
  })

  it('keeps all lines of an indented code block', () => {
    const doc = 'intro\n\n    line 1\n    line 2\n'
    const view = rendered(doc, 0)
    expect(view.text).toContain('line 1')
    expect(view.text).toContain('line 2')
  })

  it('renders Obsidian wiki image embeds via rewriteWiki instead of showing missing image', () => {
    const doc = 'intro\n\n![[2026-12-08-场景1-单机故障自愈闭环流程.png]]\n\ntail\n'
    const state = stateFor(doc, 0)
    const wikiHost = {
      resolveImage: (dest: string) => `/sidebar/file?path=${encodeURIComponent(dest)}`,
      rewriteWiki: (source: string) => source.replace(
        /^!\[\[([^\]]+)\]\]$/u,
        (_, file: string) => `![${file}](</Users/test/MyNotes/images/${file}>)`,
      ),
    }
    const set = buildLiveDecorations(state, [{ from: 0, to: doc.length }], wikiHost)
    const imgs: HTMLImageElement[] = []
    const cursor = set.iter()
    while (cursor.value !== null) {
      const widget = cursor.value.spec?.widget as { toDOM?: () => HTMLElement } | undefined
      const dom = widget?.toDOM?.()
      const img = dom instanceof HTMLImageElement ? dom : dom?.querySelector('img') ?? null
      if (img !== null) imgs.push(img)
      cursor.next()
    }
    expect(imgs).toHaveLength(1)
    expect(imgs[0]!.getAttribute('src')).toBe(
      `/sidebar/file?path=${encodeURIComponent('/Users/test/MyNotes/images/2026-12-08-场景1-单机故障自愈闭环流程.png')}`,
    )
  })

  it('renders Obsidian wiki HTML embeds as clickable links that open on single click', () => {
    const doc = 'intro\n\n![[2026-12-15-告警截图-1.html]]\n\ntail\n'
    const state = stateFor(doc, 0)
    const opened: string[] = []
    const wikiHost = {
      resolveImage: () => undefined,
      rewriteWiki: (source: string) => source.replace(
        /^!\[\[([^\]]+)\]\]$/u,
        (_, file: string) => `[${file}](</Users/test/MyNotes/images/${file}>)`,
      ),
      openFile: (dest: string) => { opened.push(dest) },
    }
    const set = buildLiveDecorations(state, [{ from: 0, to: doc.length }], wikiHost)
    const links: HTMLAnchorElement[] = []
    const cursor = set.iter()
    while (cursor.value !== null) {
      const widget = cursor.value.spec?.widget as { toDOM?: () => HTMLElement } | undefined
      const dom = widget?.toDOM?.()
      if (dom instanceof HTMLAnchorElement) links.push(dom)
      cursor.next()
    }
    expect(links).toHaveLength(1)
    expect(links[0]!.textContent).toBe('2026-12-15-告警截图-1.html')
    links[0]!.click()
    expect(opened).toEqual(['/Users/test/MyNotes/images/2026-12-15-告警截图-1.html'])
  })

  it('wraps block widgets in padded containers and requests re-measure when images settle', () => {
    const doc = [
      '---',
      'title: Demo',
      '---',
      '',
      '***',
      '',
      '| a | b |',
      '| - | - |',
      '| 1 | 2 |',
      '',
      '```ts',
      'const x = 1',
      '```',
      '',
      '![alt](https://example.com/a.png)',
      '',
      'tail',
    ].join('\n')
    const state = stateFor(doc, doc.length)
    const set = buildLiveDecorations(state, [{ from: 0, to: doc.length }], host)
    const rootClasses: string[] = []
    let measureCalls = 0
    const fakeView = { requestMeasure: () => { measureCalls += 1 } }
    const cursor = set.iter()
    while (cursor.value !== null) {
      if (cursor.value.spec?.block === true) {
        const widget = cursor.value.spec?.widget as { toDOM?: (view?: unknown) => HTMLElement } | undefined
        const dom = widget?.toDOM?.(fakeView)
        if (dom !== undefined) {
          rootClasses.push(dom.className)
          const img = dom.querySelector('img')
          if (img !== null) {
            img.dispatchEvent(new Event('load'))
            img.dispatchEvent(new Event('error'))
          }
        }
      }
      cursor.next()
    }
    expect(rootClasses).toContain('cm-live-meta')
    expect(rootClasses).toContain('cm-live-hr-wrap')
    expect(rootClasses).toContain('cm-live-table-wrap')
    expect(rootClasses).toContain('cm-live-codeblock-wrap')
    expect(rootClasses).toContain('cm-live-image-wrap')
    expect(measureCalls).toBe(2)
  })

  it('opens rendered external and local links on plain left-click without moving the cursor', () => {
    const doc = [
      'See [Example](https://example.com/docs) and https://example.com/bare',
      'Also [Guide](./guide.md) and [Bad](javascript:alert(1))',
      '',
      'cursor line',
    ].join('\n')
    const openedFiles: string[] = []
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc,
        selection: EditorSelection.cursor(doc.length),
        extensions: [
          markdown({ base: markdownLanguage }),
          markdownLiveExtensions({
            resolveImage: () => undefined,
            openFile: (dest: string) => { openedFiles.push(dest) },
          }),
        ],
      }),
    })
    try {
      const initialHead = view.state.selection.main.head
      const links = [...view.contentDOM.querySelectorAll<HTMLElement>('.cm-live-link[data-href]')]
      expect(links.map(el => el.getAttribute('data-href'))).toEqual([
        'https://example.com/docs',
        'https://example.com/bare',
        './guide.md',
      ])

      // Plain left-click on external markdown link opens it and keeps cursor off that line.
      const extEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
      links[0]!.dispatchEvent(extEvent)
      expect(extEvent.defaultPrevented).toBe(true)
      expect(openSpy).toHaveBeenCalledWith('https://example.com/docs', '_blank', 'noopener,noreferrer')
      expect(view.state.selection.main.head).toBe(initialHead)

      // Plain left-click on bare URL opens it.
      const bareEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
      links[1]!.dispatchEvent(bareEvent)
      expect(bareEvent.defaultPrevented).toBe(true)
      expect(openSpy).toHaveBeenCalledWith('https://example.com/bare', '_blank', 'noopener,noreferrer')

      // Plain left-click on local .md link calls host.openFile.
      const localEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
      links[2]!.dispatchEvent(localEvent)
      expect(localEvent.defaultPrevented).toBe(true)
      expect(openedFiles).toEqual(['./guide.md'])
      expect(view.state.selection.main.head).toBe(initialHead)

      // Alt+click falls through so the user can edit the link directly.
      const altEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, altKey: true })
      links[0]!.dispatchEvent(altEvent)
      expect(openSpy).toHaveBeenCalledTimes(2)
    } finally {
      view.destroy()
      parent.remove()
      openSpy.mockRestore()
    }
  })

  it('opens local links inside live tables on click without editing the table', () => {
    const doc = [
      'intro',
      '',
      '| Doc |',
      '| --- |',
      '| [Report](./report.html) |',
      '',
    ].join('\n')
    const openedFiles: string[] = []
    const state = stateFor(doc, 0)
    const set = buildLiveDecorations(state, [{ from: 0, to: doc.length }], {
      resolveImage: () => undefined,
      openFile: (dest: string) => { openedFiles.push(dest) },
    })
    let linkEl: HTMLAnchorElement | null = null
    let tableWidget: { ignoreEvent?: (event: Event) => boolean } | undefined
    const cursor = set.iter()
    while (cursor.value !== null) {
      const widget = cursor.value.spec?.widget as { toDOM?: () => HTMLElement; ignoreEvent?: (event: Event) => boolean } | undefined
      const dom = widget?.toDOM?.()
      const a = dom?.querySelector<HTMLAnchorElement>('table a.cm-live-link') ?? null
      if (a !== null) {
        linkEl = a
        tableWidget = widget
      }
      cursor.next()
    }
    expect(linkEl).not.toBeNull()
    expect(linkEl!.textContent).toBe('Report')
    const clickEvt = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
    Object.defineProperty(clickEvt, 'target', { value: linkEl })
    expect(tableWidget?.ignoreEvent?.(clickEvt)).toBe(true)
    linkEl!.click()
    expect(openedFiles).toEqual(['./report.html'])
  })

  it('parses and serializes resized HTML image tags', () => {
    expect(parseHtmlImageTag('<img src="./shot.png" alt="Demo" width="420" />')).toEqual({
      dest: './shot.png',
      alt: 'Demo',
      width: 420,
    })
    expect(parseHtmlImageTag('<img src=\'./a.png\' width="300px">')).toEqual({
      dest: './a.png',
      alt: '',
      width: 300,
    })
    expect(parseHtmlImageTag('<div>not an image</div>')).toBeNull()

    expect(serializeResizedImage('![[diagram-mxo1tmfk.drawio.svg]]', '/Users/me/MyNotes/images/diagram-mxo1tmfk.drawio.svg', 'diagram-mxo1tmfk.drawio.svg', 921))
      .toBe('![[diagram-mxo1tmfk.drawio.svg|921]]')
    expect(serializeResizedImage('![[diagram-mxo1tmfk.drawio.svg|400]]', '/Users/me/MyNotes/images/diagram-mxo1tmfk.drawio.svg', 'diagram-mxo1tmfk.drawio.svg', 921))
      .toBe('![[diagram-mxo1tmfk.drawio.svg|921]]')
    expect(serializeResizedImage('![[diagram-mxo1tmfk.drawio.svg|400x200]]', '/Users/me/MyNotes/images/diagram-mxo1tmfk.drawio.svg', 'diagram-mxo1tmfk.drawio.svg', 600))
      .toBe('![[diagram-mxo1tmfk.drawio.svg|600]]')
    expect(serializeResizedImage('![[diagram.svg|架构图]]', '/abs/diagram.svg', '架构图', 520))
      .toBe('![[diagram.svg|架构图|520]]')
    expect(serializeResizedImage('![[diagram.svg|架构图|300]]', '/abs/diagram.svg', '架构图', 520))
      .toBe('![[diagram.svg|架构图|520]]')

    expect(serializeResizedImage('![Demo](./shot.png)', './shot.png', 'Demo', 480))
      .toBe('![Demo|480](./shot.png)')
    expect(serializeResizedImage('![Demo|300](./shot.png)', './shot.png', 'Demo', 480))
      .toBe('![Demo|480](./shot.png)')
    expect(serializeResizedImage('![](./shot.png)', './shot.png', '', 20))
      .toBe('![48](./shot.png)')
    expect(serializeResizedImage('<img src="./shot.png" alt="Demo" width="300" height="200" />', './shot.png', 'Demo', 520))
      .toBe('<img src="./shot.png" alt="Demo" width="520" />')
  })

  it('resizes live images by dragging any of the four corner handles', () => {
    const doc = 'intro\n\n![shot](./shot.png)\n'
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc,
        selection: EditorSelection.cursor(0),
        extensions: [
          markdown({ base: markdownLanguage }),
          markdownLiveExtensions(host),
        ],
      }),
    })
    try {
      const handles = view.dom.querySelectorAll<HTMLElement>('.cm-live-image-handle')
      expect(Array.from(handles).map(el => el.dataset.corner)).toEqual(['nw', 'ne', 'sw', 'se'])

      const img = view.dom.querySelector<HTMLImageElement>('img.cm-live-image')!
      expect(img).not.toBeNull()
      vi.spyOn(img, 'getBoundingClientRect').mockReturnValue({
        width: 400,
        height: 240,
        top: 0,
        left: 0,
        right: 400,
        bottom: 240,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      })

      // Drag bottom-right (se) corner right by 80px -> 480px.
      const se = view.dom.querySelector<HTMLElement>('.cm-live-image-handle-se')!
      se.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: 400 }))
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 480 }))
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 480 }))

      expect(view.state.doc.toString()).toBe('intro\n\n![shot|480](./shot.png)\n')

      // Re-rendered markdown image keeps width style and remains resizable from top-left (nw) corner.
      const resizedImg = view.dom.querySelector<HTMLImageElement>('img.cm-live-image')!
      expect(resizedImg.style.width).toBe('480px')
      vi.spyOn(resizedImg, 'getBoundingClientRect').mockReturnValue({
        width: 480,
        height: 288,
        top: 0,
        left: 0,
        right: 480,
        bottom: 288,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      })

      // Drag top-left (nw) corner right by 100px -> shrinks by 100px to 380px.
      const nw = view.dom.querySelector<HTMLElement>('.cm-live-image-handle-nw')!
      nw.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: 100 }))
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 200 }))
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 200 }))

      expect(view.state.doc.toString()).toBe('intro\n\n![shot|380](./shot.png)\n')
    } finally {
      view.destroy()
      parent.remove()
    }
  })

  it('resizes Obsidian wiki-embed images using ![[name|width]] syntax', () => {
    const doc = 'intro\n\n![[diagram-mxo1tmfk.drawio.svg]]\n'
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    const wikiHost = {
      ...host,
      rewriteWiki: (source: string) => {
        const match = /^!\[\[([^|\]]+)(?:\|[^\]]+)?\]\]$/u.exec(source)
        return match ? `![${match[1]}](</Users/me/MyNotes/images/${match[1]}>)` : source
      },
    }
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc,
        selection: EditorSelection.cursor(0),
        extensions: [
          markdown({ base: markdownLanguage }),
          markdownLiveExtensions(wikiHost),
        ],
      }),
    })
    try {
      const img = view.dom.querySelector<HTMLImageElement>('img.cm-live-image')!
      expect(img).not.toBeNull()
      vi.spyOn(img, 'getBoundingClientRect').mockReturnValue({
        width: 800,
        height: 400,
        top: 0,
        left: 0,
        right: 800,
        bottom: 400,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      })

      const se = view.dom.querySelector<HTMLElement>('.cm-live-image-handle-se')!
      se.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: 800 }))
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 921 }))
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 921 }))

      expect(view.state.doc.toString()).toBe('intro\n\n![[diagram-mxo1tmfk.drawio.svg|921]]\n')

      const resizedImg = view.dom.querySelector<HTMLImageElement>('img.cm-live-image')!
      expect(resizedImg.style.width).toBe('921px')
    } finally {
      view.destroy()
      parent.remove()
    }
  })
})
