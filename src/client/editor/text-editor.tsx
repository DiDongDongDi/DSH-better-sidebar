import type { CSSProperties } from 'react'
import type { ClueSelectionActionTarget, ClueSelectionInsertHandler } from '../clues/selection-actions.tsx'
import type { EditorToolbarState, EditorViewMode, FileViewerProps } from '../service.ts'
import type { PendingReference } from '../sidechat/conversation-draft.ts'
import type { SelectionLines } from '../sidechat/selection-payload.ts'
import type { QuoteSelection } from '../sidechat/selection-quote.ts'
import type { GitGutterHost } from './editor-git-gutter.ts'
import type { MarkdownHtmlMedia } from './markdown-html.tsx'
import type { MarkdownFormatAction } from '../markdown-format.ts'
import type { MarkdownOutlineEntry } from '../markdown-headings.ts'
import type { MarkdownLiveHost } from '../markdown-live.ts'
import type { TocOutlineItem } from './md-toc.tsx'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { indentUnit } from '@codemirror/language'
import { openSearchPanel } from '@codemirror/search'
import { EditorState, Prec } from '@codemirror/state'
import { EditorView as CodeMirrorView, keymap, lineNumbers } from '@codemirror/view'
import { IconCheckOutlineRegular, IconSearchOutlineRegular, MarkdownDelegateProvider, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives/client'
import clsx from 'clsx'
/**
 * The code/markdown file viewer: a CodeMirror 6 editor with line wrapping,
 * syntax highlighting (extension-keyed language), a dirty dot and Ctrl/Cmd+S
 * save, and a preview/edit toggle for markdown files. Registered as the
 * `code` (catch-all) and `markdown` built-in viewers; the editor tab host
 * fetches the content through the fsRead strategy and passes it in props,
 * so this component never fetches or dispatches — it only edits.
 *
 * The toolbar (mode toggle / dirty dot / save / status) renders as its own
 * row below the host's title bar, VSCode-style — unless the host passes
 * `toolbar: 'host'` (the merged editor-explorer mode), in which case this
 * component skips the row and reports state + registers commands through
 * the FileViewerProps toolbar callbacks so the host's path-input header
 * renders the controls instead.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { MAX_EDITABLE_BYTES } from '../../shared/editor-limits.ts'
import {

  SelectionActionMenu,
  useClueSelectionActionContext,
  useSelectionMenuSettings,
} from '../clues/selection-actions.tsx'
import { useImageMarkdownSource } from '../image-markdown-source.tsx'
import { localeSignature, t } from '../locales/index.ts'
import { toggleMarkdownBold } from '../markdown-bold.ts'
import { formatMarkdownDocument, mapOffsetAfterFormat } from '../markdown-document-format.ts'
import {
  applyMarkdownFormat,
  applyMarkdownLink,
  createMarkdownSelectionWrapExtension,
  exitEmptyMarkdownBlockquote,
  toggleMarkdownBlockquote,
  toggleMarkdownInlineCode,
  toggleMarkdownItalic,
  toggleMarkdownStrikethrough,
} from '../markdown-format.ts'
import { extractMarkdownOutline, isNumberHeadingsShortcut, markdownSurfaceOwnsHeadingShortcut, numberMarkdownHeadings } from '../markdown-headings.ts'
import { continueMarkdownListOnEnter, indentMarkdownList, insertSpacesOnTab, outdentMarkdownList } from '../markdown-list.ts'
import {
  applyMarkdownTableAction,
  getTableMenuCapabilities,
  handleMarkdownTableEnter,
  insertMarkdownTable,
  insertMarkdownTableLineBreak,
  type MarkdownTableAction,
  navigateMarkdownTableNext,
  navigateMarkdownTablePrev,
} from '../markdown-table.ts'
import { MarkdownLiveCompartment } from '../markdown-live.ts'
import { rewriteObsidianImageEmbeds } from '../markdown-obsidian.ts'
import { createMarkdownImagePasteExtension } from '../markdown-paste-image.ts'
import { markdownTaskMarkers } from '../markdown-task.ts'
import { api, htmlUrl, SidebarApiError } from '../shell/api.ts'
import { hostHttpBase } from '../shell/desktop-env.ts'
import { SandboxStatusBar } from '../shell/sandbox-status-bar.tsx'
import { isDarkScheme, subscribeColorScheme } from '../shell/theme.ts'
import { insertReferenceOrText } from '../sidechat/conversation-draft.ts'
import { flashQuoteLines, quoteFlashField, quoteFlashHighlight } from '../sidechat/quote-flash.ts'
import { buildSelectionInsert, linesOfSelection } from '../sidechat/selection-payload.ts'
import { useSelectionPopup } from '../sidechat/selection-popup.ts'
import { insertQuoteChip } from '../sidechat/selection-quote.ts'
import { ActionButton, IconButton, Tabs } from '../ui/index.ts'
import { cmSearchExtensions, CmSearchPhrases } from './cm-search.ts'
import { cmSurfaceTheme, CmThemeCompartment } from './cm-themes.ts'
import { clearDraftBackup, draftBackupBaseMtime, flushDraftBackups, readDraftBackup, registerDraftSource, sameDocument, scheduleDraftBackup } from './editor-draft-backup.ts'
import {
  applyGitLineKinds,
  CmGitGutterCompartment,

  useEditorGitGutter,
} from './editor-git-gutter.ts'
import css from './editor.module.css'
import { HtmlPreviewFrame } from './html-preview-frame.tsx'
import { languageForPath } from './lang.ts'
import { LargeFileView } from './large-file-view.tsx'
import { createMarkdownArrowExtension } from './markdown-arrow.ts'
import { MarkdownFontStepper } from './markdown-font-stepper.tsx'
import { MarkdownTableMenu, type MarkdownTableMenuState } from './markdown-table-menu.tsx'
import { useMarkdownFontSize } from './markdown-font.ts'
import { markdownPreviewSource } from './markdown-frontmatter.ts'
import { analyzeMarkdownHtml } from './markdown-html-parser.ts'
import { LazyMermaidMarkdown, MarkdownDocument } from './markdown-html.tsx'
import { createMarkdownPathImages } from './markdown-images.ts'
import { markdownTextProps } from './markdown-labels.tsx'
import { rewriteLocalMarkdownLinks } from './markdown-navigation.ts'
import { markdownSelectionText } from './markdown-selection.ts'
import { MdToc } from './md-toc.tsx'
import { splitMermaidBlocks } from './mermaid-blocks.ts'
import { useMarkdownSurface } from './use-markdown-surface.ts'

/**
 * Previewable files: rendered output, raw source, or markdown rendered in
 *  place while you edit (the third "live" mode, issue #1390).
 */
type ViewMode = EditorViewMode

/** The markdown mode the reader last chose. Live is the default so a note
 *  opens already editable and rendered. Tests keep the rendered preview,
 *  which is the surface their assertions read. */
let markdownModeMemory: ViewMode = 'live'

function inTest(): boolean {
  return typeof process !== 'undefined' && process.env.VITEST === 'true'
}

function rememberedMarkdownMode(): ViewMode {
  if (inTest())
    return 'preview'
  return markdownModeMemory
}

function rememberMarkdownMode(mode: ViewMode): void {
  if (inTest())
    return
  markdownModeMemory = mode
}

/**
 * How long the editor waits after the last keystroke before an enabled
 * autosave writes. Short enough that leaving the keyboard feels immediate,
 * long enough that a sentence is one write rather than one per character.
 * A manual save cancels the pending timer and writes at once.
 */
export const EDITOR_AUTO_SAVE_DELAY_MS = 600

/**
 * The popup's payload: the built-in reference chip #1052 already minted PLUS
 * the structured selection the quote chip mints from (the path and the line
 * span are facts only the viewer knows — the pending chip keeps them folded
 * into one label string).
 */
interface SelectionInsert extends PendingReference {
  selection: QuoteSelection
  /** Direct rewrite accept hook (CodeMirror selections only); absent in preview. */
  applyRewrite?: (text: string) => boolean
}

/** Build the popup payload for one selection. */
function selectionInsertOf(
  path: string,
  cwd: string | undefined,
  lines: SelectionLines | undefined,
  text: string,
  applyRewrite?: (text: string) => boolean,
): SelectionInsert {
  return {
    ...buildSelectionInsert(path, cwd, lines, text),
    selection: {
      path,
      ...(cwd === undefined
        ? {}
        : { cwd }),
      ...(lines === undefined
        ? {}
        : { lines }),
      text,
    },
    ...(applyRewrite === undefined
      ? {}
      : { applyRewrite }),
  }
}

/**
 * Per-file preview scroll memory. Module-level so it survives viewer
 *  remounts: the save-then-switch-to-preview reload (EditorHost #215 case B)
 *  rebuilds the whole TextEditor instance, and without this the preview
 *  would remount at the top. Keyed by session + path; a fresh entry reads 0
 *  (new file opens at the top), re-opens/toggles restore the last position.
 */
const previewScrollMemory = new Map<string, number>()
const previewScrollKey = (scope: { sessionId: string }, path: string): string => `${scope.sessionId}::${path}`

/**
 * How many documents' preview positions are remembered. Since v0.25 every
 * visited native tab body stays mounted (the host has no LRU), so this map
 * would otherwise grow with every file the session ever previewed; past the
 * cap the least recently written document is forgotten and its preview opens
 * at the top again — a cosmetic loss, never a wrong document.
 */
export const PREVIEW_SCROLL_CAP = 64

/**
 * Remember one document's preview offset. The write moves the key to the back
 * of the eviction order, so the document forgotten past the cap is the one
 * that has gone longest without a scroll.
 *
 * @param scope - the viewer's scope (its session id is part of the key).
 * @param path - the document's absolute path.
 * @param top - the preview container's `scrollTop`.
 */
export function rememberPreviewScroll(scope: { sessionId: string }, path: string, top: number): void {
  const key = previewScrollKey(scope, path)
  previewScrollMemory.delete(key)
  previewScrollMemory.set(key, top)
  for (const stale of previewScrollMemory.keys()) {
    if (previewScrollMemory.size <= PREVIEW_SCROLL_CAP)
      break
    previewScrollMemory.delete(stale)
  }
}

/** The remembered offset of one document (0 = none: open it at the top). */
export function previewScrollOf(scope: { sessionId: string }, path: string): number {
  return previewScrollMemory.get(previewScrollKey(scope, path)) ?? 0
}
/**
 * The edit-mode twin of {@link previewScrollMemory}: the CodeMirror scroller's
 *  own position, which a moved (detached + re-attached) tab body loses. Bounded
 *  the same way — a mounted-but-hidden tab body keeps its own scroller, so an
 *  unbounded map would grow with every document the session ever edited.
 */
const editScrollMemory = new Map<string, number>()

/**
 * Remember one document's edit offset. See {@link rememberPreviewScroll} for
 *  why the write moves the key to the back of the eviction order.
 */
function rememberEditScroll(scope: { sessionId: string }, path: string, top: number): void {
  const key = previewScrollKey(scope, path)
  editScrollMemory.delete(key)
  editScrollMemory.set(key, top)
  for (const stale of editScrollMemory.keys()) {
    if (editScrollMemory.size <= PREVIEW_SCROLL_CAP)
      break
    editScrollMemory.delete(stale)
  }
}

/** The remembered edit offset of one document (0 = none: open it at the top). */
function editScrollOf(scope: { sessionId: string }, path: string): number {
  return editScrollMemory.get(previewScrollKey(scope, path)) ?? 0
}

/** Private host-to-editor channel; props retain identity across the lazy bundle boundary. */
export interface TextEditorSelectionProps {
  readonly resolveSelectionTarget?: () => ClueSelectionActionTarget | undefined
}

export function TextEditor(props: FileViewerProps & TextEditorSelectionProps) {
  const { ctx, scope, path, viewerId, content, size, largeFile, line } = props
  const visible = props.visible !== false
  const [mode, setMode] = useState<ViewMode>(() => viewerId === 'markdown' ? rememberedMarkdownMode() : 'preview')
  /**
   * The live mode, readable from callbacks installed once per document (the
   *  CodeMirror update listener cannot close over a re-render).
   */
  const modeRef = useRef<ViewMode>(mode)
  modeRef.current = mode
  const selectMode = useCallback((next: ViewMode) => {
    if (viewerId === 'markdown')
      rememberMarkdownMode(next)
    setMode(next)
  }, [viewerId])
  /** The persisted markdown reader sizes for the preview and edit surfaces. */
  const previewFontPx = useMarkdownFontSize(props.store, 'preview')
  const editFontPx = useMarkdownFontSize(props.store, 'edit')
  /** The editor's current text (null while clean); preview renders this. */
  const [draft, setDraft] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle')
  /** The save was refused because the file changed on disk (fs-conflict). */
  const [conflict, setConflict] = useState(false)
  /**
   * Bumped when a same-path content swap must rebuild the view: a dirty
   * draft the host is replacing, or a save still in flight. A clean idle
   * buffer does not bump it — the disk sync below edits the live document
   * so the caret and the preview/edit mode survive.
   */
  const [viewEpoch, setViewEpoch] = useState(0)
  /** Bumped when the CodeMirror view is (re)created, so the preview can enable
   *  task checkboxes after the document they write back to exists. */
  const [taskBind, setTaskBind] = useState(0)
  /** Live dirty flag for the disk-sync effect (it must not re-run on each keystroke). */
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty
  /** Set while a disk sync is writing the document, so that write is not a user edit. */
  const applyingExternalRef = useRef(false)
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<CodeMirrorView | null>(null)
  const liveCompRef = useRef<MarkdownLiveCompartment | null>(null)
  const liveHostRef = useRef<MarkdownLiveHost>({ resolveImage: () => undefined })
  const [liveTocItems, setLiveTocItems] = useState<MarkdownOutlineEntry[]>([])
  const [tableMenu, setTableMenu] = useState<MarkdownTableMenuState | null>(null)
  const liveTocSigRef = useRef('')
  const liveTocTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const refreshLiveTocRef = useRef<() => void>(() => {})
  /**
   * The landing flash's self-clear timer (one per editor; see the landing
   *  effect and the view's unmount cleanup).
   */
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const savingRef = useRef(false)
  /**
   * Preview task checkboxes flipped directly in the DOM without re-rendering
   * the whole markdown preview. Cleared whenever `previewText` is rebuilt.
   */
  const inPlaceTaskTogglesRef = useRef<Set<number>>(new Set())
  /**
   * A preview task toggle landed while a save was in flight; flush the updated
   * document right after the active write settles without rebuilding preview.
   */
  const pendingTaskSaveRef = useRef(false)
  /** Pending autosave debounce. Cleared by a manual save, a conflict, unmount,
   *  and by the timer itself. */
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  /** Latest `save`, so the CodeMirror listener (built once per view) and the
   *  debounce timer call the current closure. */
  const saveRef = useRef<(origin?: 'manual' | 'auto') => void>(() => {})
  /** Live preference. The listener must not re-subscribe on each keystroke. */
  const autoSaveEnabledRef = useRef(true)
  /** Live conflict flag, set synchronously in the save failure path so a
   *  debounce already queued cannot fire another refused write. */
  const conflictRef = useRef(false)
  conflictRef.current = conflict
  const cancelAutoSave = (): void => {
    if (autoSaveTimerRef.current === undefined)
      return
    clearTimeout(autoSaveTimerRef.current)
    autoSaveTimerRef.current = undefined
  }
  const scheduleAutoSave = (): void => {
    if (!autoSaveEnabledRef.current || conflictRef.current)
      return
    cancelAutoSave()
    autoSaveTimerRef.current = setTimeout(() => {
      autoSaveTimerRef.current = undefined
      if (!autoSaveEnabledRef.current || conflictRef.current)
        return
      saveRef.current('auto')
    }, EDITOR_AUTO_SAVE_DELAY_MS)
  }
  /**
   * The mtime the draft is based on (`null` = the file did not exist yet).
   *  Seeded from the load, re-based whenever a fresh load reports a new mtime
   *  (a reload may return the SAME text — see the effect below), refreshed by
   *  every successful save, reset by the file-switch effect, and moved back to
   *  a restored draft's own base (see restoreDraftBackup).
   */
  const mtimeRef = useRef<number | null>(props.mtimeMs ?? null)
  /**
   * The bytes the save baseline belongs to: the last loaded document,
   *  advanced by every successful save (an edit-mode save never reloads, so
   *  `props.content` alone can lag behind disk). The conflict banner's reload
   *  compares the disk read against THIS — never the live draft, which is
   *  expected to differ because it holds the unsaved edit. `null` = not known:
   *  a restored draft based on an older revision, whose bytes are not kept.
   */
  const savedTextRef = useRef<string | null>(content ?? null)
  const contentRef = useRef(content)
  contentRef.current = content
  /** The theme compartment of the current view (reconfigured on scheme flip). */
  const themeCompRef = useRef<CmThemeCompartment | null>(null)
  /**
   * The search-phrases compartment of the current view (reconfigured on a
   *  language switch — the panel copy is baked into the EditorState).
   */
  const searchPhrasesRef = useRef<CmSearchPhrases | null>(null)
  /**
   * The uncommitted-change gutter compartment (issue #212; reconfigured on a
   *  setting flip instead of rebuilding the view).
   */
  const gitCompRef = useRef<CmGitGutterCompartment | null>(null)
  /**
   * The effective UI language (DSH locale id + loaded dictionary count).
   *  Read during render and subscribed below: the tab-cell memo only
   *  compares the DSH locale revision, so a lazily loaded dictionary
   *  would otherwise never reach this component.
   */
  const [localeSig, setLocaleSig] = useState(() => localeSignature())
  /** The app's resolved color scheme; the editor re-themes in place on flips. */
  const [dark, setDark] = useState(() => isDarkScheme())
  /** The markdown preview container (selection-containment + line lookup). */
  const mdRef = useRef<HTMLDivElement | null>(null)
  /**
   * Heading slugs, anchor jumps and `.md` link claiming for the preview (the
   *  delegate provider wrapped around the markdown is its claim boundary — see
   *  use-markdown-surface).
   */
  const { surfaceRef: markdownSurfaceRef, openFile: openSurfaceFile } = useMarkdownSurface({
    ctx,
    sessionId: scope.sessionId,
    cwd: scope.cwd,
    path,
  })
  /**
   * One ref callback for the preview container: the selection/scroll code
   *  above keeps its object ref, the surface installer gets the same element.
   *  A stable identity matters — a fresh callback on every render would make
   *  React re-attach (and re-scan) on every render.
   */
  const previewRef = useCallback((element: HTMLDivElement | null) => {
    mdRef.current = element
    markdownSurfaceRef(element)
  }, [markdownSurfaceRef])
  const markdown = viewerId === 'markdown'
  const html = viewerId === 'html'
  /**
   * Newline-delimited JSON: it has its own preview (one card per record) on
   *  top of the shared editable CodeMirror surface.
   */
  const jsonl = viewerId === 'jsonl'
  /** A refused read can only display source through the read-only pager. */
  const readOnly = largeFile !== undefined
  /**
   * The uncommitted-change gutter (issue #212): the `code` viewer only,
   *  gated by ONE boolean setting (on by default). Nothing else — no
   *  end-of-line author widget, no badges, no animation. Read reactively
   *  (same seam as the host's editorExplorer read) so flipping the switch
   *  reconfigures the live view in place instead of waiting for a reopen.
   */
  const gitGutterPref = useSyncExternalStore(
    useCallback((callback: () => void) => props.store.subscribe(callback), [props.store]),
    useCallback(() => props.store.getSnapshot().prefs.editorGitGutter !== false, [props.store]),
    // Server snapshot: this component is rendered to a string by the markdown
    // preview specs. The value only feeds effects (the extensions are built
    // client-side), so the store answers on both sides alike.
    useCallback(() => props.store.getSnapshot().prefs.editorGitGutter !== false, [props.store]),
  )
  const gitGutterEnabled = (viewerId === 'code' || viewerId === 'jsonl') && gitGutterPref
  const autoSaveEnabled = useSyncExternalStore(
    useCallback((callback: () => void) => props.store.subscribe(callback), [props.store]),
    useCallback(() => props.store.getSnapshot().prefs.editorAutoSave !== false, [props.store]),
    useCallback(() => props.store.getSnapshot().prefs.editorAutoSave !== false, [props.store]),
  )
  autoSaveEnabledRef.current = autoSaveEnabled
  useEffect(() => {
    if (!autoSaveEnabled) {
      cancelAutoSave()
      return
    }
    if (dirtyRef.current && !conflictRef.current)
      scheduleAutoSave()
  }, [autoSaveEnabled])
  /**
   * Bumped by every save: the uncommitted diff moved while the file's git
   *  status entry (which only tracks its XY code) did not.
   */
  const [gitRevision, setGitRevision] = useState(0)
  /**
   * The view-side identity of the gutter's git source: rebuilt only when a
   *  field it reads actually moves.
   */
  const gitHost = useMemo<GitGutterHost>(
    () => ({
      scope: { sessionId: scope.sessionId, cwd: scope.cwd, repoRoot: scope.repoRoot },
      path,
    }),
    [
      scope.sessionId,
      scope.cwd,
      scope.repoRoot,
      path,
    ],
  )
  const gitKinds = useEditorGitGutter({
    enabled: gitGutterEnabled,
    // A parked native tab stays MOUNTED (`keepMounted`), so the tab's own
    // visibility is what decides whether the gutter does git work at all: a
    // hidden editor holds no status subscription and no timer.
    visible,
    scope,
    path,
    content,
    revision: gitRevision,
  })
  /**
   * Preview scroll position across the preview<->edit toggle. The preview
   *  container re-mounts on every mode switch and its scrollTop lives on that
   *  element, so capture it on scroll and restore after each remount. Seeded
   *  from the module-level per-file memory so a full viewer rebuild
   *  (save-then-switch-to-preview reload) also keeps the position.
   */
  const previewScrollRef = useRef(previewScrollOf(scope, path))
  /** The edit surface's remembered scroll position (see {@link editScrollMemory}). */
  const editScrollRef = useRef(editScrollOf(scope, path))
  /**
   * True while {@link restoreEditScroll} is writing, so the scroll event it
   *  causes is not mistaken for the user's own position.
   */
  const restoringEditRef = useRef(false)
  /**
   * True while a programmatic restore is in flight; raw scroll events caused
   *  by the restore (or by the browser clamping a collapsed reload container
   *  to 0) must not overwrite the remembered position.
   */
  const restoringRef = useRef(false)
  /**
   * Preview-side handoff data for the preview -> edit switch: the text at the
   *  top of the preview viewport (best-effort) plus the scroll ratio. Captured
   *  throttled on preview scroll; consumed when entering edit mode so the
   *  editor opens where the reader was instead of at the file top.
   */
  const previewSyncRef = useRef<{ text: string | null, ratio: number }>({ text: null, ratio: 0 })
  const anchorThrottleRef = useRef(false)

  /**
   * The floating "add to conversation" popup (viewport-anchored; null =
   * hidden). The hook owns show/hide/commit plus the global dismissal
   * listeners (outside mousedown, Escape, hidden tab/window, surface
   * leaving the viewport) — see selection-popup.ts.
   */
  // Capture the exact owner for this selection through this editor's own
  // prop. Never overwrite a process-wide target or wrap a second popup.
  const resolverRef = useRef(props.resolveSelectionTarget)
  resolverRef.current = props.resolveSelectionTarget
  const [selectionActionTarget, setSelectionActionTarget] = useState<ClueSelectionActionTarget | undefined>()
  const selectionActionBridge = useClueSelectionActionContext()
  const selectionSettings = useSelectionMenuSettings()
  const selectionPopup = useSelectionPopup<SelectionInsert>({
    onCommit: (insert) => {
      const handler = selectionActionTarget?.onInsert ?? selectionActionBridge?.onInsert
      if (handler !== undefined) {
        handler({
          selection: insert.selection.text,
          insert: insert.text,
          reference: insert,
          ...(selectionActionTarget === undefined
            ? { sessionId: scope.sessionId }
            : { workspaceId: selectionActionTarget.workspaceId, sessionId: selectionActionTarget.sessionId || scope.sessionId, resource: selectionActionTarget.resource }),
        })
        return
      }
      // The quote chip first (a clickable, source-owned chip), then #1052's
      // plain built-in reference chip, then bare text — every step down is one
      // the host actually supports, never a silent no-op.
      if (insertQuoteChip(ctx, scope.sessionId, insert.selection))
        return
      insertReferenceOrText(ctx, scope.sessionId, insert)
    },
    // The surface that must stay on screen: the markdown preview container
    // in preview mode, the CodeMirror host otherwise.
    getSurface: () => (markdown && mode === 'preview'
      ? mdRef.current
      : hostRef.current),
  })
  const selectionActionInsert: ClueSelectionInsertHandler = (input) => {
    const handler = selectionActionTarget?.onInsert ?? selectionActionBridge?.onInsert
    if (handler !== undefined)
      return handler(input)
    if (input.target === 'side')
      return false
    return insertReferenceOrText(ctx, scope.sessionId, input.reference ?? {
      label: input.selection.slice(0, 80),
      text: input.insert,
    })
  }

  useEffect(() => subscribeColorScheme(() => { setDark(isDarkScheme()) }), [])

  // Keep `localeSig` fresh from the DSH locale service. A language switch or a
  // lazily registered dictionary is not part of the tab-cell memo key, so this
  // component subscribes directly instead of relying on a parent render.
  useEffect(() => {
    const sync = (): void => { setLocaleSig(localeSignature()) }
    sync()
    const locale = ctx.locale as { subscribe?: (cb: () => void) => () => void } | undefined
    return locale?.subscribe?.(sync)
  }, [ctx])

  // The live mode for callbacks the editor installs once per document.
  useEffect(() => {
    modeRef.current = mode
  }, [mode])

  // A new file (tab switch) or an authoritative rebuild starts clean: fresh
  // preview/remembered mode, no draft. A clean same-path disk sync does NOT
  // come through here — that path keeps the mode and the caret.
  useEffect(() => {
    setMode(viewerId === 'markdown' ? rememberedMarkdownMode() : 'preview')
    setDraft(null)
    setDirty(false)
    setSaveState('idle')
    setConflict(false)
    inPlaceTaskTogglesRef.current.clear()
    pendingTaskSaveRef.current = false
    // The freshly loaded bytes are the new save baseline.
    mtimeRef.current = props.mtimeMs ?? null
    savedTextRef.current = content ?? null
    selectionPopup.hide()
  }, [path, viewEpoch])

  // The save baseline follows every fresh load, not only a content swap: a
  // reload can return the SAME bytes with a new mtime (`touch`, `git checkout`,
  // a formatter rewriting identical text). `content` then never changes and
  // the file-switch effect above never runs, so the stale baseline would keep
  // being sent and the host would answer `fs-conflict` forever (#1059).
  // Baseline only: the mode/draft/dirty reset above stays tied to a new
  // document, not to a re-read of the same one.
  useEffect(() => {
    mtimeRef.current = props.mtimeMs ?? null
  }, [props.mtimeMs])

  // A different file switches the remembered preview scroll position to that
  // file's own entry (first open: none, so the preview starts at the top).
  useEffect(() => {
    previewScrollRef.current = previewScrollOf(scope, path)
    editScrollRef.current = editScrollOf(scope, path)
  }, [scope, path])

  /**
   * Offer this file's durable backup back to the reader (see
   * editor-draft-backup.ts): the native tab strip's × and the Desktop shell's
   * quit can drop the tab without a prompt, so the draft is kept in storage.
   * Declining drops it; accepting makes it the live draft, which the normal
   * dirty path then owns.
   *
   * The draft was typed against the file as it was when the backup was written,
   * not against the bytes just loaded. Accepting therefore also restores that
   * base mtime, so a file that moved while the tab was gone is refused
   * (fs-conflict) instead of overwritten. The baseline text goes with it: the
   * banner's reload would otherwise find the disk equal to this load and resolve
   * the conflict in place, as if only the mtime had moved. An entry without a
   * base keeps the mtime of this load.
   */
  const restoreDraftBackup = (): string | null => {
    if (content === undefined)
      return null
    const backup = readDraftBackup(scope.sessionId, path, content)
    if (backup === null)
      return null
    const confirmed = typeof window.confirm === 'function'
      ? window.confirm(t('draftRestoreConfirm'))
      : false
    if (!confirmed) {
      clearDraftBackup(scope.sessionId, path)
      return null
    }
    const base = draftBackupBaseMtime(scope.sessionId, path)
    if (base !== undefined && base !== mtimeRef.current) {
      mtimeRef.current = base
      savedTextRef.current = null
    }
    return backup
  }

  // Create the CodeMirror editor once the content is loaded. The view owns
  // the document; React only tracks dirty state through the update listener
  // (the draft — the preview's text — is snapshotted from the live view on
  // entering preview, not re-stringified per keystroke). For markdown the
  // view stays mounted while previewing (hidden), so unsaved edits survive
  // the preview/edit toggle. The theme + syntax colors live in a compartment
  // so a scheme flip reconfigures only that part — the document, undo
  // history and scroll position survive.
  useEffect(() => {
    if (content === undefined)
      return
    const host = hostRef.current
    if (host === null)
      return
    const language = languageForPath(path)
    const themeComp = new CmThemeCompartment()
    themeCompRef.current = themeComp
    const searchPhrases = new CmSearchPhrases()
    searchPhrasesRef.current = searchPhrases
    const gitComp = new CmGitGutterCompartment()
    gitCompRef.current = gitComp
    const liveComp = new MarkdownLiveCompartment()
    liveCompRef.current = liveComp
    const restored = restoreDraftBackup()
    const selectionPopupEnabled = viewerId === 'code' || viewerId === 'markdown' || viewerId === 'jsonl'
    const state = EditorState.create({
      doc: restored ?? content,
      extensions: [
        CodeMirrorView.lineWrapping,
        // The change bar sits BEFORE the line numbers (VS Code's own order):
        // a thin colored bar at the far left, the number tinted beside it.
        // The compartment carries all of it (hover blame included), so the
        // setting can flip it in place below.
        gitComp.of(gitGutterEnabled ? gitHost : null),
        lineNumbers(),
        history(),
        EditorState.tabSize.of(4),
        indentUnit.of('    '),
        CodeMirrorView.contentAttributes.of({ spellcheck: 'false' }),
        cmSurfaceTheme,
        // The landing flash's range field and its per-line decorations
        // (inert until a navigation hands this editor a quoted span).
        quoteFlashField,
        quoteFlashHighlight,
        themeComp.of(dark),
        // Find-in-file (Cmd/Ctrl+F): the top-pinned search panel plus the
        // upstream search keymap, registered BEFORE the editor's own keymap
        // below so the search bindings (Escape in particular — the editor
        // keymap's `simplifySelection` shares that key) win while the panel
        // is open, and the save key stays in the editor keymap unchanged.
        ...cmSearchExtensions(),
        searchPhrases.of(),
        ...(language !== null
          ? [language]
          : []),
        ...(markdown
          ? [
              createMarkdownArrowExtension(),
              createMarkdownImagePasteExtension({
                getScope: () => scope,
                getImageDir: () => props.store.getSnapshot().prefs.markdownImageDir,
                isReadOnly: () => readOnly,
                uploadFile: (s, dir, relativePath, body) => api.uploadFile(s, dir, relativePath, body),
                onError: () => { setSaveState('failed') },
              }),
            ]
          : []),
        liveComp.of(viewerId === 'markdown' && modeRef.current === 'live', liveHostRef.current),
        CodeMirrorView.updateListener.of((update) => {
          if (update.docChanged) {
            if (!applyingExternalRef.current) {
              setDirty(true)
              scheduleDraftBackup(scope.sessionId, path)
              scheduleAutoSave()
            }
            if (markdown && modeRef.current === 'live') {
              clearTimeout(liveTocTimerRef.current)
              liveTocTimerRef.current = setTimeout(() => { refreshLiveTocRef.current() }, 150)
            }
          }
        }),
        keymap.of([
          {
            key: 'Mod-s',
            preventDefault: true,
            run: () => { save(); return true },
          },
          ...(markdown
            ? [
                {
                  key: 'Mod-b',
                  preventDefault: true,
                  stopPropagation: true,
                  run: toggleMarkdownBold,
                },
                {
                  key: 'Mod-i',
                  preventDefault: true,
                  stopPropagation: true,
                  run: toggleMarkdownItalic,
                },
                {
                  key: 'Mod-e',
                  preventDefault: true,
                  stopPropagation: true,
                  run: toggleMarkdownInlineCode,
                },
                {
                  key: 'Mod-Shift-s',
                  preventDefault: true,
                  stopPropagation: true,
                  run: toggleMarkdownStrikethrough,
                },
                {
                  key: 'Mod-Shift-x',
                  preventDefault: true,
                  stopPropagation: true,
                  run: toggleMarkdownStrikethrough,
                },
                {
                  key: 'Mod-Shift-.',
                  preventDefault: true,
                  stopPropagation: true,
                  run: toggleMarkdownBlockquote,
                },
                {
                  key: 'Mod-k',
                  preventDefault: true,
                  stopPropagation: true,
                  run: applyMarkdownLink,
                },
                {
                  key: 'Tab',
                  preventDefault: true,
                  stopPropagation: true,
                  run: (view: CodeMirrorView) => navigateMarkdownTableNext(view) || indentMarkdownList(view) || insertSpacesOnTab(view),
                  shift: (view: CodeMirrorView) => navigateMarkdownTablePrev(view) || outdentMarkdownList(view),
                },
              ]
            : []),
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        ...(markdown
          ? [
              Prec.highest(keymap.of([
                {
                  key: 'Enter',
                  run: view => handleMarkdownTableEnter(view) || exitEmptyMarkdownBlockquote(view) || continueMarkdownListOnEnter(view),
                },
                {
                  key: 'Shift-Enter',
                  run: insertMarkdownTableLineBreak,
                },
              ])),
              createMarkdownSelectionWrapExtension(),
            ]
          : []),
        // Selection popup (the code and markdown editors): opened on
        // right-click (contextmenu) over a non-empty selection so normal
        // drag-selection / typing is never interrupted by a floating box.
        ...(selectionPopupEnabled
          ? [
              CodeMirrorView.updateListener.of((update) => {
                if ((update.geometryChanged || update.viewportChanged) && !update.selectionSet) {
                  selectionPopup.hide()
                  return
                }
                if (!update.view.hasFocus) {
                  if (selectionPopup.popupRef.current?.contains(document.activeElement))
                    return
                  selectionPopup.hide()
                  return
                }
                if (!(update.selectionSet || update.docChanged || update.focusChanged))
                  return
                const sel = update.state.selection.main
                if (sel.empty || update.state.sliceDoc(sel.from, sel.to).trim() === '') {
                  selectionPopup.hide()
                }
              }),
              CodeMirrorView.domEventHandlers({
                contextmenu(event, view) {
                  const sel = view.state.selection.main
                  if (!sel.empty) {
                    const text = view.state.sliceDoc(sel.from, sel.to)
                    if (text.trim() !== '') {
                      event.preventDefault()
                      setTableMenu(null)
                      const doc = view.state.doc
                      const lines = {
                        start: doc.lineAt(sel.from).number,
                        end: doc.lineAt(sel.to).number,
                      }
                      const from = sel.from
                      const to = sel.to
                      const applyRewrite = (next: string): boolean => {
                        if (viewRef.current !== view)
                          return false
                        if (to > view.state.doc.length || view.state.sliceDoc(from, to) !== text)
                          return false
                        view.dispatch({
                          changes: { from, to, insert: next },
                          selection: { anchor: from + next.length },
                        })
                        view.focus()
                        return true
                      }
                      setSelectionActionTarget(resolverRef.current?.())
                      selectionPopup.show(
                        selectionInsertOf(path, scope.cwd, lines, text, applyRewrite),
                        event.clientX,
                        event.clientY,
                        text,
                      )
                      return true
                    }
                  }
                  if (markdown && !view.state.readOnly && !event.shiftKey) {
                    const targetEl = event.target instanceof Element ? event.target : null
                    const liveWrap = targetEl?.closest('.cm-live-table-wrap') as HTMLElement | null
                    if (liveWrap !== null) {
                      const tableFrom = Number(liveWrap.dataset.tableFrom)
                      if (Number.isFinite(tableFrom)) {
                        const rowEl = targetEl?.closest('tr[data-table-row]') as HTMLElement | null
                        const cellEl = targetEl?.closest('th[data-table-col], td[data-table-col]') as HTMLElement | null
                        const rowIndex = rowEl !== null ? Number(rowEl.dataset.tableRow) : 0
                        const colIndex = cellEl !== null ? Number(cellEl.dataset.tableCol) : 0
                        const cap = getTableMenuCapabilities(view.state, {
                          pos: tableFrom,
                          rowIndex: Number.isFinite(rowIndex) ? rowIndex : 0,
                          colIndex: Number.isFinite(colIndex) ? colIndex : 0,
                        })
                        if (cap !== null) {
                          event.preventDefault()
                          selectionPopup.hide()
                          setTableMenu({
                            kind: 'table',
                            x: event.clientX,
                            y: event.clientY,
                            pos: tableFrom,
                            rowIndex: cap.rowIndex,
                            colIndex: cap.colIndex,
                            capabilities: cap,
                          })
                          return true
                        }
                      }
                    }

                    const clickPos = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head
                    const cap = getTableMenuCapabilities(view.state, { pos: clickPos })
                    event.preventDefault()
                    selectionPopup.hide()
                    if (cap !== null) {
                      setTableMenu({
                        kind: 'table',
                        x: event.clientX,
                        y: event.clientY,
                        pos: clickPos,
                        rowIndex: cap.rowIndex,
                        colIndex: cap.colIndex,
                        capabilities: cap,
                      })
                    }
                    else {
                      setTableMenu({
                        kind: 'insert',
                        x: event.clientX,
                        y: event.clientY,
                        pos: clickPos,
                      })
                    }
                    return true
                  }
                  return false
                },
              }),
            ]
          : []),
      ],
    })
    const view = new CodeMirrorView({ state, parent: host })
    viewRef.current = view
    setTaskBind(n => n + 1)
    const releaseDraft = registerDraftSource(
      scope.sessionId,
      path,
      () => viewRef.current?.state.doc.toString() ?? null,
      () => mtimeRef.current,
    )
    if (restored !== null) {
      setDirty(true)
      setDraft(restored)
      // Re-persist the adopted draft from the live document: the entry must
      // not disappear just because the app quits before the next edit.
      scheduleDraftBackup(scope.sessionId, path)
      scheduleAutoSave()
    }
    // Edit-mode scroll memory. The native sidebar re-seats a tab while it is
    // being saved (the chip's dirty mark, the change gutter), and a scroller
    // that is detached from the document comes back with `scrollTop` 0 — the
    // one piece of view state the DOM does not carry across a move. Record the
    // user's own position here; the restore paths below put it back.
    const scroller = view.scrollDOM
    const onScroll = (): void => {
      if (restoringEditRef.current)
        return
      editScrollRef.current = scroller.scrollTop
      rememberEditScroll(scope, path, scroller.scrollTop)
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      scroller.removeEventListener('scroll', onScroll)
      cancelAutoSave()
      // The throttled entry may still be pending: write it while this view
      // (the only reader of its text) is still alive.
      flushDraftBackups()
      releaseDraft()
      view.destroy()
      viewRef.current = null
      themeCompRef.current = null
      searchPhrasesRef.current = null
      gitCompRef.current = null
      liveCompRef.current = null
      // The flash's clear timer must not fire against a destroyed view.
      if (flashTimerRef.current !== undefined)
        clearTimeout(flashTimerRef.current)
      flashTimerRef.current = undefined
    }
  }, [path, viewEpoch])

  /** The `content` prop already applied to this view. The first value and a
   *  path change belong to the view-creation effect (it may restore a draft);
   *  only a LATER value is a disk sync. */
  const appliedContentRef = useRef<string | undefined>(undefined)
  const appliedPathRef = useRef(path)
  useEffect(() => {
    if (content === undefined)
      return
    const view = viewRef.current
    if (view === null)
      return
    if (appliedPathRef.current !== path) {
      appliedPathRef.current = path
      appliedContentRef.current = content
      return
    }
    if (appliedContentRef.current === content) {
      if (!dirtyRef.current && !savingRef.current) {
        mtimeRef.current = props.mtimeMs ?? null
        savedTextRef.current = content
      }
      return
    }
    const previous = appliedContentRef.current
    appliedContentRef.current = content
    if (previous === undefined)
      return
    const live = view.state.doc.toString()
    if (sameDocument(live, content)) {
      mtimeRef.current = props.mtimeMs ?? null
      savedTextRef.current = content
      return
    }
    if (savingRef.current || dirtyRef.current) {
      setViewEpoch(epoch => epoch + 1)
      return
    }
    const selection = view.state.selection.main
    applyingExternalRef.current = true
    try {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: content },
        selection: {
          anchor: Math.min(selection.anchor, content.length),
          head: Math.min(selection.head, content.length),
        },
      })
    }
    finally {
      applyingExternalRef.current = false
    }
    setDirty(false)
    setDraft(null)
    setConflict(false)
    setSaveState('idle')
    mtimeRef.current = props.mtimeMs ?? null
    savedTextRef.current = content
  }, [content, path, props.mtimeMs, viewEpoch])

  /**
   * Put the edit-mode scroll position back after the view was disturbed (a
   * moved tab body, a reconfigured gutter, a collapsed container). Mirrors the
   * preview's restore: a programmatic write is guarded so the scroll event it
   * produces is not recorded as the user's own position, and a document that
   * fits is left alone.
   */
  const restoreEditScroll = (): void => {
    const view = viewRef.current
    if (view === null)
      return
    const want = editScrollRef.current
    if (want <= 0)
      return
    const scroller = view.scrollDOM
    if (scroller.scrollTop === want)
      return
    if (scroller.scrollHeight <= scroller.clientHeight)
      return
    restoringEditRef.current = true
    scroller.scrollTop = want
    const clear = (): void => { restoringEditRef.current = false }
    if (typeof requestAnimationFrame === 'function')
      requestAnimationFrame(clear)
    else setTimeout(clear, 0)
  }

  // Save-time restore: `saving → saved` and the change-gutter refresh are the
  // two edges that re-seat the tab body, and the edit surface has no reload to
  // hide behind (unlike the preview, which reloads deliberately).
  useLayoutEffect(() => {
    // The live layer edits in place, so it needs the same re-seat the plain
    // edit mode does (only the rendered preview swaps the editor out).
    if (mode === 'preview')
      return
    restoreEditScroll()
  }, [saveState, gitKinds, mode])

  // Native sidebar tabs stay mounted while another tab is active. If a file
  // is opened while that host is hidden, CodeMirror can measure its viewport at
  // zero and retain an empty virtualized viewport after the tab is revealed —
  // the gutter still draws its line numbers while the document body stays
  // blank. Re-measure on every reveal, not just on a box-size change: the
  // host's `retainTab` parks a body by MOVING it into a hidden seat and back,
  // and moving a node never changes its border box, so a ResizeObserver alone
  // never fires for that path. An IntersectionObserver reports the reveal
  // itself; the rAF follow-up covers a reveal landing in the mount's own frame,
  // where CodeMirror's first measure may still have read a zero box. Each
  // reveal also re-applies the remembered scroll position for the same reason.
  // Parked tabs keep their editor state, but a window resize must not read
  // layout in every editor the reader has visited.
  useEffect(() => {
    if (!visible)
      return
    const host = hostRef.current
    const view = viewRef.current
    if (host === null || view === null)
      return
    const measure = (): void => {
      if (host.isConnected && host.offsetWidth > 0 && host.offsetHeight > 0) {
        view.requestMeasure()
        restoreEditScroll()
      }
    }
    measure()
    const frame = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(() => { measure() })
      : undefined
    const disposers: (() => void)[] = []
    if (typeof ResizeObserver !== 'undefined') {
      const resize = new ResizeObserver(measure)
      resize.observe(host)
      disposers.push(() => { resize.disconnect() })
    }
    if (typeof IntersectionObserver !== 'undefined') {
      const intersection = new IntersectionObserver((entries) => {
        if (entries.some(entry => entry.isIntersecting))
          measure()
      })
      intersection.observe(host)
      disposers.push(() => { intersection.disconnect() })
    }
    const onVisibility = (): void => {
      if (document.visibilityState !== 'hidden')
        measure()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('resize', measure)
    return () => {
      if (frame !== undefined)
        cancelAnimationFrame(frame)
      for (const dispose of disposers) dispose()
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('resize', measure)
    }
  }, [content, path, visible])

  /**
   * The landing line already honoured, as `${path}#${line}`. The host keeps a
   *  visited tab body mounted (`keepMounted`) and re-delivers its navigation on
   *  every store notification, so without this a reader would be yanked back to
   *  the same line each time — while a NEW line on the SAME file must land.
   */
  const landedAtRef = useRef<string | null>(null)

  // Land on the line a file reference named (`a/b.c#L131`, `a/b.c:131` — #826).
  // One-shot per (file, line): an ordinary open carries no line and never
  // fires, and a fresh reference re-fires it.
  useEffect(() => {
    if (line === undefined) {
      landedAtRef.current = null
      return
    }
    if (content === undefined)
      return
    const view = viewRef.current
    if (view === null)
      return
    const key = `${path}#${line}`
    if (landedAtRef.current === key)
      return
    // A markdown/html/jsonl file opens in a rendered surface, which has no
    // source lines to put a cursor on. The reference asked for source, so land
    // in raw source (not the live layer: a citation points at markdown lines,
    // which are only unambiguous without the hiding); the key is NOT recorded
    // yet, so the re-run after the flip jumps.
    if ((markdown || html || jsonl) && mode !== 'edit') {
      setMode('edit')
      return
    }
    landedAtRef.current = key
    // The reference asked for a LINE, so it wins over the preview's remembered
    // reading position: the flip's own "enter edit where the reader was" effect
    // is declared AFTER this one and would otherwise re-dispatch (and re-scroll
    // to) the preview position in the same commit, silently undoing the jump.
    previewSyncRef.current = { text: null, ratio: 0 }
    // Out-of-range references clamp to the last line rather than throwing —
    // the file can have changed since the link was written.
    const doc = view.state.doc
    const target = doc.line(Math.min(Math.max(line, 1), doc.lines)).from
    // Position by writing the editor's OWN scroller (after a fresh measure)
    // instead of CodeMirror's scrollIntoView: that path walks every scrollable
    // ancestor — and even the window when the browser is zoomed
    // (visualViewport < innerHeight) — which dragged the whole sidebar up when
    // the reader was at the very end of the document. A plain scrollTop write
    // on the editor scroller can never touch anything outside the editor.
    view.requestMeasure()
    view.dispatch({
      selection: { anchor: target },
    })
    // Show the caret. A selection alone is invisible here: CodeMirror draws the
    // cursor only in a FOCUSED editor, and a zero-length selection paints
    // nothing — so an unfocused landing read as "the file just opened
    // somewhere" (reported from the first manual test of this feature). Only a
    // line reference focuses; an ordinary open leaves the reader's focus where
    // it was (e.g. in the chat composer they clicked the link from).
    view.focus()
    // A quoted span (the quote chip's click-through) flashes its lines so the
    // reader sees WHICH part the chip carries, not just where the caret went.
    // One timer per editor: a second navigation cancels the pending clear, and
    // the unmount effect below does too (the field dies with the view).
    if (props.lineEnd !== undefined && props.lineEnd > line) {
      if (flashTimerRef.current !== undefined)
        clearTimeout(flashTimerRef.current)
      flashTimerRef.current = flashQuoteLines(view, line, props.lineEnd)
    }
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const block = view.lineBlockAt(target)
        view.scrollDOM.scrollTop = Math.max(0, block.top - 8)
        // CodeMirror's scroll-observer is async and can lag a direct write, so
        // force a re-measure at the NEW scroll position or the virtualized
        // viewport keeps rendering the old one.
        view.requestMeasure()
      })
    })
    // The navigation is SPENT now: tell the host, which owns that memory (a
    // reload remounts this component, and a fresh instance handed the same line
    // again would re-force a markdown/html file into the editor — the reader
    // could never click their way back to preview).
    props.onLineConsumed?.()
    // The reveal reads the live view ref; `markdown`/`html` are derived from
    // `viewerId`, which the view-creation effect already keys on.
  }, [
    content,
    path,
    line,
    mode,
    props.onLineConsumed,
    props.lineEnd,
  ])

  // Scheme flip: re-theme in place (the compartment holds only the
  // scheme-dependent extensions; everything else is untouched).
  useEffect(() => {
    const view = viewRef.current
    const themeComp = themeCompRef.current
    if (view === null || themeComp === null)
      return
    view.dispatch({
      effects: themeComp.reconfigure(dark),
    })
  }, [dark])

  // CodeMirror caches line heights: a font-size change repaints on its own,
  // but the height map (caret placement, scroll-into-view) is only re-measured
  // when asked, so every size change requests one.
  useEffect(() => {
    viewRef.current?.requestMeasure()
  }, [previewFontPx, editFontPx, mode])

  // Language switch: re-resolve the search panel copy in place. CodeMirror
  // reads the `phrases` facet when it builds the panel, so the compartment
  // must be reconfigured for the new language (the document, history,
  // scroll, and keymaps survive — same in-place pattern as the theme flip).
  useEffect(() => {
    const view = viewRef.current
    const searchPhrases = searchPhrasesRef.current
    if (view === null || searchPhrases === null)
      return
    view.dispatch({
      effects: searchPhrases.reconfigure(),
    })
  }, [localeSig])

  // The uncommitted-change gutter follows the setting in place: the
  // compartment swap installs (or removes) the decoration extensions and the
  // hover blame without rebuilding the view — the document, history and
  // scroll survive, exactly like the theme and search flips above.
  useEffect(() => {
    const view = viewRef.current
    const gitComp = gitCompRef.current
    if (view === null || gitComp === null)
      return
    view.dispatch({
      effects: gitComp.reconfigure(gitGutterEnabled ? gitHost : null),
    })
  }, [gitGutterEnabled, gitHost])

  // Push the line map into the live view. `content` re-runs this after the
  // view was rebuilt for a new file, and `gitGutterEnabled` after a re-install
  // (a reconfigured state field starts empty).
  useEffect(() => {
    const view = viewRef.current
    if (view === null)
      return
    applyGitLineKinds(view, gitKinds)
  }, [
    gitKinds,
    gitGutterEnabled,
    content,
    path,
  ])

  // The editor may have been display:none while previewing; re-measure when
  // it becomes visible again (CodeMirror sizes itself on reveal). A mode
  // flip also invalidates any anchored selection popup. When entering edit
  // from a scrolled preview, the editor opens where the reader was: the line
  // mapped from the text anchored at the preview viewport top (or, failing a
  // unique text match, the proportional scroll position).
  useEffect(() => {
    // Leaving the source for a rendered preview is a deliberate pause: write
    // now instead of waiting out the keystroke timer.
    if (mode === 'preview' && dirtyRef.current)
      saveRef.current('auto')
    selectionPopup.hide()
    if (mode === 'preview')
      return
    const view = viewRef.current
    if (view === null)
      return
    view.requestMeasure()
    const sync = previewSyncRef.current
    if (!markdown)
      return
    const doc = view.state.doc
    let target: number | undefined
    if (sync.text !== null) {
      const lines = linesOfSelection(doc.toString(), sync.text)
      if (lines !== null)
        target = doc.line(Math.min(lines.start, doc.lines)).from
    }
    // ratio === 1 means the reader was at the very bottom (e.g. the last
    // block's text is a repeated filler line that linesOfSelection rejects
    // as ambiguous) — it must still land the editor at the bottom.
    if (target === undefined && sync.ratio > 0 && sync.ratio <= 1) {
      target = Math.max(1, Math.min(doc.length - 1, Math.round(doc.length * sync.ratio)))
    }
    if (target === undefined)
      return
    // Position the editor by writing its OWN scroller directly (after a fresh
    // measure) instead of CodeMirror's scrollIntoView: that path walks every
    // scrollable ancestor — and even the window when the browser is zoomed
    // (visualViewport < innerHeight) — to reveal the target, which dragged
    // the whole sidebar up when the reader was at the very end of the
    // document. A plain scrollTop write on the editor scroller can never
    // touch anything outside the editor.
    view.requestMeasure()
    view.dispatch({
      selection: { anchor: target },
    })
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const block = view.lineBlockAt(target)
        view.scrollDOM.scrollTop = Math.max(0, block.top - 8)
        // Force CodeMirror to re-measure and re-render its virtualized
        // viewport at the NEW scroll position (its scroll-observer is async
        // and can lag a direct write).
        view.requestMeasure()
      })
    })
    // The reveal reads the live document/view refs; only the flip into
    // preview triggers it.
  }, [mode])

  // Snapshot the live document into the draft whenever the preview needs
  // it: entering preview (the markdown preview renders `draft ?? content`)
  // and a content swap (the view was just re-created above, so the read is
  // the new document — matching the reset-to-null of a clean tab). The
  // updateListener used to re-stringify the WHOLE document on every
  // keystroke (O(docLength) per key) for a draft only preview reads.
  //
  // Only an EDIT becomes a draft. Publishing the live document when it is the
  // loaded content under another line-ending spelling (CodeMirror normalizes
  // CRLF → LF, so that is every CRLF file) would hand the preview a second
  // spelling of the same document one render after the mount: the renderer
  // rebuilds the markdown elements it owns, and every DOM-side pass result
  // written onto them — heading ids, collapsed anchors — is discarded with
  // them until the surface's MutationObserver re-runs (a microtask later,
  // i.e. after a synchronous caller has already looked).
  useEffect(() => {
    inPlaceTaskTogglesRef.current.clear()
    const view = viewRef.current
    if (view === null) { setDraft(null); return }
    const live = view.state.doc.toString()
    setDraft(content !== undefined && sameDocument(live, content)
      ? null
      : live)
  }, [mode, content])

  const save = (
    origin: 'manual' | 'auto' = 'manual',
    options?: { preservePreview?: boolean },
  ): void => {
    const view = viewRef.current
    if (view === null || savingRef.current)
      return
    if (origin === 'auto' && (!autoSaveEnabledRef.current || conflictRef.current))
      return
    cancelAutoSave()
    const preservePreview = options?.preservePreview === true
    // Manual save (Cmd/Ctrl+S or Save button) auto-formats Markdown before
    // writing to disk. Autosave and preview task-checkbox toggles stay untouched.
    if (origin === 'manual' && markdown && !readOnly && !preservePreview) {
      const currentText = view.state.doc.toString()
      const formattedText = formatMarkdownDocument(currentText)
      if (formattedText !== currentText) {
        const sel = view.state.selection.main
        const nextAnchor = mapOffsetAfterFormat(currentText, formattedText, sel.anchor)
        const nextHead = mapOffsetAfterFormat(currentText, formattedText, sel.head)
        applyingExternalRef.current = true
        try {
          view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: formattedText },
            selection: { anchor: nextAnchor, head: nextHead },
          })
        }
        finally {
          applyingExternalRef.current = false
        }
      }
    }
    // The bytes this request writes: the same string becomes the baseline text
    // once the host accepts it (the draft may keep changing while in flight).
    const sentDoc = view.state.doc
    const text = sentDoc.toString()
    if (origin === 'auto' && savedTextRef.current !== null && sameDocument(text, savedTextRef.current)) {
      if (!preservePreview)
        setDraft(null)
      setDirty(false)
      setSaveState('idle')
      clearDraftBackup(scope.sessionId, path)
      return
    }
    savingRef.current = true
    setSaveState('saving')
    // Optimistic concurrency: the draft was based on the bytes read at
    // `mtimeMs`; a file that changed on disk since is REFUSED (fs-conflict)
    // instead of clobbering whatever wrote it (the model, another tab, an
    // external editor). `null` = the file did not exist when loaded.
    api.fsWrite(scope, path, text, mtimeRef.current ?? null).then((result) => {
      savingRef.current = false
      if (viewRef.current !== view)
        return
      if (typeof result.mtimeMs === 'number')
        mtimeRef.current = result.mtimeMs
      savedTextRef.current = text
      const keepPreviewInPlace = preservePreview && modeRef.current === 'preview'
      props.onSaved?.({
        content: text,
        ...(typeof result.mtimeMs === 'number'
          ? { mtimeMs: result.mtimeMs }
          : {}),
        ...(keepPreviewInPlace ? { skipReload: true } : {}),
      })
      conflictRef.current = false
      setConflict(false)
      const liveDoc = view.state.doc
      const live = liveDoc === sentDoc
        ? text
        : liveDoc.toString()
      if (live !== text) {
        if (!keepPreviewInPlace)
          setDraft(live)
        setSaveState('idle')
        if (pendingTaskSaveRef.current && modeRef.current === 'preview') {
          pendingTaskSaveRef.current = false
          save('manual', { preservePreview: true })
        }
        else {
          scheduleAutoSave()
        }
      }
      else {
        pendingTaskSaveRef.current = false
        if (!keepPreviewInPlace) {
          const loaded = contentRef.current
          setDraft(loaded !== undefined && sameDocument(text, loaded) ? null : text)
        }
        setDirty(false)
        setSaveState('saved')
        clearDraftBackup(scope.sessionId, path)
      }
      setGitRevision(value => value + 1)
    }).catch((error: unknown) => {
      savingRef.current = false
      pendingTaskSaveRef.current = false
      if (viewRef.current !== view)
        return
      if (error instanceof SidebarApiError && error.code === 'fs-conflict') {
        conflictRef.current = true
        cancelAutoSave()
        setConflict(true)
        setSaveState('idle')
        return
      }
      setSaveState('failed')
    })
  }
  saveRef.current = save

  const search = (): void => {
    if (modeRef.current === 'preview' && (markdown || html || jsonl))
      selectMode('edit')
    const view = viewRef.current
    if (view === null)
      return
    view.focus()
    openSearchPanel(view)
  }

  const togglePreviewTask = (index: number, target: HTMLInputElement): void => {
    const view = viewRef.current
    if (view === null || readOnly || conflictRef.current)
      return
    const current = view.state.doc.toString()
    const marker = markdownTaskMarkers(current)[index]
    if (marker === undefined)
      return
    const currentChar = current.slice(marker.from, marker.to)
    if (currentChar !== ' ' && currentChar !== 'x' && currentChar !== 'X')
      return
    if ((currentChar !== ' ') !== marker.checked)
      return
    const nextChecked = !marker.checked
    view.dispatch({
      changes: { from: marker.from, to: marker.to, insert: nextChecked ? 'x' : ' ' },
    })
    // Flip the rendered checkbox in place instead of calling `setDraft(...)`:
    // updating `draft` re-parses and re-renders the entire markdown preview
    // (images, code blocks, mermaid diagrams, layout passes), flashing the page
    // on every click. Because `onClickCapture` calls `event.preventDefault()`
    // on a React-controlled `<input>`, real browsers run canceled-activation
    // steps *after* the capture listener's microtask checkpoint, reverting
    // `target.checked`. Re-applying in `requestAnimationFrame` runs after full
    // event dispatch and React's `restoreControlledState`, yet before paint.
    const syncChecked = (): void => {
      if (!target.isConnected || viewRef.current !== view)
        return
      const liveMarker = markdownTaskMarkers(view.state.doc.toString())[index]
      if (liveMarker !== undefined)
        target.checked = liveMarker.checked
    }
    target.checked = nextChecked
    queueMicrotask(syncChecked)
    requestAnimationFrame(syncChecked)
    if (inPlaceTaskTogglesRef.current.has(index))
      inPlaceTaskTogglesRef.current.delete(index)
    else
      inPlaceTaskTogglesRef.current.add(index)
    if (savingRef.current) {
      pendingTaskSaveRef.current = true
      return
    }
    save('manual', { preservePreview: true })
  }

  /**
   * The conflict banner's "Reload from disk". A reload whose bytes equal the
   * ones the save baseline was taken from carries no content change — only a
   * new mtime — so it is resolved IN PLACE: adopt the fresh baseline and keep
   * the draft (see {@link savedTextRef}: the live draft legitimately differs,
   * it holds the unsaved edit).
   * No dirty-confirm is involved: it would ask to discard edits that are not
   * discarded (and a shell that cannot surface that dialog treats it as a
   * decline), which used to turn a touch-only change into an endless
   * fs-conflict loop (#1059). A genuinely different document still defers to
   * the host's explicit reload, its unsaved-edits guard included.
   */
  const reloadAfterConflict = (): void => {
    const baseline = savedTextRef.current
    api.fsRead(scope, path).then((result) => {
      if (result.kind !== 'text' || baseline === null || !sameDocument(result.content, baseline)) {
        props.onReload?.()
        return
      }
      // Same bytes on disk as the last load/save: only the baseline moved.
      mtimeRef.current = result.mtimeMs ?? null
      conflictRef.current = false
      setConflict(false)
      scheduleAutoSave()
    }).catch(() => {
      // A failed probe must not swallow the user's explicit reload: the host
      // owns the error surface (unreadable file, dead session).
      props.onReload?.()
    })
  }

  /** The markdown source the preview renders (draft wins over saved content). */
  const mdText = draft ?? content ?? ''
  const markdownImageDir = useSyncExternalStore(
    useCallback((callback: () => void) => props.store.subscribe(callback), [props.store]),
    useCallback(() => props.store.getSnapshot().prefs.markdownImageDir, [props.store]),
    useCallback(() => props.store.getSnapshot().prefs.markdownImageDir, [props.store]),
  )
  const previewMdText = markdown
    ? rewriteObsidianImageEmbeds(markdownPreviewSource(mdText), markdownImageDir, scope.cwd)
    : mdText

  // Re-apply the remembered preview scroll position whenever the preview
  // container mounts or its content changes (mode flip back to preview, or a
  // same-file reload — e.g. the save-then-switch-to-preview reload — which
  // temporarily collapses the container and clamps scrollTop to 0). Restored
  // in a before-paint layout effect so the user never sees the top flash.
  useLayoutEffect(() => {
    if (mode !== 'preview')
      return
    const el = mdRef.current
    if (el === null || previewScrollRef.current <= 0)
      return
    if (el.scrollHeight <= el.clientHeight)
      return
    if (el.scrollTop === previewScrollRef.current)
      return
    restoringRef.current = true
    el.scrollTop = previewScrollRef.current
    requestAnimationFrame(() => { restoringRef.current = false })
  }, [mode, previewMdText])

  /**
   * The preview source with the local link destinations prepared for the
   *  host delegate (see {@link rewriteLocalMarkdownLinks}; the split renderer
   *  runs the same pass per markdown run, and it is idempotent). Local IMAGE
   *  destinations stay as authored: the owner's `pathImages` vocabulary
   *  resolves them at render time, which is the only shape that also works
   *  from the desktop shell's `dsh-app://` page (see markdown-images.ts).
   */
  const previewText = markdown
    ? rewriteLocalMarkdownLinks(previewMdText, path, scope.cwd)
    : previewMdText
  const lastPreviewTextRef = useRef(previewText)
  if (lastPreviewTextRef.current !== previewText) {
    lastPreviewTextRef.current = previewText
    inPlaceTaskTogglesRef.current.clear()
  }
  useImageMarkdownSource(mdRef, markdown && mode === 'preview' ? mdText : undefined)

  // Cmd+Opt+U / Ctrl+Alt+U: hierarchically number markdown headings.
  useEffect(() => {
    if (!markdown || readOnly)
      return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isNumberHeadingsShortcut(event))
        return
      const view = viewRef.current
      const surface = modeRef.current === 'preview' ? mdRef.current : hostRef.current
      if (view === null || !markdownSurfaceOwnsHeadingShortcut(event, surface))
        return
      event.preventDefault()
      event.stopImmediatePropagation()
      numberMarkdownHeadings(view)
      if (modeRef.current === 'preview')
        setDraft(view.state.doc.toString())
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => { window.removeEventListener('keydown', onKeyDown, true) }
  }, [markdown, readOnly])
  /**
   * Raw-HTML analysis (block runs lifted out + inline gate). Non-null for
   *  every markdown preview, so the render below always takes the split
   *  renderer.
   */
  const htmlInfo = useMemo(
    () => (markdown && mode === 'preview'
      ? analyzeMarkdownHtml(previewMdText)
      : null),
    [markdown, mode, previewMdText],
  )
  const hasMermaid = useMemo(
    () => htmlInfo !== null && htmlInfo.segments.some(segment => segment.kind === 'markdown'
      && splitMermaidBlocks(segment.text).some(block => block.kind === 'mermaid')),
    [htmlInfo],
  )
  /**
   * The media context for the split renderer (local-src rewriting inside
   *  sanitized HTML, plus the owner's `pathImages` vocabulary for markdown
   *  runs). The PAGE base is load-bearing: in the desktop shell the transport
   *  origin is a different site and its media request would be rejected by the
   *  Connection fence (see markdown-images.ts). Memoized on primitives:
   *  MarkdownDocument sanitizes per `media` identity, so a fresh object per
   *  render would re-sanitize every keystroke.
   */
  const [imageRevision, setImageRevision] = useState(() => Date.now())
  const wasVisibleForImagesRef = useRef(visible)
  useEffect(() => {
    const previous = wasVisibleForImagesRef.current
    wasVisibleForImagesRef.current = visible
    if (markdown && visible && !previous)
      setImageRevision(rev => rev + 1)
  }, [markdown, visible])
  useEffect(() => {
    if (markdown && props.mediaVersion !== undefined && props.mediaVersion > 0)
      setImageRevision(rev => rev + 1)
  }, [markdown, props.mediaVersion])
  const htmlMedia = useMemo<MarkdownHtmlMedia>(
    () => ({
      scope,
      path,
      baseUrl: hostHttpBase(),
      pathImages: createMarkdownPathImages(scope, path, hostHttpBase(), imageRevision),
      version: imageRevision,
    }),
    [scope.sessionId, scope.cwd, path, imageRevision],
  )
  liveHostRef.current.resolveImage = (destination: string): string | undefined => {
    if (/^https?:\/\//iu.test(destination) || /^data:image\//iu.test(destination))
      return destination
    return htmlMedia.pathImages?.resolve(destination)
  }
  liveHostRef.current.rewriteWiki = (source: string): string => rewriteObsidianImageEmbeds(source, markdownImageDir, scope.cwd)
  liveHostRef.current.openFile = (destination: string): void => {
    openSurfaceFile(destination)
  }
  useEffect(() => {
    const view = viewRef.current
    const comp = liveCompRef.current
    if (view === null || comp === null)
      return
    view.dispatch({ effects: comp.reconfigure(markdown && mode === 'live', liveHostRef.current) })
  }, [mode, markdown, path, viewEpoch, markdownImageDir, scope.cwd, imageRevision])

  refreshLiveTocRef.current = () => {
    const view = viewRef.current
    if (!markdown || modeRef.current !== 'live' || view === null)
      return
    const doc = view.state.doc
    const lines: string[] = []
    for (let i = 1; i <= doc.lines; i++) {
      lines.push(doc.line(i).text)
    }
    const next = extractMarkdownOutline(lines)
    const sig = next.map(e => `${e.level}:${e.lineNumber}:${e.text}`).join('\n')
    if (sig === liveTocSigRef.current)
      return
    liveTocSigRef.current = sig
    setLiveTocItems(next)
  }

  useEffect(() => {
    clearTimeout(liveTocTimerRef.current)
    if (!markdown || mode !== 'live')
      return
    refreshLiveTocRef.current()
    return () => { clearTimeout(liveTocTimerRef.current) }
  }, [markdown, mode, path, viewEpoch, taskBind, content])

  const jumpToLiveHeading = useCallback((item: TocOutlineItem) => {
    const view = viewRef.current
    if (view === null || item.lineNumber === undefined)
      return
    const lineNum = Math.min(Math.max(1, item.lineNumber), view.state.doc.lines)
    const targetLine = view.state.doc.line(lineNum)
    view.dispatch({
      selection: { anchor: targetLine.from },
      effects: CodeMirrorView.scrollIntoView(targetLine.from, { y: 'start', yMargin: 12 }),
    })
    view.focus()
  }, [])

  const codeLabels = useMemo(() => ({
    copyLabel: t('copy'),
    copiedLabel: t('copied'),
    codeLabel: t('codeBlockTitle'),
    wrapLabel: t('codeBlockWrap'),
    unwrapLabel: t('codeBlockUnwrap'),
  }), [localeSig])

  const previewBody = useMemo(() => (
    htmlInfo !== null
      ? <MarkdownDocument info={htmlInfo} media={htmlMedia} codeLabels={codeLabels} />
      : hasMermaid
        ? <LazyMermaidMarkdown text={previewText} codeLabels={codeLabels} pathImages={htmlMedia.pathImages} />
        : <MarkdownText {...markdownTextProps(previewText, codeLabels, htmlMedia.pathImages)} />
  ), [htmlInfo, htmlMedia, codeLabels, hasMermaid, previewText])

  useLayoutEffect(() => {
    if (!markdown || mode !== 'preview')
      return
    const root = mdRef.current
    const view = viewRef.current
    if (root === null || view === null)
      return
    const boxes = [...root.querySelectorAll<HTMLInputElement>('li.task-list-item input[type="checkbox"]')]
    const markers = markdownTaskMarkers(view.state.doc.toString())
    const toggled = inPlaceTaskTogglesRef.current
    const aligned = boxes.length === markers.length
      && boxes.every((box, i) => {
        const expected = markers[i]?.checked
        if (expected === undefined)
          return false
        if (box.checked === expected)
          return true
        return toggled.has(i) && box.checked !== expected
      })
    for (const [index, box] of boxes.entries()) {
      if (aligned) {
        const expected = markers[index]!.checked
        if (box.checked !== expected)
          box.checked = expected
        box.disabled = false
        box.dataset.dshTaskIndex = String(index)
      }
      else {
        box.disabled = true
        delete box.dataset.dshTaskIndex
      }
    }
  }, [markdown, mode, previewBody, taskBind])

  const handlePreviewContextMenu = (event: React.MouseEvent<HTMLDivElement>): void => {
    const sel = window.getSelection()
    if (sel === null || sel.isCollapsed || sel.anchorNode === null || sel.focusNode === null) {
      selectionPopup.hide()
      return
    }
    const host = mdRef.current
    if (host === null || !host.contains(sel.anchorNode) || !host.contains(sel.focusNode)) {
      selectionPopup.hide()
      return
    }
    const text = markdownSelectionText(sel, host)
    if (text.trim() === '') {
      selectionPopup.hide()
      return
    }
    event.preventDefault()
    const source = viewRef.current !== null ? viewRef.current.state.doc.toString() : mdText
    const lines = linesOfSelection(source, text)
    setSelectionActionTarget(resolverRef.current?.())
    selectionPopup.show(
      selectionInsertOf(path, scope.cwd, lines ?? undefined, text),
      event.clientX,
      event.clientY,
      text,
    )
  }

  const handleLiveContextMenu = (event: React.MouseEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented)
      return
    if (!markdown || mode !== 'live')
      return
    const domSel = window.getSelection()
    const host = hostRef.current
    if (
      domSel === null
      || domSel.isCollapsed
      || domSel.anchorNode === null
      || domSel.focusNode === null
      || host === null
      || !host.contains(domSel.anchorNode)
      || !host.contains(domSel.focusNode)
    ) {
      return
    }
    const text = domSel.toString()
    if (text.trim() === '')
      return
    event.preventDefault()
    const view = viewRef.current
    const source = view !== null ? view.state.doc.toString() : mdText
    const lines = linesOfSelection(source, text)
    setSelectionActionTarget(resolverRef.current?.())
    selectionPopup.show(
      selectionInsertOf(path, scope.cwd, lines ?? undefined, text),
      event.clientX,
      event.clientY,
      text,
    )
  }

  const handleMarkdownFormat = useCallback((action: MarkdownFormatAction): void => {
    const view = viewRef.current
    if (view === null)
      return
    applyMarkdownFormat(view, action)
    view.focus()
  }, [])
  const editable = !readOnly && content !== undefined
  // HTML renders the saved file through its own route. A long line rules out
  // CodeMirror, but the reader can still switch between the frame and paged
  // source (#1415). Keep byte-limit refusals on the paged path alone.
  const toggleable = largeFile === undefined
    ? markdown || html || jsonl
    : html && largeFile.reason === 'line' && largeFile.size <= MAX_EDITABLE_BYTES
  const showingPreview = toggleable && mode === 'preview'
  const sourceLabel = t(readOnly ? 'changesHtmlRaw' : 'edit')
  const saveLabel = saveState === 'saving'
    ? t('loading')
    : saveState === 'saved'
      ? t('saved')
      : saveState === 'failed'
        ? t('saveFailed')
        : ''
  // Per-feature sandbox escape hatch: the global side card setting (warned)
  // plus a per-surface temporary unlock. The unlock state starts at the
  // "default unsafe" pref so a preview can open straight into the red
  // unsandboxed state (still restorable from the status row). With the
  // sandbox OFF the preview iframe drops its sandbox attribute entirely —
  // the previewed page then runs on the GUI's own origin with full session
  // access.
  const [localUnlock, setLocalUnlock] = useState(() => props.store?.getPrefs().htmlViewerDefaultUnsafe === true)
  const htmlNoSandbox = props.store?.getPrefs().htmlViewerNoSandbox === true || localUnlock

  // Host-toolbar mode (the merged editor header renders the controls): skip
  // the own toolbar row, report the state after every relevant render (the
  // JSON key guards redundant calls), and register the commands on mount.
  const hostToolbar = props.toolbar === 'host'
  const lastToolbarRef = useRef('')
  useEffect(() => {
    if (!hostToolbar)
      return
    const state: EditorToolbarState = {
      modes: toggleable,
      mode,
      live: markdown && editable,
      dirty,
      editable,
      ...(readOnly
        ? { largeFile: true }
        : {}),
      saveState,
    }
    const key = JSON.stringify(state)
    if (lastToolbarRef.current === key)
      return
    lastToolbarRef.current = key
    props.onToolbarState?.(state)
  })
  useEffect(() => {
    if (!hostToolbar)
      return
    // `save` reads live refs only, `setMode` is the stable state setter, and
    // `search` re-issuing its preview→edit hop is a no-op once in edit —
    // registering this render's closures is safe for the mount's lifetime.
    props.onToolbarControls?.({ setMode: selectMode, save, search })
    return () => { props.onToolbarControls?.(null) }
  }, [hostToolbar])

  const pagedSource = largeFile !== undefined && !showingPreview && (
    <LargeFileView
      scope={scope}
      path={path}
      size={largeFile.size}
      reason={largeFile.reason}
      visible={visible}
      revision={props.mtimeMs ?? 0}
    />
  )
  if (readOnly && !toggleable)
    return pagedSource

  const fontSurface = mode === 'preview'
    ? 'preview'
    : 'edit'
  const modeOptions = markdown
    ? [
        {
          value: 'preview',
          label: t('preview'),
        },
        {
          value: 'live',
          label: t('liveView'),
          title: t('liveViewHint'),
        },
        { value: 'edit', label: sourceLabel },
      ]
    : [
        {
          value: 'preview',
          label: t('preview'),
        },
        { value: 'edit', label: sourceLabel },
      ]

  return (
    <div
      className={css.editor}
      style={markdown
        ? {
            '--md-preview-font-size': `${previewFontPx}px`,
            '--md-edit-font-size': `${editFontPx}px`,
          } as CSSProperties
        : undefined}
    >
      {!hostToolbar && (
        <div className={css.editorHeader}>
          {markdown && editable && <MarkdownFontStepper store={props.store} surface={fontSurface} />}
          {toggleable && (
            <Tabs
              className={css.editorModeToggle}
              value={mode}
              ariaLabel={markdown
                ? `${t('preview')} / ${t('liveView')} / ${sourceLabel}`
                : `${t('preview')} / ${sourceLabel}`}
              options={modeOptions}
              onChange={(next) => { selectMode(next as ViewMode) }}
            />
          )}
          {dirty && <span className={css.dirtyDot} role="img" aria-label={t('unsaved')} title={t('unsaved')} />}
          {editable && (
            <IconButton
              size="sm"
              label={t('searchFind')}
              title={`${t('searchFind')} (Ctrl/Cmd+F)`}
              icon={<IconSearchOutlineRegular size={16} />}
              onClick={search}
            />
          )}
          {editable && (
            <IconButton
              size="sm"
              label={t('save')}
              title={`${t('save')} (Ctrl/Cmd+S)`}
              icon={<IconCheckOutlineRegular />}
              onClick={() => { save() }}
            />
          )}
          {saveLabel !== '' && <span className={clsx(css.editorStatus, saveState === 'failed' && css.editorStatusError)}>{saveLabel}</span>}
        </div>
      )}
      {editable && (
        <>
          {conflict && (
            <div className={css.editorBanner}>
              {t('saveConflict')}
              <ActionButton
                variant="link"
                size="sm"
                className={css.editorBannerAction}
                onClick={reloadAfterConflict}
              >
                {t('saveConflictReload')}
              </ActionButton>
            </div>
          )}
          <div className={clsx(css.editorCmWrap, showingPreview && css.editorCmHidden)}>
            {markdown && mode === 'live' && (
              <MdToc overlay items={liveTocItems} onSelect={jumpToLiveHeading} />
            )}
            <div
              className={css.editorCm}
              data-editor-mode={mode}
              ref={hostRef}
              onContextMenu={handleLiveContextMenu}
            />
          </div>
        </>
      )}
      {pagedSource}
      {jsonl && mode === 'preview' && (
        <LargeFileView
          scope={scope}
          path={path}
          size={size ?? content?.length ?? 0}
          visible={visible}
          revision={props.mtimeMs ?? 0}
        />
      )}
      {markdown && mode === 'preview' && (
        <div
          className={css.editorMd}
          ref={previewRef}
          onClickCapture={(event) => {
            const target = event.target
            if (!(target instanceof HTMLInputElement) || target.type !== 'checkbox')
              return
            if (target.closest('li.task-list-item') === null)
              return
            const index = Number(target.dataset.dshTaskIndex)
            if (!Number.isInteger(index) || index < 0)
              return
            event.preventDefault()
            event.stopPropagation()
            togglePreviewTask(index, target)
          }}
          onContextMenu={handlePreviewContextMenu}
          onScroll={(event) => {
            const el = event.currentTarget
            if (!restoringRef.current && el.scrollHeight > el.clientHeight) {
              previewScrollRef.current = el.scrollTop
              rememberPreviewScroll(scope, path, el.scrollTop)
            }
            if (!anchorThrottleRef.current) {
              anchorThrottleRef.current = true
              setTimeout(() => { anchorThrottleRef.current = false }, 120)
              const ratio = el.scrollHeight > el.clientHeight
                ? el.scrollTop / (el.scrollHeight - el.clientHeight)
                : 0
              // The first block below the viewport's top edge, chosen with
              // layout coordinates (caretRangeFromPoint needs an in-viewport
              // point and returns null when the panel is partially off-screen).
              // Its text is the anchor the editor syncs to on preview -> edit.
              let text: string | null = null
              const base = el.getBoundingClientRect()
              const blocks = el.querySelectorAll('h1, h2, h3, h4, h5, h6, p, li')
              for (const block of blocks) {
                if (block.getBoundingClientRect().top - base.top + el.scrollTop >= el.scrollTop - 2) {
                  const t = (block.textContent ?? '').replace(/[ \t\r\n]+/g, ' ').trim()
                  if (t.length >= 8)
                    text = t
                  break
                }
              }
              previewSyncRef.current = { text, ratio }
            }
            selectionPopup.hide()
          }}
        >
          {/* The fence copy-button labels must come from this plugin's own
              dictionary: the DSH MarkdownText/CodeBlock are cordis-free and
              fall back to hardcoded Chinese otherwise (same pattern as the
              chat's AssistantMarkdown). Render-time t() keeps them following
              the active locale on live switches. Plain markdown (no HTML)
              renders exactly as before — one MarkdownText pass for the whole
              document, or the mermaid lazy chunk (single markdown parse;
              cross-fence references/footnotes stay intact) when a mermaid
              fence exists. Documents containing HTML (block runs or inline
              tags) render through the split document renderer: markdown runs
              keep the MarkdownText/mermaid path while raw-HTML runs render
              as sanitized DOM (see markdown-html.tsx). */}
          {/* The outline button rides on top of the preview scroll container
              (sticky, zero-height — first child so it pins from the very
              top) once the document has enough headings. */}
          <MdToc />
          {/* The host delegate makes the preview's local markdown links
              clickable at all (without it the renderer degrades them to plain
              text) and routes them through this surface's own open path. */}
          <MarkdownDelegateProvider openFile={openSurfaceFile}>
            {previewBody}
          </MarkdownDelegateProvider>
        </div>
      )}
      {html && mode === 'preview' && (
        <>
          <SandboxStatusBar
            sandboxed={!htmlNoSandbox}
            local={localUnlock}
            dangerCopy={t('htmlNoSandboxWarning')}
            onUnlock={() => { setLocalUnlock(true) }}
            onRestore={() => { setLocalUnlock(false) }}
          />
          {/* Route-src on a normal web page; in the desktop shell with the
              sandbox ON the frame is a self-contained sandboxed blob (the
              shell rejects an opaque subframe's dsh-app requests — see
              HtmlPreviewFrame / html-preview-inline.ts). Never srcdoc: an
              unsandboxed srcdoc frame inherits the parent origin. The preview
              shows the SAVED file; the draft is only visible in edit mode. */}
          <HtmlPreviewFrame
            className={css.editorHtml}
            src={htmlUrl(scope, path)}
            title={path}
            sandboxed={!htmlNoSandbox}
          />
        </>
      )}
      {(selectionSettings.enabled || (markdown && !readOnly && editable && !showingPreview)) && selectionPopup.popup !== null && createPortal(
        selectionActionTarget !== undefined
          ? (
              <SelectionActionMenu
                workspaceId={selectionActionTarget.workspaceId}
                sessionId={selectionActionTarget.sessionId === ''
                  ? scope.sessionId
                  : selectionActionTarget.sessionId}
                resource={selectionActionTarget.resource}
                writable={!dirty && !readOnly && editable && selectionActionTarget.writable !== false}
                selection={selectionPopup.popup.selection}
                insert={selectionPopup.popup.insert.text}
                reference={selectionPopup.popup.insert}
                {...(selectionActionTarget.comment === undefined
                  ? {}
                  : { comment: selectionActionTarget.comment })}
                left={selectionPopup.popup.left}
                top={selectionPopup.popup.top}
                bottom={selectionPopup.popup.bottom}
                onInsert={selectionActionInsert}
                applyRewrite={selectionPopup.popup.insert.applyRewrite}
                restoreFocus={() => { viewRef.current?.focus() }}
                {...(markdown && !readOnly && editable && !showingPreview ? { onFormat: handleMarkdownFormat } : {})}
                autoFocus={showingPreview}
                onClose={() => { selectionPopup.hide() }}
                containerRef={selectionPopup.popupRef}
              />
            )
          : (
              <SelectionActionMenu
                sessionId={scope.sessionId}
                selection={selectionPopup.popup.selection}
                insert={selectionPopup.popup.insert.text}
                reference={selectionPopup.popup.insert}
                writable={false}
                left={selectionPopup.popup.left}
                top={selectionPopup.popup.top}
                bottom={selectionPopup.popup.bottom}
                onInsert={selectionActionInsert}
                applyRewrite={selectionPopup.popup.insert.applyRewrite}
                restoreFocus={() => { viewRef.current?.focus() }}
                {...(markdown && !readOnly && editable && !showingPreview ? { onFormat: handleMarkdownFormat } : {})}
                autoFocus={showingPreview}
                onClose={() => { selectionPopup.hide() }}
                containerRef={selectionPopup.popupRef}
              />
            ),
        document.body,
      )}
      {markdown && !readOnly && editable && !showingPreview && tableMenu !== null && createPortal(
        <MarkdownTableMenu
          menu={tableMenu}
          onInsertTable={(cols, totalRows, pos) => {
            const view = viewRef.current
            if (view === null) return
            insertMarkdownTable(view, cols, totalRows, pos)
          }}
          onTableAction={(action: MarkdownTableAction) => {
            const view = viewRef.current
            if (view === null) return
            applyMarkdownTableAction(view, action, {
              pos: tableMenu.pos,
              ...(tableMenu.rowIndex !== undefined ? { rowIndex: tableMenu.rowIndex } : {}),
              ...(tableMenu.colIndex !== undefined ? { colIndex: tableMenu.colIndex } : {}),
            })
            view.focus()
          }}
          onClose={() => { setTableMenu(null) }}
        />,
        document.body,
      )}
    </div>
  )
}
