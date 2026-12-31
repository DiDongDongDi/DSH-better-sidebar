/**
 * Tab / Shift-Tab on markdown list items. The contract is the source text and
 * the caret: a numbered item indents by its marker width (so CommonMark nests
 * it), the number follows the level it joins, and the caret stays on the same
 * character. Paragraphs, fences and frontmatter do not consume Tab.
 */
import { EditorState, Prec } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { describe, expect, it } from 'vitest'
import { continueMarkdownListOnEnter, markdownListEnter, markdownListIndent, markdownTabSpaces, orderedListMarkerForDepth } from '../src/client/markdown-list.ts'

function pressEnter(doc: string, cursor: number) {
  const state = EditorState.create({ doc, selection: { anchor: cursor } })
  const spec = markdownListEnter(state)
  if (spec === null) return null
  if (spec.changes === undefined) {
    return { doc: state.doc.toString(), cursor, handled: true as const }
  }
  const next = state.update(spec).state
  return { doc: next.doc.toString(), cursor: next.selection.main.head, handled: true as const }
}

function press(doc: string, cursor: number, direction: 1 | -1 = 1) {
  const state = EditorState.create({ doc, selection: { anchor: cursor } })
  const spec = markdownListIndent(state, direction)
  if (spec === null) return null
  if (spec.changes === undefined) {
    return { doc: state.doc.toString(), cursor, handled: true as const }
  }
  const next = state.update(spec).state
  return { doc: next.doc.toString(), cursor: next.selection.main.head, handled: true as const }
}

function at(doc: string, needle: string, offset = needle.length): number {
  const index = doc.indexOf(needle)
  if (index < 0) throw new Error(`missing ${JSON.stringify(needle)}`)
  return index + offset
}

describe('markdown list indent', () => {
  it('nests a numbered item under the previous one and restarts at 1', () => {
    const doc = '1. 告警分发优化\n2. 故障处理一站式平台\n3. '
    const cursor = doc.length
    const next = press(doc, cursor)
    expect(next).toEqual({
      doc: '1. 告警分发优化\n2. 故障处理一站式平台\n    1. ',
      cursor: '1. 告警分发优化\n2. 故障处理一站式平台\n    1. '.length,
      handled: true,
    })
  })

  it('keeps the caret on the same character inside the item text', () => {
    const doc = '1. 告警分发优化\n2. 故障处理一站式平台\n'
    const cursor = at(doc, '2. ')
    const next = press(doc, cursor)
    expect(next?.doc).toBe('1. 告警分发优化\n    1. 故障处理一站式平台\n')
    expect(next?.doc[next.cursor]).toBe('故')
  })

  it('closes the gap left in a contiguous numbered run', () => {
    const doc = '1. a\n2. b\n3. c\n4. d\n'
    const next = press(doc, at(doc, '3. c'))
    expect(next?.doc).toBe('1. a\n2. b\n    1. c\n3. d\n')
  })

  it('continues the number of an existing nested item', () => {
    const doc = '1. a\n    1. existing\n2. b\n'
    const next = press(doc, at(doc, '2. b'))
    expect(next?.doc).toBe('1. a\n    1. existing\n    2. b\n')
  })

  it('indents children with the parent', () => {
    const doc = '1. a\n2. b\n    - child\n3. c\n'
    const next = press(doc, at(doc, '2. b'))
    expect(next?.doc).toBe('1. a\n    1. b\n        - child\n2. c\n')
  })

  it('uses four columns once the marker itself is four wide', () => {
    const doc = '10. a\n11. b\n'
    const next = press(doc, at(doc, '11. b'))
    expect(next?.doc).toBe('10. a\n    1. b\n')
  })

  it('indents a bullet and a task by four spaces', () => {
    expect(press('- a\n- b\n', at('- a\n- b\n', '- b'))?.doc).toBe('- a\n    - b\n')
    expect(press('- [ ] a\n- [x] b\n', at('- [ ] a\n- [x] b\n', '- [x] b'))?.doc).toBe(
      '- [ ] a\n    - [x] b\n',
    )
  })

  it('indents every selected bullet item by four spaces', () => {
    const doc = '- a\n- b\n- c\n'
    const state = EditorState.create({
      doc,
      selection: { anchor: at(doc, '- b'), head: at(doc, '- c') },
    })
    const spec = markdownListIndent(state, 1)
    expect(spec).not.toBeNull()
    expect(state.update(spec!).state.doc.toString()).toBe('- a\n    - b\n    - c\n')
  })

  it('outdents one level and takes the next number there', () => {
    const doc = '1. a\n   1. b\n2. c\n'
    const next = press(doc, at(doc, '   1. b'), -1)
    expect(next?.doc).toBe('1. a\n2. b\n3. c\n')
  })

  it('round-trips Tab and Shift-Tab on the last item', () => {
    const doc = '1. a\n2. b\n3. c\n'
    const indented = press(doc, at(doc, '3. c'))
    expect(indented?.doc).toBe('1. a\n2. b\n    1. c\n')
    const back = press(indented!.doc, at(indented!.doc, '    1. c'), -1)
    expect(back?.doc).toBe(doc)
  })

  it('indents every selected item once', () => {
    const doc = '1. a\n2. b\n3. c\n'
    const state = EditorState.create({
      doc,
      selection: { anchor: at(doc, '2. b'), head: at(doc, '3. c') },
    })
    const spec = markdownListIndent(state, 1)
    expect(spec).not.toBeNull()
    expect(state.update(spec!).state.doc.toString()).toBe('1. a\n    1. b\n    2. c\n')
  })

  it('does not consume Tab on a paragraph, in a fence, in frontmatter, or on indented code', () => {
    expect(press('hello\n', 0)).toBeNull()
    const fenced = '```\n1. a\n```\n'
    expect(press(fenced, at(fenced, '1. a'))).toBeNull()
    const fm = '---\n1. meta\n---\n1. real\n'
    expect(press(fm, at(fm, '1. meta'))).toBeNull()
    expect(press(fm, at(fm, '1. real'))?.doc).toBe('---\n1. meta\n---\n    1. real\n')
    expect(press('    1. code\n', 4)).toBeNull()
  })

  it('consumes Shift-Tab on a top-level item without changing it', () => {
    const doc = '1. real\n'
    expect(press(doc, 0, -1)).toEqual({ doc, cursor: 0, handled: true })
  })

  it('pads children when a renumbered marker grows a digit', () => {
    const doc = '1. a\n    9. existing\n2. b\n    - kid\n'
    const next = press(doc, at(doc, '2. b'))
    expect(next?.doc).toBe('1. a\n    9. existing\n    10. b\n         - kid\n')
  })
  it('leaves an intentional number gap alone', () => {
    const doc = '1. a\n2. b\n10. c\n'
    const next = press(doc, at(doc, '2. b'))
    expect(next?.doc).toBe('1. a\n    1. b\n10. c\n')
  })

  it('outdents a bullet under its parent by one content column', () => {
    const doc = '- a\n  - b\n    - c\n'
    const next = press(doc, at(doc, '    - c'), -1)
    expect(next?.doc).toBe('- a\n  - b\n  - c\n')
  })

  it('normalizes roman and alphabetic items to standard numeric markers on Tab / Shift-Tab, and outdents plain indented lines', () => {
    const romanDoc = '3. 故障处理慢：\n   i. 故障处理的工具没有集中到一起\n'
    expect(press(romanDoc, at(romanDoc, '   i. '), -1)?.doc).toBe('3. 故障处理慢：\n4. 故障处理的工具没有集中到一起\n')

    const alphaDoc = '2. 知识\n   a. 故障处理的知识没有沉淀下来\n'
    expect(press(alphaDoc, at(alphaDoc, '   a. '), -1)?.doc).toBe('2. 知识\n3. 故障处理的知识没有沉淀下来\n')
    expect(press(alphaDoc, at(alphaDoc, '   a. '), 1)?.doc).toBe('2. 知识\n       1. 故障处理的知识没有沉淀下来\n')

    const plainDoc = '    indented text\n'
    expect(press(plainDoc, at(plainDoc, '    indented'), -1)?.doc).toBe('indented text\n')
    expect(press('plain text\n', 0, -1)).toBeNull()
  })
})

describe('markdown list enter', () => {
  it('continues nested roman and alphabetic lists with matching indent and next marker', () => {
    const romanDoc = '3. 故障处理慢：\n   i. 故障处理的工具没有集中到一起'
    const nextRoman = pressEnter(romanDoc, romanDoc.length)
    expect(nextRoman?.doc).toBe('3. 故障处理慢：\n   i. 故障处理的工具没有集中到一起\n   ii. ')

    const alphaDoc = '2. 知识：\n   a. 故障处理的知识没有沉淀下来'
    const nextAlpha = pressEnter(alphaDoc, alphaDoc.length)
    expect(nextAlpha?.doc).toBe('2. 知识：\n   a. 故障处理的知识没有沉淀下来\n   b. ')
  })

  it('disambiguates i. as alphabetic when following h.', () => {
    const doc = '1. root\n   h. item h\n   i. item i'
    const next = pressEnter(doc, doc.length)
    expect(next?.doc).toBe('1. root\n   h. item h\n   i. item i\n   j. ')
  })

  it('continues multi-level numeric, bullet, and task lists', () => {
    const numeric = '1. a\n   1. b\n      1. c'
    expect(pressEnter(numeric, numeric.length)?.doc).toBe('1. a\n   1. b\n      1. c\n      2. ')

    const task = '1. a\n   - [x] done'
    expect(pressEnter(task, task.length)?.doc).toBe('1. a\n   - [x] done\n   - [ ] ')
  })

  it('outdents an empty nested list item on Enter and exits at top level', () => {
    const nestedEmpty = '1. a\n   2. '
    const outdented = pressEnter(nestedEmpty, nestedEmpty.length)
    expect(outdented?.doc).toBe('1. a\n2. ')

    const exited = pressEnter(outdented!.doc, outdented!.cursor)
    expect(exited?.doc).toBe('1. a\n')
  })

  it('does not intercept Enter in fenced code or plain paragraphs', () => {
    expect(pressEnter('plain text', 10)).toBeNull()
    const fenced = '```\n   i. code\n```'
    expect(pressEnter(fenced, at(fenced, '   i. code'))).toBeNull()
  })

  it('beats @codemirror/lang-markdown Prec.high Enter handler when registered with Prec.highest', () => {
    const doc = '3. 故障处理慢：\n   a. 故障处理的工具没有集中到一起'
    const state = EditorState.create({
      doc,
      selection: { anchor: doc.length },
      extensions: [
        markdown({ base: markdownLanguage }),
        Prec.highest(keymap.of([{ key: 'Enter', run: continueMarkdownListOnEnter }])),
      ],
    })
    const facets = state.facet(keymap)
    const enterHandlers = facets.flat().filter(binding => binding.key === 'Enter')
    expect(enterHandlers[0]?.run).toBe(continueMarkdownListOnEnter)
  })
})

describe('markdown tab spaces', () => {
  it('inserts four spaces instead of a literal tab on non-list lines', () => {
    const state = EditorState.create({ doc: 'hello', selection: { anchor: 0 } })
    const spec = markdownTabSpaces(state)
    expect(spec).not.toBeNull()
    const next = state.update(spec!).state
    expect(next.doc.toString()).toBe('    hello')
    expect(next.doc.toString().includes('\t')).toBe(false)
    expect(next.selection.main.head).toBe(4)
  })

  it('indents every selected line with four spaces for multi-line selections', () => {
    const state = EditorState.create({ doc: 'line1\nline2', selection: { anchor: 0, head: 11 } })
    const spec = markdownTabSpaces(state)
    expect(spec).not.toBeNull()
    const next = state.update(spec!).state
    expect(next.doc.toString()).toBe('    line1\n    line2')
  })
})

describe('ordered list display markers', () => {
  it('cycles decimal, lower-alpha, and lower-roman by depth', () => {
    expect(orderedListMarkerForDepth(2, 1)).toBe('2.')
    expect(orderedListMarkerForDepth(2, 2)).toBe('b.')
    expect(orderedListMarkerForDepth(3, 3)).toBe('iii.')
    expect(orderedListMarkerForDepth(2, 4)).toBe('2.')
    expect(orderedListMarkerForDepth(2, 5)).toBe('b.')
    expect(orderedListMarkerForDepth(2, 6)).toBe('ii.')
    expect(orderedListMarkerForDepth(27, 2)).toBe('aa.')
    expect(orderedListMarkerForDepth(4, 3, ')')).toBe('iv)')
  })
})
