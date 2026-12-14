/**
 * 与边缘函数 functions/api.js 通信的唯一入口。
 * 浏览器只请求同源的 /api/models 与 /api/chat,不再直接连接第三方接口。
 */

const MODEL_TIMEOUT = 30000
const CHAT_TIMEOUT = 120000

/** 校验并规范化用户填写的地址(去掉已输入的端点后缀,由边缘函数补 /v1) */
export function normalizeBase(value) {
  const url = new URL(String(value).trim())
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('请使用不含用户名和密码的 HTTP 或 HTTPS 地址。')
  }
  url.pathname = url.pathname.replace(/\/+$/, '')
    .replace(/\/(responses|messages|chat\/completions)$/, '')
    .replace(/\/models$/, '')
  url.hash = ''
  url.search = ''
  return url.href
}

async function postJSON(path, payload, timeout, signal) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort)
  try {
    return await fetch(path, {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    if (controller.signal.aborted) throw new Error('请求超时，请稍后重试。')
    throw new Error('网络异常，请检查连接后重试。')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

async function readError(response, hints) {
  const detail = await response.json().catch(() => null)
  return new Error(`HTTP ${response.status} · ${detail?.message || hints[response.status] || '接口请求失败。'}`)
}

const MODEL_HINTS = {
  400: '请检查填写的地址。',
  401: '请检查 API Key。',
  403: '请检查密钥权限。',
  404: '请检查 API 地址。',
  429: '请求过于频繁，请稍后再试。',
  502: '无法连接模型接口，请检查地址与网络。',
  504: '模型接口响应超时，请稍后重试。',
}

const CHAT_HINTS = {
  400: '请检查模型与会话内容。',
  401: '请检查密钥和端点。',
  404: '未找到模型或端点。',
  413: '对话过长，请清空后重试。',
  429: '请稍后重试。',
  502: '无法连接模型接口，请检查地址与网络。',
  504: '等待回复超时。',
}

export async function requestModels({ base, key, protocol }) {
  const response = await postJSON('/api/models', { url: base, key, protocol }, MODEL_TIMEOUT)
  if (!response.ok) throw await readError(response, MODEL_HINTS)
  return response.json()
}

export async function requestChat({ base, key, protocol, model, messages, stream }, signal) {
  const response = await postJSON(
    '/api/chat',
    { url: base, key, protocol, model, messages, stream },
    CHAT_TIMEOUT,
    signal
  )
  if (!response.ok) throw await readError(response, CHAT_HINTS)
  return response
}