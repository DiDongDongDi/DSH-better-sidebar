import { markdown as markdownLanguage } from '@codemirror/lang-markdown'
import { EditorState } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { buildMarkdownArrowTransaction } from '../../src/client/editor/markdown-arrow.ts'

function createMarkdownState(doc: string, readOnly = false): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      markdownLanguage(),
      ...(readOnly ? [EditorState.readOnly.of(true)] : []),
    ],
  })
}

function applySpaceAtEnd(doc: string, readOnly = false): string | null {
  const state = createMarkdownState(doc, readOnly)
  const pos = doc.length
  const spec = buildMarkdownArrowTransaction(state, pos, pos, ' ')
  if (spec === null)
    return null
  return state.update(spec).state.doc.toString()
}

describe('buildMarkdownArrowTransaction', () => {
  it('replaces `->` + space with `→ ` in normal text', () => {
    expect(applySpaceAtEnd('数据采集 ->')).toBe('数据采集 → ')
  })

  it('replaces `->` + space at the start of the document', () => {
    expect(applySpaceAtEnd('->')).toBe('→ ')
  })

  it('places the cursor immediately after the inserted `→ `', () => {
    const doc = 'A ->'
    const state = createMarkdownState(doc)
    const spec = buildMarkdownArrowTransaction(state, doc.length, doc.length, ' ')
    expect(spec).not.toBeNull()
    const next = state.update(spec!).state
    expect(next.doc.toString()).toBe('A → ')
    expect(next.selection.main.head).toBe(doc.length)
  })

  it('does not replace `-->` + space', () => {
    expect(applySpaceAtEnd('foo -->')).toBeNull()
  })

  it('does not replace inside inline code', () => {
    const doc = 'use `a ->` here'
    const state = createMarkdownState(doc)
    const pos = doc.indexOf('` here')
    expect(buildMarkdownArrowTransaction(state, pos, pos, ' ')).toBeNull()
  })

  it('does not replace inside a fenced code block', () => {
    const doc = '```ts\nconst fn = a ->\n```'
    const state = createMarkdownState(doc)
    const pos = doc.indexOf('\n```')
    expect(buildMarkdownArrowTransaction(state, pos, pos, ' ')).toBeNull()
  })

  it('ignores non-space input, non-empty selection, and readOnly state', () => {
    const state = createMarkdownState('A ->')
    expect(buildMarkdownArrowTransaction(state, 4, 4, 'x')).toBeNull()
    expect(buildMarkdownArrowTransaction(state, 2, 4, ' ')).toBeNull()
    expect(applySpaceAtEnd('A ->', true)).toBeNull()
  })
})
