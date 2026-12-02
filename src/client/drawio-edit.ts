/**
 * Jump from a markdown image preview to the dsh-drawio board.
 *
 * Two file shapes count as an editable diagram:
 *
 * - `drawio_render` writes `<name>.svg` next to `<name>.drawio`. The SVG is
 *   a picture; the mxfile lives in the sibling, which the drawio tab claims.
 * - diagrams.net writes one `.svg` whose `content` attribute embeds the
 *   mxfile (the comment says not to edit it outside draw.io). There is no
 *   sibling. A plain `.svg` is an image, so this case cannot go through
 *   `openSidebarFile`; the preview dispatches {@link DRAWIO_OPEN_FILE_EVENT}
 *   and dsh-drawio opens that path itself.
 *
 * A `.drawio.svg` is itself a diagram file. It needs no sibling probe.
 */

/**
 * Window event dsh-drawio listens for. Detail is
 * `{ path, root?, edit: true }` — `path` is workspace-relative.
 * Kept as a string (not a shared module): client bundles cannot import
 * each other.
 */
export const DRAWIO_OPEN_FILE_EVENT = 'dsh-drawio:open-file'

/** One diagram a preview can hand to the drawio board. */
export interface DrawioEditTarget {
  sessionId: string
  /** Workspace root carried by the media URL, when the image spelled one. */
  cwd?: string
  /** Workspace path of the `.drawio` (or `.drawio.svg`) to open. */
  path: string
  /** The image's own path. Used when the SVG embeds the diagram. */
  svgPath: string
  /**
   * Media URL of a sibling that still has to answer before the button shows.
   * Absent when `path` is the image itself.
   */
  probeUrl?: string
}

/** How the preview should open the diagram once the probes agree. */
export type DrawioOpenPlan =
  | { kind: 'native'; sessionId: string; cwd?: string; path: string }
  | { kind: 'embedded'; path: string; root?: string }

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
    svgPath: filePath,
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

/**
 * Whether the start of an SVG is a diagrams.net file with the diagram
 * embedded in the `content` attribute.
 *
 * The attribute sits on the opening `<svg>` tag, so the first 8KB is enough
 * even when the attribute itself is the whole diagram. Official files either
 * start the value with an escaped `<mxfile` or stamp the "editors other than
 * draw.io" comment and keep a base64 payload in `content`.
 */
export function svgTextEmbedsDrawio(text: string): boolean {
  const head = text.slice(0, 8192)
  if (!/<svg\b/i.test(head)) return false
  if (/content\s*=\s*["'](?:&lt;|<|%3C)(?:mxfile|mxGraphModel)\b/i.test(head)) return true
  return /editors other than draw\.io/i.test(head) && /content\s*=/.test(head)
}

/** Fetch only the opening slice of a media URL and apply {@link svgTextEmbedsDrawio}. */
export async function svgEmbedsDrawio(
  url: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<boolean> {
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-8191' },
    })
    if (!response.ok) return false
    return svgTextEmbedsDrawio(await response.text())
  } catch {
    return false
  }
}

/** A path `/dsh-drawio` can read: relative to `root`, never an absolute one. */
export function workspaceRelative(root: string, filePath: string): string {
  const normalize = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/, '')
  const base = normalize(root)
  const target = normalize(filePath)
  if (base !== '' && (target === base || target.startsWith(`${base}/`))) {
    return target === base ? '' : target.slice(base.length + 1)
  }
  return target.replace(/^\/+/, '')
}

/**
 * Sibling `.drawio` when it is on disk, otherwise the SVG itself when it
 * embeds a diagram. Null when the image is only a picture.
 */
export async function resolveDrawioOpen(
  target: DrawioEditTarget,
  imageSrc: string,
  root: string | undefined,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<DrawioOpenPlan | null> {
  if (target.probeUrl !== undefined) {
    const sibling = await drawioSiblingExists(target.probeUrl, fetchImpl)
    if (!sibling) {
      if (!await svgEmbedsDrawio(imageSrc, fetchImpl)) return null
      const base = root ?? target.cwd ?? ''
      return {
        kind: 'embedded',
        path: workspaceRelative(base, target.svgPath),
        ...(base !== '' ? { root: base } : {}),
      }
    }
  }
  return {
    kind: 'native',
    sessionId: target.sessionId,
    path: target.path,
    ...(target.cwd !== undefined ? { cwd: target.cwd } : {}),
  }
}
