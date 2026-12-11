// Antigravity CLI (`agy`) usage. Verified live against `agy usage --json` and
// `agy login --status`.
//
// Unlike Claude and Codex, `agy` has no config-dir environment variable: it
// keeps one unified sign-in across the CLI, Desktop App and IDE extensions,
// and exposes official read-only commands for identity and quota. Portal never
// reads or moves its credentials; it only asks the CLI who is signed in and
// what quota is left.

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { HOME } from '../paths.js'
import { run, which } from '../platform.js'

export const urls = {}

const STATUS_TIMEOUT_MS = 4000

function parseEmail(text) {
  return String(text ?? '').match(/[\w.+-]+@[\w-]+\.[\w.-]+/)?.[0]?.toLowerCase() ?? null
}

// Active `agy` sign-in on this machine, or null when `agy` is absent or signed
// out. Guarded on ~/.gemini during discovery so machines (and tests) without
// agy pay nothing.
export function statusSync({ requireDir = true } = {}) {
  if ((requireDir && !existsSync(join(HOME, '.gemini'))) || !which('agy')) return null
  const r = spawnSync('agy', ['login', '--status'], { encoding: 'utf8', timeout: STATUS_TIMEOUT_MS })
  if (r.status !== 0) return null
  const email = parseEmail(r.stdout)
  return email ? { email } : null
}

// `agy usage --json` returns separate quota groups: Gemini Models (primary)
// and third-party models (Claude and GPT, tagged `3p` so they ride along as
// `weekly:3p` / `5h:3p` caps in the planner and UI).
function groupTag(group) {
  const name = String(group?.name ?? '')
  const ids = (group?.buckets ?? []).map(b => String(b?.id ?? ''))
  if (ids.some(id => /^gemini[-_]/i.test(id)) || /\bgemini\b/i.test(name)) return null
  if (ids.some(id => /^3p[-_]/i.test(id)) || /\b(claude|gpt)\b/i.test(name)) return '3p'
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'other'
}

export function normalize(body) {
  const groups = body?.command?.data?.groups ?? body?.groups ?? []
  const windows = []
  for (const g of groups) {
    const tag = groupTag(g)
    for (const b of g.buckets ?? []) {
      const id = String(b?.id ?? '')
      const base = b?.window === '5h' || b?.window === 'weekly' ? b.window
        : id.includes('5h') ? '5h'
        : id.includes('weekly') ? 'weekly'
        : b?.window ?? id
      if (!base) continue
      const kind = tag ? `${base}:${tag}` : base
      const rem = Number(b?.remaining_fraction)
      if (!Number.isFinite(rem)) continue
      const clamped = Math.max(0, Math.min(1, rem))
      const usedPercent = Math.max(0, Math.min(100, (1 - clamped) * 100))
      const resetAt = b?.reset_time ? Date.parse(b.reset_time) || null : null
      if (usedPercent === 0 && !resetAt) windows.push({ kind, usedPercent: 0, resetAt: null, startsOnUse: true })
      else windows.push({ kind, usedPercent, resetAt })
    }
  }
  return windows
}

const signedOut = (error = 'not signed in') => ({ ok: false, inactive: true, error, expiredCreds: [] })

export async function fetchUsage(account, { signal } = {}) {
  if (!which('agy')) return signedOut('agy not installed')

  // Identity first: `agy` holds one active login at a time, so never report
  // the active account's quota under a previously remembered account's name.
  let email = null
  try {
    const r = await run('agy', ['login', '--status'], { encoding: 'utf8', signal })
    email = parseEmail(r.stdout)
  } catch (err) {
    if (err.name === 'AbortError' || err.name === 'TimeoutError' || err.code === 'ABORT_ERR') return { ok: false, error: 'timed out' }
    return signedOut()
  }
  if (!email || email !== account.email) return signedOut()

  let stdout
  try {
    ;({ stdout } = await run('agy', ['usage', '--json'], { encoding: 'utf8', signal }))
  } catch (err) {
    if (err.name === 'AbortError' || err.name === 'TimeoutError' || err.code === 'ABORT_ERR') return { ok: false, error: 'timed out' }
    return { ok: false, error: `agy: ${err.message}` }
  }

  const start = stdout.indexOf('{')
  if (start < 0) return { ok: false, error: 'agy usage: invalid output' }
  let body
  try { body = JSON.parse(stdout.slice(start)) } catch (err) { return { ok: false, error: `agy usage: ${err.message}` } }
  if (body.status && body.status !== 'SUCCESS') return { ok: false, error: `agy usage: ${body.status}` }

  const windows = normalize(body)
  if (windows.length === 0) return { ok: false, error: 'agy usage: no quota windows' }
  return { ok: true, email, plan: account.plan, windows, source: 'default' }
}
