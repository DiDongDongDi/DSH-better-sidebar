/**
 * Resolve an Obsidian Excalidraw embed (`*.excalidraw` / `*.excalidraw.md`)
 * to its exported preview image (`*.excalidraw.svg` or `*.excalidraw.png`).
 *
 * Obsidian's Excalidraw plugin embeds drawings as `![[Name.excalidraw|1425]]`
 * while storing the rendered export beside the drawing anywhere in the vault.
 * `/sidebar/file` uses this helper so `<img>` tags can render the exported
 * image without breaking `Range` probes or `?download=1` on the scene itself.
 */

import { readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'

const EXCALIDRAW_MEDIA_RE = /\.excalidraw(?:\.md)?$/i
const EXPORT_SUFFIXES = ['.svg', '.png'] as const
const SKIP_DIRS = new Set(['node_modules', '__pycache__'])
const MAX_DIRS = 2000
const MAX_DEPTH = 12

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/**
 * Find the exported `.excalidraw.svg` (preferred) or `.excalidraw.png` for a
 * requested `.excalidraw` / `.excalidraw.md` path.
 *
 * Checks the requested path's own directory first, then performs a bounded
 * breadth-first search under `cwd` so Obsidian vault-wide filename embeds work.
 */
export async function resolveExcalidrawMediaPath(
  cwd: string,
  requestedPath: string,
): Promise<string | null> {
  if (!EXCALIDRAW_MEDIA_RE.test(requestedPath)) return null
  const basePath = requestedPath.replace(/\.md$/i, '')

  for (const suffix of EXPORT_SUFFIXES) {
    const candidate = `${basePath}${suffix}`
    if (await isRegularFile(candidate)) return candidate
  }

  const baseName = basename(basePath)
  const svgName = `${baseName}.svg`
  const pngName = `${baseName}.png`
  let pngFallback: string | null = null

  const queue: Array<{ dir: string; depth: number }> = [{ dir: cwd, depth: 0 }]
  let visited = 0

  while (queue.length > 0 && visited < MAX_DIRS) {
    const current = queue.shift()
    if (current === undefined) break
    visited += 1

    let entries
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      if (entry.isFile()) {
        if (entry.name === svgName) return join(current.dir, entry.name)
        if (pngFallback === null && entry.name === pngName) {
          pngFallback = join(current.dir, entry.name)
        }
      } else if (
        entry.isDirectory()
        && current.depth < MAX_DEPTH
        && !entry.name.startsWith('.')
        && !SKIP_DIRS.has(entry.name)
      ) {
        queue.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 })
      }
    }
  }

  return pngFallback
}
