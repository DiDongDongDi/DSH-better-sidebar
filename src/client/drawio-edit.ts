/**
 * Jump from a markdown image preview to the dsh-drawio board.
 *
 * `drawio_render` writes `<name>.svg` next to `<name>.drawio`. The SVG is a
 * picture — the mxfile lives in the sibling — so a click that only enlarges
 * the image cannot edit the diagram. This module names the file the drawio
 * tab already claims, and (for a plain `.svg`) the media URL that proves the
 * sibling is actually on disk before the preview offers the jump.
 *
 * A `.drawio.svg` is itself a diagram file. It needs no sibling probe.
 */

/** One diagram a preview can hand to `openSidebarFile`. */
export interface DrawioEditTarget {
  sessionId: string
  /** Workspace root carried by the media URL, when the image spelled one. */
  cwd?: string
  /** Workspace path of the `.drawio` (or `.drawio.svg`) to open. */
  path: string
  /**
   * Media URL of a sibling that still has to answer before the button shows.
   * Absent when `path` is the image itself.
   */
  probeUrl?: string
}

const MEDIA_SUFFIXES = ['/sidebar/file', '/api/file'] as const

/** Whether this URL is one of the plugin/host local-file media routes. */
function isMediaPath(pathname: string): boolean {
  const path = pathname.replace(/\/+$/, '')
  return MEDIA_SUFFIXES.some((suffix) => path === suffix || path.endsWith(suffix))
}

/**
 * The diagram behind a previewed image, or null when the image is not a
 * local drawio render this plugin can hand off.
 *
 * @param src - the `<img>` URL the preview already loaded.
 * @param fallbackSessionId - the sidebar's current session, used when the
 * media URL itself carries no `sessionId` (the desktop `api/file` route).
 */
export function drawioEditTarget(src: string, fallbackSessionId?: string): DrawioEditTarget | null {
  let url: URL
  try {
    url = new URL(src)
  } catch {
    return null
  }
  if (!isMediaPath(url.pathname)) return null
  const filePath = url.searchParams.get('path')
  if (filePath === null || filePath === '' || filePath.includes('\0')) return null
  const sessionId = url.searchParams.get('sessionId') || fallbackSessionId
  if (sessionId === undefined || sessionId === '') return null
  const edited = diagramPathOf(filePath)
  if (edited === null) return null
  const cwd = url.searchParams.get('cwd') ?? undefined
  const target: DrawioEditTarget = {
    sessionId,
    path: edited.path,
    ...(cwd !== undefined && cwd !== '' ? { cwd } : {}),
  }
  if (edited.probe) {
    url.searchParams.set('path', edited.path)
    target.probeUrl = url.href
  }
  return target
}

/** `.drawio.svg` opens itself; a plain `.svg` points at the sibling `.drawio`. */
function diagramPathOf(filePath: string): { path: string; probe: boolean } | null {
  const lower = filePath.toLowerCase()
  if (lower.endsWith('.drawio.svg')) return { path: filePath, probe: false }
  if (!lower.endsWith('.svg')) return null
  return { path: `${filePath.slice(0, -4)}.drawio`, probe: true }
}

/**
 * Whether the sibling diagram answers on the media route.
 *
 * A one-byte range is enough: the route stats the file before it writes a
 * body, and a missing path is not `ok`. A network failure is "not there" —
 * the preview stays a preview.
 */
export async function drawioSiblingExists(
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
