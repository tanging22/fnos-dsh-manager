/**
 * The panel's HTTP surface: its own REST API, its static UI, and the reverse
 * proxy in front of dsh.
 *
 * Why a proxy at all: dsh binds its own loopback only, so nothing but this
 * process can reach it. Every outside entry (the /p/ prefix here, and the
 * dedicated LAN port) is a pass through this proxy, which is also where the
 * panel injects the `dsh-auth-*` credential it holds on the browser's behalf.
 */

import { createReadStream, existsSync, statSync, realpathSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { join, normalize, extname, sep } from 'node:path'

import { CONSOLE_APP_NAME, cleanLine, lanAddresses, nowIso } from './dashboard-utils.js'
import {
  CONSOLE_PORT,
  DATA_DIR,
  applyLanBinding,
  saveConfig,
  loadConfig,
  logFiles,
  manifestInfo,
  proxyUrl,
  webserverHost,
  activeDshVersion,
  effectiveMode,
  writeTrustedHosts,
} from './dashboard-config.js'
import { dshStatus, listenPort, restartDsh, startDsh, stopDsh, PID_FILE, DSH_LOG } from './dashboard-process.js'
import { GetCachedUsage, SubscribeUsage } from './dashboard-usage.js'
import { SubscribeState, snapshot as stateSnapshot, GetStatus } from './dashboard-state.js'
import {
  currentVersion,
  installVersion,
  switchVersion,
  versionState,
  pruneVersions,
  removeVersion,
} from './dashboard-versions.js'
import { lastVisitor, recordVisit } from './dashboard-access.js'
import { isTrustedRequest, clientIp, requestHost } from './dashboard-trust.js'
import { runDiagnostics } from './dashboard-diagnostics.js'
import { environmentState, repairEnvironment } from './dashboard-env.js'
import { workspaceState, listDirectory } from './dashboard-workspace.js'
import { readResources } from './dashboard-resources.js'
import {
  pluginState,
  inspectPackage,
  installBundle,
  removeBundle,
  setBundleEnabled,
  setPluginEnabled,
  MARKET_PACKAGE,
} from './dashboard-plugins.js'
import { GetDshSessionCookie, appendDshSessionCookie, sessionHoldState } from './dashboard-session.js'

const UI_DIR = process.env.CONSOLE_UI
  ? join(process.env.CONSOLE_UI)
  : fileURLToPath(new URL('../ui', import.meta.url))

/** One in-flight install at a time; `null` when idle. */
let installJob = null

/** One in-flight plugin install at a time; `null` when idle. */
let pluginJob = null

/**
 * Connected WebSocket clients (raw sockets upgraded via `/ws`). Every client
 * receives the same push events, so status/usage changes reach all open
 * panels without polling. Kept as plain sockets so no third-party ws lib is
 * needed — we speak the minimal RFC6455 handshake + unmasked text frames only.
 */
const wsClients = new Set()

/** Guards the process-wide state/usage subscriptions (see createConsoleServer). */
let subscribersRegistered = false

/**
 * Push a JSON event to every connected WebSocket client.
 *
 * Never throws: a dead socket must not take the request that triggered the
 * broadcast down with it. Slow clients are dropped rather than buffered —
 * `socket.write` returning false means the kernel buffer is full, and letting
 * an idle browser tab accumulate megabytes is a leak, not a feature.
 */
function broadcast(event) {
  const frame = encodeWsText(JSON.stringify(event))
  for (const socket of wsClients) {
    if (socket.destroyed || socket.writableEnded) {
      wsClients.delete(socket)
      continue
    }
    // A socket that has already missed too many pushes is not keeping up (a
    // backgrounded tab, a stalled network). Drop it; the client reconnects and
    // re-reads the current state through the REST API.
    if (socket.__dropped >= WS_MAX_DROPPED) {
      try { socket.destroy() } catch { /* already gone */ }
      wsClients.delete(socket)
      continue
    }
    try {
      if (!socket.write(frame)) socket.__dropped = (socket.__dropped ?? 0) + 1
      else socket.__dropped = 0
    } catch {
      wsClients.delete(socket)
    }
  }
}

/**
 * WebSocket limits. All three bound memory on a long-lived panel: the client
 * set, a single socket's reassembly buffer, and how many consecutive pushes a
 * slow client may miss before it is dropped. Without them a browser tab left
 * open overnight behind a flaky link is a slow OOM of the NAS.
 */
const WS_MAX_CLIENTS = 16
const WS_MAX_MESSAGE_BYTES = 64 * 1024
const WS_MAX_DROPPED = 8
const WS_PING_INTERVAL_MS = 30000
/** No frame (not even a ping) for this long → the peer is gone. */
const WS_IDLE_TIMEOUT_MS = 90000

/** Encode one text frame (server→client MUST NOT mask, per RFC6455). */
function encodeWsText(payload) {
  const text = Buffer.from(payload, 'utf8')
  let header
  if (text.length < 126) {
    header = Buffer.from([0x81, text.length])
  } else if (text.length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 126
    header.writeUInt16BE(text.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x81
    header[1] = 127
    header.writeBigUInt64BE(BigInt(text.length), 2)
  }
  return Buffer.concat([header, text])
}

/**
 * Parse ONE client frame from `buffer`.
 *
 * Returns `{ frame, rest }` where `frame === null` means "need more bytes", and
 * `rest` is whatever follows the consumed frame. The previous version returned
 * `null` for both cases and threw the partial buffer away — so a frame split
 * across two TCP reads (which browsers do routinely for anything over one MTU)
 * was silently discarded, and a ping could be lost forever.
 *
 * A client MUST mask (RFC6455 §5.1); an unmasked frame is a protocol error and
 * is reported so the caller can close the connection instead of guessing.
 */
function decodeWsFrame(buffer) {
  if (buffer.length < 2) return { frame: null, rest: buffer, needMore: true }
  const b0 = buffer[0]
  const b1 = buffer[1]
  const fin = (b0 & 0x80) !== 0
  const opcode = b0 & 0x0f
  const rsv = b0 & 0x70
  const masked = (b1 & 0x80) !== 0
  let len = b1 & 0x7f
  let offset = 2

  if (rsv !== 0) return { frame: { error: 'rsv-set' } , rest: buffer, needMore: false }
  // Control frames must be FIN and carry <= 125 bytes.
  if (!fin && opcode >= 0x8) return { frame: { error: 'fragmented-control' }, rest: buffer, needMore: false }

  if (len === 126) {
    if (buffer.length < 4) return { frame: null, rest: buffer, needMore: true }
    len = buffer.readUInt16BE(2)
    offset = 4
  } else if (len === 127) {
    if (buffer.length < 10) return { frame: null, rest: buffer, needMore: true }
    const big = buffer.readBigUInt64BE(2)
    // Refuse anything past the cap before allocating for it.
    if (big > BigInt(WS_MAX_MESSAGE_BYTES)) {
      return { frame: { error: 'too-large' }, rest: buffer, needMore: false }
    }
    len = Number(big)
    offset = 10
  }

  if (len > WS_MAX_MESSAGE_BYTES) return { frame: { error: 'too-large' }, rest: buffer, needMore: false }
  if (!masked) return { frame: { error: 'unmasked-client-frame' }, rest: buffer, needMore: false }

  if (buffer.length < offset + 4) return { frame: null, rest: buffer, needMore: true }
  const maskKey = buffer.subarray(offset, offset + 4)
  offset += 4

  if (buffer.length < offset + len) return { frame: null, rest: buffer, needMore: true }

  const masked2 = buffer.subarray(offset, offset + len)
  const payload = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i += 1) payload[i] = masked2[i] ^ maskKey[i & 3]

  return { frame: { fin, opcode, payload }, rest: buffer.subarray(offset + len), needMore: false }
}

/**
 * A `Sec-WebSocket-Key` is 16 random bytes, base64-encoded → always 24 chars
 * ending in `==` (RFC6455 §4.1). Validating it is not pedantry: without the
 * check, any HTTP client that merely sets the header gets a `101` and is
 * treated as a push client it never negotiated, so the panel hands out its
 * status stream to things that are not WebSockets.
 */
function validWebSocketKey(key) {
  return typeof key === 'string' && /^[A-Za-z0-9+/]{22}==$/.test(key)
}

/**
 * Perform the RFC6455 server handshake and wire the socket to this panel's push
 * channel.
 *
 * Returns false when the request is not a valid WebSocket upgrade (the caller
 * answers 400). It never throws: everything is best-effort, because this runs
 * inside the server's `upgrade` event where an uncaught exception would kill the
 * whole panel — which is exactly the bug this function used to have.
 */
function acceptWebSocket(request, socket, head) {
  try {
    const key = request.headers['sec-websocket-key']
    if (!validWebSocketKey(key)) return false
    if (String(request.headers.upgrade || '').toLowerCase() !== 'websocket') return false

    // Capacity is checked BEFORE the handshake: writing 101 and then refusing
    // would tell the client it is connected and then close it, which is worse
    // than an honest refusal (the browser retries either way, but only one of
    // the two can be diagnosed from the client side).
    if (wsClients.size >= WS_MAX_CLIENTS) {
      try {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      } catch { /* ignore */ }
      socket.destroy()
      return true
    }

    // RFC6455 §4.2.2: the accept value is base64(sha1(key + GUID)). The hash
    // comes from node:crypto — the *global* `crypto` is WebCrypto and has no
    // createHash, so writing `crypto.createHash` here threw a TypeError that
    // took the entire panel process down (createHash is imported at the top).
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    socket.setNoDelay(true)
    // A socket the peer already abandoned must not be tracked.
    if (socket.destroyed) return false

    wsClients.add(socket)
    socket.__dropped = 0
    socket.__aliveAt = Date.now()

    // `head` is bytes the HTTP parser already read past the handshake.
    let buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0)

    const fail = (reason) => {
      try { socket.destroy() } catch { /* ignore */ }
      wsClients.delete(socket)
      console.log(`[ws] closing socket: ${reason}`)
    }

    socket.on('data', (chunk) => {
      socket.__aliveAt = Date.now()
      try {
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
      } catch {
        fail('buffer-concat-failed')
        return
      }

      // Drain every complete frame the buffer holds.
      for (;;) {
        const { frame, rest, needMore } = decodeWsFrame(buffer)
        if (needMore) {
          // Guard against a peer streaming an endless un-finished frame.
          if (buffer.length > WS_MAX_MESSAGE_BYTES) fail('oversized-incomplete-frame')
          return
        }
        buffer = rest
        if (frame.error) {
          fail(frame.error)
          return
        }

        if (frame.opcode === 0x8) {
          // Close: echo a close frame back, then let `end` flush it.
          try { socket.write(Buffer.from([0x88, 0x00])) } catch { /* ignore */ }
          socket.end()
          wsClients.delete(socket)
          return
        }
        if (frame.opcode === 0x9) {
          try { socket.write(Buffer.from([0x8a, 0x00])) } catch { /* ignore */ }
          continue
        }
        if (frame.opcode === 0xa) continue // pong: liveness already recorded
        // Data frames (0x0 continuation / 0x1 text / 0x2 binary): this panel is
        // push-only, so there is nothing to do with a payload. The loop simply
        // keeps parsing, which is what reassembly amounts to for us.
      }
    })

    socket.on('error', () => wsClients.delete(socket))
    socket.on('close', () => wsClients.delete(socket))
    return true
  } catch (error) {
    // Defensive: a failure here must cost one socket, not the panel.
    console.log(`[ws] handshake failed: ${error?.message ?? error}`)
    try { socket.destroy() } catch { /* ignore */ }
    return false
  }
}

/**
 * Heartbeat: ping every idle socket and reap the ones that stopped answering.
 *
 * Without this, a client that vanished without a FIN (a killed browser, a
 * dropped Wi-Fi link) stays in `wsClients` forever — the panel keeps formatting
 * frames for a dead peer and grows its socket set across a long uptime.
 */
export function StartWebSocketHeartbeat() {
  const timer = setInterval(() => {
    if (wsClients.size === 0) return
    const now = Date.now()
    for (const socket of wsClients) {
      if (socket.destroyed || socket.writableEnded) {
        wsClients.delete(socket)
        continue
      }
      if (now - (socket.__aliveAt ?? 0) > WS_IDLE_TIMEOUT_MS) {
        try { socket.destroy() } catch { /* ignore */ }
        wsClients.delete(socket)
        continue
      }
      try { socket.write(Buffer.from([0x89, 0x00])) } catch { /* ignore */ }
    }
  }, WS_PING_INTERVAL_MS)
  timer.unref()
  return timer
}

/** Cap on a log read, so a 200 MB dsh.log cannot exhaust memory. */
const MAX_TAIL_BYTES = 2 * 1024 * 1024

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

function json(response, status, body) {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  response.end(payload)
}

function badRequest(response, message, status = 400) {
  json(response, status, { error: message })
}

async function readBody(request, limitBytes = 1 << 20) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > limitBytes) throw new Error('payload-too-large')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('invalid-json')
  }
}

/**
 * Authentication has been removed by design.
 *
 * The panel is served exclusively through fnOS's unified gateway, which already
 * performs its own authentication and authorization before a request ever
 * reaches this process. A second password gate here would be redundant and —
 * worse — would ask the user for a secret fnOS already verified. The only gate
 * that remains is the Host/Origin trust fence (dashboard-trust.js), which is a
 * DNS-rebinding/CSRF defence, not an authentication layer. See isTrustedRequest.
 */

/** Settings never echo a secret; presence is reported instead. */
function settingsView() {
  const config = loadConfig()
  return {
    mode: effectiveMode(),
    // `lanBind` 已废弃（dsh 永远只听自己的原生回环默认值）。仍然回显为 false，
    // 好让旧版 UI 的复选框不至于显示成一个「开着但没生效」的状态。
    lanBind: false,
    // dsh 实际绑定地址恒为回环，局域网一律走面板的反代入口。
    lanBindResolved: null,
    lanCandidates: lanAddresses(),
    proxyEnabled: config.proxy?.enabled !== false,
    trustedHosts: config.trustedHosts ?? [],
    trustedHostsFile: config.trustedHostsFile ?? [],
    access: {
      trustProxyHeaders: config.access?.trustProxyHeaders !== false,
    },
    install: {
      npmRegistry: config.install?.npmRegistry || 'https://registry.npmjs.org',
      proxy: config.install?.proxy || '',
    },
    versions: { keep: config.versions?.keep ?? 3 },
    proxyUpstream: proxyUrl(),
  }
}

/**
 * Read-only overview payload shared by `GET /api/status` and the `/ws`
 * `status` push event, so both surfaces describe the same machine state.
 *
 * Only derived/read-only fields are added here; authentication, trust checks
 * and gateway forwarding remain untouched.
 */
async function buildStatusPayload() {
  const status = await dshStatus()
  const snap = stateSnapshot()
  const panelVersion = manifestInfo().version
  const dshVersion = currentVersion() || status.installedVersion || ''
  const hold = sessionHoldState()
  const proxy = loadConfig().proxy ?? {}
  const prefix = proxy.enabled === false ? '' : (proxy.pathPrefix || '/p')
  const session = {
    ...hold,
    entry: hold.url ? stripLoopbackLocation(hold.url, prefix) : '',
  }
  // `ok` when the health probe answered on a running instance, `degraded` for
  // a running-but-unreachable instance, `unknown` for stopped/transitional
  // states where a probe result has no meaning yet.
  const health = snap.status === 'running'
    ? (status.healthy ? 'ok' : 'degraded')
    : 'unknown'

  return {
    ...status,
    // 显式状态机相位（五态）+ 完整快照，覆盖 dshStatus 里的简化字段。
    phase: snap.status,
    state: snap,
    panel: {
      version: panelVersion,
      port: CONSOLE_PORT,
      dataDir: DATA_DIR,
      pidFile: PID_FILE,
      logFile: DSH_LOG,
      uiProxy: proxy.enabled !== false,
      proxyUrl: proxyUrl(),
    },
    version: dshVersion,
    time: nowIso(),
    recentVisit: lastVisitor(),
    session,

    // Read-only overview aliases. Existing field names above are kept for
    // compatibility; these give the overview API a stable, explicit contract.
    startedAt: snap.startedAt || 0,
    uptimeSeconds: Math.round((snap.uptime || 0) / 1000),
    dshVersion,
    consolePort: status.port,
    installMode: status.mode,
    rootDir: status.dshRoot || '',
    homeDir: status.home || '',
    managedDir: status.managedAppDir || '',
    dataDir: DATA_DIR,
    panelVersion,
    gatewayPrefix: `/app/${CONSOLE_APP_NAME}`,
    launchUrl: session.url || '',
    launchTokenCaptured: Boolean(session.token),
    dshAuthHeld: Boolean(session.cookie),
    health,
    lastUpdated: nowIso(),
  }
}

const routes = {
  'GET /api/status': async (request, response) => {
    json(response, 200, await buildStatusPayload())
  },

  'GET /api/logs': async (request, response) => {
    const url = new URL(request.url, 'http://localhost')
    const name = url.searchParams.get('file') || 'dsh.log'
    const lines = Math.min(Number(url.searchParams.get('lines')) || 300, 5000)
    const files = logFiles()
    const target = files.find((entry) => entry.name === name || entry.path === name)
    if (!target) return badRequest(response, 'log-not-found', 404)

    let text = ''
    try {
      text = await tailFile(target.path, MAX_TAIL_BYTES)
    } catch (error) {
      return badRequest(response, `unreadable: ${error.message}`, 403)
    }
    const all = text.split('\n').map(cleanLine)
    const body = all.slice(Math.max(0, all.length - lines))
    json(response, 200, {
      file: target.name,
      path: target.path,
      sizeBytes: target.sizeBytes,
      modifiedAt: target.modifiedAt,
      truncated: all.length > lines,
      lines: body,
    })
  },

  'GET /api/logs/list': async (request, response) => {
    json(response, 200, { files: logFiles() })
  },

  'GET /api/versions': async (request, response) => {
    const url = new URL(request.url, 'http://localhost')
    const state = await versionState({ force: url.searchParams.get('refresh') === '1' })
    json(response, 200, state)
  },

  'POST /api/versions/install': async (request, response) => {
    let body
    try {
      body = await readBody(request)
    } catch (error) {
      return badRequest(response, error.message)
    }
    const version = String(body.version || '').trim()
    if (!version) return badRequest(response, 'missing-version')
    if (installJob) return badRequest(response, 'install-in-progress', 409)

    installJob = { version, startedAt: Date.now(), status: 'running' }
    json(response, 202, { ok: true, version, job: installJob })
    installVersion(version, {
      onProgress: (event) => Object.assign(installJob, event),
    })
      .then((result) => {
        installJob = result.ok
          ? { ...installJob, status: 'done', version: result.version }
          : { ...installJob, status: 'failed', error: result.error, detail: result.detail }
      })
      .catch((error) => {
        installJob = { ...installJob, status: 'failed', error: error?.message ?? String(error) }
      })
  },

  'GET /api/versions/job': async (request, response) => {
    const job = installJob
    json(response, 200, { job })
    // A terminal job is delivered once, then cleared. Keeping it forever makes
    // the UI toast + re-render on every poll (an infinite refresh loop), and
    // blocks the next install with a stale "install-in-progress".
    if (job && job.status !== 'running') installJob = null
  },

  'POST /api/versions/switch': async (request, response) => {
    let body
    try {
      body = await readBody(request)
    } catch (error) {
      return badRequest(response, error.message)
    }
    const version = String(body.version || '').trim()
    const result = switchVersion(version)
    if (!result.ok) return badRequest(response, result.error, 404)
    // Pick up the new binaries: stop first, then let the caller start again.
    await stopDsh()
    json(response, 200, result)
  },

  'POST /api/versions/remove': async (request, response) => {
    let body
    try {
      body = await readBody(request)
    } catch (error) {
      return badRequest(response, error.message)
    }
    const version = String(body.version || '').trim()
    const result = removeVersion(version)
    // 409 = the version is still in use; the UI tells the user to switch first.
    if (!result.ok) return badRequest(response, result.error, result.error === 'in-use' ? 409 : 404)
    // If the panel was about to launch the deleted version, stop so it does
    // not respawn into a missing directory.
    if (result.version === activeDshVersion()) await stopDsh()
    json(response, 200, result)
  },

  'POST /api/versions/prune': async (request, response) => {
    const removed = await pruneVersions()
    json(response, 200, { ok: true, removed })
  },

  'POST /api/service/start': async (request, response) => {
    // LAN reachability lives in the profile patch, so re-apply before launch:
    // dsh regenerates that file and edits elsewhere must not win.
    const binding = applyLanBinding()
    const result = await startDsh()
    json(response, result.ok ? 200 : 500, { ...result, binding })
    broadcast({ type: 'status', ...(await dshStatus()) })
  },

  'POST /api/service/stop': async (request, response) => {
    await stopDsh()
    json(response, 200, { ok: true, stopped: true })
    broadcast({ type: 'status', ...(await dshStatus()) })
  },

  'POST /api/service/restart': async (request, response) => {
    await stopDsh()
    await restartDsh()
    json(response, 200, { ok: true, restarted: true })
    broadcast({ type: 'status', ...(await dshStatus()) })
  },

  'GET /api/settings': async (request, response) => {
    json(response, 200, settingsView())
  },

  'POST /api/settings': async (request, response) => {
    let body
    try {
      body = await readBody(request)
    } catch (error) {
      return badRequest(response, error.message)
    }
    const config = loadConfig()
    const next = { ...config }

    for (const key of ['mode']) {
      if (body[key] !== undefined) next[key] = body[key]
    }
    // `lanBind` is tri-state and validated before it reaches disk:
    // false → loopback, '' → auto, a concrete literal IP → that NIC. dsh >=
    // 0.2.1-alpha.2 rejects wildcards outright, so never let one through.
    if (body.lanBind !== undefined) {
      const raw = body.lanBind
      if (raw === false || raw === null) next.lanBind = false
      else if (typeof raw === 'string' && raw.trim() && raw.trim() !== '0.0.0.0' && raw.trim() !== '::') {
        next.lanBind = lanAddresses().includes(raw.trim())
          ? raw.trim()
          : (lanAddresses()[0] || '')
      } else next.lanBind = ''
    }
    if (body.trustedHosts !== undefined) {
      next.trustedHosts = writeTrustedHosts(body.trustedHosts)
    }
    if (body.proxy !== undefined) next.proxy = { ...next.proxy, ...body.proxy }
    if (body.access !== undefined) next.access = { ...next.access, ...body.access }
    if (body.install !== undefined) next.install = { ...next.install, ...body.install }
    if (body.versions !== undefined) next.versions = { ...next.versions, ...body.versions }

    // saveConfig() 现在会在写盘失败时返回 { ok: false, error }（原子写 + 不吞错）,
    // 这里必须看返回值: 以前写失败也照样回 200 ok:true, 用户以为改了其实磁盘没动。
    const saved = saveConfig(next)
    if (saved?.ok === false) {
      return json(response, 500, { ok: false, error: saved.error })
    }
    // Persist first, then apply: applyLanBinding() reads loadConfig(), so doing
    // it before saveConfig() would write the *previous* setting's patch.
    if (body.lanBind !== undefined) {
      const binding = applyLanBinding()
      if (!binding.ok) {
        return json(response, 200, { ok: true, bindingError: binding.error, settings: settingsView() })
      }
      // The address just moved; a running dsh is still bound to the old one.
      await restartDsh()
    }
    json(response, 200, { ok: true, settings: settingsView() })
  },

  'GET /api/diagnostics': async (request, response) => {
    json(response, 200, runDiagnostics())
  },

  'GET /api/env': async (request, response) => {
    json(response, 200, environmentState())
  },

  'POST /api/env/install': async (request, response) => {
    json(response, 200, repairEnvironment())
  },

  'GET /api/resources': async (request, response) => {
    json(response, 200, readResources())
  },

  // dsh 进程树资源（区别于 /api/resources 的整机资源）：CPU + 常驻内存。
  'GET /api/usage': async (request, response) => {
    json(response, 200, GetCachedUsage())
  },

  'GET /api/workspace': async (request, response) => {
    json(response, 200, workspaceState())
  },

  'GET /api/workspace/browse': async (request, response) => {
    const url = new URL(request.url, 'http://localhost')
    const path = url.searchParams.get('path') || ''
    const result = listDirectory(path)
    json(response, result.ok ? 200 : (result.status ?? 400), result)
  },

  'GET /api/plugins': async (request, response) => {
    json(response, 200, pluginState())
  },

  'POST /api/plugins/inspect': async (request, response) => {
    let body
    try {
      body = await readBody(request)
    } catch (error) {
      return badRequest(response, error.message)
    }
    const spec = String(body.spec || '').trim()
    if (!spec) return badRequest(response, 'missing-package')
    const result = await inspectPackage(spec)
    json(response, result.ok ? 200 : 400, result)
  },

  'POST /api/plugins/install': async (request, response) => {
    let body
    try {
      body = await readBody(request)
    } catch (error) {
      return badRequest(response, error.message)
    }
    const spec = String(body.spec || '').trim()
    if (!spec) return badRequest(response, 'missing-package')
    if (pluginJob) return badRequest(response, 'install-in-progress', 409)

    pluginJob = { spec, startedAt: Date.now(), status: 'running' }
    json(response, 202, { ok: true, spec, job: pluginJob })
    installBundle(spec, {
      onProgress: (event) => Object.assign(pluginJob, event),
    })
      .then((result) => {
        pluginJob = result.ok
          ? { ...pluginJob, status: 'done', name: result.name, version: result.version }
          : { ...pluginJob, status: 'failed', error: result.error, detail: result.detail }
      })
      .catch((error) => {
        pluginJob = { ...pluginJob, status: 'failed', error: error?.message ?? String(error) }
      })
  },

  'GET /api/plugins/job': async (request, response) => {
    const job = pluginJob
    json(response, 200, { job })
    // Same consume-once rule as /api/versions/job: a terminal job is cleared
    // after it is handed back, so the Plugins tab stops re-toasting/re-rendering
    // and a future install is not rejected as "install-in-progress".
    if (job && job.status !== 'running') pluginJob = null
  },

  'POST /api/plugins/remove': async (request, response) => {
    let body
    try {
      body = await readBody(request)
    } catch (error) {
      return badRequest(response, error.message)
    }
    const name = String(body.name || '').trim()
    if (!name) return badRequest(response, 'missing-package')
    const result = await removeBundle(name)
    json(response, result.ok ? 200 : 400, result)
  },

  'POST /api/plugins/enable': async (request, response) => {
    let body
    try {
      body = await readBody(request)
    } catch (error) {
      return badRequest(response, error.message)
    }
    const name = String(body.name || '').trim()
    const enabled = body.enabled !== false
    if (!name) return badRequest(response, 'missing-package')
    json(response, 200, setBundleEnabled(name, enabled))
  },

  'POST /api/plugins/row': async (request, response) => {
    let body
    try {
      body = await readBody(request)
    } catch (error) {
      return badRequest(response, error.message)
    }
    const id = String(body.id || '').trim()
    const name = String(body.name || '').trim()
    const enabled = body.enabled !== false
    if (!id) return badRequest(response, 'missing-id')
    json(response, 200, setPluginEnabled(id, name, enabled))
  },
}

/** Read the tail of a file without loading the whole thing. */
async function tailFile(path, maxBytes) {
  const stat = statSync(path)
  const start = Math.max(0, stat.size - maxBytes)
  return new Promise((resolve, reject) => {
    const stream = createReadStream(path, { start, encoding: 'utf8' })
    let text = ''
    stream.on('data', (chunk) => { text += chunk })
    stream.on('error', reject)
    stream.on('end', () => resolve(text))
  })
}

/**
 * Forward one request to dsh and record it.
 *
 * This is the Go reference's `fngateway.go` Rewrite/ModifyResponse ported to
 * Node: it does NOT just forward bytes. dsh's browser-trust fence refuses the
 * privileged API (config read/write, model discovery → 403) and degrades the
 * plugin config panel to memory mode unless the request looks same-origin AND
 * the page declares `window.__DSH_TRANSPORT__.ownsHost`. The reference solved
 * this by rewriting Host/Origin/Sec-Fetch-Site to the loopback upstream and
 * injecting the transport shim into every HTML response. Without those, the
 * gateway serves the suite shell but "data is unreachable" — exactly the
 * symptom reported. See deepseek.harness.fnos/REVERSE_PROXY_ADAPTATION.md
 * problems #1 (403) and #4 (blank plugin config).
 *
 * WebSocket upgrades and SSE survive: only `text/html` bodies are buffered for
 * injection (HTML is small); everything else, and all streams, pipe straight
 * through.
 *
 * The upstream address is read back from the patch dsh was launched with rather
 * than assumed to be loopback: dsh binds exactly one address, so the moment it
 * is bound to a LAN IP it stops answering 127.0.0.1 — a hard-coded loopback
 * here would silently break LAN binding. See webserverHost().
 */

/** 插件接口的绝对路径前缀修正，注入到 dsh 页面的 `<head>` 里（早于任何页面脚本）。
 *
 *  dsh 插件的前端普遍把接口地址写死成**绝对路径**（dsh-im-connect 就是
 *  `const API_BASE = '/api/dsh-im-connect'`）。面板把 dsh 挂在 console 代理的
 *  `/p` 前缀下（fnOS 的应用网关外面还套着一层 `/app/<app>`），绝对路径不带
 *  前缀，请求便绕过 `/p/` 直接落进面板自己的 `/api/` 分支；面板路由表里当然
 *  没有插件的接口 → 404。症状是「本机直连 3080 一切正常，经面板域名访问插件
 *  全挂」，而且插件是第三方包，改它一次升级就被覆盖。
 *
 *  为什么不在面板的 `/api/` 分支里兜底：未注册的 `/api/*` 必须保持 404，
 *  否则那些已被删掉的管理接口会顺着兜底"复活"（smoke 里 "… is gone" 那一组
 *  断言锁的就是这件事，第一版兜底实现正是被它拦下来的）。所以在浏览器侧修，
 *  只给「以 `/` 开头、且没带当前前缀」的 URL 补前缀，其余一律原样放行：dsh
 *  自身的调用（它本来就走带前缀的路径）、任何相对路径、跨站绝对 URL 都不碰。
 *
 *  前缀从 `location.pathname` 现推（正则取到第一个 `/p` 段为止）：`/app/<app>`
 *  这一段是 fnOS 网关在面板之外加上去的，只有浏览器知道，服务端注入时看不到。
 *  挂在 `window.__DSH_PROXY_PREFIX__` 上纯为诊断方便（面板日志/控制台能直接看到
 *  当前推出来的前缀）。
 */
const DSH_PREFIX_SHIM = '<script>(function(){try{' +
  'var m=location.pathname.match(/^(.*?\\/p)(?=\\/|$)/);if(!m)return;' +
  'var p=m[1];window.__DSH_PROXY_PREFIX__=p;' +
  'var fix=function(u){if(typeof u!=="string"||u.charAt(0)!=="/"||u.charAt(1)==="/")return u;' +
  'return u===p||u.indexOf(p+"/")===0?u:p+u};' +
  'var f=window.fetch;if(f)window.fetch=function(i,init){try{if(typeof i==="string")i=fix(i)}catch(_){}return f.call(this,i,init)};' +
  'var o=window.XMLHttpRequest&&XMLHttpRequest.prototype.open;' +
  'if(o)XMLHttpRequest.prototype.open=function(method,url){try{if(typeof url==="string")arguments[1]=fix(url)}catch(_){}return o.apply(this,arguments)};' +
  'var W=window.WebSocket;if(W){var W2=function(url,protocols){var u=fix(typeof url==="string"?url:String(url));' +
  'return protocols===undefined?new W(u):new W(u,protocols)};W2.prototype=W.prototype;window.WebSocket=W2}' +
  'var E=window.EventSource;if(E){var E2=function(url,config){return config===undefined?new E(fix(url)):new E(fix(url),config)};' +
  'E2.prototype=E.prototype;window.EventSource=E2}' +
  'var b=navigator.sendBeacon;if(b)navigator.sendBeacon=function(url,data){try{url=fix(url)}catch(_){}return b.call(navigator,url,data)};' +
  '}catch(_){}})();</script>'

/** Injected into every HTML `<head>`: hide the desktop "open config" button,
 *  declare the native-host privilege branch (REVERSE_PROXY_ADAPTATION #4/#5), and
 *  put back the `/p` prefix that plugins hardcoding absolute API paths drop. */
const DSH_HTML_SHIM = '<style>[data-slot="settings.action"] { display: none !important; }</style>' +
  '<script>try{window.__DSH_TRANSPORT__=Object.assign(window.__DSH_TRANSPORT__||{},{ownsHost:true});}catch(_){}</script>' +
  DSH_PREFIX_SHIM

/** Insert `shim` right after `<head...>` (or prepend when there is no head). */
function injectDshHtml(body, shim) {
  const lower = body.toString('latin1').toLowerCase()
  const idx = lower.indexOf('<head')
  if (idx !== -1) {
    const close = body.indexOf(0x3e /* '>' */, idx) // first '>' after <head
    if (close !== -1) {
      return Buffer.concat([body.subarray(0, close + 1), Buffer.from(shim), body.subarray(close + 1)])
    }
  }
  return Buffer.concat([Buffer.from(shim), body])
}

/** Strip a loopback authority from a redirect Location so the client stays on
 *  the gateway host instead of drifting to 127.0.0.1 (Go `rewriteGatewayLocation`). */
/**
 * Rewrite a `Location` that points back at dsh's loopback listener.
 *
 * Upstream thinks it lives at `127.0.0.1:<dsh port>`, so any redirect it
 * issues carries that authority. Handing it to the browser verbatim sends the
 * client to *its own* loopback — nothing is listening there, so the page comes
 * up blank (or "connection refused") instead of following the redirect inside
 * the proxy. Rewriting to a path keeps the browser on the origin it is already
 * talking to.
 *
 * `pathPrefix` matters: under the console proxy dsh lives at `/p/`, so a bare
 * `/login` would escape the prefix and 404. Put the prefix back on.
 */
function stripLoopbackLocation(loc, pathPrefix = '') {
  if (!loc) return loc
  try {
    const u = new URL(loc, 'http://localhost')
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1') {
      const path = u.pathname + (u.search || '') + (u.hash || '')
      // 已经带前缀就不要再加（避免 /p/p/）。
      return pathPrefix && !path.startsWith(pathPrefix) ? `${pathPrefix}${path}` : path
    }
  } catch {}
  return loc
}

/**
 * Inject `crossorigin="use-credentials"` into `<link rel="manifest">` so the
 * gateway auth cookie rides the manifest request (Go `rewriteFnGatewayHtml` step 1).
 *
 * Accepts a Buffer or a string and always returns a Buffer, matching the
 * `injectHtmlHead` step that runs next. It used to call `.replace()` on whatever
 * it was handed, but the caller passes the output of {@link injectDshHtml},
 * which is a Buffer — so `body.replace is not a function` threw on *every* HTML
 * response and, being unhandled inside the response 'end' handler, surfaced as
 * an uncaughtException and killed the proxy for that request. A Buffer has no
 * `.replace`, and no `.toString()` with a UTF-8 argument would either: multi-byte
 * characters would be mangled and the byte offsets of the injected shim would
 * not match, so the HTML must be edited as text and re-encoded.
 */
function injectManifestCredentials(body) {
  const isBuffer = Buffer.isBuffer(body)
  const text = isBuffer ? body.toString('utf8') : String(body ?? '')
  const re = /<link\b[^>]*\brel=["']manifest["'][^>]*>/gi
  // Nothing to do → hand back the ORIGINAL buffer. Re-encoding a document that
  // had no manifest link would replace any byte sequence that is not valid UTF-8
  // with U+FFFD for no benefit.
  re.lastIndex = 0
  if (!re.test(text)) return isBuffer ? body : Buffer.from(text, 'utf8')
  const out = text.replace(re, (match) => {
    if (!/crossorigin/i.test(match)) {
      return match.replace(/<link/i, '<link crossorigin="use-credentials"')
    }
    return match
  })
  return Buffer.from(out, 'utf8')
}

async function proxyToDsh(request, response, { pathPrefix }) {
  const target = listenPort()
  const upstreamHost = webserverHost()
  const authority = `${upstreamHost}:${target}`
  const headers = { ...request.headers }
  // 升级请求（WebSocket）必须把握手头原样送上游：剥掉 `Upgrade` / `Connection` /
  // `Sec-WebSocket-*` 会让 dsh 把 WS 当普通 HTTP 请求处理，路由不匹配 → 404，
  // 前端 `client.js` 的 remote.mux 永远握手失败 → 「连接断开」。因此只在非升级
  // 请求上剥 hop-by-hop 头。
  const isUpgrade = Boolean(request.headers.upgrade)
  const hops = isUpgrade
    ? ['host', 'proxy-connection', 'te', 'trailers', 'transfer-encoding']
    : ['host', 'connection', 'upgrade', 'proxy-connection', 'te', 'trailers', 'transfer-encoding']
  for (const hop of hops) {
    delete headers[hop]
  }
  if (isUpgrade) {
    // Connection 逐跳、必须由代理自己声明；Sec-WebSocket-* 必须透传。
    headers.connection = 'Upgrade'
    headers.upgrade = request.headers.upgrade
  }
  // 回环 Host：上游计算的 authority 恒定（Go Rewrite 阶段）。
  headers.host = authority
  // 改写为回环同源 Origin，过 dsh browser-trust fence 的特权 API 403（问题 #1）。
  headers.origin = `http://${authority}`
  // same-origin，防止跨站/iframe 标记被上游拦截。
  headers['sec-fetch-site'] = 'same-origin'
  // 禁用压缩，保证下面能对 HTML 做注入（Go 版同款）。
  headers['accept-encoding'] = 'identity'

  const realIp = clientIp(request.socket, request.headers)
  if (realIp) headers['x-forwarded-for'] = realIp

  // 会话代持：面板已从 dsh 的 Launch Token 换取 `dsh-auth-*` Cookie，
  // 转发时注入，剥离客户端旧凭据（对齐 Go 版 fngateway Rewrite 的 appendDshSessionCookie）。
  // 这是过 dsh 第二道闸（token gate 401）的关键，替代旧版 patch 上游 isAuthenticated。
  const sessionCookie = await GetDshSessionCookie()
  if (sessionCookie) {
    headers.cookie = appendDshSessionCookie(request.headers.cookie, sessionCookie)
  }

  // 还原被折叠的 /plugins/?? 多路复用请求（问题 #7：连续问号折叠）。
  // 对齐 Go 版 fngateway.go：`pr.Out.URL.Path == "/plugins/" && !HasPrefix(RawQuery,"?")`。
  // 关键：RawQuery 是不含前导 `?` 的查询串。`/plugins/??client.js` 解析后
  // RawQuery = `?client.js`（以 `?` 开头，说明 `??` 完好，不还原）；
  // 被某层折叠成 `/plugins/?client.js` 时 RawQuery = `client.js`（不以 `?` 开头），
  // 补一个 `?` 还原成 `??client.js`。绝不能对完好的 `??` 再加 `?`（会变 `???` 404）。
  let upstream = request.url.slice(pathPrefix.length) || '/'
  const qIdx = upstream.indexOf('?')
  const upPath = qIdx >= 0 ? upstream.slice(0, qIdx) : upstream
  const rawQuery = qIdx >= 0 ? upstream.slice(qIdx + 1) : '' // 不含前导 `?`（对应 Go RawQuery）
  if (upPath === '/plugins/' && !rawQuery.startsWith('?')) {
    upstream = `${upPath}?${rawQuery}` // '/plugins/' + '?' + 'client.js...' == '/plugins/??client.js...'
  }

  const startedAt = Date.now()
  const visit = (status) => {
    // recordVisit 返回它刚写入的完整快照，直接当广播事件发出去：否则广播
    // 里的字段（path / agent / ts）就得在这里和 recordVisit 各写一遍，两边
    // 一旦不同步，前端通过推送更新时就只更新得动 IP、其余三行永远是旧的。
    const recorded = recordVisit({
      ip: realIp,
      method: request.method,
      path: upstream,
      status,
      userAgent: request.headers['user-agent'],
    })
    if (recorded) broadcast({ type: 'visit', ...recorded })
  }

  const proxied = httpRequest(
    { host: upstreamHost, port: target, path: upstream, method: request.method, headers },
    (upstreamResponse) => {
      const status = upstreamResponse.statusCode ?? 502
      const contentType = String(upstreamResponse.headers['content-type'] || '').toLowerCase()
      const out = { ...upstreamResponse.headers }
      // 101 Switching Protocols 里 `Connection: Upgrade` / `Upgrade` 是握手结果的一部分，
      // 剥掉会让浏览器判定握手失败（"WebSocket is closed before the connection is
      // established"）。其余情况才按逐跳头剥掉。
      if (!(isUpgrade && status === 101)) {
        delete out['connection']
        delete out['transfer-encoding']
      }

      // SSE：流式直通，只修缓冲/压缩头，不读 body（Go ModifyResponse 同款）。
      if (contentType.startsWith('text/event-stream')) {
        out['cache-control'] = 'no-cache, no-transform'
        out['x-accel-buffering'] = 'no'
        delete out['content-length']
        response.writeHead(status, out)
        upstreamResponse.pipe(response)
        visit(status)
        return
      }

      // HTML：读完整 body，移除 CSP、注入 __DSH_TRANSPORT__ 补丁、禁用强缓存。
      if (contentType.includes('text/html')) {
        proxyHtml({
          status,
          headers: out,
          upstream: upstreamResponse,
          response,
          onDone: visit,
          pathPrefix,
        })
        return
      }

      // 其它（JS/CSS/图片/JSON/字体）：原样转发，仅剥重定向里的回环主机。
      if (out['location']) out['location'] = stripLoopbackLocation(out['location'], pathPrefix)
      delete out['content-length']
      response.writeHead(status, out)
      upstreamResponse.pipe(response)
      visit(status)
    },
  )
  proxied.on('error', (error) => {
    if (response.headersSent) {
      response.end()
      return
    }
    json(response, 502, {
      error: 'dsh-unreachable',
      detail: error.code === 'ECONNREFUSED' ? `nothing listening on ${upstreamHost}:${target}` : error.message,
    })
  })
  if (request.headers.upgrade) {
    // Upgrade requests need the socket wired through, not piped bodies.
    request.on('data', (chunk) => proxied.write(chunk))
    request.on('end', () => proxied.end())
  } else {
    request.pipe(proxied)
  }
}

/**
 * WebSocket 反代（socket 级转发）。
 *
 * 升级请求不会走普通 HTTP handler：Node 把它们单独派发到 server 的 'upgrade'
 * 事件，proxyToDsh() 拿不到 response，也就永远不会执行——之前 /p/ 与 28002 上
 * 所有非 /ws 的 WS 握手都在这里被吞掉（console 侧回 404，lan-proxy 侧直接销毁
 * socket），前端 `remote.mux` 于是永远连不上。这里显式做一次握手并把两条裸 socket
 * 互相对接，与 cmd/proxy.py 的 _relay() 同款。
 */
async function proxyUpgradeToDsh(request, socket, head, { pathPrefix }) {
  // 客户端 socket 必须在第一个 await 之前就有 error 兜底：换 cookie 的窗口期里
  // 浏览器断开（重连风暴常态）会 emit 'error'，无监听即 uncaughtException →
  // 整个面板崩溃。先挂上；upstreamSocket 引用由闭包在 upgrade 成功后补齐。
  let upstreamSocketRef = null
  socket.once('error', () => {
    try { socket.destroy() } catch { /* ignore */ }
    if (upstreamSocketRef) { try { upstreamSocketRef.destroy() } catch { /* ignore */ } }
  })
  const target = listenPort()
  const upstreamHost = webserverHost()
  const authority = `${upstreamHost}:${target}`
  const headers = { ...request.headers }
  // 只剥逐跳头；Connection / Upgrade 由本代理自己声明，Sec-WebSocket-* 必须透传。
  for (const hop of ['host', 'proxy-connection', 'te', 'trailers', 'transfer-encoding']) {
    delete headers[hop]
  }
  headers.connection = 'Upgrade'
  headers.upgrade = request.headers.upgrade
  headers.host = authority
  headers.origin = `http://${authority}`
  headers['sec-fetch-site'] = 'same-origin'
  headers['accept-encoding'] = 'identity'
  const realIp = clientIp(request.socket, request.headers)
  if (realIp) headers['x-forwarded-for'] = realIp
  const sessionCookie = await GetDshSessionCookie()
  if (sessionCookie) headers.cookie = appendDshSessionCookie(request.headers.cookie, sessionCookie)

  let upstream = request.url.slice(pathPrefix.length) || '/'
  const qIdx = upstream.indexOf('?')
  const upPath = qIdx >= 0 ? upstream.slice(0, qIdx) : upstream
  const rawQuery = qIdx >= 0 ? upstream.slice(qIdx + 1) : ''
  // 404 真凶修复：折叠还原不再只认 client.js。任何 /plugins/ + 被 gateway
  // 折叠成裸 query 的多路复用资源（worker.js、hash 化资源名等）都要还原，
  // 与 Go 版 `!HasPrefix(RawQuery, "?")` 行为对齐（Go 版没有文件名过滤）。
  if (upPath === '/plugins/' && !rawQuery.startsWith('?')) {
    upstream = `${upPath}?${rawQuery}`
  }

  const startedAt = Date.now()
  const fail = (error, status, detail) => {
    try {
      socket.write(`HTTP/1.1 ${status} ${detail}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    } catch { /* socket already gone */ }
    socket.destroy()
    recordVisit({
      ip: realIp,
      method: request.method,
      path: upstream,
      status,
      userAgent: request.headers['user-agent'],
    })
    console.log(`[ws-proxy] ${upstream} failed: ${error}`)
  }

  const proxied = httpRequest({ host: upstreamHost, port: target, path: upstream, method: request.method, headers })
  // 握手阶段超时：上游 TCP 连上却迟迟不回 101 时（dsh 慢启动/卡死），
  // 之前 proxied 永远挂起，客户端 socket 跟着挂。10s 内没有 upgrade/response
  // 就当 504 收尾，两侧都销毁。
  const handshakeTimer = setTimeout(() => {
    try { proxied.destroy() } catch { /* ignore */ }
    fail('handshake-timeout', 504, 'Gateway Timeout')
  }, 10000)
  handshakeTimer.unref?.()

  proxied.on('upgrade', (upstreamResponse, upstreamSocket, upstreamHead) => {
    try {
      // 101 的响应头就是握手结果本身，逐跳头必须原样带回（除 transfer-encoding）。
      const out = {}
      for (const [key, value] of Object.entries(upstreamResponse.headers)) {
        const lower = key.toLowerCase()
        if (lower === 'transfer-encoding') continue
        out[key] = value
      }
      // 上游头是 HTTP/1.1 大小写不敏感的，重复的 Connection/Upgrade 会被浏览器
      // 判为非法握手（服务端记 101，客户端直接 failed）。所以只在缺失时补。
      const hasConnection = Object.keys(out).some((key) => key.toLowerCase() === 'connection')
      const hasUpgrade = Object.keys(out).some((key) => key.toLowerCase() === 'upgrade')
      if (!hasConnection) out.Connection = 'Upgrade'
      if (!hasUpgrade) out.Upgrade = upstreamResponse.headers.upgrade || request.headers.upgrade
      // 逐个头写一行；同名的只能出现一次。
      const seen = new Set()
      let headText = `HTTP/1.1 101 Switching Protocols\r\n`
      for (const [key, value] of Object.entries(out)) {
        const lower = key.toLowerCase()
        if (seen.has(lower)) continue
        seen.add(lower)
        headText += `${key}: ${value}\r\n`
      }
      headText += '\r\n'
      socket.write(headText)
      clearTimeout(handshakeTimer)
      socket.setNoDelay(true)
      upstreamSocket.setNoDelay(true)
      // 升级后 socket 长期空闲，继承的 timeout 会把隧道掐断（同 proxy.py 的 None）。
      socket.setTimeout(0)
      upstreamSocket.setTimeout(0)
      if (upstreamHead && upstreamHead.length) socket.write(upstreamHead)
      if (head && head.length) upstreamSocket.write(head)
      socket.on('error', () => upstreamSocket.destroy())
      upstreamSocket.on('error', () => socket.destroy())
      // 对称 close 清理：一侧被 destroy()（非 error 路径，如握手兜底、对端半关闭）
      // 时 pipe 只 unpipe 不销毁对端 → 半死连接泄漏一条到 dsh 的 socket。
      // 双向互挂 close，先到者赢。
      upstreamSocketRef = upstreamSocket
      socket.on('close', () => { try { upstreamSocket.destroy() } catch { /* ignore */ } })
      upstreamSocket.on('close', () => { try { socket.destroy() } catch { /* ignore */ } })
      upstreamSocket.pipe(socket).pipe(upstreamSocket)
      recordVisit({
        ip: realIp,
        method: request.method,
        path: upstream,
        status: 101,
        userAgent: request.headers['user-agent'],
      })
    } catch (error) {
      fail(error?.message ?? error, 502, 'Bad Gateway')
    }
  })

  // 上游以普通响应拒绝升级（404/401/400…）：原样回给客户端，别假装成功。
  proxied.on('response', (upstreamResponse) => {
    clearTimeout(handshakeTimer)
    const status = upstreamResponse.statusCode ?? 502
    let text = `HTTP/1.1 ${status} ${upstreamResponse.statusMessage || ''}\r\n`
    for (const [key, value] of Object.entries(upstreamResponse.headers)) {
      if (key.toLowerCase() === 'transfer-encoding' || key.toLowerCase() === 'content-length') continue
      text += `${key}: ${value}\r\n`
    }
    text += 'Connection: close\r\nContent-Length: 0\r\n\r\n'
    try { socket.end(text) } catch { /* ignore */ }
    upstreamResponse.resume()
    recordVisit({
      ip: realIp,
      method: request.method,
      path: upstream,
      status,
      userAgent: request.headers['user-agent'],
    })
  })

  proxied.on('error', (error) => {
    clearTimeout(handshakeTimer)
    fail(error?.code ?? error?.message ?? error, 502, 'Bad Gateway')
  })

  proxied.end()
}

/**
 * 安全包装：proxyUpgradeToDsh 是 async，两个 upgrade 事件调用点都不 await。
 * 任何 rejection（GetDshSessionCookie 失败、写 socket 抛错）都会变成
 * unhandledRejection —— Node 默认策略直接崩掉面板。统一在这里兜住并销毁
 * 客户端 socket，调用点保持一行。
 */
function proxyUpgradeToDshSafe(request, socket, head, opts) {
  proxyUpgradeToDsh(request, socket, head, opts).catch((error) => {
    console.log(`[ws-proxy] upgrade failed: ${error?.message ?? error}`)
    try { socket.destroy() } catch { /* ignore */ }
  })
}

/**
 * A dedicated LAN-only reverse proxy: it forwards every request straight to
 * dsh (same upstream resolution as `/p/`), so a client on the same network can
 * open `http://<NAS-IP>:28002` and land directly in the suite — no `/p/` path,
 * no panel UI, no `/api/` surface. Session holding (dashboard-session.js)
 * supplies the `dsh-auth-*` cookie upstream, so this port needs no token.
 *
 * It still passes the Host/Origin trust fence: the panel's trusted-host list
 * (loopback + local LAN addresses) governs who may reach it, identical to the
 * main console server. Session holding (dashboard-session.js) supplies the
 * `dsh-auth-*` cookie upstream, so this port needs no token either.
 */
export function createLanProxyServer() {
  const server = createServer((request, response) => {
    const startedAt = Date.now()

    // Same trust fence as the console server, so a stranger's Host header
    // can't drive the proxy (DNS rebinding) any more than it can the UI.
    const trust = isTrustedRequest(request.headers)
    if (!trust.ok) {
      response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      response.end(`403 untrusted host (${requestHost(request.headers) || 'none'}: ${trust.reason})\n`)
      return
    }

    // Everything that isn't rejected goes upstream to dsh verbatim.
    proxyToDsh(request, response, { pathPrefix: '' })

    response.once('finish', () => {
      const ms = Date.now() - startedAt
      if (ms > 2000) console.log(`[lan-proxy] slow ${request.method} ${request.url} ${ms}ms`)
    })
  })

  // LAN 直连同样要把 dsh 的 remote.mux 升级请求接上去，否则连 28002 也连不上。
  server.on('upgrade', (request, socket, head) => {
    try {
      const trust = isTrustedRequest(request.headers)
      if (!trust.ok) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
        socket.destroy()
        return
      }
      proxyUpgradeToDshSafe(request, socket, head, { pathPrefix: '' })
    } catch (error) {
      console.log(`[lan-proxy] upgrade handler failed: ${error?.message ?? error}`)
      try { socket.destroy() } catch { /* ignore */ }
    }
  })

  return server
}

/** 单个 HTML 响应允许驻留内存做注入的上限。超过即放弃注入、原样透传。 */
const HTML_BUFFER_CAP = 8 * 1024 * 1024

/**
 * HTML 响应处理：移除 CSP → 注入 __DSH_TRANSPORT__ 补丁 → 禁用强缓存。
 *
 * 上限保护是必要的（上游误标 content-type 或超大 HTML 会让单请求吃任意内存），
 * 但**旧实现的"超限时原样透传"是错的**：它在 'data' 里
 * `if (buffered <= CAP) chunks.push(c)`，超限后停止收集，最后
 * `Buffer.concat(chunks)` 得到的是被截断的前 8MB，而且还用
 * `content-length = body.length` 把这个截断长度**声明成完整长度** —— 客户端拿到
 * 一个残缺页面却毫无提示（触发概率低，dsh 的 HTML 通常几十 KB，但逻辑是错的）。
 *
 * 现在超限分支是真的管道直通：
 *   - content-length 已声明且超限 → 从第一个字节起就 pipe，连缓冲都不建；
 *   - chunked（无 content-length）中途超限 → 把已收到的部分写出，剩余继续 pipe，
 *     并且**删掉 content-length** 交给分块编码，绝不声明一个错误的长度。
 */
function proxyHtml({ status, headers, upstream, response, onDone, pathPrefix = '' }) {
  /** 与注入无关、两种路径都要改的响应头。 */
  const harden = (out) => {
    delete out['content-security-policy']
    delete out['content-security-policy-report-only']
    // 重定向同样要走回环剥离：上游返回的 302 常带 HTML body，于是落在这个
    // 分支而非上面的「其它」分支——漏在这里等于把浏览器送去它自己的
    // 127.0.0.1:3080，页面就是一片空白。
    if (out['location']) out['location'] = stripLoopbackLocation(out['location'], pathPrefix)
    out['cache-control'] = 'no-store, no-cache, must-revalidate, max-age=0'
    out['pragma'] = 'no-cache'
    out['expires'] = '0'
    delete out['etag']
    delete out['last-modified']
    out['content-type'] = 'text/html; charset=utf-8'
    return out
  }

  const chunks = []
  let buffered = 0
  let streaming = false

  // 'error' 监听必须在任何提前 return 之前挂上。IncomingMessage 的 'error' 没有
  // 监听器就是 uncaughtException；而且 declaredTooBig 分支直接 pipe，若中途出错
  // 客户端会一直挂到超时（pipe 只负责解绑，不会结束 response）。
  upstream.on('error', () => {
    if (!response.headersSent) response.writeHead(502)
    try { response.end() } catch { /* already ended */ }
  })

  const startStreaming = () => {
    if (streaming) return
    streaming = true
    const out = harden({ ...headers })
    // 超限即放弃注入。长度未知/不完整，交给分块编码，不声明 content-length。
    delete out['content-length']
    response.writeHead(status, out)
    for (const chunk of chunks) response.write(chunk)
    chunks.length = 0
    upstream.pipe(response)
  }

  const declared = Number(upstream.headers['content-length'])
  if (Number.isFinite(declared) && declared > HTML_BUFFER_CAP) {
    startStreaming()
    onDone(status)
    return
  }

  upstream.on('data', (chunk) => {
    if (streaming) return
    buffered += chunk.length
    chunks.push(chunk)
    // chunked 响应没有声明长度，只能边收边判：一旦超限立刻切直通。
    if (buffered > HTML_BUFFER_CAP) {
      startStreaming()
      onDone(status)
    }
  })

  upstream.on('end', () => {
    if (streaming) return
    // 对齐 Go 版 rewriteFnGatewayHtml：先给 manifest 注入 crossorigin
    // （网关鉴权 Cookie 携带），再注入特权声明 + 样式隐藏补丁。
    //
    // This runs inside a stream 'end' handler, where a throw is an
    // uncaughtException — and it did throw, on a Buffer-vs-string type
    // mismatch in injectManifestCredentials, which broke every HTML page
    // the panel proxied. Injection is a convenience (a privilege hint and
    // a hidden button), not a correctness requirement, so a failure here
    // must degrade to "serve the page unmodified" instead of dropping the
    // request.
    const raw = Buffer.concat(chunks)
    chunks.length = 0
    let body = raw
    try {
      body = injectDshHtml(injectManifestCredentials(raw), DSH_HTML_SHIM)
    } catch (error) {
      body = raw
      console.log(`[proxy] html injection skipped: ${error?.message ?? error}`)
    }
    const out = harden({ ...headers })
    out['content-length'] = body.length
    response.writeHead(status, out)
    response.end(body)
    onDone(status)
  })
}

/** `child` 是否真的位于 `dir` 内（同目录本身算内，同级同名前缀不算）。 */
function withinDir(child, dir) {
  return child === dir || child.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`)
}

async function serveStatic(request, response, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const full = join(UI_DIR, normalize(relative).replace(/^(\.\.[/\\])+/, ''))
  // 前缀判断必须带分隔符：/ui 与 /ui-other 是同级目录，裸 startsWith('/ui')
  // 会把后者也算进 ui 目录内。
  if (!withinDir(full, UI_DIR) || !existsSync(full) || !statSync(full).isFile()) {
    return badRequest(response, 'not-found', 404)
  }
  // 符号链接逃逸：前缀校验是词法的，createReadStream 会跟随 ui 目录内指向
  // 外部的 symlink 读取任意文件。realpath 校验真实路径仍在 UI_DIR 内。
  try {
    const real = realpathSync(full)
    if (!withinDir(real, realpathSync(UI_DIR))) return badRequest(response, 'not-found', 404)
  } catch { return badRequest(response, 'not-found', 404) }
  response.writeHead(200, {
    'content-type': MIME[extname(full).toLowerCase()] || 'application/octet-stream',
    'cache-control': 'no-cache',
  })
  const stream = createReadStream(full)
  stream.on('error', () => { try { response.destroy() } catch { /* ignore */ } })
  stream.pipe(response)
}

export function createConsoleServer() {
  const server = createServer(async (request, response) => {
    const startedAt = Date.now()
    const url = new URL(request.url, 'http://localhost')
    const pathname = url.pathname
    // 每个 response 必须有 error 兜底：客户端中途断开时后续写操作会在
    // response 上 emit 'error'，无监听即 uncaughtException → 面板崩溃。
    response.on('error', () => { /* client went away mid-response; nothing to do */ })

    // The trust fence runs first: an untrusted Host never reaches routing.
    // Deliberately Host/Origin-based, not socket-peer-based — see
    // dashboard-trust.js for why the peer check would let DNS rebinding in.
    const trust = isTrustedRequest(request.headers)
    if (!trust.ok) {
      response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      response.end(`403 untrusted host (${requestHost(request.headers) || 'none'}: ${trust.reason})\n`)
      return
    }

    try {
      if (pathname.startsWith('/api/')) {
        const key = `${request.method} ${pathname}`
        const handler = routes[key]
        if (!handler) return badRequest(response, 'no-such-endpoint', 404)
        // Authentication was removed: fnOS's gateway already authenticated the
        // caller. Every route is served once it passes the trust fence above.
        await handler(request, response)
        return
      }

      const proxyEnabled = loadConfig().proxy?.enabled !== false
      const prefix = loadConfig().proxy?.pathPrefix || '/p'
      if (proxyEnabled && (pathname === prefix || pathname.startsWith(`${prefix}/`))) {
        await proxyToDsh(request, response, { pathPrefix: prefix })
        return
      }

      if (pathname.startsWith('/assets/') || pathname === '/' || /\.(?:js|css|png|svg|ico|woff2)$/.test(pathname)) {
        await serveStatic(request, response, pathname)
        return
      }

      badRequest(response, 'not-found', 404)
    } catch (error) {
      // handler 可能在已经 end() 之后才抛错（先 json 再 await 的路由），
      // 对已结束的 response 二次 writeHead 会抛 ERR_STREAM_ALREADY_FINISHED
      // 或在 response 上 emit 'error'（全程无监听）→ uncaughtException。
      if (!response.headersSent && !response.writableEnded) {
        json(response, 500, { error: 'internal', detail: String(error?.message ?? error) })
      } else {
        console.log(`[console] post-response error: ${error?.message ?? error}`)
      }
    } finally {
      response.once('finish', () => {
        const ms = Date.now() - startedAt
        if (ms > 2000) console.log(`[console] slow ${request.method} ${pathname} ${ms}ms`)
      })
    }
  })

  // WebSocket upgrade: `/ws` becomes a push channel for status/usage/visit.
  // The trust fence applies here too — an untrusted Host can't open a socket.
  //
  // The whole handler is wrapped: an exception thrown inside an `upgrade`
  // listener is an uncaught exception, and this process supervises dsh, holds
  // the panel's only watchdog, and is restarted by fnOS at best every few
  // minutes. One bad frame must never be able to take the panel down.
  server.on('upgrade', (request, socket, head) => {
    try {
      const pathname = new URL(request.url, 'http://localhost').pathname
      if (pathname === '/ws') {
        const trust = isTrustedRequest(request.headers)
        if (!trust.ok) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
          socket.destroy()
          return
        }
        if (!acceptWebSocket(request, socket, head)) {
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
          socket.destroy()
        }
        return
      }
      // 其余升级请求（例如 dsh 的 /api/remote.mux）必须转给上游，不能在这里 404。
      const proxyEnabled = loadConfig().proxy?.enabled !== false
      const prefix = loadConfig().proxy?.pathPrefix || '/p'
      if (proxyEnabled && (pathname === prefix || pathname.startsWith(`${prefix}/`))) {
        proxyUpgradeToDshSafe(request, socket, head, { pathPrefix: prefix })
        return
      }
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
      socket.destroy()
    } catch (error) {
      console.log(`[ws] upgrade handler failed: ${error?.message ?? error}`)
      try { socket.destroy() } catch { /* ignore */ }
    }
  })

  // 状态机变更 → 推送 status 事件（对齐 Go 版 SubscribeState）。
  // usage 变化 → 推送 usage 事件（对齐 Go 版 SubscribeUsage）。
  //
  // These live inside createConsoleServer but push state for the whole process,
  // so they are registered only once. A second createConsoleServer() (the smoke
  // test builds one) would otherwise double every broadcast and leak the
  // previous server's closure for the lifetime of the process.
  if (!subscribersRegistered) {
    subscribersRegistered = true

    SubscribeState(() => {
      if (wsClients.size === 0) return
      // A rejecting dshStatus() must not become an unhandled rejection here.
      buildStatusPayload()
        .then((payload) => {
          broadcast({ type: 'status', ...payload })
        })
        .catch((error) => console.log(`[ws] status push failed: ${error?.message ?? error}`))
    })
    SubscribeUsage((usage) => {
      if (wsClients.size === 0) return
      broadcast({ type: 'usage', ...usage })
    })
  }

  return server
}

/**
 * Close every push socket. Called on SIGTERM/SIGINT so a restarting panel does
 * not leave the browser holding sockets the server will never answer — the
 * client would otherwise sit in its 2s reconnect loop through the whole
 * restart window and each attempt logs a failure.
 */
export function closeAllWebSockets() {
  for (const socket of wsClients) {
    try { socket.destroy() } catch { /* ignore */ }
  }
  wsClients.clear()
}

// `stripLoopbackLocation` 一并导出：它把 dsh 打印的回环地址改写成面板内可点开的
// 路径（见 /api/status 的 session.entry），门禁要单独钉住这条规则。
export { routes, UI_DIR, broadcast, stripLoopbackLocation }
