import type { Context, SidebarForkOptions, SidebarWorkspacesService } from '../../shared/context-types.ts'
import type { SidebarStore } from './state.ts'
import { FILE_ADDRESS_PREFIX } from './resource-address.ts'

/**
 * Fork sidebar inheritance: a session forked through `ctx.sessions.fork`
 * opens with its PARENT's sidebar state instead of a fresh one.
 *
 * Both sidebar surfaces are per-session localStorage state:
 *
 * - DSH's native right column (`ui-sidebar-right` persistence) keeps one
 *   layout per session under `dsh.sidebar-right.v1.<sessionId>` — an
 *   envelope `{ bySession: { [sessionId]: surface } }` written on every
 *   store commit, so the stored parent layout is never stale. The scoped
 *   store reads it back when the child's seat first mounts.
 * - This plugin's own bottom-workbench state keeps one record per session
 *   under `dsh-sidebar:v1:<sessionId>`; {@link SidebarStore.seedFromSession}
 *   copies it from the fresher in-memory state when the parent was visited
 *   this run (the persisted copy can lag one persist debounce).
 *
 * The copy runs inside a chained `onCreated`: the sessions service invokes
 * that callback synchronously once the child is catalogued — before the
 * fork promise resolves and before any caller's own `onCreated` can open
 * the child and mint its (empty) sidebar stores. Copying there guarantees
 * the child's first mount reads the inherited state. A second, idempotent
 * copy after resolution covers callers that never pass `onCreated`. Both
 * halves skip a child that already has sidebar state, so a late copy can
 * never clobber a live layout.
 *
 * Ordinary forks carry no durable parent link (the forked header records
 * none), so this browser-local bridge is the only place the parent/child
 * pair is known — which is also its scope: forks made elsewhere (another
 * device, the host API) start with a fresh sidebar, exactly as before.
 * The official side-conversation remote fork likewise bypasses
 * `sessions.fork`; its child lives inside the parent's sidechat tab and
 * inherits only if promoted through "save as new session", which does go
 * through `sessions.fork`.
 */

/**
 * localStorage namespace of the native right Sidebar's per-session layouts
 * (`sidebarPersistence` in ui-sidebar-right's persistence module): one key
 * per session, `<prefix>.<sessionId>`.
 */
export const NATIVE_SIDEBAR_STORAGE_PREFIX = 'dsh.sidebar-right.v1'

/** The storage surface the native-layout copy needs (real localStorage fits). */
export interface ForkStorageLike {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
}

/** Marker a wrapped `sessions.fork` carries, so a second install never stacks. */
const WRAPPED = Symbol('dsh-better-sidebar:fork-inheritance')

/** The slice of the sessions service this module wraps. */
interface SessionsFace {
  fork?: (opts: SidebarForkOptions) => Promise<string>
}

/** The browser's localStorage, or undefined where storage is unavailable. */
function defaultStorage(): ForkStorageLike | undefined {
  try {
    return typeof localStorage === 'undefined'
      ? undefined
      : localStorage
  }
  catch {
    return undefined
  }
}

/** Component-encode a session id segment (same rule as `resource-address.ts`). */
function encodeSessionSegment(sessionId: string): string {
  return encodeURIComponent(sessionId).replace(/%3A/gi, ':')
}

/**
 * Rewrite a session-scoped file resource address (`dsh-resource://file/session/<parentId>/…`)
 * so the inherited tab belongs to `childId` instead of `parentId`. Without
 * this remap, the native editor resolves `scope.sessionId` from the address
 * and quotes/references from the child's sidebar land in the PARENT's composer.
 * Non-file addresses, absolute addresses, and addresses pointing at another
 * session are returned untouched.
 */
export function rewriteSessionContentId(
  contentId: string,
  parentId: string,
  childId: string,
): string {
  const prefix = `${FILE_ADDRESS_PREFIX}session/`
  if (!contentId.startsWith(prefix))
    return contentId
  const rest = contentId.slice(prefix.length)
  const slash = rest.indexOf('/')
  if (slash <= 0)
    return contentId
  const encodedId = rest.slice(0, slash)
  try {
    if (decodeURIComponent(encodedId) !== parentId)
      return contentId
  }
  catch {
    return contentId
  }
  return `${prefix}${encodeSessionSegment(childId)}${rest.slice(slash)}`
}

/** Clone a persisted native surface and rebind its parent-scoped file tabs to `childId`. */
function remapSurfaceTabs(surface: unknown, parentId: string, childId: string): unknown {
  const cloned = structuredClone(surface)
  if (cloned === null || typeof cloned !== 'object')
    return cloned
  const layout = (cloned as { layout?: unknown }).layout
  if (layout === null || typeof layout !== 'object')
    return cloned
  const tabs = (layout as { tabs?: unknown }).tabs
  if (tabs === null || typeof tabs !== 'object')
    return cloned
  for (const tab of Object.values(tabs as Record<string, unknown>)) {
    if (tab === null || typeof tab !== 'object')
      continue
    const record = tab as { contentId?: unknown }
    if (typeof record.contentId === 'string')
      record.contentId = rewriteSessionContentId(record.contentId, parentId, childId)
  }
  return cloned
}

/**
 * Copy the parent's native right-Sidebar layout to the child, remapping the
 * envelope key and any parent-scoped file tab `contentId`s. Tab ids and pane
 * ids are unique WITHIN one session's surface, and the surface is only ever
 * read back under its own session key.
 * @returns whether a layout was copied (false for a missing/corrupt parent
 * layout, an already-seeded child, or unavailable storage — never throws).
 */
export function copyNativeSidebarLayout(
  parentId: string,
  childId: string,
  storage: ForkStorageLike,
): boolean {
  if (parentId === childId)
    return false
  try {
    const childKey = `${NATIVE_SIDEBAR_STORAGE_PREFIX}.${childId}`
    if (storage.getItem(childKey) !== null)
      return false
    const raw = storage.getItem(`${NATIVE_SIDEBAR_STORAGE_PREFIX}.${parentId}`)
    if (raw === null)
      return false
    const parsed = JSON.parse(raw) as { bySession?: Record<string, unknown> }
    const surface = parsed?.bySession?.[parentId]
    if (surface === null || typeof surface !== 'object')
      return false
    const remapped = remapSurfaceTabs(surface, parentId, childId)
    storage.setItem(childKey, JSON.stringify({
      bySession: { [childId]: remapped },
    }))
    return true
  }
  catch {
    return false
  }
}

/** Resolve the optional client workspaces service without requiring it in `inject`. */
function workspacesOf(ctx: Context): SidebarWorkspacesService | undefined {
  try {
    const fromGet = typeof ctx.get === 'function'
      ? ctx.get('workspaces' as never) as SidebarWorkspacesService | undefined
      : undefined
    return fromGet ?? ctx.workspaces
  }
  catch {
    return ctx.workspaces
  }
}

/**
 * Mirror the parent's pinned state onto the forked child when the workspaces
 * service is available. Best-effort and never throwing: pin failures must not
 * fail the fork.
 */
export function inheritPinnedState(
  ctx: Context,
  parentId: string,
  childId: string,
): void {
  if (parentId === childId)
    return
  try {
    const workspaces = workspacesOf(ctx)
    const pinned = workspaces?.list?.getSnapshot?.().pinnedSessionIds
    if (!Array.isArray(pinned) || !pinned.includes(parentId))
      return
    if (typeof workspaces?.pinSession !== 'function')
      return
    void workspaces.pinSession(childId).catch((error) => {
      console.error('[dsh-better-sidebar] fork pin inheritance failed:', error)
    })
  }
  catch (error) {
    console.error('[dsh-better-sidebar] fork pin inheritance failed:', error)
  }
}

/**
 * Seed both sidebar surfaces of `childId` from `parentId`. Best-effort and
 * never throwing: inheritance is cosmetic, and a failure must not fail the
 * fork it rides on (the services' own error surfaces stay the user's).
 * @param parentId - the session forked from.
 * @param childId - the session created by the fork.
 * @param store - this plugin's per-session store.
 * @param storage - the native layout store (undefined skips that half).
 */
export function inheritForkSidebar(
  parentId: string,
  childId: string,
  store: SidebarStore,
  storage: ForkStorageLike | undefined,
): void {
  try {
    store.seedFromSession(childId, parentId)
  }
  catch (error) {
    console.error('[dsh-better-sidebar] fork sidebar inheritance (bottom workbench) failed:', error)
  }
  if (storage !== undefined)
    copyNativeSidebarLayout(parentId, childId, storage)
}

/**
 * Wrap `ctx.sessions.fork` so every fork through it inherits the parent's
 * sidebar (see the module header). The wrap is an own property shadowing
 * the service's prototype method; the returned disposer unwraps it, so a
 * fiber disposal (plugin disable, HMR re-activation) leaves the host
 * service exactly as found. Installing twice stacks nothing: the second
 * call sees the marker and returns a no-op disposer.
 * @param ctx - the client context (its `sessions.fork` is wrapped).
 * @param store - this plugin's per-session store (the inheritance source).
 * @param storage - injectable for tests; defaults to the browser storage.
 * @returns the unwrapping disposer.
 */
export function installForkInheritance(
  ctx: Context,
  store: SidebarStore,
  storage: ForkStorageLike | undefined = defaultStorage(),
): () => void {
  const sessions = ctx.sessions as unknown as SessionsFace
  const original = sessions.fork
  if (typeof original !== 'function'
    || (original as unknown as Record<symbol, unknown>)[WRAPPED] === true) {
    return () => {}
  }
  const hadOwn = Object.hasOwn(sessions, 'fork')
  const wrapped = (opts: SidebarForkOptions): Promise<string> => {
    const parentId = opts.sessionId
    const callerOnCreated = opts.onCreated
    const inherit = (childId: string): void => {
      inheritForkSidebar(parentId, childId, store, storage)
    }
    return original.call(sessions, {
      ...opts,
      onCreated: (childId: string) => {
        // Copy BEFORE the caller's callback: it may open the child right
        // away, and a seat mounted before the copy would seed (and persist)
        // a fresh empty layout under the child's key.
        inherit(childId)
        callerOnCreated?.(childId)
      },
    }).then((childId) => {
      // Resolution fallback for callers without `onCreated`. Idempotent:
      // both halves skip a child that already received its inheritance.
      inherit(childId)
      inheritPinnedState(ctx, parentId, childId)
      return childId
    })
  }
  ;(wrapped as unknown as Record<symbol, unknown>)[WRAPPED] = true
  try {
    sessions.fork = wrapped
  }
  catch (error) {
    console.error('[dsh-better-sidebar] fork sidebar inheritance could not be installed:', error)
    return () => {}
  }
  if (sessions.fork !== wrapped) {
    // A non-writable service swallowed the assignment (sloppy-mode style):
    // inheritance simply stays off rather than half-applied.
    console.error('[dsh-better-sidebar] fork sidebar inheritance could not be installed: sessions.fork is not writable')
    return () => {}
  }
  return () => {
    try {
      if (sessions.fork !== wrapped)
        return
      if (hadOwn)
        sessions.fork = original
      else
        delete sessions.fork
    }
    catch {
      // Best-effort restore: a wedged service keeps the wrapper, which is
      // inert once this activation's store stops being the live one... it
      // is not inert (it closes over `store`), so a failed restore is
      // worth surfacing rather than swallowing silently.
      console.error('[dsh-better-sidebar] fork sidebar inheritance could not be unwrapped on dispose')
    }
  }
}
