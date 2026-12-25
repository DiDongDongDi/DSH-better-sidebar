import { describe, expect, it, vi } from 'vitest'
import { openHtmlInSidebarBrowser } from '../src/client/editor/use-markdown-surface.ts'

const URL = 'http://127.0.0.1:3080/sidebar/html/s/page.html'

describe('openHtmlInSidebarBrowser', () => {
  it('opens the host browser tab and does not need a system browser', () => {
    const openTab = vi.fn()
    const opened = openHtmlInSidebarBrowser({
      get(name: string) {
        if (name === 'sidebarRight') return { openTab }
        if (name === 'sidebarRightTabs') return { get: (kind: string) => kind === 'browser' ? {} : undefined }
        return undefined
      },
    }, 'session-1', URL)
    expect(opened).toBe(true)
    expect(openTab).toHaveBeenCalledWith('browser', { params: { url: URL } })
  })

  it('uses the session-scoped open when no surface is mounted', () => {
    const openTabIn = vi.fn()
    const opened = openHtmlInSidebarBrowser({
      get(name: string) {
        if (name === 'sidebarRight') return {
          openTab: () => { throw new Error('sidebarRight: no session surface is mounted') },
          openTabIn,
        }
        if (name === 'sidebarRightTabs') return { get: () => ({}) }
        return undefined
      },
    }, 'session-1', URL)
    expect(opened).toBe(true)
    expect(openTabIn).toHaveBeenCalledWith('session-1', 'browser', { params: { url: URL } })
  })

  it('reports the browser tab missing so the caller can fall back', () => {
    const opened = openHtmlInSidebarBrowser({
      get: () => ({ get: () => undefined, openTab: vi.fn() }),
    }, 'session-1', URL)
    expect(opened).toBe(false)
  })
})
