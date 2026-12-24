/**
 * Click-to-enlarge images in plugin-drawn Markdown surfaces.
 *
 * Why this is a plugin overlay and NOT the host's `ImageLightbox`: the host
 * renderer only wraps an image in its preview button when a surrounding
 * `MarkdownDelegateProvider` supplies `fileImages`, and that branch goes
 * through `parseFileLink`, which refuses a destination containing `?`. Every
 * local image this plugin draws — including the Obsidian embeds from
 * `markdown-obsidian.ts` — is served by `/sidebar/file?sessionId=…`, so those
 * images are plain `<img>` elements with no preview control at all. Enabling
 * `fileImages` on the document surfaces would also impose the chat's 640x360
 * thumbnail cap on the file preview (see
 * docs/plans/2026-10-23-desktop-markdown-media-base.md).
 *
 * The listener is document-level CAPTURE, like `link-intercept.ts`, but the
 * claim is a POSITIVE allowlist of plugin-owned container markers: it only ever
 * walks UP from the clicked element (`closest`), never queries the document.
 * Plugin-owned buttons (deliverable thumbnails, attachment chips) keep their
 * clicks. A host chat preview button — an image-only `<button>` outside those
 * surfaces — is claimed instead: the host `ImageLightbox` cannot zoom, so the
 * click is stopped before React opens it and this overlay opens in its place.
 * The overlay is plain DOM (not a second React root): it has its own complete
 * listener set and a single idempotent disposer, which is what Cordis/HMR
 * teardown needs.
 */
import { IMAGE_MARKDOWN_ATTR, markdownForImage } from './image-markdown-source.tsx'
import { isPlainLeftClick } from './shell/link-intercept.ts'
import { t } from './locales/index.ts'
import css from './shell/shell.module.css'
import { getViewportInset } from './shell/viewport-inset.ts'

/** Marker on the fullscreen overlay — also its own opt-out boundary. */
export const IMAGE_PREVIEW_ATTR = 'data-dsh-image-preview'

/**
 * Containers this plugin owns. `data-dsh-md-surface` is the four markdown
 * surfaces (editor preview, side-chat transcript, changes reading pane, task
 * description); the panel/native-tab/root markers cover non-markdown plugin
 * chrome (attachments, deliverable thumbnails, draft previews, commit
 * messages). Native tab bodies render in host-owned slots but still carry
 * `data-dsh-native-tab-host`. `data-dsh-image-surface` is the explicit opt-in
 * for a surface with none of the above.
 */
export const IMAGE_SURFACE_SELECTOR = [
  '[data-dsh-md-surface]',
  '[data-genui-surface="dsh-better-sidebar/sidechat"]',
  '[data-dsh-panel-host]',
  '[data-dsh-native-tab-host]',
  '[data-dsh-better-sidebar]',
  '[data-dsh-image-surface]',
].join(',')

/** Explicit opt-out for a plugin `<img>` that is chrome, not content. */
const IGNORE_ATTR = 'data-dsh-image-preview-ignore'

const MIN_SCALE = 0.2
const MAX_SCALE = 8
const ZOOM_STEP = 1.2
/** One mouse notch (about 100px, or one `DOM_DELTA_LINE`) multiplies by this. */
const WHEEL_STEP = 1.1
const WHEEL_PIXELS_PER_STEP = 100
/** Cap one event so a single spiked delta cannot jump the scale. */
const WHEEL_PIXEL_CLAMP = 180
/**
 * Exponent inside the host image viewer's wheel handler
 * (`zoom * exp(-delta * 0.01)` in `ZoomViewport`). A forwarded wheel uses it
 * so the host applies the same factor as {@link wheelZoomFactor}.
 */
const HOST_ZOOM_EXPONENT = 0.01

/**
 * Convert a wheel delta into pixels. Pixel mode is already pixels; one line
 * is one notch; a page is the viewport height.
 * @param deltaY - `WheelEvent.deltaY` (negative zooms in).
 * @param deltaMode - `WheelEvent.deltaMode` (`0` pixel, `1` line, `2` page).
 * @param pageSize - viewport height used for page-mode deltas.
 */
export function wheelPixels(deltaY: number, deltaMode = 0, pageSize = 800): number {
  if (deltaMode === 1) return deltaY * WHEEL_PIXELS_PER_STEP
  if (deltaMode === 2) return deltaY * (pageSize > 0 ? pageSize : 800)
  return deltaY
}

/**
 * Scale factor for one wheel event. A notch of about 100px is {@link WHEEL_STEP};
 * a trackpad tick of a few pixels is a fraction of that, so a small flick no
 * longer multiplies by a full step on every event.
 * @param deltaY - `WheelEvent.deltaY`.
 * @param deltaMode - `WheelEvent.deltaMode`.
 * @param pageSize - viewport height used for page-mode deltas.
 */
export function wheelZoomFactor(deltaY: number, deltaMode = 0, pageSize = 800): number {
  const pixels = Math.max(-WHEEL_PIXEL_CLAMP, Math.min(WHEEL_PIXEL_CLAMP, wheelPixels(deltaY, deltaMode, pageSize)))
  if (pixels === 0) return 1
  return Math.pow(WHEEL_STEP, -pixels / WHEEL_PIXELS_PER_STEP)
}

/**
 * `deltaY` to hand the host image viewer so its `exp(-delta * 0.01)` zoom
 * matches {@link wheelZoomFactor} for the same pixel distance.
 * @param pixels - signed pixel delta from {@link wheelPixels} (negative zooms in).
 */
export function hostImageWheelDelta(pixels: number): number {
  const clamped = Math.max(-WHEEL_PIXEL_CLAMP, Math.min(WHEEL_PIXEL_CLAMP, pixels))
  return clamped * Math.log(WHEEL_STEP) / WHEEL_PIXELS_PER_STEP / HOST_ZOOM_EXPONENT
}

/** What one click wants to show: the URL the previewed `<img>` already loaded. */
export interface ImagePreviewTarget {
  src: string
  alt: string
  /**
   * The picture's markdown, when it could be recovered. Stamped on the overlay
   * image so a right-click there can quote it after the source element is no
   * longer an ancestor.
   */
  markdown?: string
}

/**
 * The pure claim decision: the image a plain left click may enlarge, or null
 * to leave the click to its original owner. Extracted so the boundary is
 * unit-testable without mounting a plugin view.
 * @param target - The click's `event.target`.
 * @returns The authored/loaded image source, or null.
 */
export function imagePreviewTarget(target: EventTarget | null): ImagePreviewTarget | null {
  if (target === null || typeof (target as Element).closest !== 'function') return null
  const element = target as Element
  if (element.closest(`[role="dialog"], [${IMAGE_PREVIEW_ATTR}]`) !== null) return null
  const image = element.closest('img')
  if (image === null) return null
  // The host's `MarkdownImage` wraps remote images in its OWN lightbox button,
  // and plugin controls (deliverable thumbnail, attachment chip) own their
  // clicks. Never take a click that already has a button behind it.
  if (image.closest('button') !== null) return null
  if (image.closest(IMAGE_SURFACE_SELECTOR) === null) return null
  if (image.hasAttribute(IGNORE_ATTR) || isDecorativeIcon(image)) return null
  const src = (image.currentSrc || image.getAttribute('src') || '').trim()
  if (src === '' || /^(?:javascript|vbscript|data:text\/html):/i.test(src)) return null
  return { src, alt: image.getAttribute('alt') ?? '' }
}

/**
 * The host chat lightbox opener: an image-only button that is NOT inside a
 * plugin surface. The host `ImageLightbox` has no zoom, so a plain click on
 * this button is replaced by {@link openImagePreview}. Buttons inside plugin
 * surfaces stay with their owners (thumbnails, chips).
 * @param target - The click's `event.target`.
 * @returns The image the host would have previewed, or null.
 */
export function conversationImageTarget(target: EventTarget | null): ImagePreviewTarget | null {
  if (target === null || typeof (target as Element).closest !== 'function') return null
  const element = target as Element
  if (element.closest(`[role="dialog"], [${IMAGE_PREVIEW_ATTR}]`) !== null) return null
  const button = element.closest('button')
  if (button === null || button.closest(IMAGE_SURFACE_SELECTOR) !== null) return null
  if (button.hasAttribute('aria-haspopup')) return null
  const image = button.querySelector('img')
  if (image === null || isDecorativeIcon(image)) return null
  if (!buttonIsImageOnly(button)) return null
  const src = (image.currentSrc || image.getAttribute('src') || '').trim()
  if (src === '' || /^(?:javascript|vbscript|data:text\/html):/i.test(src)) return null
  return { src, alt: image.getAttribute('alt') ?? '' }
}

/** A lightbox opener contains the picture and no other label. Text next to
 *  the image (a chip, a retry control) means the button has its own action. */
function buttonIsImageOnly(button: Element): boolean {
  const clone = button.cloneNode(true) as Element
  for (const image of clone.querySelectorAll('img')) image.remove()
  return (clone.textContent ?? '').trim() === ''
}

/** Small explicitly-sized, unlabelled `<img>` is UI chrome (e.g. a 14px file
 *  icon), not a picture the reader wants fullscreen. Markdown `![](x.png)`
 *  has an empty alt too, but carries no width/height and stays claimable. */
function isDecorativeIcon(image: HTMLImageElement): boolean {
  if (image.getAttribute('alt') !== '') return false
  const width = Number(image.getAttribute('width'))
  const height = Number(image.getAttribute('height'))
  return width > 0 && width <= 24 && height > 0 && height <= 24
}

/** An edit jump the preview can offer beside zoom, once it has been resolved. */
export interface ImageEditAction {
  label: string
  run: () => void
}

/** @deprecated Kept for the existing draw.io integration and tests. */
export type DrawioEditAction = ImageEditAction

export interface ImagePreviewOptions {
  /** Document the overlay belongs to (injectable for specs). */
  doc?: Document
  /** Window its native listeners ride (injectable for specs). */
  win?: Window
  /** Called once when the overlay closes itself (Esc / backdrop / close). */
  onClose?: () => void
  /**
   * When this image is a drawio render, the action that opens it in the
   * drawio board. Null (or a rejection) leaves the overlay as a preview.
   * Resolved after the overlay is up, so the probe never delays the picture.
   */
  drawioEdit?: (target: ImagePreviewTarget) => Promise<DrawioEditAction | null>
  /**
   * When this image is an Excalidraw export, the action that opens its source
   * scene in the Excalidraw canvas.
   */
  excalidrawEdit?: (target: ImagePreviewTarget) => Promise<ImageEditAction | null>
}

/** Whether an image URL points to an SVG (direct path, query `path=`, or data URI). */
export function isSvgImageSource(src: string): boolean {
  const trimmed = src.trim()
  if (trimmed === '') return false
  if (/^data:image\/svg\+xml\b/i.test(trimmed)) return true
  try {
    const url = new URL(trimmed, 'http://local.invalid')
    const endsWithSvg = (value: string): boolean => {
      try {
        return /\.svg$/i.test(decodeURIComponent(value))
      } catch {
        return /\.svg$/i.test(value)
      }
    }
    if (endsWithSvg(url.pathname)) return true
    for (const value of url.searchParams.values()) {
      if (endsWithSvg(value)) return true
    }
  } catch {
    return /\.svg(?:$|[?#])/i.test(trimmed)
  }
  return false
}

/**
 * Mount one fullscreen image preview on `document.body`. The image is re-used
 * from its authored URL (no request of our own), framed to fit the viewport,
 * then zoomable by wheel / toolbar / `+` `-` `0`, pannable by drag, and
 * dismissible with Esc, the close button, or a click on the empty backdrop.
 * @returns An idempotent close/dispose function.
 */
export function openImagePreview(target: ImagePreviewTarget, opts: ImagePreviewOptions = {}): () => void {
  const doc = opts.doc ?? document
  const win = opts.win ?? window
  // Focus the close control so Esc and Tab have a real dialog to leave; the
  // previously focused node (composer, editor) is restored on close.
  const previousFocus = doc.activeElement as HTMLElement | null
  // CSS-module lookups are `string | undefined` under noUncheckedIndexedAccess;
  // a plain-DOM `className` (unlike JSX) needs a definite string.
  const overlay = doc.createElement('div')
  overlay.className = css.imagePreviewOverlay ?? ''
  overlay.setAttribute(IMAGE_PREVIEW_ATTR, '')
  overlay.setAttribute('role', 'dialog')
  overlay.setAttribute('aria-modal', 'true')
  overlay.setAttribute('aria-label', 'Image preview')

  const toolbar = doc.createElement('div')
  toolbar.className = css.imagePreviewToolbar ?? ''
  // Clear the desktop shell's native window-control band (#805): the same
  // inset the mermaid modal's toolbar uses, read imperatively here.
  toolbar.style.top = `${16 + getViewportInset()}px`
  overlay.appendChild(toolbar)

  const stage = doc.createElement('div')
  stage.className = css.imagePreviewStage ?? ''
  overlay.appendChild(stage)

  const image = doc.createElement('img')
  const svgImage = isSvgImageSource(target.src)
  image.className = svgImage
    ? `${css.imagePreviewImage ?? ''} ${css.imagePreviewImageSvg ?? ''}`.trim()
    : (css.imagePreviewImage ?? '')
  if (svgImage) image.setAttribute('data-dsh-image-preview-svg', '')
  image.alt = target.alt
  image.draggable = false
  image.src = target.src
  if (target.markdown !== undefined && target.markdown !== '') {
    image.setAttribute(IMAGE_MARKDOWN_ATTR, target.markdown)
  }
  stage.appendChild(image)

  const hint = doc.createElement('div')
  hint.className = css.imagePreviewHint ?? ''
  hint.textContent = t('mermaidZoomHint')
  overlay.appendChild(hint)

  const error = doc.createElement('div')
  error.className = css.imagePreviewError ?? ''
  error.setAttribute('data-dsh-image-preview-error', '')
  error.textContent = 'Image preview unavailable'
  error.hidden = true
  overlay.appendChild(error)
  const onImageError = (): void => { error.hidden = false }
  image.addEventListener('error', onImageError)

  let scale = 1
  let tx = 0
  let ty = 0
  const applyTransform = (): void => {
    image.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`
  }
  /** Zoom about a viewport-relative point (the pointer or the stage center). */
  const zoom = (factor: number, centerX?: number, centerY?: number): void => {
    const box = stage.getBoundingClientRect()
    const cx = centerX ?? box.width / 2
    const cy = centerY ?? box.height / 2
    const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale * factor))
    const ratio = next / scale
    const sx = box.width / 2
    const sy = box.height / 2
    tx = cx - sx - (cx - sx - tx) * ratio
    ty = cy - sy - (cy - sy - ty) * ratio
    scale = next
    applyTransform()
  }
  const reset = (): void => {
    scale = 1
    tx = 0
    ty = 0
    applyTransform()
  }

  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    win.removeEventListener('keydown', onKey)
    win.removeEventListener('mousemove', onMouseMove)
    win.removeEventListener('mouseup', onMouseUp)
    overlay.removeEventListener('wheel', onWheel)
    stage.removeEventListener('mousedown', onMouseDown)
    stage.removeEventListener('dragstart', onDragStart)
    overlay.removeEventListener('click', onOverlayClick)
    image.removeEventListener('error', onImageError)
    overlay.remove()
    previousFocus?.focus?.()
    opts.onClose?.()
  }

  const addButton = (label: string, glyph: string, action: () => void): void => {
    const button = doc.createElement('button')
    button.type = 'button'
    button.className = css.imagePreviewButton ?? ''
    button.title = label
    button.setAttribute('aria-label', label)
    button.textContent = glyph
    button.addEventListener('click', (event) => { event.stopPropagation(); action() })
    toolbar.appendChild(button)
  }
  addButton(t('mermaidZoomOut'), '−', () => { zoom(1 / ZOOM_STEP) })
  addButton(t('mermaidZoomIn'), '+', () => { zoom(ZOOM_STEP) })
  addButton(t('mermaidZoomReset'), '⟳', reset)
  addButton(t('close'), '✕', close)

  const addEditAction = (
    resolveEdit: (target: ImagePreviewTarget) => Promise<ImageEditAction | null>,
    dataAttribute: string,
  ): void => {
    void resolveEdit(target).then((action) => {
      if (closed || action === null) return
      const button = doc.createElement('button')
      button.type = 'button'
      button.className = `${css.imagePreviewButton ?? ''} ${css.imagePreviewEdit ?? ''}`.trim()
      button.title = action.label
      button.setAttribute('aria-label', action.label)
      button.setAttribute(dataAttribute, '')
      button.textContent = action.label
      button.addEventListener('click', (event) => {
        event.stopPropagation()
        try {
          action.run()
        } finally {
          close()
        }
      })
      toolbar.insertBefore(button, toolbar.firstChild)
    }).catch(() => {
      // A failed probe leaves the preview as a preview.
    })
  }
  if (opts.drawioEdit !== undefined) addEditAction(opts.drawioEdit, 'data-dsh-drawio-edit')
  if (opts.excalidrawEdit !== undefined) addEditAction(opts.excalidrawEdit, 'data-dsh-excalidraw-edit')

  let drag: { startX: number; startY: number } | null = null
  const onMouseDown = (event: MouseEvent): void => {
    if (event.button !== 0) return
    event.preventDefault()
    drag = { startX: event.clientX - tx, startY: event.clientY - ty }
  }
  const onMouseMove = (event: MouseEvent): void => {
    if (drag === null) return
    tx = event.clientX - drag.startX
    ty = event.clientY - drag.startY
    applyTransform()
  }
  const onMouseUp = (): void => { drag = null }
  const onWheel = (event: WheelEvent): void => {
    // A React synthetic wheel listener is passive; a native one is required
    // so the page behind the modal does not scroll while zooming. The factor
    // follows the delta, so a trackpad tick is a small step and a mouse notch
    // is one {@link WHEEL_STEP}.
    event.preventDefault()
    if (event.deltaY === 0) return
    const box = stage.getBoundingClientRect()
    const factor = wheelZoomFactor(event.deltaY, event.deltaMode, box.height)
    zoom(factor, event.clientX - box.left, event.clientY - box.top)
  }
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') { close(); return }
    if (event.key === '+' || event.key === '=') zoom(ZOOM_STEP)
    else if (event.key === '-') zoom(1 / ZOOM_STEP)
    else if (event.key === '0') reset()
  }
  const onOverlayClick = (event: MouseEvent): void => {
    if (event.target === overlay || event.target === stage) close()
  }
  const onDragStart = (event: Event): void => { event.preventDefault() }

  doc.body.appendChild(overlay)
  const focusTarget = toolbar.lastElementChild as HTMLElement | null
  focusTarget?.focus?.()
  win.addEventListener('keydown', onKey)
  win.addEventListener('mousemove', onMouseMove)
  win.addEventListener('mouseup', onMouseUp)
  overlay.addEventListener('wheel', onWheel, { passive: false })
  stage.addEventListener('mousedown', onMouseDown)
  stage.addEventListener('dragstart', onDragStart)
  overlay.addEventListener('click', onOverlayClick)

  return close
}

/**
 * Install the click capture that turns a plugin-drawn `<img>` into the
 * fullscreen preview. Returns the disposer (Cordis/HMR-safe): both the
 * listener AND any open overlay are torn down.
 */
export function registerImagePreview(opts: ImagePreviewOptions = {}): () => void {
  const doc = opts.doc ?? document
  let currentClose: (() => void) | null = null
  // A file-drag on a host chat image ends in a click. The host suppresses that
  // click on the image itself, which runs AFTER this capture listener, so the
  // gesture is tracked here and a drag is left for the host.
  let gesture: { dragged: boolean } | null = null
  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return
    gesture = { dragged: false }
    const originX = event.clientX
    const originY = event.clientY
    const onMove = (move: PointerEvent): void => {
      if (gesture === null || (move.buttons & 1) === 0) return
      if (Math.hypot(move.clientX - originX, move.clientY - originY) > 6) gesture.dragged = true
    }
    const onUp = (): void => {
      doc.removeEventListener('pointermove', onMove, true)
      doc.removeEventListener('pointerup', onUp, true)
    }
    doc.addEventListener('pointermove', onMove, true)
    doc.addEventListener('pointerup', onUp, true)
  }
  const onDragStart = (): void => {
    if (gesture !== null) gesture.dragged = true
  }
  const onClick = (event: MouseEvent): void => {
    if (!isPlainLeftClick(event) || event.defaultPrevented) return
    const pluginTarget = imagePreviewTarget(event.target)
    const hostTarget = pluginTarget === null ? conversationImageTarget(event.target) : null
    const dragged = gesture?.dragged === true
    if (gesture !== null) gesture.dragged = false
    if (hostTarget !== null && dragged) return
    const target = pluginTarget ?? hostTarget
    if (target === null) return
    // The image may sit inside an `<a href>` (a saved sidechat image opens a
    // new tab today); preventDefault keeps that navigation from doubling the
    // preview. A host chat button is also stopped here, before React's
    // delegated click opens the unzoomable lightbox. Every other click falls
    // through untouched.
    event.preventDefault()
    if (hostTarget !== null) event.stopPropagation()
    const sourceImage = event.target instanceof Element ? event.target.closest('img') : null
    const markdown = sourceImage instanceof HTMLImageElement ? markdownForImage(sourceImage) : undefined
    currentClose?.()
    currentClose = openImagePreview({
      ...target,
      ...(markdown !== undefined ? { markdown } : {}),
    }, {
      ...opts,
      onClose: () => { currentClose = null; opts.onClose?.() },
    })
  }
  doc.addEventListener('pointerdown', onPointerDown, true)
  doc.addEventListener('dragstart', onDragStart, true)
  doc.addEventListener('click', onClick, true)
  return () => {
    doc.removeEventListener('pointerdown', onPointerDown, true)
    doc.removeEventListener('dragstart', onDragStart, true)
    doc.removeEventListener('click', onClick, true)
    currentClose?.()
    currentClose = null
  }
}
