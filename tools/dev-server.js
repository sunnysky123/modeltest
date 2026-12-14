/**
 * 本地开发服务器:把 public/ 静态资源与 functions/api.js 边缘函数拼成与线上一致的同源站点。
 * 用法:`npm run dev`(或 node tools/dev-server.js),默认 http://127.0.0.1:8787
 *
 * 不依赖任何第三方库,只使用 Node.js 18+ 内置的 Web Request/Response 与 stream 模块。
 */

import http from 'node:http'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import api from '../functions/api.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PUBLIC = path.join(ROOT, 'public')
const HOST = process.env.HOST || '127.0.0.1'
const PORT = Number(process.env.PORT || 8787)

/**
 * 线上开关由 ESA 环境变量下发;本地用同名环境变量模拟。
 * 默认与线上一致:仅 HTTPS / 443、禁止内网、不限制域名白名单;
 * `MODELTEST_ALLOW_PRIVATE=1 npm run dev` 只在本进程内打开
 * 「内网地址 / 任意端口 / HTTP」,用于连本机 http:// mock 上游。
 */
const ENV = {
  ALLOW_PRIVATE_HOSTS: process.env.ALLOW_PRIVATE_HOSTS ?? '',
  ALLOW_ANY_PORT: process.env.ALLOW_ANY_PORT ?? '',
  ALLOW_HTTP: process.env.ALLOW_HTTP ?? '',
  ALLOWED_HOSTS: process.env.ALLOWED_HOSTS ?? '',
  ALLOWED_PORTS: process.env.ALLOWED_PORTS ?? '',
}
if (process.env.MODELTEST_ALLOW_PRIVATE === '1') {
  ENV.ALLOW_PRIVATE_HOSTS = 'true'
  ENV.ALLOW_ANY_PORT = 'true'
  ENV.ALLOW_HTTP = 'true'
}

/** 模拟 ESA 的 ctx(本地用不到),保留以便与线上签名一致 */
const CTX = {}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks)
}

/** 把 Node 的请求转换成标准 Request,交给边缘函数 */
async function toRequest(req, body) {
  const url = `http://${HOST}:${PORT}${req.url}`
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value)
  }
  return new Request(url, {
    method: req.method,
    headers,
    body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
  })
}

/** 把边缘函数返回的标准 Response 写回 Node 响应(支持 SSE 流式) */
async function sendResponse(res, response) {
  const headers = {}
  response.headers.forEach((value, name) => { headers[name] = value })
  if (headers['content-type']?.includes('text/event-stream')) {
    // 事件流分块下发,并关闭 keep-alive,避免浏览器把长连接收尾当成中断
    headers.connection = 'close'
  }
  res.writeHead(response.status, headers)
  if (!response.body) return res.end()

  for await (const chunk of Readable.fromWeb(response.body)) {
    if (!res.write(chunk)) {
      await new Promise(resolve => res.once('drain', resolve))
    }
  }
  res.end()
}

async function serveStatic(req, res, pathname) {
  const relative = decodeURIComponent(pathname).replace(/^\/+/, '') || 'index.html'
  const file = path.resolve(PUBLIC, relative)
  if (!file.startsWith(PUBLIC + path.sep) && file !== path.join(PUBLIC, 'index.html')) {
    res.writeHead(403).end()
    return
  }
  try {
    const info = await stat(file)
    if (info.isDirectory()) throw new Error('directory')
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not Found')
    return
  }
  res.writeHead(200, {
    'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  createReadStream(file).pipe(res)
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, `http://${HOST}:${PORT}`)

  if (pathname.startsWith('/api/')) {
    try {
      const body = await readBody(req)
      // 与 ESA 一致:fetch(request, ctx, env)
      const response = await api.fetch(await toRequest(req, body), CTX, ENV)
      await sendResponse(res, response)
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ message: error?.message || '本地预览请求失败' }))
      } else {
        res.destroy()
      }
    }
    return
  }

  await serveStatic(req, res, pathname)
})

server.on('error', error => {
  console.error(error.code === 'EADDRINUSE' ? `端口 ${PORT} 已被占用，请设置其他 PORT。` : error.message)
  process.exitCode = 1
})

server.listen(PORT, HOST, () => {
  console.log(`模型查询与对话 http://${HOST}:${server.address().port}/`)
})