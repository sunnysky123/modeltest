/** 复制文本,优先使用异步剪贴板,失败时回退到隐藏的 textarea */
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    let ok = false
    try { ok = document.execCommand('copy') } catch { /* ignore */ }
    area.remove()
    return ok
  }
}