/**
 * Live disk sync for one open file.
 *
 * The file tree already watches expanded directories, but an editor tab is
 * not that set: the file's parent may be collapsed, and a parked tab must
 * not hold an `fs.watch` handle. This hook keeps ONE directory watch — the
 * parent of the file on screen — on the same `/sidebar/ws/fs-watch` socket
 * the tree uses. The host names the entries that changed; the editor
 * re-reads only when that name is the open file (or when the OS named
 * nothing, which is treated as "check").
 *
 * A visible tab follows the disk the way VS Code does. Parking the tab
 * closes the socket; the caller re-reads once when the tab comes back,
 * because events from the hidden stretch were delivered to nobody.
 */
import { useEffect, useRef } from 'react'
import { hostWebSocketUrl } from './shell/host-route-url.ts'

/** One server frame: a stale directory, a watch verdict, or a refusal. */
interface FsWatchFrame {
  dir?: unknown
  ok?: unknown
  names?: unknown
}

/** What the editor hands the hook. */
export interface FileDiskWatchOptions {
  /** Session whose workspace holds the file; no socket while undefined. */
  sessionId: string | undefined
  /** Absolute parent directory of the open file. */
  directory: string | undefined
  /**
   * Whether the owning tab is on screen. A parked editor closes its socket
   * so the host releases the `fs.watch` handle.
   */
  visible?: boolean
  /**
   * The open file may have changed.
   * @param names - entry base names the OS reported. `undefined` or an empty
   *   list means the platform did not name them, so the caller must check.
   */
  onChange: (names: readonly string[] | undefined) => void
}

/** How long to wait before re-opening a dropped socket; failures back off to the cap. */
const RETRY_BASE_MS = 1000
const RETRY_MAX_MS = 15_000

/** Parent directory of an absolute file path (either separator). */
export function parentDirectory(path: string): string | undefined {
  const trimmed = path.replace(/[\\/]+$/, '')
  if (trimmed === '' || trimmed === '/' || /^[A-Za-z]:\\?$/.test(trimmed)) return undefined
  const at = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (at < 0) return undefined
  if (at === 0) return trimmed.startsWith('/') ? '/' : undefined
  // `C:\file` → `C:\`.
  if (at === 2 && /^[A-Za-z]:/.test(trimmed)) return trimmed.slice(0, at + 1)
  return trimmed.slice(0, at)
}

/** The last path segment. */
export function entryName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const at = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return at === -1 ? trimmed : trimmed.slice(at + 1)
}

/**
 * Whether a watch notice is about `path`.
 *
 * An unnamed burst matches: some platforms emit the directory event without
 * a filename, and missing a real edit is worse than one extra read. The
 * compare is case-insensitive because macOS and Windows volumes are.
 */
export function diskEventTargetsFile(names: readonly string[] | undefined, path: string): boolean {
  if (names === undefined || names.length === 0) return true
  const want = entryName(path).toLowerCase()
  if (want === '') return false
  return names.some(name => name.toLowerCase() === want)
}

/** Entry names carried on one stale frame (`undefined` when the OS named none). */
function namesOf(frame: FsWatchFrame): readonly string[] | undefined {
  if (!Array.isArray(frame.names)) return undefined
  const names = frame.names.filter((name): name is string => typeof name === 'string' && name !== '')
  return names.length > 0 ? names : undefined
}

/**
 * Watch one open file's parent directory for the component's lifetime.
 * @param options - session, parent directory, visibility, and the change callback.
 */
export function useFileDiskWatch(options: FileDiskWatchOptions): void {
  const { sessionId, directory, visible = true, onChange } = options
  const changeRef = useRef(onChange)
  changeRef.current = onChange
  const armed = visible && sessionId !== undefined && directory !== undefined && directory !== ''

  useEffect(() => {
    if (!armed || sessionId === undefined || directory === undefined) return
    if (typeof WebSocket !== 'function') return
    const session = sessionId
    const dir = directory
    let socket: WebSocket | null = null
    let retry: number | undefined
    let closed = false
    let failures = 0

    const connect = (): void => {
      if (closed) return
      const url = hostWebSocketUrl('sidebar/ws/fs-watch')
      url.search = new URLSearchParams({ sessionId: session }).toString()
      try {
        socket = new WebSocket(url.toString())
      } catch {
        // A host without a WebSocket constructor (some test DOMs) keeps the
        // editor on the explicit refresh button.
        return
      }
      socket.onopen = () => {
        failures = 0
        socket?.send(JSON.stringify({ op: 'watch', path: dir }))
      }
      socket.onmessage = (event) => {
        if (closed || typeof event.data !== 'string') return
        let frame: FsWatchFrame
        try {
          frame = JSON.parse(event.data) as FsWatchFrame
        } catch {
          return
        }
        if (frame === null || typeof frame !== 'object') return
        // `ok` is the watch verdict. A stale notice has no `ok`.
        if (frame.ok !== undefined) return
        if (typeof frame.dir !== 'string') return
        changeRef.current(namesOf(frame))
      }
      socket.onclose = () => {
        if (closed) return
        failures += 1
        retry = window.setTimeout(connect, Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS))
      }
    }
    connect()

    return () => {
      closed = true
      if (retry !== undefined) window.clearTimeout(retry)
      socket?.close()
    }
  }, [sessionId, directory, armed])
}
