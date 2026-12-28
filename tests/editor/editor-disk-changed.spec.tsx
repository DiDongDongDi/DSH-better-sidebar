import type { EditorToolbarState, FileViewerProps } from '../../src/client/service.ts'
import type { SidebarTab } from '../../src/client/shell/state.ts'
import type { Context } from '../../src/shared/context-types.ts'
import { createElement, useEffect } from 'react'
import { act } from 'react-dom/test-utils'
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EditorHost } from '../../src/client/editor/editor-host.tsx'
import { t } from '../../src/client/locales/index.ts'
import { createBetterSidebarService } from '../../src/client/service.ts'
import { createSidebarStore } from '../../src/client/shell/state.ts'
import { renderRoot, setupReactAct } from '../test-utils.ts'

setupReactAct()

const fsRead = vi.fn()
const changesOps = vi.fn()
let capturedWatchOnChange: ((names: readonly string[] | undefined) => void) | null = null

vi.mock('../../src/client/shell/api.ts', () => ({
  api: {
    fsRead: (...args: unknown[]) => fsRead(...args),
    changesOps: (...args: unknown[]) => changesOps(...args),
    mediaUrl: () => '',
  },
  downloadUrl: () => '/sidebar/file',
  mediaUrl: () => '/sidebar/file',
  isOutsideWorkspaceMessage: () => false,
}))

vi.mock('../../src/client/use-file-disk-watch.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/client/use-file-disk-watch.ts')>()
  return {
    ...actual,
    useFileDiskWatch: (options: { onChange: (names: readonly string[] | undefined) => void }) => {
      capturedWatchOnChange = options.onChange
    },
  }
})

let latestViewerProps: FileViewerProps | null = null

function StubViewer(props: FileViewerProps) {
  latestViewerProps = props
  useEffect(() => {
    props.onToolbarState?.({
      modes: true,
      mode: 'live',
      live: true,
      dirty: false,
      editable: true,
      saveState: 'idle',
    })
  }, [])
  return createElement('div', { 'data-testid': 'stub-viewer' }, props.content ?? '')
}

function makeHarness(filePath = '/ws/note.md') {
  const store = createSidebarStore()
  const sessionId = `disk-watch-${Math.random().toString(36).slice(2)}`
  store.setSession(sessionId)
  const service = createBetterSidebarService(store)
  service.registerFileViewer({
    id: 'markdown',
    priority: 100,
    exts: ['md'],
    fetchStrategy: 'fsRead',
    component: StubViewer,
  })
  const ctx = {
    get: (name: string) => (name === 'betterSidebar' ? service : undefined),
  } as unknown as Context
  const tab: SidebarTab = {
    id: 'tab-1',
    type: 'editor',
    title: 'note.md',
    path: filePath,
  }
  return { store, ctx, tab, scope: { sessionId, cwd: '/ws' } }
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

function emitToolbar(patch: Partial<EditorToolbarState>): void {
  act(() => {
    latestViewerProps?.onToolbarState?.({
      modes: true,
      mode: 'live',
      live: true,
      dirty: false,
      editable: true,
      saveState: 'idle',
      ...patch,
    })
  })
}

describe('EditorHost diskChanged false-positive guard', () => {
  beforeEach(() => {
    localStorage.clear()
    fsRead.mockReset()
    changesOps.mockReset().mockResolvedValue({ events: [], lastSeq: 0 })
    capturedWatchOnChange = null
    latestViewerProps = null
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('does not show diskChanged when a delayed self-save watch echo arrives while dirty', async () => {
    let now = 10_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    const { store, ctx, tab, scope } = makeHarness()
    fsRead.mockResolvedValueOnce({ kind: 'text', content: 'v1', size: 2, mtimeMs: 100 })

    const view = renderRoot(createElement(EditorHost, {
      ctx,
      store,
      scope,
      tab,
      visible: true,
      expanded: [],
      revealed: [],
      onToggleDir: () => {},
      onReferenceFile: () => {},
    }))
    await flush()

    // User edits and autosave writes v2, then user keeps typing (dirty=true, saveState=idle).
    act(() => {
      latestViewerProps?.onSaved?.({ content: 'v2', mtimeMs: 200 })
    })
    emitToolbar({ dirty: true, saveState: 'idle' })

    // Advance past the 1s ignore window and deliver the delayed fs-watch echo for v2.
    now += 2_000
    fsRead.mockResolvedValueOnce({ kind: 'text', content: 'v2', size: 2, mtimeMs: 200 })
    await act(async () => {
      capturedWatchOnChange?.(['note.md'])
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(view.container.textContent).not.toContain(t('diskChanged'))
    view.unmount()
  })

  it('does not show diskChanged on an unnamed directory watch event when the file bytes are unchanged', async () => {
    const { store, ctx, tab, scope } = makeHarness()
    fsRead.mockResolvedValueOnce({ kind: 'text', content: 'v1', size: 2, mtimeMs: 100 })

    const view = renderRoot(createElement(EditorHost, {
      ctx,
      store,
      scope,
      tab,
      visible: true,
      expanded: [],
      revealed: [],
      onToggleDir: () => {},
      onReferenceFile: () => {},
    }))
    await flush()

    emitToolbar({ dirty: true, saveState: 'idle' })

    fsRead.mockResolvedValueOnce({ kind: 'text', content: 'v1', size: 2, mtimeMs: 100 })
    await act(async () => {
      capturedWatchOnChange?.(undefined)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(view.container.textContent).not.toContain(t('diskChanged'))
    view.unmount()
  })

  it('shows diskChanged when an external writer truly modifies the file while dirty, and clears it after a successful save', async () => {
    const { store, ctx, tab, scope } = makeHarness()
    fsRead.mockResolvedValueOnce({ kind: 'text', content: 'v1', size: 2, mtimeMs: 100 })

    const view = renderRoot(createElement(EditorHost, {
      ctx,
      store,
      scope,
      tab,
      visible: true,
      expanded: [],
      revealed: [],
      onToggleDir: () => {},
      onReferenceFile: () => {},
    }))
    await flush()

    emitToolbar({ dirty: true, saveState: 'idle' })

    // External writer modifies disk content to 'external'.
    fsRead.mockResolvedValueOnce({ kind: 'text', content: 'external', size: 8, mtimeMs: 300 })
    await act(async () => {
      capturedWatchOnChange?.(['note.md'])
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(view.container.textContent).toContain(t('diskChanged'))

    // Once this editor saves cleanly, the stale banner clears.
    act(() => {
      latestViewerProps?.onSaved?.({ content: 'my-final', mtimeMs: 400 })
    })
    expect(view.container.textContent).not.toContain(t('diskChanged'))
    view.unmount()
  })
})
