import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import type { ApprovalAnswer, ApprovalRequest, Autonomy, ImageRef, Question, UsageWindow } from '../../shared/types.ts'
import type { Adapter, AdapterHost, AdapterOptions, ProbeResult, ProviderModule } from './adapter.ts'
import { CHANNEL_NAME, CHANNEL_TOKEN_VAR } from './adapter.ts'
import { ToolCards, cap, clampPct, mcpCard, newId, notice, oneLine, pretty, showPath, toMs, unifiedDiff, withHeader } from './format.ts'
import { CHANNEL_TIMEOUT_SEC, Tail, findBinary, killTree, killTreeSync, readLines, runOnce, spawnCli, versionOf } from './proc.ts'

/**
 * Codex over `codex app-server`, the JSON-RPC protocol its IDE extensions use:
 * one process per agent, one thread, model and permissions set per turn.
 */

type Json = Record<string, any>
type RpcId = string | number

const CLIENT = { name: 'agentloca', title: 'AgentLoca', version: '0.1.0' }

const POLICY: Record<Autonomy, { approvalPolicy: string; sandbox: string; sandboxPolicy: Json }> = {
  ask: { approvalPolicy: 'untrusted', sandbox: 'workspace-write', sandboxPolicy: workspaceWrite() },
  edits: { approvalPolicy: 'on-request', sandbox: 'workspace-write', sandboxPolicy: workspaceWrite() },
  full: { approvalPolicy: 'never', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } }
}
function workspaceWrite(): Json {
  return { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
}

class RpcError extends Error {
  readonly gone: boolean
  constructor(message: string, gone = false) {
    super(message)
    this.gone = gone
  }
}

/** Newline-delimited JSON-RPC. */
class Rpc {
  private next = 1
  private readonly waiting = new Map<RpcId, { ok(v: any): void; fail(e: Error): void }>()
  private readonly child: ChildProcessWithoutNullStreams
  readonly flush: () => void

  constructor(child: ChildProcessWithoutNullStreams, on: (method: string, params: Json, id?: RpcId) => void) {
    this.child = child
    this.flush = readLines(child.stdout, (line) => {
      let m: Json
      try {
        m = JSON.parse(line)
      } catch {
        return
      }
      if (typeof m.method === 'string') return on(m.method, m.params ?? {}, m.id)
      const w = this.waiting.get(m.id)
      if (!w) return
      this.waiting.delete(m.id)
      if (m.error) w.fail(new RpcError(m.error.message ?? pretty(m.error)))
      else w.ok(m.result)
    })
  }
  request<T = any>(method: string, params?: Json): Promise<T> {
    const id = this.next++
    return new Promise<T>((ok, fail) => {
      this.waiting.set(id, { ok, fail })
      this.write({ id, method, params })
    })
  }
  write(o: Json): void {
    this.child.stdin.write(`${JSON.stringify(o)}\n`)
  }
  close(why: string): void {
    for (const w of this.waiting.values()) w.fail(new RpcError(why, true))
    this.waiting.clear()
  }
}

async function initialize(rpc: Rpc): Promise<void> {
  await rpc.request('initialize', { clientInfo: CLIENT, capabilities: { experimentalApi: true } })
  rpc.write({ method: 'initialized' })
}

// ─── Presentation ──────────────────────────────────────────────────────────

/** Codex wraps everything in `"…\pwsh.exe" -Command "…"`. Its own parse gives
 *  the inner command; use it only when it is the whole command. */
export function innerCommand(command: string, actions: Json[] | null | undefined): string {
  const inner = actions?.length === 1 ? actions[0].command : null
  if (typeof inner !== 'string' || !inner) return command
  const wrapped = /^"?[^"]*?(?:pwsh|powershell|bash|zsh|sh|cmd)(?:\.exe)?"?\s+(?:-\S+\s+)*(?:-Command|-lc|-c|\/c)\s+(["']?)([\s\S]*)\1$/i.exec(command)
  if (!wrapped) return command
  const squash = (s: string): string => s.replace(/[\s\\"'`]/g, '')
  return squash(wrapped[2]) === squash(inner) ? inner : command
}

function describeCommand(cwd: string, item: Json): { tool: 'command' | 'read' | 'search'; title: string; input: string } {
  const actions: Json[] = item.commandActions ?? []
  const input = innerCommand(String(item.command ?? ''), actions)
  const only = actions.length === 1 ? actions[0] : null
  if (only?.type === 'read') return { tool: 'read', title: `Read ${showPath(cwd, only.path ?? only.name)}`, input }
  if (only?.type === 'search' && only.query)
    return { tool: 'search', title: `Search for ${oneLine(only.query, 60)}${only.path ? ` in ${showPath(cwd, only.path)}` : ''}`, input }
  if (only?.type === 'listFiles') return { tool: 'search', title: `List ${only.path ? showPath(cwd, only.path) : 'files'}`, input }
  return { tool: 'command', title: `Run ${oneLine(input)}`, input }
}

function changesDiff(cwd: string, changes: Json[]): string {
  return cap(
    changes
      .map((c) => {
        const path = showPath(cwd, c.path)
        const diff = String(c.diff ?? '')
        // Adds and deletes carry the bare file content, updates carry hunks.
        if (/^(@@|--- )/m.test(diff)) return withHeader(path, diff.endsWith('\n') ? diff : `${diff}\n`)
        if (c.kind?.type === 'add') return unifiedDiff(path, null, diff)
        if (c.kind?.type === 'delete') return unifiedDiff(path, diff, null)
        return diff ? withHeader(path, `${diff}\n`) : ''
      })
      .join(''),
    30_000,
    10_000
  )
}
function changesTitle(cwd: string, changes: Json[]): string {
  const c = changes[0]
  if (!c) return 'Edit files'
  const verb = c.kind?.type === 'add' ? 'Create' : c.kind?.type === 'delete' ? 'Delete' : 'Edit'
  if (changes.length === 1) return `${verb} ${showPath(cwd, c.path)}`
  return `Edit ${changes.length} files`
}

const windowLabel = (mins: number | null): string => {
  if (!mins) return 'Limit'
  if (mins === 10_080) return 'Week'
  if (mins % 1440 === 0) return mins === 1440 ? 'Day' : `${mins / 1440}d`
  return mins >= 60 ? `${Math.round(mins / 60)}h` : `${mins}m`
}
function usageWindows(snapshot: Json | null | undefined): UsageWindow[] {
  return [snapshot?.primary, snapshot?.secondary].flatMap((w) =>
    w ? [{ label: windowLabel(w.windowDurationMins), usedPct: clampPct(w.usedPercent), resetsAt: toMs(w.resetsAt) }] : []
  )
}

const mcpText = (r: Json | null | undefined): string =>
  (r?.content ?? []).map((c: Json) => c?.text ?? (c?.type === 'image' ? '[image]' : pretty(c))).join('\n')

const ERROR_HINT: Record<string, string> = {
  usageLimitExceeded: 'Your ChatGPT plan has hit its Codex limit.',
  unauthorized: 'Codex is signed out. Reconnect it in Settings.',
  contextWindowExceeded: 'This conversation no longer fits in the model. Clear the chat to start fresh.'
}

// ─── Adapter ───────────────────────────────────────────────────────────────

interface PendingApproval {
  rpcId: RpcId
  method: string
  params: Json
  questions?: Question[]
}

class CodexAdapter implements Adapter {
  readonly canSteer = true
  private readonly opts: AdapterOptions
  private readonly host: AdapterHost
  private readonly cards: ToolCards
  private readonly stderr = new Tail()
  private child: ChildProcessWithoutNullStreams | null = null
  private rpc: Rpc | null = null
  private ready: Promise<void> | null = null
  private threadId: string | null = null
  private turnId: string | null = null
  private endedTurn: string | null = null
  private inTurn = false
  private stopping = false
  private stopTimer: NodeJS.Timeout | null = null
  /** What the thread started with, to go back to when a pick is cleared. */
  private defaults: { model: string | null; effort: string | null } = { model: null, effort: null }
  private lastError = ''
  /** Commands still running. One left open when its turn ends is a background
   *  terminal, and completes whenever it exits. */
  private readonly commands = new Set<string>()
  private readonly texts = new Map<string, { kind: 'text' | 'thinking'; ts: number; part: number }>()
  private readonly approvals = new Map<string, PendingApproval>()
  /** Exact commands allowed for this session, for requests where Codex offers
   *  only a permanent rule and not a session one. */
  private readonly allowed = new Set<string>()

  constructor(opts: AdapterOptions, host: AdapterHost) {
    this.opts = { ...opts }
    this.host = host
    this.cards = new ToolCards(host)
  }

  get background(): boolean {
    return this.commands.size > 0
  }

  async send(text: string, images: ImageRef[]): Promise<void> {
    const input: Json[] = images.map((i) => ({ type: 'localImage', path: i.path }))
    if (text) input.push({ type: 'text', text, text_elements: [] })
    await this.ensureThread()
    if (this.turnId && !this.stopping) {
      try {
        await this.rpc!.request('turn/steer', { threadId: this.threadId, expectedTurnId: this.turnId, input })
        return
      } catch (e) {
        // The turn ended under us, or is of a kind that takes no input. Only
        // the first can be retried as a new turn.
        if ((e as RpcError).gone || this.turnId) throw e
      }
    }
    const { approvalPolicy, sandboxPolicy } = POLICY[this.opts.autonomy]
    const model = this.opts.model ?? this.defaults.model
    const effort = this.opts.effort ?? (this.opts.model ? null : this.defaults.effort)
    const r = await this.rpc!.request('turn/start', {
      threadId: this.threadId,
      input,
      cwd: this.opts.cwd,
      approvalPolicy,
      sandboxPolicy,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {})
    })
    // turn/started usually got here first, and a very short turn may even be
    // over by now.
    const id: string = r.turn.id
    if (this.turnId || this.endedTurn === id) return
    this.beginTurn()
    this.turnId = id
  }

  async interrupt(): Promise<void> {
    const { child, rpc } = this
    if (!child || !this.inTurn) return
    this.stopping = true
    this.host.activity('Stopping')
    this.dropApprovals()
    this.stopTimer = setTimeout(() => {
      if (this.child === child && this.stopping) killTree(child.pid)
    }, 8000)
    await rpc?.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }).catch(() => {})
  }

  answer(approvalId: string, answer: ApprovalAnswer): void {
    const p = this.approvals.get(approvalId)
    if (!p) return
    this.approvals.delete(approvalId)
    const { method, params } = p
    const yes = answer.decision !== 'deny'
    const session = answer.decision === 'allow-session'
    const reply = (result: Json): void => this.rpc?.write({ id: p.rpcId, result })
    if (yes) this.cards.restartClock(params.itemId)

    if (method === 'item/tool/requestUserInput') {
      const answers: Json = {}
      if (yes) for (const q of p.questions ?? []) answers[q.id] = { answers: answer.answers?.[q.id] ?? [] }
      reply({ answers })
    } else if (method === 'item/permissions/requestApproval') {
      reply({ permissions: yes ? params.permissions : {}, scope: session ? 'session' : 'turn' })
    } else if (method === 'mcpServer/elicitation/request') {
      reply({ action: yes ? 'accept' : 'decline', content: yes ? {} : null, _meta: yes && session ? { persist: 'session' } : null })
    } else if (yes) {
      let decision = 'accept'
      if (session) {
        if (this.offersSession(params)) decision = 'acceptForSession'
        else if (params.command) this.allowed.add(params.command)
      }
      reply({ decision })
    } else reply({ decision: 'decline' })

    const why = answer.message?.trim()
    if (!yes && why && this.turnId)
      void this.rpc
        ?.request('turn/steer', {
          threadId: this.threadId,
          expectedTurnId: this.turnId,
          input: [{ type: 'text', text: why, text_elements: [] }]
        })
        .catch(() => {})
  }

  /** Every knob is sent with each turn, so the next one picks this up. */
  configure(next: Pick<AdapterOptions, 'model' | 'effort' | 'autonomy'>): void {
    Object.assign(this.opts, { model: next.model, effort: next.effort, autonomy: next.autonomy })
  }

  dispose(): void {
    const child = this.child
    this.detach('disposed')
    killTreeSync(child?.pid)
  }

  // ── process ──

  private ensureThread(): Promise<void> {
    if (this.ready) return this.ready
    this.ready = this.start().catch((e: Error) => {
      const child = this.child
      const tail = this.stderr.value
      this.detach(e.message)
      killTree(child?.pid)
      throw new Error(`Could not start Codex: ${tail || e.message}`)
    })
    return this.ready
  }

  private async start(): Promise<void> {
    const { binary, cwd, channel } = this.opts
    const env = { ...this.opts.env }
    const args = ['app-server']
    if (channel) {
      // TOML literal strings: single quotes survive every launcher.
      const set = (key: string, value: string | number): number =>
        args.push('-c', `mcp_servers.${CHANNEL_NAME}.${key}=${typeof value === 'string' ? `'${value}'` : value}`)
      set('url', channel.url)
      set('bearer_token_env_var', CHANNEL_TOKEN_VAR)
      set('tool_timeout_sec', CHANNEL_TIMEOUT_SEC)
      set('default_tools_approval_mode', 'approve')
      env[CHANNEL_TOKEN_VAR] = channel.token
    }
    this.stderr.clear()
    const child = spawnCli(binary, args, { cwd, env })
    this.child = child
    const rpc = new Rpc(child, (method, params, id) => {
      if (this.child !== child) return
      if (id !== undefined) this.onRequest(id, method, params)
      else this.onNotification(method, params)
    })
    this.rpc = rpc
    child.stderr.setEncoding('utf8').on('data', (d: string) => this.stderr.push(d))
    child.on('error', (e) => rpc.close(e.message))
    child.on('close', (code) => {
      if (this.child !== child) return
      rpc.flush()
      // Before the thread exists the failure belongs to send(), which is waiting.
      if (this.threadId) this.onExit(code)
      else rpc.close(this.stderr.value || `it exited with code ${code}`)
    })
    await initialize(rpc)

    const { approvalPolicy, sandbox } = POLICY[this.opts.autonomy]
    const base = {
      cwd,
      approvalPolicy,
      sandbox,
      ...(this.opts.model ? { model: this.opts.model } : {}),
      ...(channel ? { developerInstructions: channel.instructions() } : {})
    }
    let r: Json | null = null
    if (this.opts.sessionId) {
      try {
        r = await rpc.request('thread/resume', { ...base, threadId: this.opts.sessionId, excludeTurns: true })
      } catch (e) {
        if ((e as RpcError).gone) throw e
        notice(this.host, 'warn', 'Codex no longer has the earlier conversation, so this is a fresh start. It cannot see the messages above.')
      }
    }
    r ??= await rpc.request<Json>('thread/start', base)
    this.threadId = r!.thread.id
    if (!this.opts.model) this.defaults = { model: r!.model ?? null, effort: r!.reasoningEffort ?? null }
    if (this.threadId !== this.opts.sessionId) {
      this.opts.sessionId = this.threadId
      this.host.session(this.threadId!)
    }
  }

  private detach(why: string): void {
    this.child = null
    this.rpc?.close(why)
    this.rpc = null
    this.ready = null
    this.threadId = null
    this.turnId = null
    this.inTurn = false
    this.stopping = false
    if (this.stopTimer) clearTimeout(this.stopTimer)
    this.stopTimer = null
    this.commands.clear()
    this.texts.clear()
    this.dropApprovals()
  }

  private dropApprovals(): void {
    for (const id of this.approvals.keys()) this.host.approvalGone(id)
    this.approvals.clear()
  }

  private onExit(code: number | null): void {
    const { inTurn, stopping } = this
    const why = this.stderr.value
    this.detach('Codex exited')
    this.cards.closeAll(stopping ? 'Stopped.' : 'Codex exited before this finished.')
    // exited() also ends the running turn, so no turnEnded() here.
    this.host.exited(stopping || (code === 0 && !inTurn) ? null : why || `Codex exited unexpectedly (code ${code}).`)
  }

  private beginTurn(): void {
    if (this.inTurn) return
    this.inTurn = true
    this.lastError = ''
    this.host.turnStarted()
    this.host.activity('Thinking')
  }

  private endTurn(outcome: 'done' | 'stopped' | 'error'): void {
    if (!this.inTurn) return
    this.inTurn = false
    this.stopping = false
    this.turnId = null
    if (this.stopTimer) clearTimeout(this.stopTimer)
    this.stopTimer = null
    this.texts.clear()
    this.dropApprovals()
    this.cards.closeAll(outcome === 'stopped' ? 'Stopped.' : 'Did not finish.')
    this.host.activity(null)
    this.host.turnEnded(outcome)
  }

  // ── notifications ──

  private onNotification(method: string, p: Json): void {
    if (method === 'account/rateLimits/updated') {
      const windows = usageWindows(p.rateLimits)
      // Other limit ids (per-model side quotas) would overwrite the main gauge.
      if (windows.length && (p.rateLimits.limitId ?? 'codex') === 'codex') this.host.usage(windows)
      return
    }
    // Codex subagents run as threads on this same connection.
    if (p.threadId && this.threadId && p.threadId !== this.threadId) return
    switch (method) {
      case 'turn/started':
        this.beginTurn()
        this.turnId = p.turn.id
        return
      case 'turn/completed': {
        const { status, error } = p.turn
        if (this.turnId && p.turn.id !== this.turnId) return
        this.endedTurn = p.turn.id
        const stopped = status === 'interrupted' || this.stopping
        if (status === 'failed' && !stopped) this.sayError(error)
        this.endTurn(stopped ? 'stopped' : status === 'failed' ? 'error' : 'done')
        return
      }
      case 'item/started':
        return this.onItem(p.item, false)
      case 'item/completed':
        return this.onItem(p.item, true)
      case 'item/agentMessage/delta':
        return this.onText(p.itemId, 'text', p.delta)
      case 'item/reasoning/summaryTextDelta':
        return this.onText(p.itemId, 'thinking', p.delta, p.summaryIndex)
      case 'item/commandExecution/outputDelta':
        return this.cards.output(p.itemId, p.delta)
      case 'turn/plan/updated':
        return this.onPlan(p)
      case 'thread/tokenUsage/updated': {
        const { last, modelContextWindow } = p.tokenUsage
        if (modelContextWindow) this.host.contextPct(clampPct((last.totalTokens / modelContextWindow) * 100))
        return
      }
      case 'error':
        if (p.willRetry) this.host.activity('Reconnecting')
        else this.lastError = p.error?.message ?? ''
        return
      case 'serverRequest/resolved':
        // Still listed means Codex withdrew it; our own answers remove it first.
        for (const [id, a] of this.approvals)
          if (a.rpcId === p.requestId) {
            this.approvals.delete(id)
            this.host.approvalGone(id)
          }
        return
      case 'warning':
        return notice(this.host, 'warn', p.message)
    }
  }

  private sayError(error: Json | null): void {
    const info = error?.codexErrorInfo
    const hint = typeof info === 'string' ? ERROR_HINT[info] : undefined
    const message = error?.message || this.lastError
    notice(this.host, 'error', [hint, message].filter(Boolean).join(' ') || 'Codex hit an error and stopped.')
  }

  private onText(id: string, kind: 'text' | 'thinking', delta: string, part = 0): void {
    if (!delta) return
    const known = this.texts.get(id)
    if (!known) {
      const ts = Date.now()
      this.texts.set(id, { kind, ts, part })
      this.host.item({ id, ts, kind, text: delta, streaming: true })
      this.host.activity(kind === 'text' ? 'Writing' : 'Thinking')
      return
    }
    this.host.delta(id, part !== known.part ? `\n\n${delta}` : delta)
    known.part = part
  }

  private onPlan(p: Json): void {
    const input = (p.plan ?? [])
      .map((s: Json) => `[${s.status === 'completed' ? 'x' : s.status === 'inProgress' ? '~' : ' '}] ${s.step}`)
      .join('\n')
    this.host.item({ id: `plan-${p.turnId}`, ts: Date.now(), kind: 'tool', tool: 'todo', title: 'Update the to-do list', input, status: 'ok' })
  }

  private onItem(item: Json, done: boolean): void {
    const { cwd } = this.opts
    const { id } = item
    const known = this.cards.get(id) !== undefined
    const failed = item.status === 'failed' || item.success === false
    const status = item.status === 'declined' ? 'denied' : failed ? 'error' : 'ok'
    const settle = (output?: string): void => {
      this.cards.finish(id, { status, ...(output !== undefined ? { output } : {}), ...(item.durationMs != null ? { durationMs: item.durationMs } : {}) })
      if (this.inTurn) this.host.activity('Thinking')
    }
    switch (item.type) {
      case 'agentMessage':
      case 'plan':
      case 'reasoning': {
        if (!done) return
        const kind = item.type === 'reasoning' ? 'thinking' : 'text'
        const text: string = kind === 'thinking' ? (item.summary ?? []).join('\n\n') : (item.text ?? '')
        const seen = this.texts.get(id)
        this.texts.delete(id)
        if (text.trim() || seen) this.host.item({ id, ts: seen?.ts ?? Date.now(), kind, text })
        return
      }
      case 'commandExecution':
        if (done) this.commands.delete(id)
        else this.commands.add(id)
        if (!known) this.cards.start(id, describeCommand(cwd, item))
        if (done) settle(item.aggregatedOutput ?? '')
        return
      case 'fileChange': {
        const changes: Json[] = item.changes ?? []
        const card = { tool: 'edit' as const, title: changesTitle(cwd, changes), diff: changesDiff(cwd, changes) }
        if (!known) this.cards.start(id, card)
        if (done) this.cards.finish(id, { status, ...card })
        return
      }
      case 'mcpToolCall':
        if (!known) this.cards.start(id, mcpCard(item.server, String(item.tool), item.arguments ?? {}))
        if (done) settle(item.error?.message ?? mcpText(item.result))
        return
      case 'dynamicToolCall':
        if (!known) this.cards.start(id, { tool: 'other', title: item.tool, input: pretty(item.arguments ?? {}) })
        if (done) settle(mcpText({ content: item.contentItems ?? [] }))
        return
      case 'webSearch': {
        const a = item.action ?? {}
        const query = item.query || a.query || a.queries?.[0]
        const title = a.url ? `Fetch ${oneLine(String(a.url).replace(/^https?:\/\//, ''))}` : query ? `Search the web for ${oneLine(query)}` : 'Search the web'
        if (!known) this.cards.start(id, { tool: 'web', title })
        // The query is often only known at the end.
        if (done) this.cards.finish(id, { status: 'ok', title })
        return
      }
      case 'collabAgentToolCall':
        if (!known) this.cards.start(id, { tool: 'agent', title: item.prompt ? `Subagent: ${oneLine(item.prompt)}` : `Subagent: ${item.tool}`, input: item.prompt ?? undefined })
        if (done) settle()
        return
      case 'imageView':
        if (!known) this.cards.start(id, { tool: 'read', title: `Look at ${showPath(cwd, item.path)}` })
        if (done) settle()
        return
      case 'imageGeneration':
        if (!known) this.cards.start(id, { tool: 'other', title: 'Create an image' })
        if (done) settle(item.savedPath ?? '')
        return
      case 'contextCompaction':
        if (done) notice(this.host, 'info', 'The conversation got long, so Codex summarized the earlier part.')
        else this.host.activity('Compacting the conversation')
    }
  }

  // ── approvals ──

  private offersSession(params: Json): boolean {
    return !params.availableDecisions || params.availableDecisions.includes('acceptForSession')
  }

  private onRequest(rpcId: RpcId, method: string, p: Json): void {
    const id = `codex-${rpcId}-${newId('a')}`
    const { cwd } = this.opts
    let req: Omit<ApprovalRequest, 'agentId' | 'ts' | 'id'> | null = null
    let questions: Question[] | undefined

    if (method === 'item/commandExecution/requestApproval') {
      const command = String(p.command ?? '')
      const net = p.networkApprovalContext
      if (!net && this.allowed.has(command)) return this.rpc?.write({ id: rpcId, result: { decision: 'accept' } })
      req = net
        ? { kind: 'tool', title: `Allow network access to ${net.host ?? 'a server'}`, body: command || pretty(net), canRemember: this.offersSession(p) }
        : { kind: 'command', title: 'Run a command', body: command, canRemember: true }
    } else if (method === 'item/fileChange/requestApproval') {
      const card = this.cards.get(p.itemId)
      req = {
        kind: 'edit',
        title: card?.title ?? 'Edit files',
        body: p.grantRoot ? `Allow writes under ${p.grantRoot}` : (card?.title ?? 'Edit files'),
        diff: card?.diff || undefined,
        canRemember: true
      }
    } else if (method === 'item/permissions/requestApproval') {
      req = { kind: 'tool', title: 'Give Codex more access', body: pretty(p.permissions), canRemember: true }
    } else if (method === 'item/tool/requestUserInput') {
      questions = (p.questions ?? []).map(
        (q: Json): Question => ({
          id: q.id,
          header: q.header || undefined,
          question: q.question,
          options: q.options ?? [],
          multi: false,
          allowOther: q.isOther || !q.options?.length
        })
      )
      req = { kind: 'question', title: 'A question for you', body: '', canRemember: false, questions }
    } else if (method === 'mcpServer/elicitation/request') {
      // Codex asks for MCP tool consent through an elicitation. Any other one
      // is a server's own form, which this app has no screen for.
      if (p._meta?.codex_approval_kind === 'mcp_tool_call') {
        const params = p._meta.tool_params_display ?? p._meta.tool_params
        req = {
          kind: 'tool',
          title: p.message || `Use ${p.serverName}`,
          body: params ? pretty(params) : p.message,
          canRemember: [p._meta.persist].flat().includes('session')
        }
      } else {
        this.rpc?.write({ id: rpcId, result: { action: 'decline', content: null, _meta: null } })
        notice(this.host, 'warn', `${p.serverName} asked for input AgentLoca cannot show, so it was declined: ${p.message}`)
        return
      }
    }
    if (!req) {
      this.rpc?.write({ id: rpcId, error: { code: -32601, message: `AgentLoca does not handle ${method}` } })
      return
    }
    if (p.reason) req.reason = p.reason
    if (p.cwd && isAbsolute(p.cwd) && p.cwd !== cwd && req.kind === 'command' && showPath(cwd, p.cwd) !== '.')
      req.reason = [req.reason, `In ${showPath(cwd, p.cwd)}`].filter(Boolean).join(' · ')
    this.approvals.set(id, { rpcId, method, params: p, questions })
    this.host.approval({ id, ...req })
  }
}

// ─── Probe ─────────────────────────────────────────────────────────────────

async function interrogate(binary: string, env: NodeJS.ProcessEnv): Promise<{ account: Json | null; models: Json[]; limits: Json | null }> {
  const out: { account: Json | null; models: Json[]; limits: Json | null } = { account: null, models: [], limits: null }
  let child: ChildProcessWithoutNullStreams
  try {
    child = spawnCli(binary, ['app-server'], { env })
  } catch {
    return out
  }
  const rpc = new Rpc(child, (method, _p, id) => {
    if (id !== undefined) rpc.write({ id, error: { code: -32601, message: `Unsupported: ${method}` } })
  })
  child.on('error', (e) => rpc.close(e.message))
  child.on('close', () => rpc.close('exited'))
  const timer = setTimeout(() => rpc.close('timeout'), 12_000)
  try {
    await initialize(rpc)
    await Promise.all([
      rpc.request('account/read', { refreshToken: false }).then((r) => (out.account = r?.account ?? null), () => {}),
      rpc.request('model/list', {}).then((r) => (out.models = r?.data ?? []), () => {}),
      rpc.request('account/rateLimits/read').then((r) => (out.limits = r?.rateLimitsByLimitId?.codex ?? r?.rateLimits ?? null), () => {})
    ])
  } catch {
    /* whatever answered is still useful */
  }
  clearTimeout(timer)
  killTree(child.pid)
  return out
}

const PLAN: Record<string, string> = {
  free: 'ChatGPT Free',
  go: 'ChatGPT Go',
  plus: 'ChatGPT Plus',
  pro: 'ChatGPT Pro',
  prolite: 'ChatGPT Pro Lite',
  team: 'ChatGPT Team',
  business: 'ChatGPT Business',
  enterprise: 'ChatGPT Enterprise',
  edu: 'ChatGPT Edu'
}

export const codex: ProviderModule = {
  id: 'codex',
  find: (env) =>
    findBinary(
      env,
      'AGENTLOCA_CODEX_BIN',
      [env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')],
      ['codex.exe', 'codex.cmd']
    ),
  async probe(binary, env): Promise<ProbeResult> {
    const [version, status, info] = await Promise.all([
      versionOf(binary, env),
      runOnce(binary, ['login', 'status'], env),
      interrogate(binary, env)
    ])
    const signedIn = info.account !== null || (status.code === 0 && !/not logged in/i.test(status.stdout + status.stderr))
    const { type, planType } = info.account ?? {}
    return {
      version,
      signedIn,
      plan: type === 'apiKey' ? 'API key' : planType ? (PLAN[planType] ?? `ChatGPT ${planType}`) : null,
      models: info.models
        .filter((m) => !m.hidden)
        .map((m) => ({
          id: m.model ?? m.id,
          label: m.displayName ?? m.id,
          hint: m.description || undefined,
          efforts: (m.supportedReasoningEfforts ?? []).map((e: Json) => e.reasoningEffort),
          defaultEffort: m.defaultReasoningEffort || undefined,
          isDefault: m.isDefault || undefined,
          older: Boolean(m.upgrade) || undefined
        })),
      usage: usageWindows(info.limits),
      error: status.timedOut ? 'Codex did not answer in time.' : null
    }
  },
  create: (opts, host) => new CodexAdapter(opts, host),
  installCommand: 'irm https://chatgpt.com/codex/install.ps1 | iex',
  loginArgs: ['login'],
  apiKeyVars: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL']
}
