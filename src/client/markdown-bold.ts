/**
 * Toggle Markdown bold (`**...**`) via `Mod-b` (`Cmd+B` / `Ctrl+B`).
 *
 * - Non-empty selection: unwraps surrounding `**...**` (either just outside
 *   the selection or at the ends of the selection itself), or wraps the
 *   trimmed selection in `**...**` while keeping the inner text selected.
 * - Collapsed cursor: removes an empty `**|**` pair if the cursor sits
 *   between two `**` markers, otherwise inserts `****` and places the cursor
 *   in the middle.
 */
import { EditorSelection, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'

const MARKER = '**'
const MARKER_LEN = MARKER.length

export function buildToggleBoldTransaction(state: EditorView['state']): TransactionSpec | null {
  if (state.readOnly) return null

  const doc = state.doc
  const docLen = doc.length

  return state.changeByRange((range) => {
    const { from, to } = range

    // Collapsed cursor
    if (from === to) {
      const before = from >= MARKER_LEN ? doc.sliceString(from - MARKER_LEN, from) : ''
      const after = to + MARKER_LEN <= docLen ? doc.sliceString(to, to + MARKER_LEN) : ''
      if (before === MARKER && after === MARKER) {
        return {
          changes: { from: from - MARKER_LEN, to: to + MARKER_LEN, insert: '' },
          range: EditorSelection.cursor(from - MARKER_LEN),
        }
      }
      return {
        changes: { from, to, insert: `${MARKER}${MARKER}` },
        range: EditorSelection.cursor(from + MARKER_LEN),
      }
    }

    const selected = doc.sliceString(from, to)

    // Case 1: markers sit immediately outside the selection: **|text|**
    const before = from >= MARKER_LEN ? doc.sliceString(from - MARKER_LEN, from) : ''
    const after = to + MARKER_LEN <= docLen ? doc.sliceString(to, to + MARKER_LEN) : ''
    if (before === MARKER && after === MARKER) {
      return {
        changes: [
          { from: from - MARKER_LEN, to: from, insert: '' },
          { from: to, to: to + MARKER_LEN, insert: '' },
        ],
        range: EditorSelection.range(from - MARKER_LEN, to - MARKER_LEN),
      }
    }

    // Case 2: markers are included inside the selection: |**text**|
    if (
      selected.length >= MARKER_LEN * 2
      && selected.startsWith(MARKER)
      && selected.endsWith(MARKER)
    ) {
      const inner = selected.slice(MARKER_LEN, selected.length - MARKER_LEN)
      return {
        changes: { from, to, insert: inner },
        range: EditorSelection.range(from, from + inner.length),
      }
    }

    // Case 3: wrap selection, keeping leading/trailing whitespace outside `**`
    // so CommonMark parses the result as strong emphasis.
    const leadingMatch = /^[ \t]+/.exec(selected)
    const trailingMatch = /[ \t]+$/.exec(selected)
    const leadLen = leadingMatch ? leadingMatch[0].length : 0
    const trailLen = trailingMatch ? trailingMatch[0].length : 0

    if (leadLen + trailLen >= selected.length) {
      // Whitespace-only selection: insert empty markers at the start of the range.
      return {
        changes: { from, to, insert: `${MARKER}${MARKER}` },
        range: EditorSelection.cursor(from + MARKER_LEN),
      }
    }

    const innerFrom = from + leadLen
    const innerTo = to - trailLen
    const inner = selected.slice(leadLen, selected.length - trailLen)

    // Also handle markers immediately outside the trimmed inner text.
    const innerBefore = innerFrom >= MARKER_LEN ? doc.sliceString(innerFrom - MARKER_LEN, innerFrom) : ''
    const innerAfter = innerTo + MARKER_LEN <= docLen ? doc.sliceString(innerTo, innerTo + MARKER_LEN) : ''
    if (innerBefore === MARKER && innerAfter === MARKER) {
      return {
        changes: [
          { from: innerFrom - MARKER_LEN, to: innerFrom, insert: '' },
          { from: innerTo, to: innerTo + MARKER_LEN, insert: '' },
        ],
        range: EditorSelection.range(innerFrom - MARKER_LEN, innerTo - MARKER_LEN),
      }
    }

    return {
      changes: [
        { from: innerFrom, to: innerFrom, insert: MARKER },
        { from: innerTo, to: innerTo, insert: MARKER },
      ],
      range: EditorSelection.range(innerFrom + MARKER_LEN, innerFrom + MARKER_LEN + inner.length),
    }
  })
}

export function toggleMarkdownBold(view: EditorView): boolean {
  const spec = buildToggleBoldTransaction(view.state)
  if (spec === null) return false
  view.dispatch(spec)
  return true
}
