/**
 * The markdown a rendered picture was authored as.
 *
 * A preview `<img>` no longer carries the source token: local destinations
 * are served through `/sidebar/file?path=…` (or the desktop `api/file` route),
 * and an Obsidian embed `![[diagram.png]]` has already been rewritten into a
 * standard image. Quoting the picture back into the composer wants the token
 * the author wrote, not the media URL. This module recovers that token from
 * the original markdown when a surface still has it, and otherwise rebuilds
 * `![alt](destination)` from the image's own alt and source.
 *
 * Code regions are masked first, the same way the image rewriters do, so a
 * documented example inside a fence is not offered as the picture's source.
 */
import { maskCodeRegions } from './editor/markdown-code.ts'

/** One image token found in markdown source, in document order. */
export interface AuthoredImageMarkdown {
  /** The exact source slice (`![alt](./a.png)`, `![[a.png|caption]]`, …). */
  markdown: string
  alt: string
  /** Destination or wiki target, without angle brackets or a `#` fragment. */
  dest: string
  /** Lowercase basename of {@link AuthoredImageMarkdown.dest}. */
  name: string
}

/** What a rendered `<img>` exposes for the match. */
export interface RenderedImageRef {
  alt: string
  src: string
}

const INLINE_IMAGE_RE = /!\[([^\]]*)\]\(\s*(<[^>\n]*>|[^)\s]+)(\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/g
const WIKI_IMAGE_RE = /(?<!\\)!\[\[([^[\]\n]+)\]\]/g
const REF_IMAGE_RE = /!\[([^\]]*)\]\[((?:[^\][]|\[[^\]]*\])*)\]/g
const REFERENCE_DEST_RE = /^[ \t]{0,3}\[([^\]]+)\]:[ \t]*(<[^>\n]+>|[^\s]+)/gm

/**
 * Image tokens in `source`, code fences and spans excluded, in source order.
 * @param source - Original markdown (wiki embeds still intact).
 */
export function authoredImageMarkdown(source: string): AuthoredImageMarkdown[] {
  if (!source.includes('![')) return []
  const { masked } = maskCodeRegions(source)
  const definitions = referenceDestinations(masked)
  const found: Array<AuthoredImageMarkdown & { at: number }> = []
  collect(masked, WIKI_IMAGE_RE, (match) => {
    const inner = match[1] ?? ''
    const pipe = inner.indexOf('|')
    const rawTarget = (pipe === -1 ? inner : inner.slice(0, pipe)).trim()
    const alias = (pipe === -1 ? '' : inner.slice(pipe + 1)).trim()
    const hash = rawTarget.indexOf('#')
    const file = (hash === -1 ? rawTarget : rawTarget.slice(0, hash)).trim()
    if (file === '') return undefined
    const alt = isSizeAlias(alias) ? baseName(file) : (alias !== '' ? alias : baseName(file))
    return { markdown: match[0], alt, dest: file, name: baseName(file).toLowerCase() }
  }, found)
  collect(masked, INLINE_IMAGE_RE, (match) => {
    const dest = bareDestination(match[2] ?? '')
    if (dest === '') return undefined
    return { markdown: match[0], alt: match[1] ?? '', dest, name: baseName(dest).toLowerCase() }
  }, found)
  collect(masked, REF_IMAGE_RE, (match) => {
    const alt = match[1] ?? ''
    const id = (match[2] ?? '') !== '' ? match[2] ?? '' : alt
    const dest = definitions.get(id.toLowerCase())
    if (dest === undefined || dest === '') return undefined
    return { markdown: match[0], alt, dest, name: baseName(dest).toLowerCase() }
  }, found)
  found.sort((a, b) => a.at - b.at)
  return found.map(({ at: _at, ...image }) => image)
}

/**
 * The authored token for one rendered image.
 *
 * `occurrence` is how many earlier images in the same source share this
 * file name (0 for the first). A single candidate ignores the index; several
 * candidates follow document order so two `a.png` pictures stay distinct.
 * @returns The source slice, or undefined when nothing in `source` names this picture.
 */
export function matchAuthoredImageMarkdown(
  source: string,
  image: RenderedImageRef,
  occurrence: number,
): string | undefined {
  const key = fileKeyOf(image.src)
  const hits = authoredImageMarkdown(source).filter((hit) => hitMatches(hit, key))
  if (hits.length === 0) return undefined
  if (hits.length === 1) return hits[0]?.markdown
  if (occurrence >= 0 && occurrence < hits.length) return hits[occurrence]?.markdown
  return undefined
}

/**
 * `![alt](destination)` when the original token is unavailable.
 * Blob and `data:` sources are refused: they are not markdown a reader can quote.
 * A `/sidebar/file` or `api/file` URL contributes its `path` query instead of
 * the route URL. Remote http(s) destinations are kept as authored.
 */
export function fallbackImageMarkdown(alt: string, src: string): string | undefined {
  const trimmed = src.trim()
  if (trimmed === '' || /^(?:blob:|data:|javascript:|vbscript:)/i.test(trimmed)) return undefined
  const local = mediaPath(trimmed)
  if (local !== undefined) return formatImageMarkdown(alt, local)
  if (!/^https?:/i.test(trimmed)) return undefined
  return formatImageMarkdown(alt, trimmed)
}

/** One image token. A destination with spaces or parentheses is angle-wrapped. */
export function formatImageMarkdown(alt: string, dest: string): string {
  const safeAlt = alt.replace(/[[\]]/g, '')
  const trimmed = dest.trim()
  const bare = trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1).trim() : trimmed
  const body = /[\s()]/.test(bare) ? `<${bare}>` : bare
  return `![${safeAlt}](${body})`
}

/** Lowercase basename plus the normalized path a media URL or destination names. */
export function fileKeyOf(src: string): { name: string; path: string } {
  const local = mediaPath(src)
  const raw = local ?? src.trim()
  const decoded = safeDecode(raw)
  const path = decoded.replace(/\\/g, '/').replace(/^\.\//, '').split(/[?#]/)[0] ?? decoded
  const normalized = path.toLowerCase()
  const name = baseName(normalized).toLowerCase()
  return { name, path: normalized }
}

function hitMatches(hit: AuthoredImageMarkdown, key: { name: string; path: string }): boolean {
  if (key.name === '' || hit.name === '') return false
  if (hit.name !== key.name) return false
  const dest = hit.dest.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
  if (dest === '') return false
  // Same basename is the match. A path that also lines up (the media URL ends
  // with the authored destination, or the authored URL is the image URL) is
  // the same picture; basename alone is enough because callers disambiguate
  // repeated names by document order.
  return key.path.endsWith(dest) || dest.endsWith(key.name) || key.path === dest
}

function referenceDestinations(masked: string): Map<string, string> {
  const definitions = new Map<string, string>()
  REFERENCE_DEST_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = REFERENCE_DEST_RE.exec(masked)) !== null) {
    const label = (match[1] ?? '').toLowerCase()
    const dest = bareDestination(match[2] ?? '')
    if (label !== '' && dest !== '' && !definitions.has(label)) definitions.set(label, dest)
  }
  return definitions
}

function collect(
  masked: string,
  pattern: RegExp,
  build: (match: RegExpExecArray) => Omit<AuthoredImageMarkdown, never> | undefined,
  found: Array<AuthoredImageMarkdown & { at: number }>,
): void {
  pattern.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(masked)) !== null) {
    const image = build(match)
    if (image === undefined) continue
    found.push({ ...image, at: match.index })
  }
}

function bareDestination(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) return trimmed.slice(1, -1).trim()
  return trimmed
}

function baseName(file: string): string {
  const normalized = file.replace(/\\/g, '/')
  const slash = normalized.lastIndexOf('/')
  const name = slash === -1 ? normalized : normalized.slice(slash + 1)
  const hash = name.indexOf('#')
  return hash === -1 ? name : name.slice(0, hash)
}

function isSizeAlias(alias: string): boolean {
  return /^\d+(?:x\d+)?$/i.test(alias.trim())
}

/** The `path` query of a plugin or host file route, or undefined. */
function mediaPath(src: string): string | undefined {
  let url: URL
  try {
    url = new URL(src, 'http://sidebar.local')
  } catch {
    return undefined
  }
  const path = url.searchParams.get('path')
  if (path === null || path.trim() === '') return undefined
  const pathname = url.pathname
  if (!pathname.endsWith('/sidebar/file') && !pathname.endsWith('/file') && !pathname.includes('/api/file')) return undefined
  return safeDecode(path)
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}
