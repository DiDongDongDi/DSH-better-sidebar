import type { EditorState, Extension, TransactionSpec } from '@codemirror/state'
import { syntaxTree } from '@codemirror/language'
import { EditorSelection } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

const CODE_NODE_NAMES = new Set([
  'InlineCode',
  'FencedCode',
  'CodeBlock',
  'CodeText',
  'CodeMark',
  'CodeInfo',
])

function isInsideCode(state: EditorState, pos: number): boolean {
  let node: ReturnType<typeof syntaxTree>['topNode'] | null = syntaxTree(state).resolveInner(pos, -1)
  while (node !== null) {
    if (CODE_NODE_NAMES.has(node.name))
      return true
    node = node.parent
  }
  return false
}

/**
 * When typing a space immediately after `->` in Markdown (outside code spans
 * and fenced code blocks, and excluding `-->`), replace `->` + space with
 * `→ ` (rightwards arrow followed by a space).
 */
export function buildMarkdownArrowTransaction(
  state: EditorState,
  from: number,
  to: number,
  text: string,
): TransactionSpec | null {
  if (state.readOnly)
    return null
  if (from !== to || text !== ' ')
    return null
  if (from < 2)
    return null
  if (state.sliceDoc(from - 2, from) !== '->')
    return null
  if (from >= 3 && state.sliceDoc(from - 3, from - 2) === '-')
    return null
  if (isInsideCode(state, from - 1))
    return null

  return {
    changes: { from: from - 2, to, insert: '→ ' },
    selection: EditorSelection.cursor(from),
    userEvent: 'input.type',
  }
}

export function createMarkdownArrowExtension(): Extension {
  return EditorView.inputHandler.of((view, from, to, text) => {
    if (view.composing)
      return false
    const spec = buildMarkdownArrowTransaction(view.state, from, to, text)
    if (spec === null)
      return false
    view.dispatch(spec)
    return true
  })
}
