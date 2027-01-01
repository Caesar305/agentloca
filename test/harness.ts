import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ApprovalRequest, Item, ToolItem, UsageWindow } from '../src/shared/types.ts'
import type { Adapter, AdapterHost, AdapterOptions, ProviderModule, TeamChannel } from '../src/main/providers/adapter.ts'

export const fake = (name: string): string => join(import.meta.dirname, 'fakes', `${name}.mjs`)

type Req = Omit<ApprovalRequest, 'agentId' | 'ts'>

const open = new Set<Rig>()
/** For `after()`: a failed assertion must not leave a CLI running, which would
 *  keep the test runner waiting forever. */
export const closeAll = (): void => open.forEach((r) => r.close())

/** An adapter on a fake CLI, plus a host that behaves like the hub would. */
export class Rig {
  readonly dir = realpathSync(mkdtempSync(join(tmpdir(), 'loca-test-')))
  readonly cwd = join(this.dir, 'project')
  readonly logFile = join(this.dir, 'log.jsonl')
  readonly env: NodeJS.ProcessEnv
  readonly items: Item[] = []
  readonly approvals: Req[] = []
  readonly gone: string[] = []
  readonly turns: string[] = []
  /** Was something still running in the background as each turn ended? */
  readonly leftRunning: boolean[] = []
  readonly exits: (string | null)[] = []
  readonly activity: string[] = []
  usage: UsageWindow[] = []
  pct = -1
  session: string | null = null
  started = 0
  adapter: Adapter

  constructor(mod: ProviderModule, binary: string, opts: Partial<AdapterOptions> = {}, team = false) {
    open.add(this)
    mkdirSync(this.cwd)
    this.env = { ...process.env, FAKE_LOG: this.logFile, USERPROFILE: this.dir }
    const channel: TeamChannel | null = team
      ? { url: 'http://127.0.0.1:4242/mcp', token: 'tok-123', instructions: () => 'You are on a team.', dir: join(this.dir, 'channel') }
      : null
    this.adapter = mod.create(
      { binary, cwd: this.cwd, model: null, effort: null, autonomy: 'ask', sessionId: null, env: this.env, channel, ...opts },
      this.host()
    )
  }

  private host(): AdapterHost {
    return {
      item: (item) => {
        const i = this.items.findIndex((x) => x.id === item.id)
        if (i < 0) this.items.push(item)
        else this.items[i] = item
      },
      delta: (id, text) => {
        const it = this.items.find((x) => x.id === id)
        if (it?.kind === 'text' || it?.kind === 'thinking') it.text += text
        else if (it?.kind === 'tool') it.output = (it.output ?? '') + text
        else throw new Error(`delta for unknown item ${id}`)
      },
      turnStarted: () => void this.started++,
      turnEnded: (o) => {
        this.leftRunning.push(!!this.adapter.background)
        this.turns.push(o)
      },
      approval: (r) => void this.approvals.push(r),
      approvalGone: (id) => void this.gone.push(id),
      session: (id) => void (this.session = id),
      usage: (w) => void (this.usage = w),
      contextPct: (p) => void (this.pct = p),
      activity: (t) => void (t && this.activity.push(t)),
      exited: (e) => void this.exits.push(e)
    }
  }

  async until(what: string, ok: () => unknown, ms = 8000): Promise<void> {
    const end = Date.now() + ms
    while (!ok()) {
      if (Date.now() > end)
        throw new Error(`Timed out waiting for ${what}\n${JSON.stringify({ items: this.items, turns: this.turns, exits: this.exits, approvals: this.approvals }, null, 1)}`)
      await new Promise((r) => setTimeout(r, 3))
    }
  }
  turnsDone = (n: number): Promise<void> => this.until(`turn ${n} to end`, () => this.turns.length >= n)
  approval = async (n = 1): Promise<Req> => {
    await this.until(`approval ${n}`, () => this.approvals.length >= n)
    return this.approvals[n - 1]
  }

  texts = (): string[] => this.items.flatMap((i) => (i.kind === 'text' ? [i.text] : []))
  notices = (): string[] => this.items.flatMap((i) => (i.kind === 'notice' ? [`${i.level}: ${i.text}`] : []))
  tools = (): ToolItem[] => this.items.filter((i) => i.kind === 'tool')
  /** What the fake saw: argv first, then every line on stdin. */
  log = (): any[] =>
    existsSync(this.logFile)
      ? readFileSync(this.logFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : []
  launches = (): string[][] => this.log().flatMap((l) => (l.argv ? [l.argv] : []))

  close(): void {
    open.delete(this)
    this.adapter.dispose()
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

/** Value after a flag. */
export const arg = (argv: string[], name: string): string | undefined => argv[argv.indexOf(name) + 1]
