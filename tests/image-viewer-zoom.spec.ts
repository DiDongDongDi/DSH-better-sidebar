// @vitest-environment jsdom
/**
 * Plain-wheel zoom on the host image file viewer (`image-viewer-zoom.ts`).
 *
 * The host viewer zooms only on pinch and hides its toolbar. A wheel over
 * `[data-image-preview]` is rewritten into the ctrl+wheel the host already
 * handles, at the same gentle factor as the markdown overlay. A PDF/spreadsheet
 * zoom frame has no `[data-image-preview]` and is not touched.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { hostImageWheelDelta, wheelZoomFactor } from '../src/client/image-preview.ts'
import { hostImageZoomFrame, registerHostImageZoom } from '../src/client/image-viewer-zoom.ts'

const STYLE_ID = 'dsh-better-sidebar-image-zoom'

let dispose: (() => void) | null = null

function frame(markup: string): HTMLElement {
  const node = document.createElement('section')
  node.setAttribute('data-document-zoom-frame', '')
  node.innerHTML = markup
  document.body.appendChild(node)
  return node
}

afterEach(() => {
  dispose?.()
  dispose = null
  document.body.innerHTML = ''
  document.getElementById(STYLE_ID)?.remove()
})

describe('hostImageZoomFrame', () => {
  it('matches an image preview and ignores other zoom frames and menus', () => {
    const image = frame(`
      <div data-document-zoom-scrollport>
        <div data-image-preview><img src="/a.png" alt="a"></div>
      </div>
    `)
    expect(hostImageZoomFrame(image.querySelector('img'))).toBe(image)

    const pdf = frame('<div data-document-zoom-scrollport><canvas></canvas></div>')
    expect(hostImageZoomFrame(pdf.querySelector('canvas'))).toBeNull()

    const menu = document.createElement('div')
    menu.setAttribute('role', 'menu')
    menu.appendChild(image.querySelector('img') as HTMLImageElement)
    document.body.appendChild(menu)
    expect(hostImageZoomFrame(menu.querySelector('img'))).toBeNull()
  })
})

describe('registerHostImageZoom', () => {
  it('forwards a plain wheel as a gentle ctrl-wheel and keeps the toolbar rule mounted', () => {
    dispose = registerHostImageZoom()
    const image = frame(`
      <div data-document-zoom-scrollport>
        <div data-image-preview><img src="/a.png" alt="a"></div>
      </div>
      <div data-document-zoom-controls></div>
    `)
    const scrollport = image.querySelector('[data-document-zoom-scrollport]') as HTMLElement
    const seen: WheelEvent[] = []
    scrollport.addEventListener('wheel', (event) => { seen.push(event) })

    const wheel = new WheelEvent('wheel', {
      bubbles: true, cancelable: true, deltaY: -100, clientX: 12, clientY: 24,
    })
    image.querySelector('img')?.dispatchEvent(wheel)
    expect(wheel.defaultPrevented, 'the pane behind the picture must not scroll').toBe(true)
    expect(seen, 'the original wheel must not also reach the host').toHaveLength(1)
    const forwarded = seen[0] as WheelEvent
    expect(forwarded.ctrlKey, 'the host handler only zooms while ctrl is set').toBe(true)
    expect(forwarded.deltaY).toBeCloseTo(hostImageWheelDelta(-100), 5)
    expect(Math.exp(-forwarded.deltaY * 0.01)).toBeCloseTo(wheelZoomFactor(-100), 5)
    expect(Math.exp(-hostImageWheelDelta(-10) * 0.01)).toBeCloseTo(wheelZoomFactor(-10), 5)

    const style = document.getElementById(STYLE_ID)
    expect(style?.textContent).toContain('data-image-preview')
    expect(style?.textContent).toContain('opacity: 1')
    dispose()
    dispose = null
    expect(document.getElementById(STYLE_ID), 'dispose removes the toolbar rule').toBeNull()
  })

  it('leaves a wheel on a non-image zoom frame alone', () => {
    dispose = registerHostImageZoom()
    const pdf = frame('<div data-document-zoom-scrollport><canvas></canvas></div>')
    const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100 })
    pdf.querySelector('canvas')?.dispatchEvent(wheel)
    expect(wheel.defaultPrevented).toBe(false)
  })
})
