/**
 * Remember the original markdown behind a rendered surface so a later
 * right-click can quote the image token the author wrote.
 *
 * The map is a WeakMap: the binding dies with the element, and a nearer
 * element wins over an ancestor (one side-chat row inside a larger pane).
 */
import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react'
import { fallbackImageMarkdown, fileKeyOf, matchAuthoredImageMarkdown } from './image-markdown.ts'

/** Stamped on an overlay `<img>` whose source element is no longer an ancestor. */
export const IMAGE_MARKDOWN_ATTR = 'data-dsh-image-markdown'

const sources = new WeakMap<HTMLElement, string>()

/** Bind `text` (original markdown, wiki embeds intact) to `element`. */
export function bindImageMarkdownSource(element: HTMLElement, text: string): void {
  sources.set(element, text)
}

/** Drop a binding. Safe when `element` was never bound. */
export function unbindImageMarkdownSource(element: HTMLElement): void {
  sources.delete(element)
}

/**
 * The nearest bound ancestor, including `element` itself.
 * @returns The original markdown and the element it was bound to.
 */
export function imageMarkdownSourceOf(node: Node): { text: string; root: HTMLElement } | undefined {
  let element: Node | null = node
  while (element !== null) {
    if (element instanceof HTMLElement) {
      const text = sources.get(element)
      if (text !== undefined) return { text, root: element }
    }
    element = element.parentNode
  }
  return undefined
}

/**
 * The markdown to quote for this picture: a stamped attribute, else the
 * authored token in the nearest bound source, else `![alt](destination)`.
 */
export function markdownForImage(image: HTMLImageElement): string | undefined {
  const stamped = image.getAttribute(IMAGE_MARKDOWN_ATTR)?.trim()
  if (stamped !== undefined && stamped !== '') return stamped
  const alt = image.getAttribute('alt') ?? ''
  const src = (image.currentSrc || image.getAttribute('src') || '').trim()
  if (src === '') return undefined
  const bound = imageMarkdownSourceOf(image)
  if (bound !== undefined) {
    const matched = matchAuthoredImageMarkdown(bound.text, { alt, src }, occurrenceOf(bound.root, image))
    if (matched !== undefined) return matched
  }
  return fallbackImageMarkdown(alt, src)
}

/** How many earlier images in `root` share this picture's file name. */
function occurrenceOf(root: HTMLElement, image: HTMLImageElement): number {
  const key = fileKeyOf((image.currentSrc || image.getAttribute('src') || '').trim())
  if (key.name === '') return 0
  let count = 0
  for (const candidate of root.querySelectorAll('img')) {
    if (candidate === image) return count
    const src = (candidate.currentSrc || candidate.getAttribute('src') || '').trim()
    if (fileKeyOf(src).name === key.name) count += 1
  }
  return count
}

/**
 * Keep `text` bound to `element` for as long as both are current.
 * @param elementRef - The surface that contains the rendered images.
 * @param text - Original markdown. Undefined clears the binding.
 */
export function useImageMarkdownSource(elementRef: RefObject<HTMLElement | null>, text: string | undefined): void {
  useLayoutEffect(() => {
    const element = elementRef.current
    if (element === null || text === undefined) return
    bindImageMarkdownSource(element, text)
    return () => { unbindImageMarkdownSource(element) }
  }, [elementRef, text])
}

/**
 * A layout-free wrapper that binds `text` around `children`. `display: contents`
 * keeps the wrapper from becoming a box, so a bubble's flex/padding stay on
 * the element the caller already owns.
 */
export function ImageMarkdownSource({ text, children }: { text: string; children: ReactNode }): ReactNode {
  const ref = useRef<HTMLDivElement>(null)
  useImageMarkdownSource(ref, text)
  return <div ref={ref} style={{ display: 'contents' }} data-dsh-image-md-root="">{children}</div>
}
