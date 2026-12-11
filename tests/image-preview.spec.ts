// @vitest-environment jsdom
/**
 * Click-to-enlarge images in plugin-drawn Markdown (`image-preview.ts`).
 *
 * ============================ CONTRACT ============================
 * Local images (including Obsidian embeds) are plain `<img>` elements served by
 * `/sidebar/file?sessionId=…`; the host's `fileImages` lightbox cannot claim
 * them. So the plugin owns a fullscreen overlay instead:
 *
 * 1. The claim is a POSITIVE allowlist of plugin-owned container markers,
 *    walked UP from the clicked element only. An image-only button OUTSIDE
 *    those surfaces is the host chat lightbox: that click is taken so the
 *    zoomable overlay replaces the host dialog. Buttons inside a plugin
 *    surface stay with their owners.
 * 2. Only an unmodified left click is claimed; modified clicks fall through,
 *    and an already-`defaultPrevented` click is never stolen.
 * 3. One overlay at a time: `role="dialog"`, `aria-modal="true"`, the same
 *    `src`, a localized close control, Esc / backdrop / close-button dismiss,
 *    wheel + `+`/`-`/`0` zoom and drag-to-pan.
 * 4. The registration disposer removes the listener AND any open overlay
 *    (Cordis/HMR teardown), so a hidden tab leaves nothing behind.
 * ==================================================================
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  IMAGE_PREVIEW_ATTR,
  conversationImageTarget,
  imagePreviewTarget,
  isSvgImageSource,
  openImagePreview,
  registerImagePreview,
  wheelZoomFactor,
} from '../src/client/image-preview.ts'

/** A local image URL shaped exactly like the plugin media route. */
const SRC = 'http://localhost:3080/sidebar/file?sessionId=s1&path=images%2Fdiagram.png'

let disposers: (() => void)[] = []

/** A plugin-owned markdown surface with `markup` inside it. */
function surface(markup: string, attr = 'data-dsh-md-surface'): HTMLElement {
  const host = document.createElement('div')
  host.setAttribute(attr, '')
  host.innerHTML = markup
  document.body.appendChild(host)
  return host
}

function imageOf(host: HTMLElement): HTMLImageElement {
  const image = host.querySelector('img')
  expect(image, 'the fixture has an image').not.toBeNull()
  return image as HTMLImageElement
}

function clickImage(image: Element, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init })
  image.dispatchEvent(event)
  return event
}

function overlay(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>(`[${IMAGE_PREVIEW_ATTR}]`)
}

function register(): void {
  disposers.push(registerImagePreview())
}

afterEach(() => {
  for (const dispose of disposers) dispose()
  disposers = []
  document.body.innerHTML = ''
})

describe('imagePreviewTarget', () => {
  it('claims a local image inside a plugin markdown surface', () => {
    const host = surface(`<img src="${SRC}" alt="diagram">`)
    expect(imagePreviewTarget(imageOf(host))).toEqual({ src: SRC, alt: 'diagram' })
  })

  it('accepts the other plugin-owned markers (panel host, native tab, side chat, explicit opt-in)', () => {
    for (const attr of [
      'data-dsh-panel-host',
      'data-dsh-native-tab-host',
      'data-dsh-better-sidebar',
      'data-dsh-image-surface',
    ]) {
      const host = surface('<img src="/a.png" alt="a">', attr)
      expect(imagePreviewTarget(imageOf(host)), attr).not.toBeNull()
      host.remove()
    }
    const sidechat = document.createElement('div')
    sidechat.setAttribute('data-genui-surface', 'dsh-better-sidebar/sidechat')
    sidechat.innerHTML = '<img src="/a.png">'
    document.body.appendChild(sidechat)
    expect(imagePreviewTarget(imageOf(sidechat))).not.toBeNull()
  })

  it('never claims the host main conversation (no plugin marker)', () => {
    const host = document.createElement('div')
    host.innerHTML = `<img src="${SRC}" alt="diagram">`
    document.body.appendChild(host)
    expect(imagePreviewTarget(imageOf(host))).toBeNull()
  })

  it('leaves the host lightbox button and any dialog alone', () => {
    const host = surface(`<button aria-label="View full image"><img src="${SRC}"></button>`)
    expect(imagePreviewTarget(imageOf(host)), 'the host preview button owns its click').toBeNull()
    const dialog = surface(`<div role="dialog"><img src="${SRC}"></div>`)
    expect(imagePreviewTarget(imageOf(dialog)), 'a host lightbox image is not ours').toBeNull()
    const open = openImagePreview({ src: SRC, alt: '' })
    expect(imagePreviewTarget(overlay()?.querySelector('img') ?? null), 'our own overlay is inert').toBeNull()
    open()
  })

  it('skips decorative chrome, opt-outs and unsafe sources', () => {
    const icon = surface('<img src="/icon.png" alt="" width="14" height="14">')
    expect(imagePreviewTarget(imageOf(icon))).toBeNull()
    const optedOut = surface('<img src="/a.png" data-dsh-image-preview-ignore>')
    expect(imagePreviewTarget(imageOf(optedOut))).toBeNull()
    const unsafe = surface('<img src="javascript:alert(1)">')
    expect(imagePreviewTarget(imageOf(unsafe))).toBeNull()
    const emptyAlt = surface('<img src="/a.png" alt="">')
    expect(imagePreviewTarget(imageOf(emptyAlt)), 'a markdown image with no alt is still content').not.toBeNull()
  })
})

describe('conversationImageTarget', () => {
  it('claims an image-only button outside plugin surfaces (the host chat lightbox)', () => {
    const host = document.createElement('div')
    host.innerHTML = `<button type="button"><img src="${SRC}" alt="diagram"></button>`
    document.body.appendChild(host)
    expect(conversationImageTarget(imageOf(host))).toEqual({ src: SRC, alt: 'diagram' })
    expect(imagePreviewTarget(imageOf(host)), 'the plugin allowlist still ignores the host chat').toBeNull()
  })

  it('leaves plugin buttons, labelled buttons, icons and dialogs alone', () => {
    const plugin = surface(`<button type="button"><img src="${SRC}" alt="diagram"></button>`)
    expect(conversationImageTarget(imageOf(plugin)), 'a plugin button keeps its own click').toBeNull()

    const labeled = document.createElement('div')
    labeled.innerHTML = `<button type="button"><img src="${SRC}" alt="a">下载</button>`
    document.body.appendChild(labeled)
    expect(conversationImageTarget(imageOf(labeled))).toBeNull()

    const icon = document.createElement('div')
    icon.innerHTML = '<button type="button"><img src="/icon.png" alt="" width="14" height="14"></button>'
    document.body.appendChild(icon)
    expect(conversationImageTarget(imageOf(icon))).toBeNull()

    const menu = document.createElement('div')
    menu.innerHTML = `<button type="button" aria-haspopup="menu"><img src="${SRC}" alt="a"></button>`
    document.body.appendChild(menu)
    expect(conversationImageTarget(imageOf(menu))).toBeNull()

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.innerHTML = `<button type="button"><img src="${SRC}" alt="a"></button>`
    document.body.appendChild(dialog)
    expect(conversationImageTarget(imageOf(dialog))).toBeNull()
  })
})

describe('registerImagePreview', () => {
  it('opens a fullscreen dialog reusing the authored URL, and closes on Esc', () => {
    register()
    const host = surface(`<img src="${SRC}" alt="diagram">`)
    const event = clickImage(imageOf(host))
    expect(event.defaultPrevented, 'the image click is claimed').toBe(true)
    const dialog = overlay()
    expect(dialog, 'one overlay is mounted').not.toBeNull()
    expect(dialog?.getAttribute('role')).toBe('dialog')
    expect(dialog?.getAttribute('aria-modal')).toBe('true')
    expect(dialog?.querySelector('img')?.getAttribute('src')).toBe(SRC)
    expect(dialog?.querySelector('img')?.getAttribute('alt')).toBe('diagram')

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(overlay(), 'Esc dismisses it').toBeNull()
  })

  it('never double-opens: a second image replaces the first overlay', () => {
    register()
    const host = surface(`<img src="${SRC}" alt="one"><img src="/two.png" alt="two">`)
    const images = host.querySelectorAll('img')
    clickImage(images[0] as Element)
    expect(document.body.querySelectorAll(`[${IMAGE_PREVIEW_ATTR}]`)).toHaveLength(1)
    clickImage(images[1] as Element)
    expect(document.body.querySelectorAll(`[${IMAGE_PREVIEW_ATTR}]`)).toHaveLength(1)
    expect(overlay()?.querySelector('img')?.getAttribute('src')).toBe('/two.png')
  })

  it('closes on the backdrop and on the localized close control', () => {
    register()
    const host = surface(`<img src="${SRC}">`)
    clickImage(imageOf(host))
    const dialog = overlay() as HTMLElement
    const stage = dialog.querySelector('img')?.parentElement as HTMLElement
    dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(overlay(), 'a click on the empty backdrop closes').toBeNull()

    clickImage(imageOf(host))
    const close = [...(overlay()?.querySelectorAll('button') ?? [])]
      .find(button => button.textContent === '✕') as HTMLButtonElement | undefined
    expect(close, 'the toolbar carries a close control').toBeDefined()
    expect(close?.getAttribute('aria-label')).toBeTruthy()
    close?.click()
    expect(overlay(), 'the close control dismisses it').toBeNull()
    expect(stage, 'the old stage is gone').not.toBeNull()
  })

  it('bypasses modified clicks and clicks already claimed by another handler', () => {
    register()
    const host = surface(`<img src="${SRC}">`)
    const image = imageOf(host)
    expect(clickImage(image, { metaKey: true }).defaultPrevented).toBe(false)
    expect(clickImage(image, { ctrlKey: true }).defaultPrevented).toBe(false)
    expect(clickImage(image, { shiftKey: true }).defaultPrevented).toBe(false)
    expect(clickImage(image, { altKey: true }).defaultPrevented).toBe(false)
    expect(clickImage(image, { button: 1 }).defaultPrevented).toBe(false)
    expect(overlay(), 'no overlay from a bypassed click').toBeNull()

    // A listener that already ran (e.g. an earlier document-capture handler)
    // owns this click; `defaultPrevented` must be honoured at dispatch time.
    const claimed = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
    claimed.preventDefault()
    image.dispatchEvent(claimed)
    expect(claimed.defaultPrevented).toBe(true)
    expect(overlay(), 'a claimed click is not stolen').toBeNull()
  })

  it('replaces the host chat lightbox and ignores the click that ends a drag', () => {
    register()
    const host = document.createElement('div')
    host.innerHTML = `<button type="button"><img src="${SRC}" alt="diagram"></button>`
    document.body.appendChild(host)
    const image = imageOf(host)
    let bubbled = false
    host.addEventListener('click', () => { bubbled = true })

    image.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 0, clientY: 0 }))
    document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 40, clientY: 0, buttons: 1 }))
    const dragged = clickImage(image)
    expect(dragged.defaultPrevented, 'a drag is not a preview click').toBe(false)
    expect(bubbled, 'the host still sees a drag-click so it can suppress it').toBe(true)
    expect(overlay()).toBeNull()

    bubbled = false
    const event = clickImage(image)
    expect(event.defaultPrevented).toBe(true)
    expect(bubbled, 'a plain click never reaches the host lightbox').toBe(false)
    expect(overlay()?.querySelector('img')?.getAttribute('src')).toBe(SRC)
  })

  it('does not navigate when the image sits inside an anchor', () => {
    register()
    const host = surface(`<a href="${SRC}" target="_blank"><img src="${SRC}"></a>`)
    const event = clickImage(imageOf(host))
    expect(event.defaultPrevented).toBe(true)
    expect(overlay()).not.toBeNull()
  })

  it('tears down the listener and any open overlay on dispose', () => {
    const dispose = registerImagePreview()
    const host = surface(`<img src="${SRC}">`)
    clickImage(imageOf(host))
    expect(overlay()).not.toBeNull()
    dispose()
    expect(overlay(), 'the open overlay is removed').toBeNull()
    expect(clickImage(imageOf(host)).defaultPrevented, 'the listener is gone').toBe(false)
    expect(overlay()).toBeNull()
  })
})

describe('openImagePreview', () => {
  it('zooms with the toolbar, keyboard and wheel, and resets', () => {
    const open = openImagePreview({ src: SRC, alt: '' })
    const dialog = overlay() as HTMLElement
    const image = dialog.querySelector('img') as HTMLImageElement
    const buttons = [...dialog.querySelectorAll('button')]
    expect(buttons).toHaveLength(4)
    expect(image.style.transform).toBe('')

    buttons[1]?.click()
    expect(image.style.transform).toContain('scale(1.2)')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '-', bubbles: true }))
    expect(image.style.transform).toContain('scale(1)')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true }))
    expect(image.style.transform).toContain('scale(1)')

    const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100 })
    dialog.dispatchEvent(wheel)
    expect(wheel.defaultPrevented, 'the page must not scroll behind the modal').toBe(true)
    expect(image.style.transform).toContain('scale(1.1)')
    buttons[2]?.click()
    expect(image.style.transform).toContain('scale(1)')

    // A trackpad tick is a few pixels, not a full notch. It must move the
    // scale by a fraction of 10%, not by another 1.1.
    const small = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -10 })
    dialog.dispatchEvent(small)
    const smallScale = Number(/scale\(([^)]+)\)/u.exec(image.style.transform)?.[1])
    expect(smallScale).toBeCloseTo(wheelZoomFactor(-10), 5)
    expect(smallScale).toBeGreaterThan(1)
    expect(smallScale).toBeLessThan(1.02)
    buttons[2]?.click()
    expect(image.style.transform).toContain('scale(1)')
    open()
  })

  it('pans while dragging and shows a failure note when the image cannot load', () => {
    const open = openImagePreview({ src: SRC, alt: '' })
    const dialog = overlay() as HTMLElement
    const image = dialog.querySelector('img') as HTMLImageElement
    const stage = image.parentElement as HTMLElement
    stage.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 10, clientY: 10, button: 0 }))
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 40, clientY: 25 }))
    expect(image.style.transform).toContain('translate(30px, 15px)')
    window.dispatchEvent(new MouseEvent('mouseup'))
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 80, clientY: 80 }))
    expect(image.style.transform, 'drag ends on mouseup').toContain('translate(30px, 15px)')

    const error = dialog.querySelector<HTMLElement>('[data-dsh-image-preview-error]') ?? undefined
    expect(error?.hidden, 'no failure note before an error').toBe(true)
    image.dispatchEvent(new Event('error'))
    expect(error?.hidden, 'a broken image reports itself').toBe(false)
    open()
  })

  it('adds an edit jump when the resolver names one, and closes after it runs', async () => {
    const run = vi.fn()
    openImagePreview({ src: SRC, alt: 'diagram' }, {
      drawioEdit: async () => ({ label: 'Edit in Drawio', run }),
    })
    await Promise.resolve()
    const dialog = overlay() as HTMLElement
    const edit = dialog.querySelector<HTMLButtonElement>('[data-dsh-drawio-edit]')
    expect(edit?.textContent).toBe('Edit in Drawio')
    expect(edit?.getAttribute('aria-label')).toBe('Edit in Drawio')
    edit?.click()
    expect(run).toHaveBeenCalledOnce()
    expect(overlay(), 'the preview closes so the board is visible').toBeNull()
  })

  it('stays a preview when the resolver declines or fails', async () => {
    const declined = openImagePreview({ src: SRC, alt: '' }, { drawioEdit: async () => null })
    await Promise.resolve()
    expect(document.body.querySelector('[data-dsh-drawio-edit]')).toBeNull()
    declined()
    const broken = openImagePreview({ src: SRC, alt: '' }, {
      drawioEdit: async () => { throw new Error('probe failed') },
    })
    await Promise.resolve()
    expect(document.body.querySelector('[data-dsh-drawio-edit]')).toBeNull()
    broken()
  })

  it('detects SVG sources and marks the preview image for a white backdrop', () => {
    expect(isSvgImageSource('https://example.com/chart.svg')).toBe(true)
    expect(isSvgImageSource('https://example.com/chart.SVG?v=1')).toBe(true)
    expect(isSvgImageSource('http://localhost:3080/sidebar/file?sessionId=s1&path=images%2Fdiagram.drawio.svg')).toBe(true)
    expect(isSvgImageSource('data:image/svg+xml;utf8,<svg/>')).toBe(true)
    expect(isSvgImageSource(SRC)).toBe(false)
    expect(isSvgImageSource('')).toBe(false)

    const closeSvg = openImagePreview({
      src: 'http://localhost:3080/sidebar/file?sessionId=s1&path=images%2Fdiagram.drawio.svg',
      alt: 'diagram',
    })
    const svgImg = overlay()?.querySelector('img')
    expect(svgImg?.hasAttribute('data-dsh-image-preview-svg')).toBe(true)
    closeSvg()

    const closePng = openImagePreview({ src: SRC, alt: 'diagram' })
    const pngImg = overlay()?.querySelector('img')
    expect(pngImg?.hasAttribute('data-dsh-image-preview-svg')).toBe(false)
    closePng()
  })
})
