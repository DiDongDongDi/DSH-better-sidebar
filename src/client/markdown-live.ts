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
import { Compartment, EditorState, type Extension, type Range } from '@codemirror/state'
import { syntaxTree } from '@codemirror/language'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view'
import DOMPurify from 'dompurify'
import { markdownFrontmatterSpan } from './markdown-frontmatter.ts'
import { loadChunk } from './chunk-loader.ts'
import { sanitizeSvg } from './mermaid-sanitize.ts'
import { isDarkScheme } from './theme.ts'
import { t } from './locales.ts'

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
    const hr = document.createElement('hr')
    hr.className = 'cm-live-hr'
    return hr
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

class ImageWidget extends WidgetType {
  constructor(readonly src: string | undefined, readonly alt: string, readonly block: boolean) { super() }
  override eq(other: WidgetType): boolean {
    return other instanceof ImageWidget && other.src === this.src && other.alt === this.alt && other.block === this.block
  }
  toDOM(): HTMLElement {
    if (this.src === undefined) {
      const span = document.createElement('span')
      span.className = 'cm-live-image-alt'
      span.textContent = this.alt === '' ? t('liveImageMissing') : this.alt
      return span
    }
    const img = document.createElement('img')
    img.className = 'cm-live-image'
    img.alt = this.alt
    img.src = this.src
    return img
  }
}

class HtmlWidget extends WidgetType {
  constructor(readonly html: string) { super() }
  override eq(other: WidgetType): boolean { return other instanceof HtmlWidget && other.html === this.html }
  toDOM(): HTMLElement {
    const div = document.createElement('div')
    div.className = 'cm-live-html'
    div.innerHTML = this.html
    return div
  }
}

class TableWidget extends WidgetType {
  constructor(readonly rows: readonly { header: boolean; cells: readonly string[] }[]) { super() }
  override eq(other: WidgetType): boolean {
    return other instanceof TableWidget && JSON.stringify(other.rows) === JSON.stringify(this.rows)
  }
  toDOM(): HTMLElement {
    const table = document.createElement('table')
    table.className = 'cm-live-table'
    for (const row of this.rows) {
      const tr = document.createElement('tr')
      for (const cell of row.cells) {
        const el = document.createElement(row.header ? 'th' : 'td')
        el.textContent = cell
        tr.append(el)
      }
      table.append(tr)
    }
    return table
  }
}

class CodeWidget extends WidgetType {
  constructor(readonly code: string, readonly info: string) { super() }
  override eq(other: WidgetType): boolean {
    return other instanceof CodeWidget && other.code === this.code && other.info === this.info
  }
  toDOM(): HTMLElement {
    const pre = document.createElement('pre')
    pre.className = 'cm-live-codeblock'
    if (this.info !== '') {
      const info = document.createElement('div')
      info.className = 'cm-live-code-info'
      info.textContent = this.info
      pre.append(info)
    }
    const body = document.createElement(this.info === 'mermaid' ? 'div' : 'code')
    body.textContent = this.code
    pre.append(body)
    if (this.info === 'mermaid') void mountMermaid(body, this.code)
    return pre
  }
}

/** Fill a mermaid widget from the lazy chunk. A missing chunk leaves the
 *  fence source in place, which is the same text the widget already shows. */
async function mountMermaid(body: HTMLElement, code: string): Promise<void> {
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
  } catch {
    // The chunk route is absent in tests and before the host injects the
    // module system. The fence source stays visible.
  }
}

function imageParts(state: EditorState, node: MdNode): { alt: string; dest: string } | null {
  const raw = state.sliceDoc(node.from, node.to).trim()
  const match = /^!\[([^\]\n]*)\]\((.+)\)\s*$/u.exec(raw)
  if (match === null) return null
  let dest = match[2]?.trim() ?? ''
  if (dest.startsWith('<') && dest.endsWith('>')) dest = dest.slice(1, -1).trim()
  else dest = dest.replace(/\s+["'][^"']*["']\s*$/u, '').trim()
  if (dest === '') return null
  return { alt: match[1] ?? '', dest }
}

function fenceParts(state: EditorState, node: MdNode): { info: string; code: string } {
  let info = ''
  let code: string | null = null
  for (const child of childrenOf(node)) {
    if (child.name === 'CodeInfo') info = state.sliceDoc(child.from, child.to).trim()
    if (child.name === 'CodeText') code = state.sliceDoc(child.from, child.to).replace(/\n$/u, '')
  }
  if (code === null) {
    const raw = state.sliceDoc(node.from, node.to)
    const lines = raw.split('\n')
    code = lines.slice(1, lines[lines.length - 1] === '' ? -2 : -1).join('\n')
  }
  return { info, code }
}

function tableRows(state: EditorState, node: MdNode): { header: boolean; cells: string[] }[] {
  const rows: { header: boolean; cells: string[] }[] = []
  for (const child of childrenOf(node)) {
    if (child.name !== 'TableHeader' && child.name !== 'TableRow') continue
    const cells: string[] = []
    for (const cell of childrenOf(child)) {
      if (cell.name === 'TableCell') cells.push(state.sliceDoc(cell.from, cell.to).replace(/\|/gu, '').trim())
    }
    if (cells.length > 0) rows.push({ header: child.name === 'TableHeader', cells })
  }
  return rows
}

function sanitizedHtml(source: string): string | null {
  const clean = DOMPurify.sanitize(source, {
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'link', 'meta', 'base'],
    FORBID_ATTR: ['style'],
  })
  if (typeof clean !== 'string' || !/<[a-z]/iu.test(clean)) return null
  return clean
}

interface StyleNode { from: number; to: number; className: string; link: boolean }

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
        const name = ref.name
        const node = ref.node as unknown as MdNode
        if (ATOMIC.has(name)) {
          if (hitsActive(state, ref.from, ref.to, active)) return false
          const span = lineSpan(state, ref.from, ref.to)
          if (name === 'Image') {
            const parts = imageParts(state, node)
            const block = span.from === state.doc.lineAt(ref.from).from
              && span.to === state.doc.lineAt(ref.from).to
              && state.sliceDoc(span.from, span.to).trim() === state.sliceDoc(ref.from, ref.to).trim()
            const src = parts === undefined || parts === null ? undefined : host.resolveImage(parts.dest)
            const alt = parts?.alt ?? ''
            addReplace(
              block ? span.from : ref.from,
              block ? span.to : ref.to,
              Decoration.replace({ widget: new ImageWidget(src, alt, block), block }),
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
            const html = sanitizedHtml(state.sliceDoc(ref.from, ref.to))
            if (html !== null) {
              addReplace(span.from, span.to, Decoration.replace({ widget: new HtmlWidget(html), block: true }))
              covered.push(span)
              return false
            }
            return false
          }
          if (name === 'Table') {
            const rows = tableRows(state, node)
            if (rows.length > 0) {
              addReplace(span.from, span.to, Decoration.replace({ widget: new TableWidget(rows), block: true }))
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
        if (style !== undefined) styles.push({ from: ref.from, to: ref.to, className: style, link: name === 'Link' })
        if (name === 'HeaderMark') {
          const line = state.doc.lineAt(ref.from)
          if (active.has(line.number)) return false
          const lineText = state.sliceDoc(line.from, line.to).trim()
          const mark = state.sliceDoc(ref.from, ref.to).trim()
          if (lineText === mark) addReplace(line.from, line.to, Decoration.replace({ widget: new CollapseWidget(), block: true }))
          else addReplace(ref.from, ref.to, Decoration.replace({}))
          return false
        }
        if (name === 'QuoteMark' || name === 'EmphasisMark' || name === 'StrikethroughMark' || name === 'LinkMark' || name === 'LinkTitle') {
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
        const parsed = /^!\[([^\]\n]*)\]\(<([^<>\n]+)>\)/u.exec(rewritten)
          ?? /^!\[([^\]\n]*)\]\(([^)\n]+)\)/u.exec(rewritten)
        if (parsed === null || rewritten === match[0]) continue
        const dest = parsed[2]?.trim() ?? ''
        const line = state.doc.lineAt(from)
        const block = state.sliceDoc(line.from, line.to).trim() === match[0]
        addReplace(
          block ? line.from : from,
          block ? line.to : to,
          Decoration.replace({
            widget: new ImageWidget(host.resolveImage(dest), parsed[1] ?? '', block),
            block,
          }),
        )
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
    for (const part of visible) {
      for (const slice of inactiveParts(state, part, active)) {
        marks.push(Decoration.mark({ class: style.className }).range(slice.from, slice.to))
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
  '&.cm-live .cm-live-quote': {
    boxShadow: 'inset 3px 0 0 var(--dsw-alias-border-l2)',
    paddingLeft: '0.7em',
  },
  '&.cm-live .cm-live-done': {
    color: 'var(--dsw-alias-label-secondary)',
    textDecoration: 'line-through',
  },
  '.cm-live-em': { fontStyle: 'italic' },
  '.cm-live-strong': { fontWeight: '650' },
  '.cm-live-strike': { textDecoration: 'line-through' },
  '.cm-live-code': {
    fontFamily: 'var(--ds-font-family-code)',
    fontSize: '0.92em',
    padding: '0.05em 0.35em',
    borderRadius: '4px',
    backgroundColor: 'var(--dsw-alias-bg-layer-1)',
  },
  '.cm-live-link': {
    color: 'var(--dsw-alias-brand-primary)',
    textDecoration: 'underline',
  },
  '.cm-live-codeblock': {
    margin: '0.35em 0',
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
  '.cm-live-code-info': {
    marginBottom: '0.35em',
    color: 'var(--dsw-alias-label-tertiary)',
    fontFamily: 'var(--dsw-font-family, inherit)',
    fontSize: '11px',
  },
  '.cm-live-image': {
    display: 'block',
    maxWidth: '100%',
    margin: '0.35em 0',
  },
  '.cm-live-image-alt': { color: 'var(--dsw-alias-label-secondary)' },
  '.cm-live-hr': {
    border: 'none',
    borderTop: '1px solid var(--dsw-alias-border-l2)',
    margin: '0.8em 0',
  },
  '.cm-live-table': {
    borderCollapse: 'collapse',
    margin: '0.4em 0',
    width: '100%',
  },
  '.cm-live-table td, .cm-live-table th': {
    border: '1px solid var(--dsw-alias-border-l1)',
    padding: '4px 8px',
    textAlign: 'left',
  },
  '.cm-live-html': { margin: '0.4em 0' },
  '.cm-live-task': { marginRight: '0.35em' },
  '.cm-live-meta': {
    color: 'var(--dsw-alias-label-tertiary)',
    fontSize: '12px',
    marginBottom: '0.6em',
  },
  '.cm-live-collapsed': { display: 'none' },
})

function viewportRanges(view: EditorView): Span[] {
  const doc = view.state.doc.length
  const visible = view.visibleRanges.filter(range => range.to > range.from)
  // An unmeasured editor (first frame, jsdom) reports an empty viewport.
  // Decorate the document until layout exists; past 200k chars stay virtual.
  if ((visible.length === 0 || view.contentHeight === 0) && doc <= 200_000) {
    return [{ from: 0, to: doc }]
  }
  return visible.length > 0 ? visible : [{ from: 0, to: doc }]
}

function livePlugin(host: MarkdownLiveHost) {
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet
    constructor(view: EditorView) {
      this.decorations = buildLiveDecorations(view.state, viewportRanges(view), host)
    }
    update(update: ViewUpdate): void {
      if (
        update.docChanged
        || update.viewportChanged
        || update.selectionSet
        || syntaxTree(update.state) !== syntaxTree(update.startState)
      ) {
        this.decorations = buildLiveDecorations(update.state, viewportRanges(update.view), host)
      }
    }
  }, {
    decorations: value => value.decorations,
  })
}

/** The extensions that turn a markdown editor into live preview. */
export function markdownLiveExtensions(host: MarkdownLiveHost): Extension {
  return [
    liveTheme,
    EditorView.editorAttributes.of({ class: 'cm-live' }),
    livePlugin(host),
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
