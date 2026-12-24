/**
 * Obsidian wiki-embed images (`![[diagram.png]]`) for the plugin's markdown
 * surfaces.
 *
 * The host `MarkdownText` only draws a standard image (`![alt](dest)`). An
 * Obsidian embed is not that syntax, so it would otherwise survive as literal
 * text. This pass rewrites an IMAGE embed into a standard image whose
 * destination is an absolute local path. The existing image vocabulary
 * (`pathImages` on a document, `rewriteProseLocalImageUrls` on side-chat
 * prose) then serves that path through the session media route — the same
 * path a hand-written `![alt](/abs/file.png)` already takes, including the
 * desktop shell.
 *
 * Resolution is deliberately not "search the whole project". The embed names
 * a file relative to ONE directory, which the user configures (Side card →
 * Markdown → Obsidian image directory). The default is `images` under the
 * session project root, so `![[2026-11-28-diagram.png]]` loads
 * `<project>/images/2026-11-28-diagram.png`. A relative setting joins that
 * root; an absolute setting (or `~/...`) is the root itself. A setting of
 * `.` means "paths inside `![[ ]]` are project-root relative".
 *
 * Only embeds whose target has an image extension are rewritten. A note embed
 * (`![[Some note]]`) and a plain wiki link (`[[file.png]]`) stay text.
 * Targets that leave the configured directory (`![[../secret.png]]`) stay
 * text too: the embed must not become a path outside the folder the user
 * named. Code spans and fences are masked first, so a documented example is
 * not turned into an image.
 */

import { parseMarkdownImageDir } from '../shared/prefs-shared.ts'
import { maskCodeRegions } from './editor/markdown-code.ts'
import { normalizeLocalPath } from './editor/markdown-images.ts'
import { isAbsolutePath } from './explorer/paths.ts'

/** Extensions an Obsidian image embed may name. */
const IMAGE_EXT_RE = /\.(?:apng|avif|bmp|gif|ico|jpe?g|png|svg|tiff?|webp)$/i

/** HTML files embedded via `![[page.html]]`, rendered as clickable file links. */
const HTML_EXT_RE = /\.html?$/i

/** Obsidian Excalidraw drawings embedded via `![[Drawing.excalidraw]]` or `![[Drawing.excalidraw.md]]`. */
const EXCALIDRAW_EXT_RE = /\.excalidraw(?:\.md)?$/i

/**
 * One wiki embed: `![[target]]` or `![[target|alias]]`. A leading backslash
 * is Obsidian's escape and is left alone. The target may carry a `#fragment`
 * (stripped; images have no heading) and the alias may be a caption or a
 * pixel size (`100`, `100x200`).
 */
const WIKI_IMAGE_RE = /(?<!\\)!\[\[([^[\]\n]+)\]\]/g

/** A remote URL (`https://…`). A Windows drive (`C:\…`) is a path, not one. */
function isRemoteTarget(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[A-Za-z]:[\\/]/.test(value)
}

/** Obsidian's size alias (`100`, `100x200`). A caption is anything else. */
function isSizeAlias(alias: string): boolean {
  return /^\d+(?:x\d+)?$/i.test(alias)
}

/** The last path segment, for the image's alt text when no caption is given. */
function baseName(file: string): string {
  const normalized = file.replace(/\\/g, '/')
  const slash = normalized.lastIndexOf('/')
  return slash === -1 ? normalized : normalized.slice(slash + 1)
}

/**
 * Alt text safe to drop into `![alt](...)`: brackets would close the image
 * early. A size alias is not a caption, so the filename is used instead.
 */
function altOf(file: string, alias: string): string {
  const caption = isSizeAlias(alias) ? '' : alias
  const raw = caption !== '' ? caption : baseName(file)
  return raw.replace(/\[|\]/g, '')
}

/** Compare paths with `/` separators; Windows drive paths ignore case. */
function withinRoot(root: string, target: string): boolean {
  const norm = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/, '')
  let base = norm(root)
  let file = norm(target)
  if (/^[A-Za-z]:/.test(base) || base.startsWith('//')) {
    base = base.toLowerCase()
    file = file.toLowerCase()
  }
  return file.startsWith(`${base}/`)
}

/**
 * The absolute directory wiki image embeds resolve against, or undefined
 * when a relative setting has no project root to join.
 * @param imageDir - The configured directory (relative, absolute, or empty
 * for the default `images`).
 * @param cwd - The session project root.
 */
export function obsidianImageRoot(imageDir: string | undefined, cwd: string | undefined): string | undefined {
  const dir = parseMarkdownImageDir(imageDir)
  if (isAbsolutePath(dir)) return normalizeLocalPath(dir)
  if (cwd === undefined || cwd.trim() === '') return undefined
  return normalizeLocalPath(`${cwd.replace(/[\\/]+$/, '')}/${dir}`)
}

/**
 * Rewrite Obsidian image embeds into standard markdown images with an
 * absolute local destination. Embeds this pass does not claim (notes, code
 * examples, paths outside the image directory, a relative setting with no
 * project root) are returned unchanged. Idempotent: a second pass sees no
 * `![[` left by the first.
 * @param text - Markdown source.
 * @param imageDir - Configured image directory.
 * @param cwd - Session project root, the base of a relative directory.
 */
export function rewriteObsidianImageEmbeds(
  text: string,
  imageDir: string | undefined,
  cwd: string | undefined,
): string {
  if (!text.includes('![[')) return text
  const root = obsidianImageRoot(imageDir, cwd)
  if (root === undefined) return text
  const { masked, restore } = maskCodeRegions(text)
  const rewritten = masked.replace(WIKI_IMAGE_RE, (match, inner: string) => {
    const pipe = inner.indexOf('|')
    const rawTarget = (pipe === -1 ? inner : inner.slice(0, pipe)).trim()
    const alias = (pipe === -1 ? '' : inner.slice(pipe + 1)).trim()
    const hash = rawTarget.indexOf('#')
    const file = (hash === -1 ? rawTarget : rawTarget.slice(0, hash)).trim()
    const isImage = IMAGE_EXT_RE.test(file)
    const isHtml = !isImage && HTML_EXT_RE.test(file)
    const isExcalidraw = !isImage && !isHtml && EXCALIDRAW_EXT_RE.test(file)
    if (file === '' || isRemoteTarget(file) || (!isImage && !isHtml && !isExcalidraw)) return match
    const absolute = isAbsolutePath(file)
      ? normalizeLocalPath(file)
      : normalizeLocalPath(`${root}/${file}`)
    if (!withinRoot(root, absolute) || absolute.includes('>') || absolute.includes('\n')) return match
    return isHtml
      ? `[${altOf(file, alias)}](<${absolute}>)`
      : `![${altOf(file, alias)}](<${absolute}>)`
  })
  return restore(rewritten)
}
