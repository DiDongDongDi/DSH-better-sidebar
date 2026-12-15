/**
 * Loopback preview for local HTML opened in DSH's embedded browser.
 *
 * That browser refuses any URL on the DSH application's own origin, so
 * `/sidebar/html/...` cannot be its address. A page served from 127.0.0.1 on
 * another port is a different origin: the embedded browser accepts it, and
 * relative stylesheets, scripts and images load the way they do in a normal
 * browser. The server binds only to loopback and only serves files inside a
 * directory that an authenticated preview request published.
 */
import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { dirname, extname, sep } from 'node:path'

export interface HtmlPreviewServer {
  /** Publish one absolute file and return the loopback URL that opens it. */
  publish(absoluteFile: string): Promise<string>
  close(): Promise<void>
}

function contentType(path: string): string {
  switch (extname(path).toLowerCase()) {
    case '.html':
    case '.htm': return 'text/html; charset=utf-8'
    case '.css': return 'text/css; charset=utf-8'
    case '.js':
    case '.mjs': return 'text/javascript; charset=utf-8'
    case '.json': return 'application/json; charset=utf-8'
    case '.svg': return 'image/svg+xml'
    case '.png': return 'image/png'
    case '.jpg':
    case '.jpeg': return 'image/jpeg'
    case '.gif': return 'image/gif'
    case '.webp': return 'image/webp'
    case '.woff2': return 'font/woff2'
    case '.woff': return 'font/woff'
    case '.ttf': return 'font/ttf'
    default: return 'application/octet-stream'
  }
}

function insideRoot(root: string, file: string): boolean {
  const base = root.endsWith(sep) ? root : `${root}${sep}`
  return file === root || file.startsWith(base)
}

/** A loopback file server for one plugin lifetime. */
export function createHtmlPreviewServer(): HtmlPreviewServer {
  const roots = new Set<string>()
  let port = 0
  const server: Server = createServer((req, res) => {
    void (async () => {
      const remote = req.socket.remoteAddress
      if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
        res.writeHead(403)
        res.end('forbidden')
        return
      }
      if (req.headers.host !== `127.0.0.1:${port}`) {
        res.writeHead(403)
        res.end('forbidden')
        return
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405)
        res.end()
        return
      }
      let pathname: string
      try {
        pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname)
      } catch {
        res.writeHead(400)
        res.end('bad request')
        return
      }
      if (pathname.includes('\0')) {
        res.writeHead(400)
        res.end('bad request')
        return
      }
      let file: string
      try {
        file = await realpath(pathname)
        const info = await stat(file)
        if (!info.isFile()) throw new Error('not a file')
      } catch {
        res.writeHead(404)
        res.end('not found')
        return
      }
      if (![...roots].some(root => insideRoot(root, file))) {
        res.writeHead(403)
        res.end('forbidden')
        return
      }
      res.writeHead(200, {
        'content-type': contentType(file),
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      })
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      createReadStream(file).pipe(res)
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  const ready = new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      port = typeof address === 'object' && address !== null ? address.port : 0
      resolve()
    })
  })
  return {
    async publish(absoluteFile: string): Promise<string> {
      await ready
      const file = await realpath(absoluteFile)
      const info = await stat(file)
      if (!info.isFile()) throw new Error('not a file')
      roots.add(await realpath(dirname(file)))
      const segments = file.split(sep).filter(segment => segment !== '').map(encodeURIComponent)
      return `http://127.0.0.1:${port}/${segments.join('/')}`
    },
    close(): Promise<void> {
      return new Promise(resolve => { server.close(() => { resolve() }) })
    },
  }
}
