import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { freemem, homedir } from 'node:os'
import { resolve } from 'node:path'
import type {
  AgentPatch,
  AgentView,
  AppEvent,
  ApprovalAnswer,
  ApprovalRequest,
  Autonomy,
  ImageRef,
  Item,
  NewAgent,
  NoticeItem,
  ProviderId,
  ProviderState,
  QueuedMessage,
  Sender,
  Settings,
  TurnOutcome,
  UsageWindow
} from '../shared/types.ts'
import { MAX_TEAM, PROVIDER_META } from '../shared/types.ts'
import type { Adapter, AdapterHost, ProviderModule } from './providers/adapter.ts'
import { killTogether } from './providers/proc.ts'
import type { AgentRecord, Store } from './store.ts'
import { TRANSCRIPT_CAP } from './store.ts'
import type { ControlHost } from './control/control.ts'
import type { Delivery, TeamHost, TeamPort } from './team-contract.ts'

export type Attention = 'done' | 'error' | 'needs-you'

export interface HubDeps {
  store: Store
  providers: Record<ProviderId, ProviderModule>
  /** Last known connection state. */
  provider(id: ProviderId): ProviderState | undefined
  /** Look again, right now. */
  recheck(id: ProviderId): Promise<ProviderState | undefined>
  usage(id: ProviderId, windows: UsageWindow[]): void
  env(): NodeJS.ProcessEnv
  emit(e: AppEvent): void
  notify(agent: AgentView, kind: Attention, text: string): void
  /** Test hooks. */
  deltaMs?: number
  stopGraceMs?: number
  freeMemory?(): number
  roomMs?: number
}

/** Everything live about one agent. */
interface Runtime {
  rec: AgentRecord
  items: Item[] | null
  adapter: Adapter | null
  /** Cuts off callbacks from an adapter we already let go. */
  token: { live: boolean }
  /** A turn is running, or its message is on the way to the CLI. */
  running: boolean
  /** The CLI confirmed the running turn. */
  turnSeen: boolean
  turnNo: number
  turnStartedAt: number | null
  failed: boolean
  activity: string | null
  approvals: ApprovalRequest[]
  /** Stop was pressed and the turn has not ended yet. */
  stopping: boolean
  /** Queue waits for the next send instead of the end of the turn. */
  paused: boolean
  /** A batch is being handed to the adapter. */
  delivering: boolean
  /** Set by exited() during delivery, handled once delivery settles. */
  exitDuringDelivery: { error: string | null } | null
  /** Bumped by Stop so a send still in flight knows it was called off. */
  epoch: number
  /** Bumped when the conversation is cleared. */
  chat: number
  /** Who the last delivered messages came from; null = the person. */
  lastBy: Sender | null
  /** Who caused the running turn. */
  startedBy: Sender | null
  /** The CLI refused a mid-turn message; hold the rest until the turn ends. */
  noSteer: boolean
  /** Rebuild the adapter at the next idle moment. */
  recycle: boolean
  /** Streamed text not yet sent to the renderer, by item id. */
  deltas: Map<string, string>
  deltaTimer: NodeJS.Timeout | null
  /** Until then, streaming goes out as whole items. See transcript(). */
  resyncUntil: number
}

/**
 * Every agent at work is a CLI process of 200 MB and up, plus its MCP servers.
 * A hundred at once is more than most PCs have, so past the first few a new one
 * starts only while there is memory for it. Otherwise an idle agent's process
 * makes way (it resumes when it is next needed), or the new one waits.
 */
const ALWAYS_FIT = 8
const PROCESS_BYTES = 400 * 1024 ** 2
/** Left for everything else on the PC. */
const SPARE_BYTES = 2 * 1024 ** 3
/** How long a new process takes to show up in the free memory. */
const SETTLE_MS = 15_000

const TOOL_OUTPUT_CAP = 64_000
const TRUNCATED = '\n… output cut here …'

/**
 * Owns the agents. Adapters talk to the CLIs; everything a person sees (status,
 * transcript, approvals, queue, unread) is decided here. No Electron imports.
 */
export class Hub implements TeamHost, ControlHost {
  private readonly d: HubDeps
  private team: TeamPort | null = null
  private control: { release(id: string): void; forget(id: string): void } | null = null
  /** Requests the app itself made, by id. The rest belong to a CLI. */
  private readonly ours = new Map<string, (a: ApprovalAnswer) => void>()
  private readonly rts = new Map<string, Runtime>()
  /** Turns waiting for memory, oldest first. Their messages stay queued. */
  private readonly waiting = new Set<Runtime>()
  private roomTimer: NodeJS.Timeout | null = null
  /** When the latest processes were started. */
  private starts: number[] = []
  private visible = new Set<string>()
  private focused = true

  constructor(deps: HubDeps) {
    this.d = deps
    for (const rec of deps.store.agents) {
      const rt = newRuntime(rec)
      this.rts.set(rec.id, rt)
      if (rec.parentId && !deps.store.agents.some((a) => a.id === rec.parentId && !a.parentId)) rec.parentId = null
      if (rec.running) this.settleAfterCrash(rt)
    }
  }

  /** The team is built on top of the hub, so it plugs in afterwards. */
  attachTeam(team: TeamPort): void {
    this.team = team
  }
  attachControl(control: { release(id: string): void; forget(id: string): void }): void {
    this.control = control
  }

  // ─── Agents ──────────────────────────────────────────────────────────────

  agents(): AgentView[] {
    return [...this.rts.values()].map((rt) => this.view(rt))
  }

  agent(id: string): AgentView | undefined {
    const rt = this.rts.get(id)
    return rt && this.view(rt)
  }

  provider(id: ProviderId): ProviderState | undefined {
    return this.d.provider(id)
  }

  get(id: string): AgentView {
    return this.view(this.need(id))
  }

  /** `byPerson` false = a lead made it. */
  create(input: NewAgent, byPerson = false): AgentView {
    const cwd = usableFolder(input.cwd)
    const now = Date.now()
    const parentId = input.parentId ?? null
    if (parentId) this.checkTeam(null, parentId)
    const lead = parentId ? this.need(parentId).rec : null
    // A lead cannot hand out more rope than the person gave it.
    const autonomy = lead && !byPerson && ROPE.indexOf(input.autonomy) > ROPE.indexOf(lead.autonomy) ? lead.autonomy : input.autonomy
    const rec: AgentRecord = {
      id: randomUUID(),
      name: input.name.trim() || PROVIDER_META[input.provider].name,
      provider: input.provider,
      cwd,
      model: input.model,
      effort: input.effort,
      autonomy,
      // Only the person hands out the mouse, never a lead.
      control: byPerson && input.control === true,
      createdAt: now,
      lastActiveAt: now,
      sessionId: null,
      parentId,
      unread: false,
      contextPct: null,
      preview: '',
      queue: [],
      running: false,
      halted: null
    }
    this.d.store.agents.push(rec)
    const rt = newRuntime(rec)
    rt.items = []
    this.rts.set(rec.id, rt)
    this.touch(rt)
    // Only the person's own picks prefill their next new agent.
    const s = this.d.store.settings
    if (byPerson)
      this.updateSettings({
        lastProvider: rec.provider,
        lastAutonomy: rec.autonomy,
        lastModel: { ...s.lastModel, [rec.provider]: rec.model },
        lastEffort: { ...s.lastEffort, [rec.provider]: rec.effort },
        recentCwds: recent(s.recentCwds, cwd)
      })
    return this.view(rt)
  }

  update(id: string, patch: AgentPatch): void {
    const rt = this.need(id)
    const { rec } = rt
    if (patch.name?.trim()) rec.name = patch.name.trim()

    if (patch.parentId !== undefined && patch.parentId !== rec.parentId) {
      if (patch.parentId) this.checkTeam(rec, patch.parentId)
      rec.parentId = patch.parentId
      // The CLI reads its team instructions when it starts.
      if (rt.running) rt.recycle = true
      else this.dropAdapter(rt)
    }

    if (patch.control !== undefined && patch.control !== rec.control) {
      rec.control = patch.control
      if (!patch.control) this.control?.release(id)
      // The CLI lists its tools when it starts. Switching off works right away
      // either way: the tools themselves check.
      if (!rt.running) this.dropAdapter(rt)
      else {
        rt.recycle = true
        if (patch.control) this.note(rt, 'info', `${rec.name} can use your screen, mouse and keyboard from its next turn.`)
      }
    }

    if (patch.cwd !== undefined && !samePath(patch.cwd, rec.cwd)) {
      if (rt.running) this.note(rt, 'warn', `Stop ${rec.name} first, then change its folder.`)
      else {
        rec.cwd = usableFolder(patch.cwd)
        // A CLI session belongs to the folder it started in.
        this.dropAdapter(rt)
        rec.sessionId = null
        rec.contextPct = null
        this.note(rt, 'info', `Now working in ${rec.cwd}. This is a fresh conversation: ${rec.name} does not remember what is above.`)
        this.updateSettings({ recentCwds: recent(this.d.store.settings.recentCwds, rec.cwd) })
      }
    }

    if (patch.model !== undefined || patch.effort !== undefined || patch.autonomy !== undefined) {
      if (patch.model !== undefined) rec.model = patch.model
      if (patch.effort !== undefined) rec.effort = patch.effort
      if (patch.autonomy !== undefined) rec.autonomy = patch.autonomy
      rt.adapter?.configure({ model: rec.model, effort: rec.effort, autonomy: rec.autonomy })
      if (rec.autonomy === 'full') {
        for (const a of rt.approvals.filter((x) => x.kind !== 'question')) this.settleApproval(rt, a.id, { decision: 'allow' })
      }
    }
    this.touch(rt)
  }

  remove(id: string): void {
    const rt = this.need(id)
    this.dropAdapter(rt)
    if (rt.deltaTimer) clearTimeout(rt.deltaTimer)
    rt.epoch++
    this.waiting.delete(rt)
    this.rts.delete(id)
    this.d.store.agents.splice(this.d.store.agents.indexOf(rt.rec), 1)
    this.d.store.saveAgents()
    this.d.store.deleteTranscript(id)
    this.d.store.deletePictures(id)
    this.dropApprovals(rt)
    this.control?.forget(id)
    this.d.emit({ type: 'agent-removed', id })
    this.team?.forget(id)
    killTogether(() => {
      for (const sub of this.subsOf(id)) this.update(sub.rec.id, { parentId: null })
    })
  }

  clearChat(id: string): void {
    const rt = this.need(id)
    this.dropAdapter(rt)
    rt.epoch++
    rt.chat++
    rt.deltas.clear()
    rt.items = []
    this.idle(rt, false)
    rt.paused = false
    Object.assign(rt.rec, { sessionId: null, contextPct: null, preview: '', queue: [], unread: false, halted: null })
    this.d.store.saveTranscript(id, rt.items)
    this.d.store.deletePictures(id)
    this.d.emit({ type: 'transcript-reset', agentId: id })
    this.touch(rt)
  }

  /**
   * The renderer replays events that arrive while this call is in flight, and
   * drops deltas for items the snapshot already has. So: everything streamed
   * so far goes out first, and for a moment afterwards streaming is sent as
   * whole items, which are safe to apply twice and heal any delta it dropped.
   */
  transcript(id: string): Item[] {
    const rt = this.need(id)
    this.flushDeltas(rt)
    rt.resyncUntil = Date.now() + 500
    return this.itemsOf(rt).map((i) => ({ ...i }))
  }

  updateSettings(patch: Partial<Settings>): void {
    const before = this.d.store.settings
    this.d.store.settings = { ...before, ...patch }
    this.d.store.saveSettings()
    this.d.emit({ type: 'settings', settings: this.d.store.settings })
    if (patch.subscriptionOnly !== undefined && patch.subscriptionOnly !== before.subscriptionOnly) {
      // The CLIs read their environment once, at start.
      killTogether(() => {
        for (const rt of this.rts.values()) {
          if (rt.running) rt.recycle = true
          else this.dropAdapter(rt)
        }
      })
    }
  }

  // ─── Messages ────────────────────────────────────────────────────────────

  /** The person writes. Empty text with messages waiting = send those now. */
  async send(id: string, text: string, images: ImageRef[] = []): Promise<void> {
    const rt = this.need(id)
    if (text.trim() || images.length) rt.rec.queue.push({ id: randomUUID(), text, images })
    if (!rt.rec.queue.length) return
    rt.paused = false
    rt.rec.halted = null
    // Writing to a lead after "stop the team" puts the whole team back to work.
    for (const sub of this.subsOf(id)) if (sub.rec.halted === 'team') sub.rec.halted = null
    rt.rec.lastActiveAt = Date.now()
    this.team?.humanSpoke(id)
    await this.pump(rt)
  }

  async deliver(toId: string, text: string, from: Sender, wake: boolean): Promise<Delivery> {
    const rt = this.need(toId)
    const { rec } = rt
    const msg: QueuedMessage = { id: randomUUID(), text, images: [], from }
    rec.queue.push(msg)
    if (rec.halted) {
      rt.paused = true
      this.touch(rt)
      return 'held'
    }
    if (!rt.running && !wake) {
      this.touch(rt)
      return 'queued'
    }
    rt.paused = false
    await this.pump(rt)
    // A turn that could not start is reported through turnEnded, like any
    // other failed turn.
    if (!rec.queue.includes(msg)) return 'now'
    return rec.halted ? 'held' : 'queued'
  }

  notice(id: string, level: NoticeItem['level'], text: string): void {
    this.note(this.need(id), level, text)
  }

  unqueue(id: string, queueId: string): void {
    const rt = this.need(id)
    rt.rec.queue = rt.rec.queue.filter((q) => q.id !== queueId)
    // Nothing left to start for.
    if (!rt.rec.queue.length && this.waiting.has(rt)) this.endTurn(rt, 'stopped')
    else this.touch(rt)
  }

  /** The person pressed Stop: teammates cannot start this agent again. */
  async halt(id: string, scope: 'self' | 'team' = 'self'): Promise<void> {
    const rt = this.need(id)
    rt.rec.halted = scope
    if (rt.rec.queue.length) rt.paused = true
    if (rt.running) await this.stop(id)
    else this.touch(rt)
  }

  async haltTeam(leadId: string): Promise<void> {
    this.need(leadId)
    // Subs too: a report arriving a moment later must not wake the lead.
    await Promise.all([leadId, ...this.subsOf(leadId).map((s) => s.rec.id)].map((id) => this.halt(id, 'team')))
  }

  /** End the running turn. */
  async stop(id: string): Promise<void> {
    const rt = this.need(id)
    if (!rt.running || rt.stopping) return
    rt.epoch++
    rt.stopping = true
    // Queued messages stay where the person can see them and wait for the
    // next send. One typed after this point goes out as soon as it stops.
    rt.paused = true
    rt.activity = 'Stopping'
    this.control?.release(id)
    this.touch(rt)
    const { adapter, turnNo } = rt
    if (!adapter) return this.endTurn(rt, 'stopped')
    const force = (): void => {
      if (!rt.running || rt.turnNo !== turnNo || rt.adapter !== adapter) return
      this.dropAdapter(rt)
      this.endTurn(rt, 'stopped')
    }
    setTimeout(force, this.d.stopGraceMs ?? 8000).unref()
    try {
      await adapter.interrupt()
    } catch {
      force()
    }
  }

  answer(id: string, approvalId: string, answer: ApprovalAnswer): void {
    const rt = this.need(id)
    this.settleApproval(rt, approvalId, answer)
    this.touch(rt)
  }

  // ─── For computer control ────────────────────────────────────────────────

  mayAct(id: string): boolean {
    const rt = this.rts.get(id)
    return !!rt?.running && !rt.stopping
  }

  ask(id: string, req: Omit<ApprovalRequest, 'id' | 'agentId' | 'ts'>): Promise<ApprovalAnswer> {
    const rt = this.need(id)
    const full: ApprovalRequest = { ...req, id: randomUUID(), agentId: id, ts: Date.now() }
    return new Promise((resolve) => {
      this.ours.set(full.id, resolve)
      rt.approvals = [...rt.approvals, full]
      this.wantAttention(rt, 'needs-you', full.title)
      this.touch(rt)
    })
  }

  picture(id: string, jpeg: Buffer): void {
    const rt = this.rts.get(id)
    const step = rt && this.itemsOf(rt).findLast((i) => i.kind === 'tool' && i.tool === 'screen' && i.status === 'running')
    if (!rt || !step) return
    const { chat } = rt
    this.d.store.savePicture(id, jpeg).then(
      (image) => {
        // The step may have finished while the picture was being saved.
        const now = this.itemsOf(rt).findLast((i) => i.id === step.id)
        if (rt.chat === chat && this.rts.get(id) === rt && now?.kind === 'tool') this.upsert(rt, { ...now, image })
      },
      (err) => console.error('could not save a screen picture', err)
    )
  }

  setVisible(ids: string[]): void {
    this.visible = new Set(ids)
    this.markSeen()
  }

  setFocused(focused: boolean): void {
    this.focused = focused
    this.markSeen()
  }

  workingCount(): number {
    return [...this.rts.values()].filter((rt) => rt.running).length
  }

  /** App quit: kill every process tree. Interrupted turns are settled on the next launch. */
  dispose(): void {
    if (this.roomTimer) clearTimeout(this.roomTimer)
    this.waiting.clear()
    killTogether(() => {
      for (const rt of this.rts.values()) {
        if (rt.deltaTimer) clearTimeout(rt.deltaTimer)
        this.dropAdapter(rt)
      }
    })
  }

  // ─── Delivery ────────────────────────────────────────────────────────────

  /** Hand waiting messages to the CLI, if now is the time. */
  private async pump(rt: Runtime): Promise<void> {
    const { rec } = rt
    const starts = !rt.running || this.waiting.has(rt)
    const wait = rt.paused || rt.delivering || rt.stopping || (!starts && (rt.noSteer || !rt.adapter?.canSteer))
    if (wait || !rec.queue.length) return this.touch(rt)

    const batch = rec.queue
    rt.lastBy = batch.every((q) => q.from) ? (batch.at(-1)!.from ?? null) : null
    if (starts && !rt.adapter && !this.mayStart(rt)) return this.waitForRoom(rt)
    this.waiting.delete(rt)
    rec.queue = []
    rt.delivering = true
    rt.exitDuringDelivery = null
    if (starts) {
      this.beginTurn(rt)
      rt.activity = 'Starting'
    } else if (!rt.lastBy) rt.startedBy = null // the person stepped in: it is their turn now
    const { epoch, chat, turnNo } = rt
    const calledOff = (): boolean => rt.epoch !== epoch
    this.touch(rt)

    try {
      const adapter = rt.adapter ?? (await this.connect(rt, calledOff))
      if (calledOff()) throw new Error('stopped')
      // Same id as the queued message, so a retry does not show it twice.
      for (const q of batch) {
        if (this.itemsOf(rt).some((i) => i.id === q.id)) continue
        this.upsert(rt, { id: q.id, ts: Date.now(), kind: 'user', text: q.text, ...(q.images.length ? { images: q.images } : {}), ...(q.from ? { from: q.from } : {}) })
      }
      await adapter.send(
        forCli(batch),
        batch.flatMap((q) => q.images)
      )
      // Stop was pressed while the CLI was starting up: it had no turn to
      // interrupt then, it does now.
      if (calledOff() && rt.adapter === adapter && rt.running) void adapter.interrupt().catch(() => {})
    } catch (err) {
      if (this.rts.get(rec.id) !== rt) return
      if (rt.chat === chat) rec.queue = [...batch, ...rec.queue]
      const failedToStart = rt.running && !rt.turnSeen && rt.turnNo === turnNo
      if (failedToStart) this.idle(rt, !calledOff())
      if (calledOff()) {
        /* Stop, clear or remove: whoever did it already dealt with the rest. */
      } else if (!starts) {
        // Could not join the running turn, so it waits for the next one.
        rt.noSteer = rt.running
      } else {
        const why = sentence((err as Error).message)
        const by = rt.lastBy
        if (by) {
          // The sender gets the failure and decides. A copy kept here would
          // arrive twice after a retry.
          rec.queue = rec.queue.filter((q) => !batch.includes(q))
          this.note(rt, 'error', why)
        } else {
          rt.paused = true
          this.note(rt, 'error', `${why} Your message is still here, waiting to be sent.`)
        }
        if (!(rec.parentId && by)) this.wantAttention(rt, 'error', why)
        if (by) {
          this.touch(rt)
          this.team?.turnEnded(rec.id, 'error', by, why)
        }
      }
      rt.exitDuringDelivery = null
    } finally {
      rt.delivering = false
    }
    const exit = rt.exitDuringDelivery as { error: string | null } | null
    rt.exitDuringDelivery = null
    if (exit) this.onExit(rt, exit.error)
    this.touch(rt)
    if (rec.queue.length && !rt.paused) await this.pump(rt)
  }

  /** Is it this agent's turn to start a process, and is there memory for it? */
  private mayStart(rt: Runtime): boolean {
    return this.firstInLine(rt) === rt && this.makeRoom(rt)
  }

  /** You before the agents, and leads before those who report to them. */
  private firstInLine(also?: Runtime): Runtime | undefined {
    const line = [...new Set(also ? [...this.waiting, also] : this.waiting)]
    return line.find((x) => !x.lastBy) ?? line.find((x) => !x.rec.parentId) ?? line[0]
  }

  private makeRoom(rt: Runtime): boolean {
    const now = Date.now()
    this.starts = this.starts.filter((at) => now - at < SETTLE_MS)
    const free = (this.d.freeMemory ?? freemem)() - this.starts.length * PROCESS_BYTES
    const holders = [...this.rts.values()].filter((x) => x !== rt && (x.adapter || x.delivering))
    if (holders.length >= ALWAYS_FIT && free < SPARE_BYTES + PROCESS_BYTES) {
      const idle = holders
        .filter((x) => !x.running && !x.delivering && !x.adapter?.background)
        .sort((a, b) => Number(!a.rec.parentId) - Number(!b.rec.parentId) || a.rec.lastActiveAt - b.rec.lastActiveAt)[0]
      if (idle) killTogether(() => this.dropAdapter(idle), false)
      else if (holders.filter((x) => x.running).length >= ALWAYS_FIT) return false
    }
    this.starts.push(now)
    return true
  }

  /** Counts as working: it goes ahead by itself, and Stop calls it off. */
  private waitForRoom(rt: Runtime): void {
    if (!this.waiting.has(rt)) this.beginTurn(rt)
    this.waiting.add(rt)
    rt.startedBy = rt.lastBy
    rt.activity = 'Waiting for free memory'
    this.touch(rt)
    this.watchForRoom()
  }

  private watchForRoom(): void {
    this.roomTimer ??= setTimeout(() => {
      this.roomTimer = null
      for (let next = this.firstInLine(); next; next = this.firstInLine()) {
        void this.pump(next)
        if (this.waiting.has(next)) break
      }
      if (this.waiting.size) this.watchForRoom()
    }, this.d.roomMs ?? 1000)
  }

  private async connect(rt: Runtime, calledOff: () => boolean): Promise<Adapter> {
    const { rec } = rt
    const { name } = PROVIDER_META[rec.provider]
    const mod = this.d.providers[rec.provider]
    let state = this.d.provider(rec.provider)
    if (!state?.installed || state.auth === 'out') {
      // The last look may be old: signing in from a terminal does not tell us.
      rt.activity = `Checking ${name}`
      this.touch(rt)
      state = await this.d.recheck(rec.provider)
      if (calledOff()) throw new Error('stopped')
    }
    const env = this.d.env()
    const binary = state?.binary ?? mod.find(env)
    if (!binary || !state?.installed) throw new Error(`${name} is not installed on this PC. Open Settings to install it, then send again.`)
    if (state.auth === 'out') throw new Error(`You are not signed in to ${name}. Open Settings to connect it, then send again.`)
    if (!existsSync(rec.cwd)) throw new Error(`The folder ${rec.cwd} does not exist any more. Pick another one for ${rec.name}.`)
    if (rt.adapter) return rt.adapter

    const token = { live: true }
    rt.token = token
    rt.adapter = mod.create(
      {
        binary,
        cwd: rec.cwd,
        model: rec.model,
        effort: rec.effort,
        autonomy: rec.autonomy,
        sessionId: rec.sessionId,
        env,
        channel: this.team?.channelFor(rec.id) ?? null
      },
      this.hostFor(rt, token)
    )
    return rt.adapter
  }

  private hostFor(rt: Runtime, token: { live: boolean }): AdapterHost {
    const when =
      <A extends unknown[]>(fn: (...args: A) => void) =>
      (...args: A): void => {
        if (token.live) fn(...args)
      }
    return {
      item: when((item) => this.upsert(rt, item)),
      delta: when((itemId, text) => this.delta(rt, itemId, text)),
      turnStarted: when(() => {
        if (!rt.running) this.beginTurn(rt)
        if (rt.turnSeen) return
        rt.turnSeen = true
        if (rt.activity === 'Starting') rt.activity = null
        this.touch(rt)
      }),
      turnEnded: when((outcome) => this.endTurn(rt, outcome)),
      approval: when((req) => {
        const full: ApprovalRequest = { ...req, agentId: rt.rec.id, ts: Date.now() }
        if (rt.rec.autonomy === 'full' && req.kind !== 'question') {
          const { adapter } = rt
          // Not inside the adapter's own callback: let it finish registering.
          queueMicrotask(() => token.live && adapter?.answer(req.id, { decision: 'allow' }))
          return
        }
        rt.approvals = [...rt.approvals.filter((a) => a.id !== req.id), full]
        this.wantAttention(rt, 'needs-you', req.title)
        this.touch(rt)
      }),
      approvalGone: when((id) => {
        if (!rt.approvals.some((a) => a.id === id)) return
        rt.approvals = rt.approvals.filter((a) => a.id !== id)
        this.touch(rt)
      }),
      session: when((id) => {
        if (rt.rec.sessionId === id) return
        rt.rec.sessionId = id
        this.touch(rt)
      }),
      usage: when((windows) => this.d.usage(rt.rec.provider, windows)),
      contextPct: when((pct) => {
        const n = Math.max(0, Math.min(100, Math.round(pct)))
        if (n === rt.rec.contextPct) return
        rt.rec.contextPct = n
        this.touch(rt)
      }),
      activity: when((text) => {
        // "Stopping" stays up until the turn is really over.
        if (rt.activity === text || (rt.activity === 'Stopping' && rt.running)) return
        rt.activity = text
        this.touch(rt)
      }),
      exited: when((error) => {
        if (rt.delivering) rt.exitDuringDelivery = { error }
        else this.onExit(rt, error)
      })
    }
  }

  private onExit(rt: Runtime, error: string | null): void {
    if (error && rt.running) {
      this.note(rt, 'error', error)
      this.endTurn(rt, 'error')
    } else if (error) this.note(rt, 'warn', `${sentence(error)} ${rt.rec.name} picks up where it left off on your next message.`)
    else if (rt.running) this.endTurn(rt, 'stopped')
  }

  private beginTurn(rt: Runtime): void {
    rt.running = true
    rt.rec.running = true
    rt.turnSeen = false
    rt.turnNo++
    rt.turnStartedAt = Date.now()
    rt.failed = false
    rt.activity = null
    // A turn the CLI starts by itself carries on what it was last asked.
    rt.startedBy = rt.lastBy
  }

  private idle(rt: Runtime, failed: boolean): void {
    this.waiting.delete(rt)
    rt.running = false
    rt.rec.running = false
    rt.stopping = false
    rt.noSteer = false
    rt.turnStartedAt = null
    rt.failed = failed
    rt.activity = null
    this.dropApprovals(rt)
    this.control?.release(rt.rec.id)
  }

  private dropApprovals(rt: Runtime): void {
    for (const { id } of rt.approvals) this.settleOurs(id, { decision: 'deny' })
    rt.approvals = []
  }

  private settleOurs(id: string, answer: ApprovalAnswer): boolean {
    const done = this.ours.get(id)
    this.ours.delete(id)
    done?.(answer)
    return !!done
  }

  private endTurn(rt: Runtime, outcome: TurnOutcome): void {
    if (!rt.running) return
    const durationMs = Date.now() - (rt.turnStartedAt ?? Date.now())
    this.flushDeltas(rt)
    for (const item of settled(this.itemsOf(rt), outcome === 'done' ? 'ok' : 'error')) this.upsert(rt, item)
    const { startedBy } = rt
    const lastText = this.finalText(rt)
    this.idle(rt, outcome === 'error')
    rt.rec.lastActiveAt = Date.now()
    this.upsert(rt, { id: randomUUID(), ts: Date.now(), kind: 'turn', outcome, durationMs })
    if (rt.recycle) this.dropAdapter(rt)
    // After a failure (a plan limit, say) the queue waits for a person.
    if (outcome === 'error') rt.paused = true
    const more = rt.rec.queue.length > 0 && !rt.paused
    // A sub-agent put to work by a teammate reports to its lead, not to you.
    if (!(rt.rec.parentId && startedBy)) {
      if (outcome === 'error') this.wantAttention(rt, 'error', this.lastError(rt))
      // A lead whose agents are still at it is not done yet: mark it, but save
      // the toast for when it is.
      else if (outcome === 'done' && !more) this.wantAttention(rt, 'done', rt.rec.preview, !this.subsOf(rt.rec.id).some((s) => s.running))
    }
    this.touch(rt)
    this.team?.turnEnded(rt.rec.id, outcome, startedBy, lastText)
    if (rt.rec.queue.length && !rt.paused && !rt.running) void this.pump(rt)
  }

  /** The answer this turn arrived at: its last text. */
  private finalText(rt: Runtime): string {
    const items = this.itemsOf(rt)
    for (let i = items.length - 1; i >= 0 && items[i].kind !== 'turn'; i--) {
      const it = items[i]
      if (it.kind === 'text' && it.text.trim()) return it.text
    }
    return ''
  }

  private subsOf(leadId: string): Runtime[] {
    return [...this.rts.values()].filter((rt) => rt.rec.parentId === leadId)
  }

  /** Can `rec` (null = a new agent) work for this lead? */
  private checkTeam(rec: AgentRecord | null, leadId: string): void {
    const lead = this.need(leadId).rec
    if (lead.id === rec?.id) throw new Error('An agent cannot lead itself.')
    if (lead.parentId) throw new Error(`${lead.name} works for another agent, so it cannot lead one.`)
    if (rec && this.subsOf(rec.id).length) throw new Error(`${rec.name} leads its own team. Free its agents first.`)
    if (this.subsOf(leadId).length >= MAX_TEAM) throw new Error(`${lead.name} already has ${MAX_TEAM} agents.`)
  }

  private settleApproval(rt: Runtime, id: string, answer: ApprovalAnswer): void {
    if (!rt.approvals.some((a) => a.id === id)) return
    rt.approvals = rt.approvals.filter((a) => a.id !== id)
    if (!this.settleOurs(id, answer)) rt.adapter?.answer(id, answer)
  }

  private dropAdapter(rt: Runtime): void {
    rt.recycle = false
    rt.token.live = false
    const { adapter } = rt
    rt.adapter = null
    try {
      adapter?.dispose()
    } catch (err) {
      console.error('adapter dispose failed', err)
    }
  }

  // ─── Transcript ──────────────────────────────────────────────────────────

  private itemsOf(rt: Runtime): Item[] {
    if (!rt.items) {
      const { items, problem } = this.d.store.loadTranscript(rt.rec.id)
      rt.items = items
      if (problem) this.note(rt, 'error', `This chat's history is missing. ${problem}`)
    }
    return rt.items
  }

  private upsert(rt: Runtime, next: Item): void {
    const items = this.itemsOf(rt)
    const i = items.findLastIndex((x) => x.id === next.id)
    // A whole item replaces whatever was still waiting to go out for it.
    rt.deltas.delete(next.id)
    let item = next
    if (i < 0) items.push(item)
    else {
      const old = items[i]
      // Adapters stream output, then close the tool without repeating it.
      if (old.kind === 'tool' && next.kind === 'tool') item = { ...next, output: next.output ?? old.output, image: next.image ?? old.image }
      items[i] = item
    }
    if (items.length > TRANSCRIPT_CAP + 200) items.splice(0, items.length - TRANSCRIPT_CAP)
    this.d.store.saveTranscript(rt.rec.id, items)
    this.d.emit({ type: 'item', agentId: rt.rec.id, item: { ...item } })
    if ((item.kind === 'user' || (item.kind === 'text' && !item.streaming)) && item.text.trim()) {
      const line = previewOf(item.text)
      if (line !== rt.rec.preview) {
        rt.rec.preview = line
        this.touch(rt)
      }
    }
  }

  private delta(rt: Runtime, itemId: string, text: string): void {
    if (!text) return
    const it = this.itemsOf(rt).findLast((x) => x.id === itemId)
    if (!it) return
    if (it.kind === 'text' || it.kind === 'thinking') it.text += text
    else if (it.kind === 'tool') {
      const have = it.output ?? ''
      if (have.length >= TOOL_OUTPUT_CAP) return
      if (have.length + text.length >= TOOL_OUTPUT_CAP) text = text.slice(0, TOOL_OUTPUT_CAP - have.length) + TRUNCATED
      it.output = have + text
    } else return
    rt.deltas.set(itemId, (rt.deltas.get(itemId) ?? '') + text)
    rt.deltaTimer ??= setTimeout(() => this.flushDeltas(rt), this.d.deltaMs ?? 30)
    this.d.store.saveTranscript(rt.rec.id, this.itemsOf(rt))
  }

  private flushDeltas(rt: Runtime): void {
    if (rt.deltaTimer) clearTimeout(rt.deltaTimer)
    rt.deltaTimer = null
    const whole = Date.now() < rt.resyncUntil
    for (const [itemId, text] of rt.deltas) {
      const item = whole ? rt.items?.findLast((x) => x.id === itemId) : undefined
      if (item) this.d.emit({ type: 'item', agentId: rt.rec.id, item: { ...item } })
      else this.d.emit({ type: 'delta', agentId: rt.rec.id, itemId, text })
    }
    rt.deltas.clear()
  }

  private note(rt: Runtime, level: NoticeItem['level'], text: string): void {
    this.upsert(rt, { id: randomUUID(), ts: Date.now(), kind: 'notice', level, text })
  }

  private lastError(rt: Runtime): string {
    const n = this.itemsOf(rt).findLast((i): i is NoticeItem => i.kind === 'notice' && i.level === 'error')
    return n?.text ?? 'The turn failed.'
  }

  /** The app went away mid-turn last time. */
  private settleAfterCrash(rt: Runtime): void {
    const items = this.itemsOf(rt)
    for (const item of settled(items, 'error')) items[items.findIndex((i) => i.id === item.id)] = item
    rt.rec.running = false
    this.note(rt, 'warn', 'AgentLoca closed during this turn. Send a message to pick it back up.')
    this.d.store.saveAgents()
  }

  // ─── What the renderer sees ──────────────────────────────────────────────

  private view(rt: Runtime): AgentView {
    const { running: _r, halted: _h, queue, ...rec } = rt.rec
    return {
      ...rec,
      status: rt.approvals.length ? 'needs-you' : rt.running ? 'working' : rt.failed ? 'error' : 'idle',
      approvals: rt.approvals,
      queue: [...queue],
      activity: rt.running ? rt.activity : null,
      turnStartedAt: rt.turnStartedAt
    }
  }

  private touch(rt: Runtime): void {
    if (this.rts.get(rt.rec.id) !== rt) return
    this.d.store.saveAgents()
    this.d.emit({ type: 'agent', agent: this.view(rt) })
  }

  private wantAttention(rt: Runtime, kind: Attention, text: string, toast = true): void {
    if (this.focused && this.visible.has(rt.rec.id)) return
    rt.rec.unread = true
    if (toast) this.d.notify(this.view(rt), kind, text)
  }

  private markSeen(): void {
    if (!this.focused) return
    for (const id of this.visible) {
      const rt = this.rts.get(id)
      if (!rt?.rec.unread) continue
      rt.rec.unread = false
      this.touch(rt)
    }
  }

  private need(id: string): Runtime {
    const rt = this.rts.get(id)
    if (!rt) throw new Error('That agent no longer exists.')
    return rt
  }
}

function newRuntime(rec: AgentRecord): Runtime {
  return {
    rec,
    items: null,
    adapter: null,
    token: { live: false },
    running: false,
    turnSeen: false,
    turnNo: 0,
    turnStartedAt: null,
    failed: false,
    activity: null,
    approvals: [],
    stopping: false,
    paused: rec.queue.length > 0,
    delivering: false,
    exitDuringDelivery: null,
    epoch: 0,
    chat: 0,
    lastBy: null,
    startedBy: null,
    noSteer: false,
    recycle: false,
    deltas: new Map(),
    deltaTimer: null,
    resyncUntil: 0
  }
}

const ROPE: Autonomy[] = ['ask', 'edits', 'full']

/** The transcript shows who wrote each message; the model has to be told. */
function forCli(batch: QueuedMessage[]): string {
  const mixed = batch.some((q) => q.from) && batch.some((q) => !q.from)
  return batch
    .filter((q) => q.text.trim())
    .map((q) => (q.from ? `[Message from ${q.from.name}, your teammate. The user did not write this.]\n${q.text}` : mixed ? `[Message from the user]\n${q.text}` : q.text))
    .join('\n\n')
}

/** Closed copies of items still marked as in progress. */
function settled(items: Item[], tool: 'ok' | 'error'): Item[] {
  return items.flatMap((i): Item[] => {
    if ((i.kind === 'text' || i.kind === 'thinking') && i.streaming) return [{ ...i, streaming: false }]
    if (i.kind === 'tool' && i.status === 'running') return [{ ...i, status: tool }]
    return []
  })
}

/** Last non-empty line without the markdown. */
export function previewOf(text: string): string {
  const lines = text
    .split('\n')
    .map((l) =>
      l
        .replace(/^\s*(#{1,6}|>|[-*+]|\d+\.|```\w*)\s*/, '')
        .replace(/\*\*|__|`/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .trim()
    )
    .filter(Boolean)
  return (lines.at(-1) ?? '').slice(0, 160)
}

const sentence = (s: string): string => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`)
const samePath = (a: string, b: string): boolean => resolve(a).toLowerCase() === resolve(b).toLowerCase()
const recent = (list: string[], cwd: string): string[] => [cwd, ...list.filter((c) => !samePath(c, cwd))].slice(0, 8)

function usableFolder(cwd: string): string {
  const path = resolve(cwd.trim() || homedir())
  if (!existsSync(path) || !statSync(path).isDirectory()) throw new Error(`There is no folder at ${path}.`)
  return path
}
