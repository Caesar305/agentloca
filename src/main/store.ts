import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Agent, ImageRef, Item, ProviderState, QueuedMessage, Settings } from '../shared/types.ts'
import { DEFAULT_SETTINGS } from '../shared/types.ts'

/** Agent as saved: the public shape plus what must survive a restart. */
export interface AgentRecord extends Agent {
  unread: boolean
  contextPct: number | null
  preview: string
  /** Undelivered messages. Come back paused. */
  queue: QueuedMessage[]
  /** True on disk = the app went away mid-turn. */
  running: boolean
  /** The person stopped it (alone, or with its team): teammates must not
   *  start it again until they write. */
  halted: 'self' | 'team' | null
}

export interface WindowState {
  x?: number
  y?: number
  width: number
  height: number
  maximized: boolean
}

export const TRANSCRIPT_CAP = 2000
/** Screen pictures kept per agent. They show whatever was on the screen, and
 *  add up fast. */
export const PICTURE_CAP = 40
const WRITE_DELAY_MS = 600
/** With more files than this changing at once, each one is saved less often.
 *  Saving a chat rewrites all of it, so a hundred at full pace would take a
 *  third of the main thread. */
const WRITES_AT_FULL_PACE = 8

interface Pending {
  value: () => unknown
  timer: NodeJS.Timeout | null
  /** Bumped on every change. */
  rev: number
  /** Newest write that reached the disk; an older one still in flight is dropped. */
  landed: number
  /** Flushed or deleted: writes still in flight must not land. */
  dead: boolean
}

/** Plain JSON files under userData. Every write is tmp + rename, flushed to the
 *  disk in between: without that, a PC that crashes right after the rename can
 *  come back with a file of zeros in place of the old one. */
export class Store {
  readonly dir: string
  readonly attachmentsDir: string
  settings: Settings
  agents: AgentRecord[]
  /** Things the person should hear about, e.g. an unreadable file. */
  readonly problems: string[] = []
  private readonly pending = new Map<string, Pending>()
  private tmpSeq = 0
  /** Screen pictures by agent, oldest first. */
  private readonly pictures = new Map<string, string[]>()

  constructor(dir: string) {
    this.dir = dir
    this.attachmentsDir = join(dir, 'attachments')
    mkdirSync(this.attachmentsDir, { recursive: true })
    mkdirSync(join(dir, 'transcripts'), { recursive: true })
    const s = this.read<Partial<Settings>>('settings.json', isObject)
    this.settings = { ...DEFAULT_SETTINGS, ...(s ?? {}) }
    const a = this.read<AgentRecord[]>('agents.json', Array.isArray)
    this.agents = (a ?? [])
      .filter((r) => r && typeof r.id === 'string' && typeof r.cwd === 'string' && typeof r.provider === 'string')
      .map((r) => ({
        ...r,
        unread: !!r.unread,
        contextPct: r.contextPct ?? null,
        preview: r.preview ?? '',
        queue: r.queue ?? [],
        running: !!r.running,
        control: r.control === true,
        parentId: r.parentId ?? null,
        halted: r.halted ?? null
      }))
  }

  saveSettings(): void {
    this.write('settings.json', () => this.settings)
  }
  saveAgents(): void {
    this.write('agents.json', () => this.agents)
  }

  loadTranscript(id: string): { items: Item[]; problem: string | null } {
    const before = this.problems.length
    const items = this.read<Item[]>(transcriptFile(id), Array.isArray) ?? []
    // A bad transcript is reported inside its own chat, not at startup.
    const problem = this.problems.length > before ? this.problems.pop()! : null
    return { items, problem }
  }
  /** Keeps the reference; serialises when the write happens. */
  saveTranscript(id: string, items: Item[]): void {
    this.write(transcriptFile(id), () => items)
  }
  deleteTranscript(id: string): void {
    const file = transcriptFile(id)
    this.cancel(file)
    rmSync(join(this.dir, file), { force: true })
  }

  /** Resolves once it can be shown. The oldest ones make room. */
  async savePicture(id: string, jpeg: Buffer): Promise<ImageRef> {
    const mine = this.picturesOf(id)
    const file = `${pictureName(id)}${Date.now().toString(36)}-${(++this.tmpSeq).toString(36)}.jpg`
    const path = join(this.attachmentsDir, file)
    mine.push(file)
    await writeFile(path, jpeg)
    // Cleared while it was being written.
    if (!mine.includes(file)) await rm(path, { force: true })
    for (const old of mine.splice(0, mine.length - PICTURE_CAP)) await rm(join(this.attachmentsDir, old), { force: true })
    return { file, path }
  }
  deletePictures(id: string): void {
    for (const file of this.picturesOf(id).splice(0)) rmSync(join(this.attachmentsDir, file), { force: true })
  }
  private picturesOf(id: string): string[] {
    let mine = this.pictures.get(id)
    if (!mine) {
      mine = readdirSync(this.attachmentsDir)
        .filter((f) => f.startsWith(pictureName(id)))
        .sort()
      this.pictures.set(id, mine)
    }
    return mine
  }

  loadProviders(): ProviderState[] {
    return this.read<ProviderState[]>('providers.json', Array.isArray) ?? []
  }
  saveProviders(states: ProviderState[]): void {
    this.write('providers.json', () => states)
  }
  loadWindow(): WindowState | null {
    return this.read<WindowState>('window.json', isObject)
  }
  saveWindow(w: WindowState): void {
    this.write('window.json', () => w)
  }

  /** Write everything still waiting. Call on quit. */
  flush(): void {
    for (const [file, p] of [...this.pending]) {
      if (p.timer) clearTimeout(p.timer)
      p.dead = true
      this.pending.delete(file)
      const path = join(this.dir, file)
      const tmp = this.tmpName(path)
      try {
        writeFileSync(tmp, JSON.stringify(p.value()), { flush: true })
        renameOver(tmp, path)
      } catch (err) {
        rmSync(tmp, { force: true })
        console.error(`could not save ${path}`, err)
      }
    }
  }

  private read<T>(file: string, valid: (v: unknown) => boolean): T | null {
    const path = join(this.dir, file)
    if (!existsSync(path)) return null
    try {
      const v = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
      if (!valid(v)) throw new Error('unexpected contents')
      return v as T
    } catch (err) {
      const bad = `${path}.${Date.now()}.bad`
      try {
        copyFileSync(path, bad)
      } catch {
        /* report the original problem either way */
      }
      this.problems.push(`${path} could not be read (${(err as Error).message}). A copy was kept at ${bad}.`)
      return null
    }
  }

  private write(file: string, value: () => unknown): void {
    const p = this.pending.get(file) ?? { value, timer: null, rev: 0, landed: 0, dead: false }
    p.value = value
    p.rev++
    this.pending.set(file, p)
    // Not reset on every change: a chat that streams for an hour still saves.
    p.timer ??= setTimeout(() => void this.writeNow(file, p), WRITE_DELAY_MS * Math.max(1, this.pending.size / WRITES_AT_FULL_PACE))
  }

  private async writeNow(file: string, p: Pending): Promise<void> {
    p.timer = null
    const rev = p.rev
    const path = join(this.dir, file)
    const tmp = this.tmpName(path)
    try {
      mkdirSync(dirname(path), { recursive: true })
      await writeFile(tmp, JSON.stringify(p.value()), { flush: true })
      if (p.dead || rev < p.landed) {
        rmSync(tmp, { force: true })
        return
      }
      renameOver(tmp, path)
      p.landed = rev
      // Changed while writing: the timer is already re-armed for that.
      if (p.rev === rev) this.pending.delete(file)
    } catch (err) {
      rmSync(tmp, { force: true })
      console.error(`could not save ${path}`, err)
      if (!p.dead) p.timer ??= setTimeout(() => void this.writeNow(file, p), 5000)
    }
  }

  private cancel(file: string): void {
    const p = this.pending.get(file)
    if (!p) return
    if (p.timer) clearTimeout(p.timer)
    p.dead = true
    this.pending.delete(file)
  }

  private tmpName(path: string): string {
    return `${path}.${process.pid}.${++this.tmpSeq}.tmp`
  }
}

const pictureName = (id: string): string => `screen-${id}-`
const transcriptFile = (id: string): string => join('transcripts', `${id}.json`)
const isObject = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Antivirus and indexers briefly hold files on Windows; rename then fails. */
function renameOver(from: string, to: string): void {
  for (let i = 0; ; i++) {
    try {
      renameSync(from, to)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (i >= 5 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw err
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (i + 1))
    }
  }
}
