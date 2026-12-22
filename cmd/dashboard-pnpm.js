/**
 * pnpm provisioning for the supervised dsh process.
 *
 * dsh's plugin market (dshmarket) installs plugins with pnpm. When pnpm is
 * missing it tries `corepack enable pnpm` and then `npm install -g pnpm`, but
 * on fnOS Node is a root-owned dependency app: the panel runs as an ordinary
 * account, so both commands fail with EACCES/EPERM and the market shows the
 * misleading "no permission to write the Node install dir" hint.
 *
 * Fix: keep every global npm/pnpm write inside the DSH user's own home
 * (`<home>/.local`), and prepare pnpm there once at panel boot. The market
 * already searches `~/.local/bin` (and PNPM_HOME), so even a dsh process that
 * was already running during an fnOS upgrade finds the new binary on its next
 * install attempt without any manual setup.
 */

import { existsSync, mkdirSync, statSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import {
  activeDshHome,
  bestNodeBin,
  npmBin,
  npmEnv as npmEnvShared,
  runWithTimeout,
} from './dashboard-utils.js'
import { loadConfig } from './dashboard-config.js'

function pnpmName() {
  return process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
}

/** Writable npm prefix for the DSH account (never a root-owned Node tree). */
export function pnpmPrefix(home = activeDshHome()) {
  return join(home, '.local')
}

export function pnpmBinDir(home = activeDshHome()) {
  return join(pnpmPrefix(home), 'bin')
}

export function pnpmExecutable(home = activeDshHome()) {
  return join(pnpmBinDir(home), pnpmName())
}

/**
 * Apply the writable npm/pnpm environment to a child environment.
 *
 * `npm_config_prefix` makes the market's own `npm install -g pnpm` land in
 * `~/.local/bin/pnpm` instead of the root-owned Node directory; PNPM_HOME and
 * PATH make that binary visible to dsh and every child it spawns.
 */
export function applyPnpmEnv(env, home = activeDshHome()) {
  const prefix = pnpmPrefix(home)
  const bin = pnpmBinDir(home)
  const basePath = env?.PATH ?? process.env.PATH ?? ''
  return {
    ...env,
    npm_config_prefix: prefix,
    PNPM_HOME: bin,
    PATH: basePath ? `${bin}${delimiter}${basePath}` : bin,
  }
}

/** Directories where the dsh plugin market looks for pnpm, plus the panel's PATH. */
function pnpmCandidateDirs(home, env = process.env) {
  const dirs = []
  if (env.PNPM_HOME) dirs.push(env.PNPM_HOME)
  dirs.push(
    pnpmBinDir(home),
    join(home, '.local', 'share', 'pnpm'),
    join(home, 'Library', 'pnpm'),
  )
  if (process.platform !== 'win32') dirs.push('/usr/local/bin', '/opt/homebrew/bin')
  try { dirs.push(dirname(bestNodeBin())) } catch { /* discovery is best-effort */ }
  try { dirs.push(dirname(process.execPath)) } catch { /* ignore */ }
  for (const part of String(env.PATH ?? '').split(delimiter)) {
    if (part) dirs.push(part)
  }
  return [...new Set(dirs)]
}

/** Locate an existing pnpm binary without running it. */
export function findPnpm(home = activeDshHome(), env = process.env) {
  for (const dir of pnpmCandidateDirs(home, env)) {
    const candidate = join(dir, pnpmName())
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
    } catch { /* keep looking */ }
  }
  return null
}

let inflight = null

/**
 * Ensure pnpm exists in a user-writable location.
 *
 * Fast path: an existing pnpm on the panel's search path is returned as-is.
 * Slow path: `npm install -g pnpm --prefix <home>/.local`, once (single-flight),
 * with the panel's configured registry and proxy. Never throws.
 */
export async function ensurePnpm({ home = activeDshHome(), skip = process.env.DSH_SKIP_PNPM_PROVISION === '1' } = {}) {
  if (skip) return { ok: true, skipped: true, path: findPnpm(home) || pnpmExecutable(home) }
  const existing = findPnpm(home)
  if (existing) return { ok: true, already: true, path: existing }
  if (inflight) return inflight

  inflight = (async () => {
    const prefix = pnpmPrefix(home)
    const bin = pnpmBinDir(home)
    const executable = pnpmExecutable(home)
    try {
      mkdirSync(bin, { recursive: true })
    } catch (error) {
      return { ok: false, error: 'mkdir-failed', detail: error?.message ?? String(error), path: executable }
    }

    const baseEnv = await npmEnvShared(loadConfig().install?.proxy)
    const env = applyPnpmEnv({ ...baseEnv, HOME: home, DSH_HOME: home }, home)
    const registry = (loadConfig().install?.npmRegistry || 'https://registry.npmjs.org').replace(/\/+$/, '')
    const npmArgs = [
      'install', '-g', 'pnpm',
      '--prefix', prefix,
      '--registry', registry,
      '--no-audit', '--no-fund',
      '--progress', 'false',
      '--loglevel', 'error',
    ]
    const install = await runWithTimeout(npmBin(), npmArgs, 3 * 60 * 1000, { env, cwd: home })
    if (install.code !== 0) {
      const detail = `${install.stderr ?? ''}\n${install.stdout ?? ''}`.trim().split('\n').slice(-4).join('\n')
      return { ok: false, error: `npm-exit-${install.code}`, detail, path: executable }
    }
    if (!existsSync(executable)) {
      return {
        ok: false,
        error: 'pnpm-missing-after-install',
        detail: `npm finished but ${executable} was not created`,
        path: executable,
      }
    }
    const probe = await runWithTimeout(executable, ['--version'], 15000, { env, cwd: home })
    if (probe.code !== 0) {
      return {
        ok: false,
        error: 'pnpm-probe-failed',
        detail: `${probe.stderr ?? ''}\n${probe.stdout ?? ''}`.trim().slice(-300),
        path: executable,
      }
    }
    return {
      ok: true,
      provisioned: true,
      path: executable,
      version: String(probe.stdout ?? '').trim().split('\n')[0] ?? '',
    }
  })()
    .catch((error) => ({ ok: false, error: 'unexpected', detail: error?.message ?? String(error) }))
    .finally(() => { inflight = null })

  return inflight
}
