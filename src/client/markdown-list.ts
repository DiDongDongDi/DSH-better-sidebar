/**
 * Tab / Shift-Tab for list items in the markdown source editor.
 *
 * CommonMark only nests a list when the child's marker reaches the parent's
 * content column. Two spaces (the editor tab size) leave `1. ` a sibling, so
 * Tab indents by one marker width: `1. ` / `10. ` are 3 / 4 columns, `- ` and
 * a task item are 2. The item's children move with it. An ordered item takes
 * the next number at the level it joins, and the run it left closes the gap
 * when the numbers were contiguous. Shift-Tab removes one level.
 *
 * Fenced code and a leading YAML frontmatter block are not lists. A paragraph
 * is not either: Tab is left to the browser there, so focus can still leave
 * the editor.
 */
import { EditorSelection, EditorState, type ChangeSpec, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'

/** Matches `EditorState.tabSize` in the file editor. */
const TAB_COLS = 2

function ch(text: string, index: number): string {
  return text.charAt(index)
}

function lineAt(lines: readonly string[], index: number): string {
  return lines[index] ?? ''
}

interface ListLine {
  indent: string
  indentCols: number
  ordered: boolean
  number: number
  delimiter: '.' | ')'
  bullet: string
  /** Text after the marker token (`1.` / `-`), including the separating space. */
  after: string
}

interface RunItem {
  line: number
  number: number
  moved: boolean
}

function leadingWhitespace(text: string): string {
  let i = 0
  while (i < text.length && (ch(text, i) === ' ' || ch(text, i) === '\t')) i++
  return text.slice(0, i)
}

function colWidth(text: string): number {
  let col = 0
  for (let i = 0; i < text.length; i++) {
    if (ch(text, i) === '\t') col += TAB_COLS - (col % TAB_COLS)
    else col += 1
  }
  return col
}

function leadingCols(text: string): number {
  return colWidth(leadingWhitespace(text))
}

/** Drop `cols` columns from an indent. A tab that straddles the cut becomes spaces. */
function stripCols(indent: string, cols: number): string {
  let col = 0
  let i = 0
  while (i < indent.length && col < cols) {
    if (ch(indent, i) === '\t') {
      const next = col + (TAB_COLS - (col % TAB_COLS))
      if (next > cols) return ' '.repeat(next - cols) + indent.slice(i + 1)
      col = next
    } else {
      col += 1
    }
    i += 1
  }
  return indent.slice(i)
}

function shiftLine(text: string, delta: number): string {
  if (delta === 0 || text.trim() === '') return text
  if (delta > 0) return ' '.repeat(delta) + text
  const ws = leadingWhitespace(text)
  return stripCols(ws, -delta) + text.slice(ws.length)
}

function parseListLine(text: string): ListLine | null {
  const indent = leadingWhitespace(text)
  let i = indent.length
  if (i >= text.length) return null
  let ordered = false
  let number = 0
  let delimiter: '.' | ')' = '.'
  let bullet = ''
  const marker = ch(text, i)
  if (marker === '-' || marker === '+' || marker === '*') {
    bullet = marker
    i += 1
  } else if (marker >= '0' && marker <= '9') {
    const start = i
    while (i < text.length && ch(text, i) >= '0' && ch(text, i) <= '9') {
      if (i - start >= 9) return null
      i += 1
    }
    const delim = ch(text, i)
    if (i >= text.length || (delim !== '.' && delim !== ')')) return null
    ordered = true
    number = Number(text.slice(start, i))
    delimiter = delim
    i += 1
  } else {
    return null
  }
  // `1.item` and `-item` are not markers; `1.` / `-` alone are empty items.
  const afterMarker = ch(text, i)
  if (i < text.length && afterMarker !== ' ' && afterMarker !== '\t') return null
  return {
    indent,
    indentCols: colWidth(indent),
    ordered,
    number,
    delimiter,
    bullet,
    after: text.slice(i),
  }
}

/** Columns to add so this item's children clear its content column. */
function levelWidth(item: ListLine): number {
  if (item.ordered) return String(item.number).length + item.delimiter.length + 1
  return 2
}

function fenceMask(lines: readonly string[]): boolean[] {
  const mask = Array<boolean>(lines.length).fill(false)
  let open: string | null = null
  for (let i = 0; i < lines.length; i++) {
    const match = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(lineAt(lines, i))
    const tick = match?.[1]?.charAt(0) ?? ''
    if (open !== null) {
      mask[i] = true
      if (tick !== '' && tick === open) open = null
      continue
    }
    if (tick !== '') {
      mask[i] = true
      open = tick
    }
  }
  return mask
}

/** Index of the closing `---` of a leading frontmatter block, or -1. */
function frontmatterEnd(lines: readonly string[]): number {
  if (lines[0]?.trim() !== '---') return -1
  for (let i = 1; i < lines.length; i++) {
    if (lineAt(lines, i).trim() === '---') return i
  }
  return -1
}

function inFrontmatter(index: number, end: number): boolean {
  return end > 0 && index > 0 && index < end
}

/** Four-space lines with no enclosing list item are indented code, not items. */
function looksLikeIndentedCode(lines: readonly string[], index: number, indentCols: number): boolean {
  if (indentCols < 4) return false
  for (let i = index - 1; i >= 0; i--) {
    if (lineAt(lines, i).trim() === '') continue
    const prev = parseListLine(lineAt(lines, i))
    if (prev && prev.indentCols < indentCols) return false
    if (leadingCols(lineAt(lines, i)) < indentCols) return true
  }
  return true
}

function blockEnd(lines: readonly string[], start: number): number {
  const item = parseListLine(lineAt(lines, start))
  if (!item) return start + 1
  let i = start + 1
  while (i < lines.length) {
    if (lineAt(lines, i).trim() === '') {
      let j = i + 1
      while (j < lines.length && lineAt(lines, j).trim() === '') j += 1
      if (j >= lines.length || leadingCols(lineAt(lines, j)) <= item.indentCols) break
      i += 1
      continue
    }
    if (leadingCols(lineAt(lines, i)) > item.indentCols) {
      i += 1
      continue
    }
    break
  }
  return i
}

function containerCols(lines: readonly string[], index: number, indentCols: number): number | null {
  for (let i = index - 1; i >= 0; i--) {
    if (lineAt(lines, i).trim() === '') continue
    const cols = leadingCols(lineAt(lines, i))
    if (cols < indentCols) return cols
  }
  return null
}

function previousSibling(lines: readonly string[], index: number, indentCols: number): ListLine | null {
  for (let i = index - 1; i >= 0; i--) {
    if (lineAt(lines, i).trim() === '') continue
    const cols = leadingCols(lineAt(lines, i))
    if (cols > indentCols) continue
    if (cols < indentCols) return null
    const item = parseListLine(lineAt(lines, i))
    if (!item || item.indentCols !== indentCols) return null
    return item
  }
  return null
}

function followingSiblingIndexes(lines: readonly string[], index: number, indentCols: number): number[] {
  const out: number[] = []
  for (let i = index + 1; i < lines.length; i++) {
    if (lineAt(lines, i).trim() === '') continue
    const cols = leadingCols(lineAt(lines, i))
    if (cols > indentCols) continue
    if (cols < indentCols) break
    const item = parseListLine(lineAt(lines, i))
    if (!item || item.indentCols !== indentCols) break
    out.push(i)
  }
  return out
}

function siblingRun(lines: readonly string[], index: number): number[] {
  const item = parseListLine(lineAt(lines, index))
  if (!item) return []
  let start = index
  for (let i = index - 1; i >= 0; i--) {
    if (lineAt(lines, i).trim() === '') continue
    const cols = leadingCols(lineAt(lines, i))
    if (cols > item.indentCols) continue
    if (cols < item.indentCols) break
    const sib = parseListLine(lineAt(lines, i))
    if (!sib || sib.indentCols !== item.indentCols) break
    start = i
  }
  return [start, ...followingSiblingIndexes(lines, start, item.indentCols)]
}

function rewriteNumber(lines: string[], index: number, number: number): void {
  const item = parseListLine(lineAt(lines, index))
  if (!item?.ordered || item.number === number) return
  const grow = String(number).length - String(item.number).length
  lines[index] = item.indent + String(number) + item.delimiter + item.after
  if (grow > 0) {
    const end = blockEnd(lines, index)
    for (let i = index + 1; i < end; i++) lines[i] = shiftLine(lineAt(lines, i), grow)
  }
}

function orderedSegments(lines: readonly string[], run: readonly number[], moved: Set<number>): RunItem[][] {
  const segments: RunItem[][] = []
  let cur: RunItem[] = []
  let delim = ''
  const flush = (): void => {
    if (cur.length > 0) segments.push(cur)
    cur = []
  }
  for (const line of run) {
    const item = parseListLine(lineAt(lines, line))
    if (!item?.ordered) {
      flush()
      delim = ''
      continue
    }
    if (cur.length > 0 && item.delimiter !== delim) flush()
    delim = item.delimiter
    cur.push({ line, number: item.number, moved: moved.has(line) })
  }
  flush()
  return segments
}

function tightSubruns(items: readonly RunItem[]): RunItem[][] {
  const out: RunItem[][] = []
  let cur: RunItem[] = []
  for (const item of items) {
    const prev = cur[cur.length - 1]
    if (prev && item.number !== prev.number + 1) {
      out.push(cur)
      cur = []
    }
    cur.push(item)
  }
  if (cur.length > 0) out.push(cur)
  return out
}

/** Stayed items in a contiguous 1,2,3… run take the numbers the moved items vacated. */
function closeGapNumbers(sub: readonly RunItem[]): Map<number, number> {
  const out = new Map<number, number>()
  const first = sub[0]
  if (first === undefined || !sub.some(item => item.moved)) return out
  let n = first.number
  for (const item of sub) {
    if (item.moved) continue
    if (item.number !== n) out.set(item.line, n)
    n += 1
  }
  return out
}

/**
 * A stayed item after a newcomer keeps going only when it already continued
 * the previous stayed item (`…, 2, 3`). A newcomer that lands on the first
 * item and duplicates its number (`1.` then another `1.`) advances that run.
 */
function normalizeDestination(
  lines: string[],
  run: readonly number[],
  moved: Set<number>,
  originalNumber: ReadonlyMap<number, number>,
): void {
  let prevNew: number | null = null
  let prevStayedOrig: number | null = null
  let seenMoved = false
  let delim = ''
  for (const i of run) {
    const item = parseListLine(lineAt(lines, i))
    if (!item?.ordered) {
      prevNew = null
      prevStayedOrig = null
      seenMoved = false
      delim = ''
      continue
    }
    if (delim !== '' && item.delimiter !== delim) {
      prevNew = null
      prevStayedOrig = null
      seenMoved = false
    }
    delim = item.delimiter
    if (moved.has(i)) {
      seenMoved = true
      prevNew = item.number
      continue
    }
    const orig = originalNumber.get(i) ?? item.number
    const current: number | null = prevNew
    const continues = prevStayedOrig !== null && orig === prevStayedOrig + 1
    const duplicatesHead = prevStayedOrig === null && current !== null && item.number <= current
    if (seenMoved && current !== null && (continues || duplicatesHead)) {
      const nextNumber: number = current + 1
      if (item.number !== nextNumber) rewriteNumber(lines, i, nextNumber)
      prevNew = nextNumber
      prevStayedOrig = orig
      continue
    }
    prevNew = item.number
    prevStayedOrig = orig
  }
}

function selectedLineIndexes(state: EditorState): number[] {
  const indexes = new Set<number>()
  for (const range of state.selection.ranges) {
    const from = state.doc.lineAt(range.from).number
    let to = state.doc.lineAt(range.to).number
    if (range.from !== range.to && range.to === state.doc.line(to).from) to -= 1
    for (let n = from; n <= to; n++) indexes.add(n - 1)
  }
  return [...indexes].sort((a, b) => a - b)
}

function isListTarget(
  lines: readonly string[],
  index: number,
  fences: readonly boolean[],
  fmEnd: number,
): boolean {
  if (fences[index] || inFrontmatter(index, fmEnd)) return false
  const item = parseListLine(lineAt(lines, index))
  if (!item || looksLikeIndentedCode(lines, index, item.indentCols)) return false
  return true
}

interface Block {
  start: number
  end: number
  delta: number
}

function blocksFor(lines: readonly string[], state: EditorState, direction: 1 | -1): Block[] {
  const fences = fenceMask(lines)
  const fmEnd = frontmatterEnd(lines)
  const selected = selectedLineIndexes(state)
  const blocks: Block[] = []
  const covered = new Set<number>()
  for (const index of selected) {
    if (covered.has(index) || !isListTarget(lines, index, fences, fmEnd)) continue
    const item = parseListLine(lineAt(lines, index))
    if (!item) continue
    const end = blockEnd(lines, index)
    const parent = containerCols(lines, index, item.indentCols)
    const delta = direction > 0 ? levelWidth(item) : -(parent === null ? item.indentCols : item.indentCols - parent)
    blocks.push({ start: index, end, delta })
    for (let i = index; i < end; i++) covered.add(i)
  }
  return blocks
}

/** Keep a cursor on the same character when the marker and indent change length. */
function mapCol(oldLine: string, newLine: string, col: number): number {
  let suffix = 0
  while (
    suffix < oldLine.length &&
    suffix < newLine.length &&
    ch(oldLine, oldLine.length - 1 - suffix) === ch(newLine, newLine.length - 1 - suffix)
  ) suffix += 1
  const oldSuffixStart = oldLine.length - suffix
  if (col >= oldSuffixStart) return newLine.length - suffix + (col - oldSuffixStart)
  const delta = (newLine.length - suffix) - oldSuffixStart
  return Math.max(0, Math.min(newLine.length, col + delta))
}

function mapPos(state: EditorState, oldLines: readonly string[], newLines: readonly string[], pos: number): number {
  const line = state.doc.lineAt(pos)
  const index = line.number - 1
  let delta = 0
  for (let i = 0; i < index; i++) delta += lineAt(newLines, i).length - lineAt(oldLines, i).length
  return line.from + delta + mapCol(lineAt(oldLines, index), lineAt(newLines, index), pos - line.from)
}

/**
 * Indent (`direction` 1) or outdent (`-1`) the list items under the selection.
 * `null` when the selection is not on a list item, so Tab can still move focus.
 * An empty spec means the key is consumed and the text stays (a top-level
 * item already outdented as far as it goes).
 */
export function markdownListIndent(state: EditorState, direction: 1 | -1): TransactionSpec | null {
  if (state.readOnly) return null
  const lines = Array.from({ length: state.doc.lines }, (_, i) => state.doc.line(i + 1).text)
  const blocks = blocksFor(lines, state, direction)
  if (blocks.length === 0) return null
  if (blocks.every(block => block.delta === 0)) return { userEvent: 'input.indent' }

  const next = lines.slice()
  const moved = new Set<number>()
  for (const block of blocks) {
    if (block.delta === 0) continue
    moved.add(block.start)
    for (let i = block.start; i < block.end; i++) next[i] = shiftLine(lineAt(next, i), block.delta)
  }

  const originalNumber = new Map<number, number>()
  for (let i = 0; i < lines.length; i++) {
    const item = parseListLine(lineAt(lines, i))
    if (item?.ordered) originalNumber.set(i, item.number)
  }

  const seenSource = new Set<number>()
  for (const index of [...moved].sort((a, b) => a - b)) {
    const item = parseListLine(lineAt(lines, index))
    if (!item?.ordered) continue
    const run = siblingRun(lines, index)
    const head = run[0]
    if (head === undefined || seenSource.has(head)) continue
    seenSource.add(head)
    for (const segment of orderedSegments(lines, run, moved)) {
      for (const sub of tightSubruns(segment)) {
        for (const [line, number] of closeGapNumbers(sub)) rewriteNumber(next, line, number)
      }
    }
  }

  for (const index of [...moved].sort((a, b) => a - b)) {
    const item = parseListLine(lineAt(next, index))
    if (!item?.ordered) continue
    const prev = previousSibling(next, index, item.indentCols)
    const want = prev?.ordered && prev.delimiter === item.delimiter ? prev.number + 1 : 1
    if (want !== item.number) rewriteNumber(next, index, want)
  }

  const seenDest = new Set<number>()
  for (const index of [...moved].sort((a, b) => a - b)) {
    const item = parseListLine(lineAt(next, index))
    if (!item?.ordered) continue
    const run = siblingRun(next, index)
    const head = run[0]
    if (head === undefined || seenDest.has(head)) continue
    seenDest.add(head)
    normalizeDestination(next, run, moved, originalNumber)
  }

  const changes: ChangeSpec[] = []
  for (let i = 0; i < lines.length; i++) {
    if (lineAt(lines, i) === lineAt(next, i)) continue
    const line = state.doc.line(i + 1)
    changes.push({ from: line.from, to: line.to, insert: lineAt(next, i) })
  }
  if (changes.length === 0) return { userEvent: 'input.indent' }

  const ranges = state.selection.ranges.map(range => EditorSelection.range(
    mapPos(state, lines, next, range.anchor),
    mapPos(state, lines, next, range.head),
  ))
  return {
    changes,
    selection: EditorSelection.create(ranges, state.selection.mainIndex),
    userEvent: 'input.indent',
  }
}

function runListIndent(view: EditorView, direction: 1 | -1): boolean {
  const spec = markdownListIndent(view.state, direction)
  if (spec === null) return false
  if (spec.changes !== undefined) view.dispatch(spec)
  return true
}

/** Tab on a markdown list item. Returns false when the cursor is not on one. */
export function indentMarkdownList(view: EditorView): boolean {
  return runListIndent(view, 1)
}

/** Shift-Tab on a markdown list item. Returns false when the cursor is not on one. */
export function outdentMarkdownList(view: EditorView): boolean {
  return runListIndent(view, -1)
}
