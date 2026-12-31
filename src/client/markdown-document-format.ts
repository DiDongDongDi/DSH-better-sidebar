/**
 * Lightweight, deterministic Markdown document formatter for manual save
 * (Cmd/Ctrl+S) in the text editor.
 *
 * Design goals:
 * - Zero external runtime dependencies (bundled cleanly into client-editor).
 * - Strict idempotence: `formatMarkdownDocument(formatMarkdownDocument(x)) === formatMarkdownDocument(x)`.
 * - Preserve fenced code blocks, math blocks (`$$`), YAML/TOML frontmatter,
 *   inline code spans, and Obsidian-style `#tag` tokens verbatim.
 */

const FRONTMATTER_OPEN_RE = /^(---|\+\+\+)\s*$/
const FENCE_OPEN_RE = /^(\s*(?:>\s*)*)(`{3,}|~{3,})(.*)$/
const MATH_FENCE_RE = /^\s*\$\$\s*$/
const ATX_HEADING_RE = /^(#{1,6})([ \t]+)(.*)$/
const THEMATIC_BREAK_RE = /^\s*(?:-\s*){3,}$|^\s*(?:\*\s*){3,}$|^\s*(?:_\s*){3,}$/
const TASK_LIST_RE = /^(\s*)([-*+])[ \t]+\[([ xX])\]([ \t]+)(.*)$/
const UNORDERED_LIST_RE = /^(\s*)([-*+])([ \t]+)(.*)$/
const ORDERED_LIST_RE = /^(\s*)(\d+[.)])([ \t]+)(.*)$/
const TABLE_SEP_RE = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/

/**
 * Split a GFM table row into trimmed cells while respecting escaped `\|`
 * and inline code spans (`` `...` ``).
 */
function splitTableRow(line: string): string[] {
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

function formatTableSeparatorCell(raw: string): string {
  const s = raw.trim()
  const left = s.startsWith(':')
  const right = s.endsWith(':')
  if (left && right)
    return ':---:'
  if (left)
    return ':---'
  if (right)
    return '---:'
  return '---'
}

function isTableCandidateLine(line: string): boolean {
  return line.includes('|') && line.trim() !== ''
}

function isTableSeparatorLine(line: string): boolean {
  if (!line.includes('|') || !line.includes('-'))
    return false
  return TABLE_SEP_RE.test(line)
}

function formatTableBlock(lines: string[]): string[] {
  const headerCells = splitTableRow(lines[0] ?? '')
  const sepCells = splitTableRow(lines[1] ?? '')
  const colCount = Math.max(headerCells.length, sepCells.length)

  const padRow = (cells: string[]): string[] => {
    const out = cells.slice(0, colCount)
    while (out.length < colCount)
      out.push('')
    return out
  }

  const formatted: string[] = []
  formatted.push(`| ${padRow(headerCells).join(' | ')} |`)
  const normSep = padRow(sepCells).map(c => (c === '' ? '---' : formatTableSeparatorCell(c)))
  formatted.push(`| ${normSep.join(' | ')} |`)

  for (let i = 2; i < lines.length; i++) {
    const rowCells = padRow(splitTableRow(lines[i] ?? ''))
    formatted.push(`| ${rowCells.join(' | ')} |`)
  }
  return formatted
}

/**
 * Strip trailing whitespace from a normal Markdown line, preserving a
 * deliberate two-space hard line break (`  `).
 */
function trimTrailingWhitespace(line: string): string {
  if (line.trim() === '')
    return ''
  const match = line.match(/[ \t]+$/)
  if (match === null)
    return line
  const trailing = match[0]
  const body = line.slice(0, line.length - trailing.length)
  // Preserve explicit Markdown hard line break (2+ trailing spaces, no tabs).
  if (trailing.length >= 2 && !trailing.includes('\t'))
    return `${body}  `
  return body
}

function formatBlockquoteLine(line: string): string {
  // Parse leading blockquote markers (`>` with optional spaces).
  let rest = line.trimStart()
  let depth = 0
  while (rest.startsWith('>')) {
    depth++
    rest = rest.slice(1)
    if (rest.startsWith(' ') || rest.startsWith('\t'))
      rest = rest.slice(1)
  }
  const prefix = Array.from({ length: depth }, () => '>').join(' ')
  const cleaned = trimTrailingWhitespace(rest.replace(/^[ \t]+/, ''))
  if (cleaned === '')
    return prefix
  return `${prefix} ${formatInlineBlockPrefix(cleaned)}`
}

const INDENT_SPACES = '    '
const TAB_WIDTH = 4

function leadingIndentCols(ws: string): number {
  let col = 0
  for (let i = 0; i < ws.length; i++) {
    if (ws[i] === '\t')
      col += TAB_WIDTH - (col % TAB_WIDTH)
    else
      col += 1
  }
  return col
}

function formatInlineBlockPrefix(line: string, indentOverride?: string, orderedNumOverride?: string): string {
  const heading = line.match(ATX_HEADING_RE)
  if (heading !== null) {
    const hashes = heading[1] ?? '#'
    const content = (heading[3] ?? '').trim()
    return content === '' ? hashes : `${hashes} ${content}`
  }

  const task = line.match(TASK_LIST_RE)
  if (task !== null) {
    const indent = indentOverride ?? (task[1] ?? '')
    const marker = task[2] ?? '-'
    const check = (task[3] ?? ' ').toLowerCase()
    const rest = task[5] ?? ''
    return `${indent}${marker} [${check}] ${trimTrailingWhitespace(rest)}`
  }

  const ul = line.match(UNORDERED_LIST_RE)
  if (ul !== null) {
    const indent = indentOverride ?? (ul[1] ?? '')
    const marker = ul[2] ?? '-'
    const rest = ul[4] ?? ''
    return `${indent}${marker} ${trimTrailingWhitespace(rest)}`
  }

  const ol = line.match(ORDERED_LIST_RE)
  if (ol !== null) {
    const indent = indentOverride ?? (ol[1] ?? '')
    const num = orderedNumOverride ?? (ol[2] ?? '1.')
    const rest = ol[4] ?? ''
    return `${indent}${num} ${trimTrailingWhitespace(rest)}`
  }

  return trimTrailingWhitespace(line)
}

interface MatchedListLine {
  indent: string
  ordered: boolean
  delimiter: '.' | ')'
}

function matchListLine(line: string): MatchedListLine | null {
  const task = line.match(TASK_LIST_RE)
  if (task !== null)
    return { indent: task[1] ?? '', ordered: false, delimiter: '.' }
  const ul = line.match(UNORDERED_LIST_RE)
  if (ul !== null)
    return { indent: ul[1] ?? '', ordered: false, delimiter: '.' }
  const ol = line.match(ORDERED_LIST_RE)
  if (ol !== null) {
    const marker = ol[2] ?? '1.'
    return {
      indent: ol[1] ?? '',
      ordered: true,
      delimiter: marker.endsWith(')') ? ')' : '.',
    }
  }
  return null
}

function detectEol(text: string): '\r\n' | '\n' {
  let crlf = 0
  let lf = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      if (i > 0 && text[i - 1] === '\r')
        crlf++
      else
        lf++
    }
  }
  return crlf > 0 && crlf >= lf ? '\r\n' : '\n'
}

function pushBlankIfNeeded(out: string[]): void {
  if (out.length > 0 && out[out.length - 1] !== '')
    out.push('')
}

/**
 * Format a Markdown document string.
 * Returns the formatted string (preserving the dominant line-ending style).
 */
export function formatMarkdownDocument(text: string): string {
  if (text.trim() === '')
    return ''

  const eol = detectEol(text)
  const rawLines = text.replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []

  let i = 0

  // 1. Preserve leading YAML (`---`) or TOML (`+++`) frontmatter verbatim.
  const firstLine = rawLines[0] ?? ''
  if (rawLines.length > 0 && FRONTMATTER_OPEN_RE.test(firstLine)) {
    const fence = firstLine.trim()
    let endIdx = -1
    for (let j = 1; j < rawLines.length; j++) {
      const candidate = (rawLines[j] ?? '').trim()
      if (candidate === fence || (fence === '---' && candidate === '...')) {
        endIdx = j
        break
      }
    }
    if (endIdx !== -1) {
      for (let j = 0; j <= endIdx; j++)
        out.push(rawLines[j] ?? '')
      i = endIdx + 1
      // Skip blank lines right after frontmatter; a single blank line will be
      // inserted if there is body content below.
      while (i < rawLines.length && (rawLines[i] ?? '').trim() === '')
        i++
      if (i < rawLines.length)
        out.push('')
    }
  }

  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  let fenceQuoteDepth = 0
  let inMath = false
  let listIndentStack: number[] = []
  let orderedCounters: number[] = []
  const resetListState = (): void => {
    listIndentStack = []
    orderedCounters = []
  }

  const countQuoteDepth = (prefix: string): number => {
    let depth = 0
    for (const ch of prefix) {
      if (ch === '>')
        depth++
    }
    return depth
  }

  while (i < rawLines.length) {
    const line = rawLines[i] ?? ''
    const nextLine = i + 1 < rawLines.length ? (rawLines[i + 1] ?? '') : undefined

    // 2. Inside fenced code block: keep verbatim until matching closing fence.
    if (inFence) {
      out.push(line)
      const closeMatch = line.match(FENCE_OPEN_RE)
      if (closeMatch !== null) {
        const closePrefix = closeMatch[1] ?? ''
        const closeMarker = closeMatch[2] ?? ''
        const closeRest = closeMatch[3] ?? ''
        if (
          closeMarker[0] === fenceChar
          && closeMarker.length >= fenceLen
          && closeRest.trim() === ''
          && countQuoteDepth(closePrefix) === fenceQuoteDepth
        ) {
          inFence = false
          if (fenceQuoteDepth === 0 && nextLine !== undefined && nextLine.trim() !== '')
            out.push('')
        }
      }
      i++
      continue
    }

    // 3. Inside block math (`$$`): keep verbatim until closing `$$`.
    if (inMath) {
      out.push(line)
      if (MATH_FENCE_RE.test(line)) {
        inMath = false
        if (nextLine !== undefined && nextLine.trim() !== '')
          out.push('')
      }
      i++
      continue
    }

    // 4. Blank lines: collapse multiple consecutive blank lines into one.
    if (line.trim() === '') {
      pushBlankIfNeeded(out)
      i++
      continue
    }

    // 5. Fenced code block start.
    const fenceOpen = line.match(FENCE_OPEN_RE)
    if (fenceOpen !== null) {
      resetListState()
      const openPrefix = fenceOpen[1] ?? ''
      const openMarker = fenceOpen[2] ?? '```'
      fenceQuoteDepth = countQuoteDepth(openPrefix)
      if (fenceQuoteDepth === 0)
        pushBlankIfNeeded(out)
      inFence = true
      fenceChar = openMarker[0] ?? '`'
      fenceLen = openMarker.length
      out.push(line.replace(/[ \t]+$/, ''))
      i++
      continue
    }

    // 6. Block math start (`$$` on its own line).
    if (MATH_FENCE_RE.test(line)) {
      resetListState()
      pushBlankIfNeeded(out)
      inMath = true
      out.push('$$')
      i++
      continue
    }

    // 7. GFM table block.
    if (
      nextLine !== undefined
      && isTableCandidateLine(line)
      && isTableSeparatorLine(nextLine)
    ) {
      resetListState()
      const tableLines: string[] = [line, nextLine]
      let j = i + 2
      while (j < rawLines.length) {
        const candidate = rawLines[j] ?? ''
        if (!isTableCandidateLine(candidate))
          break
        tableLines.push(candidate)
        j++
      }
      pushBlankIfNeeded(out)
      out.push(...formatTableBlock(tableLines))
      if (j < rawLines.length && (rawLines[j] ?? '').trim() !== '')
        out.push('')
      i = j
      continue
    }

    // 8. Blockquote line.
    if (/^\s*>/.test(line)) {
      resetListState()
      out.push(formatBlockquoteLine(line))
      i++
      continue
    }

    // 9. ATX heading (`# ` .. `###### `). Only normalize when there is already
    // whitespace after `#` so Obsidian `#tag` tokens are never altered.
    const headingMatch = line.match(ATX_HEADING_RE)
    if (headingMatch !== null) {
      resetListState()
      pushBlankIfNeeded(out)
      const hashes = headingMatch[1] ?? '#'
      const content = (headingMatch[3] ?? '').trim()
      out.push(content === '' ? hashes : `${hashes} ${content}`)
      if (nextLine !== undefined && nextLine.trim() !== '')
        out.push('')
      i++
      continue
    }

    // 10. Thematic break (`---`, `***`, `___`) when preceded by blank/start
    // (avoiding Setext heading underlines).
    if (THEMATIC_BREAK_RE.test(line) && (out.length === 0 || out[out.length - 1] === '')) {
      resetListState()
      pushBlankIfNeeded(out)
      out.push(line.trim())
      if (nextLine !== undefined && nextLine.trim() !== '')
        out.push('')
      i++
      continue
    }

    // 11. Lists & normal paragraphs.
    const listMatch = matchListLine(line)
    if (listMatch !== null) {
      const cols = leadingIndentCols(listMatch.indent)
      while (listIndentStack.length > 0 && (listIndentStack[listIndentStack.length - 1] ?? 0) > cols) {
        listIndentStack.pop()
        orderedCounters.pop()
      }
      if (listIndentStack.length === 0 || (listIndentStack[listIndentStack.length - 1] ?? 0) < cols) {
        listIndentStack.push(cols)
        orderedCounters.push(0)
      }
      const depth = listIndentStack.length - 1
      let orderedNumOverride: string | undefined
      if (listMatch.ordered) {
        const nextNum = (orderedCounters[depth] ?? 0) + 1
        orderedCounters[depth] = nextNum
        orderedNumOverride = `${nextNum}${listMatch.delimiter}`
      }
      else {
        orderedCounters[depth] = 0
      }
      out.push(formatInlineBlockPrefix(line, INDENT_SPACES.repeat(depth), orderedNumOverride))
      i++
      continue
    }

    if (listIndentStack.length > 0) {
      const leadingWs = line.match(/^[ \t]*/)?.[0] ?? ''
      const cols = leadingIndentCols(leadingWs)
      if (cols > 0) {
        const depth = listIndentStack.length
        out.push(`${INDENT_SPACES.repeat(depth)}${trimTrailingWhitespace(line.slice(leadingWs.length))}`)
        i++
        continue
      }
      resetListState()
    }

    out.push(formatInlineBlockPrefix(line))
    i++
  }

  // Trim leading and trailing blank lines.
  while (out.length > 0 && out[0] === '')
    out.shift()
  while (out.length > 0 && out[out.length - 1] === '')
    out.pop()

  if (out.length === 0)
    return ''

  return `${out.join(eol)}${eol}`
}

/**
 * Map a character offset from `oldText` to an approximate equivalent offset in
 * `newText` by preserving the 1-based line number and column (clamped to the
 * new document bounds).
 */
export function mapOffsetAfterFormat(oldText: string, newText: string, oldOffset: number): number {
  const clamped = Math.max(0, Math.min(oldOffset, oldText.length))
  let line = 0
  let col = 0
  for (let i = 0; i < clamped; i++) {
    if (oldText[i] === '\n') {
      line++
      col = 0
    }
    else {
      col++
    }
  }

  const newLines = newText.split('\n')
  const targetLine = Math.min(line, Math.max(0, newLines.length - 1))
  let offset = 0
  for (let i = 0; i < targetLine; i++)
    offset += (newLines[i]?.length ?? 0) + 1
  const targetCol = Math.min(col, newLines[targetLine]?.length ?? 0)
  return Math.min(newText.length, offset + targetCol)
}
