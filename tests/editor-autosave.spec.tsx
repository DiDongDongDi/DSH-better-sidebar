/**
 * Pause-then-write for the text editor. A keystroke arms one timer; the write
 * goes out only after {@link EDITOR_AUTO_SAVE_DELAY_MS} of quiet, and a second
 * keystroke inside that window collapses into the same request. The host's
 * optimistic concurrency is unchanged: a refused write (fs-conflict) stops
 * the timer instead of retrying, and turning the preference off leaves the
 * manual save as the only path to disk.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { act } from 'react-dom/test-utils'
import { EditorView } from '@codemirror/view'
import { renderRoot, setupReactAct } from './test-utils.ts'
import { SidebarApiError } from '../src/client/shell/api.ts'
import { EDITOR_AUTO_SAVE_DELAY_MS, TextEditor } from '../src/client/editor/text-editor.tsx'
import { createSidebarStore } from '../src/client/shell/state.ts'
import type { EditorToolbarControls, EditorToolbarState, FileViewerProps } from '../src/client/service.ts'

setupReactAct()

const fsWrite = vi.fn()
vi.mock('../src/client/shell/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/client/shell/api.ts')>()
  return {
    ...actual,
    api: { ...actual.api, fsWrite: (...args: unknown[]) => fsWrite(...args) },
  }
})

const CONTENT = 'const a = 1\n'

function viewerProps(overrides: Partial<FileViewerProps> = {}): FileViewerProps {
  return {
    ctx: {} as FileViewerProps['ctx'],
    store: createSidebarStore(),
    scope: { sessionId: 's1', cwd: '/p' },
    path: '/p/a.ts',
    title: 'a.ts',
    viewerId: 'code',
    content: CONTENT,
    mtimeMs: 100,
    toolbar: 'host',
    ...overrides,
  }
}

interface Harness {
  state: () => EditorToolbarState
  controls: () => EditorToolbarControls
  view: () => EditorView
  unmount: () => void
}

function mountEditor(overrides: Partial<FileViewerProps> = {}): Harness {
  const props = viewerProps(overrides)
  let toolbar: EditorToolbarState | undefined
  let controls: EditorToolbarControls | null = null
  const root = renderRoot(createElement(TextEditor, {
    ...props,
    onToolbarState: (state: EditorToolbarState) => { toolbar = state },
    onToolbarControls: (next: EditorToolbarControls | null) => { controls = next },
  }))
  return {
    state: () => {
      if (toolbar === undefined) throw new Error('the editor reported no toolbar state')
      return toolbar
    },
    controls: () => {
      if (controls === null) throw new Error('the editor registered no toolbar controls')
      return controls
    },
    view: () => {
      const host = root.container.querySelector('.cm-editor')
      if (host === null) throw new Error('the mounted editor has no .cm-editor')
      const live = EditorView.findFromDOM(host as HTMLElement)
      if (live === null) throw new Error('the mounted editor has no CodeMirror view')
      return live
    },
    unmount: root.unmount,
  }
}

function type(view: EditorView, insert: string): void {
  act(() => { view.dispatch({ changes: { from: 0, insert } }) })
}

/** Run the autosave timer and the write's microtask. */
async function flushAutoSave(): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(EDITOR_AUTO_SAVE_DELAY_MS) })
  await act(async () => { await Promise.resolve() })
}

beforeEach(() => {
  vi.useFakeTimers()
  fsWrite.mockReset()
  fsWrite.mockResolvedValue({ ok: true, mtimeMs: 999 })
})

afterEach(() => {
  vi.useRealTimers()
  document.body.innerHTML = ''
})

describe('TextEditor autosave', () => {
  it('writes the latest text once the pause elapses, using the loaded mtime', async () => {
    const editor = mountEditor()
    try {
      type(editor.view(), '// first\n')
      expect(fsWrite, 'a keystroke does not write immediately').not.toHaveBeenCalled()
      expect(editor.state().dirty).toBe(true)
      type(editor.view(), '// second\n')
      await act(async () => { await vi.advanceTimersByTimeAsync(EDITOR_AUTO_SAVE_DELAY_MS - 1) })
      expect(fsWrite, 'the pause has not elapsed').not.toHaveBeenCalled()
      await flushAutoSave()
      expect(fsWrite).toHaveBeenCalledTimes(1)
      expect(fsWrite.mock.calls[0]![2]).toBe('// second\n// first\n' + CONTENT)
      expect(fsWrite.mock.calls[0]![3]).toBe(100)
      expect(editor.state()).toMatchObject({ dirty: false, saveState: 'saved' })
    } finally {
      editor.unmount()
    }
  })

  it('lets a manual save cancel the pending autosave', async () => {
    const editor = mountEditor()
    try {
      type(editor.view(), '// now\n')
      await act(async () => { editor.controls().save() })
      await act(async () => { await Promise.resolve() })
      await flushAutoSave()
      expect(fsWrite).toHaveBeenCalledTimes(1)
      expect(fsWrite.mock.calls[0]![2]).toBe('// now\n' + CONTENT)
    } finally {
      editor.unmount()
    }
  })

  it('does not write when the preference is off', async () => {
    const store = createSidebarStore()
    store.setPrefs({ ...store.getPrefs(), editorAutoSave: false })
    const editor = mountEditor({ store })
    try {
      type(editor.view(), '// local only\n')
      await flushAutoSave()
      expect(fsWrite).not.toHaveBeenCalled()
      expect(editor.state().dirty).toBe(true)
      await act(async () => { editor.controls().save() })
      await act(async () => { await Promise.resolve() })
      expect(fsWrite).toHaveBeenCalledTimes(1)
    } finally {
      editor.unmount()
    }
  })

  it('stops retrying after the host refuses with fs-conflict', async () => {
    fsWrite.mockRejectedValue(new SidebarApiError('fs-conflict', 'changed on disk'))
    const editor = mountEditor()
    try {
      type(editor.view(), '// conflict\n')
      await flushAutoSave()
      expect(fsWrite).toHaveBeenCalledTimes(1)
      expect(editor.state().dirty).toBe(true)
      type(editor.view(), '// still conflict\n')
      await flushAutoSave()
      expect(fsWrite, 'a conflict pauses autosave until the banner is resolved').toHaveBeenCalledTimes(1)
    } finally {
      editor.unmount()
    }
  })

  it('writes immediately when a markdown edit returns to preview', async () => {
    const editor = mountEditor({
      path: '/p/a.md',
      title: 'a.md',
      viewerId: 'markdown',
      content: '# title\n',
    })
    try {
      act(() => { editor.controls().setMode('edit') })
      type(editor.view(), 'draft ')
      expect(fsWrite).not.toHaveBeenCalled()
      act(() => { editor.controls().setMode('preview') })
      await act(async () => { await Promise.resolve() })
      expect(fsWrite).toHaveBeenCalledTimes(1)
      expect(fsWrite.mock.calls[0]![2]).toBe('draft # title\n')
    } finally {
      editor.unmount()
    }
  })

  it('drops the dirty flag without writing when the pause lands on the saved text', async () => {
    const editor = mountEditor()
    try {
      const view = editor.view()
      type(view, '// undo me\n')
      act(() => { view.dispatch({ changes: { from: 0, to: '// undo me\n'.length, insert: '' } }) })
      expect(view.state.doc.toString()).toBe(CONTENT)
      await flushAutoSave()
      expect(fsWrite).not.toHaveBeenCalled()
      expect(editor.state()).toMatchObject({ dirty: false, saveState: 'idle' })
    } finally {
      editor.unmount()
    }
  })
})
