/**
 * 本地联调用的 OpenAI 兼容上游(仅测试用,不参与线上部署)。
 * - 直接运行: node tools/mock-upstream.js [port]
 * - 作为模块: createMockUpstream() 返回未监听的 http.Server
 */

import http from 'node:http'

export const MODELS = {
  data: [
    { id: 'mock-chat', context_length: 128000, max_output_tokens: 4096, capabilities: { vision: true } },
    { id: 'mock-vision', context_window: 32000, max_completion_tokens: 2048, input_modalities: ['text', 'image'] },
    {
      id: 'gateway-vision',
      context_length: 1000000,
      max_tokens: 384000,
      supports_image_in: true,
      capabilities: null,
      gateway: {
        modalities: { input: ['text', 'image'], output: ['text'] },
        limits: { context_window_tokens: 1000000, max_output_tokens: 384000 },
      },
    },
    { id: 'bad-entry', context_length: 'unknown' },
    { id: '' },
  ],
}

function json(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(typeof data === 'string' ? data : JSON.stringify(data))
}

function sse(res, frames) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  let i = 0
  const tick = () => {
    if (i >= frames.length) return res.end()
    res.write(frames[i++])
    setTimeout(tick, 30)
  }
  tick()
}

function read(req) {
  return new Promise(resolve => {
    let data = ''
    req.on('data', chunk => (data += chunk))
    req.on('end', () => resolve(data))
  })
}

export function createMockUpstream() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const auth = req.headers.authorization || req.headers['x-api-key'] || ''
    if (!auth.includes('sk-test')) return json(res, 401, { error: { message: `invalid key: ${auth}` } })

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      if (url.search) return json(res, 418, { message: 'unexpected query' })
      return json(res, 200, MODELS)
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const body = JSON.parse(await read(req))
      if (body.stream) {
        return sse(res, [
          'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
          'data: [DONE]\n\n',
        ])
      }
      return json(res, 200, { choices: [{ message: { role: 'assistant', content: '你好' } }] })
    }
    if (req.method === 'POST' && url.pathname === '/v1/responses') {
      const body = JSON.parse(await read(req))
      if (!body.stream) return json(res, 200, { output: [{ content: [{ type: 'output_text', text: '响应结果' }] }] })
      return sse(res, [
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"流式"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{}}\n\n',
      ])
    }
    if (req.method === 'POST' && url.pathname === '/v1/messages') {
      return json(res, 401, { type: 'error', error: { message: 'bad key ' + auth } })
    }
    json(res, 404, { message: `no route ${req.method} ${url.pathname}` })
  })
}

if (process.argv[1]?.endsWith('mock-upstream.js')) {
  const port = Number(process.argv[2] || 9911)
  createMockUpstream().listen(port, '127.0.0.1', () => {
    console.log(`mock upstream http://127.0.0.1:${port}`)
  })
}