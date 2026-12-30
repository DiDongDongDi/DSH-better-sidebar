/**
 * Obsidian-style live preview for the markdown editor.
 *
 * The document stays the markdown source. The line (or atomic block) the
 * cursor is on shows that source; every other line hides its syntax markers
 * and is styled as rendered text. Blocks that cannot be faked with CSS
 * (fences, tables, images, raw HTML, rules, a leading YAML frontmatter)
 * become widgets until the cursor enters them, at which point the source
 * comes back and can be edited in place.
 *
 * Decorations are rebuilt from the GFM syntax tree for the visible range, so
 * typing only restyles what is on screen. Mermaid diagrams are rendered by
 * the existing mermaid chunk (fetched on first use); until it arrives, and
 * if it cannot load, the fence shows its source inside the code widget.
 */
import { Compartment, EditorState, StateField, type Extension, type Range } from '@codemirror/state'
import { syntaxTree } from '@codemirror/language'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
} from '@codemirror/view'
import DOMPurify from 'dompurify'
import { markdownFrontmatterSpan } from './editor/markdown-frontmatter.ts'
import { extractMarkdownOutline } from './markdown-headings.ts'
import { githubHeadingSlug } from './editor/markdown-navigation.ts'
import { loadChunk } from './shell/chunk-loader.ts'
import { orderedListMarkerForDepth } from './markdown-list.ts'
import { applyMarkdownTableAction } from './markdown-table.ts'
import { sanitizeSvg } from './editor/mermaid-sanitize.ts'
import { isDarkScheme } from './shell/theme.ts'
import { t } from './locales/index.ts'

/** The slice of a Lezer node this file walks. Typed locally so the editor
 *  chunk does not take a direct dependency on `@lezer/common`. */
interface MdNode {
  name: string
  from: number
  to: number
  parent: MdNode | null
  firstChild: MdNode | null
  nextSibling: MdNode | null
}

/** What the editor tells the preview about the open file. Read at rebuild
 *  time, so a settings change reconfigures the compartment rather than
 *  closing over a stale resolver. */
export interface MarkdownLiveHost {
  /** A displayable URL for one image destination, or undefined to show alt. */
  resolveImage(destination: string): string | undefined
  /** Rewrite one `![[embed]]` the way the rendered preview does. The default
   *  leaves wiki embeds as source. */
  rewriteWiki?(source: string): string
  /** Open a local file link (such as an embedded `.html` page) in the sidebar. */
  openFile?(destination: string): void
}

const ATOMIC = new Set([
  'FencedCode', 'CodeBlock', 'Table', 'HTMLBlock', 'Image', 'HorizontalRule', 'CommentBlock',
])

const HEADING: Record<string, string> = {
  ATXHeading1: 'cm-live-h1',
  ATXHeading2: 'cm-live-h2',
  ATXHeading3: 'cm-live-h3',
  ATXHeading4: 'cm-live-h4',
  ATXHeading5: 'cm-live-h5',
  ATXHeading6: 'cm-live-h6',
  SetextHeading1: 'cm-live-h1',
  SetextHeading2: 'cm-live-h2',
}

const STYLE: Record<string, string> = {
  Emphasis: 'cm-live-em',
  StrongEmphasis: 'cm-live-strong',
  Strikethrough: 'cm-live-strike',
  InlineCode: 'cm-live-code',
  Link: 'cm-live-link',
  Autolink: 'cm-live-link',
}

interface Span { from: number; to: number }

interface ReplaceSpec { from: number; to: number; deco: Decoration }

/** Lines the selection touches. Those lines (and any atomic block they sit
 *  in) stay as source; everything else is rendered. */
function activeLines(state: EditorState): Set<number> {
  const lines = new Set<number>()
  for (const range of state.selection.ranges) {
    const start = state.doc.lineAt(range.from).number
    const end = state.doc.lineAt(range.to).number
    for (let number = start; number <= end; number += 1) lines.add(number)
  }
  return lines
}

function hitsActive(state: EditorState, from: number, to: number, active: Set<number>): boolean {
  if (to <= from) return active.has(state.doc.lineAt(Math.min(from, state.doc.length)).number)
  const start = state.doc.lineAt(from).number
  const end = state.doc.lineAt(to - 1).number
  for (let number = start; number <= end; number += 1) {
    if (active.has(number)) return true
  }
  return false
}

function lineSpan(state: EditorState, from: number, to: number): Span {
  const start = state.doc.lineAt(from).from
  const end = state.doc.lineAt(Math.max(from, to - 1)).to
  return { from: start, to: Math.max(end, start) }
}

function childrenOf(node: MdNode): MdNode[] {
  const out: MdNode[] = []
  for (let child = node.firstChild; child !== null; child = child.nextSibling) out.push(child)
  return out
}

function insideCode(state: EditorState, pos: number): boolean {
  let node: MdNode | null = syntaxTree(state).resolveInner(pos, 1) as unknown as MdNode
  for (let guard = 0; node !== null && guard < 32; guard += 1) {
    if (node.name === 'FencedCode' || node.name === 'CodeBlock' || node.name === 'InlineCode') return true
    node = node.parent
  }
  return false
}

function subtract(span: Span, holes: readonly Span[]): Span[] {
  let parts: Span[] = [span]
  for (const hole of holes) {
    const next: Span[] = []
    for (const part of parts) {
      if (hole.to <= part.from || hole.from >= part.to) {
        next.push(part)
        continue
      }
      if (hole.from > part.from) next.push({ from: part.from, to: hole.from })
      if (hole.to < part.to) next.push({ from: hole.to, to: part.to })
    }
    parts = next
  }
  return parts.filter(part => part.to > part.from)
}

function inactiveParts(state: EditorState, span: Span, active: Set<number>): Span[] {
  const out: Span[] = []
  if (span.to <= span.from) return out
  let line = state.doc.lineAt(span.from)
  for (;;) {
    const from = Math.max(span.from, line.from)
    const to = Math.min(span.to, line.to)
    if (to > from && !active.has(line.number)) out.push({ from, to })
    if (line.to >= span.to || line.number >= state.doc.lines) break
    line = state.doc.line(line.number + 1)
  }
  return out
}

class CollapseWidget extends WidgetType {
  override eq(other: WidgetType): boolean { return other instanceof CollapseWidget }
  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-live-collapsed'
    return span
  }
}

class MetaWidget extends WidgetType {
  override eq(other: WidgetType): boolean { return other instanceof MetaWidget }
  toDOM(): HTMLElement {
    const div = document.createElement('div')
    div.className = 'cm-live-meta'
    div.textContent = t('liveFrontmatter')
    return div
  }
}

class RuleWidget extends WidgetType {
  override eq(other: WidgetType): boolean { return other instanceof RuleWidget }
  toDOM(): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'cm-live-hr-wrap'
    const hr = document.createElement('hr')
    hr.className = 'cm-live-hr'
    wrap.append(hr)
    return wrap
  }
}

class TaskWidget extends WidgetType {
  constructor(readonly checked: boolean, readonly pos: number) { super() }
  override eq(other: WidgetType): boolean {
    return other instanceof TaskWidget && other.checked === this.checked && other.pos === this.pos
  }
  toDOM(view: EditorView): HTMLElement {
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.checked = this.checked
    input.className = 'cm-live-task'
    input.setAttribute('aria-label', t('livePreview'))
    input.addEventListener('mousedown', (event) => { event.preventDefault() })
    input.addEventListener('change', () => {
      const mark = view.state.sliceDoc(this.pos, this.pos + 1)
      if (mark !== ' ' && mark !== 'x' && mark !== 'X') return
      view.dispatch({
        changes: { from: this.pos, to: this.pos + 1, insert: this.checked ? ' ' : 'x' },
      })
    })
    return input
  }
  override ignoreEvent(): boolean { return true }
}

class BulletWidget extends WidgetType {
  override eq(other: WidgetType): boolean { return other instanceof BulletWidget }
  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-live-bullet'
    span.textContent = '•'
    return span
  }
}

class OrderedMarkWidget extends WidgetType {
  constructor(readonly text: string) { super() }
  override eq(other: WidgetType): boolean {
    return other instanceof OrderedMarkWidget && other.text === this.text
  }
  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-live-ordered-marker'
    span.textContent = this.text
    return span
  }
}

/**
 * The display marker for an ordered item's `ListMark`: the ordinal counts
 * from the list's first authored number (like the rendered preview), and
 * the style cycles decimal → alpha → roman by list depth — the live twin
 * of the `.editorMd` preview rules in sidebar.module.css. The source keeps
 * its authored numeric marker; only inactive lines swap in this widget.
 */
function orderedMarkerText(state: EditorState, node: MdNode): string | null {
  const listItem = node.parent
  const list = listItem?.parent
  if (listItem === null || listItem === undefined || list === null || list === undefined) return null
  if (list.name !== 'OrderedList') return null
  const match = /^(\d+)([.)])$/.exec(state.sliceDoc(node.from, node.to).trim())
  if (match === null) return null
  const delimiter = match[2] === ')' ? ')' : '.'
  let depth = 0
  for (let ancestor: MdNode | null = list; ancestor !== null; ancestor = ancestor.parent) {
    if (ancestor.name === 'OrderedList' || ancestor.name === 'BulletList') depth += 1
  }
  const items = childrenOf(list).filter(child => child.name === 'ListItem')
  const index = items.findIndex(child => child.from === listItem.from)
  if (index < 0) return null
  let start = 1
  const firstMark = items[0] === undefined
    ? undefined
    : childrenOf(items[0]).find(child => child.name === 'ListMark')
  if (firstMark !== undefined) {
    const first = /^(\d+)/.exec(state.sliceDoc(firstMark.from, firstMark.to).trim())
    if (first !== null) start = Number(first[1])
  }
  return orderedListMarkerForDepth(start + index, depth, delimiter)
}

const IMAGE_RESIZE_MIN_WIDTH = 48
const IMAGE_RESIZE_CORNERS = ['nw', 'ne', 'sw', 'se'] as const

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/"/gu, '&quot;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
}

function unescapeHtmlAttr(value: string): string {
  return value
    .replace(/&quot;/gu, '"')
    .replace(/&#39;/gu, '\'')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&amp;/gu, '&')
}

export function parseHtmlImageTag(raw: string): { alt: string; dest: string; width?: number } | null {
  const trimmed = raw.trim()
  const tagMatch = /^<img\b([^>]*?)\/?>$/iu.exec(trimmed)
  if (tagMatch === null) return null
  const attrs = tagMatch[1] ?? ''
  const attrRe = /([a-z][a-z0-9-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/giu
  let dest = ''
  let alt = ''
  let width: number | undefined
  let match: RegExpExecArray | null
  while ((match = attrRe.exec(attrs)) !== null) {
    const key = (match[1] ?? '').toLowerCase()
    const val = unescapeHtmlAttr(match[2] ?? match[3] ?? match[4] ?? '').trim()
    if (key === 'src') {
      dest = val
    } else if (key === 'alt') {
      alt = val
    } else if (key === 'width') {
      const px = /^(\d+(?:\.\d+)?)(?:px)?$/iu.exec(val)
      if (px !== null) {
        const parsed = Math.round(Number(px[1]))
        if (Number.isFinite(parsed) && parsed > 0) width = parsed
      }
    }
  }
  if (dest === '') return null
  return width !== undefined ? { alt, dest, width } : { alt, dest }
}

const OBSIDIAN_SIZE_RE = /^(\d+)(?:x\d+)?$/iu

function parseObsidianSizeWidth(value: string): number | undefined {
  const match = OBSIDIAN_SIZE_RE.exec(value.trim())
  if (match === null) return undefined
  const parsed = Number(match[1])
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

export function parseWikiImageWidth(raw: string): number | undefined {
  const match = /^!\[\[([^\][\n]+)\]\]$/u.exec(raw.trim())
  if (match === null) return undefined
  const parts = (match[1] ?? '').split('|')
  if (parts.length < 2) return undefined
  return parseObsidianSizeWidth(parts[parts.length - 1] ?? '')
}

function parseMarkdownImageAltAndWidth(rawAlt: string): { alt: string; width?: number } {
  const pipe = rawAlt.lastIndexOf('|')
  if (pipe !== -1) {
    const width = parseObsidianSizeWidth(rawAlt.slice(pipe + 1))
    if (width !== undefined) {
      return { alt: rawAlt.slice(0, pipe).trim(), width }
    }
  }
  const directWidth = parseObsidianSizeWidth(rawAlt)
  if (directWidth !== undefined) {
    return { alt: '', width: directWidth }
  }
  return { alt: rawAlt }
}

export function serializeResizedImage(
  raw: string,
  dest: string,
  alt: string,
  width: number,
): string {
  const clamped = Math.max(IMAGE_RESIZE_MIN_WIDTH, Math.round(width))
  const trimmed = raw.trim()

  const wikiMatch = /^!\[\[([^\][\n]+)\]\]$/u.exec(trimmed)
  if (wikiMatch !== null) {
    const parts = (wikiMatch[1] ?? '').split('|')
    if (parts.length >= 2 && parseObsidianSizeWidth(parts[parts.length - 1] ?? '') !== undefined) {
      parts[parts.length - 1] = String(clamped)
    } else {
      parts.push(String(clamped))
    }
    return `![[${parts.join('|')}]]`
  }

  const mdMatch = /^!\[([^\]\n]*)\](\([\s\S]*\))$/u.exec(trimmed)
  if (mdMatch !== null) {
    const rawAlt = mdMatch[1] ?? ''
    const suffix = mdMatch[2] ?? ''
    const pipe = rawAlt.lastIndexOf('|')
    let nextAlt: string
    if (pipe !== -1 && parseObsidianSizeWidth(rawAlt.slice(pipe + 1)) !== undefined) {
      nextAlt = `${rawAlt.slice(0, pipe)}|${clamped}`
    } else if (rawAlt.trim() === '' || parseObsidianSizeWidth(rawAlt) !== undefined) {
      nextAlt = String(clamped)
    } else {
      nextAlt = `${rawAlt}|${clamped}`
    }
    return `![${nextAlt}]${suffix}`
  }

  if (/^<img\b[^>]*?\/?>$/iu.test(trimmed)) {
    let next = trimmed.replace(/\s+height\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/giu, '')
    if (/\swidth\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/iu.test(next)) {
      next = next.replace(/(\swidth\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/iu, `$1"${clamped}"`)
    } else {
      next = next.replace(/\s*(\/?>)$/u, ` width="${clamped}" $1`)
    }
    return next
  }
  const srcAttr = `src="${escapeHtmlAttr(dest)}"`
  const altAttr = alt !== '' ? ` alt="${escapeHtmlAttr(alt)}"` : ''
  return `<img ${srcAttr}${altAttr} width="${clamped}" />`
}

class ImageWidget extends WidgetType {
  constructor(
    readonly src: string | undefined,
    readonly alt: string,
    readonly block: boolean,
    readonly width?: number,
    readonly from?: number,
    readonly to?: number,
    readonly rawDest?: string,
  ) { super() }

  override eq(other: WidgetType): boolean {
    return other instanceof ImageWidget
      && other.src === this.src
      && other.alt === this.alt
      && other.block === this.block
      && other.width === this.width
      && other.from === this.from
      && other.to === this.to
      && other.rawDest === this.rawDest
  }

  override ignoreEvent(event: Event): boolean {
    const target = event.target
    if (typeof Element !== 'undefined' && target instanceof Element) {
      if (target.closest('.cm-live-image-handle') !== null) return true
      if (target.closest('.cm-live-image-frame.is-resizing') !== null) return true
    }
    return false
  }

  toDOM(view?: EditorView): HTMLElement {
    let content: HTMLElement
    if (this.src === undefined) {
      const span = document.createElement('span')
      span.className = 'cm-live-image-alt'
      span.textContent = this.alt === '' ? t('liveImageMissing') : this.alt
      content = span
    } else {
      const frame = document.createElement('span')
      frame.className = this.block ? 'cm-live-image-frame' : 'cm-live-image-frame cm-live-image-frame-inline'

      const img = document.createElement('img')
      img.className = this.block ? 'cm-live-image' : 'cm-live-image cm-live-image-inline'
      img.alt = this.alt
      img.src = this.src
      img.draggable = false
      if (this.width !== undefined) {
        img.style.width = `${this.width}px`
        img.style.height = 'auto'
      }
      if (view !== undefined) {
        const remeasure = (): void => { view.requestMeasure() }
        img.addEventListener('load', remeasure)
        img.addEventListener('error', remeasure)
      }
      frame.append(img)

      const canResize = view !== undefined
        && view.state !== undefined
        && !view.state.readOnly
        && this.from !== undefined
        && this.to !== undefined
        && this.rawDest !== undefined

      if (canResize) {
        const badge = document.createElement('span')
        badge.className = 'cm-live-image-size-badge'
        frame.append(badge)

        const from = this.from!
        const to = this.to!
        const rawDest = this.rawDest!
        const alt = this.alt

        for (const corner of IMAGE_RESIZE_CORNERS) {
          const handle = document.createElement('span')
          handle.className = `cm-live-image-handle cm-live-image-handle-${corner}`
          handle.dataset.corner = corner
          handle.addEventListener('mousedown', (event) => {
            if (event.button !== 0) return
            event.preventDefault()
            event.stopPropagation()

            const rect = img.getBoundingClientRect()
            const startWidth = rect.width > 0 ? rect.width : (this.width ?? img.naturalWidth ?? 320)
            const startX = event.clientX
            const containerWidth = view.contentDOM.clientWidth > 0
              ? Math.max(IMAGE_RESIZE_MIN_WIDTH, view.contentDOM.clientWidth - 16)
              : 1600
            const isLeft = corner === 'nw' || corner === 'sw'
            let currentWidth = Math.round(startWidth)

            frame.classList.add('is-resizing')
            badge.textContent = `${currentWidth}px`

            const onMove = (moveEvent: MouseEvent): void => {
              const delta = isLeft ? (startX - moveEvent.clientX) : (moveEvent.clientX - startX)
              currentWidth = Math.round(Math.min(containerWidth, Math.max(IMAGE_RESIZE_MIN_WIDTH, startWidth + delta)))
              img.style.width = `${currentWidth}px`
              img.style.height = 'auto'
              badge.textContent = `${currentWidth}px`
            }

            const finish = (): void => {
              window.removeEventListener('mousemove', onMove)
              window.removeEventListener('mouseup', finish)
              window.removeEventListener('blur', finish)
              frame.classList.remove('is-resizing')

              if (currentWidth === Math.round(startWidth)) return
              if (from < 0 || to > view.state.doc.length || from >= to) return
              const currentRaw = view.state.sliceDoc(from, to)
              const updated = serializeResizedImage(currentRaw, rawDest, alt, currentWidth)
              if (updated !== currentRaw) {
                view.dispatch({ changes: { from, to, insert: updated } })
                view.requestMeasure()
              }
            }

            window.addEventListener('mousemove', onMove)
            window.addEventListener('mouseup', finish)
            window.addEventListener('blur', finish)
          })
          frame.append(handle)
        }
      }

      content = frame
    }
    if (!this.block) return content
    const wrap = document.createElement('div')
    wrap.className = 'cm-live-image-wrap'
    wrap.append(content)
    return wrap
  }
}

class WikiFileLinkWidget extends WidgetType {
  constructor(
    readonly path: string,
    readonly label: string,
    readonly host: MarkdownLiveHost,
  ) { super() }
  override eq(other: WidgetType): boolean {
    return other instanceof WikiFileLinkWidget && other.path === this.path && other.label === this.label
  }
  override ignoreEvent(): boolean { return true }
  toDOM(): HTMLElement {
    const a = document.createElement('a')
    a.className = 'cm-live-link cm-live-wiki-file'
    a.href = '#'
    a.textContent = this.label || this.path
    a.title = this.path
    a.dataset.filePath = this.path
    a.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return
      event.preventDefault()
      event.stopPropagation()
    })
    a.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      this.host.openFile?.(this.path)
    })
    return a
  }
}

class HtmlWidget extends WidgetType {
  constructor(readonly html: string, readonly host: MarkdownLiveHost) { super() }
  override eq(other: WidgetType): boolean { return other instanceof HtmlWidget && other.html === this.html }
  override ignoreEvent(event: Event): boolean {
    if (event instanceof MouseEvent && (event.altKey || event.shiftKey)) return false
    const target = event.target
    return typeof Element !== 'undefined' && target instanceof Element && target.closest('a[href]') !== null
  }
  toDOM(view?: EditorView): HTMLElement {
    const div = document.createElement('div')
    div.className = 'cm-live-html'
    div.innerHTML = this.html
    for (const a of div.querySelectorAll<HTMLAnchorElement>('a[href]')) {
      const raw = a.getAttribute('href') ?? ''
      const external = safeUrl(raw)
      if (external !== null) {
        a.target = '_blank'
        a.rel = 'noopener noreferrer'
        a.addEventListener('mousedown', (event) => {
          if (event.button !== 0 || event.altKey || event.shiftKey) return
          event.stopPropagation()
        })
        a.addEventListener('click', (event) => {
          if (event.altKey || event.shiftKey) {
            event.preventDefault()
            return
          }
          event.stopPropagation()
        })
        continue
      }
      const local = safeLocalLink(raw)
      if (local !== null && (local.startsWith('#') || this.host.openFile !== undefined)) {
        a.addEventListener('mousedown', (event) => {
          if (event.button !== 0 || event.altKey || event.shiftKey) return
          event.preventDefault()
          event.stopPropagation()
        })
        a.addEventListener('click', (event) => {
          if (event.altKey || event.shiftKey) {
            event.preventDefault()
            return
          }
          event.preventDefault()
          event.stopPropagation()
          if (view !== undefined) {
            openLiveLink(view, local, this.host)
          } else if (!local.startsWith('#')) {
            this.host.openFile?.(local)
          }
        })
      }
    }
    return div
  }
}

type TableAlign = 'left' | 'center' | 'right' | null

type TableInlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'br' }
  | { kind: 'strong' | 'em' | 'del'; children: readonly TableInlineToken[] }
  | { kind: 'link'; href: string; children: readonly TableInlineToken[] }
  | { kind: 'image'; src: string | undefined; alt: string }

interface TableRowData {
  header: boolean
  cells: readonly (readonly TableInlineToken[])[]
}

const BARE_URL_RE = /https?:\/\/[^\s<>()[\]'"`，。、；：！？（）【】《》「」『』]+/gu
const TRAILING_URL_PUNCT_RE = /[.,;:!?)}\]>]+$/u
const LINK_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/iu
const WINDOWS_DRIVE_RE = /^[a-z]:[\\/]/iu
const LOCAL_FILE_EXT_RE = /\.(?:md|markdown|html?)$/iu

function unwrapLinkDestination(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function safeUrl(raw: string): string | null {
  const dest = unwrapLinkDestination(raw)
  if (/^(?:https?:\/\/|mailto:)/iu.test(dest)) return dest
  return null
}

function safeLocalLink(raw: string): string | null {
  const dest = unwrapLinkDestination(raw)
  if (dest === '') return null
  if (dest.startsWith('#')) return dest
  if (dest.startsWith('//') || dest.includes('?')) return null
  if (LINK_SCHEME_RE.test(dest) && !WINDOWS_DRIVE_RE.test(dest)) return null
  const hashAt = dest.indexOf('#')
  const pathPart = hashAt === -1 ? dest : dest.slice(0, hashAt)
  let decoded = pathPart
  try {
    decoded = decodeURIComponent(pathPart)
  } catch {
    // Keep raw path when a literal `%` is present.
  }
  if (!LOCAL_FILE_EXT_RE.test(decoded)) return null
  return dest
}

function splitBareUrls(text: string): TableInlineToken[] {
  const out: TableInlineToken[] = []
  let last = 0
  for (const match of text.matchAll(BARE_URL_RE)) {
    const start = match.index
    if (start === undefined) continue
    let url = match[0]
    const trimmedUrl = url.replace(TRAILING_URL_PUNCT_RE, '')
    if (trimmedUrl.length > 0) url = trimmedUrl
    if (start > last) out.push({ kind: 'text', text: text.slice(last, start) })
    const href = safeUrl(url)
    if (href !== null) {
      out.push({ kind: 'link', href, children: [{ kind: 'text', text: url }] })
    } else {
      out.push({ kind: 'text', text: url })
    }
    last = start + url.length
  }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) })
  return out
}

function renderInlineTokens(
  parent: Node,
  tokens: readonly TableInlineToken[],
  host: MarkdownLiveHost,
  view?: EditorView,
): void {
  for (const token of tokens) {
    if (token.kind === 'text') {
      parent.appendChild(document.createTextNode(token.text))
      continue
    }
    if (token.kind === 'br') {
      parent.appendChild(document.createElement('br'))
      continue
    }
    if (token.kind === 'code') {
      const code = document.createElement('code')
      code.className = 'cm-live-code'
      code.textContent = token.text
      parent.appendChild(code)
      continue
    }
    if (token.kind === 'image') {
      if (token.src === undefined) {
        const span = document.createElement('span')
        span.className = 'cm-live-image-alt'
        span.textContent = token.alt === '' ? t('liveImageMissing') : token.alt
        parent.appendChild(span)
      } else {
        const img = document.createElement('img')
        img.className = 'cm-live-image'
        img.alt = token.alt
        img.src = token.src
        parent.appendChild(img)
      }
      continue
    }
    if (token.kind === 'link') {
      const a = document.createElement('a')
      a.className = 'cm-live-link'
      const external = safeUrl(token.href)
      if (external !== null) {
        a.href = external
        a.target = '_blank'
        a.rel = 'noopener noreferrer'
        a.addEventListener('mousedown', (event) => {
          if (event.button !== 0 || event.altKey || event.shiftKey) return
          event.stopPropagation()
        })
        a.addEventListener('click', (event) => {
          if (event.altKey || event.shiftKey) {
            event.preventDefault()
            return
          }
          event.stopPropagation()
        })
      } else {
        a.href = '#'
        a.title = token.href
        a.dataset.href = token.href
        a.addEventListener('mousedown', (event) => {
          if (event.button !== 0 || event.altKey || event.shiftKey) return
          event.preventDefault()
          event.stopPropagation()
        })
        a.addEventListener('click', (event) => {
          if (event.altKey || event.shiftKey) {
            event.preventDefault()
            return
          }
          event.preventDefault()
          event.stopPropagation()
          if (view !== undefined) {
            openLiveLink(view, token.href, host)
          } else if (!token.href.startsWith('#')) {
            host.openFile?.(token.href)
          }
        })
      }
      renderInlineTokens(a, token.children, host, view)
      parent.appendChild(a)
      continue
    }
    const el = document.createElement(token.kind)
    renderInlineTokens(el, token.children, host, view)
    parent.appendChild(el)
  }
}

class TableWidget extends WidgetType {
  constructor(
    readonly rows: readonly TableRowData[],
    readonly alignments: readonly TableAlign[],
    readonly host: MarkdownLiveHost,
    readonly from: number,
    readonly to: number,
  ) { super() }
  override eq(other: WidgetType): boolean {
    return other instanceof TableWidget
      && other.from === this.from
      && other.to === this.to
      && JSON.stringify(other.alignments) === JSON.stringify(this.alignments)
      && JSON.stringify(other.rows) === JSON.stringify(this.rows)
  }
  override ignoreEvent(event: Event): boolean {
    if (event instanceof MouseEvent && (event.altKey || event.shiftKey)) return false
    const target = event.target
    if (typeof Element === 'undefined' || !(target instanceof Element)) return false
    if (target.closest('a.cm-live-link') !== null) return true
    if (target.closest('.cm-live-table-add-row, .cm-live-table-add-col') !== null) return true
    return false
  }
  toDOM(view?: EditorView): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'cm-live-table-wrap'
    wrap.dataset.tableFrom = String(this.from)
    wrap.dataset.tableTo = String(this.to)

    const shell = document.createElement('div')
    shell.className = 'cm-live-table-shell'

    const table = document.createElement('table')
    table.className = 'cm-live-table'
    let colCount = this.alignments.length
    this.rows.forEach((row, rowIndex) => {
      if (row.cells.length > colCount) colCount = row.cells.length
      const tr = document.createElement('tr')
      tr.dataset.tableRow = String(rowIndex)
      row.cells.forEach((cell, colIndex) => {
        const el = document.createElement(row.header ? 'th' : 'td')
        el.dataset.tableCol = String(colIndex)
        const align = this.alignments[colIndex]
        if (align !== null && align !== undefined) el.style.textAlign = align
        renderInlineTokens(el, cell, this.host, view)
        tr.append(el)
      })
      table.append(tr)
    })
    shell.append(table)

    if (view?.state !== undefined && !view.state.readOnly) {
      const addColBtn = document.createElement('button')
      addColBtn.type = 'button'
      addColBtn.className = 'cm-live-table-add-col'
      addColBtn.textContent = '+'
      const addColLabel = t('mdTableAddCol')
      addColBtn.title = addColLabel
      addColBtn.setAttribute('aria-label', addColLabel)
      addColBtn.addEventListener('mousedown', (event) => {
        event.preventDefault()
        event.stopPropagation()
      })
      addColBtn.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        applyMarkdownTableAction(view, 'insertColRight', {
          pos: this.from,
          rowIndex: 0,
          colIndex: Math.max(0, colCount - 1),
        })
      })
      shell.append(addColBtn)

      const addRowBtn = document.createElement('button')
      addRowBtn.type = 'button'
      addRowBtn.className = 'cm-live-table-add-row'
      addRowBtn.textContent = '+'
      const addRowLabel = t('mdTableAddRow')
      addRowBtn.title = addRowLabel
      addRowBtn.setAttribute('aria-label', addRowLabel)
      addRowBtn.addEventListener('mousedown', (event) => {
        event.preventDefault()
        event.stopPropagation()
      })
      addRowBtn.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        applyMarkdownTableAction(view, 'insertRowBelow', {
          pos: this.from,
          rowIndex: Math.max(0, this.rows.length - 1),
          colIndex: 0,
        })
      })
      shell.append(addRowBtn)
    }

    wrap.append(shell)
    return wrap
  }
}

const COPY_ICON_SVG = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M10.5 5.5V3.5C10.5 2.67157 9.82843 2 9 2H3.5C2.67157 2 2 2.67157 2 3.5V9C2 9.82843 2.67157 10.5 3.5 10.5H5.5" stroke="currentColor" stroke-width="1.3"/></svg>'
const CHECK_ICON_SVG = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'

function copyCodeText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
    return navigator.clipboard.writeText(text).then(() => true, () => false)
  }
  return Promise.resolve(false)
}

class CodeWidget extends WidgetType {
  constructor(readonly code: string, readonly info: string) { super() }
  override eq(other: WidgetType): boolean {
    return other instanceof CodeWidget && other.code === this.code && other.info === this.info
  }
  override ignoreEvent(event: Event): boolean {
    const target = event.target
    return typeof Element !== 'undefined' && target instanceof Element && target.closest('.cm-live-code-copy') !== null
  }
  toDOM(view?: EditorView): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'cm-live-codeblock-wrap'
    const pre = document.createElement('pre')
    pre.className = 'cm-live-codeblock'

    const header = document.createElement('div')
    header.className = 'cm-live-code-header'
    const info = document.createElement('span')
    info.className = 'cm-live-code-info'
    info.textContent = this.info
    header.append(info)

    const copyBtn = document.createElement('button')
    copyBtn.type = 'button'
    copyBtn.className = 'cm-live-code-copy'
    const copyLabel = t('copy')
    const copiedLabel = t('copied')
    const setCopyButtonState = (copied: boolean): void => {
      const label = copied ? copiedLabel : copyLabel
      copyBtn.classList.toggle('is-copied', copied)
      copyBtn.setAttribute('aria-label', label)
      copyBtn.title = label
      const iconWrap = document.createElement('span')
      iconWrap.className = 'cm-live-code-copy-icon'
      iconWrap.innerHTML = copied ? CHECK_ICON_SVG : COPY_ICON_SVG
      const textSpan = document.createElement('span')
      textSpan.textContent = label
      copyBtn.replaceChildren(iconWrap, textSpan)
    }
    setCopyButtonState(false)

    let resetTimer: ReturnType<typeof setTimeout> | undefined
    copyBtn.addEventListener('mousedown', (event) => {
      event.preventDefault()
      event.stopPropagation()
    })
    copyBtn.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      void copyCodeText(this.code).then((ok) => {
        if (!ok || !copyBtn.isConnected) return
        setCopyButtonState(true)
        if (resetTimer !== undefined) clearTimeout(resetTimer)
        resetTimer = setTimeout(() => {
          if (!copyBtn.isConnected) return
          setCopyButtonState(false)
        }, 1500)
      })
    })
    header.append(copyBtn)
    pre.append(header)

    const body = document.createElement(this.info === 'mermaid' ? 'div' : 'code')
    body.textContent = this.code
    pre.append(body)
    if (this.info === 'mermaid') void mountMermaid(body, this.code, view)
    wrap.append(pre)
    return wrap
  }
}

/** Fill a mermaid widget from the lazy chunk. A missing chunk leaves the
 *  fence source in place, which is the same text the widget already shows. */
async function mountMermaid(body: HTMLElement, code: string, view?: EditorView): Promise<void> {
  try {
    const mod = await loadChunk('mermaid')
    const render = mod.renderMermaidDiagram
    if (typeof render !== 'function' || !body.isConnected) return
    const svg: unknown = await render(code, isDarkScheme() ? 'dark' : 'default')
    if (typeof svg !== 'string' || !body.isConnected) return
    const clean = sanitizeSvg(svg)
    if (clean === '') return
    const tpl = document.createElement('template')
    tpl.innerHTML = clean
    body.replaceChildren(tpl.content)
    view?.requestMeasure()
  } catch {
    // The chunk route is absent in tests and before the host injects the
    // module system. The fence source stays visible.
  }
}

function parseMarkdownImage(raw: string): { alt: string; dest: string } | null {
  const match = /^!\[([^\]\n]*)\]\((.+)\)\s*$/u.exec(raw.trim())
  if (match === null) return null
  let dest = match[2]?.trim() ?? ''
  if (dest.startsWith('<') && dest.endsWith('>')) dest = dest.slice(1, -1).trim()
  else dest = dest.replace(/\s+["'][^"']*["']\s*$/u, '').trim()
  if (dest === '') return null
  return { alt: match[1] ?? '', dest }
}

function imageParts(
  state: EditorState,
  node: MdNode,
  host?: MarkdownLiveHost,
): { alt: string; dest: string } | null {
  const raw = state.sliceDoc(node.from, node.to).trim()
  const direct = parseMarkdownImage(raw)
  if (direct !== null) return direct
  if (host?.rewriteWiki !== undefined && /^!\[\[[^\][\n]+\]\]$/u.test(raw)) {
    const rewritten = host.rewriteWiki(raw)
    if (rewritten !== raw) return parseMarkdownImage(rewritten)
  }
  return null
}

function fenceParts(state: EditorState, node: MdNode): { info: string; code: string } {
  let info = ''
  const codeParts: string[] = []
  for (const child of childrenOf(node)) {
    if (child.name === 'CodeInfo') info = state.sliceDoc(child.from, child.to).trim()
    if (child.name === 'CodeText') codeParts.push(state.sliceDoc(child.from, child.to))
  }
  if (codeParts.length > 0) {
    return { info, code: codeParts.join('').replace(/\n$/u, '') }
  }
  const raw = state.sliceDoc(node.from, node.to)
  if (node.name === 'CodeBlock') {
    const code = raw.split('\n').map(line => line.replace(/^ {1,4}/u, '')).join('\n')
    return { info, code }
  }
  const lines = raw.split('\n')
  const code = lines.slice(1, lines[lines.length - 1] === '' ? -2 : -1).join('\n')
  return { info, code }
}

function unescapeTablePipe(text: string): string {
  return text.replace(/\\\|/gu, '|')
}

function parseTableAlignments(line: string): TableAlign[] {
  const trimmed = line.trim().replace(/^\|/u, '').replace(/\|$/u, '')
  if (trimmed === '') return []
  return trimmed.split('|').map((col) => {
    const c = col.trim()
    const left = c.startsWith(':')
    const right = c.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    if (left) return 'left'
    return null
  })
}

function linkHrefOf(state: EditorState, node: MdNode, host: MarkdownLiveHost): string | null {
  const urlNode = childrenOf(node).find(child => child.name === 'URL')
  if (urlNode === undefined) return null
  const raw = state.sliceDoc(urlNode.from, urlNode.to)
  const external = safeUrl(raw)
  if (external !== null) return external
  const local = safeLocalLink(raw)
  if (local === null) return null
  if (local.startsWith('#') || host.openFile !== undefined) return local
  return null
}

function buildInlineTokensFromRange(
  state: EditorState,
  from: number,
  to: number,
  children: readonly MdNode[],
  host: MarkdownLiveHost,
): TableInlineToken[] {
  const tokens: TableInlineToken[] = []
  let pos = from

  const pushPlain = (sliceFrom: number, sliceTo: number): void => {
    if (sliceTo <= sliceFrom) return
    const text = unescapeTablePipe(state.sliceDoc(sliceFrom, sliceTo))
    if (text === '') return
    tokens.push(...splitBareUrls(text))
  }

  for (const child of children) {
    if (child.to <= from || child.from >= to) continue
    const cFrom = Math.max(child.from, from)
    const cTo = Math.min(child.to, to)
    if (cFrom > pos) pushPlain(pos, cFrom)

    if (child.name === 'StrongEmphasis' || child.name === 'Emphasis' || child.name === 'Strikethrough') {
      const kind = child.name === 'StrongEmphasis' ? 'strong' : child.name === 'Emphasis' ? 'em' : 'del'
      const inner = childrenOf(child).filter(
        sub => sub.name !== 'EmphasisMark' && sub.name !== 'StrikethroughMark',
      )
      const marks = childrenOf(child).filter(
        sub => sub.name === 'EmphasisMark' || sub.name === 'StrikethroughMark',
      )
      const innerFrom = marks[0] !== undefined ? marks[0].to : cFrom
      const innerTo = marks.length >= 2 ? marks[marks.length - 1]!.from : cTo
      tokens.push({
        kind,
        children: buildInlineTokensFromRange(state, innerFrom, innerTo, inner, host),
      })
    } else if (child.name === 'InlineCode') {
      const codeMarks = childrenOf(child).filter(sub => sub.name === 'CodeMark')
      const innerFrom = codeMarks[0] !== undefined ? codeMarks[0].to : cFrom
      const innerTo = codeMarks.length >= 2 ? codeMarks[codeMarks.length - 1]!.from : cTo
      const code = unescapeTablePipe(state.sliceDoc(innerFrom, innerTo))
      tokens.push({ kind: 'code', text: code })
    } else if (child.name === 'Link') {
      const href = linkHrefOf(state, child, host)
      const subNodes = childrenOf(child)
      const linkMarks = subNodes.filter(sub => sub.name === 'LinkMark')
      const open = linkMarks[0]
      const close = linkMarks[1]
      const labelFrom = open !== undefined ? open.to : cFrom
      const labelTo = close !== undefined && close.from >= labelFrom ? close.from : cTo
      const labelChildren = subNodes.filter(
        sub => sub.from >= labelFrom && sub.to <= labelTo && sub.name !== 'LinkMark',
      )
      const labelTokens = buildInlineTokensFromRange(state, labelFrom, labelTo, labelChildren, host)
      if (href !== null) {
        tokens.push({ kind: 'link', href, children: labelTokens })
      } else {
        tokens.push(...labelTokens)
      }
    } else if (child.name === 'Autolink') {
      const href = linkHrefOf(state, child, host)
      const rawUrl = state.sliceDoc(cFrom, cTo).replace(/^<|>$/gu, '')
      if (href !== null) {
        tokens.push({ kind: 'link', href, children: [{ kind: 'text', text: rawUrl }] })
      } else {
        tokens.push({ kind: 'text', text: rawUrl })
      }
    } else if (child.name === 'Image') {
      const parts = imageParts(state, child, host)
      if (parts === null) {
        pushPlain(cFrom, cTo)
      } else {
        const src = host.resolveImage(parts.dest)
        tokens.push({ kind: 'image', src, alt: parts.alt })
      }
    } else if (child.name === 'Escape') {
      const escaped = cTo - cFrom >= 2 ? state.sliceDoc(cFrom + 1, cTo) : state.sliceDoc(cFrom, cTo)
      tokens.push({ kind: 'text', text: escaped })
    } else if (child.name === 'HTMLTag') {
      const rawTag = state.sliceDoc(cFrom, cTo).trim()
      if (/^<br\s*\/?>$/iu.test(rawTag)) tokens.push({ kind: 'br' })
      else tokens.push({ kind: 'text', text: state.sliceDoc(cFrom, cTo) })
    } else {
      pushPlain(cFrom, cTo)
    }
    pos = cTo
  }

  if (pos < to) pushPlain(pos, to)
  return tokens
}

function tableRowCells(
  state: EditorState,
  rowNode: MdNode,
  host: MarkdownLiveHost,
): TableInlineToken[][] {
  const children = childrenOf(rowNode)
  const cells: TableInlineToken[][] = []
  let seenCellSincePipe = false
  let hasOpeningPipe = false

  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]!
    if (child.name === 'TableDelimiter') {
      if (i === 0) {
        hasOpeningPipe = true
        seenCellSincePipe = false
        continue
      }
      if (!seenCellSincePipe && (hasOpeningPipe || cells.length > 0)) {
        cells.push([])
      }
      seenCellSincePipe = false
      continue
    }
    if (child.name === 'TableCell') {
      const raw = state.sliceDoc(child.from, child.to)
      const leading = raw.length - raw.trimStart().length
      const trailing = raw.length - raw.trimEnd().length
      const trimmedFrom = Math.min(child.from + leading, child.to)
      const trimmedTo = Math.max(trimmedFrom, child.to - trailing)
      cells.push(buildInlineTokensFromRange(state, trimmedFrom, trimmedTo, childrenOf(child), host))
      seenCellSincePipe = true
    }
  }
  return cells
}

function tableData(
  state: EditorState,
  node: MdNode,
  host: MarkdownLiveHost,
): { rows: TableRowData[]; alignments: TableAlign[] } {
  const rows: TableRowData[] = []
  let alignments: TableAlign[] = []
  for (const child of childrenOf(node)) {
    if (child.name === 'TableDelimiter') {
      alignments = parseTableAlignments(state.sliceDoc(child.from, child.to))
      continue
    }
    if (child.name !== 'TableHeader' && child.name !== 'TableRow') continue
    const cells = tableRowCells(state, child, host)
    if (cells.length > 0) rows.push({ header: child.name === 'TableHeader', cells })
  }
  const colCount = rows.reduce((max, row) => Math.max(max, row.cells.length), alignments.length)
  const normalized = rows.map(row => (
    row.cells.length < colCount
      ? { ...row, cells: [...row.cells, ...Array.from({ length: colCount - row.cells.length }, () => [])] }
      : row
  ))
  return { rows: normalized, alignments }
}

function sanitizedHtml(source: string): string | null {
  const clean = DOMPurify.sanitize(source, {
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'link', 'meta', 'base'],
    FORBID_ATTR: ['style'],
  })
  if (typeof clean !== 'string' || !/<[a-z]/iu.test(clean)) return null
  return clean
}

interface StyleNode {
  from: number
  to: number
  className: string
  link: boolean
  href?: string
}

/**
 * Decorations for one document. `ranges` is the viewport (or the whole
 * document when the view has not been measured yet).
 */
export function buildLiveDecorations(
  state: EditorState,
  ranges: readonly Span[],
  host: MarkdownLiveHost,
): DecorationSet {
  const active = activeLines(state)
  const replaces: ReplaceSpec[] = []
  const marks: Range<Decoration>[] = []
  const lines = new Map<number, string[]>()
  const styles: StyleNode[] = []
  const covered: Span[] = []
  const linkSpans: Span[] = []

  const isCovered = (from: number, to: number): boolean =>
    covered.some(span => from >= span.from && to <= span.to)

  const addLineClass = (number: number, className: string): void => {
    if (active.has(number)) return
    const list = lines.get(number)
    if (list === undefined) lines.set(number, [className])
    else if (!list.includes(className)) list.push(className)
  }

  const addReplace = (from: number, to: number, deco: Decoration): void => {
    if (to > from) replaces.push({ from, to, deco })
  }

  const front = markdownFrontmatterSpan(state.doc.toString())
  if (front !== null && !hitsActive(state, front.from, front.to, active)) {
    const span = lineSpan(state, front.from, front.to)
    addReplace(span.from, span.to, Decoration.replace({ widget: new MetaWidget(), block: true }))
    covered.push(span)
  }

  const visit = (from: number, to: number): void => {
    syntaxTree(state).iterate({
      from,
      to,
      enter(ref) {
        if (isCovered(ref.from, ref.to)) return false
        const name = ref.name
        const node = ref.node as unknown as MdNode
        if (ATOMIC.has(name)) {
          if (hitsActive(state, ref.from, ref.to, active)) return false
          const span = lineSpan(state, ref.from, ref.to)
          if (name === 'Image') {
            const parts = imageParts(state, node, host)
            if (parts === null) return false
            const block = span.from === state.doc.lineAt(ref.from).from
              && span.to === state.doc.lineAt(ref.from).to
              && state.sliceDoc(span.from, span.to).trim() === state.sliceDoc(ref.from, ref.to).trim()
            const src = host.resolveImage(parts.dest)
            const rawImage = state.sliceDoc(ref.from, ref.to)
            const wikiWidth = parseWikiImageWidth(rawImage)
            const parsedAlt = wikiWidth !== undefined
              ? { alt: parts.alt, width: wikiWidth }
              : parseMarkdownImageAltAndWidth(parts.alt)
            addReplace(
              block ? span.from : ref.from,
              block ? span.to : ref.to,
              Decoration.replace({
                widget: new ImageWidget(src, parsedAlt.alt, block, parsedAlt.width, ref.from, ref.to, parts.dest),
                block,
              }),
            )
            covered.push({ from: block ? span.from : ref.from, to: block ? span.to : ref.to })
            return false
          }
          if (name === 'HorizontalRule') {
            addReplace(span.from, span.to, Decoration.replace({ widget: new RuleWidget(), block: true }))
            covered.push(span)
            return false
          }
          if (name === 'CommentBlock') {
            addReplace(span.from, span.to, Decoration.replace({ widget: new CollapseWidget(), block: true }))
            covered.push(span)
            return false
          }
          if (name === 'HTMLBlock') {
            const rawHtml = state.sliceDoc(ref.from, ref.to)
            const htmlImg = parseHtmlImageTag(rawHtml)
            if (htmlImg !== null) {
              const src = host.resolveImage(htmlImg.dest)
              addReplace(
                span.from,
                span.to,
                Decoration.replace({
                  widget: new ImageWidget(src, htmlImg.alt, true, htmlImg.width, ref.from, ref.to, htmlImg.dest),
                  block: true,
                }),
              )
              covered.push(span)
              return false
            }
            const html = sanitizedHtml(rawHtml)
            if (html !== null) {
              addReplace(span.from, span.to, Decoration.replace({ widget: new HtmlWidget(html, host), block: true }))
              covered.push(span)
              return false
            }
            return false
          }
          if (name === 'Table') {
            const { rows, alignments } = tableData(state, node, host)
            if (rows.length > 0) {
              addReplace(span.from, span.to, Decoration.replace({ widget: new TableWidget(rows, alignments, host, span.from, span.to), block: true }))
              covered.push(span)
            }
            return false
          }
          const fence = fenceParts(state, node)
          addReplace(span.from, span.to, Decoration.replace({
            widget: new CodeWidget(fence.code, fence.info),
            block: true,
          }))
          covered.push(span)
          return false
        }
        if (name === 'HTMLTag') {
          if (hitsActive(state, ref.from, ref.to, active)) return false
          const rawHtml = state.sliceDoc(ref.from, ref.to)
          const htmlImg = parseHtmlImageTag(rawHtml)
          if (htmlImg !== null) {
            const span = lineSpan(state, ref.from, ref.to)
            const block = span.from === state.doc.lineAt(ref.from).from
              && span.to === state.doc.lineAt(ref.from).to
              && state.sliceDoc(span.from, span.to).trim() === rawHtml.trim()
            const src = host.resolveImage(htmlImg.dest)
            addReplace(
              block ? span.from : ref.from,
              block ? span.to : ref.to,
              Decoration.replace({
                widget: new ImageWidget(src, htmlImg.alt, block, htmlImg.width, ref.from, ref.to, htmlImg.dest),
                block,
              }),
            )
            covered.push({ from: block ? span.from : ref.from, to: block ? span.to : ref.to })
            return false
          }
        }
        const heading = HEADING[name]
        if (heading !== undefined) {
          if (hitsActive(state, ref.from, ref.to, active)) return false
          const start = state.doc.lineAt(ref.from).number
          const end = state.doc.lineAt(Math.max(ref.from, ref.to - 1)).number
          for (let number = start; number <= end; number += 1) addLineClass(number, heading)
        }
        if (name === 'Blockquote') {
          const start = state.doc.lineAt(ref.from).number
          const end = state.doc.lineAt(Math.max(ref.from, ref.to - 1)).number
          for (let number = start; number <= end; number += 1) addLineClass(number, 'cm-live-quote')
        }
        const style = STYLE[name]
        if (style !== undefined) {
          const isLink = name === 'Link' || name === 'Autolink'
          const href = isLink ? (linkHrefOf(state, node, host) ?? undefined) : undefined
          if (isLink) linkSpans.push({ from: ref.from, to: ref.to })
          styles.push({ from: ref.from, to: ref.to, className: style, link: name === 'Link', href })
        }
        if (name === 'HeaderMark') {
          const line = state.doc.lineAt(ref.from)
          if (active.has(line.number)) return false
          const lineText = state.sliceDoc(line.from, line.to).trim()
          const mark = state.sliceDoc(ref.from, ref.to).trim()
          if (lineText === mark) {
            addReplace(line.from, line.to, Decoration.replace({ widget: new CollapseWidget(), block: true }))
          } else {
            let hideFrom = ref.from
            let hideTo = ref.to
            const before = state.sliceDoc(line.from, ref.from).trim()
            if (before === '' && hideTo < line.to && state.sliceDoc(hideTo, hideTo + 1) === ' ') {
              hideTo += 1
            } else if (before !== '' && hideFrom > line.from && state.sliceDoc(hideFrom - 1, hideFrom) === ' ') {
              hideFrom -= 1
            }
            addReplace(hideFrom, hideTo, Decoration.replace({}))
          }
          return false
        }
        if (name === 'QuoteMark') {
          if (!hitsActive(state, ref.from, ref.to, active)) {
            const line = state.doc.lineAt(ref.from)
            const hideTo = ref.to < line.to && state.sliceDoc(ref.to, ref.to + 1) === ' ' ? ref.to + 1 : ref.to
            addReplace(ref.from, hideTo, Decoration.replace({}))
          }
          return false
        }
        if (name === 'ListMark') {
          const line = state.doc.lineAt(ref.from)
          if (active.has(line.number)) return false
          const next = node.nextSibling
          if (next !== null && next.name === 'Task') {
            const hideTo = Math.min(line.to, Math.max(ref.to, next.from))
            addReplace(ref.from, hideTo, Decoration.replace({}))
            return false
          }
          if (node.parent?.parent?.name === 'BulletList') {
            addReplace(ref.from, ref.to, Decoration.replace({ widget: new BulletWidget() }))
            return false
          }
          if (node.parent?.parent?.name === 'OrderedList') {
            const text = orderedMarkerText(state, node)
            if (text !== null) {
              addReplace(ref.from, ref.to, Decoration.replace({ widget: new OrderedMarkWidget(text) }))
            }
            return false
          }
          return false
        }
        if (name === 'EmphasisMark' || name === 'StrikethroughMark' || name === 'LinkMark' || name === 'LinkTitle') {
          if (!hitsActive(state, ref.from, ref.to, active)) addReplace(ref.from, ref.to, Decoration.replace({}))
          return false
        }
        if (name === 'URL' && node.parent?.name === 'Link') {
          if (!hitsActive(state, ref.from, ref.to, active)) addReplace(ref.from, ref.to, Decoration.replace({}))
          return false
        }
        if (name === 'CodeMark' && node.parent?.name === 'InlineCode') {
          if (!hitsActive(state, ref.from, ref.to, active)) addReplace(ref.from, ref.to, Decoration.replace({}))
          return false
        }
        if (name === 'Escape' && ref.to - ref.from >= 2 && !hitsActive(state, ref.from, ref.to, active)) {
          addReplace(ref.from, ref.from + 1, Decoration.replace({}))
          return false
        }
        if (name === 'TaskMarker') {
          const line = state.doc.lineAt(ref.from)
          const raw = state.sliceDoc(ref.from, ref.to)
          const checked = /^\[[xX]\]$/u.test(raw)
          if (checked) addLineClass(line.number, 'cm-live-done')
          if (!active.has(line.number) && raw.length >= 3) {
            addReplace(ref.from, ref.to, Decoration.replace({
              widget: new TaskWidget(checked, ref.from + 1),
            }))
          }
          return false
        }
        if (name === 'LinkLabel' && node.parent?.name === 'Link') {
          const labels = childrenOf(node.parent).filter(child => child.name === 'LinkLabel')
          const second = labels[1]
          if (second !== undefined && second.from === ref.from && !hitsActive(state, ref.from, ref.to, active)) {
            addReplace(ref.from, ref.to, Decoration.replace({}))
          }
          return false
        }
        return undefined
      },
    })
  }

  for (const range of ranges) visit(range.from, range.to)

  // Bare GFM URLs (Lezer's Autolink only covers <https://...> angle-bracket links).
  for (const range of ranges) {
    const text = state.sliceDoc(range.from, range.to)
    for (const match of text.matchAll(BARE_URL_RE)) {
      const index = match.index
      if (index === undefined) continue
      let url = match[0]
      const trimmedUrl = url.replace(TRAILING_URL_PUNCT_RE, '')
      if (trimmedUrl.length > 0) url = trimmedUrl
      const href = safeUrl(url)
      if (href === null) continue
      const from = range.from + index
      const to = from + url.length
      if (hitsActive(state, from, to, active) || insideCode(state, from)) continue
      if (isCovered(from, to)) continue
      if (linkSpans.some(span => from < span.to && to > span.from)) continue
      styles.push({ from, to, className: 'cm-live-link', link: false, href })
    }
  }

  if (host.rewriteWiki !== undefined) {
    const wiki = /(?<!\\)!\[\[([^\][\n]+)\]\]/gu
    for (const range of ranges) {
      const text = state.sliceDoc(range.from, range.to)
      for (const match of text.matchAll(wiki)) {
        const index = match.index
        if (index === undefined) continue
        const from = range.from + index
        const to = from + match[0].length
        if (hitsActive(state, from, to, active) || insideCode(state, from)) continue
        if (covered.some(span => from >= span.from && to <= span.to)) continue
        const rewritten = host.rewriteWiki(match[0])
        if (rewritten === match[0]) continue
        const parsedImage = /^!\[([^\]\n]*)\]\(<([^<>\n]+)>\)/u.exec(rewritten)
          ?? /^!\[([^\]\n]*)\]\(([^)\n]+)\)/u.exec(rewritten)
        if (parsedImage !== null) {
          const dest = parsedImage[2]?.trim() ?? ''
          const width = parseWikiImageWidth(match[0])
          const line = state.doc.lineAt(from)
          const block = state.sliceDoc(line.from, line.to).trim() === match[0]
          addReplace(
            block ? line.from : from,
            block ? line.to : to,
            Decoration.replace({
              widget: new ImageWidget(host.resolveImage(dest), parsedImage[1] ?? '', block, width, from, to, dest),
              block,
            }),
          )
          continue
        }
        const parsedLink = /^\[([^\]\n]*)\]\(<([^<>\n]+)>\)/u.exec(rewritten)
          ?? /^\[([^\]\n]*)\]\(([^)\n]+)\)/u.exec(rewritten)
        if (parsedLink !== null) {
          const dest = parsedLink[2]?.trim() ?? ''
          if (dest !== '') {
            addReplace(
              from,
              to,
              Decoration.replace({
                widget: new WikiFileLinkWidget(dest, parsedLink[1] ?? dest, host),
              }),
            )
          }
        }
      }
    }
  }

  replaces.sort((a, b) => a.from - b.from || b.to - a.to)
  const holes: Span[] = []
  const kept: ReplaceSpec[] = []
  let cursor = -1
  for (const item of replaces) {
    if (item.from < cursor) continue
    kept.push(item)
    holes.push({ from: item.from, to: item.to })
    cursor = item.to
  }

  for (const style of styles) {
    let region: Span = { from: style.from, to: style.to }
    if (style.link) {
      const node = syntaxTree(state).resolveInner(style.from, 1)
      const link = (node.name === 'Link' ? node : node.parent) as unknown as MdNode | null
      if (link !== null && link.name === 'Link') {
        const label = childrenOf(link).find(child => child.name === 'LinkLabel')
        if (label !== undefined) region = { from: label.from, to: label.to }
        else {
          const marksIn = childrenOf(link).filter(child => child.name === 'LinkMark')
          const open = marksIn[0]
          const close = marksIn[1]
          if (open !== undefined && close !== undefined && close.from > open.to) {
            region = { from: open.to, to: close.from }
          }
        }
      }
    }
    const visible = subtract(region, holes)
    const attrs = style.href !== undefined ? { 'data-href': style.href, title: style.href } : undefined
    for (const part of visible) {
      for (const slice of inactiveParts(state, part, active)) {
        marks.push(
          Decoration.mark(
            attrs !== undefined ? { class: style.className, attributes: attrs } : { class: style.className },
          ).range(slice.from, slice.to),
        )
      }
    }
  }

  const lineRanges: Range<Decoration>[] = []
  for (const [number, classNames] of lines) {
    const line = state.doc.line(number)
    lineRanges.push(Decoration.line({ class: classNames.join(' ') }).range(line.from))
  }

  return Decoration.set([
    ...kept.map(item => item.deco.range(item.from, item.to)),
    ...marks,
    ...lineRanges,
  ], true)
}

const liveTheme = EditorView.theme({
  '&.cm-live .cm-gutters': { display: 'none' },
  '&.cm-live .cm-content': {
    font: 'var(--dsw-font-xs-13)',
    padding: '4px 0',
  },
  '&.cm-live .cm-line': { padding: '1px 0' },
  '&.cm-live .cm-activeLine': {
    backgroundColor: 'var(--dsw-alias-bg-layer-1)',
    borderRadius: '4px',
  },
  '&.cm-live .cm-live-h1': { fontSize: '1.7em', fontWeight: '650', lineHeight: '1.3' },
  '&.cm-live .cm-live-h2': { fontSize: '1.45em', fontWeight: '650', lineHeight: '1.35' },
  '&.cm-live .cm-live-h3': { fontSize: '1.25em', fontWeight: '650', lineHeight: '1.4' },
  '&.cm-live .cm-live-h4, &.cm-live .cm-live-h5, &.cm-live .cm-live-h6': {
    fontSize: '1.05em',
    fontWeight: '650',
  },
  '&.cm-live .cm-live-h1 span, &.cm-live .cm-live-h2 span, &.cm-live .cm-live-h3 span, &.cm-live .cm-live-h4 span, &.cm-live .cm-live-h5 span, &.cm-live .cm-live-h6 span': {
    color: 'inherit',
    fontWeight: 'inherit',
  },
  '&.cm-live .cm-line.cm-live-quote': {
    boxShadow: 'inset 3px 0 0 var(--dsw-alias-border-l2)',
    paddingLeft: '12px',
  },
  '&.cm-live .cm-live-done': {
    color: 'var(--dsw-alias-label-secondary)',
    textDecoration: 'line-through',
  },
  '.cm-live-em': { fontStyle: 'italic' },
  '.cm-live-strong': { fontWeight: '650' },
  '.cm-live-strike': { textDecoration: 'line-through' },
  '.cm-live-bullet': {
    color: 'var(--dsw-alias-label-secondary)',
    fontWeight: '600',
  },
  '.cm-live-ordered-marker': {
    color: 'var(--dsw-alias-label-secondary)',
    fontWeight: '600',
  },
  '.cm-live-code': {
    fontFamily: 'var(--ds-font-family-code)',
    fontSize: '0.92em',
    padding: '0.05em 0.35em',
    borderRadius: '4px',
    color: 'var(--dsw-alias-label-primary)',
    backgroundColor: 'var(--dsw-alias-bg-layer-1)',
  },
  '.cm-live-code span': {
    color: 'inherit',
  },
  '.cm-live-link': {
    color: 'var(--dsw-alias-link)',
    textDecoration: 'underline',
    cursor: 'pointer',
  },
  '.cm-live-link span': {
    color: 'inherit',
  },
  '.cm-live-codeblock-wrap': {
    margin: '0',
    padding: '0.35em 0',
  },
  '.cm-live-codeblock': {
    margin: '0',
    padding: '0.55em 0.75em',
    borderRadius: '6px',
    border: '1px solid var(--dsw-alias-border-l1)',
    backgroundColor: 'var(--dsw-alias-bg-layer-1)',
    fontFamily: 'var(--ds-font-family-code)',
    fontSize: '12.5px',
    lineHeight: '1.5',
    whiteSpace: 'pre-wrap',
    overflow: 'auto',
  },
  '.cm-live-code-header': {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
    marginBottom: '0.35em',
    fontFamily: 'var(--dsw-font-family, inherit)',
    fontSize: '11px',
    lineHeight: '1.2',
  },
  '.cm-live-code-info': {
    color: 'var(--dsw-alias-label-tertiary)',
    minWidth: '0',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  '.cm-live-code-copy': {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    padding: '2px 6px',
    border: 'none',
    borderRadius: '4px',
    backgroundColor: 'transparent',
    color: 'var(--dsw-alias-label-tertiary)',
    fontFamily: 'inherit',
    fontSize: '11px',
    lineHeight: '1.2',
    cursor: 'pointer',
    flexShrink: '0',
    transition: 'background-color 0.12s ease, color 0.12s ease',
  },
  '.cm-live-code-copy:hover': {
    backgroundColor: 'var(--dsw-alias-bg-layer-2)',
    color: 'var(--dsw-alias-label-primary)',
  },
  '.cm-live-code-copy.is-copied': {
    color: 'var(--dsw-alias-label-primary)',
  },
  '.cm-live-code-copy-icon': {
    display: 'inline-flex',
    alignItems: 'center',
  },
  '.cm-live-image-wrap': {
    margin: '0',
    padding: '0.35em 0',
  },
  '.cm-live-image-frame': {
    position: 'relative',
    display: 'inline-block',
    maxWidth: '100%',
    lineHeight: '0',
    verticalAlign: 'top',
  },
  '.cm-live-image-frame-inline': {
    verticalAlign: 'middle',
  },
  '.cm-live-image-frame:hover, .cm-live-image-frame.is-resizing': {
    outline: '1.5px solid var(--dsw-alias-brand-primary, #3b82f6)',
    outlineOffset: '1px',
    borderRadius: '2px',
  },
  '.cm-live-image': {
    display: 'block',
    maxWidth: '100%',
    margin: '0',
    userSelect: 'none',
  },
  '.cm-live-image-inline': {
    display: 'inline-block',
    verticalAlign: 'middle',
  },
  '.cm-live-image-handle': {
    position: 'absolute',
    width: '10px',
    height: '10px',
    borderRadius: '2px',
    backgroundColor: 'var(--dsw-alias-bg-layer-0, #ffffff)',
    border: '1.5px solid var(--dsw-alias-brand-primary, #3b82f6)',
    boxSizing: 'border-box',
    opacity: '0',
    transition: 'opacity 0.12s ease',
    zIndex: '2',
  },
  '.cm-live-image-frame:hover .cm-live-image-handle, .cm-live-image-frame.is-resizing .cm-live-image-handle': {
    opacity: '1',
  },
  '.cm-live-image-handle-nw': { top: '-5px', left: '-5px', cursor: 'nwse-resize' },
  '.cm-live-image-handle-ne': { top: '-5px', right: '-5px', cursor: 'nesw-resize' },
  '.cm-live-image-handle-sw': { bottom: '-5px', left: '-5px', cursor: 'nesw-resize' },
  '.cm-live-image-handle-se': { bottom: '-5px', right: '-5px', cursor: 'nwse-resize' },
  '.cm-live-image-size-badge': {
    position: 'absolute',
    right: '6px',
    bottom: '6px',
    padding: '2px 6px',
    borderRadius: '4px',
    fontSize: '11px',
    lineHeight: '1.3',
    fontFamily: 'var(--dsw-font-mono, ui-monospace, SFMono-Regular, monospace)',
    backgroundColor: 'var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.72))',
    color: 'var(--dsw-alias-label-primary, #ffffff)',
    border: '1px solid var(--dsw-alias-border-l2)',
    pointerEvents: 'none',
    opacity: '0',
    transition: 'opacity 0.12s ease',
    zIndex: '2',
  },
  '.cm-live-image-frame.is-resizing .cm-live-image-size-badge': {
    opacity: '1',
  },
  '.cm-live-image-alt': { color: 'var(--dsw-alias-label-secondary)' },
  '.cm-live-hr-wrap': {
    margin: '0',
    padding: '0.8em 0',
  },
  '.cm-live-hr': {
    border: 'none',
    borderTop: '1px solid var(--dsw-alias-border-l2)',
    margin: '0',
  },
  '.cm-live-table-wrap': {
    margin: '0',
    padding: '0.4em 0',
  },
  '.cm-live-table-shell': {
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) 20px',
    gridTemplateRows: 'auto 20px',
    gap: '3px',
    alignItems: 'stretch',
  },
  '.cm-live-table': {
    gridColumn: '1',
    gridRow: '1',
    borderCollapse: 'collapse',
    margin: '0',
    width: '100%',
  },
  '.cm-live-table td, .cm-live-table th': {
    border: '1px solid var(--dsw-alias-border-l1)',
    padding: '4px 8px',
    textAlign: 'left',
  },
  '.cm-live-table th': {
    backgroundColor: 'var(--dsw-alias-bg-layer-1)',
    fontWeight: '600',
  },
  '.cm-live-table-add-col, .cm-live-table-add-row': {
    border: '1px dashed var(--dsw-alias-border-l2)',
    borderRadius: '4px',
    backgroundColor: 'transparent',
    color: 'var(--dsw-alias-label-tertiary)',
    fontSize: '13px',
    lineHeight: '1',
    cursor: 'pointer',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '0',
    opacity: '0',
    transition: 'opacity 0.12s ease, background-color 0.12s ease, color 0.12s ease, border-color 0.12s ease',
  },
  '.cm-live-table-add-col': {
    gridColumn: '2',
    gridRow: '1',
    width: '20px',
  },
  '.cm-live-table-add-row': {
    gridColumn: '1',
    gridRow: '2',
    height: '20px',
  },
  '.cm-live-table-wrap:hover .cm-live-table-add-col, .cm-live-table-wrap:hover .cm-live-table-add-row, .cm-live-table-add-col:focus-visible, .cm-live-table-add-row:focus-visible': {
    opacity: '1',
  },
  '.cm-live-table-add-col:hover, .cm-live-table-add-row:hover': {
    backgroundColor: 'var(--dsw-alias-interactive-bg-hover)',
    color: 'var(--dsw-alias-label-primary)',
    borderColor: 'var(--dsw-alias-border-l2)',
    borderStyle: 'solid',
  },
  '.cm-live-html': {
    margin: '0',
    padding: '0.4em 0',
    display: 'flow-root',
  },
  '.cm-live-task': {
    marginRight: '0.35em',
    verticalAlign: 'middle',
    cursor: 'pointer',
  },
  '.cm-live-meta': {
    color: 'var(--dsw-alias-label-tertiary)',
    fontSize: '12px',
    margin: '0',
    paddingBottom: '0.6em',
  },
  '.cm-live-collapsed': { display: 'none' },
})

/** Re-measure CodeMirror's heightMap whenever media inside any live widget
 *  (block images, inline images, images inside tables or HTML blocks) finishes
 *  loading or fails, so `posAtCoords` stays aligned with the rendered DOM. */
const liveMediaMeasurePlugin = ViewPlugin.fromClass(class {
  private readonly onMediaSettled = (event: Event): void => {
    if (event.target instanceof HTMLImageElement) {
      this.view.requestMeasure()
    }
  }

  constructor(private readonly view: EditorView) {
    view.contentDOM.addEventListener('load', this.onMediaSettled, true)
    view.contentDOM.addEventListener('error', this.onMediaSettled, true)
  }

  destroy(): void {
    this.view.contentDOM.removeEventListener('load', this.onMediaSettled, true)
    this.view.contentDOM.removeEventListener('error', this.onMediaSettled, true)
  }
})

function jumpToLiveAnchor(view: EditorView, rawFragment: string): boolean {
  const stripped = rawFragment.startsWith('#') ? rawFragment.slice(1) : rawFragment
  let fragment = stripped
  try {
    fragment = decodeURIComponent(stripped)
  } catch {
    // Keep raw fragment on malformed percent encoding.
  }
  if (fragment === '') {
    view.dispatch({ effects: EditorView.scrollIntoView(0, { y: 'start', yMargin: 12 }) })
    return true
  }
  const targetSlug = githubHeadingSlug(fragment)
  if (targetSlug === '') return false
  const doc = view.state.doc
  const lines: string[] = []
  for (let i = 1; i <= doc.lines; i += 1) lines.push(doc.line(i).text)
  const headings = extractMarkdownOutline(lines)
  const taken = new Set<string>()
  for (const item of headings) {
    const base = githubHeadingSlug(item.text)
    if (base === '') continue
    let id = base
    for (let suffix = 1; taken.has(id); suffix += 1) id = `${base}-${suffix}`
    taken.add(id)
    if (id === fragment || id === targetSlug) {
      const lineNum = Math.min(Math.max(1, item.lineNumber), doc.lines)
      const line = doc.line(lineNum)
      view.dispatch({
        effects: EditorView.scrollIntoView(line.from, { y: 'start', yMargin: 12 }),
      })
      return true
    }
  }
  return false
}

function openLiveLink(view: EditorView, raw: string, host: MarkdownLiveHost): boolean {
  const external = safeUrl(raw)
  if (external !== null) {
    window.open(external, '_blank', 'noopener,noreferrer')
    return true
  }
  const local = safeLocalLink(raw)
  if (local === null) return false
  if (local.startsWith('#')) {
    return jumpToLiveAnchor(view, local)
  }
  if (host.openFile !== undefined) {
    host.openFile(local)
    return true
  }
  return false
}

function liveLinkClickHandler(host: MarkdownLiveHost): Extension {
  return EditorView.domEventHandlers({
    mousedown(event, view) {
      // Plain left-click (and Cmd/Ctrl+click) opens rendered links directly.
      // Alt+click / Shift+click fall through to CodeMirror for editing/selection.
      if (event.button !== 0 || event.altKey || event.shiftKey) return false
      const target = event.target instanceof Element
        ? event.target.closest<HTMLElement>('.cm-live-link[data-href]')
        : null
      const raw = target?.getAttribute('data-href')
      if (raw === null || raw === undefined) return false
      if (!openLiveLink(view, raw, host)) return false
      event.preventDefault()
      return true
    },
  })
}

function fullDocRanges(state: EditorState): Span[] {
  const len = state.doc.length
  return len > 0 ? [{ from: 0, to: len }] : []
}

function liveField(host: MarkdownLiveHost) {
  return StateField.define<DecorationSet>({
    create(state) {
      return buildLiveDecorations(state, fullDocRanges(state), host)
    },
    update(decorations, tr) {
      if (
        tr.docChanged
        || tr.selection
        || syntaxTree(tr.state) !== syntaxTree(tr.startState)
      ) {
        return buildLiveDecorations(tr.state, fullDocRanges(tr.state), host)
      }
      return decorations
    },
    provide: field => EditorView.decorations.from(field),
  })
}

/** The extensions that turn a markdown editor into live preview. */
export function markdownLiveExtensions(host: MarkdownLiveHost): Extension {
  return [
    liveTheme,
    EditorView.editorAttributes.of({ class: 'cm-live' }),
    liveLinkClickHandler(host),
    liveMediaMeasurePlugin,
    liveField(host),
  ]
}

/** Toggled by the editor when the reader enters or leaves live mode. */
export class MarkdownLiveCompartment {
  private readonly compartment = new Compartment()

  of(enabled: boolean, host: MarkdownLiveHost): ReturnType<Compartment['of']> {
    return this.compartment.of(enabled ? markdownLiveExtensions(host) : [])
  }

  reconfigure(enabled: boolean, host: MarkdownLiveHost): ReturnType<Compartment['reconfigure']> {
    return this.compartment.reconfigure(enabled ? markdownLiveExtensions(host) : [])
  }
}
