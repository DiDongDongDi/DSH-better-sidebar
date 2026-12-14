import { describe, expect, it } from 'vitest'
import { EditorSelection, EditorState } from '@codemirror/state'
import {
  buildApplyBlockquoteTransaction,
  buildApplyLinkTransaction,
  buildExitEmptyBlockquoteTransaction,
  buildToggleBlockquoteTransaction,
  buildToggleBulletListTransaction,
  buildToggleHeadingTransaction,
  buildToggleInlineMarkerTransaction,
  buildToggleOrderedListTransaction,
} from '../src/client/markdown-format.ts'

function runTx(
  doc: string,
  from: number,
  to: number,
  build: (state: EditorState) => ReturnType<typeof buildApplyBlockquoteTransaction>,
): { doc: string; from: number; to: number } {
  const state = EditorState.create({
    doc,
    selection: EditorSelection.range(from, to),
  })
  const spec = build(state)
  expect(spec).not.toBeNull()
  const next = state.update(spec!).state
  return {
    doc: next.doc.toString(),
    from: next.selection.main.from,
    to: next.selection.main.to,
  }
}

describe('markdown-format', () => {
  it('applies blockquote prefix to selected lines when typing >', () => {
    const doc = 'line one\nline two\nline three'
    const res = runTx(doc, 0, 'line one\nline two'.length, buildApplyBlockquoteTransaction)
    expect(res.doc).toBe('> line one\n> line two\nline three')
    expect(res.doc.slice(res.from, res.to)).toBe('> line one\n> line two')
  })

  it('does not quote trailing line when selection ends at column 0', () => {
    const doc = 'first\nsecond'
    const res = runTx(doc, 0, 'first\n'.length, buildApplyBlockquoteTransaction)
    expect(res.doc).toBe('> first\nsecond')
  })

  it('toggles blockquote on and off', () => {
    const quoted = runTx('hello\nworld', 0, 11, buildToggleBlockquoteTransaction)
    expect(quoted.doc).toBe('> hello\n> world')

    const unquoted = runTx(quoted.doc, quoted.from, quoted.to, buildToggleBlockquoteTransaction)
    expect(unquoted.doc).toBe('hello\nworld')
  })

  it('toggles italic without corrupting bold markers', () => {
    const italic = runTx('hello', 0, 5, s => buildToggleInlineMarkerTransaction(s, '*', true))
    expect(italic.doc).toBe('*hello*')

    const back = runTx(italic.doc, italic.from, italic.to, s => buildToggleInlineMarkerTransaction(s, '*', true))
    expect(back.doc).toBe('hello')

    // Wrapping bold text in italic should add a third star, not unwrap bold.
    const boldItalic = runTx('**hello**', 2, 7, s => buildToggleInlineMarkerTransaction(s, '*', true))
    expect(boldItalic.doc).toBe('***hello***')
  })

  it('toggles strikethrough and inline code', () => {
    const strike = runTx('hello', 0, 5, s => buildToggleInlineMarkerTransaction(s, '~~'))
    expect(strike.doc).toBe('~~hello~~')
    const unstrike = runTx(strike.doc, strike.from, strike.to, s => buildToggleInlineMarkerTransaction(s, '~~'))
    expect(unstrike.doc).toBe('hello')

    const code = runTx('foo()', 0, 5, s => buildToggleInlineMarkerTransaction(s, '`'))
    expect(code.doc).toBe('`foo()`')
  })

  it('toggles bullet list, ordered list, and heading', () => {
    const bullet = runTx('a\nb', 0, 3, buildToggleBulletListTransaction)
    expect(bullet.doc).toBe('- a\n- b')
    const unbullet = runTx(bullet.doc, bullet.from, bullet.to, buildToggleBulletListTransaction)
    expect(unbullet.doc).toBe('a\nb')

    const ordered = runTx('a\nb', 0, 3, buildToggleOrderedListTransaction)
    expect(ordered.doc).toBe('1. a\n2. b')
    const unordered = runTx(ordered.doc, ordered.from, ordered.to, buildToggleOrderedListTransaction)
    expect(unordered.doc).toBe('a\nb')

    const heading = runTx('Title', 0, 5, s => buildToggleHeadingTransaction(s, 2))
    expect(heading.doc).toBe('## Title')
    const unheading = runTx(heading.doc, heading.from, heading.to, s => buildToggleHeadingTransaction(s, 2))
    expect(unheading.doc).toBe('Title')
  })

  it('formats markdown link and selects url placeholder', () => {
    const link = runTx('click me', 0, 8, buildApplyLinkTransaction)
    expect(link.doc).toBe('[click me](url)')
    expect(link.doc.slice(link.from, link.to)).toBe('url')

    const urlLink = runTx('https://example.com', 0, 19, buildApplyLinkTransaction)
    expect(urlLink.doc).toBe('[](https://example.com)')
    expect(urlLink.from).toBe(1)
    expect(urlLink.to).toBe(1)
  })

  it('exits an empty blockquote line on Enter instead of continuing it', () => {
    const bare = runTx('> quote\n>', 9, 9, buildExitEmptyBlockquoteTransaction)
    expect(bare.doc).toBe('> quote\n')
    expect(bare.from).toBe(8)
    expect(bare.to).toBe(8)

    const withSpace = runTx('> quote\n> ', 10, 10, buildExitEmptyBlockquoteTransaction)
    expect(withSpace.doc).toBe('> quote\n')
    expect(withSpace.from).toBe(8)

    const nested = runTx('> > quote\n> > ', 14, 14, buildExitEmptyBlockquoteTransaction)
    expect(nested.doc).toBe('> > quote\n> ')
    expect(nested.from).toBe(12)

    const nonEmpty = EditorState.create({
      doc: '> quote',
      selection: EditorSelection.cursor(7),
    })
    expect(buildExitEmptyBlockquoteTransaction(nonEmpty)).toBeNull()
  })
})
