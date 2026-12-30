import { EditorSelection, EditorState } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import {
  buildInsertMarkdownTableTransaction,
  buildTableActionTransaction,
  buildTableEnterTransaction,
  buildTableLineBreakTransaction,
  buildTableTabTransaction,
  findMarkdownTableAtPos,
  getTableMenuCapabilities,
  splitTableRow,
} from '../src/client/markdown-table.ts'

function stateWithCursor(doc: string, cursor: number): EditorState {
  return EditorState.create({
    doc,
    selection: EditorSelection.cursor(cursor),
  })
}

function applySpec(state: EditorState, spec: ReturnType<typeof buildTableTabTransaction>): EditorState {
  expect(spec).not.toBeNull()
  return state.update(spec!).state
}

describe('markdown-table parsing', () => {
  it('splits cells while respecting escaped pipes and inline code spans', () => {
    expect(splitTableRow('| a \\| b | `c | d` | e |')).toEqual(['a \\| b', '`c | d`', 'e'])
  })

  it('ignores pipe tables inside fenced code blocks and frontmatter', () => {
    const doc = [
      '---',
      '| a | b |',
      '| --- | --- |',
      '---',
      '',
      '```md',
      '| x | y |',
      '| --- | --- |',
      '| 1 | 2 |',
      '```',
    ].join('\n')
    const state = EditorState.create({ doc })
    expect(findMarkdownTableAtPos(state.doc, doc.indexOf('| a |'))).toBeNull()
    expect(findMarkdownTableAtPos(state.doc, doc.indexOf('| 1 |'))).toBeNull()
  })
})

describe('markdown-table quick insertion', () => {
  it('inserts a normalized table of requested size and focuses the first header cell', () => {
    const state = stateWithCursor('Hello', 5)
    const spec = buildInsertMarkdownTableTransaction(state, 3, 3)
    const next = applySpec(state, spec)
    expect(next.doc.toString()).toBe([
      'Hello',
      '',
      '|  |  |  |',
      '| --- | --- | --- |',
      '|  |  |  |',
      '|  |  |  |',
    ].join('\n'))
    const line3 = next.doc.line(3)
    expect(next.selection.main.head).toBe(line3.from + 2)
  })
})

describe('markdown-table smart keyboard operations', () => {
  it('moves to next cell on Tab and appends a new row at the last cell', () => {
    const doc = [
      '| Name | Score |',
      '| --- | --- |',
      '| Alice | 10 |',
    ].join('\n')
    let state = stateWithCursor(doc, doc.indexOf('Name'))

    // Name -> Score
    state = applySpec(state, buildTableTabTransaction(state, 1))
    expect(state.sliceDoc(state.selection.main.from, state.selection.main.to)).toBe('Score')

    // Score -> Alice (skips delimiter row)
    state = applySpec(state, buildTableTabTransaction(state, 1))
    expect(state.sliceDoc(state.selection.main.from, state.selection.main.to)).toBe('Alice')

    // Alice -> 10
    state = applySpec(state, buildTableTabTransaction(state, 1))
    expect(state.sliceDoc(state.selection.main.from, state.selection.main.to)).toBe('10')

    // 10 (last cell) -> appends new empty row and focuses col 0
    state = applySpec(state, buildTableTabTransaction(state, 1))
    expect(state.doc.toString()).toBe([
      '| Name | Score |',
      '| --- | --- |',
      '| Alice | 10 |',
      '|  |  |',
    ].join('\n'))
    expect(state.doc.lineAt(state.selection.main.head).number).toBe(4)
  })

  it('moves backward on Shift-Tab and skips the delimiter row', () => {
    const doc = [
      '| Name | Score |',
      '| --- | --- |',
      '| Alice | 10 |',
    ].join('\n')
    let state = stateWithCursor(doc, doc.indexOf('Alice'))
    state = applySpec(state, buildTableTabTransaction(state, -1))
    expect(state.sliceDoc(state.selection.main.from, state.selection.main.to)).toBe('Score')
  })

  it('inserts a row below on Enter, and exits the table when Enter is pressed on an empty trailing row', () => {
    const doc = [
      '| Name | Score |',
      '| --- | --- |',
      '| Alice | 10 |',
    ].join('\n')
    let state = stateWithCursor(doc, doc.indexOf('Alice'))

    // Enter on non-empty row -> adds empty row below
    state = applySpec(state, buildTableEnterTransaction(state))
    expect(state.doc.toString()).toBe([
      '| Name | Score |',
      '| --- | --- |',
      '| Alice | 10 |',
      '|  |  |',
    ].join('\n'))

    // Enter again on that empty trailing row -> removes it and exits table
    state = applySpec(state, buildTableEnterTransaction(state))
    expect(state.doc.toString()).toBe([
      '| Name | Score |',
      '| --- | --- |',
      '| Alice | 10 |',
      '',
      '',
    ].join('\n'))
    expect(state.selection.main.head).toBe(state.doc.length)
  })

  it('inserts <br> on Shift-Enter inside a table cell', () => {
    const doc = [
      '| A | B |',
      '| --- | --- |',
      '| foo | bar |',
    ].join('\n')
    const state = stateWithCursor(doc, doc.indexOf('foo') + 3)
    const next = applySpec(state, buildTableLineBreakTransaction(state))
    expect(next.doc.line(3).text).toBe('| foo<br> | bar |')
  })
})

describe('markdown-table context menu actions', () => {
  const sample = [
    '| Item | Qty | Note |',
    '| --- | ---: | --- |',
    '| Banana | 12 | yellow |',
    '| Apple | 3 | red |',
  ].join('\n')

  it('reports accurate capabilities for header vs body cells', () => {
    const state = EditorState.create({ doc: sample })
    const headerCap = getTableMenuCapabilities(state, { pos: 2, rowIndex: 0, colIndex: 0 })
    expect(headerCap).not.toBeNull()
    expect(headerCap!.canInsertRowAbove).toBe(false)
    expect(headerCap!.canDeleteRow).toBe(false)
    expect(headerCap!.canMoveColLeft).toBe(false)
    expect(headerCap!.canMoveColRight).toBe(true)

    const bodyCap = getTableMenuCapabilities(state, { pos: 2, rowIndex: 1, colIndex: 1 })
    expect(bodyCap!.alignment).toBe('right')
    expect(bodyCap!.canInsertRowAbove).toBe(true)
    expect(bodyCap!.canMoveRowUp).toBe(false)
    expect(bodyCap!.canMoveRowDown).toBe(true)
    expect(bodyCap!.canDeleteRow).toBe(true)
    expect(bodyCap!.canSort).toBe(true)
  })

  it('supports row insert, duplicate, move, and delete', () => {
    let state = EditorState.create({ doc: sample })
    state = applySpec(state, buildTableActionTransaction(state, 'moveRowDown', { pos: 2, rowIndex: 1, colIndex: 0 }))
    expect(state.doc.line(3).text).toBe('| Apple | 3 | red |')
    expect(state.doc.line(4).text).toBe('| Banana | 12 | yellow |')

    state = applySpec(state, buildTableActionTransaction(state, 'duplicateRow', { pos: 2, rowIndex: 1, colIndex: 0 }))
    expect(state.doc.lines).toBe(5)
    expect(state.doc.line(4).text).toBe('| Apple | 3 | red |')

    state = applySpec(state, buildTableActionTransaction(state, 'deleteRow', { pos: 2, rowIndex: 2, colIndex: 0 }))
    expect(state.doc.lines).toBe(4)
  })

  it('supports column insert, move, align toggle, sort, and delete', () => {
    let state = EditorState.create({ doc: sample })

    // Numeric sort ascending on Qty (col 1): 3 before 12
    state = applySpec(state, buildTableActionTransaction(state, 'sortAsc', { pos: 2, rowIndex: 1, colIndex: 1 }))
    expect(state.doc.line(3).text).toBe('| Apple | 3 | red |')
    expect(state.doc.line(4).text).toBe('| Banana | 12 | yellow |')

    // Toggle right alignment off on col 1
    state = applySpec(state, buildTableActionTransaction(state, 'alignRight', { pos: 2, rowIndex: 0, colIndex: 1 }))
    expect(state.doc.line(2).text).toBe('| --- | --- | --- |')

    // Set center alignment on col 0
    state = applySpec(state, buildTableActionTransaction(state, 'alignCenter', { pos: 2, rowIndex: 0, colIndex: 0 }))
    expect(state.doc.line(2).text).toBe('| :---: | --- | --- |')

    // Move col 0 right
    state = applySpec(state, buildTableActionTransaction(state, 'moveColRight', { pos: 2, rowIndex: 0, colIndex: 0 }))
    expect(state.doc.line(1).text).toBe('| Qty | Item | Note |')
    expect(state.doc.line(2).text).toBe('| --- | :---: | --- |')

    // Delete col 2 (Note)
    state = applySpec(state, buildTableActionTransaction(state, 'deleteCol', { pos: 2, rowIndex: 0, colIndex: 2 }))
    expect(state.doc.line(1).text).toBe('| Qty | Item |')

    // Delete entire table
    state = applySpec(state, buildTableActionTransaction(state, 'deleteTable', { pos: 2, rowIndex: 0, colIndex: 0 }))
    expect(state.doc.toString()).toBe('')
  })
})
