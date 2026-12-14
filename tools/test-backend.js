/**
 * 边缘函数测试:自启 mock 上游,验证转发、SSE 透传、防滥用与错误脱敏。
 * 用法:node tools/test-backend.js
 *
 * 注意:ESA 的入口签名是 fetch(request, ctx, env),环境变量从 env 读取,
 * 所以这里通过第三个参数控制开关(Cloudflare 是 fetch(request, env, ctx))。
 */
import http from 'node:http'
import assert from 'node:assert/strict'
import { createMockUpstream } from './mock-upstream.js'
import api from '../functions/api.js'

/* 启动 mock 上游,拿到随机端口 */
const upstream = createMockUpstream()
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
const BASE = `http://127.0.0.1:${upstream.address().port}/v1`

const ENV_GUARDED = {}
const ENV_LOCAL = { ALLOW_PRIVATE_HOSTS: '1', ALLOW_ANY_PORT: 'true', ALLOW_HTTP: 'true' }

/* 把边缘函数挂到一个本地服务上,/guarded/* 用默认(受限)环境变量 */
const proxy = http.createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks)
  const headers = new Headers(Object.entries(req.headers).filter(([, value]) => value !== undefined))
  const guarded = req.url.startsWith('/guarded/')
  const pathname = guarded ? req.url.slice(8) : req.url
  const response = await api.fetch(
    new Request(`http://localhost${pathname}`, { method: req.method, headers, body }),
    {},
    guarded ? ENV_GUARDED : ENV_LOCAL
  )
  const out = {}
  response.headers.forEach((value, name) => (out[name] = value))
  res.writeHead(response.status, out)
  if (!response.body) return res.end()
  for await (const chunk of response.body) res.write(chunk)
  res.end()
})
await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${proxy.address().port}`

const post = (route, body, headers = {}) => fetch(origin + route, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
})

const useGuarded = route => `/guarded${route}`

async function check(name, fn) {
  try {
    await fn()
    console.log(`PASS  ${name}`)
  } catch (error) {
    console.log(`FAIL  ${name}\n      ${error.message}`)
    process.exitCode = 1
  }
}

await check('models 转发并透传上游 JSON', async () => {
  const res = await post('/api/models', { url: BASE, key: 'sk-test', protocol: 'responses' })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).data.length, 4)
})

await check('models 自动补全 /v1', async () => {
  const root = BASE.replace(/\/v1$/, '')
  assert.equal((await post('/api/models', { url: root, key: 'sk-test', protocol: 'responses' })).status, 200)
})

await check('models 去掉已填写的端点后缀', async () => {
  for (const suffix of ['/v1/models', '/v1/chat/completions', '/v1/responses', '/v1/messages']) {
    const res = await post('/api/models', { url: BASE.replace(/\/v1$/, '') + suffix, key: 'sk-test', protocol: 'responses' })
    assert.equal(res.status, 200, suffix)
  }
})

await check('上游 401 透传且密钥脱敏', async () => {
  const res = await post('/api/models', { url: BASE, key: 'sk-wrong-secret', protocol: 'responses' })
  assert.equal(res.status, 401)
  const { message } = await res.json()
  assert.ok(message.startsWith('上游 /models'), message)
  assert.ok(!message.includes('sk-wrong-secret'), '密钥泄漏: ' + message)
})

await check('messages 协议使用 x-api-key', async () => {
  assert.equal((await post('/api/models', { url: BASE, key: 'sk-test', protocol: 'messages' })).status, 200)
})

await check('chat 非流式返回完整文本', async () => {
  const res = await post('/api/chat', {
    url: BASE, key: 'sk-test', protocol: 'chat/completions', model: 'mock-chat',
    messages: [{ role: 'user', content: '你好' }], stream: false,
  })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).choices[0].message.content, '你好')
})

await check('chat 流式透传 SSE', async () => {
  const res = await post('/api/chat', {
    url: BASE, key: 'sk-test', protocol: 'chat/completions', model: 'mock-chat',
    messages: [{ role: 'user', content: '你好' }], stream: true,
  })
  assert.equal(res.status, 200)
  assert.ok(res.headers.get('content-type').includes('text/event-stream'))
  assert.ok((await res.text()).includes('[DONE]'))
})

await check('responses 流式透传 SSE', async () => {
  const res = await post('/api/chat', {
    url: BASE, key: 'sk-test', protocol: 'responses', model: 'mock-chat',
    messages: [{ role: 'user', content: 'hi' }], stream: true,
  })
  assert.equal(res.status, 200)
  assert.ok((await res.text()).includes('response.completed'))
})

await check('messages 协议转发到 /v1/messages', async () => {
  const res = await post('/api/chat', {
    url: BASE, key: 'sk-test', protocol: 'messages', model: 'mock-chat',
    messages: [{ role: 'user', content: 'hi' }], stream: false,
  })
  assert.equal(res.status, 401)
})

await check('非法 protocol / 消息列表被拒', async () => {
  const protocol = await post('/api/chat', { url: BASE, key: 'sk-test', protocol: 'davinci', model: 'x', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(protocol.status, 400)
  for (const item of [{ messages: [] }, { messages: [{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }] }, { messages: [{ role: 'user', content: '  ' }] }]) {
    const res = await post('/api/chat', { url: BASE, key: 'sk-test', protocol: 'responses', model: 'm', ...item })
    assert.equal(res.status, 400, JSON.stringify(item))
  }
})

await check('缺失 protocol 一律拒绝且不转发', async () => {
  for (const route of ['/api/models', '/api/chat']) {
    const body = { url: BASE, key: 'sk-test' }
    if (route === '/api/chat') Object.assign(body, { model: 'mock-chat', messages: [{ role: 'user', content: 'hi' }] })
    const res = await post(route, body)
    assert.equal(res.status, 400, `${route} -> ${res.status}`)
        const { message } = await res.json()
        assert.match(message, /protocol/, `${route}: ${message}`)
  }
  // 非字符串 / null 同样视为缺失
  for (const protocol of [null, '', 1, {}]) {
    const res = await post('/api/models', { url: BASE, key: 'sk-test', protocol })
    assert.equal(res.status, 400, JSON.stringify(protocol))
  }
})

await check('线上版本拒绝非法地址', async () => {
  const cases = [
    'ftp://example.com/v1', 'https://user:pass@example.com/v1', 'file:///etc/passwd',
    'http://127.0.0.1', 'http://127.1', 'http://2130706433', 'http://0x7f000001',
    'http://localhost', 'http://[::1]', 'http://10.0.0.1', 'http://172.16.0.1',
    'http://192.168.1.1', 'http://169.254.169.254', 'http://[::ffff:127.0.0.1]',
    'http://[64:ff9b::7f00:1]', 'http://foo.internal', 'http://0.0.0.0',
    'https://api.example.com:8443', 'http://api.example.com:8080',
  ]
  for (const url of cases) {
    const res = await post(useGuarded('/api/models'), { url, key: 'sk-test', protocol: 'responses' })
    assert.equal(res.status, 400, `${url} -> ${res.status}`)
  }
})

await check('默认仅允许 HTTPS(HTTP 地址被拒)', async () => {
  const body = { key: 'sk-test', protocol: 'responses' }
  for (const url of [
    'http://api.example.com/v1',
    'http://api.example.com:80/v1',
    'http://8.8.8.8/v1',
  ]) {
    const res = await post(useGuarded('/api/models'), { ...body, url })
    assert.equal(res.status, 400, url)
    assert.match((await res.json()).message, /HTTPS/, url)
  }
  // HTTPS 通过协议校验(随后才会因网络原因失败)
  const https = await post(useGuarded('/api/models'), { ...body, url: 'https://api.invalid-domain-for-test.example/v1' })
  assert.doesNotMatch((await https.clone().json()).message ?? '', /HTTPS/)
})

await check('ALLOW_HTTP 环境变量可放开 HTTP', async () => {
  const body = { url: 'http://api.example.com/v1', key: 'sk-test', protocol: 'responses' }
  const guarded = await post(useGuarded('/api/models'), body)
  assert.equal(guarded.status, 400)
  assert.match((await guarded.json()).message, /HTTPS/)

  const relaxed = await api.fetch(new Request('http://localhost/api/models', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), {}, { ALLOW_HTTP: 'true' })
  // 校验通过后才可能因网络失败,不应再是「仅允许 HTTPS」
  assert.doesNotMatch((await relaxed.json()).message ?? '', /HTTPS/)
})

await check('线上版本拒绝 IP 直连(ESA fetch 限制)', async () => {
  for (const url of ['https://[2400:3200::1]/v1']) {
    const res = await post(useGuarded('/api/models'), { url, key: 'sk-test', protocol: 'responses' })
    assert.equal(res.status, 400, url)
    assert.match((await res.json()).message, /IP/)
  }
})

await check('线上版本放行公网域名(校验通过后连接失败)', async () => {
  const res = await post(useGuarded('/api/models'), { url: 'https://api.invalid-domain-for-test.example/v1', key: 'sk-test', protocol: 'responses' })
  assert.notEqual(res.status, 400, await res.clone().text())
})

await check('ALLOW_PRIVATE_HOSTS 环境变量可放开内网限制', async () => {
  const body = { url: BASE, key: 'sk-test', protocol: 'chat/completions', model: 'mock-chat', messages: [{ role: 'user', content: 'hi' }], stream: false }
  const guarded = await post(useGuarded('/api/chat'), body)
  assert.equal(guarded.status, 400, '默认(env 为空)应拒绝内网地址')

  const relaxed = await post('/api/chat', body)
  assert.equal(relaxed.status, 200, await relaxed.clone().text())

  // 只有 ALLOW_PRIVATE_HOSTS + ALLOW_HTTP 而不给 ALLOW_ANY_PORT:端口仍受限
  const portOnly = await api.fetch(new Request('http://localhost/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), {}, { ALLOW_PRIVATE_HOSTS: 'true', ALLOW_HTTP: 'true' })
  assert.equal(portOnly.status, 400)
  assert.match((await portOnly.json()).message, /端口/)

  // 非白名单取值一律视为关闭
  for (const value of ['0', 'false', 'no', 'off', '', 'maybe']) {
    const res = await api.fetch(new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }), {}, { ALLOW_PRIVATE_HOSTS: value, ALLOW_ANY_PORT: value, ALLOW_HTTP: value })
    assert.equal(res.status, 400, `ALLOW_PRIVATE_HOSTS=${JSON.stringify(value)} 不应放开`)
  }
})

await check('ALLOWED_PORTS / ALLOWED_HOSTS 环境变量生效', async () => {
  const call = (env, body) => api.fetch(new Request('http://localhost/api/models', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), {}, env)
  const body = key => ({ key: 'sk-test', protocol: 'responses', ...key })
  const messageOf = async res => (await res.clone().json()).message ?? ''

  // 默认端口白名单:HTTPS 只允许 443
  const defaultPort = await call({}, body({ url: 'https://api.example.com:8443/v1' }))
  assert.equal(defaultPort.status, 400)
  assert.match(await messageOf(defaultPort), /ALLOWED_PORTS/)

  // ALLOWED_PORTS 追加 8443 后放行(随后才会因网络失败)
  const customPort = await call({ ALLOWED_PORTS: 'https:443, https:8443' }, body({ url: 'https://api.example.com:8443/v1' }))
  assert.doesNotMatch(await messageOf(customPort), /ALLOWED_PORTS/)

  // 纯端口写法同时适用于 http/https
  const sharedPort = await call({ ALLOWED_PORTS: '443,8443' }, body({ url: 'https://api.example.com:8443/v1' }))
  assert.doesNotMatch(await messageOf(sharedPort), /ALLOWED_PORTS/)

  // 不相关协议不会被误放行
  const wrongScheme = await call({ ALLOWED_PORTS: 'http:8080' }, body({ url: 'https://api.example.com:8443/v1' }))
  assert.equal(wrongScheme.status, 400)
  assert.match(await messageOf(wrongScheme), /ALLOWED_PORTS/)

  // 默认 ALLOWED_HOSTS 为空 = 不限域名
  const anyHost = await call({}, body({ url: 'https://any-host.example.net/v1' }))
  assert.doesNotMatch(await messageOf(anyHost), /ALLOWED_HOSTS/)

  // ALLOWED_HOSTS 为精确域名时,其它域名被拒
  const listed = await call({ ALLOWED_HOSTS: 'api.example.com' }, body({ url: 'https://api.example.com/v1' }))
  assert.doesNotMatch(await messageOf(listed), /ALLOWED_HOSTS/)
  const notListed = await call({ ALLOWED_HOSTS: 'api.example.com' }, body({ url: 'https://other.example.com/v1' }))
  assert.equal(notListed.status, 400)
  assert.match(await messageOf(notListed), /ALLOWED_HOSTS/)

  // `*.example.com` 匹配子域但不匹配裸域
  const wildcardSub = await call({ ALLOWED_HOSTS: '*.example.com' }, body({ url: 'https://api.example.com/v1' }))
  assert.doesNotMatch(await messageOf(wildcardSub), /ALLOWED_HOSTS/)
  const wildcardBare = await call({ ALLOWED_HOSTS: '*.example.com' }, body({ url: 'https://example.com/v1' }))
  assert.equal(wildcardBare.status, 400)
  assert.match(await messageOf(wildcardBare), /ALLOWED_HOSTS/)

  // 大小写与多余空白不影响匹配
  const messy = await call({ ALLOWED_HOSTS: ' API.Example.COM , *.Example.Org ' }, body({ url: 'https://api.example.com/v1' }))
  assert.doesNotMatch(await messageOf(messy), /ALLOWED_HOSTS/)
})

  await check('错误 content-type / 方法 / 路由', async () => {
  assert.equal((await fetch(origin + '/api/models', { method: 'POST', body: '{}' })).status, 415)
  assert.equal((await post('/api/nope', {})).status, 404)
  assert.equal((await fetch(origin + '/api/models')).status, 405)
  assert.equal((await fetch(origin + '/api/models', { method: 'OPTIONS' })).status, 204)
})

await check('超大请求体被拒 (413)', async () => {
  const res = await post('/api/models', { url: BASE, key: 'k', pad: 'x'.repeat(20000) })
  assert.equal(res.status, 413)
})

await check('无法解析的 JSON 被拒 (400)', async () => {
  const res = await post('/api/models', 'not-json')
  assert.equal(res.status, 400)
})

upstream.close()
proxy.close()