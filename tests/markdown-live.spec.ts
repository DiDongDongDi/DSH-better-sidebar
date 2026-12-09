/**
 * Live preview decorations: the cursor line stays source, every other line
 * hides markdown syntax and (for blocks) swaps in a widget.
 */
// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { EditorSelection, EditorState } from '@codemirror/state'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { buildLiveDecorations } from '../src/client/markdown-live.ts'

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
        if (node instanceof HTMLImageElement) pieces.push(`[img:${node.getAttribute('src')}]`)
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

  it('hides a closed frontmatter block until the cursor enters it', () => {
    const doc = '---\ntitle: Note\n---\n\n# After\n'
    const away = rendered(doc, doc.length)
    expect(away.text).not.toContain('title:')
    expect(away.text).toContain('After')
    const inside = rendered(doc, 4)
    expect(inside.text).toContain('title: Note')
  })
})
