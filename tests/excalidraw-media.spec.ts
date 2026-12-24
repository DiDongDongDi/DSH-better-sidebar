import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveExcalidrawMediaPath } from '../src/excalidraw-media.ts'

describe('resolveExcalidrawMediaPath', () => {
  const temps: string[] = []

  async function makeVault(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-excalidraw-media-'))
    temps.push(dir)
    return dir
  }

  afterEach(async () => {
    while (temps.length > 0) {
      const dir = temps.pop()
      if (dir !== undefined) await rm(dir, { recursive: true, force: true })
    }
  })

  it('returns null for non-excalidraw paths', async () => {
    const vault = await makeVault()
    expect(await resolveExcalidrawMediaPath(vault, join(vault, 'images/a.png'))).toBeNull()
  })

  it('resolves sibling .excalidraw.svg before .excalidraw.png', async () => {
    const vault = await makeVault()
    const images = join(vault, 'images')
    await mkdir(images, { recursive: true })
    const svg = join(images, 'diagram.excalidraw.svg')
    const png = join(images, 'diagram.excalidraw.png')
    await writeFile(svg, '<svg/>')
    await writeFile(png, 'png')

    expect(await resolveExcalidrawMediaPath(vault, join(images, 'diagram.excalidraw'))).toBe(svg)
    expect(await resolveExcalidrawMediaPath(vault, join(images, 'diagram.excalidraw.md'))).toBe(svg)
  })

  it('finds exported .excalidraw.svg anywhere under cwd when missing from imageDir', async () => {
    const vault = await makeVault()
    const nested = join(vault, '工作/业务运维/理财通/故障')
    await mkdir(nested, { recursive: true })
    const svg = join(nested, 'Drawing 2026-08-11 19.34.55.excalidraw.svg')
    await writeFile(svg, '<svg/>')

    const requested = join(vault, 'images/Drawing 2026-08-11 19.34.55.excalidraw')
    expect(await resolveExcalidrawMediaPath(vault, requested)).toBe(svg)
  })

  it('falls back to .excalidraw.png when .excalidraw.svg is absent', async () => {
    const vault = await makeVault()
    const nested = join(vault, 'Excalidraw')
    await mkdir(nested, { recursive: true })
    const png = join(nested, 'flow.excalidraw.png')
    await writeFile(png, 'png')

    expect(await resolveExcalidrawMediaPath(vault, join(vault, 'images/flow.excalidraw'))).toBe(png)
  })
})
