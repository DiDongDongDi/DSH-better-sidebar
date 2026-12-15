/**
 * Server-side local asset inlining for `/sidebar/html`.
 *
 * Responses from `/sidebar/html` carry `Content-Security-Policy: sandbox ...`
 * (without `allow-same-origin`) so previewed HTML runs in an opaque origin and
 * cannot access the GUI or its APIs. Because an opaque origin does not send
 * SameSite auth cookies back to DSH's `connection.admit()` fence, relative
 * subresources (`<link rel="stylesheet" href="style.css">`, local scripts and
 * images) would otherwise fail with 401/403 in both the browser tab and the
 * HTML preview tab.
 *
 * Inlining same-route local assets on the server keeps the opaque-origin
 * sandbox intact while making the rendered page self-contained everywhere.
 */

export interface ServerInlineAsset {
  readonly bytes: Buffer
  readonly mediaType: string
}

export type LoadServerInlineAsset = (pathname: string) => Promise<ServerInlineAsset | undefined>

const NON_LOCAL_REF_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i
const LINK_TAG_RE = /<link\b[^>]*>/gi
const SCRIPT_SRC_RE = /<script\b([^>]*?)\bsrc=(?:"([^"]+)"|'([^']+)')([^>]*)>\s*<\/script>/gi
const IMG_TAG_RE = /<img\b[^>]*>/gi

function readAttr(tag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`, 'i')
  const match = re.exec(tag)
  if (match === null) return undefined
  return match[1] ?? match[2] ?? match[3]
}

function resolveLocalPathname(ref: string, baseUrl: URL): string | undefined {
  const trimmed = ref.trim()
  if (trimmed === '' || NON_LOCAL_REF_RE.test(trimmed)) return undefined
  try {
    const resolved = new URL(trimmed, baseUrl)
    if (resolved.origin !== baseUrl.origin) return undefined
    return resolved.pathname
  } catch {
    return undefined
  }
}

async function replaceAsync(
  input: string,
  regex: RegExp,
  replacer: (match: RegExpExecArray) => Promise<string>,
): Promise<string> {
  const matches: Array<{ start: number; end: number; match: RegExpExecArray }> = []
  regex.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = regex.exec(input)) !== null) {
    matches.push({ start: m.index, end: m.index + m[0].length, match: m })
  }
  if (matches.length === 0) return input
  const replacements = await Promise.all(matches.map((item) => replacer(item.match)))
  let out = ''
  let cursor = 0
  for (let i = 0; i < matches.length; i++) {
    const item = matches[i]!
    out += input.slice(cursor, item.start) + replacements[i]!
    cursor = item.end
  }
  out += input.slice(cursor)
  return out
}

/**
 * Inline relative stylesheets, scripts and images referenced by an HTML document
 * served from `/sidebar/html/...`. External URLs and missing files stay intact.
 */
export async function inlineServerHtmlAssets(
  html: string,
  baseUrl: URL,
  loadAsset: LoadServerInlineAsset,
): Promise<string> {
  const cache = new Map<string, Promise<ServerInlineAsset | undefined>>()
  const cachedLoad = (pathname: string): Promise<ServerInlineAsset | undefined> => {
    let entry = cache.get(pathname)
    if (entry === undefined) {
      entry = loadAsset(pathname).catch(() => undefined)
      cache.set(pathname, entry)
    }
    return entry
  }

  let result = await replaceAsync(html, LINK_TAG_RE, async (match) => {
    const tag = match[0]
    const rel = readAttr(tag, 'rel')
    if (rel === undefined || !rel.toLowerCase().split(/\s+/).includes('stylesheet')) return tag
    const href = readAttr(tag, 'href')
    if (href === undefined) return tag
    const pathname = resolveLocalPathname(href, baseUrl)
    if (pathname === undefined) return tag
    const asset = await cachedLoad(pathname)
    if (asset === undefined) return tag
    const css = asset.bytes.toString('utf8').replace(/<\/style/gi, '<\\/style')
    return `<style>\n${css}\n</style>`
  })

  result = await replaceAsync(result, SCRIPT_SRC_RE, async (match) => {
    const full = match[0]
    const before = match[1] ?? ''
    const src = match[2] ?? match[3] ?? ''
    const after = match[4] ?? ''
    const pathname = resolveLocalPathname(src, baseUrl)
    if (pathname === undefined) return full
    const asset = await cachedLoad(pathname)
    if (asset === undefined) return full
    const js = asset.bytes.toString('utf8').replace(/<\/script/gi, '<\\/script')
    return `<script${before}${after}>\n${js}\n</script>`
  })

  result = await replaceAsync(result, IMG_TAG_RE, async (match) => {
    const tag = match[0]
    const src = readAttr(tag, 'src')
    if (src === undefined) return tag
    const pathname = resolveLocalPathname(src, baseUrl)
    if (pathname === undefined) return tag
    const asset = await cachedLoad(pathname)
    if (asset === undefined) return tag
    const dataUrl = `data:${asset.mediaType};base64,${asset.bytes.toString('base64')}`
    return tag.replace(/\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/i, `src="${dataUrl}"`)
  })

  return result
}
