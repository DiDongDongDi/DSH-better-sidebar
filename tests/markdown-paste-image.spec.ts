// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import {
  buildPastedImageFileName,
  createMarkdownImagePasteExtension,
  extractClipboardImages,
  formatObsidianImageEmbeds,
  imageExtensionForFile,
} from '../src/client/markdown-paste-image.ts'

describe('markdown-paste-image helpers', () => {
  it('resolves image extensions from mime type or filename', () => {
    expect(imageExtensionForFile({ type: 'image/png', name: '' })).toBe('png')
    expect(imageExtensionForFile({ type: 'image/jpeg', name: 'photo.png' })).toBe('jpg')
    expect(imageExtensionForFile({ type: 'image/webp' })).toBe('webp')
    expect(imageExtensionForFile({ type: 'image/svg+xml' })).toBe('svg')
    expect(imageExtensionForFile({ type: '', name: 'diagram.GIF' })).toBe('gif')
    expect(imageExtensionForFile({ type: '', name: 'unknown' })).toBe('png')
  })

  it('builds collision-resistant Obsidian-safe filenames', () => {
    const date = new Date(2026, 11, 10, 20, 15, 30)
    expect(buildPastedImageFileName({ type: 'image/png' }, date, 'a1b2')).toBe('pasted-20261210-201530-a1b2.png')
    expect(buildPastedImageFileName({ type: 'image/jpeg' }, date, 'ff00')).toBe('pasted-20261210-201530-ff00.jpg')
  })

  it('formats single and multiple Obsidian image embeds', () => {
    expect(formatObsidianImageEmbeds(['a.png'])).toBe('![[a.png]]')
    expect(formatObsidianImageEmbeds(['a.png', 'b.jpg'])).toBe('![[a.png]]\n![[b.jpg]]')
  })

  it('extracts images from clipboardData items or files and ignores plain text', () => {
    const png = new File(['abc'], 'image.png', { type: 'image/png' })
    const txt = new File(['hello'], 'note.txt', { type: 'text/plain' })

    const fromItems = {
      items: [
        { kind: 'string', type: 'text/plain', getAsFile: () => null },
        { kind: 'file', type: 'image/png', getAsFile: () => png },
        { kind: 'file', type: 'text/plain', getAsFile: () => txt },
      ],
      files: [],
    } as unknown as DataTransfer
    expect(extractClipboardImages(fromItems)).toEqual([png])

    const fromFiles = {
      items: [],
      files: [txt, png],
    } as unknown as DataTransfer
    expect(extractClipboardImages(fromFiles)).toEqual([png])

    const textOnly = {
      items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
      files: [],
    } as unknown as DataTransfer
    expect(extractClipboardImages(textOnly)).toEqual([])
  })
})

describe('createMarkdownImagePasteExtension', () => {
  function mountEditor(doc: string, options: { imageDir?: string; readOnly?: boolean }) {
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    const uploadFile = vi.fn<
      (scope: { sessionId: string; cwd?: string }, dir: string, relativePath: string, body: Blob) => Promise<unknown>
    >().mockResolvedValue({ path: 'images/x.png', size: 3 })
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc,
        selection: { anchor: doc.length },
        extensions: [
          createMarkdownImagePasteExtension({
            getScope: () => ({ sessionId: 's1', cwd: '/proj' }),
            getImageDir: () => options.imageDir ?? 'images',
            isReadOnly: () => options.readOnly ?? false,
            uploadFile,
          }),
        ],
      }),
    })
    return { view, parent, uploadFile }
  }

  it('uploads pasted image to configured directory and inserts ![[filename]]', async () => {
    const { view, parent, uploadFile } = mountEditor('Hello ', { imageDir: 'assets/pics' })
    const png = new File(['png-bytes'], 'image.png', { type: 'image/png' })

    const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent
    Object.defineProperty(event, 'clipboardData', {
      value: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => png }],
        files: [png],
      },
    })

    view.contentDOM.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)

    await vi.waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(1)
      expect(view.state.doc.toString()).toMatch(/^Hello !\[\[pasted-\d{8}-\d{6}-[0-9a-f]{4}\.png\]\]$/)
    })

    const [scope, dir, fileName, body] = uploadFile.mock.calls[0]!
    expect(scope).toEqual({ sessionId: 's1', cwd: '/proj' })
    expect(dir).toBe('assets/pics')
    expect(fileName).toMatch(/^pasted-\d{8}-\d{6}-[0-9a-f]{4}\.png$/)
    expect(body).toBe(png)

    view.destroy()
    parent.remove()
  })

  it('defaults to images directory when imageDir is empty and ignores readOnly/text paste', async () => {
    const { view, parent, uploadFile } = mountEditor('Line 1', { imageDir: '' })

    const getData = vi.fn(() => 'hello')
    const textEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent
    Object.defineProperty(textEvent, 'clipboardData', {
      value: { items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }], files: [], getData },
    })
    view.contentDOM.dispatchEvent(textEvent)
    expect(getData).toHaveBeenCalled()
    expect(uploadFile).not.toHaveBeenCalled()

    const png = new File(['png-bytes'], 'shot.png', { type: 'image/png' })
    const imgEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent
    Object.defineProperty(imgEvent, 'clipboardData', {
      value: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => png }], files: [png] },
    })
    view.contentDOM.dispatchEvent(imgEvent)

    await vi.waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(1)
    })
    expect(uploadFile.mock.calls[0]![1]).toBe('images')

    view.destroy()
    parent.remove()
  })
})
