/**
 * The right-sidebar tab menu's "mention this file" row. A file address becomes
 * the same composer `@` the explorer button inserts; a tab that is not a file
 * adds no row. Absolute paths go through the workspace projection; a relative
 * address whose cwd is not known yet keeps the address spelling.
 */
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { setupReactAct } from './test-utils.ts'

setupReactAct()

vi.mock('../src/client/sidechat/reference-in-chat.ts', () => ({
  referenceInChat: vi.fn(),
}))

vi.mock('../src/client/sidechat/conversation-draft.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/client/sidechat/conversation-draft.ts')>(
    '../src/client/sidechat/conversation-draft.ts',
  )
  return {
    ...actual,
    insertDraftReference: vi.fn(),
    appendToDraft: vi.fn(),
  }
})

import { appendToDraft, insertDraftReference as insertFileReference } from '../src/client/sidechat/conversation-draft.ts'
import { referenceInChat } from '../src/client/sidechat/reference-in-chat.ts'
import { createNativeTabRecords } from '../src/client/native/tab-adapter.tsx'
import {
  referenceOpenedTab, tabMentionPath, TabReferenceMenuItem,
} from '../src/client/native/tab-menu-reference.tsx'
import { sessionFileAddress, absoluteFileAddress } from '../src/client/shell/resource-address.ts'
import type { Context } from '../src/shared/context-types.ts'

function cwdContext(cwd: string | undefined): Context {
  return {
    sessions: {
      list: {
        getSnapshot: () => ({ byId: cwd === undefined ? {} : { s1: { cwd } } }),
      },
    },
  } as unknown as Context
}

function mountItem(contentId: string, records = createNativeTabRecords()): {
  dismiss: ReturnType<typeof vi.fn>
  unmount: () => void
} {
  const container = document.createElement('div')
  document.body.append(container)
  const dismiss = vi.fn()
  const root: Root = createRoot(container)
  act(() => {
    root.render(createElement(TabReferenceMenuItem, {
      ctx: cwdContext('/work'),
      records,
      sessionId: 's1',
      tab: { id: 'tab-1', contentId },
      dismiss,
    }))
  })
  return {
    dismiss,
    unmount: () => {
      act(() => { root.unmount() })
      container.remove()
    },
  }
}

afterEach(() => {
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

describe('tabMentionPath', () => {
  const base = (id: string): string | undefined => id === 's1' ? '/work' : undefined

  it('joins a session-relative file onto the stored cwd and drops a line spec', () => {
    expect(tabMentionPath(sessionFileAddress('s1', 'docs/a.md'), base)).toEqual({
      path: '/work/docs/a.md', absolute: true,
    })
    expect(tabMentionPath(sessionFileAddress('s1', 'docs/a.md:12'), base)).toEqual({
      path: '/work/docs/a.md', absolute: true,
    })
  })

  it('keeps an absolute address and a session path that is already absolute', () => {
    expect(tabMentionPath(absoluteFileAddress('/repo/notes.md'), base)).toEqual({
      path: '/repo/notes.md', absolute: true,
    })
    expect(tabMentionPath(sessionFileAddress('s1', '/outside/a.md'), base)).toEqual({
      path: '/outside/a.md', absolute: true,
    })
  })

  it('keeps a relative address when the cwd is not known yet', () => {
    expect(tabMentionPath(sessionFileAddress('s1', 'docs/a.md'), () => undefined)).toEqual({
      path: 'docs/a.md', absolute: false,
    })
  })

  it('refuses a tab that is not a file', () => {
    expect(tabMentionPath('guide', base)).toBeUndefined()
    expect(tabMentionPath('dsh-resource://terminal/1', base)).toBeUndefined()
  })
})

describe('referenceOpenedTab', () => {
  it('mentions an absolute file through the workspace projection', () => {
    referenceOpenedTab(cwdContext('/work'), 's1', sessionFileAddress('s1', 'docs/a.md'), false)
    expect(referenceInChat).toHaveBeenCalledWith(expect.anything(), 's1', '/work/docs/a.md', false)
    expect(insertFileReference).not.toHaveBeenCalled()
  })

  it('mentions a folder window as a directory', () => {
    referenceOpenedTab(cwdContext('/work'), 's1', sessionFileAddress('s1', 'docs'), true)
    expect(referenceInChat).toHaveBeenCalledWith(expect.anything(), 's1', '/work/docs', true)
  })

  it('mentions a relative file with the address spelling when the cwd is missing', () => {
    referenceOpenedTab(cwdContext(undefined), 's1', sessionFileAddress('s1', 'docs/a.md'), false)
    expect(insertFileReference).toHaveBeenCalledWith(expect.anything(), 's1', { label: 'docs/a.md', ref: 'docs/a.md', text: 'docs/a.md' })
    expect(referenceInChat).not.toHaveBeenCalled()
  })

  it('mentions a relative folder as a finished directory token', () => {
    referenceOpenedTab(cwdContext(undefined), 's1', sessionFileAddress('s1', 'docs'), true)
    expect(appendToDraft).toHaveBeenCalledWith(expect.anything(), 's1', '@docs/ ')
  })

  it('does nothing for an empty session or a non-file tab', () => {
    referenceOpenedTab(cwdContext('/work'), '', sessionFileAddress('s1', 'docs/a.md'), false)
    referenceOpenedTab(cwdContext('/work'), 's1', 'guide', false)
    expect(referenceInChat).not.toHaveBeenCalled()
    expect(insertFileReference).not.toHaveBeenCalled()
  })
})

describe('TabReferenceMenuItem', () => {
  it('renders nothing for a tab that is not a file', () => {
    const { unmount } = mountItem('guide')
    try {
      expect(document.querySelector('[role="menuitem"]')).toBeNull()
    } finally {
      unmount()
    }
  })

  it('mentions the file and dismisses the menu', () => {
    const { dismiss, unmount } = mountItem(sessionFileAddress('s1', 'docs/方案.md'))
    try {
      const item = document.querySelector<HTMLButtonElement>('[role="menuitem"]')
      expect(item?.textContent).toBe('Mention this file in the input')
      act(() => { item?.click() })
      expect(dismiss).toHaveBeenCalledTimes(1)
      expect(referenceInChat).toHaveBeenCalledWith(expect.anything(), 's1', '/work/docs/方案.md', false)
    } finally {
      unmount()
    }
  })

  it('mentions a folder window as a directory', () => {
    const records = createNativeTabRecords()
    records.ensure({
      sessionId: 's1',
      id: 'tab-1',
      kind: 'editor',
      title: 'docs',
      params: { path: '/work/docs', meta: { dir: true } },
      scope: { sessionId: 's1', cwd: '/work' },
    })
    const { unmount } = mountItem(sessionFileAddress('s1', 'docs'), records)
    try {
      const item = document.querySelector<HTMLButtonElement>('[role="menuitem"]')
      act(() => { item?.click() })
      expect(referenceInChat).toHaveBeenCalledWith(expect.anything(), 's1', '/work/docs', true)
    } finally {
      unmount()
    }
  })
})
