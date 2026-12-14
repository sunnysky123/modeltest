/**
 * 阿里云 ESA 边缘函数:POST /api/models 与 POST /api/chat
 *
 * 前端(public/)与边缘函数(本文件)完全分离:浏览器只与本函数通信,
 * 由本函数转发到用户填写的 OpenAI 兼容地址,密钥不会写入任何静态资源。
 * 入口格式与 ESA Pages 对接:静态资源优先命中,未命中的请求进入本函数。
 * 相关文档:https://help.aliyun.com/zh/edge-security-acceleration/esa/user-guide/api-documentation/
 *
 * ⚠️ 入口签名与 Cloudflare Workers 不同(见 README「环境变量」):
 *    ESA:        fetch(request, ctx, env)
 *    Cloudflare: fetch(request, env, ctx)
 * 环境变量从第三个参数 env 读取,不要写成 Cloudflare 的参数顺序。
 *
 * 公网防护(相较于本地 Node.js 版本新增):
 * - 仅允许 http/https、禁止用户名密码、仅允许 80/443 端口
 * - 禁止回环、私网、链路本地、保留地址与内网域名(SSRF)
 * - 仅允许访问 /models、/responses、/messages、/chat/completions
 * - 限制请求体、上游响应体大小与超时;错误信息中隐去密钥
 */

const LIMIT_MODELS = 16384
const LIMIT_CHAT = 1048576
const TIMEOUT_MODELS = 28000
const TIMEOUT_CHAT = 100000
const LIMIT_UPSTREAM_TEXT = 4 * 1024 * 1024
const PROTOCOLS = ['responses', 'messages', 'chat/completions']

/** 默认域名白名单:空表示允许任意公网主机;可用 ALLOWED_HOSTS 环境变量覆盖 */
const DEFAULT_ALLOWED_HOSTS = []

/** 默认端口白名单:HTTPS 走 443,HTTP 走 80(HTTP 还需 ALLOW_HTTP);可用 ALLOWED_PORTS 覆盖 */
const DEFAULT_ALLOWED_PORTS = 'https:443,http:80'

/** 内网/保留域名后缀 */
const BLOCKED_SUFFIXES = ['localhost', 'local', 'internal', 'intranet', 'lan', 'home', 'corp', 'arpa', 'test', 'invalid', 'onion']

/** 协议默认端口:用于把空 port 归一化成实际端口 */
const DEFAULT_PORTS = { 'http:': '80', 'https:': '443' }
const TIMEOUT = Symbol('timeout')

/** 视为“开启”的环境变量取值 */
const TRUTHY = ['1', 'true', 'yes', 'on']

/**
 * 读取布尔型环境变量:只把 1/true/yes/on(不区分大小写)视为开启,
 * 未设置、空串或无法识别的值一律按关闭处理(fail-safe)。
 */
function envFlag(env, name) {
  const value = env?.[name]
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') return false
  return TRUTHY.includes(value.trim().toLowerCase())
}

/** 读取列表型环境变量:逗号或空白分隔;未设置/空值回退到默认值 */
function envList(env, name, fallback = []) {
  const value = env?.[name]
  if (typeof value !== 'string' || !value.trim()) return fallback
  return value.split(/[,\s]+/).map(item => item.trim().toLowerCase()).filter(Boolean)
}

/**
 * 解析端口白名单:逗号分隔,每项为「协议:端口」或纯端口(同时适用于 http/https)。
 * 默认 https:443,http:80;非法条目会被忽略,若最终一个都没解析出来则该协议不放开任何端口。
 */
function parseAllowedPorts(env) {
  const entries = envList(env, 'ALLOWED_PORTS', DEFAULT_ALLOWED_PORTS.split(','))
  const allowed = { 'http:': new Set(), 'https:': new Set() }
  for (const entry of entries) {
    const scoped = /^(https?):(\d{1,5})$/.exec(entry)
    if (scoped) {
      allowed[scoped[1] + ':'].add(String(Number(scoped[2])))
      continue
    }
    if (/^\d{1,5}$/.test(entry)) {
      const port = String(Number(entry))
      allowed['http:'].add(port)
      allowed['https:'].add(port)
    }
  }
  return allowed
}

/** 域名白名单匹配:支持精确域名与 `*.example.com` 通配子域(不含裸域) */
function isAllowedHost(host, allowedHosts) {
  if (!allowedHosts.length) return true
  const name = host.toLowerCase()
  return allowedHosts.some(pattern => {
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1) // 形如 ".example.com"
      return name.endsWith(suffix) && name.length > suffix.length
    }
    return name === pattern
  })
}

/** 每次请求解析一次开关,避免跨请求共享可变状态 */
function readOptions(env) {
  return {
    // 仅私有化部署/本地联调时用环境变量临时打开
    allowPrivateHosts: envFlag(env, 'ALLOW_PRIVATE_HOSTS'),
    // 仅本地联调 mock 上游(非 80/443 端口)时用环境变量临时打开
    allowAnyPort: envFlag(env, 'ALLOW_ANY_PORT'),
    // 默认只允许 HTTPS(443);本机 mock 上游是 http:// 时用环境变量临时打开
    allowHttp: envFlag(env, 'ALLOW_HTTP'),
    // 域名白名单:空表示不限
    allowedHosts: envList(env, 'ALLOWED_HOSTS', DEFAULT_ALLOWED_HOSTS),
    // 端口白名单:按协议分组
    allowedPorts: parseAllowedPorts(env),
  }
}

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(typeof data === 'string' ? data : JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    },
  })
}

function fail(status, message) {
  return jsonResponse({ message }, status)
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status })
}

/** 把 IPv4 的各种写法(127.0.0.1、127.1、0x7f000001、2130706433)统一解析为 32 位整数 */
function ipv4ToInt(host) {
  const parts = host.split('.')
  if (!parts.length || parts.length > 4) return null
  const nums = parts.map(part => {
    if (/^0x[0-9a-f]+$/i.test(part)) return parseInt(part.slice(2), 16)
    if (/^\d+$/.test(part)) return Number(part)
    return NaN
  })
  if (nums.some(n => !Number.isInteger(n) || n < 0)) return null
  if (nums.slice(0, -1).some(n => n > 255)) return null
  const last = nums[nums.length - 1]
  if (last >= 256 ** (5 - nums.length)) return null

  let value = 0
  nums.forEach((n, i) => {
    value += i === nums.length - 1 ? n : n * 256 ** (3 - i)
  })
  return value >>> 0
}

function isPrivateIPv4(host) {
  const value = ipv4ToInt(host)
  if (value === null) return true // 非法 IPv4 一律拒绝
  const a = value >>> 24
  const b = (value >>> 16) & 0xff
  return a === 0 || a === 10 || a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
}

/** 解析 IPv6 字面量为 16 字节(支持 :: 压缩与内嵌 IPv4),非法返回 null */
function ipv6ToBytes(host) {
  let addr = host.replace(/^\[|\]$/g, '').toLowerCase()
  if (addr.includes('%')) return null // 拒绝 zone id
  // 内嵌 IPv4(In-Addr 表示法)先替换成两段十六进制
  const embedded = addr.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/)
  if (embedded) {
    const value = ipv4ToInt(embedded[2])
    if (value === null) return null
    addr = `${embedded[1]}${(value >>> 16).toString(16)}:${(value & 0xffff).toString(16)}`
  }
  const halves = addr.split('::')
  if (halves.length > 2) return null
  const parse = part => (part ? part.split(':') : [])
  const head = parse(halves[0])
  const tail = halves.length === 2 ? parse(halves[1]) : []
  if (halves.length === 1 && head.length !== 8) return null
  const fill = new Array(8 - head.length - tail.length).fill('0')
  const groups = [...head, ...fill, ...tail]
  if (groups.length !== 8) return null

  const bytes = []
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null
    const n = parseInt(group, 16)
    bytes.push(n >>> 8, n & 0xff)
  }
  return bytes
}

function isPrivateIPv6(host) {
  const bytes = ipv6ToBytes(host)
  if (!bytes) return true // 非法 IPv6 一律拒绝

  const zeroPrefix = bytes.slice(0, 10).every(b => b === 0)
  const allZero = bytes.every(b => b === 0)
    const loopback = zeroPrefix && bytes.slice(10).every((b, i) => b === [0, 0, 0, 1][i])
  if (allZero || loopback) return true

    const toIPv4 = () => `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`
  // IPv4-mapped(::ffff:a.b.c.d)与 IPv4-compatible(::a.b.c.d)
  const mapped = zeroPrefix && (bytes[10] === 0xff && bytes[11] === 0xff ||
    bytes[10] === 0 && bytes[11] === 0)
    if (mapped) return isPrivateIPv4(toIPv4())

  // NAT64(64:ff9b::/96)同样可指向任意 IPv4
    const nat64Prefix = [0, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0]
    if (bytes.slice(0, 10).every((b, i) => b === nat64Prefix[i])) return isPrivateIPv4(toIPv4())

  return (bytes[0] & 0xfe) === 0xfc || // fc00::/7
    (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) || // fe80::/10
    bytes[0] === 0xff // ff00::/8
}

function isBlockedHost(host) {
  if (!host) return true
  // WHATWG URL 会给 IPv6 主机加上方括号
  if (host.startsWith('[')) return isPrivateIPv6(host)
  const ascii = host.replace(/\.$/, '').toLowerCase()
  // 纯数字/十六进制写法也可能是 IPv4(如 2130706433)
  if (/^[0-9a-fx.]+$/.test(ascii) && ipv4ToInt(ascii) !== null) return isPrivateIPv4(ascii)
  return BLOCKED_SUFFIXES.some(suffix => ascii === suffix || ascii.endsWith('.' + suffix))
}

/** 是否为 IP 字面量:ESA 的 fetch 只支持域名,线上遇到 IP 直接拒绝 */
function isIpLiteral(host) {
  if (host.startsWith('[')) return true
  return /^[0-9.]+$/.test(host) || /^0x[0-9a-f.]+$/i.test(host)
}

/** 校验并规范化上游地址,自动补全 /v1,返回拼接路径的函数 */
function resolveEndpoint(raw, options) {
  let url
  try {
    url = new URL(raw)
  } catch {
    throw httpError(400, 'API 地址格式错误')
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw httpError(400, '仅支持 HTTP 或 HTTPS 地址')
    // 默认仅允许 HTTPS;本机 mock 上游是 http:// 时用 ALLOW_HTTP 环境变量临时放开
    if (url.protocol === 'http:' && !options.allowHttp) {
      throw httpError(400, '默认仅允许 HTTPS 地址（HTTP 需用 ALLOW_HTTP 环境变量显式开启）')
    }
  if (url.username || url.password) throw httpError(400, '地址中不能包含用户名或密码')
    if (!options.allowAnyPort) {
      // 空 port 归一化成协议默认端口,这样 `https://a` 与 `https://a:443` 等价
      const port = url.port || DEFAULT_PORTS[url.protocol]
      const allowed = options.allowedPorts[url.protocol]
      if (!allowed.has(port)) {
        const label = url.protocol === 'http:' ? 'HTTP' : 'HTTPS'
        const reason = allowed.size
          ? `${label} 仅允许 ${[...allowed].join(' / ')} 端口`
          : `${label} 未开放任何端口`
        throw httpError(400, `${reason}（可用 ALLOWED_PORTS 调整）`)
    }
    }
    if (!options.allowPrivateHosts && isBlockedHost(url.hostname)) {
      throw httpError(400, '不允许访问内网、回环或保留地址')
    }
    // ESA 的 fetch 仅支持域名,IP 直连在线上不可用,提前给出明确提示
    if (!options.allowPrivateHosts && isIpLiteral(url.hostname)) {
    throw httpError(400, '边缘函数不支持用 IP 地址访问，请填写域名')
  }
    if (!isAllowedHost(url.hostname, options.allowedHosts)) {
      throw httpError(400, '该地址不在允许的域名列表中（可用 ALLOWED_HOSTS 调整）')
  }

  const base = url.pathname.replace(/\/+$/, '')
    .replace(/\/(responses|messages|chat\/completions)$/, '')
    .replace(/\/models$/, '')
  const root = base.endsWith('/v1') ? base : base + '/v1'
  url.hash = ''
  url.search = ''

  return path => {
    const copy = new URL(url.href)
    copy.pathname = root + path
    return copy
  }
}

function validateKey(value) {
  if (typeof value !== 'string' || value.length > 512) throw httpError(400, 'API Key 格式错误')
  const key = value.trim()
  if (!key || /[\r\n]/.test(key)) throw httpError(400, 'API Key 格式错误')
  return key
}

function readProtocol(value) {
  // 必须显式传 protocol:缺失或类型不对一律拒绝,不做默认补全
  if (typeof value !== 'string' || !PROTOCOLS.includes(value)) {
    throw httpError(400, '缺少或非法的 API 类型(protocol)')
  }
  return value
}

/** 读取并校验 JSON 请求体,同时限制大小 */
async function readJSON(request, limit) {
  const declared = Number(request.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > limit) throw httpError(413, '请求体过大')
  const text = await request.text()
  if (text.length > limit) throw httpError(413, '请求体过大')
  try {
    return JSON.parse(text)
  } catch {
    throw httpError(400, '无法解析请求 JSON')
  }
}

/** ESA 运行时未保证支持 AbortController,这里用 Promise.race 实现超时 */
async function upstreamFetch(url, init, timeout) {
  let timer
  const expired = new Promise(resolve => {
    timer = setTimeout(() => resolve(TIMEOUT), timeout)
  })
  try {
    const result = await Promise.race([
      fetch(url.href, { ...init, redirect: 'manual' }).catch(error => ({ error })),
      expired,
    ])
    if (result === TIMEOUT) throw httpError(504, '上游响应超时，请稍后重试')
    if (result?.error) throw httpError(502, '无法连接上游服务，请检查地址与网络')
    return result
  } finally {
    clearTimeout(timer)
  }
}

/** 读取上游响应,限制大小,并隐去回显的密钥 */
async function readUpstream(response, key) {
  let text
  try {
    text = await response.text()
  } catch {
    throw httpError(502, '上游响应读取失败')
  }
  if (text.length > LIMIT_UPSTREAM_TEXT) throw httpError(502, '上游响应过大')
  return text.split(key).join('[已隐藏]')
}

function upstreamMessage(text) {
  const raw = text.trim()
  if (!raw || raw.startsWith('<')) return '接口未提供错误详情'
  try {
    const data = JSON.parse(raw)
    const err = data?.error ?? data
    const detail = [err?.message, err?.param, err?.code, data?.detail, err]
      .filter(value => typeof value === 'string' && value.trim())
      .join(' · ')
    return (detail || '接口未提供错误详情').slice(0, 800)
  } catch {
    return raw.slice(0, 800)
  }
}

function authHeaders(protocol, key, withBody) {
  const headers = { Accept: withBody ? 'text/event-stream, application/json' : 'application/json' }
  if (protocol === 'messages') {
    headers['x-api-key'] = key
    headers['anthropic-version'] = '2023-06-01'
  } else {
    headers.Authorization = `Bearer ${key}`
  }
  if (withBody) headers['Content-Type'] = 'application/json'
  return headers
}

async function serveModels(input, options) {
  const withPath = resolveEndpoint(input.url, options)
  const key = validateKey(input.key)
  const protocol = readProtocol(input.protocol)
  const response = await upstreamFetch(
    withPath('/models'),
    { method: 'GET', headers: authHeaders(protocol, key, false) },
    TIMEOUT_MODELS
  )
  if (!response.ok) {
    return fail(response.status, `上游 /models · ${upstreamMessage(await readUpstream(response, key))}`)
  }
  return jsonResponse(await readUpstream(response, key))
}

async function serveChat(input, options) {
  const withPath = resolveEndpoint(input.url, options)
  const key = validateKey(input.key)
  const protocol = readProtocol(input.protocol)
  const { model, messages } = input
  const valid = typeof model === 'string' && model.trim() && Array.isArray(messages) &&
    messages.length % 2 === 1 &&
    messages.every((m, i) => m?.role === (i % 2 ? 'assistant' : 'user') &&
      typeof m.content === 'string' && m.content.trim())
  if (!valid) throw httpError(400, '模型 ID 或消息列表格式错误')

  const stream = input.stream !== false
  const payload = protocol === 'responses'
    ? { model, input: messages, store: false, stream }
    : { model, messages, stream }
  if (protocol === 'messages') payload.max_tokens = 4096

  const response = await upstreamFetch(
    withPath('/' + protocol),
    { method: 'POST', headers: authHeaders(protocol, key, true), body: JSON.stringify(payload) },
    TIMEOUT_CHAT
  )
  if (!response.ok) {
    return fail(response.status, `上游 /${protocol} · ${upstreamMessage(await readUpstream(response, key))}`)
  }
  if (stream && response.headers.get('content-type')?.includes('text/event-stream')) {
    return new Response(response.body, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    })
  }
  return jsonResponse(await readUpstream(response, key))
}

const ROUTES = { '/api/models': serveModels, '/api/chat': serveChat }

export default {
  /**
   * ESA 的签名是 fetch(request, ctx, env);
   * Cloudflare Workers 是 fetch(request, env, ctx) —— 不要照搬 Cloudflare 的写法。
   */
  async fetch(request, ctx, env) {
    const url = new URL(request.url)
    const route = url.pathname.replace(/\/+$/, '')
    const options = readOptions(env)

    /* 同源部署无需 CORS,仅在预检时显式声明 */
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': url.origin,
          'access-control-allow-methods': 'POST,OPTIONS',
          'access-control-allow-headers': 'content-type',
          'access-control-max-age': '86400',
        },
      })
    }
    const handler = ROUTES[route]
    if (!handler) return fail(404, 'Not Found')
    if (request.method !== 'POST') return jsonResponse({ message: 'Method Not Allowed' }, 405, { allow: 'POST' })
    if (!request.headers.get('content-type')?.includes('application/json')) {
      return fail(415, '请求需使用 application/json')
    }

    const chat = route === '/api/chat'
    let input
    try {
      input = await readJSON(request, chat ? LIMIT_CHAT : LIMIT_MODELS)
    } catch (error) {
      return fail(error.status ?? 400, error.message)
    }
    try {
      return await handler(input, options)
    } catch (error) {
      return fail(error.status ?? 500, error.message || '请求失败')
    }
  },
}