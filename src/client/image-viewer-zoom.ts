/**
 * Wheel zoom for the host's image file viewer.
 *
 * Opening a png/jpg in the sidebar is DSH's own document preview. That viewer
 * only zooms on a pinch (`ctrl` + wheel) and keeps its +/- toolbar hidden
 * until the pointer sits in the bottom strip, so a normal scroll does
 * nothing. This listener turns a plain wheel over that image into the same
 * gentle scale the markdown overlay uses, and forces the host toolbar to stay
 * visible. PDF and spreadsheet viewers share the zoom frame but do not carry
 * `[data-image-preview]`, so they are left alone.
 */
import { hostImageWheelDelta, wheelPixels } from './image-preview.ts'

const FRAME_ATTR = 'data-document-zoom-frame'
const SCROLLPORT_ATTR = 'data-document-zoom-scrollport'
const IMAGE_ATTR = 'data-image-preview'
const CONTROLS_ATTR = 'data-document-zoom-controls'
const STYLE_ID = 'dsh-better-sidebar-image-zoom'

/**
 * The host image zoom frame under a wheel target, or null when the event is
 * not over an image preview (a PDF page, the page behind the sidebar, a menu).
 * @param target - `WheelEvent.target`.
 */
export function hostImageZoomFrame(target: EventTarget | null): HTMLElement | null {
  if (target === null || typeof (target as Element).closest !== 'function') return null
  const element = target as Element
  if (element.closest('[role="menu"]') !== null) return null
  const frame = element.closest(`[${FRAME_ATTR}]`)
  if (frame === null || frame.querySelector(`[${IMAGE_ATTR}]`) === null) return null
  return frame as HTMLElement
}

/**
 * Install the wheel bridge and the always-visible toolbar rule.
 * @returns The disposer (listener + style tag).
 */
export function registerHostImageZoom(opts: { doc?: Document } = {}): () => void {
  const doc = opts.doc ?? document
  const style = doc.createElement('style')
  style.id = STYLE_ID
  // The host toolbar fades out (`opacity: 0; pointer-events: none`) until the
  // pointer reaches a 72px strip. Image viewing should show +/- without that hunt.
  style.textContent = `
[${FRAME_ATTR}]:has([${IMAGE_ATTR}]) [${CONTROLS_ATTR}] {
  opacity: 1 !important;
  pointer-events: auto !important;
  transform: translate(-50%, 0) scale(1) !important;
}
`
  doc.head.appendChild(style)

  // Set while the synthetic ctrl+wheel is in flight, so this listener does
  // not swallow the event it just forwarded to the host handler.
  let forwarding = false
  const onWheel = (event: WheelEvent): void => {
    if (forwarding || event.deltaY === 0) return
    const frame = hostImageZoomFrame(event.target)
    if (frame === null) return
    const scrollport = frame.querySelector<HTMLElement>(`[${SCROLLPORT_ATTR}]`)
    if (scrollport === null) return
    event.preventDefault()
    event.stopPropagation()
    const pageSize = scrollport.clientHeight || frame.clientHeight || 800
    const pixels = wheelPixels(event.deltaY, event.deltaMode, pageSize)
    forwarding = true
    try {
      scrollport.dispatchEvent(new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        deltaY: hostImageWheelDelta(pixels),
        deltaMode: 0,
        clientX: event.clientX,
        clientY: event.clientY,
        ctrlKey: true,
      }))
    } finally {
      forwarding = false
    }
  }
  doc.addEventListener('wheel', onWheel, { capture: true, passive: false })
  return () => {
    doc.removeEventListener('wheel', onWheel, { capture: true })
    style.remove()
  }
}
