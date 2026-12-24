import type { FSWatcher } from 'node:fs'
/**
 * Directory change watching behind the file tree's live refresh.
 *
 * The tree used to go stale the moment anything wrote to disk outside the
 * plugin (a build, a formatter, the model's own `bash`): a folder was listed
 * once, when it was expanded, and never again. DSH 0.1.7 gave its own tree
 * per-directory watching; this plugin owns its tree (it took the `files` kind
 * over), so it needs its own watcher.
 *
 * One connection watches the directories the reader actually has expanded —
 * not the whole workspace — because `fs.watch` is one OS handle per directory
 * and a deep tree would exhaust them. Collapsing a folder or closing the
 * socket releases its handle.
 *
 * A debounced change also drops the host's listing cache for that directory
 * (`invalidateDirectoryCache`), so the re-list the client is about to ask for
 * cannot be answered from a level cached before the change.
 * @module dsh-better-sidebar/fs-watch
 */
import { watch } from 'node:fs'
import { invalidateDirectoryCache } from './fs-tree.ts'

/** How long a burst of filesystem events is folded into a single push. */
const DEBOUNCE_MS = 150

/**
 * Directory watchers one connection may hold. The cap is a resource guard,
 * not a policy: a reader with more than this many folders expanded simply
 * stops gaining new watchers, and collapsing any folder frees a slot.
 */
const MAX_WATCHES = 64

/** One watched directory reporting that its contents changed. */
export interface DirectoryWatchEvent {
  /** The directory's absolute path, as it was registered. */
  dir: string
  /**
   * Base names the OS reported in this burst. Empty when the platform did
   * not name an entry: the tree still re-lists, and an editor treats that as
   * "the open file may have changed".
   */
  names: readonly string[]
}

/** One connection's set of directory watchers. */
export interface DirectoryWatchers {
  /**
   * Start watching one directory.
   * @param dir - absolute directory to watch; already-watched paths are a no-op.
   * @returns true when the directory is now watched (or already was).
   */
  add: (dir: string) => boolean
  /**
   * Stop watching one directory; idempotent.
   * @param dir - absolute directory that was passed to {@link add}.
   */
  remove: (dir: string) => void
  /** Stop watching everything. */
  close: () => void
}

/** The entry base name from one `fs.watch` filename, when the OS reported one. */
function reportedName(filename: string | Buffer | null): string | undefined {
  if (filename === null) return undefined
  const text = typeof filename === 'string' ? filename : filename.toString('utf8')
  if (text === '') return undefined
  const at = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'))
  return at === -1 ? text : text.slice(at + 1)
}

/**
 * Create the watcher set of one connection.
 *
 * `fs.watch` on a directory reports both listing changes and content writes
 * of the directory's own children (the OS names the entry). The tree re-lists
 * from `dir`; an open editor matches `names` so a clean buffer can follow
 * the file on disk without watching every file on its own.
 * @param push - called once per debounced burst with the changed directory.
 * @param onError - called when a directory cannot be watched or its watcher
 *   fails; the directory is dropped either way, so the caller only reports it.
 * @returns the connection's watcher set.
 */
export function createDirectoryWatchers(
  push: (event: DirectoryWatchEvent) => void,
  onError: (dir: string, error: unknown) => void,
): DirectoryWatchers {
  const watchers = new Map<string, { watcher: FSWatcher, timer: NodeJS.Timeout | undefined, names: Set<string> }>()

  const drop = (dir: string): void => {
    const entry = watchers.get(dir)
    if (entry === undefined)
      return
    watchers.delete(dir)
    if (entry.timer !== undefined)
      clearTimeout(entry.timer)
    entry.watcher.close()
  }

  const notify = (dir: string, name: string | undefined): void => {
    const entry = watchers.get(dir)
    if (entry === undefined) return
    if (name !== undefined && name !== '') entry.names.add(name)
    // A burst is folded into one push: editors emit several events per save,
    // and the tree re-lists the whole directory either way. Names reported
    // during the window stay on the single notice.
    if (entry === undefined || entry.timer !== undefined)
      return
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      const current = watchers.get(dir)
      if (current === undefined)
        return
      const names = [...current.names]
      current.names.clear()
      // The host's listing cache would otherwise answer the re-list with the
      // pre-change level for up to its TTL. The write routes invalidate
      // themselves; this covers everything that changed BEHIND the plugin
      // (another editor, a build, the model's own bash), which is exactly why
      // the watcher exists.
      invalidateDirectoryCache(dir)
      push({ dir, names })
    }, DEBOUNCE_MS)
    // A pending re-list must never hold the host process open.
    entry.timer.unref()
  }

  return {
    add(dir) {
      if (watchers.has(dir))
        return true
      if (watchers.size >= MAX_WATCHES)
        return false
      let watcher: FSWatcher
      try {
        watcher = watch(dir, { persistent: false })
      }
      catch (error) {
        onError(dir, error)
        return false
      }
      watcher.on('change', (_event, filename) => { notify(dir, reportedName(filename)) })
      watcher.on('error', (error) => {
        onError(dir, error)
        drop(dir)
      })
      watchers.set(dir, { watcher, timer: undefined, names: new Set() })
      return true
    },
    remove: drop,
    close() {
      for (const dir of [
        ...watchers.keys(),
      ]) drop(dir)
    },
  }
}
