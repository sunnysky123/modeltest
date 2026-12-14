/** 亮色/暗色主题切换(默认跟随系统,用户选择后记住) */

const STORAGE_KEY = 'modeltest-theme'
const THEME_BG = { dark: '#060913', light: '#eef2f9' }

function storedTheme() {
  try {
    const theme = localStorage.getItem(STORAGE_KEY)
    if (theme === 'light' || theme === 'dark') return theme
  } catch { /* 隐私模式等场景下忽略 */ }
  return null
}

function apply(theme) {
  document.documentElement.dataset.theme = theme
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_BG[theme])
}

export function initTheme(button) {
  const media = window.matchMedia('(prefers-color-scheme: light)')
  const stored = storedTheme()
  let theme = stored ?? (media.matches ? 'light' : 'dark')
  let followSystem = !stored

  apply(theme)

  media.addEventListener?.('change', () => {
    if (!followSystem) return
    theme = media.matches ? 'light' : 'dark'
    apply(theme)
  })

  button.addEventListener('click', () => {
    theme = theme === 'light' ? 'dark' : 'light'
    followSystem = false
    apply(theme)
    try { localStorage.setItem(STORAGE_KEY, theme) } catch { /* ignore */ }
  })
}