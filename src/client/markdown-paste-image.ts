/**
 * Clipboard image paste support for the Markdown editor (both live and edit
 * modes). Pasting one or more images uploads them into the configured
 * `markdownImageDir` (default `images` under the session project root) via
 * `/sidebar/upload` and inserts Obsidian wiki embeds `![[filename]]` at the
 * current caret/selection.
 */

import { EditorView } from '@codemirror/view'
import type { Extension } from '@codemirror/state'
import { parseMarkdownImageDir } from '../shared/prefs-shared.ts'
import type { SessionScope } from './shell/api.ts'

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
  'image/tiff': 'tiff',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'image/apng': 'apng',
}

const IMAGE_EXT_RE = /\.(apng|avif|bmp|gif|ico|jpe?g|png|svg|tiff?|webp)$/i

/** Extract image files from a paste event's clipboardData. */
export function extractClipboardImages(clipboardData: DataTransfer | null | undefined): File[] {
  if (!clipboardData) return []
  const files: File[] = []
  const items = clipboardData.items
  if (items && items.length > 0) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (!item || item.kind !== 'file') continue
      const file = item.getAsFile()
      if (!file) continue
      if (item.type.startsWith('image/') || file.type.startsWith('image/') || IMAGE_EXT_RE.test(file.name)) {
        files.push(file)
      }
    }
    if (files.length > 0) return files
  }
  const rawFiles = clipboardData.files
  if (rawFiles && rawFiles.length > 0) {
    for (let i = 0; i < rawFiles.length; i++) {
      const file = rawFiles[i]
      if (!file) continue
      if (file.type.startsWith('image/') || IMAGE_EXT_RE.test(file.name)) {
        files.push(file)
      }
    }
  }
  return files
}

/** Resolve a clean image extension from MIME type or original filename. */
export function imageExtensionForFile(file: { type?: string; name?: string }): string {
  const mime = (file.type ?? '').toLowerCase().split(';')[0]?.trim() ?? ''
  if (mime !== '' && MIME_TO_EXT[mime] !== undefined) {
    return MIME_TO_EXT[mime]
  }
  const match = IMAGE_EXT_RE.exec(file.name ?? '')
  if (match?.[1] !== undefined) {
    const ext = match[1].toLowerCase()
    return ext === 'jpeg' ? 'jpg' : ext === 'tif' ? 'tiff' : ext
  }
  return 'png'
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`
}

function randomHex4(): string {
  return Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0')
}

/**
 * Generate a collision-resistant, Obsidian-safe filename for a pasted image,
 * e.g. `pasted-20261210-201530-a1b2.png`.
 */
export function buildPastedImageFileName(
  file: { type?: string; name?: string },
  now: Date = new Date(),
  randomSuffix: string = randomHex4(),
): string {
  const yyyy = now.getFullYear()
  const mm = pad2(now.getMonth() + 1)
  const dd = pad2(now.getDate())
  const hh = pad2(now.getHours())
  const mi = pad2(now.getMinutes())
  const ss = pad2(now.getSeconds())
  const ext = imageExtensionForFile(file)
  return `pasted-${yyyy}${mm}${dd}-${hh}${mi}${ss}-${randomSuffix}.${ext}`
}

/** Format one or more image filenames as Obsidian wiki embeds. */
export function formatObsidianImageEmbeds(fileNames: readonly string[]): string {
  return fileNames.map((name) => `![[${name}]]`).join('\n')
}

export interface MarkdownImagePasteHost {
  getScope: () => SessionScope
  getImageDir: () => string
  isReadOnly: () => boolean
  uploadFile: (scope: SessionScope, dir: string, relativePath: string, body: Blob) => Promise<unknown>
  onError?: (error: unknown) => void
}

/**
 * CodeMirror extension that intercepts clipboard image pastes in Markdown
 * editors (both live and edit modes), uploads each image to the configured
 * image directory, and inserts `![[filename]]` at the selection.
 */
export function createMarkdownImagePasteExtension(host: MarkdownImagePasteHost): Extension {
  return EditorView.domEventHandlers({
    paste(event, view) {
      if (host.isReadOnly()) return false
      const images = extractClipboardImages(event.clipboardData)
      if (images.length === 0) return false

      event.preventDefault()

      const scope = host.getScope()
      const dir = parseMarkdownImageDir(host.getImageDir())
      const now = new Date()

      void (async () => {
        try {
          const uploadedNames: string[] = []
          for (const file of images) {
            const fileName = buildPastedImageFileName(file, now)
            await host.uploadFile(scope, dir, fileName, file)
            uploadedNames.push(fileName)
          }
          if (!view.dom.isConnected) return
          const insert = formatObsidianImageEmbeds(uploadedNames)
          const { from, to } = view.state.selection.main
          view.dispatch({
            changes: { from, to, insert },
            selection: { anchor: from + insert.length },
          })
        } catch (error) {
          console.error('[dsh-better-sidebar] failed to paste image:', error)
          host.onError?.(error)
        }
      })()

      return true
    },
  })
}
