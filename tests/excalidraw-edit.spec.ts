/**
 * The exported-image → Excalidraw scene hand-off (`excalidraw-edit.ts`).
 */
import { describe, expect, it } from 'vitest'
import { excalidrawEditTarget, excalidrawSiblingExists } from '../src/client/excalidraw-edit.ts'

const PNG = 'http://localhost:3080/sidebar/file?sessionId=s1&cwd=%2Fwork&path=excalidraw%2Fflow.png'

describe('excalidrawEditTarget', () => {
  it('points a plain png export at the sibling excalidraw scene', () => {
    const target = excalidrawEditTarget(PNG)
    expect(target?.sessionId).toBe('s1')
    expect(target?.cwd).toBe('/work')
    expect(target?.path).toBe('excalidraw/flow.excalidraw')
    expect(target?.imagePath).toBe('excalidraw/flow.png')
    const probe = new URL(target?.probeUrl ?? '')
    expect(probe.pathname).toBe('/sidebar/file')
    expect(probe.searchParams.get('path')).toBe('excalidraw/flow.excalidraw')
  })

  it('strips the export suffix from an excalidraw-named png', () => {
    const target = excalidrawEditTarget(
      'http://localhost:3080/api/file?path=docs%2FFlow.excalidraw.PNG',
      'session-from-sidebar',
    )
    expect(target?.sessionId).toBe('session-from-sidebar')
    expect(target?.path).toBe('docs/Flow.excalidraw')
  })

  it('supports svg exports and refuses remote or unrelated images', () => {
    expect(excalidrawEditTarget(PNG.replace('flow.png', 'flow.svg'))?.path).toBe('excalidraw/flow.excalidraw')
    expect(excalidrawEditTarget('https://example.com/flow.png')).toBeNull()
    expect(excalidrawEditTarget('http://localhost:3080/api/file?path=docs%2Fflow.jpg', 's1')).toBeNull()
  })
})

describe('excalidrawSiblingExists', () => {
  it('accepts an ok range response and rejects missing or failed probes', async () => {
    expect(await excalidrawSiblingExists('http://localhost/x', async () => new Response('', { status: 206 }))).toBe(true)
    expect(await excalidrawSiblingExists('http://localhost/x', async () => new Response('', { status: 404 }))).toBe(false)
    expect(await excalidrawSiblingExists('http://localhost/x', async () => { throw new Error('offline') })).toBe(false)
  })
})
