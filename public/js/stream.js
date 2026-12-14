/**
 * 统一解析三种端点返回的完整结果(非流式响应,或流结束时的兜底)
 */
export function fullText(data) {
  const message = data?.choices?.[0]?.message
  if (message) return message.content || message.refusal
  const blocks = data?.content || data?.output?.flatMap(item => item.content || [])
  return data?.output_text || blocks
    ?.filter(block => ['text', 'output_text', 'refusal'].includes(block.type))
    .map(block => block.text || block.refusal)
    .join('\n')
}

const DONE = '[DONE]'
const DRAIN_TIMEOUT = 1200

/** 部分中转会发送非 JSON 的注释帧,解析失败时按无内容处理 */
function parseFrameData(raw) {
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

/** 丢弃剩余尾帧;上游迟迟不结束时主动断开,避免请求一直挂着 */
async function drain(reader) {
  try {
    while (true) {
      const next = await Promise.race([
        reader.read(),
        new Promise(resolve => setTimeout(() => resolve(null), DRAIN_TIMEOUT)),
      ])
      if (next === null) {
        // 上游保持长连接:数据已完整,主动结束即可
        await reader.cancel().catch(() => {})
        return
      }
      if (next.done) return
    }
  } catch {
    /* 忽略尾帧错误 */
  }
}

/**
 * 读取对话响应:SSE 逐帧增量回调,普通 JSON 一次性返回完整文本。
 * @param {Response} response 边缘函数返回的响应
 * @param {(partial: string) => void} onPartial 增量文本回调
 * @returns {Promise<string>} 完整文本
 */
export async function readAnswer(response, onPartial) {
  const type = response.headers.get('content-type') ?? ''
  if (!type.includes('text/event-stream') || !response.body) {
    return fullText(await response.json())
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let text = ''
  let finished = false

  const flush = frame => {
    const lines = frame.split(/\r?\n/)
    const raw = lines
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5))
      .join('\n')
      .trim()
    if (!raw) return
    if (raw === DONE) {
      finished = true
      return
    }
    const data = parseFrameData(raw)
    const eventName = lines.find(line => line.startsWith('event:'))?.slice(6).trim()
    const eventType = data.type || eventName

    if (eventType === 'error' || eventType === 'response.failed' || data.error) {
      throw new Error(data.error?.message || data.response?.error?.message || data.message || '流式请求失败')
    }
    if (eventType === 'response.incomplete') throw new Error('回复未完成，请缩短对话后重试。')
    if (eventType === 'response.completed') {
      text = text || fullText(data.response || {})
      finished = true
      return
    }
    if (eventType === 'message_stop') {
      finished = true
      return
    }

    const chatDelta = data.choices?.[0]?.delta
    let delta = chatDelta?.content || chatDelta?.refusal
    if (eventType === 'response.output_text.delta' || eventType === 'response.refusal.delta') delta = data.delta
    if (eventType === 'content_block_delta') delta = data.delta?.text
    if (eventType === 'content_block_start') delta = data.content_block?.text
    if (typeof delta === 'string' && delta) {
      text += delta
      onPartial(text)
    }
  }

  try {
    while (!finished) {
      const { value, done } = await reader.read()
      buffer += done ? '\n\n' : decoder.decode(value, { stream: true })
      const frames = buffer.split(/\r?\n\r?\n/)
      buffer = frames.pop() ?? ''
      for (const frame of frames) flush(frame)
      if (done) break
    }
    if (!finished) throw new Error('流式连接提前中断，请重试。')
    await drain(reader)
    return text
  } finally {
    reader.releaseLock()
  }
}