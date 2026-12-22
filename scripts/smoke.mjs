#!/usr/bin/env node
/**
 * End-to-end smoke test, runnable on the NAS or on a dev box.
 *
 * It boots the real panel against a throwaway DATA_DIR, drives its HTTP API the
 * way the browser does, and asserts the behaviour that actually matters:
 *  - the trust fence rejects an untrusted Host,
 *  - there is no auth gate (fnOS's gateway authenticates; the panel serves once
 *    the trust fence passes, and ignores any x-console-key header),
 *  - every view's endpoint answers with the shape the UI expects,
 *  - the reverse proxy records a visit (the whole reason it exists),
 *  - log tailing survives a file it cannot read.
 *
 * Nothing here touches the real dsh instance: DSH_PORT points at a stub the
 * test starts itself, so `npm run smoke` is safe on a live box.
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { connect } from 'node:net'
import { runInNewContext } from 'node:vm'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const PANEL_PORT = 29001
const STUB_PORT = 29000
const PASSWORD = 'smoke-test-key'

const sandbox = mkdtempSync(join(tmpdir(), 'fnos-dsh-manager-smoke-'))
const dataDir = join(sandbox, 'data')
const homeDir = join(dataDir, 'dsh_home')
mkdirSync(join(homeDir, 'profiles', 'web'), { recursive: true })
mkdirSync(join(dataDir, 'logs'), { recursive: true })
writeFileSync(join(homeDir, '.credentials.yaml'), `DEEPSEEK_API_KEY: ${PASSWORD}\n`)
writeFileSync(join(dataDir, 'dsh.log'), 'stub log line one\nstub log line two\n')

const checks = []
function check(name, condition, detail) {
  checks.push({ name, ok: Boolean(condition), detail })
  console.log(`${condition ? 'ok  ' : 'FAIL'}  ${name}${condition || !detail ? '' : ` — ${detail}`}`)
}

/**
 * True when `path` parses as JavaScript.
 *
 * A patch that rewrites source can look right in a string match and still be a
 * syntax error — the one that motivated this helper left a stray `;` between
 * the injected `catch` block and the `try` that followed. `node --check` is the
 * cheapest way to catch that class of bug, and it is the same check the suite
 * already relies on for the injected shim.
 */
async function syntaxOk(path) {
  return await new Promise((resolve) => {
    const probe = spawn(process.execPath, ["--check", path], { stdio: "ignore" })
    probe.on("error", () => resolve(false))
    probe.on("close", (code) => resolve(code === 0))
  })
}

/** The dsh the panel proxies to; records that it was reached.
 *
 * `/html*` answers with REAL HTML, because the proxy's HTML path (CSP strip +
 * `__DSH_TRANSPORT__` shim + manifest `crossorigin` injection) is where a bug
 * breaks every page the panel serves. The stub replied `text/plain`
 * unconditionally, so that entire path had no coverage — which is how
 * `injectManifestCredentials` could call `.replace()` on a Buffer and throw an
 * uncaught exception on every HTML response while the suite stayed green.
 */
/* An oversized HTML page: bigger than the panel's 8MB injection cap.
 *
 * The buffer cap exists so a mislabelled upstream cannot make one request eat
 * arbitrary memory — but the old implementation implemented "give up injecting
 * and pass it through" as `if (buffered <= CAP) chunks.push(c)`, i.e. it stopped
 * collecting, returned the truncated first 8MB, AND declared that truncated
 * length as `content-length`. The client silently got a broken page. The fix
 * pipes the response straight through instead, so the body must arrive intact.
 */
const HUGE_PREFIX = '<!doctype html><html><body>'
const HUGE_SUFFIX = '</body></html>'
const HUGE_PADDING = 9 * 1024 * 1024
const HUGE_HTML_LENGTH = HUGE_PREFIX.length + HUGE_PADDING + HUGE_SUFFIX.length

/* Timings for the streaming assertions (see the /slow and /sse stubs). Kept
 * short so the gate stays fast — they exist to prove bytes move BEFORE the
 * response finishes, not to measure anything. */
const SLOW_DELAY_MS = 2000
const SSE_INTERVAL_MS = 300

let stubHits = 0
/** Last request body the upload sink received; see the sink's comment. */
let lastUpload = null
const stub = createServer((request, response) => {
  stubHits += 1
  const url = request.url ?? '/'
  /* A response that takes a while to arrive, and one that never ends.
   *
   * Both exist to pin the gateway's response direction. proxy.py used to read
   * the whole upstream response into memory (`resp.read()`) before writing a
   * single byte to the browser, so these two turned into:
   *
   *   - `/slow`: the 60s socket timeout fired first and the browser got a 502,
   *     even though the upstream answered perfectly well — measured 60.3s to
   *     failure against a 90s upstream that returned fine when dialled directly.
   *   - `/sse`: the upstream never closes, so `read()` never returned and the
   *     browser received **zero** bytes — measured 0 bytes after 90s. That is
   *     the production symptom: dsh's client waits, gets nothing, and throws
   *     `Connection timed out after 60000ms`.
   *
   * Intervals are scaled down (2s / 300ms) so the gate stays fast; what is
   * being asserted is "bytes flow before the response completes", not timing. */
  if (url.startsWith('/slow')) {
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'text/plain', 'content-length': 4 })
      response.end('late')
    }, SLOW_DELAY_MS)
    return
  }
  if (url.startsWith('/sse')) {
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
    })
    let n = 0
    const timer = setInterval(() => {
      response.write(`data: tick ${n}\n\n`)
      n += 1
    }, SSE_INTERVAL_MS)
    // Never ends on its own — that is the whole point.
    response.on('close', () => clearInterval(timer))
    return
  }
  if (url.startsWith('/html-huge')) {
    const body = `${HUGE_PREFIX}${'x'.repeat(HUGE_PADDING)}${HUGE_SUFFIX}`
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(body),
    })
    response.end(body)
    return
  }
  /* 上游以为自己住在回环上：302 + HTML body（因此走 proxyHtml 分支，而不是
     上面「其它」分支的 location 剥离）。真实 dsh 在 / 未登录/未初始化时就是
     这种响应——Location 若原样带出去，浏览器会跳到它自己的 127.0.0.1:3080，
     表现就是「打开 :28000 一片空白」。 */
  if (url.startsWith('/redirect')) {
    response.writeHead(302, {
      'content-type': 'text/html; charset=utf-8',
      location: `http://127.0.0.1:${STUB_PORT}/login?next=%2F`,
    })
    response.end('<!doctype html><html><body>redirecting</body></html>')
    return
  }
  if (url.startsWith('/html')) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head>
<title>dsh</title>
<link rel="manifest" href="/manifest.webmanifest">
</head><body><h1>你好 dsh</h1>
<div data-slot="settings.action">open config</div>
</body></html>`)
    return
  }
  /* Binary upload sink. dsh's skill upload is
   *   POST /api/session/uploadFileBinary?sessionId=…&name=….zip
   *   content-type: application/octet-stream
   * and it is the one path where the two reverse proxies handle the body
   * differently from every other request: the gateway's body_bytes() buffers
   * the whole thing and re-sends it, while the panel pipes it through. Nothing
   * here asserted a request BODY ever survived a hop, so a proxy that dropped,
   * truncated or re-framed it would still have left the suite green — which is
   * how "the file manager's upload silently fails" can reach production with a
   * fully green gate. Record the bytes and their hash; the assertions below
   * compare them against what was sent. */
  if (url.startsWith('/api/session/uploadFileBinary')) {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks)
      lastUpload = {
        method: request.method,
        url,
        contentType: request.headers['content-type'] ?? '',
        contentLength: request.headers['content-length'] ?? '',
        transferEncoding: request.headers['transfer-encoding'] ?? '',
        size: body.length,
        sha256: createHash('sha256').update(body).digest('hex'),
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true, size: body.length }))
    })
    return
  }
  response.writeHead(200, { 'content-type': 'text/plain' })
  response.end(`stub:${url}`)
})

/* The stub has to speak WebSocket upgrades, because the panel's WS proxy is a
 * separate code path from the HTTP proxy and the bug that shipped in 1.0.29/
 * 1.0.30 lived only there. Node's HTTP server emits the 101 handshake headers
 * in LOWERCASE, and the proxy used to append its own capitalised `Connection` /
 * `Upgrade` on top, so the browser saw each name twice and refused the socket
 * while the access log happily recorded 101. Reproducing the lowercase form
 * here is the whole point: an upstream that capitalised them would have hidden
 * the bug. */
stub.on('upgrade', (request, socket, head) => {
  if (!(request.url ?? '').startsWith('/api/remote.mux')) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
    socket.destroy()
    return
  }
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'upgrade: websocket',
    'connection: Upgrade',
    'sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZbK+xOoo=',
    'sec-websocket-protocol: typert-mux',
    '',
    '',
  ].join('\r\n'))
  if (head && head.length) socket.unshift(head)
  socket.write(Buffer.from([0x81, 0x02, 0x68, 0x69])) // a masked-less text frame "hi"
})

const panelEnv = {
  ...process.env,
  DATA_DIR: dataDir,
  DSH_HOME: homeDir,
  CONSOLE_PORT: String(PANEL_PORT),
  DSH_PORT: String(STUB_PORT),
  TRIM_APPNAME: 'fnos-dsh-manager',
  TRIM_APPDEST: join(sandbox, 'app'),
  TRIM_PKGVAR: dataDir,
  MANAGED_APP_DIR: join(sandbox, 'app'),
  CONSOLE_UI: join(ROOT, 'ui'),
  // 烟雾测试不应为验证 UI 去真实下载 pnpm；单元检查在 guard 子进程里用假目录覆盖。
  DSH_SKIP_PNPM_PROVISION: '1',
  // MANIFEST is what `cmd/main` exports on a real box so the panel can read its
  // own version. The suite omitted it, which is precisely why the "panel reports
  // v0.0.0" bug survived: without it the panel fell back to the non-existent
  // /var/apps/{appname}/manifest and the version assertions had nothing to
  // compare against. Mirroring production here keeps this harness honest.
  MANIFEST: join(ROOT, 'manifest'),
}

const panel = spawn(process.execPath, [join(ROOT, 'cmd', 'dashboard.js')], {
  env: panelEnv,
  stdio: ['ignore', 'pipe', 'pipe'],
})

let panelOutput = ''
panel.stdout.on('data', (chunk) => { panelOutput += chunk })
panel.stderr.on('data', (chunk) => { panelOutput += chunk })

const base = `http://127.0.0.1:${PANEL_PORT}`

async function waitForPanel(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/api/status`)
      if (response.status) return true
    } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return false
}

/** Call the API the way the UI does, with the key header. */
function call(path, { method = 'GET', key = PASSWORD, headers = {}, body, redirect = 'follow' } = {}) {
  const init = { method, headers: { ...headers }, redirect }
  if (key) init.headers['x-console-key'] = key
  if (body !== undefined) {
    init.body = JSON.stringify(body)
    init.headers['content-type'] = 'application/json'
  }
  return fetch(`${base}${path}`, init)
}

async function jsonOf(response) {
  const text = await response.text()
  try {
    return JSON.parse(text)
  } catch {
    return { __raw: text }
  }
}

/**
 * Poll `probe` until it returns a non-null value, or fail after `timeoutMs`.
 *
 * Several parts of the panel are deliberately asynchronous (the visitor log
 * batches writes; service start waits on health checks), so the honest test is
 * "it converges", not "it is instant".
 */
async function waitFor(probe, { timeoutMs = 5000, intervalMs = 150, description = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await probe()
    if (last !== null && last !== undefined && last !== false) return last
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  console.log(`      (timed out waiting for ${description} after ${timeoutMs}ms)`)
  return last === false ? null : null
}

/**
 * Send a raw HTTP/1.1 request and return the status line plus body.
 *
 * `fetch` cannot express a forged Host header — undici treats it as forbidden
 * and silently substitutes the real one — so the trust fence has to be tested
 * over a plain socket. That is exactly the attack path a hostile client would
 * take, which makes it the honest test.
 */
function rawRequest({ host, path = '/', method = 'GET', extraHeaders = [] }) {
  return new Promise((resolve, reject) => {
    const socket = connect(PANEL_PORT, '127.0.0.1', () => {
      const lines = [
        `${method} ${path} HTTP/1.1`,
        `Host: ${host}`,
        'Connection: close',
        ...extraHeaders,
        '',
        '',
      ]
      socket.write(lines.join('\r\n'))
    })
    let data = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => { data += chunk })
    socket.on('error', reject)
    socket.on('end', () => {
      const status = Number(/^HTTP\/1\.\d (\d{3})/.exec(data)?.[1] ?? 0)
      const body = data.slice(data.indexOf('\r\n\r\n') + 4)
      resolve({ status, body })
    })
  })
}

/* Same trick as rawRequest, but for an upgrade: keep reading past the headers so
 * the test can prove the tunnel is live and upstream frames come back. */
function rawUpgrade({ host, port = PANEL_PORT, path, protocol = 'typert-mux' }) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write([
        `GET ${path} HTTP/1.1`,
        `Host: ${host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        `Sec-WebSocket-Protocol: ${protocol}`,
        '',
        '',
      ].join('\r\n'))
    })
    const chunks = []
    let done = false
    const finish = () => {
      if (done) return
      done = true
      const text = Buffer.concat(chunks).toString('binary')
      const split = text.indexOf('\r\n\r\n')
      resolve({
        head: split === -1 ? text : text.slice(0, split),
        tail: split === -1 ? '' : text.slice(split + 4),
      })
      socket.destroy()
    }
    socket.on('data', (chunk) => {
      chunks.push(chunk)
      const text = Buffer.concat(chunks).toString('binary')
      // Headers plus the two "hi" payload bytes: enough to prove the pipe works.
      if (text.indexOf('\r\n\r\n') !== -1 && text.length >= text.indexOf('\r\n\r\n') + 6) finish()
    })
    socket.on('error', (error) => { if (!done) { done = true; reject(error) } })
    socket.on('close', finish)
    setTimeout(finish, 3000).unref?.()
  })
}

/* Same as rawUpgrade, but over the gateway proxy's Unix socket — the last hop
 * between the browser and the panel, i.e. exactly what the fnOS 统一网关 does. */
function rawUpgradeUnix({ socketPath, host, path, protocol = 'typert-mux' }) {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath, () => {
      socket.write([
        `GET ${path} HTTP/1.1`,
        `Host: ${host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        `Sec-WebSocket-Protocol: ${protocol}`,
        '',
        '',
      ].join('\r\n'))
    })
    const chunks = []
    let done = false
    const finish = () => {
      if (done) return
      done = true
      const text = Buffer.concat(chunks).toString('binary')
      const split = text.indexOf('\r\n\r\n')
      resolve({
        head: split === -1 ? text : text.slice(0, split),
        tail: split === -1 ? '' : text.slice(split + 4),
      })
      socket.destroy()
    }
    socket.on('data', (chunk) => {
      chunks.push(chunk)
      const text = Buffer.concat(chunks).toString('binary')
      if (text.indexOf('\r\n\r\n') !== -1 && text.length >= text.indexOf('\r\n\r\n') + 6) finish()
    })
    socket.on('error', (error) => { if (!done) { done = true; reject(error) } })
    socket.on('close', finish)
    setTimeout(finish, 3000).unref?.()
  })
}

/**
 * Plain GET over the gateway's Unix socket that reports WHEN bytes arrived.
 *
 * The whole point is the timing, so this deliberately records two moments:
 * `firstBodyAt` (first byte after the header block) and `endAt` (observation
 * ended). A proxy that streams gives firstBodyAt << endAt; one that buffers the
 * whole upstream response first collapses both onto the same instant — or, for
 * a never-ending upstream, never produces a body byte at all. Those are exactly
 * the two shapes of the production bug, and asserting on the finished body
 * alone cannot tell them apart.
 *
 * Chunked framing is decoded so the assertions can look at real payload text.
 */
function rawStreamUnix({ socketPath, host, path, waitMs = 4000 }) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const socket = connect(socketPath, () => {
      socket.write([
        `GET ${path} HTTP/1.1`,
        `Host: ${host}`,
        'Accept: */*',
        '',
        '',
      ].join('\r\n'))
    })
    const chunks = []
    let headAt = null
    let firstBodyAt = null
    let done = false
    const finish = () => {
      if (done) return
      done = true
      const raw = Buffer.concat(chunks)
      const split = raw.indexOf('\r\n\r\n')
      const head = split === -1 ? raw.toString('binary') : raw.subarray(0, split).toString('binary')
      let body = split === -1 ? Buffer.alloc(0) : raw.subarray(split + 4)
      // De-chunk if the gateway framed it for us (it must, having no length).
      if (/^transfer-encoding:\s*chunked/im.test(head)) {
        const parts = []
        let rest = body
        for (;;) {
          const nl = rest.indexOf('\r\n')
          if (nl === -1) break
          const size = Number.parseInt(rest.subarray(0, nl).toString('binary').split(';')[0], 16)
          if (!Number.isFinite(size) || size === 0) break
          parts.push(rest.subarray(nl + 2, nl + 2 + size))
          rest = rest.subarray(nl + 2 + size + 2)
        }
        body = Buffer.concat(parts)
      }
      resolve({
        head,
        body: body.toString('binary'),
        status: Number(/^HTTP\/1\.\d (\d{3})/.exec(head)?.[1] ?? 0),
        headAt,
        firstBodyAt,
        endAt: Date.now() - started,
        total: raw.length,
      })
      socket.destroy()
    }
    socket.on('data', (chunk) => {
      chunks.push(chunk)
      if (headAt === null && Buffer.concat(chunks).indexOf('\r\n\r\n') !== -1) {
        headAt = Date.now() - started
      }
      if (firstBodyAt === null && headAt !== null) {
        const buf = Buffer.concat(chunks)
        if (buf.length > buf.indexOf('\r\n\r\n') + 4) firstBodyAt = Date.now() - started
      }
    })
    socket.on('error', (error) => { if (!done) { done = true; reject(error) } })
    // The SSE upstream never ends, so this timeout IS the end of observation.
    socket.on('close', finish)
    setTimeout(finish, waitMs).unref?.()
  })
}

try {
  await new Promise((resolve) => stub.listen(STUB_PORT, '127.0.0.1', resolve))

  if (!(await waitForPanel())) {
    console.error('panel did not start within 15s')
    console.error(panelOutput.slice(-4000))
    process.exit(1)
  }

  /* --- trust fence: a Host the panel does not know must be refused --------- */
  /* Over a raw socket: fetch would rewrite the Host header and the test would
     pass no matter what the fence does. */
  const untrusted = await rawRequest({ host: 'evil.example.com', path: '/api/status' })
  check('untrusted Host is rejected', untrusted.status === 403, `got ${untrusted.status}`)
  check('rejection names the host', untrusted.body.includes('evil.example.com'), untrusted.body.trim())

  const crossSite = await rawRequest({
    host: `127.0.0.1:${PANEL_PORT}`,
    path: '/api/status',
    extraHeaders: ['Origin: https://evil.example.com'],
  })
  check('cross-site Origin is rejected', crossSite.status === 403, `got ${crossSite.status}`)

  const trustedRaw = await rawRequest({ host: `127.0.0.1:${PANEL_PORT}`, path: '/api/status' })
  check('loopback Host is still allowed', trustedRaw.status === 200, `got ${trustedRaw.status}`)

  /* --- no auth gate: fnOS's gateway authenticates, the panel does not ------ */
  /* There is deliberately no password check. Every API call is served once it
     passes the trust fence above; a missing or wrong `x-console-key` header is
     simply ignored. */
  const noKey = await call('/api/logs/list', { key: '' })
  check('request without a key is served', noKey.status === 200, `got ${noKey.status}`)

  const wrongKey = await call('/api/logs/list', { key: 'nope' })
  check('request with a wrong key is still served', wrongKey.status === 200, `got ${wrongKey.status}`)

  const login = await call('/api/login', { method: 'POST', key: '', body: { password: PASSWORD } })
  check('login endpoint is gone', login.status === 404, `got ${login.status}`)

  /* --- status ------------------------------------------------------------ */
  const status = await jsonOf(await call('/api/status'))
  check('status reports the panel port', status.panel?.port === PANEL_PORT, JSON.stringify(status.panel))
  check('status reports the configured dsh port', status.port === STUB_PORT, String(status.port))
  /* The access log was removed in v1.0.40 (the overview only shows the last
     visitor's IP), so /api/status must no longer carry a log summary. */
  check('status carries no access-log summary', status.access === undefined, JSON.stringify(status.access))
  /* Session holding is what keeps the reverse proxy authenticated. A panel that
     lost it serves 401s and the dsh client's WebSocket dies after 60s, so the
     state has to be visible rather than inferred from a blank page. */
  check('status exposes session-holding state',
    typeof status.session?.token === 'boolean' && typeof status.session?.cookie === 'boolean',
    JSON.stringify(status.session))
  check('status has no secret in it', !JSON.stringify(status).includes(PASSWORD), 'password leaked into /api/status')
  check('status carries the read-only overview contract fields',
    typeof status.dshVersion === 'string'
      && status.consolePort === STUB_PORT
      && typeof status.installMode === 'string'
      && 'rootDir' in status && 'homeDir' in status && 'managedDir' in status
      && typeof status.dataDir === 'string'
      && status.panelVersion === status.panel?.version
      && status.gatewayPrefix === '/app/fnos-dsh-manager'
      && 'launchUrl' in status
      && typeof status.launchTokenCaptured === 'boolean'
      && typeof status.dshAuthHeld === 'boolean'
      && ['ok', 'degraded', 'unknown'].includes(status.health)
      && typeof status.lastUpdated === 'string'
      && 'startedAt' in status && 'uptimeSeconds' in status,
    JSON.stringify({
      dshVersion: status.dshVersion,
      consolePort: status.consolePort,
      installMode: status.installMode,
      gatewayPrefix: status.gatewayPrefix,
      health: status.health,
    }))
  const usageNow = await jsonOf(await call('/api/usage'))
  check('usage exposes numeric fields for the mini progress bars',
    ['cpu', 'memory', 'cpuPercent', 'memoryMB', 'memoryPercent'].every((key) => key in usageNow),
    JSON.stringify(usageNow))

  /* --- logs -------------------------------------------------------------- */
  const logList = await jsonOf(await call('/api/logs/list'))
  check('log list finds dsh.log', (logList.files ?? []).some((file) => file.name === 'dsh.log'), JSON.stringify(logList.files))
  const logBody = await jsonOf(await call('/api/logs?file=dsh.log&lines=10'))
  /* A file ending in a newline splits to a trailing empty element; the reader
     keeps it, so compare the meaningful lines. */
  const meaningful = (logBody.lines ?? []).filter((line) => line !== '')
  check('log tail returns lines', meaningful.length === 2, JSON.stringify(logBody.lines))
  const missingLog = await call('/api/logs?file=../../etc/passwd')
  check('log reader refuses an unknown file', missingLog.status === 404, `got ${missingLog.status}`)

  /* --- versions ---------------------------------------------------------- */
  const versions = await jsonOf(await call('/api/versions'))
  check('versions reports a pinned version field', 'current' in versions, JSON.stringify(Object.keys(versions)))
  check('versions lists installed entries', Array.isArray(versions.installed), JSON.stringify(versions.installed))

  /* --- proxy records a visit (the reason the proxy exists) --------------- */
  const proxied = await call('/p/hello', { key: '' })
  check('proxy forwards to dsh', proxied.status === 200, `got ${proxied.status}`)
  check('proxy upstream actually served it', (await proxied.text()).includes('stub:/hello'), 'stub did not see the request')
  check('proxy reached the stub exactly once', stubHits === 1, `stubHits=${stubHits}`)


  /* --- the panel proxy STREAMS SSE (the gateway hop used to buffer it) ----
   *
   * The production symptom is dsh's client throwing
   * `Connection timed out after 60000ms` and the page going dead. The cause was
   * a proxy hop that read the whole upstream response before answering: against
   * an upstream that never closes, the browser gets nothing, ever — so no
   * assertion on a *completed* body could ever have caught it. Assert that a
   * frame shows up while the upstream is still open.
   *
   * The stub's SSE never ends, so the reader is torn down explicitly once a
   * frame has been seen (and on any failure) — otherwise the suite would wait
   * on a response that is designed never to complete. */
  const sseAbort = new AbortController()
  const sseStarted = Date.now()
  let sseFirstFrameAt = null
  let sseHeaderOk = false
  let sseDetail = ''
  try {
    const sseRes = await fetch(`${base}/p/sse`, { signal: sseAbort.signal })
    sseHeaderOk = sseRes.status === 200
      && /text\/event-stream/i.test(sseRes.headers.get('content-type') ?? '')
    sseDetail = `${sseRes.status} ${sseRes.headers.get('content-type')}`
    const reader = sseRes.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const text = Buffer.from(value ?? []).toString('utf8')
      if (text.includes('tick')) { sseFirstFrameAt = Date.now() - sseStarted; break }
    }
  } catch (error) {
    sseDetail = error.message
  } finally {
    sseAbort.abort()
  }
  check('the panel proxy answers a never-ending upstream with headers', sseHeaderOk, sseDetail)
  check('the panel proxy forwards SSE frames while the upstream is still open',
    sseFirstFrameAt !== null && sseFirstFrameAt < SLOW_DELAY_MS,
    `first frame after ${sseFirstFrameAt}ms (upstream pushes every ${SSE_INTERVAL_MS}ms)`)

  /* --- binary upload survives the proxy (skill upload) -------------------
   * The panel's proxy handles a request body differently from every other
   * request: `request.pipe(proxied)` streams it to dsh, while responses go
   * through the HTML/SSE/plain branches. No assertion anywhere covered a
   * request BODY, so a hop that dropped, truncated or re-framed the payload
   * would leave this suite fully green while skill upload failed in
   * production. Assert on size AND sha256: a truncation that happens to be a
   * whole number of bytes still fails the hash.
   */
  const uploadPayload = Buffer.concat([
    Buffer.from('PK\u0003\u0004', 'binary'),
    Buffer.from(Array.from({ length: 200 * 1024 }, (_, i) => (i * 37 + (i >> 8)) & 0xff)),
  ])
  const uploadSha = createHash('sha256').update(uploadPayload).digest('hex')
  const uploadPath = '/p/api/session/uploadFileBinary'
    + '?sessionId=session-225c3408-9dc0-4746-b3e2-6903ad6e1f99&name=fnos-skill.zip'
  const uploadRes = await fetch(`${base}${uploadPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: uploadPayload,
  })
  check('a binary upload gets a real answer, not a proxy error',
    uploadRes.status === 200, `got ${uploadRes.status}`)
  check('the upload reached dsh', lastUpload !== null, 'the upload sink saw nothing')
  if (lastUpload) {
    check('the uploaded body is byte-for-byte intact',
      lastUpload.size === uploadPayload.length && lastUpload.sha256 === uploadSha,
      `sent ${uploadPayload.length} bytes (${uploadSha.slice(0, 12)}), `
      + `dsh got ${lastUpload.size} bytes (${lastUpload.sha256.slice(0, 12)})`)
    check('the upload keeps its content type',
      lastUpload.contentType.includes('octet-stream'), lastUpload.contentType)
    check('the upload query string (sessionId + file name) is preserved',
      lastUpload.url.startsWith(uploadPath.slice('/p'.length))
        && lastUpload.url.includes('name=fnos-skill.zip'),
      `dsh saw ${lastUpload.url}`)
  }

  /* --- proxy serves REAL HTML through the injection path ------------------
   *
   * `injectManifestCredentials` called `.replace()` on a Buffer (the output of
   * `injectDshHtml`), so every HTML response threw `TypeError: body.replace is
   * not a function` inside a stream 'end' handler. Being unhandled, that became
   * an uncaughtException and the request produced no response at all — the
   * panel's own `uncaughtException` guard logged it and kept the process alive,
   * but the user's page was dead. Nothing caught it because the stub only ever
   * returned text/plain.
   *
   * These assertions therefore matter twice over: they pin the HTML path, and
   * the "panel still alive" one after them pins that a future throw there is a
   * degraded page rather than a dead proxy.
   */
  const htmlProxy = await call('/p/html', { key: '' })
  const injectedHtml = await htmlProxy.text()
  check('proxy serves an HTML page', htmlProxy.status === 200, `got ${htmlProxy.status}`)
  check('proxy injects the manifest crossorigin attribute',
    /<link[^>]*crossorigin="use-credentials"[^>]*rel="manifest"|rel="manifest"[^>]*crossorigin/.test(injectedHtml)
    || (injectedHtml.includes('crossorigin="use-credentials"') && injectedHtml.includes('rel="manifest"')),
    'manifest link was not given crossorigin')
  check('proxy injects the transport privilege shim',
    injectedHtml.includes('__DSH_TRANSPORT__') && injectedHtml.includes('ownsHost'), 'shim missing')

  /* --- the shim restores the /p prefix that plugins drop ------------------
   *
   * Plugins hardcode absolute API paths (`const API_BASE = '/api/dsh-im-connect'`
   * in dsh-im-connect, for one). Under the console proxy those requests carry no
   * /p/ prefix, so they land on the panel's own /api/ branch and 404 there — the
   * "fine on 3080, dead behind the panel domain" symptom.
   *
   * The fix cannot live in that branch: falling back to the upstream for any
   * unregistered /api/* resurrects every retired management endpoint, which is
   * exactly what the "… is gone" assertions above pin down (a first cut of this
   * fix did that and this suite went 144/151). So the injected shim wraps the
   * browser's network entry points instead, and the script is run for real below
   * against a fake window — these assertions are behaviour, not a string match.
   */
  const shimSource = (injectedHtml.match(/<script>\(function\(\)\{try\{[\s\S]*?<\/script>/) ?? [''])[0]
  check('the prefix shim ships in the injected HTML',
    shimSource.includes('XMLHttpRequest.prototype.open'), 'prefix shim not found')

  const fakeWindow = {}
  const seen = []
  const opened = []
  fakeWindow.location = { pathname: '/app/fnos-dsh-manager/p/chat' }
  fakeWindow.window = fakeWindow
  fakeWindow.console = console
  fakeWindow.navigator = {}
  fakeWindow.XMLHttpRequest = function FakeXhr() {}
  fakeWindow.XMLHttpRequest.prototype.open = function (method, url) { opened.push(url) }
  fakeWindow.fetch = (url) => { seen.push(url); return Promise.resolve(url) }
  runInNewContext(shimSource.replace(/^<script>/, '').replace(/<\/script>$/, ''), fakeWindow)
  check('the shim derives the proxy prefix from location',
    fakeWindow.__DSH_PROXY_PREFIX__ === '/app/fnos-dsh-manager/p',
    `got ${fakeWindow.__DSH_PROXY_PREFIX__}`)
  await fakeWindow.fetch('/api/dsh-im-connect/channels')
  check('the shim prefixes a bare absolute API path',
    seen[0] === '/app/fnos-dsh-manager/p/api/dsh-im-connect/channels', `got ${seen[0]}`)
  await fakeWindow.fetch('/app/fnos-dsh-manager/p/api/status')
  check('the shim leaves an already-prefixed path alone',
    seen[1] === '/app/fnos-dsh-manager/p/api/status', `got ${seen[1]}`)
  await fakeWindow.fetch('api/relative')
  check('the shim leaves a relative path alone', seen[2] === 'api/relative', `got ${seen[2]}`)
  new fakeWindow.XMLHttpRequest().open('GET', '/api/xhr-probe')
  check('the shim wraps XMLHttpRequest too',
    opened[0] === '/app/fnos-dsh-manager/p/api/xhr-probe', `got ${opened[0]}`)
  check('proxy preserves the upstream HTML intact',
    injectedHtml.includes('你好 dsh') && injectedHtml.includes('settings.action'),
    'upstream body was corrupted (UTF-8 or byte offsets)')
  check('proxy does not corrupt non-ASCII HTML',
    injectedHtml.includes('你好'), 'multi-byte characters were mangled by the re-encode')
  check('the panel survives proxying HTML',
    (await call('/api/status')).status === 200, 'panel died proxying HTML')

  const hugeProxy = await call('/p/html-huge', { key: '' })
  const hugeBody = await hugeProxy.text()
  check('proxy passes an oversized HTML page through untruncated',
    hugeBody.length === HUGE_HTML_LENGTH,
    `got ${hugeBody.length} bytes, want ${HUGE_HTML_LENGTH}`)
  check('the panel survives proxying oversized HTML',
    (await call('/api/status')).status === 200, 'panel died proxying 9MB of HTML')

  /* A 302 carrying an HTML body lands in proxyHtml, which must rewrite the
     loopback Location too — otherwise the browser follows it to its own
     127.0.0.1 and comes up blank (the ":28000 opens blank" symptom). */
  const redirect = await call('/p/redirect', { key: '', redirect: 'manual' })
  check('an HTML redirect keeps the browser inside the proxy prefix',
    redirect.headers.get('location') === '/p/login?next=%2F', String(redirect.headers.get('location')))

  /* The JSONL access log is gone (v1.0.40 瘦身): the proxy keeps only the
     most recent visitor in memory, surfaced as /api/status.recentVisit.
     recordVisit() runs synchronously inside the proxy's response handling,
     so it is already set by the time the proxied calls above resolved. */
  const statusAfter = await jsonOf(await call('/api/status'))
  check('proxy recorded the last visitor', Boolean(statusAfter.recentVisit?.ip),
    JSON.stringify(statusAfter.recentVisit))
  check('the old access-log API is gone', (await call('/api/access?limit=5')).status === 404)
  check('the old login-log API is gone', (await call('/api/access/login')).status === 404)

  /* --- diagnostics and settings ----------------------------------------- */
  const diagnostics = await jsonOf(await call('/api/diagnostics'))
  /* Diagnostics entries are keyed by `label`; normalise before asserting so the
     test does not depend on which field the module happens to use. */
  const checkLabels = (diagnostics.checks ?? []).map((entry) => String(entry.label ?? entry.name ?? entry.id ?? ''))
  check('diagnostics returns checks', checkLabels.length > 0, JSON.stringify(diagnostics.summary))
  check('diagnostics flags the missing patch file',
    checkLabels.some((label) => label.includes('patch')),
    JSON.stringify(checkLabels))

  const settings = await jsonOf(await call('/api/settings'))
  check('settings never echoes the key', !JSON.stringify(settings).includes(PASSWORD), JSON.stringify(settings))

  const saved = await jsonOf(await call('/api/settings', {
    method: 'POST',
    body: { access: { trustProxyHeaders: false } },
  }))
  check('settings persist the proxy-header trust toggle', saved.settings?.access?.trustProxyHeaders === false,
    JSON.stringify(saved.settings?.access))

  const onDisk = JSON.parse(readFileSync(join(dataDir, 'console-config.json'), 'utf8'))
  check('settings hit the disk', onDisk.access?.trustProxyHeaders === false, JSON.stringify(onDisk.access))

  /* --- shortcuts page removed (v1.0.40 瘦身) ------------------------------ */
  check('the shortcuts API is gone', (await call('/api/shortcuts')).status === 404)

  /* --- service control is safe to call against the stub ------------------ */
  const stopped = await jsonOf(await call('/api/service/stop', { method: 'POST' }))
  check('stop reports success', stopped.ok === true, JSON.stringify(stopped))

  /* --- patches: auto-applied on dsh start (page removed in v1.0.40) ------
   *
   * The settings host-mode patch edits dsh's own client bundles, so a fake
   * version dir is all it needs. dsh was stopped by the service-control check
   * above; starting it funnels through startDsh(), which now applies the
   * patches automatically — that IS the feature under test. */
  const fakeVersion = '0.0.0-smoke'
  const fakeClient = join(dataDir, 'versions', fakeVersion, 'node_modules', '@deepseek-ai', 'dsh-client-ui-settings', 'lib', 'client.js')
  mkdirSync(join(dataDir, 'versions', fakeVersion), { recursive: true })
  mkdirSync(join(dirname(fakeClient)), { recursive: true })
  writeFileSync(fakeClient, 'window.__ModuleLoader__ = { t: ctx.remote.$host.isLoopback ? "host" : "memory" };\n', 'utf8')

  check('the patch management API is gone', (await call('/api/patches')).status === 404)

  /* The smoke env has no installed dsh (the proxy target is a stub), so the
     start itself answers dsh-not-installed — what matters here is that the
     attempt ran the auto-patch before bailing out. */
  const started = await jsonOf(await call('/api/service/start', { method: 'POST' }))
  check('start answers with a structured result', typeof started?.ok === 'boolean', JSON.stringify(started).slice(0, 200))
  const patchedText = readFileSync(fakeClient, 'utf8')
  check('the ternary is gone from the bundle', !/isLoopback \? "host" : "memory"/.test(patchedText), patchedText.slice(0, 120))
  check('the bundle carries the marker comment', patchedText.startsWith('/* dsh-console: settings host-mode patch */'),
    patchedText.slice(0, 60))

  /* Starting again must not patch twice: the marker is idempotent. */
  await call('/api/service/start', { method: 'POST' })
  const repatched = readFileSync(fakeClient, 'utf8')
  check('re-starting is a no-op, not a double patch',
    (repatched.match(/dsh-console: settings host-mode patch/g) ?? []).length === 1,
    `marker count=${(repatched.match(/dsh-console: settings host-mode patch/g) ?? []).length}`)

  /* --- the unreadable-ancestor fsync patch --------------------------------
   *
   * dsh walks from the attachment store up to the filesystem root, fsyncing
   * every ancestor to prove the new directory entry is durable:
   *
   *     await ensureDurableDirectory(home, parse(home).root)   // stop = "/"
   *
   * On fnOS the intermediate mount point is `d---------  root:root /vol1`, so
   * the walk hits a directory the process cannot open and every upload dies
   * with `EACCES: permission denied, open '/vol1'` — even though the store
   * itself sits in DSH_HOME and is writable. Real upload failure observed via
   * the panel proxy:
   *
   *     {"ok":false,"error":{"code":"gateway/internal",
   *      "message":"failed to store file upload: Error: EACCES:
   *       permission denied, open '/vol1'"}}
   *
   * The patch makes `syncDirectory` stop at the first unreadable level. Verified
   * three ways below: the catch exists, it only swallows permission errors (a
   * real I/O failure must still throw), and re-starting does not stack copies.
   */
  const fakeAttach = join(dataDir, 'versions', fakeVersion, 'node_modules', '@deepseek-ai',
    'dsh-attachment-local', 'lib', 'index.js')
  mkdirSync(dirname(fakeAttach), { recursive: true })
  writeFileSync(fakeAttach, [
    'async function syncDirectory(path) {',
    '\tif (process.platform === "win32") return;',
    '\tconst handle = await open(path, constants.O_RDONLY);',
    '\ttry {',
    '\t\tawait handle.sync();',
    '\t} finally {',
    '\t\tawait handle.close();',
    '\t}',
    '}',
    '',
  ].join('\n'), 'utf8')

  await call('/api/service/start', { method: 'POST' })
  const attachText = readFileSync(fakeAttach, 'utf8')
  check('the fsync patch guards the directory open',
    /catch \(error\)[\s\S]{0,240}EACCES/.test(attachText), attachText.slice(0, 160))
  check('the guard swallows only permission errors',
    /"code" in error && \(error\.code === "EACCES" \|\| error\.code === "EPERM"\)\)/.test(attachText),
    attachText.slice(0, 300))
  check('a non-permission failure still throws', /throw error;/.test(attachText), attachText.slice(0, 300))
  check('the fsync patch keeps the original sync call', /await handle\.sync\(\)/.test(attachText), attachText.slice(0, 300))
  check('the patched bundle is still valid JavaScript', await syntaxOk(fakeAttach), 'node --check failed')
  check('the fsync patch is idempotent',
    (attachText.match(/dsh-console: unreadable-ancestor fsync patch/g) ?? []).length === 1,
    `marker count=${(attachText.match(/dsh-console: unreadable-ancestor fsync patch/g) ?? []).length}`)

  /* --- the WS proxy: one handshake header per name ------------------------
   *
   * In 1.0.29/1.0.30 `proxyUpgradeToDsh` rebuilt `Connection: Upgrade` /
   * `Upgrade: websocket` on top of the lowercase copies Node had already parsed
   * out of the upstream 101, so each name appeared twice. HTTP header names are
   * case-insensitive, but a browser treats a duplicated `Connection` as a
   * malformed handshake: the panel logged 101, the browser dropped the socket and
   * the UI looped on `connection lost, retry #1..#4`. The access log was all
   * green the whole time, which is exactly why it went unnoticed.
   */
  const mux = await rawUpgrade({ host: `127.0.0.1:${PANEL_PORT}`, path: '/p/api/remote.mux' })
  check('the WS proxy completes the handshake', /^HTTP\/1\.1 101 /.test(mux.head), mux.head.split('\r\n')[0] ?? '(empty)')
  for (const name of ['connection', 'upgrade', 'sec-websocket-protocol']) {
    const count = (mux.head.match(new RegExp(`^${name}:`, 'gmi')) ?? []).length
    check(`the 101 carries ${name} exactly once`, count === 1, `count=${count} head=${mux.head.replace(/\r\n/g, ' | ')}`)
  }
  check('the 101 keeps the upstream subprotocol', /sec-websocket-protocol: typert-mux/i.test(mux.head),
    mux.head.replace(/\r\n/g, ' | '))
  check('the 101 keeps the upstream accept key', /sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZbK\+xOoo=/i.test(mux.head),
    mux.head.replace(/\r\n/g, ' | '))
  check('the tunnel carries upstream frames back', mux.tail.includes('hi'), `tail=${JSON.stringify(mux.tail)}`)
  check('the panel survives the proxied handshake', (await call('/api/status')).status === 200)

  /* An upstream that refuses the upgrade must not be dressed up as success. */
  const refused = await rawUpgrade({ host: `127.0.0.1:${PANEL_PORT}`, path: '/p/nope' })
  check('a refused upgrade is not reported as 101', !/^HTTP\/1\.1 101 /.test(refused.head), refused.head.split('\r\n')[0] ?? '(empty)')

  /* --- the gateway proxy: a 101 must keep Connection, not drop it ---------
   *
   * proxy.py dropped `connection` as hop-by-hop on every response and only
   * re-sent `Connection: Upgrade` upstream — never back to the client. The
   * browser therefore saw a 101 carrying `Upgrade` alone, rejected the
   * handshake, and dropped the socket while the panel logged a clean 101.
   * The fnOS 统一网关 is documented to support WebSocket, so this hop has to
   * hand a valid 101 back on its own.
   */
  /* Some images only ship `python3`; pick whichever this platform actually has. */
async function pythonBin() {
  for (const candidate of ['python3', 'python']) {
    const found = await new Promise((resolve) => {
      const probe = spawn(candidate, ['-c', 'import sys;sys.exit(0)'], { stdio: 'ignore' })
      probe.on('error', () => resolve(false))
      probe.on('close', (code) => resolve(code === 0))
    })
    if (found) return candidate
  }
  return null
}

/* The gateway hop needs a real AF_UNIX socket; where the interpreter has no
   * AF_UNIX (some Windows builds) there is nothing to bind, so skip rather than
   * report a false failure. CI runs Linux and does cover this. */
  let hasUnixSocket = true
  const python = await pythonBin()
  if (!python) {
    hasUnixSocket = false
  } else if (await new Promise((resolve) => {
    const probe = spawn(python, ['-c', 'import socket,sys;sys.exit(0 if hasattr(socket,"AF_UNIX") else 1)'], { stdio: 'ignore' })
    probe.on('error', () => resolve(false))
    probe.on('close', (code) => resolve(code === 0))
  }) !== true) {
    hasUnixSocket = false
  }

  if (!hasUnixSocket) {
    console.log('  ~ skipped 11 gateway checks (no python with AF_UNIX on this platform)')
  } else {
  const gatewaySock = join(sandbox, 'gateway.sock')
  const gateway = spawn(python, [join(ROOT, 'cmd', 'proxy.py')], {
    env: {
      ...process.env,
      CONSOLE_PORT: String(PANEL_PORT),
      SOCK_PATH: gatewaySock,
      GATEWAY_PREFIX: '/app/gw',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let gatewayOutput = ''
  gateway.stdout.on('data', (chunk) => { gatewayOutput += chunk })
  gateway.stderr.on('data', (chunk) => { gatewayOutput += chunk })

  try {
    if (!(await waitFor(() => existsSync(gatewaySock), { description: 'gateway socket' }))) {
        console.error('proxy.py did not bind its socket')
        console.error(gatewayOutput.slice(-4000))
        check('the gateway proxy starts and binds its socket', false, 'no socket appeared')
      } else {
        const gw = await rawUpgradeUnix({
          socketPath: gatewaySock,
          host: 'gw.local',
          path: '/app/gw/p/api/remote.mux',
        })
        check('the gateway proxy completes the handshake', /^HTTP\/1\.1 101 /.test(gw.head), gw.head.split('\r\n')[0] ?? '(empty)')
        for (const name of ['connection', 'upgrade']) {
          const count = (gw.head.match(new RegExp(`^${name}:`, 'gmi')) ?? []).length
          check(`the gateway 101 carries ${name} exactly once`, count === 1, `count=${count} head=${gw.head.replace(/\r\n/g, ' | ')}`)
        }
        check('the gateway 101 keeps the subprotocol', /sec-websocket-protocol: typert-mux/i.test(gw.head),
          gw.head.replace(/\r\n/g, ' | '))
        check('the gateway tunnel carries upstream frames back', gw.tail.includes('hi'), `tail=${JSON.stringify(gw.tail)}`)

        /* --- the gateway must STREAM, not buffer, in the response direction --
         *
         * `proxy.py` used to `resp.read()` the entire upstream response before
         * writing one byte back, and to give both sockets a blanket 60s read
         * timeout. Against a never-ending upstream that means the browser gets
         * nothing at all, forever — measured 0 bytes after 90s — and against a
         * slow one it means the proxy kills a request the upstream was about to
         * answer. The visible result is dsh's client giving up with
         * `Connection timed out after 60000ms` and the page going dead.
         *
         * These assert on ARRIVAL TIME, because the finished body is identical
         * either way — only the timing distinguishes a streaming proxy from a
         * buffering one. SSE is the decisive case: its upstream never ends, so a
         * buffering proxy can never produce a body byte no matter how long you
         * wait. */
        const sse = await rawStreamUnix({
          socketPath: gatewaySock,
          host: 'gw.local',
          // /app/gw (gateway prefix) + /p (the panel's dsh-proxy prefix). The
          // gateway points at the panel, so anything the stub serves must go
          // through the panel's /p/ proxy — a bare /app/gw/sse reaches the
          // panel's own router and comes back 404 {"error":"not-found"}.
          path: '/app/gw/p/sse',
          waitMs: 1500,
        })
        check('a never-ending upstream still gets response headers out',
          /^HTTP\/1\.1 200 /.test(sse.head), sse.head.split('\r\n')[0] ?? '(empty)')
        check('the gateway forwards SSE bytes while the upstream is still open',
          sse.firstBodyAt !== null && sse.body.includes('tick'),
          `firstBodyAt=${sse.firstBodyAt}ms body=${JSON.stringify(sse.body.slice(0, 60))}`)
        check('SSE bytes arrive long before the observation window ends',
          sse.firstBodyAt !== null && sse.firstBodyAt < sse.endAt - 200,
          `firstBodyAt=${sse.firstBodyAt}ms endAt=${sse.endAt}ms`)

        /* A slow-but-finite response must reach the browser intact. Before the
         * fix the gateway's own 60s timeout turned this into a 502. */
        const slow = await rawStreamUnix({
          socketPath: gatewaySock,
          host: 'gw.local',
          path: '/app/gw/p/slow',
          waitMs: 6000,
        })
        check('a slow upstream response is delivered, not turned into a gateway error',
          slow.status === 200, `got ${slow.status}`)
        check('the slow response body arrives intact', slow.body.includes('late'),
          `body=${JSON.stringify(slow.body.slice(0, 60))}`)
      }
    } finally {
      gateway.kill()
    }
  }

  /* --- unknown endpoints ------------------------------------------------ */
  const bogus = await call('/api/does-not-exist')
  check('unknown endpoint is 404', bogus.status === 404, `got ${bogus.status}`)

  /* --- static UI --------------------------------------------------------- */
  const html = await fetch(`${base}/`)
  check('the UI index is served', html.status === 200, `got ${html.status}`)
  const htmlBody = await html.text()
  check('UI uses relative asset paths (gateway prefix safe)',
    htmlBody.includes('public/app.js') && !htmlBody.includes('"/public/'), 'absolute /assets/ path found')

  /* The shell must NOT carry `hidden`.
   *
   * It used to, and nothing ever removed it. That is visually inert (`.shell
   * { display: flex }` outranks the UA's `[hidden] { display: none }`), so the
   * page looked fine — which is why it survived review. But `element.hidden`
   * stayed `true`, and both live-update paths in app.js test it, so the 15s poll
   * and every WebSocket push were discarded. Symptom: "实时刷新无效，要手动刷新".
   *
   * Asserted on the served HTML because that is what the browser parses.
   */
  const shellTag = /<div[^>]*\bid="app"[^>]*>/.exec(htmlBody)?.[0] ?? ''
  check('the app shell is not left hidden', !/\shidden[\s>]/.test(shellTag),
    `#app still carries the hidden attribute: ${shellTag}`)

  // And the JS must not gate updates on that attribute either.
  const appJsText = await (await fetch(`${base}/public/app.js`)).text()
  check('live updates do not depend on a hidden attribute',
    !/app\.hidden|\bapp\s*\.\s*hidden\b/.test(appJsText),
    'app.js still reads app.hidden — live updates would be silently dropped')
  check('live updates use the real visibility signal',
    appJsText.includes('visibilityState'), 'app.js does not consult document.visibilityState')

  /* `onLeave` lives on `ctx`, not on `state`. A stray `state.onLeave(...)` threw
   * a TypeError on the line right before `boot()`, so the shell rendered but no
   * API call was ever made — "打开没数据，要手动刷新". The page looked alive
   * because the HTML is static, which is why it went unnoticed.
   */
  check('app.js does not call onLeave on the wrong object',
    !/\bstate\.onLeave\b/.test(appJsText),
    'app.js calls state.onLeave — it throws before boot() runs')
  check('the push channel is closed on unload',
    /addEventListener\('beforeunload',\s*closeWs\)/.test(appJsText),
    'app.js no longer wires beforeunload -> closeWs')
  const script = await fetch(`${base}/public/app.js`)
  check('the UI bundle is served', script.status === 200, `got ${script.status}`)

  /* --- the usage poller must be cancelable from the moment it is created ---
   *
   * renderTab() drains the previous leavers and then `await`s the view. The
   * overview view used to `await` its first /api/usage sample and only then
   * register the clearInterval cleanup, so a push event arriving inside that
   * window (WS status/visit/access all call renderTab) dropped the cleanup on
   * the floor. Every miss leaked one 3s timer forever and /api/usage grew
   * exponentially — measured at 20-29 requests/second against a designed 1/3s.
   */
  const overviewJs = await (await fetch(`${base}/public/views/overview.js`)).text()
  const domJsText = await (await fetch(`${base}/public/dom.js`)).text()
  const usageAnchor = overviewJs.indexOf('startUsageTimer(host, ctx)')
  check('the overview view creates its usage timer synchronously',
    usageAnchor !== -1, 'overview.js no longer calls startUsageTimer(host, ctx)')
  const beforeAwait = (() => {
    const decl = overviewJs.indexOf('function startUsageTimer(')
    if (decl === -1 || usageAnchor === -1) return false
    // The factory must be synchronous: an `await` inside it would reopen the
    // very window this fix closes.
    const body = overviewJs.slice(decl, overviewJs.indexOf('\n}', decl))
    if (/\basync\b[^\n]*function startUsageTimer/.test(overviewJs)) return false
    if (/await\s+draw\(\)/.test(body)) return false
    // Registration must sit immediately after the factory call.
    const at = overviewJs.indexOf("ctx.onLeave(() => { cleanupUsage() })")
    const between = overviewJs.slice(usageAnchor, at === -1 ? usageAnchor : at)
    return at !== -1 && !/await/.test(between) && !/\bdraw\(/.test(between)
  })()
  check('the usage cleanup is registered before any await',
    beforeAwait, 'overview.js registers ctx.onLeave after an await — a concurrent re-render can leak the timer')
  check('the usage cleanup also guards writes after the request',
    /let stopped = false/.test(overviewJs) && /if \(stopped\) return/.test(overviewJs),
    'overview.js has no stopped guard — a late response can write into a torn-down view')

  /* --- the usage poller must not duplicate the push channel ---------------
   *
   * The server samples the dsh process tree every second and pushes it
   * (dashboard-usage.js StartUsageSampler). Polling /api/usage on top of that
   * requests the same two numbers over HTTP 20x a minute for nothing, and every
   * full re-render used to restart the timer with an immediate sample on top.
   * The poll is now a fallback that only runs while the push channel is down.
   */
  check('the usage poller stands down while the push channel is live',
    /if \(!ctx\.pushLive\(\)\)/.test(overviewJs),
    'overview.js polls /api/usage unconditionally — it duplicates the per-second usage push')
  check('the 15s safety-net re-render only runs when the push channel is down',
    /if \(pushLive\) return[\s\S]{0,120}renderTab\(\)/.test(appJsText),
    'app.js re-renders every 15s even when pushes are arriving')
  check('a visit event no longer triggers a full re-render',
    /event\.type === 'visit'\) \{\s*applyVisit\(event\)/.test(appJsText)
      && !/scheduleSoftRefresh/.test(appJsText),
    'app.js still re-renders the whole view on every proxied request (visit)')
  check('the visit cell the push updates is the one the view renders',
    /data-visit-ip/.test(overviewJs) && /\[data-visit-ip\]/.test(appJsText),
    'the pushed visit IP has no matching element in overview.js')
  check('the push channel reports its connection state',
    /export function ws\(onEvent, onState\)/.test(domJsText) && /onState\?\.\(connected\)/.test(domJsText),
    'dom.js ws() does not report open/close, so callers cannot degrade the poll')

  /* --- recent visit: four rows, not just the IP --------------------------- */
  /* recordVisit used to keep only {ip, ts} while the four proxy call sites
   * passed method/path/status/userAgent as well. Everything past the IP was
   * dropped on the floor, so any row added to the card rendered blank forever.
   * Assert against statusAfter — the snapshot taken AFTER the proxied calls —
   * so the slot is actually populated and the check cannot pass vacuously. */
  check('the stored visit carries the whole request, not just the IP',
    ['ts', 'method', 'path', 'status', 'agent'].every((k) => k in (statusAfter.recentVisit ?? {})),
    `recentVisit is missing fields: ${JSON.stringify(statusAfter.recentVisit)}`)
  check('the visit card renders all four rows',
    ['data-visit-ts', 'data-visit-path', 'data-visit-ip', 'data-visit-agent'].every((a) => overviewJs.includes(a)),
    'the visit card does not render time / path / ip / agent')
  check('a visit push updates all four rows, not just the IP',
    ['data-visit-ts', 'data-visit-path', 'data-visit-ip', 'data-visit-agent'].every((a) => appJsText.includes(a)),
    'applyVisit does not write every visit row')
  check('the visit time format is shared by the view and the push path',
    /export function visitTimeText/.test(overviewJs) && /overview\.visitTimeText/.test(appJsText),
    'the visit timestamp is formatted twice — the card and the push can drift apart')
  check('a visit query string is never stored or shown',
    /indexOf\('\?'\)/.test(readFileSync(join(ROOT, 'cmd/dashboard-access.js'), 'utf8')),
    'dashboard-access.js keeps the query string — it can carry the dsh launch token')

  /* --- overview layout: status dedupe, action hierarchy, launch rows ----- */
  const appCss = await (await fetch(`${base}/public/styles.css`)).text()
  check('the header pill is the only global status surface',
    !/status-lamp|PHASE_BADGE|stateBadge/.test(overviewJs),
    'overview.js still renders its own status lamp/state badge')
  check('the running-state metric cell is replaced by health check',
    /健康检查/.test(overviewJs) && !/metric-label">运行状态/.test(overviewJs),
    'the overview still duplicates the running-state label')
  check('manager version and dsh port each appear in exactly one place',
    /class="tag">dsh <code>/.test(overviewJs)
      && !/hero-footnote/.test(overviewJs)
      && /class="k">监听端口/.test(overviewJs)
      && !/class="k">端口</.test(overviewJs),
    'version/port are still repeated between the hero card and panel info')
  check('the launch address has copy and show/hide controls and is masked by default',
    /class="btn btn-sm" data-action="copy-launch"/.test(overviewJs)
      && /data-action="toggle-launch"/.test(overviewJs)
      && /function maskLaunchUrl|export function maskLaunchUrl/.test(overviewJs)
      && /let launchVisible = false/.test(overviewJs)
      && /data-launch-value/.test(overviewJs),
    'the launch address is missing masking or copy / visibility controls')
  check('the launch address truncates instead of wrapping the row',
    /\.launch-value[\s\S]{0,400}text-overflow: ellipsis/.test(appCss),
    'the launch address has no ellipsis — it will wrap the row')
  check('session status sits on its own row below the action buttons',
    /class="action-bar"/.test(overviewJs)
      && /class="status-row"/.test(overviewJs)
      && overviewJs.indexOf('class="action-bar"') < overviewJs.indexOf('class="status-row"')
      && overviewJs.indexOf('class="status-row"') < overviewJs.indexOf('class="launch-rows"')
      && /\.status-row \{/.test(appCss),
    'the session-hold indicators are still mixed into the action button row')
  check('the launch address and gateway entry are labelled and copyable',
    /本机入口/.test(overviewJs)
      && /网关入口/.test(overviewJs)
      && /data-action="copy-gateway"/.test(overviewJs)
      && /已复制启动地址/.test(overviewJs)
      && /已复制网关地址/.test(overviewJs),
    'the local/gateway entries are not clearly separated or not copyable')
  /* The status items used to be bare text (no border, 4px 2px padding, baseline
   * aligned, 12px) sitting in a row of padded buttons — three different box
   * models on one line, which read as "pasted in from elsewhere". They must
   * share the button box model and signal state with a dot rather than by
   * colouring the text, so both labels keep the same baseline. */
  check('status capsules use the iOS pill style',
    /\.bar-stat \{[\s\S]{0,420}?border-radius: var\(--radius-pill\)[\s\S]{0,220}?background: var\(--green-tint\)/.test(appCss)
      && /\.action-bar \.btn \{ min-height: 38px; padding: 0 16px; \}/.test(appCss),
    'status capsules or action buttons do not use the iOS pill metrics')
  check('status is shown by a capsule dot and tinted state',
    /\.bar-stat::before \{/.test(appCss)
      && /\.bar-stat\.is-ok \{[^}]*background: var\(--green-tint\)/.test(appCss)
      && /\.bar-stat\.is-bad \{[^}]*color: var\(--warning\)/.test(appCss)
      && /class="bar-stat \$\{tokenCaptured \? 'is-ok' : 'is-bad'\}"/.test(overviewJs),
    'the status capsule is missing its dot/tint state')
  check('the danger action is separated from the primary action group',
    /\.action-danger \{/.test(appCss) && /\.action-primary \{/.test(appCss)
      && /class="action-danger"/.test(overviewJs) && /class="action-primary"/.test(overviewJs),
    'primary and danger actions are not grouped / separated')
  check('stopping the service requires a second confirmation',
    /停止 DeepSeek Harness？/.test(overviewJs)
      && /停止后面板入口将不可用，正在运行的会话会被中断。/.test(overviewJs)
      && /data-confirm="stop"/.test(overviewJs)
      && /function openStopConfirm/.test(overviewJs)
      && /document\.body\.appendChild\(overlay\)/.test(overviewJs),
    'the stop action no longer opens a confirmation dialog')
  check('panel info uses a two-column grid that collapses to one column',
    /\.info-grid \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/.test(appCss)
      && /@media \(max-width: 1100px\)[\s\S]*?\.info-grid \{ grid-template-columns: 1fr; \}/.test(appCss),
    'the panel info grid is missing its two-column / single-column rules')
  check('path rows show 未配置 for empty values and expose a copy button',
    /pathRow\('根目录'/.test(overviewJs) && /pathRow\('Home'/.test(overviewJs)
      && /pathRow\('托管目录'/.test(overviewJs) && /pathRow\('数据目录'/.test(overviewJs)
      && /未配置/.test(overviewJs) && /data-copy-path/.test(overviewJs)
      && /已复制路径/.test(overviewJs),
    'path fields are missing empty-state text or copy controls')

  /* The session-hold card is gone; its explanation moved into the two status
   * items' title attributes (hover). Nothing may drift back: an orphan variable
   * would mean the explanation was dropped rather than moved. */
  check('the session-hold card is gone and its explanation moved to the hover titles',
    !/card-icon">🔑<\/span>会话代持/.test(overviewJs)
      && /const tokenHint =/.test(overviewJs) && /const cookieHint =/.test(overviewJs)
      && /class="bar-stat[^"]*"\s*\n\s*title="\$\{esc\(tokenHint\)\}"/.test(overviewJs)
      && /title="\$\{esc\(cookieHint\)\}"/.test(overviewJs),
    'the session-hold card was removed but the explanation is not reachable from the status items')
  /* Both tags were the same idea — a small marker hung to the right of a card
   * title — yet carried two box models, so three cards in one row showed badges
   * of different size and border. They must now share one base declaration. */
  check('badge and tag share one box model',
    /\.badge,\s*\n\.tag \{/.test(appCss)
      && !/\.tag \{[^}]*display: inline-block/.test(appCss)
      && !/\.tag \{[^}]*border: 1px solid var\(--line\)/.test(appCss),
    '.tag and .badge still declare separate box models — side-by-side markers will differ in size')
  /* tag-danger / tag-muted were referenced by settings.js but had no rule at
   * all — the markup rendered completely unstyled and nothing complained.
   * Derive the referenced set from the views instead of hardcoding it, so the
   * next variant someone types is caught the moment it goes missing. */
  const viewSources = ['overview', 'plugins', 'settings', 'versions', 'workspace']
    .map((v) => readFileSync(join(ROOT, `ui/public/views/${v}.js`), 'utf8')).join('\n')
  const usedTagVariants = [...new Set([...viewSources.matchAll(/\btag-[a-z-]+/g)].map((m) => m[0]))]
  check('every tag variant used in a view actually has a rule',
    usedTagVariants.length > 0 && usedTagVariants.every((c) => new RegExp(`\\.${c} \\{`).test(appCss)),
    `these tag variants have no CSS rule: ${usedTagVariants.filter((c) => !new RegExp(`\\.${c} \\{`).test(appCss)).join(', ') || '(none found — the scan is broken)'}`)
  check('the standalone launch-URL row is gone',
    !/launch-url-row/.test(overviewJs) && !/launch-url-row/.test(appCss),
    'the old launch-url-row markup/css is still present')

  /* Uptime used to be frozen: it was computed once during render and nothing
   * touched it afterwards. The 15s safety-net re-render above now stands down
   * while pushes are live, and status events only fire on state transitions —
   * so a running dsh showed the uptime of the moment the page was opened.
   * The display must now tick on its own, from the pushed start time, with no
   * HTTP traffic (the point of the whole change was to stop polling). */
  check('uptime ticks locally instead of being frozen at render time',
    /function startUptimeTicker\(/.test(overviewJs) && /setInterval\(tick, 1000\)/.test(overviewJs),
    'overview.js computes uptime once per render and never updates it again')
  check('the uptime ticker is registered for cleanup like every other timer',
    /startUptimeTicker\(host, status\.state\?\.startedAt\)/.test(overviewJs)
      && /ctx\.onLeave\(\(\) => \{ cleanupUptime\(\) \}\)/.test(overviewJs),
    'the uptime ticker leaks — it is not drained through ctx.onLeave')

  /* --- overview P1: live metrics, refresh state, WS banner, responsive --- */
  check('uptime shows the start time and CPU/memory have mini meters',
    /启动于 /.test(overviewJs) && /id="m-started"/.test(overviewJs)
      && /id="m-cpu-bar"/.test(overviewJs) && /id="m-mem-bar"/.test(overviewJs)
      && /function applyUsage|export function applyUsage/.test(overviewJs)
      && /\.mini-meter \{/.test(appCss),
    'the overview is missing start-time text or CPU/memory meter bars')
  check('the refresh button has a loading state and the header shows last update time',
    /id="last-updated"/.test(htmlBody) && /id="refresh"/.test(htmlBody)
      && /setRefreshBusy/.test(appJsText) && /setLastUpdated/.test(appJsText)
      && /最后更新 /.test(appJsText) && /refresh-label/.test(htmlBody)
      && /\.refresh-btn\.is-loading/.test(appCss),
    'refresh loading state or last-updated display is missing')
  check('a websocket disconnect shows a lightweight header banner with reconnect',
    /id="ws-status"/.test(htmlBody) && /实时更新已断开/.test(htmlBody)
      && /id="ws-reconnect"/.test(htmlBody) && /wsStatusEl\.hidden = connected/.test(appJsText)
      && /close\.reconnect =/.test(domJsText)
      && /wsReconnectBtn/.test(appJsText),
    'the header has no reconnect banner for a dropped push channel')
  check('overview uses 5 equal metric columns / 2 equal info columns and collapses below 1100px',
    /\.metric-grid \{[^}]*grid-template-columns: repeat\(5, minmax\(0, 1fr\)\)/.test(appCss)
      && /@media \(max-width: 1100px\)[\s\S]*?\.metric-grid \{ grid-template-columns: 1fr; \}/.test(appCss)
      && /\.info-grid \{[^}]*repeat\(2, minmax\(0, 1fr\)\)/.test(appCss)
      && /@media \(max-width: 900px\)/.test(appCss)
      && /max-width: 900px\)/.test(appJsText),
    'responsive grid sizing or the narrow sidebar breakpoint does not match the requirement')
  check('sidebar selected state is a glass pill with accent text and no indicator bar',
    /\.menu-item\[aria-selected="true"\] \{[^}]*background: var\(--blue-tint\)[^}]*color: var\(--accent-blue\)/.test(appCss)
      && !/\.menu-item\[aria-selected="true"\]::before/.test(appCss)
      && /--glass-nav: rgba\(255, 255, 255, 0\.58\)/.test(appCss)
      && /backdrop-filter: var\(--glass-blur\)/.test(appCss),
    'sidebar active state or glass treatment does not match the new design')
  check('the first paint uses a skeleton instead of a full-page spinner',
    /skeleton-card/.test(htmlBody) && /SKELETON_HTML/.test(appJsText)
      && /state\.tab === 'overview'[\s\S]{0,80}SKELETON_HTML/.test(appJsText),
    'the shell replaced the first-paint skeleton with a spinner')

  /* --- iOS / macOS Sequoia / visionOS redesign -------------------------- */
  const pluginsViewJs = await (await fetch(`${base}/public/views/plugins.js`)).text()
  const versionsViewJs = await (await fetch(`${base}/public/views/versions.js`)).text()
  const logsViewJs = await (await fetch(`${base}/public/views/logs.js`)).text()
  const settingsViewJs = await (await fetch(`${base}/public/views/settings.js`)).text()
  const workspaceViewJs = await (await fetch(`${base}/public/views/workspace.js`)).text()
  check('the UI defines the Liquid Glass light/dark design tokens',
    /--bg-page: #F2F2F7;/.test(appCss)
      && /--glass-nav: rgba\(255, 255, 255, 0\.58\);/.test(appCss)
      && /--glass-toolbar: rgba\(255, 255, 255, 0\.64\);/.test(appCss)
      && /--glass-border: rgba\(255, 255, 255, 0\.65\);/.test(appCss)
      && /--glass-blur: blur\(32px\) saturate\(180%\);/.test(appCss)
      && /--glass-shadow: 0 12px 40px rgba\(0, 0, 0, 0\.08\);/.test(appCss)
      && /--glass-highlight: inset 0 1px 0 rgba\(255, 255, 255, 0\.85\)/.test(appCss)
      && /--bg-card: rgba\(255, 255, 255, 0\.90\);/.test(appCss)
      && /--accent-blue: #007AFF;/.test(appCss)
      && /--radius-float: 28px;/.test(appCss)
      && /--radius-card: 22px;/.test(appCss)
      && /--radius-control: 14px;/.test(appCss)
      && /@media \(prefers-color-scheme: dark\)[\s\S]*?--bg-page: #000000;/.test(appCss)
      && /--glass-nav: rgba\(28, 28, 30, 0\.62\);/.test(appCss)
      && /--glass-toolbar: rgba\(28, 28, 30, 0\.68\);/.test(appCss)
      && /--glass-border: rgba\(255, 255, 255, 0\.16\);/.test(appCss)
      && /--bg-card: #1C1C1E;/.test(appCss),
    'the light/dark token set is incomplete')
  const siderCss = /\.sider \{([^}]*)\}/.exec(appCss)?.[1] ?? ''
  const topbarCss = /\.topbar \{([^}]*)\}/.exec(appCss)?.[1] ?? ''
  const mainCss = /\.main \{([^}]*)\}/.exec(appCss)?.[1] ?? ''
  check('the sidebar is a floating glass panel, not an edge-to-edge rail',
    ['position: fixed', 'left: 12px', 'top: 12px', 'bottom: 12px', 'background: var(--glass-nav)',
      '-webkit-backdrop-filter: var(--glass-blur)', 'backdrop-filter: var(--glass-blur)',
      'border: 1px solid var(--glass-border)', 'border-radius: var(--radius-float)',
      'box-shadow: var(--glass-shadow), var(--glass-highlight)'].every((part) => siderCss.includes(part)),
    'sidebar floating/glass properties are incomplete')
  check('the top toolbar is a sticky glass capsule',
    ['position: sticky', 'top: 12px', 'height: 56px', 'background: var(--glass-toolbar)',
      '-webkit-backdrop-filter: var(--glass-blur)', 'backdrop-filter: var(--glass-blur)',
      'border: 1px solid var(--glass-border)', 'border-radius: var(--radius-float)'].every((part) => topbarCss.includes(part)),
    'top toolbar sticky/glass properties are incomplete')
  check('content scrolls under the floating toolbar with edge fade',
    mainCss.includes('overflow-y: auto')
      && /mask-image: linear-gradient\(to bottom, transparent 0, #000 8px/.test(appCss)
      && /\.view \{[^}]*padding: 20px 28px 40px;/.test(appCss)
      && /\.topbar \{[\s\S]*?margin: 12px auto 0;/.test(appCss),
    'main scroll container, toolbar offset or edge mask is missing')
  check('glass has a solid fallback when backdrop-filter is unsupported',
    /@supports not \(backdrop-filter: blur\(1px\)\)/.test(appCss)
      && /-webkit-backdrop-filter: var\(--glass-blur\);/.test(appCss)
      && /\.sider,\s*\n\s*\.pill,/.test(appCss),
    'the backdrop-filter fallback block is missing')
  check('content cards stay opaque instead of becoming glass',
    /\.card \{[\s\S]{0,240}?background: var\(--bg-card\)/.test(appCss)
      && !/\.card \{[^}]*backdrop-filter/.test(appCss),
    'content cards must not use backdrop-filter glass')
  check('assets live under public/styles.css and public/app.js',
    htmlBody.includes('public/styles.css') && htmlBody.includes('public/app.js')
      && !htmlBody.includes('assets/app.css') && !htmlBody.includes('assets/app.js'),
    'the static UI is not wired to the public asset layout')
  check('cards use large radii, inset highlight and avoid the old blue title bar',
    /\.card \{[\s\S]{0,260}?border-radius: var\(--radius-card\)[\s\S]{0,300}?var\(--shadow-inset-highlight\)/.test(appCss)
      && /\.card h3::before \{ content: none; \}/.test(appCss)
      && /\.card-icon \{[\s\S]{0,180}?background: var\(--blue-tint\)/.test(appCss),
    'card styling or heading treatment does not match the new design')
  check('boolean controls are iOS switches with accessible semantics',
    /class="switch-input" role="switch"/.test(settingsViewJs)
      && /class="switch-input" role="switch"/.test(logsViewJs)
      && !/class="checkbox"/.test(settingsViewJs)
      && !/class="checkbox"/.test(logsViewJs)
      && /\.switch-input:checked \+ \.switch \{ background: var\(--success\); \}/.test(appCss)
      && /\.switch::after \{/.test(appCss),
    'settings/logs boolean controls are not iOS switches')
  check('plugins and versions use inset lists instead of table headers',
    !/<table/.test(pluginsViewJs) && !/<table/.test(versionsViewJs)
      && /class="list-group/.test(pluginsViewJs) && /class="list-row/.test(pluginsViewJs)
      && /class="list-group/.test(versionsViewJs) && /class="list-row/.test(versionsViewJs),
    'plugins or versions still render a traditional table')
  check('workspace top card is reduced to title, storage path and copy pill',
    /workspace-head-card/.test(workspaceViewJs)
      && /data-copy="\$\{esc\(workspaceFile\)\}"/.test(workspaceViewJs)
      && /btn btn-sm/.test(workspaceViewJs)
      && /class="btn btn-secondary" data-browse/.test(workspaceViewJs),
    'workspace cards/buttons do not match the redesigned layout')
  check('logs use a terminal card and render timestamp/boot/error highlights',
    /background: #1C1C1E;/.test(appCss)
      && /\.log-ts \{/.test(appCss) && /\.log-line\.log-boot/.test(appCss) && /\.log-line\.log-error/.test(appCss)
      && /renderLog/.test(logsViewJs) && /out\.scrollTop = out\.scrollHeight/.test(logsViewJs)
      && /class="logbar log-toolbar"/.test(logsViewJs),
    'log terminal styling or highlighting is missing')
  check('recent visit uses a 2x2 grid and custom scrollbars are defined',
    /class="visit-grid"/.test(overviewJs)
      && /\.visit-grid \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/.test(appCss)
      && /::-webkit-scrollbar \{/.test(appCss)
      && /\.page-title \{[^}]*font-size: 28px/.test(appCss),
    'recent-visit grid, scrollbar or page-title typography is missing')
  check('interactive elements use a soft blue focus ring',
    /\.btn:focus-visible \{ outline: none; box-shadow: 0 0 0 3px rgba\(0, 122, 255, 0\.22\); \}/.test(appCss)
      && /\.menu-item:focus-visible \{[^}]*box-shadow: 0 0 0 3px rgba\(0, 122, 255, 0\.22\)/.test(appCss),
    'focus-visible styling still falls back to a heavy browser outline')

  /* The file manager button. The previous revision called
   * `window.trimSdk.openFileManager(path)`, but the official SDK exports a
   * `TrimApp` class and the host injects no global at all — the name appears
   * zero times in @trimjs/web-app. So that path was permanently undefined and
   * the button could never do anything. Pin the official shape so it cannot
   * drift back to a global that does not exist. */
  const workspaceJs = await (await fetch(`${base}/public/views/workspace.js`)).text()
  const vendorJs = await (await fetch(`${base}/public/vendor/trim-web-app.js`)).text()
  check('the workspace view calls the official TrimApp class',
    /new TrimApp\(/.test(workspaceJs) && /app\.openFileManager\(path\)/.test(workspaceJs),
    'workspace.js does not use `new TrimApp().openFileManager(path)`')
  /* Strip comments before the global-SDK check: the function's doc comment
   * deliberately quotes `window.trimSdk.openFileManager(path)` as the
   * anti-pattern, and that text must not read as a live call. */
  const workspaceCode = workspaceJs
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
  check('the workspace view never reads a non-existent global SDK',
    !/\bwindow\s*\.\s*(trimSdk|fnSdk)\b/.test(workspaceCode)
      && !/window\.trimSdk\s*\|\|/.test(workspaceCode),
    'workspace.js reads window.trimSdk / window.fnSdk — the host injects no such global')
  check('the official SDK is served and does export TrimApp',
    /export\s*\{[^}]*\bTrimApp\b/.test(vendorJs) || /class TrimApp/.test(vendorJs),
    'assets/vendor/trim-web-app.js is missing or does not export TrimApp')
  check('the official SDK still exposes openFileManager',
    /openFileManager/.test(vendorJs),
    'the vendored SDK has no openFileManager — wrong artifact vendored')
  check('the file manager call is awaited, not fired and forgotten',
    /await withTimeout\(app\.openFileManager/.test(workspaceJs),
    'workspace.js does not await the host call — failures surface only as unhandled rejections')

  /* The second half of the render fix: serialise renderTab() itself. Even with
   * a synchronously-created timer, two overlapping renders would still each
   * register a cleanup while only the last one gets drained. */
  check('renderTab is serialised through a queue',
    /let renderQueue = Promise\.resolve\(\)[\s\S]*?renderQueue\.then\(runRenderTab/.test(appJsText),
    'app.js still re-enters renderTab concurrently — a view can register two cleanups')
  check('the render queue drains leavers inside the serialised body',
    /async function runRenderTab\(\)[\s\S]{0,200}leavers\.splice/.test(appJsText),
    'app.js drains leavers outside the queued body')

  const traversal = await fetch(`${base}/assets/../../cmd/dashboard.js`)
  check('static server refuses traversal', traversal.status === 404, `got ${traversal.status}`)

  /* --- diagnostics shape ------------------------------------------------ */
  /* The UI renders `c.label`; an earlier API returned `name`, so the whole
     first column of the Diagnostics table came out blank. Assert the field the
     UI actually reads, so the two cannot drift apart again. */
  const diag = await jsonOf(await call('/api/diagnostics'))
  const diagChecks = diag.checks ?? []
  check('diagnostics returns checks', diagChecks.length > 0, 'empty checks')
  check('every diagnostic has a label the UI can render',
    diagChecks.every((c) => typeof c.label === 'string' && c.label.length > 0),
    JSON.stringify(diagChecks.map((c) => c.label)))
  check('every diagnostic has a valid status',
    diagChecks.every((c) => ['pass', 'warn', 'fail'].includes(c.status)),
    JSON.stringify(diagChecks.map((c) => c.status)))

  /* --- the panel reports its OWN version, not a placeholder ---------------
   *
   * `manifestInfo().version` falls back to '0.0.0' when the manifest cannot be
   * read, and the header showed a bare "v0.0.0" with no explanation. The cause
   * was a path mismatch: the panel defaults MANIFEST to
   * `/var/apps/{appname}/manifest`, but on fnOS that directory is only a
   * symlink — the manifest itself lives under TRIM_APPDEST
   * (`/vol{n}/@appcenter/{appname}`), which `cmd/main` passes but never exports
   * as MANIFEST. Verified against the real layout:
   *   default path -> readFileSync ENOENT -> {} -> "0.0.0"
   *   TRIM_APPDEST path -> version parsed correctly
   */
  const versioned = await jsonOf(await call('/api/status'))
  check('the panel reports a real version, not 0.0.0',
    versioned.panel?.version && versioned.panel.version !== '0.0.0',
    `panel.version=${JSON.stringify(versioned.panel?.version)} — manifest not read?`)
  const manifestText = readFileSync(join(ROOT, 'manifest'), 'utf8')
  const declared = /^version=(.+)$/m.exec(manifestText)?.[1]?.trim()
  check('the reported version matches the shipped manifest',
    declared && versioned.panel.version === declared,
    `manifest says ${JSON.stringify(declared)}, API said ${JSON.stringify(versioned.panel.version)}`)

  /* --- pnpm user-writable provisioning (v1.0.56) ------------------------ */
  const dashboardJsText = readFileSync(join(ROOT, 'cmd', 'dashboard.js'), 'utf8')
  const processJsText = readFileSync(join(ROOT, 'cmd', 'dashboard-process.js'), 'utf8')
  const pnpmJsText = readFileSync(join(ROOT, 'cmd', 'dashboard-pnpm.js'), 'utf8')
  check('the panel provisions pnpm in the background at boot',
    /ensurePnpm\(\)/.test(dashboardJsText) && /DSH_SKIP_PNPM_PROVISION/.test(pnpmJsText),
    'dashboard.js no longer calls ensurePnpm() at boot')
  check('the supervised dsh gets a writable npm/pnpm prefix and PATH',
    /applyPnpmEnv\(nodeDirEnv\(/.test(processJsText)
      && /from '\.\/dashboard-pnpm\.js'/.test(processJsText),
    'startDsh does not apply applyPnpmEnv to the dsh environment')

  /* --- WebSocket push channel --------------------------------------------
   *
   * These are the assertions whose absence let a fatal bug ship: the /ws
   * handshake used `crypto.createHash`, which throws on Node (the global
   * `crypto` is WebCrypto and has no createHash). Because the throw happened
   * inside the server's `upgrade` event with no try/catch, it killed the panel
   * process — and `ui/public/app.js` opens /ws unconditionally on load, so
   * merely opening the panel killed it. `node --check` cannot see that (the
   * file is in SYNTAX_ONLY, and the code is syntactically valid), and no test
   * touched /ws, so CI stayed green.
   *
   * So: assert the handshake really completes, and assert the panel is STILL
   * ALIVE afterwards. The liveness half is the one that matters.
   */
  let ws
  try {
    ws = new WebSocket(`ws://127.0.0.1:${PANEL_PORT}/ws`)
    const opened = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 5000)
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(true) })
      ws.addEventListener('error', () => { clearTimeout(timer); resolve(false) })
    })
    check('the /ws handshake completes', opened, 'no 101 within 5s')

    // An RFC6455 server must complete the handshake and keep the socket open.
    check('the /ws socket stays open after the handshake', ws.readyState === 1, `readyState=${ws.readyState}`)

    // A second, concurrent socket must also be served (the client reconnects
    // on a timer, so more than one panel tab is normal).
    const second = await new Promise((resolve) => {
      const s = new WebSocket(`ws://127.0.0.1:${PANEL_PORT}/ws`)
      const timer = setTimeout(() => resolve(false), 5000)
      s.addEventListener('open', () => { clearTimeout(timer); resolve(true) })
      s.addEventListener('error', () => { clearTimeout(timer); resolve(false) })
    })
    check('a second /ws socket is accepted', second, 'second handshake failed')
    ws?.close()
  } catch (error) {
    check('the /ws handshake completes', false, String(error?.message ?? error))
  }

  // The decisive assertion: the panel must still be serving after /ws traffic.
  // Before the fix this returned nothing at all — the process was gone.
  const alive = await call('/api/status').catch((error) => ({ status: `dead: ${error.message}` }))
  check('the panel SURVIVES the /ws handshake', alive.status === 200, `got ${alive.status}`)
  check('the panel survives a second request too', (await call('/api/status')).status === 200)

  // A garbage /ws request must be refused without taking the panel with it.
  // Raw-socket rather than fetch(): fetch() refuses to speak an upgrade, so it
  // would only prove that the client gave up, not that the server coped.
  const garbageStatus = await new Promise((resolve) => {
    const socket = connect(PANEL_PORT, '127.0.0.1', () => {
      socket.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${PANEL_PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: x\r\nSec-WebSocket-Version: 13\r\n\r\n`)
    })
    const finish = (value) => { try { socket.destroy() } catch { /* ignore */ } resolve(value) }
    socket.on('data', (chunk) => {
      const line = String(chunk).split('\r\n')[0] ?? ''
      const code = Number(/HTTP\/1\.1 (\d{3})/.exec(line)?.[1] ?? 0)
      finish(code || 'no-status-line')
    })
    socket.on('error', () => finish('threw'))
    setTimeout(() => finish('timeout'), 3000)
  })
  check('a malformed /ws handshake is answered, not fatal', /^4|^5/.test(String(garbageStatus)), `got ${garbageStatus}`)
  check('the panel survives a bad /ws request', (await call('/api/status')).status === 200)

  /* --- the panel's server→client WS frames must never carry the mask bit ---
   *
   * RFC6455 §5.1: a client MUST mask, a server MUST NOT. The ping/pong/close
   * frames used to be written as `[0x89, 0x80, 0,0,0,0]` — the `0x80` is the
   * mask bit, so the browser rejected every one of them with "A server must not
   * mask any frames that it sends to the client" and dropped the /ws push
   * channel. The undici WebSocket client above never sends pings, so the
   * handshake assertions stayed green while real browsers failed. Assert the
   * frame bytes directly so this cannot regress.
   */
  const serverJsText = readFileSync(join(ROOT, 'cmd', 'dashboard-server.js'), 'utf8')
  check('server→client control frames are unmasked',
    !/\[0x8[89a],\s*0x80\]/.test(serverJsText) && !/0x8[89a],\s*0x80,/.test(serverJsText),
    'dashboard-server.js still emits a masked ping/pong/close frame')
  check('server→client text frames are unmasked (0x81)',
    /0x81/.test(serverJsText), 'encodeWsText lost its unmasked text opcode')

  /* --- config parsing resilience -----------------------------------------
   * The installer used to write a `//`-commented console-config.json, which
   * JSON.parse rejects; loadConfig swallowed the error and fell back to
   * DEFAULTS, so every install-time setting silently vanished.
   *
   * Note: this is asserted in-process, in a child that imports
   * dashboard-config.js fresh. Rewriting the file under the running panel would
   * NOT exercise the fix — loadConfig memoises for the process lifetime by
   * design, and a restart is the only thing that re-reads it. That is also
   * precisely why the original failure was so confusing: the settings had to
   * survive a panel restart to come back, and nothing said so.
   */
  const commentProbe = mkdtempSync(join(tmpdir(), 'fnos-dsh-manager-cfg-'))
  const commentDir = join(commentProbe, 'data')
  mkdirSync(commentDir, { recursive: true })
  writeFileSync(join(commentDir, 'console-config.json'),
    '{\n  // an operator left this behind\n  "versions": { "keep": 7 },\n}\n', 'utf8')
  // A tiny child that imports the panel's own loader with DATA_DIR pointed at
  // the comment-bearing config — the real code path, not a reimplementation.
  const probeScript = `
    process.env.DATA_DIR = ${JSON.stringify(commentDir)}
    const url = require('url').pathToFileURL(${JSON.stringify(join(ROOT, 'cmd', 'dashboard-config.js'))}).href
    import(url).then((m) => {
      const c = m.loadConfig()
      process.stdout.write(JSON.stringify({ keep: c.versions.keep, err: c.__parseError ?? '' }))
    }).catch((e) => { process.stdout.write(JSON.stringify({ fatal: String(e && e.message) })) })
  `
  const probeOut = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', probeScript], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', () => { /* keep quiet; stdout carries the verdict */ })
    child.on('close', () => resolve(out))
    child.on('error', () => resolve(''))
  })
  let probed = {}
  try { probed = JSON.parse(probeOut || '{}') } catch { probed = {} }
  check('a commented config does not fall back to defaults', probed.keep === 7, `keep=${probed.keep} (want 7) ${probed.fatal ?? ''}${probeOut && !probed.keep ? ` raw=${probeOut.slice(0, 120)}` : ''}`)
  check('a commented config reports no parse error', probed.err === '', `err=${probed.err}`)
  rmSync(commentProbe, { recursive: true, force: true })
  check('the panel is unaffected by the config probe', (await call('/api/status')).status === 200)

  /* --- regression guards for the audited fixes ----------------------------
   *
   * Run in a child process with its own throwaway DATA_DIR, so they can import
   * the real modules without ever touching a live install. Each one pins a bug
   * that was found by reading the code rather than by watching it fail, which
   * is exactly the kind that silently comes back.
   */
  const guardDir = join(sandbox, 'guard')
  mkdirSync(guardDir, { recursive: true })
  const guardScript = `
    process.env.DATA_DIR = ${JSON.stringify(guardDir)}
    process.env.DSH_HOME = ${JSON.stringify(join(guardDir, 'dsh_home'))}
    delete process.env.PNPM_HOME
    const load = (p) => import(require('url').pathToFileURL(${JSON.stringify(ROOT)} + '/cmd/' + p).href)
    Promise.all([
      load('dashboard-plugins.js'),
      load('dashboard-config.js'),
      load('dashboard-resources.js'),
      load('dashboard-session.js'),
      load('dashboard-server.js'),
      load('dashboard-logs.js'),
      load('dashboard-pnpm.js'),
    ])
      .then(([plugins, config, resources, session, server, logs, pnpm]) => {
        const out = {
          validName: plugins.isValidPackageName('dshmarket'),
          scopedName: plugins.isValidPackageName('@deepseek-ai/dsh'),
          traversalRejected: !plugins.isValidPackageName('../../../../../../etc'),
        }
        // removeBundle 后面是 rmSync(dir, { recursive: true, force: true })；
        // 路径穿越的名字必须在碰到文件系统之前就被拒。
        return plugins.removeBundle('../../../../../../etc').then((r) => {
          out.removeRejected = r.ok === false && r.error === 'invalid-package-name'

          /* ---- 插件安装/卸载的两个前置坑（v1.0.51）----
           *
           * (1) profile 里存在 pnpm 写的 link: 依赖时，npm 在依赖解析阶段就整体
           *     退出（EUNSUPPORTEDPROTOCOL），与要操作的包无关 —— 表现为"装啥、
           *     更啥、卸啥都报错"。修法是 install/remove 前先归一化成 file:（对
           *     目录依赖，npm 下 file: 产出的就是 symlink，与 link: 等价，不会变
           *     成快照，本地 bundle 改源目录仍立刻生效）。
           * (2) 第三方 bundle 的 peer 声明滞后于 dsh 本体（dsh-meme@0.1.53 仍要
           *     dsh-llm@^0.0.1-rc.1，机器上已是 0.2.1-rc.2），npm 默认严格校验
           *     直接 ERESOLVE。版本门控交给 dsh 自己（它给人类可读的报错），npm
           *     只负责把包放到位 —— 所以加 --legacy-peer-deps。
           */
          const WHALE = 'file:/vol1/@appdata/fnos-dsh-manager/dsh_home/local-bundles/dsh-whale-wife-persona'
          const probePkg = {
            name: 'dsh-profile-web',
            private: true,
            dependencies: {
              'dsh-meme': '^0.1.53',
              'dsh-whale-wife-persona': 'link:/vol1/@appdata/fnos-dsh-manager/dsh_home/local-bundles/dsh-whale-wife-persona',
              'dsh-workbuddy-weblogin': 'link:/tmp/dsh-workbuddy-weblogin',
            },
            dsh: { profile: { bundles: [] } },
          }
          const firstPass = plugins.normalizeLocalDependencies(probePkg)
          out.linkRewritten =
            firstPass === true &&
            probePkg.dependencies['dsh-whale-wife-persona'] === WHALE &&
            probePkg.dependencies['dsh-workbuddy-weblogin'] === 'file:/tmp/dsh-workbuddy-weblogin' &&
            probePkg.dependencies['dsh-meme'] === '^0.1.53'
          // 幂等：再跑一次不该报告变更，结果也不该再变。
          const secondPass = plugins.normalizeLocalDependencies(probePkg)
          out.linkNormalizeIdempotent =
            secondPass === false && probePkg.dependencies['dsh-whale-wife-persona'] === WHALE
          // 干净的包不应触发无谓写盘。
          out.cleanPackageUntouched =
            plugins.normalizeLocalDependencies({ dependencies: { 'dsh-meme': '^0.1.53' } }) === false

          const removeArgs = plugins.npmArgs('remove', ['--prefix', '/tmp/x', 'dsh-meme'])
          out.legacyPeerDepsPresent = removeArgs.includes('--legacy-peer-deps')
          // flag 必须排在包名之前，否则 npm 会把它当成第二个要操作的包。
          out.legacyPeerDepsBeforeSpec =
            removeArgs.indexOf('--legacy-peer-deps') < removeArgs.indexOf('dsh-meme')
          out.npmArgsShapeIntact =
            removeArgs[0] === 'remove' && removeArgs[removeArgs.length - 1] === 'dsh-meme'

          // 行缓冲上限：截断必须发生在"拆完行"之后。先喂一条含 token 的完整行，
          // 再喂一段 128KB 不含换行的垃圾 —— token 必须仍然被捕获到，否则反代
          // 会持续 401。
          session.CaptureLaunchToken('dsh web: http://127.0.0.1:28000/?token=abc123\\n')
          out.tokenAfterHugeNoise = session.GetCurrentLaunchToken() === 'abc123'
          session.CaptureLaunchToken('x'.repeat(128 * 1024))
          out.bufferBounded = true // 能走到这里就说明没有 OOM/抛错

          // ---- 日志切片（v1.0.52）----
          // console.log 由面板自己 append（每次重新 open、无常驻 fd）→ 可以
          // rename；dsh.log 的 fd 交给子进程当 stdout 了，子进程攥的是 inode
          // → 只能 copytruncate。用错策略的后果不是"日志大一点"，而是日志页
          // 从此空白、且必须重启 dsh 才恢复，所以这两条必须各测各的。
          const fx = require('fs')
          const px = require('path')
          const rlog = px.join(process.env.DATA_DIR, 'rotate.log')
          const rs = (i) => px.join(process.env.DATA_DIR, 'rotate.' + i + '.log')
          // 注意：这里整段都在模板字符串里，反斜杠 n 会被换行吃掉，
          // 所以标签不带换行，注释里也别写转义序列。
          const big = (tag) => Buffer.concat([Buffer.alloc(logs.LOG_ROTATE_MAX_BYTES + 1, 0x20), Buffer.from(tag)])

          // 没超限就不该动，连文件都不该碰。
          fx.writeFileSync(rlog, 'small')
          out.rotateUnderLimit = logs.rotateLog(rlog).rotated === false
            && fx.readFileSync(rlog, 'utf8') === 'small'

          // rename：切出 .1，当前文件让位（下一次 append 落到新的 .log 上）。
          fx.writeFileSync(rlog, big('gen-r'))
          const rr = logs.rotateLog(rlog, { strategy: 'rename' })
          out.rotateRenamed = rr.rotated === true
            && fx.existsSync(rs(1))
            && fx.readFileSync(rs(1), 'utf8').includes('gen-r')
            && !fx.existsSync(rlog)

          // copytruncate：inode 必须是同一个，切片有内容，当前文件清零。
          fx.writeFileSync(rlog, big('gen-c'))
          const inoBefore = fx.statSync(rlog).ino
          const rc = logs.rotateChildLog(rlog)
          out.rotateInodeKept = rc.rotated === true
            && inoBefore === fx.statSync(rlog).ino
            && fx.statSync(rlog).size === 0
            && fx.readFileSync(rs(1), 'utf8').includes('gen-c')

          // 连切 5 次只留 3 片：顺序必须是 .1 最新、.3 最旧，.4 被删掉。
          // （切片整体后移必须从最旧的开始挪，否则 .1 会先覆盖掉 .2。）
          for (let i = 1; i <= 5; i += 1) {
            fx.writeFileSync(rlog, big('gen' + i))
            logs.rotateChildLog(rlog)
          }
          out.rotateKeepsThree = fx.existsSync(rs(1)) && fx.existsSync(rs(2))
            && fx.existsSync(rs(3)) && !fx.existsSync(rs(4))
            && fx.readFileSync(rs(1), 'utf8').includes('gen5')
            && fx.readFileSync(rs(2), 'utf8').includes('gen4')
            && fx.readFileSync(rs(3), 'utf8').includes('gen3')

          // 空路径 / 不存在的文件：都只能是不操作，绝不能抛。
          out.rotateNoPath = logs.rotatePanelLog('').rotated === false
            && logs.rotateChildLog('').rotated === false
          out.rotateMissing = logs.rotateLog(px.join(process.env.DATA_DIR, 'nope.log')).rotated === false

          // chunk 计数器：小 chunk 攒着不算，累计越过上限才真去 stat 一次。
          fx.truncateSync(rlog, 0)
          const guard = logs.createChildLogGuard(rlog)
          guard.reset()
          out.guardSkipsSmallChunks = guard.note(1000) === false
          fx.writeFileSync(rlog, big('gen-g'))
          guard.reset()
          out.guardRotatesWhenFull = guard.note(1) === true

          for (let i = 1; i <= 4; i += 1) { try { fx.unlinkSync(rs(i)) } catch {} }
          try { fx.unlinkSync(rlog) } catch {}

          // ---- 会话代持持久化（v1.0.41）----
          // 面板重启（fnOS 每次升级都会）若把 token/cookie 冲掉，而 dsh 还活着，
          // 反代就没有凭据：HTTP 401、前端 WS 等满 60 秒超时。凭据必须落盘。
          const sessionFile = require('path').join(process.env.DATA_DIR, 'dsh-session.json')
          const persisted = JSON.parse(require('fs').readFileSync(sessionFile, 'utf8'))
          out.tokenPersisted = persisted.token === 'abc123'

          // ---- 启动地址（v1.0.42）----
          // 首页要展示 dsh 启动打印的那条地址：只留 token 就只能拼出一个"大概是
          // 这个"的 URL，端口/主机一变就指错地方，所以整条 URL 一起捕获并落盘。
          out.launchUrlCaptured = session.GetLaunchUrl() === 'http://127.0.0.1:28000/?token=abc123'
          out.launchUrlPersisted = persisted.url === 'http://127.0.0.1:28000/?token=abc123'
          // 那条地址的主机是 dsh 自己的回环，照着点会连到浏览器所在机器：面板
          // 必须把它改写成"当前域名下的代理路径"，且不能重复加前缀（/p/p/）。
          out.entryRewritten = server.stripLoopbackLocation('http://127.0.0.1:28000/?token=abc123', '/p') === '/p/?token=abc123'
          out.entryKeepsPrefix = server.stripLoopbackLocation('http://127.0.0.1:28000/p/login', '/p') === '/p/login'
          out.entryLeavesForeignHost = server.stripLoopbackLocation('http://nas.local/login', '/p') === 'http://nas.local/login'
          // 面板手里没凭据时绝不能剥掉浏览器自己的那份（否则 100% 401）。
          out.cookiePassthrough = session.appendDshSessionCookie('dsh-auth-a=1; foo=2', '') === 'dsh-auth-a=1; foo=2'
          // 有凭据时才替换，且旧的 dsh-auth-* 必须被剥离，不能两份并存。
          out.cookieReplaced = session.appendDshSessionCookie('dsh-auth-a=1; foo=2', 'dsh-auth-b=9') === 'foo=2; dsh-auth-b=9'

          // 停/重启 dsh 传的是空 token：旧地址必须一起清掉，否则首页会一直
          // 展示一条已经失效的 token。
          session.SetCurrentLaunchToken('')
          out.launchUrlCleared = session.GetLaunchUrl() === ''

          // 校验与写入必须同一个名字：入参带空格时若写入原始值，package.json 里
          // 会留下一个和 npm 实际装的包对不上的条目。
          return plugins.setBundleEnabled('  dshmarket  ', true).then((r2) => {
            out.trimmedWrite = r2.ok === true && r2.name === 'dshmarket'
            const pkg = JSON.parse(require('fs').readFileSync(plugins.profilePackagePath(), 'utf8'))
            out.bundleRecorded = (pkg.dsh?.profile?.bundles ?? []).includes('dshmarket')

            const list = ['0.2.1', '0.2.1-rc.1', '0.2.1-alpha.2']
            out.order = [...list].sort(config.compareVersions).reverse().join(',')
            const t0 = Date.now()
            const res = resources.readResources()
            out.diskMs = Date.now() - t0
            out.diskTotal = (res.disks[0] || {}).total || 0

            // ---- config home 兜底（v1.0.39）----
            // workspace.active 指向版本 home，而凭据只写在默认 home（历史版本
            // 留下的）时，路径必须兜底回默认 home —— 否则升级后表现为"配置全丢"
            // （1.0.37 的行为）。active home 也有一份时必须以 active 为准，那才是
            // dsh 启动参数 HOME/DSH_HOME/USERPROFILE 指向的位置（1.0.38 的正确行为）。
            const fs = require('fs')
            const join = require('path').join
            const defaultHome = process.env.DSH_HOME
            const versionHome = join(process.env.DATA_DIR, 'versions', '9.9.9', 'home')
            fs.mkdirSync(versionHome, { recursive: true })
            fs.mkdirSync(defaultHome, { recursive: true })
            fs.writeFileSync(join(defaultHome, '.credentials.yaml'), 'DEEPSEEK_API_KEY: x\\n')
            fs.writeFileSync(join(process.env.DATA_DIR, 'workspace.active'), versionHome + '\\n')
            out.credFallsBackToDefault = config.credentialsPath() === join(defaultHome, '.credentials.yaml')
            fs.writeFileSync(join(versionHome, '.credentials.yaml'), 'DEEPSEEK_API_KEY: y\\n')
            out.credPrefersActive = config.credentialsPath() === join(versionHome, '.credentials.yaml')
            out.proxyConfDefaultsToActive = config.proxyConfPath() === join(versionHome, 'proxy.conf')
            // 受信主机只存在于默认 home 时，写入必须落到默认 home（与 1.0.37 一致），
            // 且不能在 active home 里留下第二份。
            fs.writeFileSync(join(defaultHome, 'trusted_hosts.conf'), 'a.example.com\\n')
            config.writeTrustedHosts(['b.example.com'])
            out.trustedWriteFollowsFallback =
              fs.readFileSync(join(defaultHome, 'trusted_hosts.conf'), 'utf8').trim() === 'b.example.com' &&
              !fs.existsSync(join(versionHome, 'trusted_hosts.conf'))
            fs.unlinkSync(join(process.env.DATA_DIR, 'workspace.active'))

            // ---- pnpm 可写前缀与自动准备（v1.0.56）----
            // 应用市场在 Node 安装目录写 pnpm 会 EACCES；这里验证 DSH 子进程
            // 环境会被指向 home/.local，并且已有 pnpm 时 fast-path 不跑 npm。
            const pnpmHome = join(process.env.DATA_DIR, 'pnpm-home')
            const pnpmExe = join(pnpmHome, '.local', 'bin', process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm')
            fs.mkdirSync(join(pnpmHome, '.local', 'bin'), { recursive: true })
            fs.writeFileSync(pnpmExe, '#!/bin/sh\\necho 1.0.0\\n', { mode: 0o755 })
            const pnpmEnv = pnpm.applyPnpmEnv({ PATH: '/usr/bin', HOME: pnpmHome }, pnpmHome)
            out.pnpmEnvPrefix = pnpmEnv.npm_config_prefix === join(pnpmHome, '.local')
            out.pnpmEnvHome = pnpmEnv.PNPM_HOME === join(pnpmHome, '.local', 'bin')
            out.pnpmEnvPath = pnpmEnv.PATH.startsWith(join(pnpmHome, '.local', 'bin') + require('path').delimiter)
            out.pnpmFoundFake = pnpm.findPnpm(pnpmHome, { PATH: '/usr/bin' }) === pnpmExe
            return pnpm.ensurePnpm({ home: pnpmHome, skip: false }).then((provisioned) => {
              out.pnpmEnsureFast = provisioned?.ok === true && provisioned?.already === true && provisioned?.path === pnpmExe
              process.stdout.write(JSON.stringify(out))
            })
          })
        })
      })
      .catch((e) => { process.stdout.write(JSON.stringify({ fatal: String(e && e.message) })) })
  `
  const guardOut = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', guardScript], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', () => { /* keep quiet; stdout carries the verdict */ })
    child.on('close', () => resolve(out))
    child.on('error', () => resolve(''))
  })
  let guard = {}
  try { guard = JSON.parse(guardOut || '{}') } catch { guard = {} }

  check('a normal package name is accepted', guard.validName === true && guard.scopedName === true, JSON.stringify(guard))
  check('a traversal package name is rejected', guard.traversalRejected === true, JSON.stringify(guard))
  check('removeBundle refuses traversal before any recursive delete',
    guard.removeRejected === true, JSON.stringify(guard))
  check('npm is invoked with --legacy-peer-deps',
    guard.legacyPeerDepsPresent === true, JSON.stringify(guard))
  check('a log under the size limit is left alone',
    guard.rotateUnderLimit === true, JSON.stringify(guard))
  check('the panel log is sliced by rename',
    guard.rotateRenamed === true, JSON.stringify(guard))
  check('the dsh log keeps its inode across a slice',
    guard.rotateInodeKept === true, JSON.stringify(guard))
  check('only three slices are kept and the oldest is deleted',
    guard.rotateKeepsThree === true, JSON.stringify(guard))
  check('rotation is a no-op for an empty path or a missing file',
    guard.rotateNoPath === true && guard.rotateMissing === true, JSON.stringify(guard))
  check('the chunk guard defers stat until the threshold is crossed',
    guard.guardSkipsSmallChunks === true && guard.guardRotatesWhenFull === true, JSON.stringify(guard))
  check('--legacy-peer-deps lands before the package spec',
    guard.legacyPeerDepsBeforeSpec === true, JSON.stringify(guard))
  check('the npm argv still starts with the subcommand and ends with the spec',
    guard.npmArgsShapeIntact === true, JSON.stringify(guard))
  check('a link: dependency is rewritten to file:',
    guard.linkRewritten === true, JSON.stringify(guard))
  check('the link: rewrite is idempotent',
    guard.linkNormalizeIdempotent === true, JSON.stringify(guard))
  check('a package with no link: deps is left untouched',
    guard.cleanPackageUntouched === true, JSON.stringify(guard))
  check('the launch-token line survives a huge newline-free burst',
    guard.tokenAfterHugeNoise === true, `token=${guard.tokenAfterHugeNoise}`)
  check('bundle enable/disable records the trimmed package name',
    guard.trimmedWrite === true && guard.bundleRecorded === true, JSON.stringify(guard))
  check('version sorting puts a release above its own prerelease',
    guard.order === '0.2.1,0.2.1-rc.1,0.2.1-alpha.2', `got ${guard.order}`)
  check('the resource sampler answers without forking a subprocess',
    guard.diskTotal > 0 && guard.diskMs < 1000, `total=${guard.diskTotal} in ${guard.diskMs}ms ${guard.fatal ?? ''}`)
  check('config paths fall back to the default home when the active one lacks the file',
    guard.credFallsBackToDefault === true, JSON.stringify(guard))
  check('config paths prefer the active home when it has the file',
    guard.credPrefersActive === true, JSON.stringify(guard))
  check('a file in neither home resolves to the active home',
    guard.proxyConfDefaultsToActive === true, JSON.stringify(guard))
  check('trusted-host writes follow the fallback path',
    guard.trustedWriteFollowsFallback === true, JSON.stringify(guard))
  check('dsh env keeps npm/pnpm writes inside the user home',
    guard.pnpmEnvPrefix === true && guard.pnpmEnvHome === true && guard.pnpmEnvPath === true,
    JSON.stringify({ prefix: guard.pnpmEnvPrefix, pnpmHome: guard.pnpmEnvHome, path: guard.pnpmEnvPath }))
  check('pnpm lookup finds the user-local binary',
    guard.pnpmFoundFake === true, JSON.stringify(guard))
  check('pnpm provisioning fast-path skips npm when pnpm already exists',
    guard.pnpmEnsureFast === true, JSON.stringify(guard))
  check('the launch token survives a panel restart (persisted to disk)',
    guard.tokenPersisted === true, JSON.stringify(guard))
  check('the browser cookie is passed through when the panel holds none',
    guard.cookiePassthrough === true, JSON.stringify(guard))
  check('the panel cookie replaces instead of joining the browser one',
    guard.cookieReplaced === true, JSON.stringify(guard))
  check('the launch URL is captured whole, not just the token',
    guard.launchUrlCaptured === true, JSON.stringify(guard))
  check('the launch URL is persisted alongside the token',
    guard.launchUrlPersisted === true, JSON.stringify(guard))
  check('the launch URL is rewritten into a proxy path under the panel',
    guard.entryRewritten === true, JSON.stringify(guard))
  check('an already-prefixed redirect does not get the prefix twice',
    guard.entryKeepsPrefix === true, JSON.stringify(guard))
  check('a foreign host is left alone',
    guard.entryLeavesForeignHost === true, JSON.stringify(guard))
  check('stopping dsh clears the stale launch URL',
    guard.launchUrlCleared === true, JSON.stringify(guard))
} finally {
  panel.kill('SIGTERM')
  stub.close()
  await new Promise((resolve) => setTimeout(resolve, 300))
  if (!panel.killed) panel.kill('SIGKILL')
  if (process.env.KEEP_SMOKE_SANDBOX) {
    console.log(`sandbox kept at ${sandbox}`)
  } else {
    rmSync(sandbox, { recursive: true, force: true })
  }
}

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length) {
  console.log('panel output tail:')
  console.log(panelOutput.split('\n').slice(-25).join('\n'))
  process.exit(1)
}
