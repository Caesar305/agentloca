import { BrowserWindow, globalShortcut, screen } from 'electron'

/** Not a combination programs use, and reachable with one hand on each side. */
const STOP_KEYS = 'Control+Alt+Escape'
const WIDTH = 470
const HEIGHT = 44

/**
 * On top of everything while an agent has the mouse, so nobody has to wonder
 * why it moves. Windows leaves it out of screen captures, so agents never see
 * it, and as one of our windows they cannot click it either.
 */
export class Banner {
  private readonly stop: () => void
  private win: BrowserWindow | null = null

  constructor(stop: () => void) {
    this.stop = stop
  }

  show(name: string): void {
    this.hide()
    const keys = globalShortcut.register(STOP_KEYS, this.stop)
    const { x, y, width } = screen.getPrimaryDisplay().workArea
    const w = new BrowserWindow({
      x: x + Math.round((width - WIDTH) / 2),
      y: y + 8,
      width: WIDTH,
      height: HEIGHT,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      // Clicking Stop must not take the keyboard from the program in use.
      focusable: false,
      show: false,
      title: 'AgentLoca control',
      backgroundColor: '#161b22',
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false }
    })
    this.win = w
    w.setContentProtection(true)
    w.setAlwaysOnTop(true, 'screen-saver')
    // The page has no script. Its one link is the button.
    w.webContents.on('will-navigate', (e) => {
      e.preventDefault()
      if (e.url.startsWith('loca-stop:')) this.stop()
    })
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    w.once('ready-to-show', () => !w.isDestroyed() && w.showInactive())
    void w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page(name, keys))}`).catch(() => {})
  }

  hide(): void {
    globalShortcut.unregister(STOP_KEYS)
    const w = this.win
    this.win = null
    if (w && !w.isDestroyed()) w.destroy()
  }
}

const escape = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

const page = (name: string, keys: boolean): string => `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>AgentLoca control</title>
<style>
  * { box-sizing: border-box; user-select: none; -webkit-user-drag: none }
  html, body { height: 100%; margin: 0; overflow: hidden }
  body { display: flex; align-items: center; gap: 10px; padding: 0 7px 0 15px; background: #161b22; border: 1px solid #d29922; border-radius: 8px; color: #e6edf3; font: 13px "Segoe UI", sans-serif }
  i { width: 8px; height: 8px; border-radius: 50%; background: #d29922; flex: none }
  b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; flex: 0 1 auto }
  span { white-space: nowrap; flex: none }
  small { margin-left: auto; color: #8b949e; font-size: 11.5px; white-space: nowrap }
  a { flex: none; margin-left: ${keys ? '0' : 'auto'}; padding: 5px 14px; border-radius: 6px; background: #da3633; color: #fff; font-weight: 600; text-decoration: none; cursor: default }
  a:hover { background: #f85149 }
</style>
<i></i><b>${escape(name)}</b><span style="margin-left:-6px">is using your mouse</span>${keys ? '<small>Ctrl Alt Esc</small>' : ''}<a href="loca-stop:now" draggable="false">Stop</a>`
