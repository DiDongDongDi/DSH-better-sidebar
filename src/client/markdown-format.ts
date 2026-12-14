/**
 * Markdown quick formatting commands and selection auto-wrap extension for
 * CodeMirror 6.
 *
 * - Typing `>` with a non-empty selection turns the selected lines into a
 *   blockquote (`> ` prefix per line).
 * - Typing `*`, `_`, `~`, or `` ` `` with a non-empty selection wraps the
 *   selection in that Markdown delimiter (multiline `` ` `` wraps in a fenced
 *   code block).
 * - Keyboard shortcuts and context-menu actions toggle bold, italic,
 *   strikethrough, inline code, blockquote, lists, headings, and links.
 */
import { EditorSelection, type EditorState, type Extension, type TransactionSpec } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { buildToggleBoldTransaction } from './markdown-bold.ts'

export type MarkdownFormatAction =
  | 'bold'
  | 'italic'
  | 'strikethrough'
  | 'code'
  | 'blockquote'
  | 'bulletList'
  | 'orderedList'
  | 'heading'
  | 'link'

/** Return the 1-based inclusive line range covered by `[from, to]`. */
function selectedLineRange(doc: EditorView['state']['doc'], from: number, to: number): { startLine: number; endLine: number } {
  const startLine = doc.lineAt(from).number
  let endLine = doc.lineAt(to).number
  // If the selection ends right at column 0 of a subsequent line, don't
  // include that trailing untouched line.
  if (endLine > startLine && doc.line(endLine).from === to) {
    endLine -= 1
  }
  return { startLine, endLine }
}

/**
 * Toggle a symmetric inline Markdown marker (`*`, `~~`, `` ` ``, etc.).
 * When `avoidDouble` is true (used for single `*`), a surrounding `**...**`
 * pair is not treated as an italic marker unless there are 3+ stars.
 */
export function buildToggleInlineMarkerTransaction(
  state: EditorView['state'],
  marker: string,
  avoidDouble = false,
): TransactionSpec | null {
  if (state.readOnly) return null

  const doc = state.doc
  const docLen = doc.length
  const mLen = marker.length

  const hasExactOutside = (from: number, to: number): boolean => {
    const before = from >= mLen ? doc.sliceString(from - mLen, from) : ''
    const after = to + mLen <= docLen ? doc.sliceString(to, to + mLen) : ''
    if (before !== marker || after !== marker) return false
    if (!avoidDouble) return true
    const ch = marker[0]
    const prevCh = from - mLen - 1 >= 0 ? doc.sliceString(from - mLen - 1, from - mLen) : ''
    const nextCh = to + mLen < docLen ? doc.sliceString(to + mLen, to + mLen + 1) : ''
    // `**text**` has 2 stars (bold), not italic; `***text***` has 3 stars (bold+italic).
    if (prevCh === ch && nextCh === ch) {
      const prev2 = from - mLen - 2 >= 0 ? doc.sliceString(from - mLen - 2, from - mLen - 1) : ''
      const next2 = to + mLen + 1 < docLen ? doc.sliceString(to + mLen + 1, to + mLen + 2) : ''
      return prev2 === ch && next2 === ch
    }
    return true
  }

  return state.changeByRange((range) => {
    const { from, to } = range

    // Collapsed cursor
    if (from === to) {
      if (hasExactOutside(from, to)) {
        return {
          changes: { from: from - mLen, to: to + mLen, insert: '' },
          range: EditorSelection.cursor(from - mLen),
        }
      }
      return {
        changes: { from, to, insert: `${marker}${marker}` },
        range: EditorSelection.cursor(from + mLen),
      }
    }

    const selected = doc.sliceString(from, to)

    // Case 1: markers sit immediately outside the selection
    if (hasExactOutside(from, to)) {
      return {
        changes: [
          { from: from - mLen, to: from, insert: '' },
          { from: to, to: to + mLen, insert: '' },
        ],
        range: EditorSelection.range(from - mLen, to - mLen),
      }
    }

    // Case 2: markers are included inside the selection
    if (selected.length >= mLen * 2 && selected.startsWith(marker) && selected.endsWith(marker)) {
      const isDouble = avoidDouble && selected.startsWith(marker + marker) && selected.endsWith(marker + marker)
        && !(selected.startsWith(marker + marker + marker) && selected.endsWith(marker + marker + marker))
      if (!isDouble) {
        const inner = selected.slice(mLen, selected.length - mLen)
        return {
          changes: { from, to, insert: inner },
          range: EditorSelection.range(from, from + inner.length),
        }
      }
    }

    // Case 3: wrap selection, keeping leading/trailing horizontal whitespace outside
    const leadingMatch = /^[ \t]+/.exec(selected)
    const trailingMatch = /[ \t]+$/.exec(selected)
    const leadLen = leadingMatch ? leadingMatch[0].length : 0
    const trailLen = trailingMatch ? trailingMatch[0].length : 0

    if (leadLen + trailLen >= selected.length) {
      return {
        changes: { from, to, insert: `${marker}${marker}` },
        range: EditorSelection.cursor(from + mLen),
      }
    }

    const innerFrom = from + leadLen
    const innerTo = to - trailLen
    const inner = selected.slice(leadLen, selected.length - trailLen)

    if (hasExactOutside(innerFrom, innerTo)) {
      return {
        changes: [
          { from: innerFrom - mLen, to: innerFrom, insert: '' },
          { from: innerTo, to: innerTo + mLen, insert: '' },
        ],
        range: EditorSelection.range(innerFrom - mLen, innerTo - mLen),
      }
    }

    return {
      changes: [
        { from: innerFrom, to: innerFrom, insert: marker },
        { from: innerTo, to: innerTo, insert: marker },
      ],
      range: EditorSelection.range(innerFrom + mLen, innerFrom + mLen + inner.length),
    }
  })
}

/**
 * Always prefix every selected line with `> ` (used when typing `>` over a
 * non-empty selection, naturally supporting nested quotes).
 */
export function buildApplyBlockquoteTransaction(state: EditorView['state']): TransactionSpec | null {
  if (state.readOnly) return null
  const doc = state.doc

  return state.changeByRange((range) => {
    const { startLine, endLine } = selectedLineRange(doc, range.from, range.to)
    const changes: { from: number; to: number; insert: string }[] = []
    let added = 0
    for (let lineNo = startLine; lineNo <= endLine; lineNo++) {
      const line = doc.line(lineNo)
      changes.push({ from: line.from, to: line.from, insert: '> ' })
      added += 2
    }
    const firstLine = doc.line(startLine)
    const lastLine = doc.line(endLine)
    return {
      changes,
      range: EditorSelection.range(firstLine.from, lastLine.to + added),
    }
  })
}

/**
 * Toggle `> ` blockquote prefix on selected lines: if every line already
 * starts with `>`, strip one level; otherwise prefix every line with `> `.
 */
export function buildToggleBlockquoteTransaction(state: EditorView['state']): TransactionSpec | null {
  if (state.readOnly) return null
  const doc = state.doc

  return state.changeByRange((range) => {
    const { startLine, endLine } = selectedLineRange(doc, range.from, range.to)
    const lines = []
    for (let lineNo = startLine; lineNo <= endLine; lineNo++) {
      lines.push(doc.line(lineNo))
    }
    const allQuoted = lines.every(line => /^>[ \t]?/.test(line.text))
    const changes: { from: number; to: number; insert: string }[] = []
    let delta = 0
    for (const line of lines) {
      if (allQuoted) {
        const match = /^>[ \t]?/.exec(line.text)
        const len = match ? match[0].length : 0
        if (len > 0) {
          changes.push({ from: line.from, to: line.from + len, insert: '' })
          delta -= len
        }
      } else {
        changes.push({ from: line.from, to: line.from, insert: '> ' })
        delta += 2
      }
    }
    const firstLine = lines[0]!
    const lastLine = lines[lines.length - 1]!
    return {
      changes,
      range: range.empty
        ? EditorSelection.cursor(Math.max(firstLine.from, range.from + delta))
        : EditorSelection.range(firstLine.from, Math.max(firstLine.from, lastLine.to + delta)),
    }
  })
}

/** Toggle `- ` bullet list prefix on selected lines. */
export function buildToggleBulletListTransaction(state: EditorView['state']): TransactionSpec | null {
  if (state.readOnly) return null
  const doc = state.doc

  return state.changeByRange((range) => {
    const { startLine, endLine } = selectedLineRange(doc, range.from, range.to)
    const lines = []
    for (let lineNo = startLine; lineNo <= endLine; lineNo++) {
      lines.push(doc.line(lineNo))
    }
    const nonEmpty = lines.filter(line => line.text.trim() !== '')
    const targetLines = nonEmpty.length > 0 ? nonEmpty : lines
    const allBulleted = targetLines.every(line => /^[-*+][ \t]+/.test(line.text))
    const changes: { from: number; to: number; insert: string }[] = []
    let delta = 0
    for (const line of targetLines) {
      if (allBulleted) {
        const match = /^[-*+][ \t]+/.exec(line.text)
        const len = match ? match[0].length : 0
        if (len > 0) {
          changes.push({ from: line.from, to: line.from + len, insert: '' })
          delta -= len
        }
      } else {
        changes.push({ from: line.from, to: line.from, insert: '- ' })
        delta += 2
      }
    }
    const firstLine = lines[0]!
    const lastLine = lines[lines.length - 1]!
    return {
      changes,
      range: range.empty
        ? EditorSelection.cursor(Math.max(firstLine.from, range.from + delta))
        : EditorSelection.range(firstLine.from, Math.max(firstLine.from, lastLine.to + delta)),
    }
  })
}

/** Toggle `1. ` ordered list prefix on selected lines. */
export function buildToggleOrderedListTransaction(state: EditorView['state']): TransactionSpec | null {
  if (state.readOnly) return null
  const doc = state.doc

  return state.changeByRange((range) => {
    const { startLine, endLine } = selectedLineRange(doc, range.from, range.to)
    const lines = []
    for (let lineNo = startLine; lineNo <= endLine; lineNo++) {
      lines.push(doc.line(lineNo))
    }
    const nonEmpty = lines.filter(line => line.text.trim() !== '')
    const targetLines = nonEmpty.length > 0 ? nonEmpty : lines
    const allOrdered = targetLines.every(line => /^\d+\.[ \t]+/.test(line.text))
    const changes: { from: number; to: number; insert: string }[] = []
    let delta = 0
    let index = 1
    for (const line of targetLines) {
      if (allOrdered) {
        const match = /^\d+\.[ \t]+/.exec(line.text)
        const len = match ? match[0].length : 0
        if (len > 0) {
          changes.push({ from: line.from, to: line.from + len, insert: '' })
          delta -= len
        }
      } else {
        const prefix = `${index}. `
        changes.push({ from: line.from, to: line.from, insert: prefix })
        delta += prefix.length
        index += 1
      }
    }
    const firstLine = lines[0]!
    const lastLine = lines[lines.length - 1]!
    return {
      changes,
      range: range.empty
        ? EditorSelection.cursor(Math.max(firstLine.from, range.from + delta))
        : EditorSelection.range(firstLine.from, Math.max(firstLine.from, lastLine.to + delta)),
    }
  })
}

/** Toggle ATX heading (`## `) on selected lines. */
export function buildToggleHeadingTransaction(state: EditorView['state'], level = 2): TransactionSpec | null {
  if (state.readOnly) return null
  const doc = state.doc
  const prefix = `${'#'.repeat(Math.min(6, Math.max(1, level)))} `

  return state.changeByRange((range) => {
    const { startLine, endLine } = selectedLineRange(doc, range.from, range.to)
    const lines = []
    for (let lineNo = startLine; lineNo <= endLine; lineNo++) {
      lines.push(doc.line(lineNo))
    }
    const changes: { from: number; to: number; insert: string }[] = []
    let delta = 0
    for (const line of lines) {
      const match = /^(#{1,6})[ \t]+/.exec(line.text)
      if (match) {
        if (match[1]!.length === level) {
          changes.push({ from: line.from, to: line.from + match[0].length, insert: '' })
          delta -= match[0].length
        } else {
          changes.push({ from: line.from, to: line.from + match[0].length, insert: prefix })
          delta += prefix.length - match[0].length
        }
      } else {
        changes.push({ from: line.from, to: line.from, insert: prefix })
        delta += prefix.length
      }
    }
    const firstLine = lines[0]!
    const lastLine = lines[lines.length - 1]!
    return {
      changes,
      range: range.empty
        ? EditorSelection.cursor(Math.max(firstLine.from, range.from + delta))
        : EditorSelection.range(firstLine.from, Math.max(firstLine.from, lastLine.to + delta)),
    }
  })
}

/** Wrap selection in a Markdown link `[text](url)`. */
export function buildApplyLinkTransaction(state: EditorView['state']): TransactionSpec | null {
  if (state.readOnly) return null
  const doc = state.doc

  return state.changeByRange((range) => {
    const { from, to } = range
    const selected = doc.sliceString(from, to)
    if (/^https?:\/\/\S+$/.test(selected.trim())) {
      const url = selected.trim()
      const insert = `[](${url})`
      return {
        changes: { from, to, insert },
        range: EditorSelection.cursor(from + 1),
      }
    }
    const insert = `[${selected}](url)`
    const urlStart = from + selected.length + 3
    return {
      changes: { from, to, insert },
      range: EditorSelection.range(urlStart, urlStart + 3),
    }
  })
}

export function toggleMarkdownItalic(view: EditorView): boolean {
  const spec = buildToggleInlineMarkerTransaction(view.state, '*', true)
  if (spec === null) return false
  view.dispatch(spec)
  return true
}

export function toggleMarkdownStrikethrough(view: EditorView): boolean {
  const spec = buildToggleInlineMarkerTransaction(view.state, '~~')
  if (spec === null) return false
  view.dispatch(spec)
  return true
}

export function toggleMarkdownInlineCode(view: EditorView): boolean {
  const sel = view.state.selection.main
  if (!sel.empty && view.state.sliceDoc(sel.from, sel.to).includes('\n')) {
    if (view.state.readOnly) return false
    const selected = view.state.sliceDoc(sel.from, sel.to)
    const insert = `\`\`\`\n${selected}\n\`\`\``
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert },
      selection: EditorSelection.range(sel.from + 4, sel.from + 4 + selected.length),
    })
    return true
  }
  const spec = buildToggleInlineMarkerTransaction(view.state, '`')
  if (spec === null) return false
  view.dispatch(spec)
  return true
}

export function toggleMarkdownBlockquote(view: EditorView): boolean {
  const spec = buildToggleBlockquoteTransaction(view.state)
  if (spec === null) return false
  view.dispatch(spec)
  return true
}

export function toggleMarkdownBulletList(view: EditorView): boolean {
  const spec = buildToggleBulletListTransaction(view.state)
  if (spec === null) return false
  view.dispatch(spec)
  return true
}

export function toggleMarkdownOrderedList(view: EditorView): boolean {
  const spec = buildToggleOrderedListTransaction(view.state)
  if (spec === null) return false
  view.dispatch(spec)
  return true
}

export function toggleMarkdownHeading(view: EditorView): boolean {
  const spec = buildToggleHeadingTransaction(view.state, 2)
  if (spec === null) return false
  view.dispatch(spec)
  return true
}

export function applyMarkdownLink(view: EditorView): boolean {
  const spec = buildApplyLinkTransaction(view.state)
  if (spec === null) return false
  view.dispatch(spec)
  return true
}

export function applyMarkdownFormat(view: EditorView, action: MarkdownFormatAction): boolean {
  switch (action) {
    case 'bold': {
      const spec = buildToggleBoldTransaction(view.state)
      if (spec === null) return false
      view.dispatch(spec)
      return true
    }
    case 'italic':
      return toggleMarkdownItalic(view)
    case 'strikethrough':
      return toggleMarkdownStrikethrough(view)
    case 'code':
      return toggleMarkdownInlineCode(view)
    case 'blockquote':
      return toggleMarkdownBlockquote(view)
    case 'bulletList':
      return toggleMarkdownBulletList(view)
    case 'orderedList':
      return toggleMarkdownOrderedList(view)
    case 'heading':
      return toggleMarkdownHeading(view)
    case 'link':
      return applyMarkdownLink(view)
  }
}

/**
 * Build a transaction that strips one level of `>` from an empty blockquote
 * line (e.g. `>`, `> `, `> > `). Returns `null` when the cursor is not on an
 * empty blockquote line.
 */
export function buildExitEmptyBlockquoteTransaction(state: EditorState): TransactionSpec | null {
  if (state.readOnly) return null
  if (state.selection.ranges.length !== 1) return null
  const range = state.selection.main
  if (!range.empty) return null

  const line = state.doc.lineAt(range.from)
  const match = /^([ \t]{0,3}(?:>[ \t]*)*?)>[ \t]*$/.exec(line.text)
  if (!match) return null

  const prefix = match[1] ?? ''
  const nextText = prefix.includes('>')
    ? (/[ \t]$/.test(prefix) ? prefix : `${prefix} `)
    : ''

  return {
    changes: { from: line.from, to: line.to, insert: nextText },
    selection: EditorSelection.cursor(line.from + nextText.length),
    userEvent: 'delete.backward',
  }
}

/**
 * When the cursor is on an empty blockquote line (e.g. `>`, `> `, `> > `),
 * pressing Enter strips one level of `>` on the current line instead of
 * inserting a new line with another `>`. Returns `false` otherwise so
 * `@codemirror/lang-markdown`'s default Enter handler continues normally.
 */
export function exitEmptyMarkdownBlockquote(view: EditorView): boolean {
  if (view.composing) return false
  const spec = buildExitEmptyBlockquoteTransaction(view.state)
  if (spec === null) return false
  view.dispatch(spec)
  return true
}

const WRAP_CHARS = new Set(['*', '_', '~', '`'])

/**
 * CodeMirror extension: when text is selected in a Markdown editor, typing:
 * - `>` turns the selected lines into a blockquote (`> `);
 * - `*`, `_`, `~`, or `` ` `` wraps the selection in that delimiter (multiline
 *   `` ` `` wraps in a fenced code block).
 */
export function createMarkdownSelectionWrapExtension(): Extension {
  return EditorView.inputHandler.of((view, from, to, text) => {
    if (view.state.readOnly || view.composing) return false
    if (from >= to) return false

    if (text === '>') {
      const spec = buildApplyBlockquoteTransaction(view.state)
      if (spec === null) return false
      view.dispatch(spec)
      return true
    }

    if (text.length === 1 && WRAP_CHARS.has(text)) {
      if (text === '`' && view.state.sliceDoc(from, to).includes('\n')) {
        const selected = view.state.sliceDoc(from, to)
        const insert = `\`\`\`\n${selected}\n\`\`\``
        view.dispatch({
          changes: { from, to, insert },
          selection: EditorSelection.range(from + 4, from + 4 + selected.length),
        })
        return true
      }
      const spec = view.state.changeByRange((range) => {
        if (range.empty) {
          return {
            changes: { from: range.from, to: range.to, insert: text },
            range: EditorSelection.cursor(range.from + 1),
          }
        }
        return {
          changes: [
            { from: range.from, to: range.from, insert: text },
            { from: range.to, to: range.to, insert: text },
          ],
          range: EditorSelection.range(range.from + 1, range.to + 1),
        }
      })
      view.dispatch(spec)
      return true
    }

    return false
  })
}
