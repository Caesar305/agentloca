import { readFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { app, BrowserWindow, dialog, Menu, Notification, protocol, screen } from 'electron'
import { autoUpdater } from 'electron-updater'
import type { AgentView, AppEvent } from '../shared/types.ts'
import { PROVIDER_META } from '../shared/types.ts'
import { Connections } from './connections.ts'
import { Banner } from './control/banner.ts'
import { Control } from './control/control.ts'
import { WindowsDesktop } from './control/desktop.ts'
import { childEnv } from './env.ts'
import type { Attention } from './hub.ts'
import { Hub } from './hub.ts'
import { ATTACHMENT, openWeb, registerIpc } from './ipc.ts'
import { providers } from './providers/index.ts'
import type { WindowState } from './store.ts'
import { Store } from './store.ts'
import { startTeam } from './team.ts'
import type { TeamPort } from './team-contract.ts'
import { Updates } from './updater.ts'

const testDir = process.env.AGENTLOCA_USER_DATA
if (testDir) app.setPath('userData', resolve(testDir))
// Unpackaged, Windows only shows toasts for an id it can tie to an exe.
app.setAppUserModelId(app.isPackaged ? 'com.agentloca.app' : process.execPath)
protocol.registerSchemesAsPrivileged([{ scheme: 'loca', privileges: { standard: true, secure: true, supportFetchAPI: true } }])

let win: BrowserWindow | null = null
let hub: Hub
let store: Store
let connections: Connections
let team: TeamPort | null = null
let control: Control | null = null
let banner: Banner | null = null
/** The person already agreed to stop working agents, do not ask twice. */
let restarting = false
/** Kept until dismissed; a collected Notification loses its click handler. */
const toasts = new Set<Notification>()

function emit(e: AppEvent): void {
  if (win && !win.isDestroyed()) win.webContents.send('loca:event', e)
}

function showWindow(): void {
  if (!win) return
  if (win.webContents.isCrashed()) win.webContents.reload()
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function notify(agent: AgentView, kind: Attention, text: string): void {
  if (!win || win.isDestroyed()) return
  if (!win.isFocused()) win.flashFrame(true)
  if (!store.settings.notify || !Notification.isSupported()) return
  const title = {
    done: `${agent.name} is done`,
    error: `${agent.name} hit a problem`,
    'needs-you': `${agent.name} needs you`
  }[kind]
  const toast = new Notification({ title, body: text.slice(0, 200) || PROVIDER_META[agent.provider].name })
  toasts.add(toast)
  toast.on('click', () => {
    showWindow()
    emit({ type: 'open-agent', id: agent.id })
    toasts.delete(toast)
  })
  toast.on('close', () => toasts.delete(toast))
  toast.on('failed', () => toasts.delete(toast))
  toast.show()
}

/** Last position, unless that monitor is gone. */
function startBounds(saved: WindowState | null): { x?: number; y?: number; width: number; height: number } {
  const size = { width: Math.max(900, saved?.width ?? 1400), height: Math.max(600, saved?.height ?? 900) }
  if (saved?.x === undefined || saved.y === undefined) return size
  const { x, y } = saved
  const onScreen = screen.getAllDisplays().some(({ workArea: a }) => {
    const w = Math.min(x + size.width, a.x + a.width) - Math.max(x, a.x)
    return w > 200 && y >= a.y - 10 && y < a.y + a.height - 100
  })
  return onScreen ? { x, y, ...size } : size
}

/** Ask before stopping agents mid-turn. */
function okToStop(w: BrowserWindow, detail: string, go: string): boolean {
  const n = hub.workingCount()
  if (!n || restarting || testDir) return true
  const choice = dialog.showMessageBoxSync(w, {
    type: 'question',
    message: n === 1 ? 'One agent is still working.' : `${n} agents are still working.`,
    detail,
    buttons: [go, 'Keep working'],
    defaultId: 1,
    cancelId: 1
  })
  return choice === 0
}

function createWindow(): void {
  const saved = store.loadWindow()
  const w = new BrowserWindow({
    ...startBounds(saved),
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: 'AgentLoca',
    backgroundColor: '#0d1117',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0d1117', symbolColor: '#a2aab4', height: 40 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  })
  win = w
  if (saved?.maximized) w.maximize()

  const remember = (): void => {
    if (!w.isDestroyed() && !w.isMinimized()) store.saveWindow({ ...w.getNormalBounds(), maximized: w.isMaximized() })
  }
  w.on('resize', remember)
  w.on('move', remember)
  w.on('ready-to-show', () => w.show())
  w.on('focus', () => {
    w.flashFrame(false)
    hub.setFocused(true)
  })
  w.on('blur', () => hub.setFocused(false))
  w.on('close', (e) => {
    if (!okToStop(w, 'Closing AgentLoca stops them. Their chats are kept and you can pick them back up.', 'Close anyway')) e.preventDefault()
  })
  w.on('closed', () => {
    win = null
    // It would keep the app alive as the last open window.
    banner?.hide()
  })

  const { webContents: wc } = w
  wc.setWindowOpenHandler(({ url }) => {
    openWeb(url)
    return { action: 'deny' }
  })
  wc.on('will-navigate', (e) => {
    // A reload of our own page (dev server) is the only navigation there is.
    if (e.url === wc.getURL()) return
    e.preventDefault()
    openWeb(e.url)
  })
  // Without a menu bar these shortcuts have no other home. Copy and paste keys
  // are Chromium's own and keep working.
  wc.on('before-input-event', (e, k) => {
    if (k.type !== 'keyDown') return
    const ctrl = k.control && !k.alt
    if (!app.isPackaged && (k.key === 'F12' || (ctrl && k.shift && k.key.toLowerCase() === 'i'))) wc.toggleDevTools()
    else if (ctrl && (k.key === '=' || k.key === '+')) wc.setZoomLevel(Math.min(4, wc.getZoomLevel() + 0.5))
    else if (ctrl && (k.key === '-' || k.key === '_')) wc.setZoomLevel(Math.max(-3, wc.getZoomLevel() - 0.5))
    else if (ctrl && k.key === '0') wc.setZoomLevel(0)
    else return
    e.preventDefault()
  })
  wc.on('context-menu', (_e, p) => {
    const items: Electron.MenuItemConstructorOptions[] = p.isEditable
      ? [
          { role: 'cut', enabled: p.editFlags.canCut },
          { role: 'copy', enabled: p.editFlags.canCopy },
          { role: 'paste', enabled: p.editFlags.canPaste },
          { type: 'separator' },
          { role: 'selectAll' }
        ]
      : p.selectionText.trim()
        ? [{ role: 'copy' }]
        : []
    if (items.length) Menu.buildFromTemplate(items).popup({ window: w })
  })

  // The page can die on its own or be ended from outside, which leaves a black
  // window. The agents live in this process, so a reload brings everything back.
  // If it keeps dying, stop: opening AgentLoca again tries once more.
  let deaths: number[] = []
  wc.on('render-process-gone', (_e, { reason }) => {
    if (reason === 'clean-exit') return
    const now = Date.now()
    deaths = [...deaths.filter((t) => now - t < 60_000), now]
    if (deaths.length > 3) return
    setTimeout(() => {
      if (!w.isDestroyed() && wc.isCrashed()) wc.reload()
    }, 250)
  })

  const dev = process.env.ELECTRON_RENDERER_URL
  if (!app.isPackaged && dev) void w.loadURL(dev)
  else void w.loadFile(join(__dirname, '../renderer/index.html'))
}

/** loca://attachment/<file>: pasted images, and nothing else on the disk. */
function serveAttachments(): void {
  const types: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }
  protocol.handle('loca', async (req) => {
    const url = new URL(req.url)
    const file = url.pathname.slice(1)
    if (url.host !== 'attachment' || !ATTACHMENT.test(file)) return new Response(null, { status: 404 })
    try {
      const data = await readFile(join(store.attachmentsDir, file))
      return new Response(new Uint8Array(data), { headers: { 'content-type': types[extname(file)], 'x-content-type-options': 'nosniff' } })
    } catch {
      return new Response(null, { status: 404 })
    }
  })
}

let closed = false
function shutDown(): void {
  if (closed || !hub) return
  closed = true
  connections.dispose()
  banner?.hide()
  control?.dispose()
  hub.dispose()
  team?.close()
  store.flush()
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', showWindow)
  app.on('window-all-closed', () => app.quit())
  app.on('will-quit', shutDown)

  void app.whenReady().then(async () => {
    Menu.setApplicationMenu(null)
    store = new Store(app.getPath('userData'))
    const env = (): NodeJS.ProcessEnv => childEnv(process.env, store.settings.subscriptionOnly, providers)
    connections = new Connections({ store, providers, env, emit: (provider) => emit({ type: 'provider', provider }) })
    hub = new Hub({
      store,
      providers,
      env,
      emit,
      notify,
      provider: (id) => connections.get(id),
      recheck: (id) => connections.check(id),
      usage: (id, windows) => connections.setUsage(id, windows)
    })
    const stopControl = (): void => void control?.stopAll().catch((err) => console.error('could not stop computer control', err))
    const bar = (banner = new Banner(stopControl))
    control = new Control(hub, new WindowsDesktop(app.getPath('userData')), {
      changed: (who) => (who ? bar.show(who.name) : bar.hide())
    })
    hub.attachControl(control)
    try {
      team = await startTeam(hub, join(app.getPath('userData'), 'channel'), control)
      hub.attachTeam(team)
    } catch (err) {
      // Everyone still works alone, which beats not starting at all.
      store.problems.push(`Agents cannot message each other this time: ${(err as Error).message}`)
    }
    serveAttachments()
    const updates = new Updates({
      // A test run must never replace the installed app.
      backend: app.isPackaged && !testDir ? autoUpdater : null,
      emit: (update) => emit({ type: 'update', update }),
      mayRestart: () => {
        if (!win || !okToStop(win, 'Restarting to update stops them. Their chats are kept and you can pick them back up.', 'Restart anyway')) return false
        // The installer starts before this app is gone, so save now.
        store.flush()
        return (restarting = true)
      }
    })
    registerIpc({ win: () => win, hub, connections, store, updates })
    createWindow()
    // Windows is logging off: no quit events after this.
    win?.on('session-end', shutDown)
    if (store.problems.length)
      void dialog.showMessageBox({ type: 'warning', message: 'AgentLoca started with a problem.', detail: store.problems.join('\n\n') })
    void connections.refresh()
    updates.start()
  })
}
