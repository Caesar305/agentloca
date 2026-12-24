import type { UpdateState } from '../shared/types.ts'

/** The part of electron-updater's autoUpdater used here. */
export interface UpdateBackend {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  on(event: string, cb: (arg: any) => void): unknown
  checkForUpdates(): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
}

const FIRST_CHECK = 10_000
const EVERY = 4 * 3600_000

/**
 * Keeps the app current. A new version downloads in the background and goes in
 * when the app closes, or right away when the person asks for a restart. It
 * never restarts by itself: that would stop every agent.
 */
export class Updates {
  state: UpdateState
  private readonly d: {
    /** null = this copy cannot update itself (running from source, tests). */
    backend: UpdateBackend | null
    emit: (state: UpdateState) => void
    /** Last stop before a restart: ask about working agents, save everything. */
    mayRestart: () => boolean
  }
  private readonly timers: NodeJS.Timeout[] = []

  constructor(deps: Updates['d']) {
    this.d = deps
    this.state = { status: deps.backend ? 'current' : 'off', version: null }
    const b = deps.backend
    if (!b) return
    b.autoDownload = true
    b.autoInstallOnAppQuit = true
    b.on('update-available', (i: { version: string }) => this.set('downloading', i.version))
    b.on('update-not-available', () => this.set('current'))
    b.on('update-downloaded', (i: { version: string }) => this.set('ready', i.version))
    // Being offline lands here too. The next check tries again.
    b.on('error', (err: Error) => {
      console.error('update failed', err)
      if (this.state.status !== 'ready') this.set('error')
    })
  }

  start(): void {
    if (!this.d.backend) return
    this.timers.push(setTimeout(() => void this.check(), FIRST_CHECK), setInterval(() => void this.check(), EVERY))
    for (const t of this.timers) t.unref()
  }

  async check(): Promise<void> {
    const { backend } = this.d
    if (!backend || ['checking', 'downloading', 'ready'].includes(this.state.status)) return
    this.set('checking')
    try {
      await backend.checkForUpdates()
    } catch {
      this.set('error') // already logged by the error event
    }
  }

  restart(): void {
    if (this.state.status !== 'ready' || !this.d.mayRestart()) return
    this.d.backend?.quitAndInstall(true, true)
  }

  private set(status: UpdateState['status'], version: string | null = null): void {
    this.state = { status, version }
    this.d.emit(this.state)
  }
}
