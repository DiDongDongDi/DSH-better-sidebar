// @vitest-environment jsdom
import type { Context, SidebarForkOptions } from '../../src/shared/context-types.ts'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  copyNativeSidebarLayout,
  installForkInheritance,
  NATIVE_SIDEBAR_STORAGE_PREFIX,
  rewriteSessionContentId,
} from '../../src/client/shell/fork-inherit.ts'
import {
  createSidebarStore,
  makeDefaultState,
  openTabInBottomPane,
  toggleExpanded,
} from '../../src/client/shell/state.ts'

/**
 * Fork sidebar inheritance (src/client/shell/fork-inherit.ts +
 * `SidebarStore.seedFromSession`): a forked child opens with the parent's
 * native right-column layout and bottom-workbench state, copied inside the
 * chained `onCreated` before any caller can open the child.
 */

const PARENT = 'parent-1'
const CHILD = 'child-1'

const parentSurface = {
  layout: {
    nodes: {
      pane1: {
kind: 'pane',
id: 'pane1',
host: 'dock',
tabs: ['tab1', 'tab2'],
activeTabId: 'tab2',
},
    },
    tabs: {
      tab1: {
id: 'tab1',
kind: 'files',
contentId: 'sidebar://files',
title: 'Files',
},
      tab2: {
id: 'tab2',
kind: 'editor',
contentId: 'dsh-resource:///work/notes.md',
title: 'notes.md',
},
    },
    rootId: 'pane1',
    floats: [],
    activePaneId: 'pane1',
    expanded: true,
    mode: 'push',
  },
  minted: 2,
}

function seedParentNativeLayout(): void {
  localStorage.setItem(
    `${NATIVE_SIDEBAR_STORAGE_PREFIX}.${PARENT}`,
    JSON.stringify({
      bySession: {
        [PARENT]: parentSurface,
        'someone-else': {
layout: { rootId: 'pane9' },
minted: 9,
},
      },
    }),
  )
}

/** Visit the parent in a fresh store and dirty its workbench state. */
function seedParentWorkbench(store: ReturnType<typeof createSidebarStore>): void {
  store.setSession(PARENT)
  store.reduce(state => openTabInBottomPane(state, {
    id: 'editor:/work/notes.md',
    type: 'editor',
    title: 'notes.md',
    path: '/work/notes.md',
  }))
  store.reduce(state => toggleExpanded(state, '/work/src'))
  // `revealed` is transient by design: the seed must not carry it over.
  store.reduce(state => ({
...state,
revealed: ['/work/src/a.ts'],
}))
}

beforeEach(() => {
  localStorage.clear()
})

describe('copyNativeSidebarLayout', () => {
  it('copies the parent surface under the child key, dropping other sessions', () => {
    seedParentNativeLayout()
    expect(copyNativeSidebarLayout(PARENT, CHILD, localStorage)).toBe(true)
    const raw = localStorage.getItem(`${NATIVE_SIDEBAR_STORAGE_PREFIX}.${CHILD}`)
    expect(raw).not.toBeNull()
    const parsed = JSON.parse(raw!) as { bySession: Record<string, typeof parentSurface> }
    expect(Object.keys(parsed.bySession)).toEqual([CHILD])
    expect(parsed.bySession[CHILD]).toEqual(parentSurface)
    // The parent record is untouched.
    const parentRaw = JSON.parse(localStorage.getItem(`${NATIVE_SIDEBAR_STORAGE_PREFIX}.${PARENT}`)!) as { bySession: Record<string, unknown> }
    expect(Object.keys(parentRaw.bySession).sort()).toEqual([PARENT, 'someone-else'])
  })

  it('never overwrites a child that already has a layout', () => {
    seedParentNativeLayout()
    localStorage.setItem(`${NATIVE_SIDEBAR_STORAGE_PREFIX}.${CHILD}`, '{"bySession":{"child-1":"keep-me"}}')
    expect(copyNativeSidebarLayout(PARENT, CHILD, localStorage)).toBe(false)
    expect(localStorage.getItem(`${NATIVE_SIDEBAR_STORAGE_PREFIX}.${CHILD}`)).toBe('{"bySession":{"child-1":"keep-me"}}')
  })

  it('does nothing for a missing or corrupt parent layout, or the same id', () => {
    expect(copyNativeSidebarLayout('nope', CHILD, localStorage)).toBe(false)
    localStorage.setItem(`${NATIVE_SIDEBAR_STORAGE_PREFIX}.broken`, 'not json')
    expect(copyNativeSidebarLayout('broken', CHILD, localStorage)).toBe(false)
    seedParentNativeLayout()
    expect(copyNativeSidebarLayout(PARENT, PARENT, localStorage)).toBe(false)
    expect(localStorage.getItem(`${NATIVE_SIDEBAR_STORAGE_PREFIX}.${CHILD}`)).toBeNull()
  })

  it('fails soft when storage writes throw', () => {
    seedParentNativeLayout()
    const quotaFull = {
      getItem: (key: string) => localStorage.getItem(key),
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
    }
    expect(copyNativeSidebarLayout(PARENT, CHILD, quotaFull)).toBe(false)
  })
})

describe('sidebarStore.seedFromSession', () => {
  it('clones the visited parent state, sanitized, and persists it immediately', () => {
    const store = createSidebarStore()
    seedParentWorkbench(store)
    const parentState = store.getSessionState(PARENT)!
    expect(store.seedFromSession(CHILD, PARENT)).toBe(true)
    const childState = store.getSessionState(CHILD)!
    expect(childState).not.toBe(parentState)
    expect(childState.expanded).toEqual(['/work/src'])
    expect(childState.bottomOpen).toBe(true)
    expect(childState.revealed).toEqual([])
    expect(childState.bottomSplits).toEqual(parentState.bottomSplits)
    // Written through synchronously: a reload before the child is ever
    // opened would still restore the inherited state.
    const persisted = JSON.parse(localStorage.getItem(`dsh-sidebar:v1:${CHILD}`)!) as { expanded: string[] }
    expect(persisted.expanded).toEqual(['/work/src'])
  })

  it('keeps the child independent: later edits do not leak into the parent', () => {
    const store = createSidebarStore()
    seedParentWorkbench(store)
    store.seedFromSession(CHILD, PARENT)
    store.setSession(CHILD)
    store.reduce(state => toggleExpanded(state, '/elsewhere'))
    expect(store.getSessionState(PARENT)!.expanded).toEqual(['/work/src'])
    expect(store.getSessionState(CHILD)!.expanded).toEqual(['/work/src', '/elsewhere'])
  })

  it('is a no-op when the child already has state, or the ids match', () => {
    const store = createSidebarStore()
    seedParentWorkbench(store)
    expect(store.seedFromSession(PARENT, PARENT)).toBe(false)
    store.setSession(CHILD)
    const childBefore = store.getSessionState(CHILD)
    expect(store.seedFromSession(CHILD, PARENT)).toBe(false)
    expect(store.getSessionState(CHILD)).toBe(childBefore)
  })

  it('seeds from a persisted-only parent never visited this run', () => {
    const ghost = {
...makeDefaultState(),
expanded: ['/ghost/dir'],
bottomOpen: true,
}
    localStorage.setItem('dsh-sidebar:v1:ghost', JSON.stringify(ghost))
    const store = createSidebarStore()
    expect(store.seedFromSession('ghost-child', 'ghost')).toBe(true)
    expect(store.getSessionState('ghost-child')!.expanded).toEqual(['/ghost/dir'])
  })

  it('does nothing when the parent never had any state', () => {
    const store = createSidebarStore()
    expect(store.seedFromSession(CHILD, 'never-seen')).toBe(false)
    expect(store.getSessionState(CHILD)).toBeUndefined()
    expect(localStorage.getItem(`dsh-sidebar:v1:${CHILD}`)).toBeNull()
  })
})

describe('installForkInheritance', () => {
  function fakeSessions(forkImpl: (opts: SidebarForkOptions) => Promise<string>) {
    const fork = vi.fn(forkImpl)
    return {
sessions: { fork },
fork,
}
  }

  it('copies both sidebars inside onCreated, before the caller callback runs', async () => {
    const store = createSidebarStore()
    seedParentWorkbench(store)
    seedParentNativeLayout()
    const { sessions, fork } = fakeSessions(async (opts) => {
      opts.onCreated?.(CHILD)
      return CHILD
    })
    const ctx = { sessions } as unknown as Context
    const dispose = installForkInheritance(ctx, store)
    try {
      const atCallback = vi.fn((childId: string) => ({
        childId,
        nativeCopied: localStorage.getItem(`${NATIVE_SIDEBAR_STORAGE_PREFIX}.${CHILD}`) !== null,
        workbenchCopied: store.getSessionState(CHILD)?.expanded ?? [],
      }))
      const childId = await sessions.fork({
sessionId: PARENT,
onCreated: (id) => { atCallback(id) },
})
      expect(childId).toBe(CHILD)
      expect(fork).toHaveBeenCalledTimes(1)
      // The whole point of the chained onCreated: by the time the caller's
      // own callback (which may open the child) runs, both copies exist.
      expect(atCallback).toHaveBeenCalledWith(CHILD)
      const seen = atCallback.mock.results[0]!.value as { nativeCopied: boolean, workbenchCopied: string[] }
      expect(seen.nativeCopied).toBe(true)
      expect(seen.workbenchCopied).toEqual(['/work/src'])
    }
    finally {
      dispose()
    }
    // Unwrapped on dispose: the host method is back, byte-identical.
    expect(sessions.fork).toBe(fork)
  })

  it('still inherits when the caller passes no onCreated', async () => {
    const store = createSidebarStore()
    seedParentWorkbench(store)
    seedParentNativeLayout()
    const { sessions } = fakeSessions(async () => CHILD)
    const dispose = installForkInheritance({ sessions } as unknown as Context, store)
    try {
      await sessions.fork({ sessionId: PARENT })
      expect(store.getSessionState(CHILD)?.expanded).toEqual(['/work/src'])
      expect(localStorage.getItem(`${NATIVE_SIDEBAR_STORAGE_PREFIX}.${CHILD}`)).not.toBeNull()
    }
    finally {
      dispose()
    }
  })

  it('propagates fork failures untouched and copies nothing', async () => {
    const store = createSidebarStore()
    seedParentWorkbench(store)
    seedParentNativeLayout()
    const { sessions } = fakeSessions(async () => {
      throw new Error('fork failed')
    })
    const dispose = installForkInheritance({ sessions } as unknown as Context, store)
    try {
      await expect(sessions.fork({ sessionId: PARENT })).rejects.toThrow('fork failed')
      expect(store.getSessionState(CHILD)).toBeUndefined()
      expect(localStorage.getItem(`${NATIVE_SIDEBAR_STORAGE_PREFIX}.${CHILD}`)).toBeNull()
    }
    finally {
      dispose()
    }
  })

  it('refuses to stack a second install, and restores prototype methods by deletion', async () => {
    const store = createSidebarStore()
    const proto = {
      fork: vi.fn(async (opts: SidebarForkOptions) => {
        opts.onCreated?.(CHILD)
        return CHILD
      }),
    }
    const sessions = Object.create(proto) as { fork: typeof proto.fork }
    const ctx = { sessions } as unknown as Context
    const disposeFirst = installForkInheritance(ctx, store)
    const wrapped = sessions.fork
    expect(wrapped).not.toBe(proto.fork)
    const disposeSecond = installForkInheritance(ctx, store)
    expect(sessions.fork).toBe(wrapped)
    disposeSecond()
    expect(sessions.fork).toBe(wrapped)
    disposeFirst()
    // The prototype method was shadowed, not replaced: deleting the own
    // property exposes it again.
    expect(Object.hasOwn(sessions, 'fork')).toBe(false)
    expect(sessions.fork).toBe(proto.fork)
  })

  it('rewrites parent-scoped dsh-resource file contentIds to the child session', () => {
    expect(rewriteSessionContentId('dsh-resource://file/session/parent-1/notes/a.md#L10', PARENT, CHILD))
      .toBe('dsh-resource://file/session/child-1/notes/a.md#L10')
    expect(rewriteSessionContentId('dsh-resource://file/session/other-session/notes/a.md', PARENT, CHILD))
      .toBe('dsh-resource://file/session/other-session/notes/a.md')
    expect(rewriteSessionContentId('sidebar://files', PARENT, CHILD))
      .toBe('sidebar://files')

    localStorage.setItem(
      `${NATIVE_SIDEBAR_STORAGE_PREFIX}.${PARENT}`,
      JSON.stringify({
        bySession: {
          [PARENT]: {
            ...parentSurface,
            layout: {
              ...parentSurface.layout,
              tabs: {
                tab1: parentSurface.layout.tabs.tab1,
                tab2: {
                  id: 'tab2',
                  kind: 'editor',
                  contentId: `dsh-resource://file/session/${PARENT}/NEW_NOTES/doc.md`,
                  title: 'doc.md',
                },
              },
            },
          },
        },
      }),
    )
    expect(copyNativeSidebarLayout(PARENT, CHILD, localStorage)).toBe(true)
    const copied = JSON.parse(localStorage.getItem(`${NATIVE_SIDEBAR_STORAGE_PREFIX}.${CHILD}`)!) as {
      bySession: Record<string, { layout: { tabs: Record<string, { contentId: string }> } }>
    }
    expect(copied.bySession[CHILD]!.layout.tabs.tab1!.contentId).toBe('sidebar://files')
    expect(copied.bySession[CHILD]!.layout.tabs.tab2!.contentId)
      .toBe(`dsh-resource://file/session/${CHILD}/NEW_NOTES/doc.md`)
  })

  it('pins the forked child when the parent session is pinned', async () => {
    const store = createSidebarStore()
    const pinSession = vi.fn(async () => {})
    const { sessions } = fakeSessions(async () => CHILD)
    const ctx = {
      sessions,
      workspaces: {
        list: {
          getSnapshot: () => ({
            phase: 'ready' as const,
            state: 'idle' as const,
            items: [],
            pinnedSessionIds: [PARENT],
          }),
        },
        pinSession,
      },
    } as unknown as Context
    const dispose = installForkInheritance(ctx, store)
    try {
      await sessions.fork({ sessionId: PARENT })
      expect(pinSession).toHaveBeenCalledExactlyOnceWith(CHILD)
    }
    finally {
      dispose()
    }
  })

  it('does not pin the forked child when the parent session is not pinned', async () => {
    const store = createSidebarStore()
    const pinSession = vi.fn(async () => {})
    const { sessions } = fakeSessions(async () => CHILD)
    const ctx = {
      sessions,
      workspaces: {
        list: {
          getSnapshot: () => ({
            phase: 'ready' as const,
            state: 'idle' as const,
            items: [],
            pinnedSessionIds: ['someone-else'],
          }),
        },
        pinSession,
      },
    } as unknown as Context
    const dispose = installForkInheritance(ctx, store)
    try {
      await sessions.fork({ sessionId: PARENT })
      expect(pinSession).not.toHaveBeenCalled()
    }
    finally {
      dispose()
    }
  })
})
