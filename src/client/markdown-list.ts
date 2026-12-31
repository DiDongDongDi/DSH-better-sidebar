/**
 * Tab / Shift-Tab for list items in the markdown source editor.
 *
 * CommonMark only nests a list when the child's marker reaches the parent's
 * content column. Ordered items indent by one marker width (`1. ` / `10. ` are
 * 3 / 4 columns); unordered bullets (`- `) and task items indent by `TAB_COLS`
 * (4 spaces). The item's children move with it. An ordered item takes
 * the next number at the level it joins, and the run it left closes the gap
 * when the numbers were contiguous. Shift-Tab removes one level.
 *
 * Fenced code and a leading YAML frontmatter block are not lists. A paragraph
 * is not either: Tab is left to the browser there, so focus can still leave
 * the editor.
 */
import { EditorSelection, EditorState, type ChangeSpec, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'

/** Matches `EditorState.tabSize` in the markdown editor (4 spaces). */
const TAB_COLS = 4

function ch(text: string, index: number): string {
  return text.charAt(index)
}

function lineAt(lines: readonly string[], index: number): string {
  return lines[index] ?? ''
}

type OrderedKind = 'numeric' | 'alpha-lower' | 'alpha-upper' | 'roman-lower' | 'roman-upper'

interface ListLine {
  indent: string
  indentCols: number
  ordered: boolean
  orderedKind: OrderedKind | null
  rawMarker: string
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

const ROMAN_RE = /^(?:m{0,3})(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/
const ROMAN_VALUES: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 }
const ROMAN_PAIRS: ReadonlyArray<readonly [number, string]> = [
  [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'],
  [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'],
  [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
]

function parseRoman(token: string): number | null {
  const lower = token.toLowerCase()
  if (lower.length === 0 || !ROMAN_RE.test(lower)) return null
  let total = 0
  for (let i = 0; i < lower.length; i++) {
    const cur = ROMAN_VALUES[lower.charAt(i)] ?? 0
    const next = ROMAN_VALUES[lower.charAt(i + 1)] ?? 0
    total += cur < next ? -cur : cur
  }
  return total > 0 ? total : null
}

function formatRoman(n: number, upper: boolean): string {
  let rem = Math.max(1, Math.min(3999, Math.floor(n)))
  let out = ''
  for (const [val, sym] of ROMAN_PAIRS) {
    while (rem >= val) {
      out += sym
      rem -= val
    }
  }
  return upper ? out.toUpperCase() : out
}

function formatOrderedNumber(kind: OrderedKind, n: number): string {
  switch (kind) {
    case 'numeric': return String(Math.max(0, Math.floor(n)))
    case 'alpha-lower': return String.fromCharCode(96 + Math.max(1, Math.min(26, Math.floor(n))))
    case 'alpha-upper': return String.fromCharCode(64 + Math.max(1, Math.min(26, Math.floor(n))))
    case 'roman-lower': return formatRoman(n, false)
    case 'roman-upper': return formatRoman(n, true)
  }
}

/** CSS `lower-alpha` counter beyond `z`: spreadsheet-style `aa`, `ab`, … */
function formatAlpha(n: number): string {
  let rem = Math.max(1, Math.floor(n))
  let out = ''
  while (rem > 0) {
    rem -= 1
    out = String.fromCharCode(97 + (rem % 26)) + out
    rem = Math.floor(rem / 26)
  }
  return out
}

/**
 * Display marker for an ordered item at a nesting `depth` (1-based): the
 * cycle decimal → lower-alpha → lower-roman repeats every three levels, so
 * rendered previews do not need non-standard `a.` / `i.` source markers
 * (standard markdown — and the source editor's Tab/Enter handling — stays
 * numeric at every level).
 */
export function orderedListMarkerForDepth(number: number, depth: number, delimiter: '.' | ')' = '.'): string {
  const level = (((Math.max(1, Math.floor(depth)) - 1) % 3) + 3) % 3
  const body = level === 0
    ? String(Math.max(0, Math.floor(number)))
    : level === 1
      ? formatAlpha(number)
      : formatRoman(number, false)
  return `${body}${delimiter}`
}

function isAsciiLetter(c: string): boolean {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

function parseListLine(text: string): ListLine | null {
  const indent = leadingWhitespace(text)
  let i = indent.length
  if (i >= text.length) return null
  let ordered = false
  let orderedKind: OrderedKind | null = null
  let rawMarker = ''
  let number = 0
  let delimiter: '.' | ')' = '.'
  let bullet = ''
  const marker = ch(text, i)
  if (marker === '-' || marker === '+' || marker === '*') {
    bullet = marker
    rawMarker = marker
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
    orderedKind = 'numeric'
    rawMarker = text.slice(start, i)
    number = Number(rawMarker)
    delimiter = delim
    i += 1
  } else if (isAsciiLetter(marker)) {
    const start = i
    while (i < text.length && isAsciiLetter(ch(text, i))) {
      if (i - start >= 12) return null
      i += 1
    }
    const delim = ch(text, i)
    if (i >= text.length || (delim !== '.' && delim !== ')')) return null
    const token = text.slice(start, i)
    const isLower = token === token.toLowerCase()
    const isUpper = token === token.toUpperCase()
    if (!isLower && !isUpper) return null
    if (token.length === 1) {
      const lower = token.toLowerCase()
      if (lower === 'i') {
        orderedKind = isUpper ? 'roman-upper' : 'roman-lower'
        number = 1
      } else {
        orderedKind = isUpper ? 'alpha-upper' : 'alpha-lower'
        number = lower.charCodeAt(0) - 96
      }
    } else {
      const roman = parseRoman(token)
      if (roman === null) return null
      orderedKind = isUpper ? 'roman-upper' : 'roman-lower'
      number = roman
    }
    ordered = true
    rawMarker = token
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
    orderedKind,
    rawMarker,
    number,
    delimiter,
    bullet,
    after: text.slice(i),
  }
}

/** Resolve ambiguity for single-letter tokens like `i.` / `v.` / `x.` using the previous sibling. */
function resolveOrderedKind(item: ListLine, prev: ListLine | null): { kind: OrderedKind; number: number } | null {
  if (!item.ordered || item.orderedKind === null) return null
  if (item.rawMarker.length === 1 && prev?.ordered && prev.delimiter === item.delimiter) {
    const isUpper = item.rawMarker === item.rawMarker.toUpperCase()
    const expectedAlpha: OrderedKind = isUpper ? 'alpha-upper' : 'alpha-lower'
    const expectedRoman: OrderedKind = isUpper ? 'roman-upper' : 'roman-lower'
    if (prev.orderedKind === expectedAlpha) {
      return { kind: expectedAlpha, number: item.rawMarker.toLowerCase().charCodeAt(0) - 96 }
    }
    if (prev.orderedKind === expectedRoman) {
      const roman = parseRoman(item.rawMarker)
      if (roman !== null) return { kind: expectedRoman, number: roman }
    }
  }
  return { kind: item.orderedKind, number: item.number }
}

/** Columns to add so this item's children clear its content column. */
function levelWidth(item: ListLine): number {
  if (item.ordered) return item.rawMarker.length + item.delimiter.length + 1
  return TAB_COLS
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

function rewriteNumber(lines: string[], index: number, number: number, kindOverride?: OrderedKind): void {
  const item = parseListLine(lineAt(lines, index))
  if (!item?.ordered || item.orderedKind === null) return
  const kind = kindOverride ?? item.orderedKind
  const formatted = formatOrderedNumber(kind, number)
  if (formatted === item.rawMarker) return
  const grow = formatted.length - item.rawMarker.length
  lines[index] = item.indent + formatted + item.delimiter + item.after
  if (grow > 0) {
    const end = blockEnd(lines, index)
    for (let i = index + 1; i < end; i++) lines[i] = shiftLine(lineAt(lines, i), grow)
  }
}

function orderedSegments(lines: readonly string[], run: readonly number[], moved: Set<number>): RunItem[][] {
  const segments: RunItem[][] = []
  let cur: RunItem[] = []
  let sig = ''
  const flush = (): void => {
    if (cur.length > 0) segments.push(cur)
    cur = []
  }
  for (const line of run) {
    const item = parseListLine(lineAt(lines, line))
    if (!item?.ordered || item.orderedKind === null) {
      flush()
      sig = ''
      continue
    }
    const nextSig = `${item.orderedKind}:${item.delimiter}`
    if (cur.length > 0 && nextSig !== sig) flush()
    sig = nextSig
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
  let sig = ''
  for (const i of run) {
    const item = parseListLine(lineAt(lines, i))
    if (!item?.ordered || item.orderedKind === null) {
      prevNew = null
      prevStayedOrig = null
      seenMoved = false
      sig = ''
      continue
    }
    const nextSig = `${item.orderedKind}:${item.delimiter}`
    if (sig !== '' && nextSig !== sig) {
      prevNew = null
      prevStayedOrig = null
      seenMoved = false
    }
    sig = nextSig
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
  if (blocks.length === 0) {
    if (direction !== -1) return null
    const fences = fenceMask(lines)
    const fmEnd = frontmatterEnd(lines)
    const selected = selectedLineIndexes(state)
    const next = lines.slice()
    let changed = false
    for (const index of selected) {
      if (fences[index] || inFrontmatter(index, fmEnd)) continue
      const text = lineAt(lines, index)
      const cols = leadingCols(text)
      if (cols === 0) continue
      next[index] = shiftLine(text, -Math.min(cols, TAB_COLS))
      if (next[index] !== text) changed = true
    }
    if (!changed) return null
    const changes: ChangeSpec[] = []
    for (let i = 0; i < lines.length; i++) {
      if (lineAt(lines, i) === lineAt(next, i)) continue
      const line = state.doc.line(i + 1)
      changes.push({ from: line.from, to: line.to, insert: lineAt(next, i) })
    }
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
    const want = prev?.ordered && prev.delimiter === item.delimiter
      ? prev.number + 1
      : 1
    if (want !== item.number || item.orderedKind !== 'numeric') {
      rewriteNumber(next, index, want, 'numeric')
    }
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

const TASK_PREFIX_RE = /^[ \t]+\[[ xX]\](?:[ \t]+|$)/

/**
 * Enter on a markdown list item (at any nesting level, including numeric,
 * alphabetic `a.` and Roman `i.` ordered lists, bullets, and task items).
 * - Non-empty item: inserts a new line with the same indent and next marker.
 * - Empty nested item: outdents one level.
 * - Empty top-level item: clears the marker to exit the list.
 * Returns `null` when the cursor is not on a list item.
 */
export function markdownListEnter(state: EditorState): TransactionSpec | null {
  if (state.readOnly || state.selection.ranges.length !== 1) return null
  const range = state.selection.main
  const line = state.doc.lineAt(range.from)
  if (range.to > line.to) return null

  const lines = Array.from({ length: state.doc.lines }, (_, i) => state.doc.line(i + 1).text)
  const index = line.number - 1
  const fences = fenceMask(lines)
  const fmEnd = frontmatterEnd(lines)
  if (!isListTarget(lines, index, fences, fmEnd)) return null

  const item = parseListLine(line.text)
  if (!item) return null

  const markerLen = item.ordered ? item.rawMarker.length + item.delimiter.length : item.bullet.length
  const markerEndCol = item.indent.length + markerLen
  const cursorCol = range.from - line.from
  if (cursorCol < markerEndCol) return null

  const isTask = !item.ordered && TASK_PREFIX_RE.test(item.after)
  const body = isTask
    ? item.after.replace(TASK_PREFIX_RE, '')
    : item.after.replace(/^[ \t]+/, '')

  if (body.trim() === '' && range.empty) {
    if (item.indentCols > 0) {
      return markdownListIndent(state, -1)
    }
    return {
      changes: { from: line.from, to: line.to, insert: '' },
      selection: EditorSelection.cursor(line.from),
      userEvent: 'delete.backward',
    }
  }

  let nextPrefix: string
  if (item.ordered) {
    const prev = previousSibling(lines, index, item.indentCols)
    const resolved = resolveOrderedKind(item, prev)
    if (!resolved) return null
    const nextNumber = resolved.kind === 'alpha-lower' || resolved.kind === 'alpha-upper'
      ? Math.min(26, resolved.number + 1)
      : resolved.number + 1
    nextPrefix = `${item.indent}${formatOrderedNumber(resolved.kind, nextNumber)}${item.delimiter} `
  } else if (isTask) {
    nextPrefix = `${item.indent}${item.bullet} [ ] `
  } else {
    nextPrefix = `${item.indent}${item.bullet} `
  }

  const insert = `\n${nextPrefix}`
  return {
    changes: { from: range.from, to: range.to, insert },
    selection: EditorSelection.cursor(range.from + insert.length),
    userEvent: 'input',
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

/** Shift-Tab on a markdown list item or indented line. Returns false otherwise. */
export function outdentMarkdownList(view: EditorView): boolean {
  return runListIndent(view, -1)
}

/**
 * Fallback Tab handler for non-list lines in markdown: inserts spaces instead
 * of a literal `\t` character (2 spaces at the cursor, or 2 spaces at the start
 * of each selected line when the selection spans multiple lines).
 */
export function markdownTabSpaces(state: EditorState): TransactionSpec | null {
  if (state.readOnly) return null
  const indent = ' '.repeat(TAB_COLS)
  const multiline = state.selection.ranges.some(
    range => state.doc.lineAt(range.from).number !== state.doc.lineAt(range.to).number,
  )
  if (!multiline) {
    return state.changeByRange(range => ({
      changes: { from: range.from, to: range.to, insert: indent },
      range: EditorSelection.cursor(range.from + indent.length),
    }))
  }
  const lines = Array.from({ length: state.doc.lines }, (_, i) => state.doc.line(i + 1).text)
  const selected = selectedLineIndexes(state)
  const next = lines.slice()
  for (const index of selected) {
    next[index] = indent + lineAt(lines, index)
  }
  const changes: ChangeSpec[] = []
  for (const index of selected) {
    const line = state.doc.line(index + 1)
    changes.push({ from: line.from, to: line.to, insert: lineAt(next, index) })
  }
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

/** Insert spaces on Tab when the cursor is not on a markdown list item. */
export function insertSpacesOnTab(view: EditorView): boolean {
  if (view.composing) return false
  const spec = markdownTabSpaces(view.state)
  if (spec === null) return false
  view.dispatch(spec)
  return true
}

/** Enter on a markdown list item. Returns false when the cursor is not on one. */
export function continueMarkdownListOnEnter(view: EditorView): boolean {
  if (view.composing) return false
  const spec = markdownListEnter(view.state)
  if (spec === null) return false
  if (spec.changes !== undefined) view.dispatch(spec)
  return true
}
