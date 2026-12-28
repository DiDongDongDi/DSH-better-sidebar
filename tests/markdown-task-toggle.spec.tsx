/**
 * Markdown preview checkboxes write the file. The host renderer draws task
 * inputs disabled; the preview enables the ones it can map onto the source
 * and a click saves the document with that one bracket flipped.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { act } from 'react-dom/test-utils'
import { renderRoot, setupReactAct } from './test-utils.ts'
import { TextEditor } from '../src/client/editor/text-editor.tsx'
import { createSidebarStore } from '../src/client/shell/state.ts'
import type { FileViewerProps } from '../src/client/service.ts'

setupReactAct()

const fsWrite = vi.fn()
vi.mock('../src/client/shell/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/client/shell/api.ts')>()
  return {
    ...actual,
    api: { ...actual.api, fsWrite: (...args: unknown[]) => fsWrite(...args) },
  }
})

const SOURCE = [
  '---',
  '- [ ] meta',
  '---',
  '',
  '- [ ] alpha',
  '- [x] beta',
  '',
  '```',
  '- [ ] in code',
  '```',
  '',
  '- [ ] gamma',
  '',
].join('\n')

function boxes(container: ParentNode): HTMLInputElement[] {
  return [...container.querySelectorAll<HTMLInputElement>('li.task-list-item input[type="checkbox"]')]
}

beforeEach(() => {
  fsWrite.mockReset()
  fsWrite.mockResolvedValue({ ok: true, mtimeMs: 999 })
})

afterEach(() => {
  document.body.innerHTML = ''
})

describe('markdown preview task checkboxes', () => {
  it('enables the rendered tasks and writes the clicked one back to the file', async () => {
    const store = createSidebarStore()
    const onSaved = vi.fn()
    const root = renderRoot(createElement(TextEditor, {
      ctx: {} as FileViewerProps['ctx'],
      store,
      scope: { sessionId: 's1', cwd: '/p' },
      path: '/p/tasks.md',
      title: 'tasks.md',
      viewerId: 'markdown',
      content: SOURCE,
      mtimeMs: 100,
      toolbar: 'host',
      onSaved,
    }))
    try {
      const before = boxes(root.container)
      // Frontmatter and the fenced example are not checkboxes.
      expect(before.map(box => box.checked)).toEqual([false, true, false])
      expect(before.every(box => box.disabled)).toBe(false)
      expect(before.map(box => box.dataset.dshTaskIndex)).toEqual(['0', '1', '2'])

      // Observe DOM mutations under the preview container to verify the toggle
      // flips the checkbox in place without re-rendering the markdown tree.
      const mutations: MutationRecord[] = []
      const observer = new MutationObserver((records) => { mutations.push(...records) })
      observer.observe(root.container, { childList: true, subtree: true })

      await act(async () => { before[2]!.click() })
      await act(async () => { await Promise.resolve() })
      observer.disconnect()

      expect(fsWrite).toHaveBeenCalledTimes(1)
      const written = fsWrite.mock.calls[0]![2] as string
      expect(written).toContain('- [ ] meta')
      expect(written).toContain('- [ ] alpha')
      expect(written).toContain('- [x] beta')
      expect(written).toContain('- [ ] in code')
      expect(written).toContain('- [x] gamma')
      expect(written).not.toContain('- [ ] gamma')
      // The preview follows the saved text in place without rebuilding the DOM.
      const after = boxes(root.container)
      expect(after.map(box => box.checked)).toEqual([false, true, true])
      expect(after[2]).toBe(before[2])
      expect(mutations).toHaveLength(0)
      expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({
        content: written,
        mtimeMs: 999,
        skipReload: true,
      }))
      expect(fsWrite.mock.calls[0]![3]).toBe(100)
    } finally {
      root.unmount()
    }
  })

  it('queues rapid consecutive toggles while a save is in flight without re-rendering', async () => {
    let resolveFirst!: (value: { ok: boolean, mtimeMs: number }) => void
    const firstSave = new Promise<{ ok: boolean, mtimeMs: number }>((resolve) => {
      resolveFirst = resolve
    })
    fsWrite
      .mockReturnValueOnce(firstSave)
      .mockResolvedValueOnce({ ok: true, mtimeMs: 1001 })

    const store = createSidebarStore()
    const root = renderRoot(createElement(TextEditor, {
      ctx: {} as FileViewerProps['ctx'],
      store,
      scope: { sessionId: 's1', cwd: '/p' },
      path: '/p/tasks.md',
      title: 'tasks.md',
      viewerId: 'markdown',
      content: SOURCE,
      mtimeMs: 100,
      toolbar: 'host',
    }))
    try {
      const before = boxes(root.container)
      const mutations: MutationRecord[] = []
      const observer = new MutationObserver((records) => { mutations.push(...records) })
      observer.observe(root.container, { childList: true, subtree: true })

      // Click the first checkbox (starts fsWrite #1), then immediately click
      // the third checkbox before fsWrite #1 resolves.
      await act(async () => { before[0]!.click() })
      await act(async () => { before[2]!.click() })

      expect(boxes(root.container).map(box => box.checked)).toEqual([true, true, true])
      expect(fsWrite).toHaveBeenCalledTimes(1)
      expect(fsWrite.mock.calls[0]![2]).toContain('- [x] alpha')
      expect(fsWrite.mock.calls[0]![2]).toContain('- [ ] gamma')

      // Settling the first write flushes the pending toggle automatically.
      await act(async () => {
        resolveFirst({ ok: true, mtimeMs: 1000 })
        await Promise.resolve()
        await Promise.resolve()
      })
      observer.disconnect()

      expect(fsWrite).toHaveBeenCalledTimes(2)
      expect(fsWrite.mock.calls[1]![2]).toContain('- [x] alpha')
      expect(fsWrite.mock.calls[1]![2]).toContain('- [x] gamma')
      expect(fsWrite.mock.calls[1]![3]).toBe(1000)
      expect(boxes(root.container).map(box => box.checked)).toEqual([true, true, true])
      expect(mutations).toHaveLength(0)
    } finally {
      root.unmount()
    }
  })
})
