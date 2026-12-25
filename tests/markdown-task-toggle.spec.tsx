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
      // Frontmatter and the fenced example are not checkboxes.
      expect(before.map(box => box.checked)).toEqual([false, true, false])
      expect(before.every(box => box.disabled)).toBe(false)
      expect(before.map(box => box.dataset.dshTaskIndex)).toEqual(['0', '1', '2'])

      await act(async () => { before[2]!.click() })
      await act(async () => { await Promise.resolve() })

      expect(fsWrite).toHaveBeenCalledTimes(1)
      const written = fsWrite.mock.calls[0]![2] as string
      expect(written).toContain('- [ ] meta')
      expect(written).toContain('- [ ] alpha')
      expect(written).toContain('- [x] beta')
      expect(written).toContain('- [ ] in code')
      expect(written).toContain('- [x] gamma')
      expect(written).not.toContain('- [ ] gamma')
      // The preview follows the saved text instead of snapping back to the
      // pre-click document while the host reload is still in flight.
      expect(boxes(root.container).map(box => box.checked)).toEqual([false, true, true])
      expect(fsWrite.mock.calls[0]![3]).toBe(100)
    } finally {
      root.unmount()
    }
  })
})
