/**
 * Shared UI helpers: fetch wrapper, escaping, toasts, and the small DOM
 * builder used by every view. No framework — this file is the whole toolkit.
 */

/**
 * Prefix every absolute path with the app's mount point.
 *
 * fnOS serves the suite through its unified gateway at `/app/<appname>/`, and
 * an absolute `/api/...` would escape that prefix and miss the app entirely.
 * The gateway strips the prefix before the panel sees the request, so the
 * panel's own routing stays absolute — the browser just has to say it right.
 */
const BASE = (() => {
  const match = /^(\/app\/[^/]+)/.exec(window.location.pathname)
  return match ? match[1] : ''
})()

export function url(path) {
  return String(path).startsWith('/') ? `${BASE}${path}` : path
}

/** Every backend call goes through here so errors are handled once. */
export async function api(path, options = {}) {
  const init = {
    credentials: 'same-origin',
    headers: { ...(options.headers ?? {}) },
    ...options,
  }
  if (options.body !== undefined && typeof options.body !== 'string') {
    init.body = JSON.stringify(options.body)
    init.headers['content-type'] = 'application/json'
  }

  let response
  try {
    response = await fetch(url(path), init)
  } catch (error) {
    throw new Error(`network: ${error.message}`)
  }

  const text = await response.text()
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = { raw: text }
  }
  if (!response.ok) {
    const detail = payload?.detail ? ` — ${payload.detail}` : ''
    throw new Error(`${payload?.error ?? response.status}${detail}`)
  }
  return payload
}

/** Escape before any interpolation into innerHTML. */
export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function el(html) {
  const template = document.createElement('template')
  template.innerHTML = html.trim()
  return template.content.firstElementChild
}

const ICONS = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20h14V9.5"/><path d="M9.5 20v-5.5h5V20"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/>',
  plugins: '<rect x="3" y="3" width="7" height="7" rx="1.6"/><rect x="14" y="3" width="7" height="7" rx="1.6"/><rect x="3" y="14" width="7" height="7" rx="1.6"/><path d="M17.5 14v7M14 17.5h7"/>',
  versions: '<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 12 9 5 9-5"/><path d="m3 16 9 5 9-5"/>',
  logs: '<path d="M6 3h8l4 4v14H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/><path d="M14 3v4h4"/><path d="M8 12h6M8 16h6"/>',
  settings: '<circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9c.14.6.68 1.03 1.3 1.03H21a2 2 0 1 1 0 4h-.09c-.62 0-1.16.43-1.3 1Z"/>',
  box: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z"/><path d="m4 7.5 8 4.5 8-4.5"/><path d="M12 12v9"/>',
  monitor: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  users: '<circle cx="9" cy="8" r="3"/><path d="M3 20a6 6 0 0 1 12 0"/><path d="M16 5.5a3 3 0 0 1 0 5.8"/><path d="M17 14.5a5 5 0 0 1 4 5.5"/>',
  download: '<path d="M12 3v11"/><path d="m7 10 5 5 5-5"/><path d="M4 20h16"/>',
  file: '<path d="M6 3h8l4 4v14H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/><path d="M14 3v4h4"/>',
  arrowUp: '<path d="m6 14 6-6 6 6"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
}

/** 统一的 iOS 风格线性图标（不使用 emoji，避免不同宿主字体渲染不一致）。 */
export function icon(name, size = 18, className = '') {
  const body = ICONS[name] ?? ICONS.home
  return `<svg class="ui-icon${className ? ` ${className}` : ''}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`
}

let toastHost = null
export function toast(message, kind = 'info', timeoutMs = 4200) {
  if (!toastHost) toastHost = document.getElementById('toast-host')
  if (!toastHost) return
  const node = el(`<div class="toast toast-${kind === 'error' ? 'error' : kind === 'ok' ? 'ok' : 'info'}">${esc(message)}</div>`)
  toastHost.appendChild(node)
  setTimeout(() => node.remove(), timeoutMs)
}

export function bytes(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1)
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}

/** 文本过长时做中间省略；复制/悬停 title 仍使用完整原值。 */
export function middleElide(value, max = 56) {
  const text = String(value ?? '')
  if (text.length <= max) return text
  const keep = Math.max(12, max - 1)
  const head = Math.ceil(keep / 2)
  const tail = Math.floor(keep / 2)
  return `${text.slice(0, head)}…${text.slice(-tail)}`
}

export function timeAgo(iso) {
  if (!iso) return '—'
  const then = new Date(iso).getTime()
  if (!Number.isFinite(then)) return String(iso)
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000))
  if (seconds < 60) return `${seconds} 秒前`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.round(hours / 24)} 天前`
}

export function localTime(iso) {
  if (!iso) return '—'
  const date = new Date(iso)
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : String(iso)
}

/**
 * Open a reconnecting WebSocket to the panel's `/ws` push channel and hand
 * parsed JSON events to `onEvent`. Returns a close() that tears it down.
 * Falls back silently when WS is unavailable (older fnOS gateway) — the
 * existing poll keeps the UI correct in that case.
 *
 * `onState(connected)` fires on every open/close. Callers need it because the
 * server pushes `usage` every second: while the push channel is live, an HTTP
 * poll of the same numbers is duplicate traffic, and the poll must resume the
 * moment the channel drops. See overview.js's usage timer.
 */
export function ws(onEvent, onState) {
  let socket = null
  let closed = false
  let timer = null
  const report = (connected) => { try { onState?.(connected) } catch { /* ignore */ } }

  const schedule = (delay = 2000) => {
    if (closed || timer) return
    timer = setTimeout(() => {
      timer = null
      connect()
    }, delay)
  }

  const connect = () => {
    if (closed) return
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const target = `${proto}//${window.location.host}${url('/ws')}`
    let mine
    try {
      mine = new WebSocket(target)
    } catch {
      schedule()
      return
    }
    socket = mine
    mine.onopen = () => {
      if (socket !== mine) return
      report(true)
    }
    mine.onmessage = (event) => {
      if (socket !== mine) return
      try { onEvent(JSON.parse(event.data)) } catch { /* ignore malformed frame */ }
    }
    mine.onclose = () => {
      if (socket !== mine) return
      report(false)
      socket = null
      schedule()
    }
    mine.onerror = () => {
      try { mine.close() } catch { /* already closing */ }
    }
  }

  connect()
  const close = () => {
    closed = true
    if (timer) clearTimeout(timer)
    timer = null
    try { socket?.close() } catch { /* ignore */ }
    socket = null
  }
  /** 手动重连：清掉退避定时器，立刻新建一条连接（Header 的「重连」按钮用）。 */
  close.reconnect = () => {
    if (closed) return
    if (timer) clearTimeout(timer)
    timer = null
    const old = socket
    socket = null
    try { old?.close() } catch { /* ignore */ }
    connect()
  }
  return close
}

export function on(target, event, handler) {
  target.addEventListener(event, handler)
  return () => target.removeEventListener(event, handler)
}
