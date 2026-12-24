/**
 * Right-click a picture and quote its markdown into the conversation.
 *
 * Plugin-drawn images (markdown preview, diff reading view, side chat, the
 * fullscreen preview) have no host context menu: the delegate never receives
 * `getTriggerProps`. This listener claims those pictures and opens the host
 * image menu when `contextMenus` is available, with one extra action that
 * appends the picture's markdown (`![alt](./a.png)`, `![[a.png]]`, …). Without
 * that service the same action is a one-item menu of our own.
 *
 * Host conversation pictures already open the image menu. Registering the
 * action on target `image` adds the quote there too; the payload is the
 * file path or remote URL the host captured, since that renderer does not
 * keep the original token.
 */
import type { Context } from '../shared/context-types.ts'
import { appendToDraft } from './sidechat/conversation-draft.ts'
import { fallbackImageMarkdown, formatImageMarkdown } from './image-markdown.ts'
import { IMAGE_PREVIEW_ATTR, IMAGE_SURFACE_SELECTOR } from './image-preview.ts'
import { markdownForImage } from './image-markdown-source.tsx'
import { t } from './locales/index.ts'
import css from './shell/shell.module.css'

const MENU_ATTR = 'data-dsh-image-markdown-menu'
const IGNORE_ATTR = 'data-dsh-image-preview-ignore'

/** The image-menu value this plugin reads. Extra `markdown` is our own. */
export interface ImageMenuValue {
  url: string
  sessionId?: string
  name?: string
  path?: string
  markdown?: string
}

interface ImageMenuAction {
  id: string
  label: string
  run: () => void
}

/** The host context-menu service, structurally, so this plugin need not inject it. */
export interface ImageContextMenus {
  register(contribution: {
    id: string
    target: 'image'
    order: number
    resolve: (target: ImageMenuValue) => readonly ImageMenuAction[]
  }): () => void
  open(target: { kind: 'image'; value: ImageMenuValue }, point: { x: number; y: number }): void
}

export interface ImageMarkdownMenuOptions {
  /** Append `markdown` to this session's composer. */
  quote: (sessionId: string, markdown: string) => void
  /** The sidebar's current session, when the image target has none. */
  sessionId: () => string | undefined
  /** Host image menu. Absent → the plugin draws a one-item menu. */
  menus?: ImageContextMenus
  doc?: Document
  win?: Window
}

/**
 * The markdown a host image-menu target can quote. A plugin-opened target
 * carries the authored token in `markdown`; everyone else is rebuilt from
 * the file path or the remote URL.
 */
export function markdownFromImageMenuTarget(target: ImageMenuValue): string | undefined {
  const authored = target.markdown?.trim()
  if (authored !== undefined && authored !== '') return authored
  const alt = target.name ?? ''
  const path = target.path?.trim()
  if (path !== undefined && path !== '') return formatImageMarkdown(alt, path)
  return fallbackImageMarkdown(alt, target.url)
}

/**
 * Install the right-click quote. The disposer removes the listener, the
 * host contribution, and any open fallback menu.
 */
export function registerImageMarkdownMenu(opts: ImageMarkdownMenuOptions): () => void {
  const doc = opts.doc ?? document
  const win = opts.win ?? window
  let closeMenu: (() => void) | null = null
  let unregister: (() => void) | undefined
  try {
    unregister = opts.menus?.register({
      id: 'better-sidebar.image-markdown',
      target: 'image',
      order: 40,
      resolve: (target) => {
        const markdown = markdownFromImageMenuTarget(target)
        if (markdown === undefined) return []
        return [{
          id: 'quote-markdown',
          label: t('quoteImageMarkdown'),
          run: () => {
            const sessionId = target.sessionId ?? opts.sessionId()
            if (sessionId === undefined || sessionId === '') return
            opts.quote(sessionId, markdown)
          },
        }]
      },
    })
  } catch (error) {
    // A duplicate registration must not drop the right-click listener.
    console.warn('[dsh-better-sidebar] image menu register failed:', error)
  }

  const onContextMenu = (event: MouseEvent): void => {
    if (event.defaultPrevented) return
    const image = imageOf(event.target)
    if (image === null || !claimed(image)) return
    const markdown = markdownForImage(image)
    if (markdown === undefined) return
    event.preventDefault()
    event.stopPropagation()
    const sessionId = opts.sessionId()
    const src = (image.currentSrc || image.getAttribute('src') || '').trim()
    const alt = image.getAttribute('alt') ?? ''
    if (opts.menus !== undefined && sessionId !== undefined && sessionId !== '') {
      try {
        closeMenu?.()
        opts.menus.open({
          kind: 'image',
          value: {
            url: src,
            sessionId,
            markdown,
            ...(alt !== '' ? { name: alt } : {}),
          },
        }, { x: event.clientX, y: event.clientY })
        return
      } catch (error) {
        console.warn('[dsh-better-sidebar] image menu open failed:', error)
      }
    }
    closeMenu?.()
    closeMenu = openFallbackMenu(doc, win, event.clientX, event.clientY, () => {
      closeMenu = null
      if (sessionId === undefined || sessionId === '') return
      opts.quote(sessionId, markdown)
    })
  }

  doc.addEventListener('contextmenu', onContextMenu, true)
  return () => {
    doc.removeEventListener('contextmenu', onContextMenu, true)
    unregister?.()
    closeMenu?.()
    closeMenu = null
  }
}

/**
 * Quote helper wired from the client apply: the current sidebar session's
 * composer receives the markdown as draft text.
 */
export function quoteImageMarkdown(ctx: Context, sessionId: string, markdown: string): void {
  appendToDraft(ctx, sessionId, markdown)
}

function imageOf(target: EventTarget | null): HTMLImageElement | null {
  if (target === null || typeof (target as Element).closest !== 'function') return null
  const image = (target as Element).closest('img')
  return image instanceof HTMLImageElement ? image : null
}

/** Plugin surfaces, plus the fullscreen preview of a picture we already claimed. */
function claimed(image: HTMLImageElement): boolean {
  if (image.hasAttribute(IGNORE_ATTR) || isDecorativeIcon(image)) return false
  if (image.closest(`[${IMAGE_PREVIEW_ATTR}]`) !== null) return true
  return image.closest(IMAGE_SURFACE_SELECTOR) !== null
}

/** Same rule as the click-to-enlarge claim: a tiny unlabelled icon is chrome. */
function isDecorativeIcon(image: HTMLImageElement): boolean {
  if (image.getAttribute('alt') !== '') return false
  const width = Number(image.getAttribute('width'))
  const height = Number(image.getAttribute('height'))
  return width > 0 && width <= 24 && height > 0 && height <= 24
}

function openFallbackMenu(
  doc: Document,
  win: Window,
  x: number,
  y: number,
  onSelect: () => void,
): () => void {
  const menu = doc.createElement('div')
  menu.className = css.imageMarkdownMenu ?? ''
  menu.setAttribute(MENU_ATTR, '')
  menu.setAttribute('role', 'menu')
  const item = doc.createElement('button')
  item.type = 'button'
  item.className = css.imageMarkdownMenuItem ?? ''
  item.setAttribute('role', 'menuitem')
  item.textContent = t('quoteImageMarkdown')
  menu.appendChild(item)
  menu.style.left = `${x}px`
  menu.style.top = `${y}px`
  doc.body.appendChild(menu)
  const rect = menu.getBoundingClientRect()
  const margin = 8
  const maxX = Math.max(margin, win.innerWidth - rect.width - margin)
  const maxY = Math.max(margin, win.innerHeight - rect.height - margin)
  menu.style.left = `${Math.min(Math.max(margin, x), maxX)}px`
  menu.style.top = `${Math.min(Math.max(margin, y), maxY)}px`

  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    doc.removeEventListener('pointerdown', onPointerDown, true)
    win.removeEventListener('keydown', onKey, true)
    win.removeEventListener('scroll', close, true)
    menu.remove()
  }
  const onPointerDown = (event: PointerEvent): void => {
    if (event.target instanceof Node && menu.contains(event.target)) return
    close()
  }
  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    close()
  }
  item.addEventListener('click', () => {
    close()
    onSelect()
  })
  doc.addEventListener('pointerdown', onPointerDown, true)
  win.addEventListener('keydown', onKey, true)
  win.addEventListener('scroll', close, true)
  return close
}
