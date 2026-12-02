/**
 * The markdown-image → drawio-board hand-off (`drawio-edit.ts`).
 *
 * drawio_render writes `<name>.svg` beside `<name>.drawio`. The preview only
 * has the image URL, so the sibling path (and the proof that it exists) has
 * to be recovered from that URL alone.
 */
import { describe, expect, it } from 'vitest'
import { drawioEditTarget, drawioSiblingExists } from '../src/client/drawio-edit.ts'

const SVG = 'http://localhost:3080/sidebar/file?sessionId=s1&cwd=%2Fwork&path=docs%2Fflow.svg'

describe('drawioEditTarget', () => {
  it('points a rendered svg at the sibling drawio and keeps the media route for the probe', () => {
    const target = drawioEditTarget(SVG)
    expect(target?.sessionId).toBe('s1')
    expect(target?.cwd).toBe('/work')
    expect(target?.path).toBe('docs/flow.drawio')
    const probe = new URL(target?.probeUrl ?? '')
    expect(probe.pathname).toBe('/sidebar/file')
    expect(probe.searchParams.get('path')).toBe('docs/flow.drawio')
    expect(probe.searchParams.get('sessionId')).toBe('s1')
    expect(probe.searchParams.get('cwd')).toBe('/work')
  })

  it('opens a .drawio.svg itself, with no sibling probe', () => {
    const target = drawioEditTarget(
      'http://localhost:3080/sidebar/file?sessionId=s1&path=docs%2Fflow.drawio.svg',
    )
    expect(target).toEqual({ sessionId: 's1', path: 'docs/flow.drawio.svg' })
  })

  it('keeps the original extension case on the basename and writes .drawio in lower case', () => {
    const target = drawioEditTarget(
      'http://localhost:3080/api/file?path=C%3A%5Cdocs%5CFlow.SVG',
      'session-from-sidebar',
    )
    expect(target?.path).toBe('C:\\docs\\Flow.drawio')
    expect(target?.sessionId).toBe('session-from-sidebar')
    expect(target?.probeUrl).toBeDefined()
  })

  it('refuses a png, a remote image, and a media url with no session', () => {
    expect(drawioEditTarget(SVG.replace('flow.svg', 'flow.png'))).toBeNull()
    expect(drawioEditTarget('https://example.com/flow.svg')).toBeNull()
    expect(drawioEditTarget('http://localhost:3080/api/file?path=docs%2Fflow.svg')).toBeNull()
  })
})

describe('drawioSiblingExists', () => {
  it('treats an ok range response as present and anything else as absent', async () => {
    const ok = await drawioSiblingExists('http://localhost/x', async () => new Response('', { status: 206 }))
    const missing = await drawioSiblingExists('http://localhost/x', async () => new Response('', { status: 404 }))
    const failed = await drawioSiblingExists('http://localhost/x', async () => { throw new Error('offline') })
    expect(ok).toBe(true)
    expect(missing).toBe(false)
    expect(failed).toBe(false)
  })
})
