// Signing a Claude or Codex account in through its official CLI, into a
// config dir of its own. This is the method both vendors document for several
// accounts at once (CLAUDE_CONFIG_DIR, CODEX_HOME): each dir keeps its own
// login, the CLI renews it, and portal only reads it.
//
// The dir's path never changes once used -- Claude names the Keychain entry
// after its exact text -- so it gets a random name, not the address.

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { save } from './config.js'
import { claudeIn, codexIn } from './discover.js'
import { HOMES } from './paths.js'
import { which } from './platform.js'
import { statusSync as agyStatus } from './providers/agy.js'
import { prepare, runPrepared, shellish } from './recipes.js'

const INSTALL = {
  claude: 'curl -fsSL https://claude.ai/install.sh | bash',
  codex: 'npm install -g @openai/codex   (or: brew install codex)',
  agy: 'https://antigravity.google/download',
}

const whoIsIn = (provider, home) => (
  provider === 'claude' ? claudeIn(home)
  : provider === 'codex' ? codexIn(home)
  : agyStatus({ requireDir: false })
)?.email ?? null

// The portal home already holding this person's login, if there is one.
const homeFor = (cfg, provider, email) =>
  cfg.accounts.find(a => a.provider === provider && a.email === email && a.home && existsSync(a.home))?.home ?? null

export async function signIn(cfg, provider, { email, profile, dryRun = false, log = console.log }) {
  if (!which(provider)) {
    throw new Error(`${provider} is not installed. Install it, then run this again:\n  ${INSTALL[provider]}`)
  }
  const isolated = provider === 'claude' || provider === 'codex'
  const home = isolated
    ? (email && homeFor(cfg, provider, email)) ?? join(HOMES, `${provider}-${randomBytes(4).toString('hex')}`)
    : null
  const recipe = provider === 'claude'
    ? { run: ['claude', 'auth', 'login', '--claudeai', ...(email ? ['--email', email] : [])], browser: 'focus' }
    : provider === 'codex'
      ? { run: ['codex', 'login'], browser: 'focus' }
      : { run: ['agy', 'login'], browser: 'focus' }
  const env = provider === 'claude' ? { CLAUDE_CONFIG_DIR: home } : provider === 'codex' ? { CODEX_HOME: home } : {}
  const prepared = prepare(recipe, { email, profile, env })

  const envText = Object.entries(env).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ')
  if (dryRun) {
    log(`would ${profile ? `bring up Chrome "${profile.label}", then ` : ''}run: ${envText ? `${envText} ` : ''}${shellish(prepared.argv)}`)
    return null
  }
  if (home) mkdirSync(home, { recursive: true })
  if (profile) log(`signing in through Chrome "${profile.label}"${email ? ` as ${email}` : ''} …`)
  const r = await runPrepared(prepared, profile)
  if (r.error) throw new Error(`could not run ${provider}: ${r.error}`)

  const who = whoIsIn(provider, home)
  if (!who) throw new Error(`${provider} did not finish signing in (exit ${r.code}); nothing was saved`)

  // Whoever is signed in there is who the account is, even if it is not the
  // address that was asked for.
  cfg.accounts = cfg.accounts.filter(a => (!home || a.home !== home) && !(a.provider === provider && a.email === who))
  cfg.accounts.push(home ? { provider, email: who, home } : { provider, email: who })
  // By profile name, not directory: "Profile 6" means nothing on another machine.
  if (profile && profile.email !== who) cfg.chrome[who] = profile.label
  save(cfg)
  return { provider, email: who, asked: email, mismatch: !!email && email !== who }
}
