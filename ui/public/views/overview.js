/**
 * Overview: 单页概览 —— 状态核心卡（应用名 + dsh 版本 + 5 列指标 +
 * 操作按钮区 + 会话状态 + 启动/网关入口）+ 面板信息（安装 / 面板 / 最近访问）。
 *
 * 收敛后的信息层级：
 * - 全局状态只在 Header 右侧胶囊展示一次（五态由 app.js applyPill 驱动）。
 * - 版本/端口各只出现一处：dsh 版本在主卡副标题，管理器和监听端口在面板信息卡。
 * - 启动地址默认 Token 脱敏，支持复制、显示/隐藏与网关入口复制。
 * - 操作区分为主操作、次操作与危险操作，停止服务需二次确认。
 */

import { api, esc, icon, middleElide, toast, url } from '../dom.js'

const HEALTH_LABEL = {
  ok: '正常',
  degraded: '异常',
  unknown: '未知',
}

const HEALTH_CLASS = {
  ok: 'is-ok',
  degraded: 'is-bad',
  unknown: 'is-idle',
}

/** 把启动地址里的 token 参数替换成圆点，保持其余部分不变。 */
export function maskLaunchUrl(value) {
  const text = String(value ?? '')
  if (!text) return ''
  return text.replace(/([?&]token=)[^&#]*/i, '$1••••••')
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

/** 启动时间：今天显示 HH:mm，跨天显示 MM-DD HH:mm。 */
export function fmtStartedAt(at) {
  const ms = Number(at)
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const when = new Date(ms)
  if (Number.isNaN(when.getTime())) return '—'
  const clock = `${pad2(when.getHours())}:${pad2(when.getMinutes())}`
  const today = new Date()
  if (when.toDateString() === today.toDateString()) return clock
  return `${pad2(when.getMonth() + 1)}-${pad2(when.getDate())} ${clock}`
}

function valueOrDash(value) {
  if (value === null || value === undefined || value === '') return '—'
  return String(value)
}

const COPY_ICON = '<svg class="copy-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="8.5" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M3.5 10.5V3.5A1.5 1.5 0 0 1 5 2h5.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>'

function isDisabled(btn) {
  return Boolean(btn.disabled) || btn.getAttribute('aria-disabled') === 'true'
}

function pathRow(label, value) {
  const hasValue = value !== null && value !== undefined && String(value).trim() !== ''
  const display = hasValue
    ? `<code class="path-text" title="${esc(value)}">${esc(middleElide(value, 58))}</code>`
    : '<span class="muted">未配置</span>'
  const copyButton = hasValue
    ? `<button class="icon-btn copy-path-btn" type="button" data-copy-path="${esc(value)}" title="复制路径" aria-label="复制${esc(label)}">${COPY_ICON}</button>`
    : `<button class="icon-btn copy-path-btn" type="button" aria-disabled="true" title="未配置，无法复制" aria-label="复制${esc(label)}">${COPY_ICON}</button>`
  return `<div class="row path-row"><span class="k">${esc(label)}</span><span class="v path-v">${display}${copyButton}</span></div>`
}

/**
 * 五态下的按钮可用性。与服务端状态机保持一致：
 * 只有运行态才允许打开入口 / 重启 / 停止；过渡态全部禁用。
 */
export function actionState(status) {
  const phase = status.phase || status.state?.status || (status.running ? 'running' : 'stopped')
  const transitional = phase === 'starting' || phase === 'building' || phase === 'snapshotting'
  const running = Boolean(status.running)
  const operational = running && phase === 'running' && !transitional
  return {
    phase,
    transitional,
    running,
    canOpen: operational,
    canRestart: operational,
    canStop: operational,
    canStart: !running && !transitional,
    canVersion: !transitional,
    openReason: operational ? '' : (transitional ? '服务处理中，请稍候' : '服务未运行'),
    restartReason: operational ? '' : (transitional ? '服务处理中，请稍候' : '服务未运行'),
    stopReason: operational ? '' : (transitional ? '服务处理中，请稍候' : '服务未运行'),
    startReason: transitional ? '服务处理中，请稍候' : (running ? '服务已在运行' : ''),
    versionReason: transitional ? '服务处理中，暂不可操作' : '',
  }
}

export async function render(host, ctx) {
  let status
  try {
    status = await api('/api/status')
  } catch (error) {
    host.innerHTML = `
      <div class="card error-card">
        <h3>概览</h3>
        <p class="empty">获取失败：${esc(error.message)}</p>
        <button class="btn" data-action="retry-status" type="button">重试</button>
      </div>`
    host.querySelector('[data-action="retry-status"]')?.addEventListener('click', () => {
      ctx.refresh().catch(() => {})
    })
    return
  }

  ctx.setPill(status)

  const running = Boolean(status.running)
  const phase = status.phase || status.state?.status || (running ? 'running' : 'stopped')
  const actions = actionState(status)

  const panelVersion = status.panel?.version ?? status.panelVersion ?? ''
  const panelVersionText = panelVersion ? `v${panelVersion}` : '—'
  const dshVersion = status.dshVersion || status.version || status.installedVersion || '—'
  const installMode = status.mode || status.installMode || ''
  const rootDir = status.dshRoot || status.rootDir || ''
  const homeDir = status.home || status.homeDir || ''
  const managedDir = status.managedAppDir ?? status.managedDir ?? ''
  const dataDir = status.panel?.dataDir || status.dataDir || ''
  const listenPort = status.port ?? status.consolePort ?? ''

  // 健康检查：服务端给出 ok/degraded/unknown，缺省时按状态推导。
  const healthKey = status.health || (phase === 'running'
    ? (status.healthy ? 'ok' : 'degraded')
    : 'unknown')
  const healthLabel = HEALTH_LABEL[healthKey] || HEALTH_LABEL.unknown

  // 会话代持：面板代替浏览器持有 dsh 登录凭据，反代请求由它注入 Cookie。
  // 说明挂在两个状态项的 title 上（悬停可见），状态本身用圆点表达。
  const tokenCaptured = Boolean(status.session?.token ?? status.launchTokenCaptured)
  const cookieHeld = Boolean(status.session?.cookie ?? status.dshAuthHeld)
  const sessionOk = cookieHeld || tokenCaptured
  const tokenHint = tokenCaptured
    ? 'dsh 启动时打印的 Launch Token，面板据此换出 dsh 登录 Cookie。'
    : '未捕获到 Launch Token：dsh 只在启动那一刻打印一次。若反代 401、WebSocket 60 秒超时，请重启服务重新捕获。'
  const cookieHint = sessionOk
    ? '反代请求由面板注入这个 Cookie，你不必把 token 暴露在地址栏。'
    : '缺少 dsh-auth Cookie：面板无法代持登录态，反代会 401、前端 WebSocket 将在 60 秒后超时。请重启服务重新捕获。'

  // 启动地址（`http://127.0.0.1:<port>/?token=…`）：默认只展示脱敏值，
  // 完整 URL 只留在闭包和 title 中，点击「复制」才写入剪贴板。
  const launchUrl = status.session?.url || status.launchUrl || ''
  const launchEntry = status.session?.entry || ''
  const launchDisplay = launchUrl ? maskLaunchUrl(launchUrl) : '—'

  // 网关入口：统一网关前缀由服务端返回；若当前页面就在网关下，则拼出完整 URL。
  const gatewayPrefix = status.gatewayPrefix || '/app/fnos-dsh-manager'
  const usingGateway = window.location.pathname.startsWith(gatewayPrefix)
  const gatewayText = usingGateway
    ? `${window.location.origin}${gatewayPrefix}/`
    : gatewayPrefix

  // 最近一次被反代的请求：四行恒渲染，推送到达时逐行更新。
  const visit = status.recentVisit ?? {}
  const visitTime = visit.ts ? visitTimeText(visit.ts) : '—'

  const startedAt = status.state?.startedAt || status.startedAt || 0
  const uptimeText = startedAt ? fmtUptime(Date.now() - startedAt) : '—'
  const startedText = fmtStartedAt(startedAt)

  const lastMessage = status.state?.lastMessage || ''
  const lastAlert = lastMessage
    ? `<div class="alert-box ${phase === 'running' ? 'alert-info' : 'alert-warn'}">${esc(lastMessage)}</div>`
    : ''

  const appName = 'DeepSeek Harness'

  // 指标卡：健康检查 / 运行时间 / PID / CPU / 内存（CPU、内存带迷你进度条）。
  host.innerHTML = `
    <div class="card hero-card">
      <div class="hero-top">
        <div class="hero-title">
          <span class="app-name">${esc(appName)}</span>
          <span class="tag">dsh <code>${esc(dshVersion)}</code></span>
        </div>
      </div>

      <div class="hero-divider"></div>

      <div class="metric-grid">
        <div class="metric">
          <span class="metric-label">健康检查</span>
          <div class="metric-value ${HEALTH_CLASS[healthKey] || 'is-idle'}" id="m-health">${esc(healthLabel)}</div>
        </div>
        <div class="metric">
          <span class="metric-label">运行时间</span>
          <div class="metric-value" id="m-uptime">${esc(uptimeText)}</div>
          <div class="metric-sub" id="m-started">启动于 ${esc(startedText)}</div>
        </div>
        <div class="metric">
          <span class="metric-label">进程 PID</span>
          <div class="metric-value mono">${running && status.pid ? esc(status.pid) : '—'}</div>
        </div>
        <div class="metric">
          <span class="metric-label">CPU 占用</span>
          <div class="metric-value" id="m-cpu">—</div>
          <div class="meter mini-meter" role="progressbar" aria-label="CPU 占用" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
            <div class="meter-fill meter-cpu" id="m-cpu-bar" style="width:0%"></div>
          </div>
          <button class="link-btn metric-retry" data-action="retry-usage" type="button" hidden>重试</button>
        </div>
        <div class="metric">
          <span class="metric-label">内存占用</span>
          <div class="metric-value" id="m-mem">—</div>
          <div class="meter mini-meter" role="progressbar" aria-label="内存占用" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
            <div class="meter-fill meter-mem" id="m-mem-bar" style="width:0%"></div>
          </div>
          <button class="link-btn metric-retry" data-action="retry-usage" type="button" hidden>重试</button>
        </div>
      </div>

      <div class="hero-divider"></div>

      <div class="action-bar">
        <div class="action-primary">
          ${!running && !actions.transitional
            ? `<button class="btn btn-primary" data-action="start" type="button" title="${esc(actions.startReason || '启动 DeepSeek Harness')}">启动服务</button>`
            : ''}
          <button class="btn ${actions.canOpen ? 'btn-primary' : 'btn-secondary'}" data-action="open" data-open="/p/" type="button"
            ${actions.canOpen ? '' : 'aria-disabled="true"'} title="${esc(actions.openReason || '在当前面板域名下打开 Harness 入口')}">打开面板入口</button>
          <button class="btn btn-secondary" data-action="restart" type="button"
            ${actions.canRestart ? '' : 'aria-disabled="true"'} title="${esc(actions.restartReason || '重启 DeepSeek Harness')}">重启服务</button>
          <button class="btn btn-secondary" data-open="/api/versions" type="button"
            ${actions.canVersion ? '' : 'aria-disabled="true"'} title="${esc(actions.versionReason || '前往版本管理')}">版本管理</button>
        </div>
        <div class="action-danger">
          <button class="btn btn-danger" data-action="stop" type="button"
            ${actions.canStop ? '' : 'aria-disabled="true"'} title="${esc(actions.stopReason || '停止 DeepSeek Harness')}">停止服务</button>
        </div>
      </div>

      <div class="status-row">
        <span class="bar-stat ${cookieHeld ? 'is-ok' : 'is-bad'}"
              title="${esc(cookieHint)}">
          <span class="bar-stat-k">dsh-auth</span>
          <span class="bar-stat-v">${cookieHeld ? '已持有' : '缺失'}</span>
        </span>
        <span class="bar-stat ${tokenCaptured ? 'is-ok' : 'is-bad'}"
              title="${esc(tokenHint)}">
          <span class="bar-stat-k">Launch Token</span>
          <span class="bar-stat-v">${tokenCaptured ? '已捕获' : '未捕获'}</span>
        </span>
      </div>

      <div class="launch-rows">
        <div class="info-line">
          <span class="info-label">本机入口</span>
          <code class="launch-value" data-launch-value title="${esc(launchDisplay)}">${esc(launchDisplay)}</code>
          <span class="info-actions">
            <button class="btn btn-sm" data-action="copy-launch" type="button"
              ${launchUrl ? '' : 'aria-disabled="true"'} title="${launchUrl ? '复制完整启动地址' : '尚未捕获启动地址'}">复制</button>
            <button class="btn btn-sm" data-action="toggle-launch" type="button" aria-pressed="false"
              ${launchUrl ? '' : 'aria-disabled="true"'} title="显示或隐藏 Token">显示</button>
            ${launchEntry ? '<button class="btn btn-sm" data-action="open-launch" type="button" title="用面板域名打开启动地址">打开</button>' : ''}
          </span>
        </div>
        <div class="info-line">
          <span class="info-label">网关入口</span>
          <code class="launch-value" data-gateway-value title="${esc(gatewayText)}">${esc(gatewayText)}</code>
          <span class="info-actions">
            <button class="btn btn-sm" data-action="copy-gateway" type="button" title="复制网关地址">复制网关地址</button>
          </span>
        </div>
      </div>
    </div>

    ${lastAlert}

    <h2 class="section-title">面板信息</h2>
    <div class="info-grid">
      <div class="card">
        <div class="card-head"><h3><span class="card-icon">${icon('box', 14)}</span>安装</h3></div>
        <div class="row"><span class="k">模式</span><span class="v">${esc(valueOrDash(installMode))}</span></div>
        ${pathRow('根目录', rootDir)}
        ${pathRow('Home', homeDir)}
        ${pathRow('托管目录', managedDir)}
      </div>
      <div class="card">
        <div class="card-head"><h3><span class="card-icon">${icon('monitor', 14)}</span>面板</h3></div>
        <div class="row"><span class="k">版本</span><span class="v">${esc(panelVersionText)}</span></div>
        <div class="row"><span class="k">监听端口</span><span class="v">${esc(valueOrDash(listenPort))}</span></div>
        ${pathRow('数据目录', dataDir)}
      </div>
      <div class="card info-wide">
        <div class="card-head"><h3><span class="card-icon">${icon('users', 14)}</span>最近访问</h3></div>
        <div class="visit-grid">
          <div class="visit-cell">
            <span class="visit-k">时间</span>
            <span class="visit-v" data-visit-ts title="${esc(visitTime)}">${esc(visitTime)}</span>
          </div>
          <div class="visit-cell">
            <span class="visit-k">地址</span>
            <span class="visit-v mono" data-visit-path title="${esc(visit.path || '—')}">${esc(visit.path || '—')}</span>
          </div>
          <div class="visit-cell">
            <span class="visit-k">来源 IP</span>
            <span class="visit-v mono" data-visit-ip title="${esc(visit.ip || '—')}">${esc(visit.ip || '—')}</span>
          </div>
          <div class="visit-cell">
            <span class="visit-k">客户端</span>
            <span class="visit-v" data-visit-agent title="${esc(visit.agent || '—')}">${esc(visit.agent || '—')}</span>
          </div>
        </div>
      </div>
    </div>
  `

  // 运行控制按钮
  for (const btn of host.querySelectorAll('.action-bar [data-action="start"]')) {
    btn.addEventListener('click', () => { if (!isDisabled(btn)) service('start', ctx) })
  }
  for (const btn of host.querySelectorAll('.action-bar [data-action="restart"]')) {
    btn.addEventListener('click', () => { if (!isDisabled(btn)) service('restart', ctx) })
  }
  for (const btn of host.querySelectorAll('.action-bar [data-action="stop"]')) {
    btn.addEventListener('click', () => { if (!isDisabled(btn)) openStopConfirm(host, ctx) })
  }
  // 「版本管理」文字链接切到版本标签
  for (const btn of host.querySelectorAll('[data-open="/api/versions"]')) {
    btn.addEventListener('click', () => {
      if (isDisabled(btn)) return
      ctx.state.tab = 'versions'
      ctx.refresh()
    })
  }
  // 「打开面板入口」按钮 → 新标签页打开 /p/（Harness 入口）
  for (const btn of host.querySelectorAll('.action-bar [data-open="/p/"]')) {
    btn.addEventListener('click', () => {
      if (isDisabled(btn)) return
      window.open(url('/p/'), '_blank', 'noopener')
    })
  }

  // 启动地址：默认显示脱敏文本；复制永远拿完整 URL；显示/隐藏不持久化，
  // 刷新页面（重新渲染）后自动回到脱敏态。
  let launchVisible = false
  const launchValueEl = host.querySelector('[data-launch-value]')
  const toggleLaunchBtn = host.querySelector('[data-action="toggle-launch"]')
  const syncLaunchView = () => {
    if (!launchValueEl) return
    const shown = launchVisible ? launchUrl : maskLaunchUrl(launchUrl)
    launchValueEl.textContent = launchUrl ? (shown || '—') : '—'
    launchValueEl.title = launchUrl ? (shown || '') : '尚未捕获启动地址'
    if (toggleLaunchBtn) {
      toggleLaunchBtn.textContent = launchVisible ? '隐藏' : '显示'
      toggleLaunchBtn.setAttribute('aria-pressed', String(launchVisible))
    }
  }
  for (const btn of host.querySelectorAll('[data-action="copy-launch"]')) {
    btn.addEventListener('click', () => {
      if (!launchUrl || isDisabled(btn)) return
      copyText(launchUrl, '已复制启动地址')
    })
  }
  for (const btn of host.querySelectorAll('[data-action="toggle-launch"]')) {
    btn.addEventListener('click', () => {
      if (!launchUrl || isDisabled(btn)) return
      launchVisible = !launchVisible
      syncLaunchView()
    })
  }
  for (const btn of host.querySelectorAll('[data-action="open-launch"]')) {
    btn.addEventListener('click', () => {
      if (launchEntry) window.open(url(launchEntry), '_blank', 'noopener')
    })
  }
  for (const btn of host.querySelectorAll('[data-action="copy-gateway"]')) {
    btn.addEventListener('click', () => copyText(gatewayText, '已复制网关地址'))
  }

  // 路径复制：固定复制图标在右侧，复制内容始终是完整绝对路径。
  for (const btn of host.querySelectorAll('[data-copy-path]')) {
    btn.addEventListener('click', () => {
      const value = btn.dataset.copyPath || ''
      if (value) copyText(value, '已复制路径')
    })
  }

  // dsh 进程树资源：定时刷新（推送在线时不轮询）。
  //
  // 清理函数必须在任何 await 之前注册。renderTab() 的流程是
  // 「先 leavers.splice() 回收上一轮的清理函数，再 await module.render()」，
  // 而 WS 推送（app.js 的 status/usage/visit 事件）随时可能在这个 await
  // 期间再次调用 renderTab()。若等 await 结束才注册，那一次并发渲染会把
  // 尚未入列的清理函数漏掉，于是每漏一个就永久多留一个 3s 定时器。
  const cleanupUsage = startUsageTimer(host, ctx)
  ctx.onLeave(() => { cleanupUsage() })

  const cleanupUptime = startUptimeTicker(host, status.state?.startedAt)
  ctx.onLeave(() => { cleanupUptime() })
}

/** 停止服务二次确认：只有点「确认停止」才会发起请求。 */
function openStopConfirm(host, ctx) {
  const overlay = document.createElement('div')
  overlay.className = 'confirm-overlay'
  overlay.innerHTML = `
    <div class="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="confirm-stop-title">
      <h3 id="confirm-stop-title">停止 DeepSeek Harness？</h3>
      <p>停止后面板入口将不可用，正在运行的会话会被中断。</p>
      <div class="confirm-actions">
        <button class="btn" data-confirm="cancel" type="button">取消</button>
        <button class="btn btn-danger" data-confirm="stop" type="button">确认停止</button>
      </div>
    </div>`
  // Append to <body>, not #view: #view is a direct child of `.view > *`
  // whose max-width/auto-margin rules would shrink a fixed overlay to the
  // content column instead of covering the whole viewport (and hide the
  // sidebar/topbar from the modal scrim).
  document.querySelector('.confirm-overlay')?.remove()
  document.body.appendChild(overlay)

  const close = () => {
    overlay.remove()
    document.removeEventListener('keydown', onKey)
  }
  const onKey = (event) => {
    if (event.key === 'Escape') close()
  }
  // If a pushed status event re-renders the view while the dialog is open,
  // the cleanup list removes the orphaned overlay with the rest of the view.
  ctx.onLeave(close)
  document.addEventListener('keydown', onKey)
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) close()
  })
  overlay.querySelector('[data-confirm="cancel"]')?.addEventListener('click', close)
  overlay.querySelector('[data-confirm="stop"]')?.addEventListener('click', async () => {
    close()
    await service('stop', ctx)
  })
  overlay.querySelector('[data-confirm="cancel"]')?.focus()
}

/** 把 usage 数值写进 CPU/内存指标与迷你进度条；供轮询与 WS 推送共用。 */
export function applyUsage(usage, root = document) {
  const scope = root || document
  const cpuEl = scope.querySelector('#m-cpu')
  const memEl = scope.querySelector('#m-mem')
  if (cpuEl) cpuEl.textContent = usage?.cpu ?? '—'
  if (memEl) memEl.textContent = usage?.memory ?? '—'
  setMeter(scope.querySelector('#m-cpu-bar'), usage?.cpuPercent)
  setMeter(scope.querySelector('#m-mem-bar'), usage?.memoryPercent)
  for (const btn of scope.querySelectorAll('[data-action="retry-usage"]')) btn.hidden = true
}

function setMeter(el, value) {
  if (!el) return
  const n = Number(value)
  const pct = Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0
  el.style.width = `${pct}%`
  const bar = el.closest('.meter')
  if (bar) bar.setAttribute('aria-valuenow', String(Math.round(pct)))
}

function markUsageError(host) {
  for (const selector of ['#m-cpu', '#m-mem']) {
    const el = host.querySelector(selector)
    if (el) el.textContent = '获取失败'
  }
  setMeter(host.querySelector('#m-cpu-bar'), null)
  setMeter(host.querySelector('#m-mem-bar'), null)
  for (const btn of host.querySelectorAll('[data-action="retry-usage"]')) btn.hidden = false
}

// 运行时间：本地每秒自走，不发任何请求。
//
// 它此前只在渲染那一刻算一次，之后无人触碰；改成前端按起点每秒重算，
// 既不依赖重渲、也不产生任何 HTTP 请求。
function startUptimeTicker(host, startedAt) {
  const el = host.querySelector('#m-uptime')
  if (!el) return () => {}
  if (!startedAt) {
    el.textContent = '—'
    return () => {}
  }
  const tick = () => {
    if (!el.isConnected) return
    el.textContent = fmtUptime(Date.now() - startedAt)
  }
  tick()
  const timer = setInterval(tick, 1000)
  return () => clearInterval(timer)
}

// dsh 进程树 CPU/内存采样：推送在线时不轮询；断开后每 3s 降级拉一次
// /api/usage，通道恢复自动停。
function startUsageTimer(host, ctx) {
  let stopped = false
  const draw = async () => {
    if (stopped) return
    if (!ctx.pushLive()) {
      let usage
      try {
        usage = await api('/api/usage')
      } catch {
        if (!stopped) markUsageError(host)
        return
      }
      if (stopped) return
      applyUsage(usage, host)
    }
  }
  for (const btn of host.querySelectorAll('[data-action="retry-usage"]')) {
    btn.addEventListener('click', () => { draw() })
  }
  draw()
  const timer = setInterval(draw, 3000)
  return () => { stopped = true; clearInterval(timer) }
}

/**
 * 复制文本。
 *
 * 直连面板端口（http://<NAS-IP>:28001）是非安全上下文，`navigator.clipboard`
 * 根本不存在 —— 只写 `navigator.clipboard.writeText(...)` 会抛 TypeError，
 * 按钮表现成"点了没反应"。这里回退到临时 textarea + execCommand。
 */
function copyText(text, okMessage = '已复制') {
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(
      () => toast(okMessage, 'ok'),
      () => toast('复制失败，请手动选中', 'error'),
    )
    return
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    toast(ok ? okMessage : '复制失败，请手动选中', ok ? 'ok' : 'error')
  } catch {
    toast('复制失败，请手动选中', 'error')
  }
}

function fmtUptime(ms) {
  const s = Math.floor(Number(ms) / 1000) || 0
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} 分钟`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} 小时 ${m % 60} 分`
  const d = Math.floor(h / 24)
  return `${d} 天 ${h % 24} 小时`
}

/**
 * 最近访问时间。服务端给的是 ISO 串，这里按浏览器本地时区显示成
 * 「今天 HH:mm:ss」/「MM-DD HH:mm:ss」。
 * 导出供 app.js 的 applyVisit 复用，避免两处格式漂移。
 */
export function visitTimeText(iso) {
  const when = new Date(iso)
  if (Number.isNaN(when.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  const clock = `${pad(when.getHours())}:${pad(when.getMinutes())}:${pad(when.getSeconds())}`
  const today = new Date()
  const sameDay = when.toDateString() === today.toDateString()
  if (sameDay) return `今天 ${clock}`
  return `${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${clock}`
}

async function service(action, ctx) {
  try {
    await api(`/api/service/${action}`, { method: 'POST' })
    toast(`dsh 已请求${action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'}`, 'ok')
    await ctx.refresh()
  } catch (error) {
    toast(error.message, 'error')
  }
}
