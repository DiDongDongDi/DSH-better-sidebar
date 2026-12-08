/**
 * Jump from an exported Excalidraw image to the editable `.excalidraw` scene.
 *
 * Excalidraw exports are ordinary PNG/SVG files. The source scene is kept
 * beside them, so the preview can probe the sibling before offering an edit
 * action and then hand the source path to the native Excalidraw tab.
 */

export interface ExcalidrawEditTarget {
  sessionId: string
  cwd?: string
  /** Workspace path of the `.excalidraw` scene to open. */
  path: string
  /** The exported image path shown by the preview. */
  imagePath: string
  /** Media URL of the exported image itself (for `embedScene` extraction). */
  imageUrl: string
  /** Media URL used to prove that the source scene exists. */
  probeUrl: string
  /** Media URL of a sibling Obsidian `.excalidraw.md` file, if any. */
  obsidianMdUrl: string
}

export type ExcalidrawEditSource =
  | { kind: 'sibling' }
  | { kind: 'embedded'; sceneJson: string }
  | { kind: 'obsidian-md'; sceneJson: string }

const MEDIA_SUFFIXES = ['/sidebar/file', '/api/file'] as const

function isMediaPath(pathname: string): boolean {
  const path = pathname.replace(/\/+$/, '')
  return MEDIA_SUFFIXES.some((suffix) => path === suffix || path.endsWith(suffix))
}

/**
 * Resolve the source scene convention used by Excalidraw exports:
 *
 * - `diagram.excalidraw.png` / `diagram.excalidraw.svg` → `diagram.excalidraw`
 * - `diagram.png` / `diagram.svg` → `diagram.excalidraw`
 */
function scenePathOf(imagePath: string): string | null {
  const lower = imagePath.toLowerCase()
  for (const suffix of ['.excalidraw.png', '.excalidraw.svg'] as const) {
    if (lower.endsWith(suffix)) return imagePath.slice(0, -suffix.length) + '.excalidraw'
  }
  for (const suffix of ['.png', '.svg'] as const) {
    if (lower.endsWith(suffix)) return imagePath.slice(0, -suffix.length) + '.excalidraw'
  }
  return null
}

/** Recover an Excalidraw source target from a local media URL. */
export function excalidrawEditTarget(src: string, fallbackSessionId?: string): ExcalidrawEditTarget | null {
  let url: URL
  try {
    url = new URL(src)
  } catch {
    return null
  }
  if (!isMediaPath(url.pathname)) return null
  const imagePath = url.searchParams.get('path')
  if (imagePath === null || imagePath === '' || imagePath.includes('\0')) return null
  const sessionId = url.searchParams.get('sessionId') || fallbackSessionId
  if (sessionId === undefined || sessionId === '') return null
  const path = scenePathOf(imagePath)
  if (path === null) return null
  const cwd = url.searchParams.get('cwd') ?? undefined
  const imageUrl = url.href
  url.searchParams.set('path', path)
  const probeUrl = url.href
  url.searchParams.set('path', `${path}.md`)
  const obsidianMdUrl = url.href
  return {
    sessionId,
    path,
    imagePath,
    imageUrl,
    ...(cwd !== undefined && cwd !== '' ? { cwd } : {}),
    probeUrl,
    obsidianMdUrl,
  }
}

/** Whether the sibling `.excalidraw` scene answers on the media route. */
export async function excalidrawSiblingExists(
  probeUrl: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<boolean> {
  try {
    const response = await fetchImpl(probeUrl, {
      method: 'GET',
      headers: { Range: 'bytes=0-0' },
    })
    return response.ok
  } catch {
    return false
  }
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const EXCALIDRAW_PNG_KEYWORD = 'application/vnd.excalidraw+json'

function decodeLatin1(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[i] ?? 0)
  }
  return out
}

function encodeBstring(str: string): Uint8Array {
  const bytes = new Uint8Array(str.length)
  for (let i = 0; i < str.length; i += 1) {
    bytes[i] = str.charCodeAt(i) & 0xff
  }
  return bytes
}

async function inflateDeflate(bytes: Uint8Array): Promise<string | null> {
  if (typeof DecompressionStream === 'undefined') return null
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'))
    return await new Response(stream).text()
  } catch {
    return null
  }
}

function isValidExcalidrawScene(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as { type?: unknown }
    return parsed !== null && typeof parsed === 'object' && parsed.type === 'excalidraw'
  } catch {
    return false
  }
}

/**
 * Extract an embedded Excalidraw scene JSON from a PNG `tEXt` chunk
 * (`application/vnd.excalidraw+json`), supporting both plain JSON and
 * Excalidraw v2 deflate-compressed payloads.
 */
export async function extractExcalidrawFromPng(buffer: ArrayBuffer): Promise<string | null> {
  const bytes = new Uint8Array(buffer)
  if (bytes.length < 8) return null
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null
  }
  const view = new DataView(buffer)
  let offset = 8
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset, false)
    const type = decodeLatin1(bytes.subarray(offset + 4, offset + 8))
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > bytes.length) break
    if (type === 'tEXt') {
      const chunk = bytes.subarray(dataStart, dataEnd)
      const nul = chunk.indexOf(0)
      if (nul > 0) {
        const keyword = decodeLatin1(chunk.subarray(0, nul))
        if (keyword === EXCALIDRAW_PNG_KEYWORD) {
          const payload = new TextDecoder('utf-8', { fatal: false }).decode(chunk.subarray(nul + 1))
          if (isValidExcalidrawScene(payload)) return payload
          try {
            const wrapper = JSON.parse(payload) as {
              encoded?: unknown
              encoding?: unknown
              compressed?: unknown
            }
            if (typeof wrapper.encoded === 'string') {
              if (wrapper.compressed === true) {
                const raw = wrapper.encoding === 'bstring'
                  ? encodeBstring(wrapper.encoded)
                  : new TextEncoder().encode(wrapper.encoded)
                const inflated = await inflateDeflate(raw)
                if (inflated !== null && isValidExcalidrawScene(inflated)) return inflated
              } else if (isValidExcalidrawScene(wrapper.encoded)) {
                return wrapper.encoded
              }
            }
          } catch {
            // Malformed payload — ignore.
          }
        }
      }
    }
    if (type === 'IEND') break
    offset = dataEnd + 4
  }
  return null
}

/** Extract an uncompressed Excalidraw JSON block from an Obsidian `.excalidraw.md` file. */
export function extractExcalidrawFromObsidianMd(markdown: string): string | null {
  const regex = /```json\s*\r?\n([\s\S]*?)```/gi
  let match: RegExpExecArray | null
  while ((match = regex.exec(markdown)) !== null) {
    const candidate = (match[1] ?? '').trim()
    if (candidate !== '' && isValidExcalidrawScene(candidate)) return candidate
  }
  return null
}

/**
 * Resolve how an exported image can be opened in Excalidraw:
 * 1. Sibling `.excalidraw` file (zero extraction needed)
 * 2. Embedded `application/vnd.excalidraw+json` scene in a PNG export
 * 3. Sibling Obsidian `.excalidraw.md` containing an uncompressed JSON block
 */
export async function resolveExcalidrawSource(
  target: ExcalidrawEditTarget,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<ExcalidrawEditSource | null> {
  if (await excalidrawSiblingExists(target.probeUrl, fetchImpl)) {
    return { kind: 'sibling' }
  }
  if (target.imagePath.toLowerCase().endsWith('.png')) {
    try {
      const response = await fetchImpl(target.imageUrl)
      if (response.ok) {
        const sceneJson = await extractExcalidrawFromPng(await response.arrayBuffer())
        if (sceneJson !== null) return { kind: 'embedded', sceneJson }
      }
    } catch {
      // Ignore fetch errors and fall through to Obsidian markdown probe.
    }
  }
  try {
    const response = await fetchImpl(target.obsidianMdUrl)
    if (response.ok) {
      const sceneJson = extractExcalidrawFromObsidianMd(await response.text())
      if (sceneJson !== null) return { kind: 'obsidian-md', sceneJson }
    }
  } catch {
    // Ignore probe failure.
  }
  return null
}
