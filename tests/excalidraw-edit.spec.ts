/**
 * The exported-image → Excalidraw scene hand-off (`excalidraw-edit.ts`).
 */
import { describe, expect, it } from 'vitest'
import { deflateSync } from 'node:zlib'
import {
  excalidrawEditTarget,
  excalidrawSiblingExists,
  extractExcalidrawFromObsidianMd,
  extractExcalidrawFromPng,
  resolveExcalidrawSource,
} from '../src/client/excalidraw-edit.ts'

const PNG = 'http://localhost:3080/sidebar/file?sessionId=s1&cwd=%2Fwork&path=excalidraw%2Fflow.png'

function makePngWithText(keyword: string, text: string): ArrayBuffer {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const kwBytes = new TextEncoder().encode(keyword)
  const textBytes = new TextEncoder().encode(text)
  const dataLen = kwBytes.length + 1 + textBytes.length
  const chunk = new Uint8Array(12 + dataLen)
  const view = new DataView(chunk.buffer)
  view.setUint32(0, dataLen, false)
  chunk.set([0x74, 0x45, 0x58, 0x74], 4) // tEXt
  chunk.set(kwBytes, 8)
  chunk[8 + kwBytes.length] = 0
  chunk.set(textBytes, 8 + kwBytes.length + 1)
  const iend = new Uint8Array([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0, 0, 0, 0])
  const out = new Uint8Array(sig.length + chunk.length + iend.length)
  out.set(sig, 0)
  out.set(chunk, sig.length)
  out.set(iend, sig.length + chunk.length)
  return out.buffer
}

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

describe('extractExcalidrawFromPng', () => {
  const sampleScene = JSON.stringify({ type: 'excalidraw', version: 2, elements: [] })

  it('extracts plain embedded scene JSON from a PNG tEXt chunk', async () => {
    const png = makePngWithText('application/vnd.excalidraw+json', sampleScene)
    expect(await extractExcalidrawFromPng(png)).toBe(sampleScene)
  })

  it('extracts deflate-compressed v2 embedded scene JSON from a PNG tEXt chunk', async () => {
    const deflated = deflateSync(Buffer.from(sampleScene, 'utf8'))
    let bstring = ''
    for (const byte of deflated) bstring += String.fromCharCode(byte)
    const wrapper = JSON.stringify({
      encoded: bstring,
      encoding: 'bstring',
      compressed: true,
      version: '2',
    })
    const png = makePngWithText('application/vnd.excalidraw+json', wrapper)
    expect(await extractExcalidrawFromPng(png)).toBe(sampleScene)
  })

  it('returns null for PNGs without embedded excalidraw metadata', async () => {
    const png = makePngWithText('Comment', 'just a picture')
    expect(await extractExcalidrawFromPng(png)).toBeNull()
  })
})

describe('extractExcalidrawFromObsidianMd', () => {
  it('extracts an uncompressed excalidraw json block from markdown', () => {
    const scene = '{"type":"excalidraw","version":2,"elements":[]}'
    const md = `# Drawing\n\n\`\`\`json\n${scene}\n\`\`\`\n`
    expect(extractExcalidrawFromObsidianMd(md)).toBe(scene)
  })

  it('returns null when no excalidraw json block is present', () => {
    expect(extractExcalidrawFromObsidianMd('# Note\n```json\n{"foo":1}\n```')).toBeNull()
  })
})

describe('resolveExcalidrawSource', () => {
  const sampleScene = JSON.stringify({ type: 'excalidraw', version: 2, elements: [] })

  it('falls back from missing sibling .excalidraw to embedded PNG scene', async () => {
    const target = excalidrawEditTarget(PNG)!
    const png = makePngWithText('application/vnd.excalidraw+json', sampleScene)
    const source = await resolveExcalidrawSource(target, async (input) => {
      const url = String(input)
      if (url === target.probeUrl) return new Response('', { status: 404 })
      if (url === target.imageUrl) return new Response(png, { status: 200 })
      return new Response('', { status: 404 })
    })
    expect(source).toEqual({ kind: 'embedded', sceneJson: sampleScene })
  })

  it('falls back to sibling .excalidraw.md when PNG has no embedded scene', async () => {
    const target = excalidrawEditTarget(PNG)!
    const plainPng = makePngWithText('Comment', 'plain')
    const md = `\`\`\`json\n${sampleScene}\n\`\`\``
    const source = await resolveExcalidrawSource(target, async (input) => {
      const url = String(input)
      if (url === target.probeUrl) return new Response('', { status: 404 })
      if (url === target.imageUrl) return new Response(plainPng, { status: 200 })
      if (url === target.obsidianMdUrl) return new Response(md, { status: 200 })
      return new Response('', { status: 404 })
    })
    expect(source).toEqual({ kind: 'obsidian-md', sceneJson: sampleScene })
  })
})
