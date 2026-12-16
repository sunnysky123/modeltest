/**
 * 前端模块的单元测试(仅用 Node.js 内置的 Response / ReadableStream 模拟浏览器环境)。
 * 用法:node tools/test-client.js
 */
import assert from 'node:assert/strict'
import { fullText, readAnswer } from '../public/js/stream.js'
import { describe, normalizeModels } from '../public/js/models.js'
import { normalizeBase } from '../public/js/api.js'

function sseResponse(chunks, delay = 0) {
  const stream = new ReadableStream({
    async start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(new TextEncoder().encode(chunk))
        if (delay) await new Promise(resolve => setTimeout(resolve, delay))
      }
      controller.close()
    },
  })
  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
}

async function check(name, fn) {
  try {
    await fn()
    console.log(`PASS  ${name}`)
  } catch (error) {
    console.log(`FAIL  ${name}\n      ${error.stack || error.message}`)
    process.exitCode = 1
  }
}

await check('Chat 流式增量解析', async () => {
  const parts = []
  const text = await readAnswer(
    sseResponse([
      'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
      'data: [DONE]\n\n',
    ]),
    partial => parts.push(partial)
  )
  assert.equal(text, '你好')
  assert.deepEqual(parts, ['你', '你好'])
})

await check('Responses 流式解析(event + type)', async () => {
  const text = await readAnswer(
    sseResponse([
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"流式"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{}}\n\n',
    ]),
    () => {}
  )
  assert.equal(text, '流式')
})

await check('消息被拆分到多个 TCP 分片也能解析', async () => {
  const text = await readAnswer(
    sseResponse(['data: {"choice', 's":[{"delta":{"content":"半"}}]}\n', '\ndata: {"choices":[{"delta":{"content":"句"}}]}\n\ndata: [DONE]\n\n']),
    () => {}
  )
  assert.equal(text, '半句')
})

await check('Anthropic Messages 流式解析', async () => {
  const text = await readAnswer(
    sseResponse([
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"Anthropic"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]),
    () => {}
  )
  assert.equal(text, 'Anthropic')
})

await check('非流式 JSON 响应', async () => {
  const res = new Response(JSON.stringify({ choices: [{ message: { content: '完整' } }] }), {
    headers: { 'content-type': 'application/json' },
  })
  assert.equal(await readAnswer(res, () => {}), '完整')
})

await check('上游错误帧抛出可读信息', async () => {
  await assert.rejects(
    readAnswer(sseResponse(['data: {"type":"error","error":{"message":"限流"}}\n\n']), () => {}),
    /限流/
  )
})

await check('流提前中断时报错', async () => {
  await assert.rejects(readAnswer(sseResponse(['data: {"choices":[{"delta":{"content":"x"}}]}\n\n']), () => {}), /中断/)
})

await check('注释帧被忽略', async () => {
  const text = await readAnswer(
    sseResponse([': ping\n\n', 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n']),
    () => {}
  )
  assert.equal(text, 'ok')
})

await check('fullText 覆盖三种端点结构', async () => {
  assert.equal(fullText({ choices: [{ message: { refusal: '拒绝' } }] }), '拒绝')
  assert.equal(fullText({ output_text: '直接' }), '直接')
  assert.equal(fullText({ content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }] }), 'A\nB')
})

await check('模型字段归一与图片识别', async () => {
  const [chat, vision, bad] = normalizeModels({
    data: [
      { id: 'chat', context_length: 128000, max_tokens: 4096, supports_vision: true },
      { id: 'vision', architecture: { input_modalities: ['text', 'image'] } },
      { id: 'bad' },
    ],
  })
  assert.equal(describe(chat).context, '128,000 tokens')
  assert.equal(describe(chat).output, '4,096 tokens')
  assert.equal(describe(chat).vision, '支持图片输入')
  assert.equal(describe(vision).vision, '支持图片输入')
  assert.equal(describe(bad).context, '接口未提供')
})

await check('网关字段识别图片能力', async () => {
  const [flag, modalities] = normalizeModels({
    data: [
      { id: 'flag', capabilities: null, supports_image_in: true },
      {
        id: 'modalities',
        capabilities: null,
        gateway: { modalities: { input: ['text', 'image'], output: ['text'] } },
      },
    ],
  })
  assert.equal(describe(flag).vision, '支持图片输入')
  assert.equal(describe(modalities).vision, '支持图片输入')
})

await check('模型数组缺失或全部无效时报错', async () => {
  assert.throws(() => normalizeModels({}), /data/)
  assert.throws(() => normalizeModels({ data: [{ id: '' }] }), /模型 ID/)
})

await check('地址规范化补全 /v1', async () => {
  assert.equal(normalizeBase('https://api.example.com/v1'), 'https://api.example.com/v1')
  assert.equal(normalizeBase('https://api.example.com/'), 'https://api.example.com/')
  assert.equal(normalizeBase('https://api.example.com/v1/chat/completions'), 'https://api.example.com/v1')
  assert.equal(normalizeBase('https://api.example.com/v1/models?x=1'), 'https://api.example.com/v1')
  assert.throws(() => normalizeBase('ftp://api.example.com'), /HTTP/)
  assert.throws(() => normalizeBase('https://user:pass@api.example.com'), /用户名/)
})