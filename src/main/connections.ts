import { spawn } from 'node:child_process'
import { join } from 'node:path'
import type { ProviderId, ProviderState, UsageWindow } from '../shared/types.ts'
import { PROVIDER_IDS, PROVIDER_META } from '../shared/types.ts'
import type { ProviderModule } from './providers/adapter.ts'
import type { Store } from './store.ts'

const POLL_MS = 3000
const POLL_FOR_MS = 5 * 60_000

export interface ConnectionDeps {
  store: Store
  providers: Record<ProviderId, ProviderModule>
  env(): NodeJS.ProcessEnv
  emit(p: ProviderState): void
}

/**
 * Which CLIs are here, who is signed in, and how much plan is left. All of it
 * comes from asking the CLIs; this app never opens their credential files.
 * The last answer is kept on disk so the next launch paints immediately.
 */
export class Connections {
  private readonly d: ConnectionDeps
  private readonly states: Record<ProviderId, ProviderState>
  private readonly inflight = new Map<ProviderId, Promise<ProviderState>>()
  private readonly polls = new Map<ProviderId, symbol>()

  constructor(deps: ConnectionDeps) {
    this.d = deps
    const saved = deps.store.loadProviders()
    this.states = Object.fromEntries(
      PROVIDER_IDS.map((id) => [id, { ...blank(id), ...saved.find((p) => p?.id === id) }])
    ) as Record<ProviderId, ProviderState>
  }

  list(): ProviderState[] {
    return PROVIDER_IDS.map((id) => this.states[id])
  }
  get(id: ProviderId): ProviderState {
    return this.states[id]
  }

  async refresh(id?: ProviderId): Promise<void> {
    await Promise.all((id ? [id] : PROVIDER_IDS).map((p) => this.check(p)))
  }

  /** One look at one CLI. Concurrent callers share it. */
  check(id: ProviderId): Promise<ProviderState> {
    const running = this.inflight.get(id)
    if (running) return running
    const p = this.look(id).finally(() => this.inflight.delete(id))
    this.inflight.set(id, p)
    return p
  }

  setUsage(id: ProviderId, usage: UsageWindow[]): void {
    if (usage.length) this.set(id, { usage, usageAt: Date.now() })
  }

  /** Vendor's own installer in a terminal the person can watch. */
  install(id: ProviderId): void {
    openTerminal(`Install ${PROVIDER_META[id].name}`, this.d.providers[id].installCommand, this.d.env())
    void this.poll(id)
  }

  /** Vendor's own login. The sign-in happens between them and the person. */
  connect(id: ProviderId): void {
    const mod = this.d.providers[id]
    const env = this.d.env()
    const binary = mod.find(env)
    if (!binary) return this.install(id)
    const command = ['&', psQuote(binary), ...mod.loginArgs.map(psQuote)].join(' ')
    openTerminal(`Connect ${PROVIDER_META[id].name}`, command, env)
    void this.poll(id)
  }

  dispose(): void {
    this.polls.clear()
  }

  private async look(id: ProviderId): Promise<ProviderState> {
    const mod = this.d.providers[id]
    const before = this.states[id]
    try {
      const env = this.d.env()
      const binary = mod.find(env)
      if (!binary) return this.set(id, { ...blank(id), auth: 'out', usage: [], models: before.models })
      const r = await mod.probe(binary, env)
      // A probe that broke (offline, timeout) says nothing about the login, so
      // do not sign someone out over it.
      const unsure = !!r.error && !r.signedIn && before.auth === 'in'
      return this.set(id, {
        installed: true,
        binary,
        version: r.version ?? before.version,
        auth: r.signedIn || unsure ? 'in' : 'out',
        plan: r.plan ?? (r.signedIn || unsure ? before.plan : null),
        models: r.models.length ? r.models : before.models,
        ...(r.usage.length ? { usage: r.usage, usageAt: Date.now() } : r.signedIn || unsure ? {} : { usage: [], usageAt: null }),
        error: r.error
      })
    } catch (err) {
      return this.set(id, { auth: before.auth === 'checking' ? 'out' : before.auth, error: (err as Error).message })
    }
  }

  /** Watch for the terminal having done its job. A newer poll replaces an older one. */
  private async poll(id: ProviderId): Promise<void> {
    const me = Symbol(id)
    this.polls.set(id, me)
    const start = this.states[id]
    const until = Date.now() + POLL_FOR_MS
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, POLL_MS).unref())
      if (this.polls.get(id) !== me) return
      const now = await this.check(id)
      if (now.installed !== start.installed || now.auth !== start.auth) break
    }
    if (this.polls.get(id) === me) this.polls.delete(id)
  }

  private set(id: ProviderId, patch: Partial<ProviderState>): ProviderState {
    this.states[id] = { ...this.states[id], ...patch, id }
    this.d.store.saveProviders(this.list())
    this.d.emit(this.states[id])
    return this.states[id]
  }
}

const blank = (id: ProviderId): ProviderState => ({
  id,
  installed: false,
  binary: null,
  version: null,
  auth: 'checking',
  plan: null,
  models: [],
  usage: [],
  usageAt: null,
  error: null
})

const psQuote = (s: string): string => `'${s.replaceAll("'", "''")}'`

/**
 * A real console window. `start` gives it its own console; spawning PowerShell
 * directly would hand it our (empty) stdin and it would close at once. The
 * command goes in base64, so no quoting rules apply to it.
 */
export function openTerminal(title: string, command: string, baseEnv: NodeJS.ProcessEnv): void {
  const env = { ...baseEnv }
  // Set by PowerShell 7 when it launched us; Windows PowerShell then loads
  // the wrong modules and installers fail on Get-FileHash.
  for (const k of Object.keys(env)) if (k.toUpperCase() === 'PSMODULEPATH') delete env[k]
  const script = [
    `$Host.UI.RawUI.WindowTitle = ${psQuote(`AgentLoca: ${title}`)}`,
    command,
    "Write-Host ''",
    "Write-Host 'All done here? Close this window and go back to AgentLoca.' -ForegroundColor Cyan"
  ].join('\n')
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  spawn(
    'cmd.exe',
    ['/d', '/s', '/c', `"start "AgentLoca" "${powershell}" -NoLogo -NoProfile -NoExit -ExecutionPolicy Bypass -EncodedCommand ${encoded}"`],
    { env, windowsVerbatimArguments: true, windowsHide: true, detached: true, stdio: 'ignore' }
  )
    .on('error', (err) => console.error('could not open a terminal', err))
    .unref()
}
