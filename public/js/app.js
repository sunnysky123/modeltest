import { normalizeBase, requestModels, requestChat } from './api.js'
import { normalizeModels, describe } from './models.js'
import { readAnswer } from './stream.js'
import { initTheme } from './theme.js'
import { copyText } from './clipboard.js'

const $ = id => document.getElementById(id)

const ui = {
  base: $('base'),
  key: $('key'),
  submit: $('submit'),
  hint: $('hint'),
  filter: $('filter'),
  count: $('count'),
  message: $('message'),
  picker: $('picker'),
  chosen: $('chosen'),
  copy: $('copy'),
  context: $('context-size'),
  output: $('output-size'),
  vision: $('vision-support'),
  raw: $('raw'),
  json: $('json'),
  protocol: $('protocol'),
  stream: $('stream'),
  thread: $('thread'),
  current: $('current'),
  clear: $('clear'),
  compose: $('compose'),
  draft: $('draft'),
  send: $('send'),
  notice: $('notice'),
}

initTheme($('theme'))

let models = []
let selected = ''
let turns = []
let pending = null

/* —— 渲染 —— */

function message(text, error = false) {
  ui.message.hidden = !text
  ui.message.textContent = text
  ui.message.classList.toggle('error', error)
}

function bubble(role, text) {
  const item = document.createElement('p')
  item.className = role
  item.textContent = text
  ui.thread.append(item)
  scrollThread()
  return item
}

function scrollThread() {
  ui.thread.scrollTop = ui.thread.scrollHeight
}

function setBusy(busy) {
  for (const control of [ui.base, ui.key, ui.submit]) control.disabled = busy
}

function setComposerEnabled(enabled) {
  ui.draft.disabled = ui.send.disabled = ui.clear.disabled = !enabled
}

function resetChat() {
  pending?.abort()
  pending = null
  turns = []
  ui.thread.replaceChildren()
  ui.draft.value = ''
  ui.notice.textContent = ''
  setComposerEnabled(Boolean(selected))
  ui.current.textContent = selected || '请先获取模型列表'
}

function resetModels() {
  selected = ''
  resetChat()
  models = []
  ui.chosen.replaceChildren()
  ui.picker.hidden = true
  ui.filter.hidden = ui.raw.hidden = true
  ui.raw.open = false
  ui.filter.value = ui.json.textContent = ui.count.textContent = ''
  ui.copy.disabled = true
  renderSpecs()
  message('请获取模型列表，然后从下拉列表中选择模型。')
}

function renderSpecs() {
  const spec = describe(models.find(item => item.id === selected))
  ui.context.textContent = spec.context
  ui.output.textContent = spec.output
  ui.vision.textContent = spec.vision
}

function render() {
  const term = ui.filter.value.trim().toLowerCase()
  const matches = models.filter(model => model.id.toLowerCase().includes(term))
  ui.count.textContent = term ? `${matches.length} / ${models.length}` : `共 ${models.length} 个`
  ui.filter.hidden = !models.length
  message(matches.length ? '' : term ? '没有匹配的模型。' : '接口未返回可用模型。')
  ui.picker.hidden = !matches.length

  ui.chosen.replaceChildren(...matches.map(({ id }) => new Option(id, id)))
  ui.chosen.value = selected
  if (ui.chosen.selectedIndex < 0 && matches.length) {
    const placeholder = new Option('请选择匹配的模型', '')
    placeholder.disabled = placeholder.selected = true
    ui.chosen.prepend(placeholder)
  }
  ui.copy.disabled = !ui.chosen.value
  ui.copy.textContent = '复制 ID'
  renderSpecs()
}

/* —— 事件 —— */

ui.chosen.addEventListener('change', () => {
  selected = ui.chosen.value
  resetChat()
  renderSpecs()
  ui.copy.disabled = false
  ui.draft.focus()
})

ui.base.addEventListener('input', resetModels)
ui.key.addEventListener('input', resetModels)
ui.clear.addEventListener('click', resetChat)
ui.protocol.addEventListener('change', resetChat)
ui.filter.addEventListener('input', render)

ui.draft.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    ui.compose.requestSubmit()
  }
})

ui.copy.addEventListener('click', async () => {
  const id = selected
  if (!id) return
  if (!await copyText(id) || id !== selected) {
    ui.copy.textContent = '请手动复制'
    return
  }
  ui.copy.textContent = '已复制'
  setTimeout(() => {
    if (id === selected) ui.copy.textContent = '复制 ID'
  }, 1400)
})

ui.compose.addEventListener('submit', async event => {
  event.preventDefault()
  const content = ui.draft.value.trim()
  if (pending || !selected || !content) return

  const controller = pending = new AbortController()
  const messages = [...turns, { role: 'user', content }]
  let base
  try {
    base = normalizeBase(ui.base.value)
  } catch (error) {
    ui.notice.textContent = error.message
    return
  }

  const sent = bubble('user', content)
  let answer
  ui.draft.value = ''
  ui.draft.disabled = ui.send.disabled = true
  ui.notice.textContent = '正在等待回复…'

  try {
    const response = await requestChat({
      base,
      key: ui.key.value.trim(),
      protocol: ui.protocol.value,
      model: selected,
      messages,
      stream: ui.stream.checked,
    }, controller.signal)

    const text = await readAnswer(response, partial => {
      if (controller.signal.aborted) return
      answer ??= bubble('assistant', '')
      answer.textContent = partial
      answer.classList.add('is-pending')
      ui.notice.textContent = ''
      scrollThread()
    })
    if (controller.signal.aborted) return
    if (!text?.trim()) throw new Error('未收到文字回复，请检查模型和端点。')

    turns = [...messages, { role: 'assistant', content: text }]
        if (answer) {
          answer.textContent = text
          answer.classList.remove('is-pending')
        } else {
          bubble('assistant', text)
        }
    ui.notice.textContent = ''
  } catch (error) {
    if (controller.signal.aborted) return
    answer?.remove()
    sent.remove()
    ui.draft.value = content
    ui.notice.textContent = error instanceof SyntaxError ? '接口未返回有效 JSON。' : error.message
  } finally {
    if (pending === controller) {
      pending = null
      ui.draft.disabled = ui.send.disabled = false
      ui.draft.focus({ preventScroll: true })
    }
  }
})

$('query').addEventListener('submit', async event => {
  event.preventDefault()
  resetModels()

  const key = ui.key.value.trim()
  if (!key) return message('请输入 API Key。', true)

  let base
  try {
    base = normalizeBase(ui.base.value)
  } catch (error) {
    return message(error.message, true)
  }

  setBusy(true)
  message('正在获取模型列表…')
  try {
    const payload = await requestModels({ base, key, protocol: ui.protocol.value })
    ui.json.textContent = JSON.stringify(payload, null, 2)
    ui.raw.hidden = false
    models = normalizeModels(payload)
    selected = models[0]?.id || ''
    resetChat()
    render()
  } catch (error) {
    message(error instanceof SyntaxError ? '接口未返回有效的 JSON，请检查 API 地址。' : error.message, true)
  } finally {
    setBusy(false)
  }
})

/* —— 启动 —— */

function startup() {
  resetModels()
  if (location.protocol === 'file:') {
    ui.hint.textContent = '当前以文件方式打开，接口不可用。请使用 ESA 部署地址或本地 npm run dev 预览。'
  }
}

startup()