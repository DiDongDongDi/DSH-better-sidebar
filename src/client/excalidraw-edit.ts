/**
 * Jump from an exported Excalidraw image to the editable `.excalidraw` scene.
 *
 * Excalidraw exports are ordinary PNG/SVG files. The source scene is kept
 * beside them, so the preview can probe the sibling before offering an edit
 * action and then hand the source path to the native Excalidraw tab.
 */

export interface ExcalidrawEditTarget {
  sessionId: string
  cwd?: string
  /** Workspace path of the `.excalidraw` scene to open. */
  path: string
  /** The exported image path shown by the preview. */
  imagePath: string
  /** Media URL used to prove that the source scene exists. */
  probeUrl: string
}

const MEDIA_SUFFIXES = ['/sidebar/file', '/api/file'] as const

function isMediaPath(pathname: string): boolean {
  const path = pathname.replace(/\/+$/, '')
  return MEDIA_SUFFIXES.some((suffix) => path === suffix || path.endsWith(suffix))
}

/**
 * Resolve the source scene convention used by Excalidraw exports:
 *
 * - `diagram.excalidraw.png` / `diagram.excalidraw.svg` → `diagram.excalidraw`
 * - `diagram.png` / `diagram.svg` → `diagram.excalidraw`
 */
function scenePathOf(imagePath: string): string | null {
  const lower = imagePath.toLowerCase()
  for (const suffix of ['.excalidraw.png', '.excalidraw.svg'] as const) {
    if (lower.endsWith(suffix)) return imagePath.slice(0, -suffix.length) + '.excalidraw'
  }
  for (const suffix of ['.png', '.svg'] as const) {
    if (lower.endsWith(suffix)) return imagePath.slice(0, -suffix.length) + '.excalidraw'
  }
  return null
}

/** Recover an Excalidraw source target from a local media URL. */
export function excalidrawEditTarget(src: string, fallbackSessionId?: string): ExcalidrawEditTarget | null {
  let url: URL
  try {
    url = new URL(src)
  } catch {
    return null
  }
  if (!isMediaPath(url.pathname)) return null
  const imagePath = url.searchParams.get('path')
  if (imagePath === null || imagePath === '' || imagePath.includes('\0')) return null
  const sessionId = url.searchParams.get('sessionId') || fallbackSessionId
  if (sessionId === undefined || sessionId === '') return null
  const path = scenePathOf(imagePath)
  if (path === null) return null
  const cwd = url.searchParams.get('cwd') ?? undefined
  url.searchParams.set('path', path)
  return {
    sessionId,
    path,
    imagePath,
    ...(cwd !== undefined && cwd !== '' ? { cwd } : {}),
    probeUrl: url.href,
  }
}

/** Whether the sibling `.excalidraw` scene answers on the media route. */
export async function excalidrawSiblingExists(
  probeUrl: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<boolean> {
  try {
    const response = await fetchImpl(probeUrl, {
      method: 'GET',
      headers: { Range: 'bytes=0-0' },
    })
    return response.ok
  } catch {
    return false
  }
}
