import { homedir } from 'node:os'
import { isAbsolute, relative, resolve } from 'node:path'
import type { Item, ToolItem, ToolKind } from '../../shared/types.ts'
import type { AdapterHost } from './adapter.ts'
import { CHANNEL_NAME } from './adapter.ts'

// ─── Text ──────────────────────────────────────────────────────────────────

const HEAD = 12_000
const TAIL = 8_000

/** Tool output can be megabytes. Keep the start (what ran) and the end (how it
 *  went). */
export function cap(text: string, head = HEAD, tail = TAIL): string {
  if (text.length <= head + tail) return text
  return `${text.slice(0, head)}\n\n… ${text.length - head - tail} characters hidden …\n\n${text.slice(-tail)}`
}

export function oneLine(text: string, max = 90): string {
  const line = (text.trim().split(/\r?\n/)[0] ?? '').replace(/\s+/g, ' ').trim()
  const more = line.length > max || /\r?\n/.test(text.trim())
  return more ? `${line.slice(0, max).trimEnd()}…` : line
}

export const pretty = (v: unknown): string => (typeof v === 'string' ? v : (JSON.stringify(v, null, 2) ?? ''))

/** Relative to the agent's folder when inside it, else ~-shortened. */
export function showPath(cwd: string, p: unknown): string {
  if (typeof p !== 'string' || !p) return 'file'
  const abs = isAbsolute(p) ? p : resolve(cwd, p)
  const rel = relative(cwd, abs)
  if (!rel) return '.'
  if (!rel.startsWith('..') && !isAbsolute(rel)) return rel.replaceAll('\\', '/')
  const home = homedir()
  const fromHome = relative(home, abs)
  if (fromHome && !fromHome.startsWith('..') && !isAbsolute(fromHome)) return `~/${fromHome.replaceAll('\\', '/')}`
  return abs
}

const DOING: Record<string, string> = {
  Run: 'Running',
  Edit: 'Editing',
  Create: 'Creating',
  Write: 'Writing',
  Delete: 'Deleting',
  Read: 'Reading',
  List: 'Listing',
  Find: 'Finding',
  Search: 'Searching',
  Fetch: 'Fetching',
  Update: 'Updating',
  Use: 'Using',
  Ask: 'Asking',
  Look: 'Looking',
  Stop: 'Stopping',
  Bring: 'Bringing',
  Message: 'Messaging',
  Check: 'Checking',
  Click: 'Clicking',
  Go: 'Going',
  Hold: 'Holding',
  Move: 'Moving',
  Drag: 'Dragging',
  Press: 'Pressing',
  Scroll: 'Scrolling',
  Type: 'Typing',
  Zoom: 'Zooming'
}
/** "Run npm test" -> "Running npm test". */
export const doing = (title: string): string => title.replace(/^\w+/, (w) => DOING[w] ?? w)

// ─── MCP tools ─────────────────────────────────────────────────────────────

export interface Card {
  tool: ToolKind
  title: string
  input?: string
  diff?: string
}

const names = (v: unknown): string => [v].flat().filter(Boolean).join(', ')

/** The app's own team tools read as what they do, not as tool names. */
export function mcpCard(server: string, tool: string, args: Record<string, unknown>): Card {
  const words = tool.replace(/_/g, ' ')
  const input = Object.keys(args).length ? pretty(args) : undefined
  if (server !== CHANNEL_NAME) return { tool: 'mcp', title: `${server.replace(/_/g, ' ')}: ${words}`, input }
  const who = names(args.agent ?? args.to ?? args.name ?? args.id) || 'an agent'
  const said = args.message ?? args.text ?? args.task ?? args.prompt
  const body = typeof said === 'string' && said ? said : input
  switch (tool) {
    case 'spawn_agent':
      return { tool: 'agent', title: `Bring in ${names(args.name) || 'an agent'}`, input: body }
    case 'send_message':
      return { tool: 'agent', title: `Message ${who}`, input: body }
    case 'list_agents':
      return { tool: 'agent', title: 'Check on the team' }
    case 'read_chat':
      return { tool: 'agent', title: `Read ${who}'s chat` }
    case 'stop_agent':
      return { tool: 'agent', title: `Stop ${who}` }
    case 'list_windows':
      return { tool: 'screen', title: 'Look for open windows' }
    case 'switch_window':
      return { tool: 'screen', title: 'Go to a window' }
    case 'screenshot':
      return { tool: 'screen', title: args.zoom ? 'Zoom in on the screen' : args.window ? 'Look at a window' : 'Look at the screen' }
    case 'mouse': {
      const verb = { double_click: 'Double-click', right_click: 'Right-click', middle_click: 'Middle-click', move: 'Move the mouse', drag: 'Drag with the mouse' }[String(args.action)] ?? 'Click'
      return { tool: 'screen', title: verb, input }
    }
    case 'scroll':
      return { tool: 'screen', title: `Scroll ${names(args.direction)}`.trim(), input }
    case 'type_text':
      return { tool: 'screen', title: `Type ${oneLine(String(args.text ?? ''), 60)}`, input: typeof args.text === 'string' ? args.text : input }
    case 'press_keys':
      return { tool: 'screen', title: `${args.hold_ms ? 'Hold' : 'Press'} ${names(args.keys)}`, input }
  }
  return { tool: 'agent', title: words.charAt(0).toUpperCase() + words.slice(1), input: body }
}

// ─── Diffs ─────────────────────────────────────────────────────────────────

const splitLines = (s: string): string[] => {
  const lines = s.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

type Op = { t: ' ' | '-' | '+'; line: string }

function diffOps(a: string[], b: string[]): Op[] {
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let end = 0
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  const x = a.slice(start, a.length - end)
  const y = b.slice(start, b.length - end)
  const mid: Op[] = []
  if (x.length * y.length > 2_000_000) {
    // Too big for the table: a whole-block replacement is still a true diff.
    for (const line of x) mid.push({ t: '-', line })
    for (const line of y) mid.push({ t: '+', line })
  } else {
    const w = y.length + 1
    const lcs = new Uint32Array((x.length + 1) * w)
    for (let i = x.length - 1; i >= 0; i--)
      for (let j = y.length - 1; j >= 0; j--)
        lcs[i * w + j] =
          x[i] === y[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1])
    let i = 0
    let j = 0
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        mid.push({ t: ' ', line: x[i++] })
        j++
      } else if (i < x.length && (j >= y.length || lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) {
        mid.push({ t: '-', line: x[i++] })
      } else mid.push({ t: '+', line: y[j++] })
    }
  }
  return [
    ...a.slice(0, start).map((line): Op => ({ t: ' ', line })),
    ...mid,
    ...a.slice(a.length - end).map((line): Op => ({ t: ' ', line }))
  ]
}

const header = (path: string, isNew: boolean, isGone: boolean): string =>
  `--- ${isNew ? '/dev/null' : `a/${path}`}\n+++ ${isGone ? '/dev/null' : `b/${path}`}\n`

/** Unified diff with 3 lines of context. `before` null = new file, `after`
 *  null = deleted. Empty string when nothing changed. */
export function unifiedDiff(path: string, before: string | null, after: string | null): string {
  const ops = diffOps(splitLines(before ?? ''), splitLines(after ?? ''))
  const keep = new Uint8Array(ops.length)
  ops.forEach((op, i) => {
    if (op.t !== ' ') keep.fill(1, Math.max(0, i - 3), Math.min(ops.length, i + 4))
  })
  let out = ''
  let oldNo = 1
  let newNo = 1
  let i = 0
  while (i < ops.length) {
    if (!keep[i]) {
      oldNo++
      newNo++
      i++
      continue
    }
    const from = i
    let oldN = 0
    let newN = 0
    while (i < ops.length && keep[i]) {
      if (ops[i].t !== '+') oldN++
      if (ops[i].t !== '-') newN++
      i++
    }
    out += `@@ -${oldN ? oldNo : oldNo - 1},${oldN} +${newN ? newNo : newNo - 1},${newN} @@\n`
    for (const op of ops.slice(from, i)) out += `${op.t}${op.line}\n`
    oldNo += oldN
    newNo += newN
  }
  return out ? cap(header(path, before === null, after === null) + out, 30_000, 10_000) : ''
}

/** Puts file headers on hunks a CLI already computed. */
export const withHeader = (path: string, hunks: string): string =>
  hunks.startsWith('--- ') ? cap(hunks, 30_000, 10_000) : cap(header(path, false, false) + hunks, 30_000, 10_000)

// ─── Tool items ────────────────────────────────────────────────────────────

/**
 * Tracks the tool cards of one agent so every adapter gets the same behaviour:
 * stable ids, durations that exclude waiting for approval, capped live output,
 * and nothing left spinning when a turn ends or the process dies.
 */
export class ToolCards {
  private readonly open = new Map<string, { item: ToolItem; since: number; streamed: number }>()
  private readonly host: Pick<AdapterHost, 'item' | 'delta' | 'activity'>

  constructor(host: Pick<AdapterHost, 'item' | 'delta' | 'activity'>) {
    this.host = host
  }

  start(id: string, t: Card): void {
    const now = Date.now()
    const item: ToolItem = { id, ts: now, kind: 'tool', status: 'running', ...t }
    this.open.set(id, { item, since: now, streamed: 0 })
    this.host.item(item)
    this.host.activity(doing(t.title))
  }

  get(id: string): ToolItem | undefined {
    return this.open.get(id)?.item
  }

  /** Approval granted: the clock starts now, not when the agent asked. */
  restartClock(id: string): void {
    const c = this.open.get(id)
    if (c) c.since = Date.now()
  }

  output(id: string, text: string): void {
    const c = this.open.get(id)
    if (!c || !text || c.streamed > HEAD + TAIL) return
    c.streamed += text.length
    this.host.delta(id, text)
  }

  finish(id: string, end: Partial<Omit<ToolItem, 'id' | 'kind' | 'ts'>> & { status: ToolItem['status'] }): void {
    const c = this.open.get(id)
    if (!c) return
    this.open.delete(id)
    const item: ToolItem = { ...c.item, durationMs: Date.now() - c.since, ...end }
    if (item.output !== undefined) item.output = cap(item.output)
    this.host.item(item)
  }

  /** Whatever is still running did not finish. */
  closeAll(note: string): void {
    for (const id of [...this.open.keys()]) this.finish(id, { status: 'error', output: note })
  }
}

let seq = 0
/** Unique across restarts, since transcripts outlive the process. */
export const newId = (prefix: string): string => `${prefix}-${Date.now().toString(36)}-${(seq++).toString(36)}`

export function notice(host: Pick<AdapterHost, 'item'>, level: 'info' | 'warn' | 'error', text: string): void {
  const item: Item = { id: newId('n'), ts: Date.now(), kind: 'notice', level, text }
  host.item(item)
}

/** Reset times come as epoch seconds, epoch ms or ISO. Out: epoch ms. */
export function toMs(v: unknown): number | null {
  if (typeof v === 'string') {
    const t = Date.parse(v)
    return Number.isNaN(t) ? null : t
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  return v < 1e12 ? v * 1000 : v
}

export const clampPct = (n: number): number => Math.max(0, Math.min(100, Math.round(n)))
