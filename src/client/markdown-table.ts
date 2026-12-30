/**
 * Obsidian-like smart Markdown table operations for CodeMirror 6.
 *
 * Covers:
 * - Quick table insertion (arbitrary cols x rows, cursor placed in the first header cell).
 * - Keyboard navigation & editing inside GFM tables:
 *   - `Tab`: next cell; at the last cell of the last row, appends a new row automatically.
 *   - `Shift-Tab`: previous cell (skips the delimiter row).
 *   - `Enter`: on an empty trailing data row, exits the table cleanly; otherwise inserts a
 *     new row below and moves the cursor into its first cell.
 *   - `Shift-Enter`: inserts `<br>` inside the current table cell.
 * - Context-menu structural actions (row/column insert, duplicate, move, delete;
 *   column alignment; column ascending/descending sort; format table; delete table).
 */
import { EditorSelection, type EditorState, type Text, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'

export type TableAlign = 'left' | 'center' | 'right' | null

export type MarkdownTableAction =
  | 'insertRowAbove'
  | 'insertRowBelow'
  | 'duplicateRow'
  | 'moveRowUp'
  | 'moveRowDown'
  | 'deleteRow'
  | 'insertColLeft'
  | 'insertColRight'
  | 'duplicateCol'
  | 'moveColLeft'
  | 'moveColRight'
  | 'deleteCol'
  | 'alignLeft'
  | 'alignCenter'
  | 'alignRight'
  | 'sortAsc'
  | 'sortDesc'
  | 'formatTable'
  | 'deleteTable'

export interface MarkdownTable {
  /** 1-based line number of the header row. */
  startLine: number
  /** 1-based line number of the last row of the table. */
  endLine: number
  /** Character offset of the start of the header row. */
  from: number
  /** Character offset of the end of the last row. */
  to: number
  /** Leading indentation preserved across all table lines. */
  indent: string
  headers: string[]
  alignments: TableAlign[]
  /** Body rows (excludes header and delimiter). */
  rows: string[][]
  colCount: number
}

/**
 * Logical address inside a table.
 * - `rowIndex === 0`: header row
 * - `rowIndex === -1`: delimiter row
 * - `rowIndex >= 1`: 1-based body row (body index = `rowIndex - 1`)
 */
export interface TableCellAddress {
  rowIndex: number
  colIndex: number
}

export interface TableActionTarget {
  /** Position anywhere inside the table (defaults to selection head). */
  pos?: number
  /** Explicit logical row index (used when invoked from Live TableWidget). */
  rowIndex?: number
  /** Explicit 0-based column index (used when invoked from Live TableWidget). */
  colIndex?: number
}

export interface TableMenuCapabilities {
  rowIndex: number
  colIndex: number
  colCount: number
  bodyRowCount: number
  alignment: TableAlign
  canInsertRowAbove: boolean
  canMoveRowUp: boolean
  canMoveRowDown: boolean
  canDeleteRow: boolean
  canMoveColLeft: boolean
  canMoveColRight: boolean
  canDeleteCol: boolean
  canSort: boolean
}

const TABLE_SEP_RE = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/

/**
 * Split a GFM table row into trimmed cells while respecting escaped `\|`
 * and inline code spans (`` `...` ``).
 */
export function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|'))
    trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|'))
    trimmed = trimmed.slice(0, -1)

  const cells: string[] = []
  let current = ''
  let inCode = false
  let codeTicks = 0

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i] ?? ''
    if (ch === '\\' && i + 1 < trimmed.length) {
      current += ch + (trimmed[i + 1] ?? '')
      i++
      continue
    }
    if (ch === '`') {
      let ticks = 1
      while (i + ticks < trimmed.length && trimmed[i + ticks] === '`')
        ticks++
      current += '`'.repeat(ticks)
      if (!inCode) {
        inCode = true
        codeTicks = ticks
      }
      else if (ticks === codeTicks) {
        inCode = false
        codeTicks = 0
      }
      i += ticks - 1
      continue
    }
    if (ch === '|' && !inCode) {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current.trim())
  return cells
}

/**
 * Return character offsets (relative to the start of `line`) of every unescaped
 * pipe separator outside inline code spans.
 */
function findTablePipeOffsets(line: string): number[] {
  const offsets: number[] = []
  let inCode = false
  let codeTicks = 0

  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? ''
    if (ch === '\\' && i + 1 < line.length) {
      i++
      continue
    }
    if (ch === '`') {
      let ticks = 1
      while (i + ticks < line.length && line[i + ticks] === '`')
        ticks++
      if (!inCode) {
        inCode = true
        codeTicks = ticks
      }
      else if (ticks === codeTicks) {
        inCode = false
        codeTicks = 0
      }
      i += ticks - 1
      continue
    }
    if (ch === '|' && !inCode) {
      offsets.push(i)
    }
  }
  return offsets
}

function isTableCandidateLine(line: string): boolean {
  return line.includes('|') && line.trim() !== ''
}

function isTableSeparatorLine(line: string): boolean {
  if (!line.includes('|') || !line.includes('-'))
    return false
  return TABLE_SEP_RE.test(line)
}

function parseAlignments(line: string): TableAlign[] {
  return splitTableRow(line).map((raw) => {
    const s = raw.trim()
    const left = s.startsWith(':')
    const right = s.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    if (left) return 'left'
    return null
  })
}

function formatAlignCell(align: TableAlign): string {
  if (align === 'center') return ':---:'
  if (align === 'left') return ':---'
  if (align === 'right') return '---:'
  return '---'
}

function buildFenceMask(doc: Text): boolean[] {
  const mask = Array<boolean>(doc.lines).fill(false)
  let open: string | null = null
  for (let i = 1; i <= doc.lines; i++) {
    const text = doc.line(i).text
    const match = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(text)
    const tick = match?.[1]?.charAt(0) ?? ''
    if (open !== null) {
      mask[i - 1] = true
      if (tick !== '' && tick === open) open = null
      continue
    }
    if (tick !== '') {
      mask[i - 1] = true
      open = tick
    }
  }
  return mask
}

function findFrontmatterEndLine(doc: Text): number {
  if (doc.lines < 2) return -1
  const first = doc.line(1).text.trim()
  if (first !== '---' && first !== '+++') return -1
  for (let i = 2; i <= doc.lines; i++) {
    const candidate = doc.line(i).text.trim()
    if (candidate === first || (first === '---' && candidate === '...'))
      return i
  }
  return -1
}

function padCells(cells: readonly string[], colCount: number): string[] {
  const out = cells.slice(0, colCount)
  while (out.length < colCount) out.push('')
  return out
}

function padAlignments(alignments: readonly TableAlign[], colCount: number): TableAlign[] {
  const out = alignments.slice(0, colCount)
  while (out.length < colCount) out.push(null)
  return out
}

/**
 * Locate the GFM Markdown table containing `lineNumber` (1-based), or `null`
 * if that line is not part of a valid GFM table (or is inside a code fence /
 * frontmatter).
 */
export function findMarkdownTableAtLine(doc: Text, lineNumber: number): MarkdownTable | null {
  if (lineNumber < 1 || lineNumber > doc.lines) return null
  const fences = buildFenceMask(doc)
  const fmEnd = findFrontmatterEndLine(doc)
  const isBlocked = (ln: number): boolean =>
    Boolean(fences[ln - 1]) || (fmEnd > 0 && ln <= fmEnd)

  if (isBlocked(lineNumber)) return null
  if (!isTableCandidateLine(doc.line(lineNumber).text)) return null

  let startLine = lineNumber
  while (startLine > 1 && !isBlocked(startLine - 1) && isTableCandidateLine(doc.line(startLine - 1).text)) {
    startLine -= 1
  }

  let endLine = lineNumber
  while (endLine < doc.lines && !isBlocked(endLine + 1) && isTableCandidateLine(doc.line(endLine + 1).text)) {
    endLine += 1
  }

  if (endLine - startLine < 1) return null
  const headerText = doc.line(startLine).text
  const sepText = doc.line(startLine + 1).text
  if (!isTableSeparatorLine(sepText)) return null

  const indentMatch = /^[ \t]*/.exec(headerText)
  const indent = indentMatch ? indentMatch[0] : ''

  const rawHeaders = splitTableRow(headerText)
  const rawAligns = parseAlignments(sepText)
  const rawRows: string[][] = []
  let colCount = Math.max(rawHeaders.length, rawAligns.length, 1)

  for (let ln = startLine + 2; ln <= endLine; ln++) {
    const cells = splitTableRow(doc.line(ln).text)
    if (cells.length > colCount) colCount = cells.length
    rawRows.push(cells)
  }

  return {
    startLine,
    endLine,
    from: doc.line(startLine).from,
    to: doc.line(endLine).to,
    indent,
    headers: padCells(rawHeaders, colCount),
    alignments: padAlignments(rawAligns, colCount),
    rows: rawRows.map(r => padCells(r, colCount)),
    colCount,
  }
}

export function findMarkdownTableAtPos(doc: Text, pos: number): MarkdownTable | null {
  const clamped = Math.max(0, Math.min(pos, doc.length))
  return findMarkdownTableAtLine(doc, doc.lineAt(clamped).number)
}

/**
 * Determine which logical `(rowIndex, colIndex)` cell a document offset falls in.
 */
export function cellAtPosition(doc: Text, table: MarkdownTable, pos: number): TableCellAddress {
  const clamped = Math.max(table.from, Math.min(pos, table.to))
  const line = doc.lineAt(clamped)
  const relLine = line.number - table.startLine
  const rowIndex = relLine === 0 ? 0 : relLine === 1 ? -1 : relLine - 1
  const col = clamped - line.from
  const pipes = findTablePipeOffsets(line.text)

  const trimmed = line.text.trimStart()
  const hasLeadingPipe = trimmed.startsWith('|')

  let colIndex = 0
  if (pipes.length === 0) {
    colIndex = 0
  }
  else if (hasLeadingPipe) {
    // Pipes: | c0 | c1 | c2 |
    // Before or right after pipes[0] => col 0; between pipes[k] and pipes[k+1] => col k.
    let idx = 0
    for (let i = 1; i < pipes.length; i++) {
      if (col > pipes[i]!) idx = i
      else break
    }
    colIndex = idx
  }
  else {
    // No leading pipe: c0 | c1 | c2
    let idx = 0
    for (let i = 0; i < pipes.length; i++) {
      if (col > pipes[i]!) idx = i + 1
      else break
    }
    colIndex = idx
  }

  return {
    rowIndex,
    colIndex: Math.max(0, Math.min(table.colCount - 1, colIndex)),
  }
}

/**
 * Serialize a Markdown table to normalized GFM lines (compatible with
 * `formatMarkdownDocument`).
 */
export function serializeMarkdownTableLines(
  table: Pick<MarkdownTable, 'headers' | 'alignments' | 'rows' | 'indent'>,
): string[] {
  const colCount = Math.max(
    table.headers.length,
    table.alignments.length,
    ...table.rows.map(r => r.length),
    1,
  )
  const indent = table.indent
  const headers = padCells(table.headers, colCount)
  const aligns = padAlignments(table.alignments, colCount).map(formatAlignCell)
  const lines: string[] = [
    `${indent}| ${headers.join(' | ')} |`,
    `${indent}| ${aligns.join(' | ')} |`,
  ]
  for (const row of table.rows) {
    lines.push(`${indent}| ${padCells(row, colCount).join(' | ')} |`)
  }
  return lines
}

export function serializeMarkdownTable(
  table: Pick<MarkdownTable, 'headers' | 'alignments' | 'rows' | 'indent'>,
): string {
  return serializeMarkdownTableLines(table).join('\n')
}

/**
 * Compute the `[from, to]` content selection span of cell `(rowIndex, colIndex)`
 * inside serialized table lines starting at `tableFrom`.
 * If the cell is empty, `from === to` right in the middle of `|  |` (`| <cursor>|`).
 */
export function cellContentSpanInLines(
  lines: readonly string[],
  tableFrom: number,
  rowIndex: number,
  colIndex: number,
): { from: number; to: number } {
  // Logical rowIndex: 0 -> line 0 (header), 1 -> line 2 (first body row), etc.
  const lineIdx = rowIndex <= 0 ? 0 : Math.min(lines.length - 1, rowIndex + 1)
  let lineStart = tableFrom
  for (let i = 0; i < lineIdx; i++) {
    lineStart += (lines[i]?.length ?? 0) + 1
  }
  const lineText = lines[lineIdx] ?? ''
  const pipes = findTablePipeOffsets(lineText)
  const safeCol = Math.max(0, Math.min(Math.max(0, pipes.length - 2), colIndex))
  const leftPipe = pipes[safeCol]
  const rightPipe = pipes[safeCol + 1]
  if (leftPipe === undefined || rightPipe === undefined) {
    return { from: lineStart, to: lineStart }
  }
  const rawInner = lineText.slice(leftPipe + 1, rightPipe)
  const trimmed = rawInner.trim()
  if (trimmed === '') {
    // Place cursor after the single leading space: `| |` -> after `| `
    const cursorPos = lineStart + leftPipe + (rawInner.startsWith(' ') ? 2 : 1)
    return { from: Math.min(cursorPos, lineStart + rightPipe), to: Math.min(cursorPos, lineStart + rightPipe) }
  }
  const leadSpaces = rawInner.length - rawInner.trimStart().length
  const contentFrom = lineStart + leftPipe + 1 + leadSpaces
  return { from: contentFrom, to: contentFrom + trimmed.length }
}

/**
 * Compute the `[from, to]` content span of a cell directly in an existing `doc`.
 */
function cellContentSpanInDoc(
  doc: Text,
  table: MarkdownTable,
  rowIndex: number,
  colIndex: number,
): { from: number; to: number } {
  const docLineNo = rowIndex <= 0
    ? table.startLine
    : Math.min(table.endLine, table.startLine + 1 + rowIndex)
  const line = doc.line(docLineNo)
  const pipes = findTablePipeOffsets(line.text)
  const hasLeadingPipe = line.text.trimStart().startsWith('|')

  let segStart = 0
  let segEnd = line.text.length

  if (hasLeadingPipe) {
    const leftPipe = pipes[colIndex]
    const rightPipe = pipes[colIndex + 1]
    if (leftPipe === undefined) return { from: line.to, to: line.to }
    segStart = leftPipe + 1
    segEnd = rightPipe ?? line.text.length
  }
  else {
    segStart = colIndex === 0 ? 0 : (pipes[colIndex - 1] ?? line.text.length) + 1
    segEnd = pipes[colIndex] ?? line.text.length
  }

  const rawInner = line.text.slice(segStart, segEnd)
  const trimmed = rawInner.trim()
  if (trimmed === '') {
    const offset = rawInner.startsWith(' ') ? segStart + 1 : segStart
    const pos = Math.min(line.from + offset, line.from + segEnd)
    return { from: pos, to: pos }
  }
  const leadSpaces = rawInner.length - rawInner.trimStart().length
  const from = line.from + segStart + leadSpaces
  return { from, to: from + trimmed.length }
}

/**
 * Insert a new GFM Markdown table of `cols` columns by `totalRows` rows
 * (where `totalRows >= 2`: 1 header row + `totalRows - 1` body rows; if
 * `totalRows === 1`, still creates 1 empty body row so the table is immediately
 * usable). Cursor is placed inside the first header cell.
 */
export function buildInsertMarkdownTableTransaction(
  state: EditorState,
  cols = 3,
  totalRows = 3,
  atPos?: number,
): TransactionSpec | null {
  if (state.readOnly) return null
  const safeCols = Math.max(1, Math.min(12, Math.floor(cols)))
  const bodyRows = Math.max(1, Math.min(20, Math.floor(totalRows) - 1))

  const pos = atPos !== undefined
    ? Math.max(0, Math.min(atPos, state.doc.length))
    : state.selection.main.from
  const toPos = atPos !== undefined ? pos : state.selection.main.to

  const line = state.doc.lineAt(pos)
  const indentMatch = /^[ \t]*/.exec(line.text)
  const indent = line.text.trim() === '' ? (indentMatch ? indentMatch[0] : '') : ''

  const headers = Array.from({ length: safeCols }, () => '')
  const alignments: TableAlign[] = Array.from({ length: safeCols }, () => null)
  const rows = Array.from({ length: bodyRows }, () => Array.from({ length: safeCols }, () => ''))
  const tableLines = serializeMarkdownTableLines({ headers, alignments, rows, indent })
  const tableText = tableLines.join('\n')

  const beforeOnLine = state.doc.sliceString(line.from, pos)
  const afterOnLine = state.doc.sliceString(toPos, state.doc.lineAt(toPos).to)
  const hasPrevLine = line.number > 1 && state.doc.line(line.number - 1).text.trim() !== ''
  const endLineNo = state.doc.lineAt(toPos).number
  const hasNextLine = endLineNo < state.doc.lines && state.doc.line(endLineNo + 1).text.trim() !== ''

  let prefix = ''
  if (beforeOnLine.trim() !== '') {
    prefix = '\n\n'
  }
  else if (hasPrevLine) {
    prefix = '\n'
  }

  let suffix = ''
  if (afterOnLine.trim() !== '') {
    suffix = '\n\n'
  }
  else if (hasNextLine) {
    suffix = '\n'
  }

  const insert = `${prefix}${tableText}${suffix}`
  const tableStart = pos + prefix.length
  const firstCell = cellContentSpanInLines(tableLines, tableStart, 0, 0)

  return {
    changes: { from: pos, to: toPos, insert },
    selection: EditorSelection.cursor(firstCell.from),
    userEvent: 'input.table',
  }
}

export function insertMarkdownTable(
  view: EditorView,
  cols = 3,
  totalRows = 3,
  atPos?: number,
): boolean {
  const spec = buildInsertMarkdownTableTransaction(view.state, cols, totalRows, atPos)
  if (spec === null) return false
  view.dispatch(spec)
  view.focus()
  return true
}

function resolveTableAndCell(
  doc: Text,
  state: EditorState,
  target?: TableActionTarget,
): { table: MarkdownTable; rowIndex: number; colIndex: number } | null {
  const pos = target?.pos ?? state.selection.main.head
  const table = findMarkdownTableAtPos(doc, pos)
  if (table === null) return null
  const addr = cellAtPosition(doc, table, pos)
  const rowIndex = target?.rowIndex !== undefined
    ? Math.max(-1, Math.min(table.rows.length, target.rowIndex))
    : addr.rowIndex
  const colIndex = target?.colIndex !== undefined
    ? Math.max(0, Math.min(table.colCount - 1, target.colIndex))
    : addr.colIndex
  return { table, rowIndex, colIndex }
}

/**
 * Inspect capabilities for the context menu at `target` (or current selection).
 */
export function getTableMenuCapabilities(
  state: EditorState,
  target?: TableActionTarget,
): TableMenuCapabilities | null {
  const resolved = resolveTableAndCell(state.doc, state, target)
  if (resolved === null) return null
  const { table, rowIndex, colIndex } = resolved
  const bodyIdx = rowIndex - 1
  const isBodyRow = rowIndex >= 1 && bodyIdx < table.rows.length

  return {
    rowIndex,
    colIndex,
    colCount: table.colCount,
    bodyRowCount: table.rows.length,
    alignment: table.alignments[colIndex] ?? null,
    canInsertRowAbove: isBodyRow,
    canMoveRowUp: isBodyRow && bodyIdx > 0,
    canMoveRowDown: isBodyRow && bodyIdx < table.rows.length - 1,
    canDeleteRow: isBodyRow,
    canMoveColLeft: colIndex > 0,
    canMoveColRight: colIndex < table.colCount - 1,
    canDeleteCol: table.colCount > 1,
    canSort: table.rows.length > 1,
  }
}

function compareCellsSmart(a: string, b: string, dir: 1 | -1): number {
  const ta = a.trim()
  const tb = b.trim()
  if (ta === '' && tb === '') return 0
  if (ta === '') return 1
  if (tb === '') return -1

  const na = Number(ta.replace(/,/g, ''))
  const nb = Number(tb.replace(/,/g, ''))
  if (Number.isFinite(na) && Number.isFinite(nb) && ta !== '' && tb !== '') {
    if (na !== nb) return (na - nb) * dir
  }
  return ta.localeCompare(tb, undefined, { numeric: true, sensitivity: 'base' }) * dir
}

/**
 * Build a transaction for any structural / formatting table action.
 */
export function buildTableActionTransaction(
  state: EditorState,
  action: MarkdownTableAction,
  target?: TableActionTarget,
): TransactionSpec | null {
  if (state.readOnly) return null
  const resolved = resolveTableAndCell(state.doc, state, target)
  if (resolved === null) return null

  const { table, rowIndex, colIndex } = resolved

  if (action === 'deleteTable') {
    let from = table.from
    let to = table.to
    if (to < state.doc.length && state.doc.sliceString(to, to + 1) === '\n') {
      to += 1
    }
    else if (from > 0 && state.doc.sliceString(from - 1, from) === '\n') {
      from -= 1
    }
    return {
      changes: { from, to, insert: '' },
      selection: EditorSelection.cursor(from),
      userEvent: 'delete.table',
    }
  }

  const headers = table.headers.slice()
  const alignments = table.alignments.slice()
  const rows = table.rows.map(r => r.slice())
  let nextRowIndex = rowIndex < 0 ? 1 : rowIndex
  let nextColIndex = colIndex

  const bodyIdx = rowIndex - 1
  const emptyRow = (): string[] => Array.from({ length: headers.length }, () => '')

  switch (action) {
    case 'insertRowAbove': {
      if (rowIndex < 1) return null
      rows.splice(bodyIdx, 0, emptyRow())
      nextRowIndex = rowIndex
      break
    }
    case 'insertRowBelow': {
      const insertAt = rowIndex <= 0 ? 0 : Math.min(rows.length, bodyIdx + 1)
      rows.splice(insertAt, 0, emptyRow())
      nextRowIndex = insertAt + 1
      break
    }
    case 'duplicateRow': {
      if (rowIndex <= 0) {
        rows.splice(0, 0, headers.slice())
        nextRowIndex = 1
      }
      else {
        const src = rows[bodyIdx] ?? emptyRow()
        rows.splice(bodyIdx + 1, 0, src.slice())
        nextRowIndex = rowIndex + 1
      }
      break
    }
    case 'moveRowUp': {
      if (rowIndex <= 1 || bodyIdx >= rows.length) return null
      const tmp = rows[bodyIdx - 1]!
      rows[bodyIdx - 1] = rows[bodyIdx]!
      rows[bodyIdx] = tmp
      nextRowIndex = rowIndex - 1
      break
    }
    case 'moveRowDown': {
      if (rowIndex < 1 || bodyIdx >= rows.length - 1) return null
      const tmp = rows[bodyIdx + 1]!
      rows[bodyIdx + 1] = rows[bodyIdx]!
      rows[bodyIdx] = tmp
      nextRowIndex = rowIndex + 1
      break
    }
    case 'deleteRow': {
      if (rowIndex < 1 || bodyIdx >= rows.length) return null
      rows.splice(bodyIdx, 1)
      nextRowIndex = rows.length === 0 ? 0 : Math.min(rowIndex, rows.length)
      break
    }
    case 'insertColLeft': {
      headers.splice(colIndex, 0, '')
      alignments.splice(colIndex, 0, null)
      for (const row of rows) row.splice(colIndex, 0, '')
      nextColIndex = colIndex
      break
    }
    case 'insertColRight': {
      const insertAt = colIndex + 1
      headers.splice(insertAt, 0, '')
      alignments.splice(insertAt, 0, null)
      for (const row of rows) row.splice(insertAt, 0, '')
      nextColIndex = insertAt
      break
    }
    case 'duplicateCol': {
      const insertAt = colIndex + 1
      headers.splice(insertAt, 0, headers[colIndex] ?? '')
      alignments.splice(insertAt, 0, alignments[colIndex] ?? null)
      for (const row of rows) row.splice(insertAt, 0, row[colIndex] ?? '')
      nextColIndex = insertAt
      break
    }
    case 'moveColLeft': {
      if (colIndex <= 0) return null
      const swap = <T>(arr: T[]): void => {
        const tmp = arr[colIndex - 1]!
        arr[colIndex - 1] = arr[colIndex]!
        arr[colIndex] = tmp
      }
      swap(headers)
      swap(alignments)
      for (const row of rows) swap(row)
      nextColIndex = colIndex - 1
      break
    }
    case 'moveColRight': {
      if (colIndex >= headers.length - 1) return null
      const swap = <T>(arr: T[]): void => {
        const tmp = arr[colIndex + 1]!
        arr[colIndex + 1] = arr[colIndex]!
        arr[colIndex] = tmp
      }
      swap(headers)
      swap(alignments)
      for (const row of rows) swap(row)
      nextColIndex = colIndex + 1
      break
    }
    case 'deleteCol': {
      if (headers.length <= 1) return null
      headers.splice(colIndex, 1)
      alignments.splice(colIndex, 1)
      for (const row of rows) row.splice(colIndex, 1)
      nextColIndex = Math.min(colIndex, headers.length - 1)
      break
    }
    case 'alignLeft': {
      alignments[colIndex] = alignments[colIndex] === 'left' ? null : 'left'
      break
    }
    case 'alignCenter': {
      alignments[colIndex] = alignments[colIndex] === 'center' ? null : 'center'
      break
    }
    case 'alignRight': {
      alignments[colIndex] = alignments[colIndex] === 'right' ? null : 'right'
      break
    }
    case 'sortAsc': {
      if (rows.length <= 1) return null
      rows.sort((a, b) => compareCellsSmart(a[colIndex] ?? '', b[colIndex] ?? '', 1))
      break
    }
    case 'sortDesc': {
      if (rows.length <= 1) return null
      rows.sort((a, b) => compareCellsSmart(a[colIndex] ?? '', b[colIndex] ?? '', -1))
      break
    }
    case 'formatTable': {
      break
    }
  }

  const nextLines = serializeMarkdownTableLines({
    headers,
    alignments,
    rows,
    indent: table.indent,
  })
  const nextText = nextLines.join('\n')

  const keepFocusOutside = target?.rowIndex !== undefined && (
    state.selection.main.head < table.from || state.selection.main.head > table.to
  )

  if (keepFocusOutside) {
    return {
      changes: { from: table.from, to: table.to, insert: nextText },
      userEvent: 'input.table',
    }
  }

  const clampedRow = Math.min(nextRowIndex, rows.length)
  const clampedCol = Math.max(0, Math.min(nextColIndex, headers.length - 1))
  const span = cellContentSpanInLines(nextLines, table.from, clampedRow, clampedCol)

  return {
    changes: { from: table.from, to: table.to, insert: nextText },
    selection: EditorSelection.cursor(span.from),
    userEvent: 'input.table',
  }
}

export function applyMarkdownTableAction(
  view: EditorView,
  action: MarkdownTableAction,
  target?: TableActionTarget,
): boolean {
  const spec = buildTableActionTransaction(view.state, action, target)
  if (spec === null) return false
  view.dispatch(spec)
  return true
}

/**
 * `Tab` inside a Markdown table: jump to the next cell (selecting its text if
 * non-empty). At the last cell of the last row, appends a new empty row and
 * moves the cursor into its first cell.
 */
export function buildTableTabTransaction(state: EditorState, direction: 1 | -1): TransactionSpec | null {
  if (state.readOnly || state.selection.ranges.length !== 1) return null
  const pos = state.selection.main.head
  const table = findMarkdownTableAtPos(state.doc, pos)
  if (table === null) return null

  const { rowIndex, colIndex } = cellAtPosition(state.doc, table, pos)
  const totalBodyRows = table.rows.length

  if (direction === 1) {
    // From delimiter row -> first body row col 0 (or append row if no body rows)
    if (rowIndex === -1) {
      if (totalBodyRows === 0) {
        return buildTableActionTransaction(state, 'insertRowBelow', { pos, rowIndex: 0, colIndex: 0 })
      }
      const span = cellContentSpanInDoc(state.doc, table, 1, 0)
      return {
        selection: span.from === span.to
          ? EditorSelection.cursor(span.from)
          : EditorSelection.range(span.from, span.to),
        userEvent: 'select.table',
      }
    }

    // Same row, next column
    if (colIndex + 1 < table.colCount) {
      const span = cellContentSpanInDoc(state.doc, table, rowIndex, colIndex + 1)
      return {
        selection: span.from === span.to
          ? EditorSelection.cursor(span.from)
          : EditorSelection.range(span.from, span.to),
        userEvent: 'select.table',
      }
    }

    // Next row, first column
    const nextRow = rowIndex + 1
    if (nextRow <= totalBodyRows) {
      const span = cellContentSpanInDoc(state.doc, table, nextRow, 0)
      return {
        selection: span.from === span.to
          ? EditorSelection.cursor(span.from)
          : EditorSelection.range(span.from, span.to),
        userEvent: 'select.table',
      }
    }

    // Last cell of last row -> append a new row and focus its first cell
    const nextRows = [...table.rows.map(r => r.slice()), Array.from({ length: table.colCount }, () => '')]
    const nextLines = serializeMarkdownTableLines({
      headers: table.headers,
      alignments: table.alignments,
      rows: nextRows,
      indent: table.indent,
    })
    const span = cellContentSpanInLines(nextLines, table.from, nextRows.length, 0)
    return {
      changes: { from: table.from, to: table.to, insert: nextLines.join('\n') },
      selection: EditorSelection.cursor(span.from),
      userEvent: 'input.table',
    }
  }

  // direction === -1 (Shift-Tab)
  if (rowIndex === -1) {
    const span = cellContentSpanInDoc(state.doc, table, 0, table.colCount - 1)
    return {
      selection: span.from === span.to
        ? EditorSelection.cursor(span.from)
        : EditorSelection.range(span.from, span.to),
      userEvent: 'select.table',
    }
  }

  if (colIndex > 0) {
    const span = cellContentSpanInDoc(state.doc, table, rowIndex, colIndex - 1)
    return {
      selection: span.from === span.to
        ? EditorSelection.cursor(span.from)
        : EditorSelection.range(span.from, span.to),
      userEvent: 'select.table',
    }
  }

  if (rowIndex > 0) {
    const span = cellContentSpanInDoc(state.doc, table, rowIndex - 1, table.colCount - 1)
    return {
      selection: span.from === span.to
        ? EditorSelection.cursor(span.from)
        : EditorSelection.range(span.from, span.to),
      userEvent: 'select.table',
    }
  }

  // Already at (0, 0): stay put and consume Shift-Tab
  const span = cellContentSpanInDoc(state.doc, table, 0, 0)
  return {
    selection: EditorSelection.cursor(span.from),
    userEvent: 'select.table',
  }
}

export function navigateMarkdownTableNext(view: EditorView): boolean {
  if (view.composing) return false
  const spec = buildTableTabTransaction(view.state, 1)
  if (spec === null) return false
  view.dispatch(spec)
  return true
}

export function navigateMarkdownTablePrev(view: EditorView): boolean {
  if (view.composing) return false
  const spec = buildTableTabTransaction(view.state, -1)
  if (spec === null) return false
  view.dispatch(spec)
  return true
}

/**
 * `Enter` inside a Markdown table:
 * - On an empty last body row: removes that empty row and exits the table onto
 *   a new line below.
 * - Otherwise: inserts a new empty row below the current row and places the
 *   cursor in its first cell.
 */
export function buildTableEnterTransaction(state: EditorState): TransactionSpec | null {
  if (state.readOnly || state.selection.ranges.length !== 1) return null
  const range = state.selection.main
  if (!range.empty) return null

  const table = findMarkdownTableAtPos(state.doc, range.head)
  if (table === null) return null

  const { rowIndex } = cellAtPosition(state.doc, table, range.head)

  // Empty trailing body row -> exit table
  if (rowIndex === table.rows.length && rowIndex >= 1) {
    const lastRow = table.rows[rowIndex - 1]
    if (lastRow !== undefined && lastRow.every(cell => cell.trim() === '')) {
      const remainingRows = table.rows.slice(0, -1)
      const nextLines = serializeMarkdownTableLines({
        headers: table.headers,
        alignments: table.alignments,
        rows: remainingRows,
        indent: table.indent,
      })
      const insert = `${nextLines.join('\n')}\n\n`
      return {
        changes: { from: table.from, to: table.to, insert },
        selection: EditorSelection.cursor(table.from + insert.length),
        userEvent: 'input.table',
      }
    }
  }

  // Insert a new empty row below and focus its first cell
  const insertAt = rowIndex <= 0 ? 0 : Math.min(table.rows.length, rowIndex)
  const nextRows = table.rows.map(r => r.slice())
  nextRows.splice(insertAt, 0, Array.from({ length: table.colCount }, () => ''))
  const nextLines = serializeMarkdownTableLines({
    headers: table.headers,
    alignments: table.alignments,
    rows: nextRows,
    indent: table.indent,
  })
  const span = cellContentSpanInLines(nextLines, table.from, insertAt + 1, 0)
  return {
    changes: { from: table.from, to: table.to, insert: nextLines.join('\n') },
    selection: EditorSelection.cursor(span.from),
    userEvent: 'input.table',
  }
}

export function handleMarkdownTableEnter(view: EditorView): boolean {
  if (view.composing) return false
  const spec = buildTableEnterTransaction(view.state)
  if (spec === null) return false
  view.dispatch(spec)
  return true
}

/**
 * `Shift-Enter` inside a Markdown table cell: inserts `<br>` for multi-line
 * cell content (Obsidian convention).
 */
export function buildTableLineBreakTransaction(state: EditorState): TransactionSpec | null {
  if (state.readOnly || state.selection.ranges.length !== 1) return null
  const range = state.selection.main
  const table = findMarkdownTableAtPos(state.doc, range.from)
  if (table === null) return null
  const { rowIndex } = cellAtPosition(state.doc, table, range.from)
  if (rowIndex === -1) return null

  const br = '<br>'
  return {
    changes: { from: range.from, to: range.to, insert: br },
    selection: EditorSelection.cursor(range.from + br.length),
    userEvent: 'input.table',
  }
}

export function insertMarkdownTableLineBreak(view: EditorView): boolean {
  if (view.composing) return false
  const spec = buildTableLineBreakTransaction(view.state)
  if (spec === null) return false
  view.dispatch(spec)
  return true
}
