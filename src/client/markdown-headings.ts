/**
 * Number Markdown ATX headings (`Mod-Alt-u` / `Cmd+Opt+U`).
 *
 * Scans the document while skipping leading YAML frontmatter and fenced code
 * blocks, strips any existing numeric prefix (`1. `, `2.1. `, `2.1 `), and
 * assigns hierarchical numbers (`1. `, `2.1. `, `2.1.1. `).
 *
 * When a document starts with a single top-level H1 followed by H2+ sections,
 * that H1 is treated as the document title and left unnumbered so the sections
 * start at `1. `, `2. `, …
 */
import type { ChangeSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'

interface HeadingMatch {
  lineIndex: number
  level: number
  indent: string
  hashes: string
  space: string
  rawTitle: string
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const ATX_HEADING_RE = /^( {0,3})(#{1,6})([ \t]+)(.*)$/
const EXISTING_NUMBER_RE = /^\d+(?:\.\d+)*\.?[ \t]+/

function findFrontmatterEnd(lines: readonly string[]): number {
  if (lines.length === 0 || !/^---[ \t]*$/.test(lines[0] ?? '')) return -1
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i] ?? '')) return i
  }
  return -1
}

function scanHeadings(lines: readonly string[]): HeadingMatch[] {
  const headings: HeadingMatch[] = []
  const fmEnd = findFrontmatterEnd(lines)
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  for (let i = fmEnd + 1; i < lines.length; i++) {
    const line = lines[i] ?? ''

    if (inFence) {
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`)
      if (closeRe.test(line)) {
        inFence = false
        fenceChar = ''
        fenceLen = 0
      }
      continue
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? ''
      const info = fenceMatch[2] ?? ''
      const char = marker[0] ?? ''
      // CommonMark: backtick fence info strings cannot contain backticks.
      if (char !== '`' || !info.includes('`')) {
        inFence = true
        fenceChar = char
        fenceLen = marker.length
        continue
      }
    }

    const match = ATX_HEADING_RE.exec(line)
    if (!match) continue

    const indent = match[1] ?? ''
    const hashes = match[2] ?? ''
    const space = match[3] ?? ''
    const rawTitle = match[4] ?? ''
    if (rawTitle.trim() === '') continue

    headings.push({
      lineIndex: i,
      level: hashes.length,
      indent,
      hashes,
      space,
      rawTitle,
    })
  }

  return headings
}

/**
 * Compute numbered replacement lines keyed by 0-based line index.
 */
function computeHeadingUpdates(lines: readonly string[]): Map<number, string> {
  const headings = scanHeadings(lines)
  const updates = new Map<number, string>()
  if (headings.length === 0) return updates

  const h1Count = headings.filter((h) => h.level === 1).length
  const hasDeeper = headings.some((h) => h.level > 1)
  const skipFirstH1 = h1Count === 1 && hasDeeper && headings[0]?.level === 1
  const targetHeadings = skipFirstH1 ? headings.slice(1) : headings
  if (targetHeadings.length === 0) return updates

  let baseLevel = 6
  for (const h of targetHeadings) {
    if (h.level < baseLevel) baseLevel = h.level
  }

  const counters: number[] = []
  for (const h of targetHeadings) {
    const depth = Math.max(0, h.level - baseLevel)
    counters.length = depth + 1
    for (let d = 0; d < depth; d++) {
      if ((counters[d] ?? 0) === 0) counters[d] = 1
    }
    counters[depth] = (counters[depth] ?? 0) + 1

    const stripped = h.rawTitle.replace(EXISTING_NUMBER_RE, '')
    const numbered = `${counters.join('.')}. ${stripped}`
    const nextLine = `${h.indent}${h.hashes}${h.space}${numbered}`
    if (nextLine !== lines[h.lineIndex]) {
      updates.set(h.lineIndex, nextLine)
    }
  }

  return updates
}

/** Pure helper: return the markdown document with numbered headings. */
export function numberMarkdownHeadingsText(source: string): string {
  const lines = source.split('\n')
  const updates = computeHeadingUpdates(lines)
  if (updates.size === 0) return source
  for (const [idx, nextLine] of updates) {
    lines[idx] = nextLine
  }
  return lines.join('\n')
}

/**
 * `Cmd+Opt+U` / `Ctrl+Alt+U`.
 *
 * Match `event.code`, not `event.key`. On macOS, Option rewrites `event.key`
 * (often to `"Dead"`), so a CodeMirror binding of `Mod-Alt-u` never runs and
 * Chrome opens view-source.
 */
export function isNumberHeadingsShortcut(event: Pick<KeyboardEvent, 'code' | 'altKey' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'repeat'>): boolean {
  if (event.repeat || event.shiftKey || !event.altKey) return false
  if (!(event.metaKey || event.ctrlKey)) return false
  return event.code === 'KeyU'
}

/** The open markdown surface should take the shortcut instead of the browser. */
export function markdownSurfaceOwnsHeadingShortcut(
  event: KeyboardEvent,
  surface: HTMLElement | null,
): boolean {
  if (surface === null || !surface.isConnected) return false
  const target = event.target
  if (target instanceof Node && surface.contains(target)) return true
  if (surface.getClientRects().length === 0) return false
  const active = document.activeElement
  if (active instanceof HTMLElement && active !== document.body && surface.contains(active)) return true
  if (active instanceof HTMLElement && active !== document.body) {
    const editable = active.isContentEditable
      || active.tagName === 'INPUT'
      || active.tagName === 'TEXTAREA'
      || active.tagName === 'SELECT'
    if (editable) return false
  }
  return true
}

export interface MarkdownOutlineEntry {
  level: number
  text: string
  /** 1-based line number in the markdown document. */
  lineNumber: number
}

/**
 * Strip optional ATX closing hashes and lightweight inline markdown markers
 * so outline entries match what the rendered preview shows.
 */
function cleanHeadingText(rawTitle: string): string {
  return rawTitle
    .replace(/[ \t]+#+[ \t]*$/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/~~(.*?)~~/g, '$1')
    .trim()
}

/** Extract outline entries from markdown source text or lines. */
export function extractMarkdownOutline(source: string | readonly string[]): MarkdownOutlineEntry[] {
  const lines = typeof source === 'string' ? source.split(/\r?\n/) : source
  const entries: MarkdownOutlineEntry[] = []
  for (const heading of scanHeadings(lines)) {
    const text = cleanHeadingText(heading.rawTitle)
    if (text === '') continue
    entries.push({
      level: heading.level,
      text,
      lineNumber: heading.lineIndex + 1,
    })
  }
  return entries
}

/** CodeMirror command: number all markdown headings in-place. */
export function numberMarkdownHeadings(view: EditorView): boolean {
  const doc = view.state.doc
  const lines: string[] = []
  for (let i = 1; i <= doc.lines; i++) {
    lines.push(doc.line(i).text)
  }

  const updates = computeHeadingUpdates(lines)
  if (updates.size > 0) {
    const changes: ChangeSpec[] = []
    for (const [idx, nextLine] of updates) {
      const line = doc.line(idx + 1)
      changes.push({ from: line.from, to: line.to, insert: nextLine })
    }
    view.dispatch({ changes })
  }
  return true
}
