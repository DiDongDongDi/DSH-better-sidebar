import { describe, expect, it } from 'vitest'
import { EditorSelection, EditorState } from '@codemirror/state'
import { buildToggleBoldTransaction } from '../src/client/markdown-bold.ts'

function applyToggle(doc: string, anchor: number, head: number = anchor): { doc: string; from: number; to: number } {
  const state = EditorState.create({
    doc,
    selection: EditorSelection.single(anchor, head),
  })
  const spec = buildToggleBoldTransaction(state)
  expect(spec).not.toBeNull()
  const next = state.update(spec!).state
  return {
    doc: next.doc.toString(),
    from: next.selection.main.from,
    to: next.selection.main.to,
  }
}

describe('toggleMarkdownBold', () => {
  it('wraps selected text with ** and keeps inner text selected', () => {
    const res = applyToggle('hello world', 0, 5)
    expect(res).toEqual({ doc: '**hello** world', from: 2, to: 7 })
  })

  it('unwraps when ** sits immediately outside the selection', () => {
    const res = applyToggle('**hello** world', 2, 7)
    expect(res).toEqual({ doc: 'hello world', from: 0, to: 5 })
  })

  it('unwraps when ** is included in the selection', () => {
    const res = applyToggle('**hello** world', 0, 9)
    expect(res).toEqual({ doc: 'hello world', from: 0, to: 5 })
  })

  it('keeps leading and trailing spaces outside ** when wrapping', () => {
    const res = applyToggle('hello world ', 5, 12)
    expect(res).toEqual({ doc: 'hello **world** ', from: 8, to: 13 })
  })

  it('inserts **** and places cursor in the middle when selection is empty', () => {
    const res = applyToggle('hello ', 6)
    expect(res).toEqual({ doc: 'hello ****', from: 8, to: 8 })
  })

  it('removes empty **** when cursor is between the markers', () => {
    const res = applyToggle('hello ****', 8)
    expect(res).toEqual({ doc: 'hello ', from: 6, to: 6 })
  })

  it('returns null when editor state is read-only', () => {
    const state = EditorState.create({
      doc: 'hello',
      selection: EditorSelection.single(0, 5),
      extensions: [EditorState.readOnly.of(true)],
    })
    expect(buildToggleBoldTransaction(state)).toBeNull()
  })
})
