/**
 * GFM task-list markers in a markdown document, in the same order the preview
 * renders `li.task-list-item` checkboxes.
 *
 * The host `MarkdownText` draws every task checkbox `disabled`. The preview
 * enables those inputs and, on click, flips the one character inside the
 * matching brackets (`[ ]` ↔ `[x]`) in the editor document, then saves. This
 * module is the source half of that: it finds the markers the renderer will
 * actually draw, at offsets in the ORIGINAL source (the string the editor
 * saves), so a click cannot land on a different line.
 *
 * What is skipped matches the preview, not a looser scan:
 * - a leading closed YAML frontmatter block (`markdownPreviewSource` hides it,
 *   so a task written there is not a checkbox);
 * - fenced code (the GFM parser never makes those list items);
 * - a `[ ]` that is not a task item (no trailing content, a tab-indented
 *   marker, a checkbox inside an HTML run).
 *
 * The grammar is the host's settled one minus the in-repo CJK/Windows
 * extensions, which do not create or remove task items: GFM (`singleTilde:
 * false`) plus math, so a `$$` block is not mistaken for a list. Callers must
 * refuse the click when the marker count or checked-states disagree with the
 * rendered inputs — that is the guard against a rewrite (Obsidian embeds,
 * link rewriting) that did change the set of tasks.
 */
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-math'
import { markdownPreviewSource } from './editor/markdown-frontmatter.ts'

/** One checkbox's source span: the single character inside the brackets. */
export interface MarkdownTaskMarker {
  /** Offset of the character between `[` and `]`. */
  from: number
  /** `from + 1`. */
  to: number
  /** `true` when that character is `x` or `X`. */
  checked: boolean
}

/**
 * The opening line of a task item, starting at the list marker (mdast's
 * position already excludes the blockquote or parent-list indent).
 * `[ ]`, `[x]` and `[X]` are the only GFM checkboxes.
 */
const TASK_LINE_RE = /^(?:[-+*]|\d{1,9}[.)])[ \t]+\[([ xX])\]/

interface MdNode {
  type: string
  checked?: boolean | null
  position?: { start?: { offset?: number | null } }
  children?: MdNode[]
}

/** The preview body and where it begins in `source`. A non-suffix (the
 *  helper returned something else) is parsed as the whole source, so a
 *  marker offset is never applied to the wrong span. */
function previewBody(source: string): { text: string; base: number } {
  const body = markdownPreviewSource(source)
  if (body === source) return { text: source, base: 0 }
  const base = source.length - body.length
  if (base >= 0 && source.slice(base) === body) return { text: body, base }
  return { text: source, base: 0 }
}

/**
 * Task markers in preview order, with offsets into `source`.
 * @param source - the editor document (the bytes a save writes).
 */
export function markdownTaskMarkers(source: string): MarkdownTaskMarker[] {
  const { text, base } = previewBody(source)
  const tree = fromMarkdown(text, {
    extensions: [gfm({ singleTilde: false }), math()],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
  }) as MdNode
  const markers: MarkdownTaskMarker[] = []
  const visit = (node: MdNode): void => {
    if (node.type === 'listItem' && typeof node.checked === 'boolean') {
      const start = node.position?.start?.offset
      if (typeof start === 'number') {
        const lineEnd = text.indexOf('\n', start)
        const line = text.slice(start, lineEnd === -1 ? text.length : lineEnd)
        const match = TASK_LINE_RE.exec(line)
        const inner = match?.[1]
        if (match !== null && inner !== undefined) {
          const checked = inner !== ' '
          // The parser and the brackets must agree. A disagreement means the
          // line is not the checkbox we think it is; dropping the marker
          // makes the caller's count check refuse the write.
          if (checked === node.checked) {
            const from = base + start + match[0].length - 2
            markers.push({ from, to: from + 1, checked })
          }
        }
      }
    }
    for (const child of node.children ?? []) visit(child)
  }
  visit(tree)
  return markers
}

/**
 * Flip the task at `index` (`[ ]` → `[x]`, `[x]`/`[X]` → `[ ]`).
 * @returns the new source, or `null` when `index` is not a marker.
 */
export function toggleMarkdownTask(source: string, index: number): string | null {
  const marker = markdownTaskMarkers(source)[index]
  if (marker === undefined) return null
  const insert = marker.checked ? ' ' : 'x'
  return source.slice(0, marker.from) + insert + source.slice(marker.to)
}
