import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { HELPER } from './helper.ts'

/** Physical pixels, origin at the top left of the main screen. */
export interface Rect {
  x: number
  y: number
  width: number
  height: number
}
export interface ScreenInfo extends Rect {
  primary: boolean
}
export interface WindowInfo extends Rect {
  id: string
  title: string
  /** Program name, e.g. "notepad". */
  app?: string
  front: boolean
  minimized: boolean
}
export interface Shot {
  jpeg: Buffer
  /** The window in front, null when that is AgentLoca itself or nothing. */
  front: { id: string; title: string } | null
}

/** `expect`: the window the agent was looking at. A click that would land in
 *  another program is refused. */
export interface Desktop {
  screens(): Promise<ScreenInfo[]>
  /** Front to back, without AgentLoca's own. */
  windows(): Promise<WindowInfo[]>
  window(id: string): Promise<WindowInfo>
  capture(area: Rect, size: { width: number; height: number }): Promise<Shot>
  move(x: number, y: number, expect: string | null): Promise<void>
  click(x: number, y: number, expect: string | null, button: 'left' | 'right' | 'middle', times: number): Promise<void>
  drag(x: number, y: number, toX: number, toY: number, expect: string | null): Promise<void>
  /** Wheel notches; positive is right and up. */
  scroll(x: number, y: number, expect: string | null, dx: number, dy: number): Promise<void>
  /** Types into the window in front and returns its id. Fails with FocusMoved
   *  if that is not `expect`. */
  type(text: string, expect: string | null): Promise<string>
  keyDown(keys: string[]): Promise<void>
  keyUp(keys: string[]): Promise<void>
  switchTo(id: string): Promise<void>
  dispose(): void
}

export class FocusMoved extends Error {}

const START_MS = 30_000
const ANSWER_MS = 20_000
/** The helper holds some memory, so it goes away when nobody uses it. */
const IDLE_MS = 3 * 60_000

type Answer = Record<string, any>
interface Helper {
  child: ChildProcessWithoutNullStreams
  ready: Promise<void>
  waiting: { resolve: (a: Answer) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }[]
}

export class WindowsDesktop implements Desktop {
  private readonly dir: string
  private readonly own: number
  private helper: Helper | null = null
  private script: Promise<string> | null = null
  private idle: NodeJS.Timeout | null = null
  private closed = false

  /** `own`: the process whose windows are off limits. */
  constructor(dir: string, own: number = process.pid) {
    this.dir = dir
    this.own = own
  }

  screens = async (): Promise<ScreenInfo[]> => (await this.ask({ op: 'screens' })).screens
  windows = async (): Promise<WindowInfo[]> => (await this.ask({ op: 'windows' })).windows
  window = async (id: string): Promise<WindowInfo> => (await this.ask({ op: 'window', id })).window
  async capture(area: Rect, size: { width: number; height: number }): Promise<Shot> {
    const a = await this.ask({ op: 'capture', ...area, toWidth: size.width, toHeight: size.height })
    return { jpeg: Buffer.from(a.jpeg, 'base64'), front: a.front && !a.own ? { id: a.front.id, title: a.front.title } : null }
  }
  async move(x: number, y: number, expect: string | null): Promise<void> {
    await this.ask({ op: 'move', x, y, expect })
  }
  async click(x: number, y: number, expect: string | null, button: string, times: number): Promise<void> {
    await this.ask({ op: 'click', x, y, expect, button, times })
  }
  async drag(x: number, y: number, toX: number, toY: number, expect: string | null): Promise<void> {
    await this.ask({ op: 'drag', x, y, toX, toY, expect })
  }
  async scroll(x: number, y: number, expect: string | null, dx: number, dy: number): Promise<void> {
    await this.ask({ op: 'scroll', x, y, expect, dx, dy })
  }
  type = async (text: string, expect: string | null): Promise<string> => (await this.ask({ op: 'type', text, expect })).front
  async keyDown(keys: string[]): Promise<void> {
    await this.ask({ op: 'keydown', keys })
  }
  async keyUp(keys: string[]): Promise<void> {
    await this.ask({ op: 'keyup', keys })
  }
  async switchTo(id: string): Promise<void> {
    await this.ask({ op: 'switch', id })
  }

  dispose(): void {
    this.closed = true
    this.drop('AgentLoca is closing.')
  }

  // ─── The helper process ──────────────────────────────────────────────────

  private async ask(msg: Record<string, unknown>): Promise<Answer> {
    if (this.closed) throw new Error('AgentLoca is closing.')
    if (this.idle) clearTimeout(this.idle)
    const path = await (this.script ??= this.putScript())
    const h = (this.helper ??= this.start(path))
    await h.ready
    const a = await new Promise<Answer>((resolve, reject) => {
      const timer = setTimeout(() => this.drop('The screen helper stopped answering. Try that again.', h), ANSWER_MS)
      h.waiting.push({ resolve, reject, timer })
      h.child.stdin.write(`${JSON.stringify(msg)}\n`)
    })
    if (this.idle) clearTimeout(this.idle)
    this.idle = setTimeout(() => !h.waiting.length && this.drop('idle', h), IDLE_MS)
    this.idle.unref()
    if (!a.ok) throw a.error === 'FOCUS' ? new FocusMoved() : new Error(a.error)
    return a
  }

  /** Read before write: antivirus holds up every freshly written script. */
  private async putScript(): Promise<string> {
    const path = join(this.dir, 'screen-helper.ps1')
    // Windows PowerShell reads a file without a BOM as ANSI.
    const want = `\uFEFF${HELPER}`
    try {
      if ((await readFile(path, 'utf8').catch(() => '')) !== want) await writeFile(path, want)
    } catch (err) {
      this.script = null
      throw err
    }
    return path
  }

  private start(script: string): Helper {
    const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Own', String(this.own)], { windowsHide: true })
    let up: () => void
    let down: (e: Error) => void
    const h: Helper = {
      child,
      waiting: [],
      ready: new Promise<void>((resolve, reject) => {
        up = resolve
        down = reject
      })
    }
    h.ready.catch(() => {})
    const slow = setTimeout(() => fail('The screen helper did not start.'), START_MS)
    const fail = (why: string): void => {
      clearTimeout(slow)
      down(new Error(why))
      this.drop(why, h)
    }
    let buf = ''
    let started = false
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      buf += d
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        let a: Answer
        try {
          a = JSON.parse(line)
        } catch {
          return fail('The screen helper gave an answer that makes no sense.')
        }
        if (!started) {
          if (!a.ready) return fail(a.error)
          started = true
          clearTimeout(slow)
          up()
          continue
        }
        const w = h.waiting.shift()
        if (w) clearTimeout(w.timer)
        w?.resolve(a)
      }
    })
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr = (stderr + d).slice(-500)))
    child.stdin.on('error', () => {})
    child.on('error', (e) => fail(`Windows PowerShell could not start: ${e.message}`))
    child.on('exit', () => fail(`The screen helper stopped. ${stderr.trim()}`.trim()))
    return h
  }

  private drop(why: string, h = this.helper): void {
    if (!h) return
    if (this.helper === h) this.helper = null
    for (const w of h.waiting.splice(0)) {
      clearTimeout(w.timer)
      w.reject(new Error(why))
    }
    h.child.kill()
  }
}
