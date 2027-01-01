import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import type {
  ApprovalAnswer,
  ApprovalRequest,
  Autonomy,
  ImageRef,
  ModelOption,
  Question,
  UsageWindow
} from '../../shared/types.ts'
import type { Adapter, AdapterHost, AdapterOptions, ProbeResult, ProviderModule } from './adapter.ts'
import { CHANNEL_NAME, CHANNEL_TOKEN_VAR } from './adapter.ts'
import type { Card } from './format.ts'
import { ToolCards, clampPct, doing, mcpCard, newId, notice, oneLine, pretty, showPath, toMs, unifiedDiff, withHeader } from './format.ts'
import { CHANNEL_TIMEOUT_SEC, Tail, findBinary, killTree, killTreeSync, put, readLines, runOnce, spawnCli, versionOf } from './proc.ts'

/**
 * Claude Code over its bidirectional stream-json protocol, the one the Agent
 * SDK speaks: user messages and control requests in on stdin, events out on
 * stdout, one process for the whole conversation.
 */
const BASE_ARGS = [
  '-p',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--include-partial-messages',
  '--permission-prompt-tool',
  'stdio'
]

type Json = Record<string, any>

// Full send is the hub auto-accepting, not a CLI bypass flag, so the dial works
// mid-turn and the user's own deny rules still count.
const modeFor = (a: Autonomy): string => (a === 'ask' ? 'manual' : 'acceptEdits')

/** What a resume says when the saved session no longer exists. */
const GONE = /No conversation found/i
const REJECTED = /^The user doesn't want to proceed with this tool use/

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
}

// ─── Tool presentation ─────────────────────────────────────────────────────

function readText(path: string): string | null {
  try {
    if (!existsSync(path) || statSync(path).size > 2_000_000) return null
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/** What an edit tool is about to do, diffed against the file on disk so the
 *  line numbers are real. */
function editDiff(cwd: string, name: string, input: Json): string {
  const shown = showPath(cwd, input.file_path)
  const current = typeof input.file_path === 'string' ? readText(resolve(cwd, input.file_path)) : null
  if (name === 'Write') return unifiedDiff(shown, current, String(input.content ?? ''))
  const edits: Json[] = Array.isArray(input.edits) ? input.edits : [input]
  const crlf = current?.includes('\r\n')
  let next = crlf ? current!.replaceAll('\r\n', '\n') : current
  const before = next
  for (const e of edits) {
    const from = String(e.old_string ?? '').replaceAll('\r\n', '\n')
    const to = String(e.new_string ?? '').replaceAll('\r\n', '\n')
    if (next === null || (from && !next.includes(from))) {
      next = null
      break
    }
    if (!from) next = to
    else next = e.replace_all ? next.split(from).join(to) : next.replace(from, () => to)
  }
  if (next !== null) return unifiedDiff(shown, before, next)
  return edits.map((e) => unifiedDiff(shown, String(e.old_string ?? ''), String(e.new_string ?? ''))).join('')
}

export function describeTool(cwd: string, name: string, input: Json): Card {
  const path = showPath(cwd, input.file_path ?? input.notebook_path ?? input.path)
  switch (name) {
    case 'Bash':
    case 'PowerShell': {
      const command = String(input.command ?? '')
      return { tool: 'command', title: `Run ${oneLine(command)}`, input: command }
    }
    case 'Read': {
      const from = Number(input.offset) || 0
      const lines = input.limit ? ` (lines ${from || 1}-${(from || 1) + Number(input.limit) - 1})` : ''
      return { tool: 'read', title: `Read ${path}${lines}` }
    }
    case 'Write': {
      const exists = typeof input.file_path === 'string' && existsSync(resolve(cwd, input.file_path))
      return { tool: 'edit', title: `${exists ? 'Write' : 'Create'} ${path}`, diff: editDiff(cwd, name, input) }
    }
    case 'Edit':
    case 'MultiEdit':
      return { tool: 'edit', title: `Edit ${path}`, diff: editDiff(cwd, name, input) }
    case 'NotebookEdit':
      return { tool: 'edit', title: `Edit ${path}`, input: String(input.new_source ?? '') }
    case 'Glob':
      return { tool: 'search', title: `Find ${oneLine(String(input.pattern ?? 'files'))}` }
    case 'Grep': {
      const where = input.path ? ` in ${path}` : input.glob ? ` in ${input.glob}` : ''
      return { tool: 'search', title: `Search for ${oneLine(String(input.pattern ?? ''), 60)}${where}` }
    }
    case 'WebSearch':
      return { tool: 'web', title: `Search the web for ${oneLine(String(input.query ?? ''))}` }
    case 'WebFetch':
      return { tool: 'web', title: `Fetch ${oneLine(String(input.url ?? '').replace(/^https?:\/\//, ''))}` }
    case 'Task':
    case 'Agent':
      return {
        tool: 'agent',
        title: `Subagent: ${oneLine(String(input.description ?? input.subagent_type ?? 'working'))}`,
        input: String(input.prompt ?? '')
      }
    case 'TodoWrite':
      return {
        tool: 'todo',
        title: 'Update the to-do list',
        input: (Array.isArray(input.todos) ? input.todos : [])
          .map((t: Json) => `[${t.status === 'completed' ? 'x' : t.status === 'in_progress' ? '~' : ' '}] ${t.content}`)
          .join('\n')
      }
    case 'AskUserQuestion':
      return { tool: 'other', title: 'Ask you a question' }
    case 'ExitPlanMode':
      return { tool: 'other', title: 'Propose a plan', input: String(input.plan ?? '') }
    case 'EnterPlanMode':
      return { tool: 'other', title: 'Switch to planning' }
    case 'Skill':
      return { tool: 'other', title: `Use skill ${input.skill ?? ''}`.trim(), input: input.args ? String(input.args) : undefined }
    case 'ToolSearch':
      return { tool: 'other', title: 'Look up tools', input: String(input.query ?? '') }
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
  if (mcp) return mcpCard(mcp[1], mcp[2], input)
  return {
    tool: 'other',
    title: name.replace(/([a-z])([A-Z])/g, '$1 $2'),
    input: Object.keys(input).length ? pretty(input) : undefined
  }
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : pretty(content)
  return content
    .map((b: Json) => (b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : b.type === 'tool_reference' ? b.tool_name : ''))
    .filter(Boolean)
    .join('\n')
}

const WINDOW_LABEL: Record<string, string> = {
  five_hour: '5h',
  seven_day: 'Week',
  seven_day_opus: 'Week, Opus',
  seven_day_sonnet: 'Week, Sonnet'
}
function usageWindows(from: Json | null | undefined, scale: number): UsageWindow[] {
  return Object.keys(WINDOW_LABEL).flatMap((k) => {
    const w = from?.[k]
    if (typeof w?.utilization !== 'number') return []
    return [{ label: WINDOW_LABEL[k], usedPct: clampPct(w.utilization * scale), resetsAt: toMs(w.resetsAt ?? w.resets_at) }]
  })
}

// ─── Adapter ───────────────────────────────────────────────────────────────

interface Block {
  type: string
  itemId: string
  ts: number
  shown: boolean
  done: boolean
}
interface PendingApproval {
  request: Json
  questions?: Question[]
}

class ClaudeAdapter implements Adapter {
  readonly canSteer = true
  background = false
  private readonly opts: AdapterOptions
  private readonly host: AdapterHost
  private readonly cards: ToolCards
  private readonly stderr = new Tail()
  private child: ChildProcessWithoutNullStreams | null = null
  private inTurn = false
  private stopping = false
  private stopTimer: NodeJS.Timeout | null = null
  /** Sent since spawn, before the CLI proved the session loaded. Replayed if
   *  the resume turns out to be impossible. */
  private unproven: string[] | null = null
  private restartWhenIdle = false
  private messageId = ''
  private blocks: Block[] = []
  private lastUsage: Json | null = null
  private syntheticError = ''
  private readonly approvals = new Map<string, PendingApproval>()
  private readonly denied = new Set<string>()
  private readonly control = new Map<string, (r: Json) => void>()

  constructor(opts: AdapterOptions, host: AdapterHost) {
    this.opts = { ...opts }
    this.host = host
    this.cards = new ToolCards(host)
  }

  async send(text: string, images: ImageRef[]): Promise<void> {
    const content: Json[] = images.map((img) => ({
      type: 'image',
      source: {
        type: 'base64',
        media_type: MIME[extname(img.path).toLowerCase()] ?? 'image/png',
        data: readFileSync(img.path).toString('base64')
      }
    }))
    if (text) content.push({ type: 'text', text })
    if (!this.child) await this.start()
    const line = JSON.stringify({ type: 'user', message: { role: 'user', content } })
    this.unproven?.push(line)
    this.write(line)
    this.beginTurn()
  }

  async interrupt(): Promise<void> {
    const child = this.child
    if (!child || !this.inTurn) return
    this.stopping = true
    this.host.activity('Stopping')
    this.dropApprovals()
    // cancel_queued: a message steered in just before Stop must not start a
    // turn of its own right after it.
    void this.ask({ subtype: 'interrupt', cancel_queued: true })
    this.stopTimer = setTimeout(() => {
      if (this.child === child && this.stopping) killTree(child.pid)
    }, 8000)
  }

  answer(approvalId: string, answer: ApprovalAnswer): void {
    const p = this.approvals.get(approvalId)
    if (!p) return
    this.approvals.delete(approvalId)
    const { request, questions } = p
    let response: Json
    if (answer.decision === 'deny') {
      this.denied.add(request.tool_use_id)
      response = { behavior: 'deny', message: answer.message?.trim() || 'The user said no to this. Ask what they want instead, or carry on without it.' }
    } else {
      let updatedInput = request.input
      if (questions) {
        const answers: Record<string, string> = {}
        for (const q of questions) answers[q.question] = (answer.answers?.[q.id] ?? []).join(', ')
        updatedInput = { ...request.input, answers }
      }
      response = { behavior: 'allow', updatedInput }
      if (answer.decision === 'allow-session' && request.permission_suggestions?.length)
        response.updatedPermissions = request.permission_suggestions
      this.cards.restartClock(request.tool_use_id)
    }
    this.reply(approvalId, response)
  }

  configure(next: Pick<AdapterOptions, 'model' | 'effort' | 'autonomy'>): void {
    const prev = { ...this.opts }
    Object.assign(this.opts, { model: next.model, effort: next.effort, autonomy: next.autonomy })
    if (!this.child) return
    const live = async (request: Json): Promise<void> => {
      const r = await this.ask(request)
      if (r.subtype !== 'success') this.restartSoon()
    }
    if (modeFor(prev.autonomy) !== modeFor(next.autonomy))
      void live({ subtype: 'set_permission_mode', mode: modeFor(next.autonomy) })
    if (prev.model !== next.model) void live({ subtype: 'set_model', ...(next.model ? { model: next.model } : {}) })
    if (prev.effort !== next.effort)
      void live({ subtype: 'apply_flag_settings', settings: { effortLevel: next.effort } })
  }

  dispose(): void {
    const child = this.child
    this.detach()
    killTreeSync(child?.pid)
  }

  // ── process ──

  private start(): Promise<void> {
    const { binary, cwd, model, effort, autonomy, sessionId, channel } = this.opts
    const env = { ...this.opts.env }
    const args = [...BASE_ARGS, '--permission-mode', modeFor(autonomy)]
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
    if (sessionId) args.push('--resume', sessionId)
    if (channel) {
      const server = {
        type: 'http',
        url: channel.url,
        // Claude expands this from its environment, so the file holds no secret.
        headers: { Authorization: `Bearer \${${CHANNEL_TOKEN_VAR}}` }
      }
      const config = JSON.stringify({ mcpServers: { [CHANNEL_NAME]: server } })
      args.push('--mcp-config', put(join(channel.dir, 'claude-mcp.json'), config))
      args.push('--allowedTools', `mcp__${CHANNEL_NAME}`)
      args.push('--append-system-prompt-file', put(join(channel.dir, 'team.md'), channel.instructions()))
      env[CHANNEL_TOKEN_VAR] = channel.token
      env.MCP_TOOL_TIMEOUT ??= String(CHANNEL_TIMEOUT_SEC * 1000)
    }
    this.stderr.clear()
    this.unproven = []
    this.restartWhenIdle = false
    const child = spawnCli(binary, args, { cwd, env })
    this.child = child
    const flush = readLines(child.stdout, (line) => {
      if (this.child !== child) return
      let m: Json
      try {
        m = JSON.parse(line)
      } catch {
        return
      }
      this.onMessage(m)
    })
    child.stderr.setEncoding('utf8').on('data', (d: string) => this.stderr.push(d))
    child.on('close', (code) => {
      if (this.child !== child) return
      flush()
      if (this.child === child) this.onExit(code)
    })
    this.write(JSON.stringify({ type: 'control_request', request_id: newId('ctl'), request: { subtype: 'initialize' } }))
    return new Promise((ok, fail) => {
      child.once('spawn', ok)
      child.once('error', (e) => {
        if (this.child === child) this.detach()
        fail(new Error(`Could not start Claude: ${e.message}`))
      })
    })
  }

  private write(line: string): void {
    this.child?.stdin.write(`${line}\n`)
  }

  private ask(request: Json): Promise<Json> {
    return new Promise((res) => {
      const id = newId('ctl')
      const timer = setTimeout(() => {
        this.control.delete(id)
        res({ subtype: 'error', error: 'timeout' })
      }, 10_000)
      this.control.set(id, (r) => {
        clearTimeout(timer)
        res(r)
      })
      this.write(JSON.stringify({ type: 'control_request', request_id: id, request }))
    })
  }

  private reply(requestId: string, response: Json): void {
    this.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } }))
  }

  /** Forget the process; whatever it still says is ignored. */
  private detach(): void {
    this.child = null
    this.background = false
    this.inTurn = false
    this.stopping = false
    if (this.stopTimer) clearTimeout(this.stopTimer)
    this.stopTimer = null
    this.unproven = null
    this.blocks = []
    this.messageId = ''
    this.syntheticError = ''
    this.denied.clear()
    for (const done of this.control.values()) done({ subtype: 'error', error: 'process ended' })
    this.control.clear()
    this.dropApprovals()
  }

  private dropApprovals(): void {
    for (const id of this.approvals.keys()) this.host.approvalGone(id)
    this.approvals.clear()
  }

  private restartSoon(): void {
    if (this.inTurn) this.restartWhenIdle = true
    else this.dispose()
  }

  private onExit(code: number | null): void {
    const { inTurn, stopping } = this
    const why = this.stderr.value
    if (this.unproven?.length && GONE.test(why)) return void this.startOver()
    this.detach()
    this.cards.closeAll(stopping ? 'Stopped.' : 'Claude exited before this finished.')
    // exited() also ends the running turn, so no turnEnded() here.
    this.host.exited(stopping || (code === 0 && !inTurn) ? null : why || `Claude exited unexpectedly (code ${code}).`)
  }

  private beginTurn(): void {
    if (this.inTurn) return
    this.inTurn = true
    this.syntheticError = ''
    this.host.turnStarted()
    this.host.activity('Thinking')
  }

  // ── events ──

  private onMessage(m: Json): void {
    switch (m.type) {
      case 'system':
        return this.onSystem(m)
      case 'stream_event':
        if (!m.parent_tool_use_id) this.onStream(m.event)
        return
      case 'assistant':
        return m.parent_tool_use_id ? this.onSubagent(m) : this.onAssistant(m)
      case 'user':
        if (!m.parent_tool_use_id) this.onToolResults(m)
        return
      case 'result':
        return this.onResult(m)
      case 'rate_limit_event': {
        const info = m.rate_limit_info ?? {}
        const single = info.rateLimitType && { [info.rateLimitType]: info }
        const windows = usageWindows(info.unifiedWindows ?? single, 100)
        if (windows.length) this.host.usage(windows)
        return
      }
      case 'control_request':
        return this.onControlRequest(m)
      case 'control_cancel_request':
        if (this.approvals.delete(m.request_id)) this.host.approvalGone(m.request_id)
        return
      case 'control_response': {
        const r = m.response ?? {}
        this.control.get(r.request_id)?.(r)
        this.control.delete(r.request_id)
      }
    }
  }

  private onSystem(m: Json): void {
    if (m.subtype === 'init') {
      this.unproven = null
      if (m.session_id && m.session_id !== this.opts.sessionId) {
        this.opts.sessionId = m.session_id
        this.host.session(m.session_id)
      }
      // Also fires when a background task wakes Claude up on its own.
      this.beginTurn()
    } else if (m.subtype === 'background_tasks_changed') this.background = m.tasks?.length > 0
    else if (m.subtype === 'status' && m.status === 'compacting') this.host.activity('Compacting the conversation')
    else if (m.subtype === 'compact_boundary')
      notice(this.host, 'info', 'The conversation got long, so Claude summarized the earlier part.')
    else if (m.subtype === 'api_retry') {
      const reset = toMs(m.usage_limit?.resets_at)
      this.host.activity(
        reset ? `Waiting for the plan limit to reset at ${new Date(reset).toLocaleTimeString()}` : `Retrying (${m.attempt} of ${m.max_retries})`
      )
    }
  }

  private onStream(e: Json): void {
    if (e.type === 'message_start') {
      this.beginTurn()
      this.messageId = e.message.id
      this.blocks = []
      this.lastUsage = e.message.usage ?? null
    } else if (e.type === 'message_delta') {
      if (e.usage) this.lastUsage = { ...this.lastUsage, ...e.usage }
    } else if (e.type === 'content_block_start') {
      const b = e.content_block
      this.blocks[e.index] = {
        type: b.type,
        itemId: `${this.messageId}:${e.index}`,
        ts: Date.now(),
        shown: false,
        done: false
      }
      if (b.type === 'thinking') this.host.activity('Thinking')
      else if (b.type === 'text') this.host.activity('Writing')
      else if (b.type === 'tool_use') this.host.activity(/^(Write|Edit|MultiEdit)$/.test(b.name) ? 'Writing code' : 'Picking a tool')
    } else if (e.type === 'content_block_delta') {
      const b = this.blocks[e.index]
      const text: string | undefined = e.delta.text ?? e.delta.thinking
      if (!b || !text || (b.type !== 'text' && b.type !== 'thinking')) return
      if (b.shown) this.host.delta(b.itemId, text)
      else {
        b.shown = true
        this.host.item({ id: b.itemId, ts: b.ts, kind: b.type, text, streaming: true })
      }
    }
  }

  /** The finished form of a block. It names no index, so match it to the first
   *  unfinished streamed block of its type and reuse that id. */
  private onAssistant(m: Json): void {
    const msg = m.message ?? {}
    if (m.error || msg.model === '<synthetic>') {
      // Limit and auth errors arrive as fake assistant text and again in the
      // result. Show them once, there.
      this.syntheticError = resultText(msg.content)
      return
    }
    ;(msg.content ?? []).forEach((c: Json, i: number) => {
      if (c.type === 'tool_use') {
        const open = this.blocks.find((b) => b?.type === 'tool_use' && !b.done)
        if (open) open.done = true
        this.cards.start(c.id, describeTool(this.opts.cwd, c.name, c.input ?? {}))
        return
      }
      if (c.type !== 'text' && c.type !== 'thinking') return
      const text: string = c.text ?? c.thinking ?? ''
      const b = msg.id === this.messageId ? this.blocks.find((x) => x?.type === c.type && !x.done) : undefined
      if (b) b.done = true
      if (!text.trim() && !b?.shown) return
      this.host.item({ id: b?.itemId ?? `${m.uuid ?? newId('m')}:${i}`, ts: b?.ts ?? Date.now(), kind: c.type, text })
    })
  }

  /** Subagents work inside one tool card. Say what they are up to, no more. */
  private onSubagent(m: Json): void {
    for (const c of m.message?.content ?? [])
      if (c.type === 'tool_use') this.host.activity(`Subagent: ${doing(describeTool(this.opts.cwd, c.name, c.input ?? {}).title)}`)
  }

  private onToolResults(m: Json): void {
    const content = m.message?.content
    if (!Array.isArray(content)) return
    for (const c of content) {
      if (c.type !== 'tool_result') continue
      const card = this.cards.get(c.tool_use_id)
      if (!card) continue
      const denied = this.denied.delete(c.tool_use_id)
      const hunks = m.tool_use_result?.structuredPatch
      const end: { output?: string; diff?: string } = {}
      if (card.tool === 'edit' && !c.is_error) {
        // Claude's own patch is computed from what really changed on disk.
        if (Array.isArray(hunks) && hunks.length)
          end.diff = withHeader(
            showPath(this.opts.cwd, m.tool_use_result.filePath),
            hunks
              .map((h: Json) => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n${h.lines.join('\n')}\n`)
              .join('')
          )
      } else end.output = resultText(c.content).replace(/<\/?(tool_use_error|system-reminder)>/g, '')
      // Stopping a tool yields instructions written for the model, not the user.
      if (this.stopping && c.is_error && REJECTED.test(end.output ?? '')) end.output = 'Stopped.'
      this.cards.finish(c.tool_use_id, { status: denied ? 'denied' : c.is_error ? 'error' : 'ok', ...end })
    }
    if (this.inTurn) this.host.activity('Thinking')
  }

  private onResult(m: Json): void {
    const errors = [m.result, ...(m.errors ?? [])].filter(Boolean).join('\n')
    if (this.unproven?.length && GONE.test(`${errors}\n${this.stderr.value}`)) return void this.startOver()
    const stopped = this.stopping || String(m.terminal_reason ?? '').startsWith('aborted')
    if (this.stopTimer) clearTimeout(this.stopTimer)
    this.stopTimer = null
    this.stopping = false
    this.cards.closeAll(stopped ? 'Stopped.' : 'Did not finish.')
    const model = Object.values((m.modelUsage ?? {}) as Record<string, Json>).sort((a, b) => b.contextWindow - a.contextWindow)[0]
    const u = this.lastUsage
    if (u && model?.contextWindow) {
      const used =
        (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0)
      if (used) this.host.contextPct(clampPct((used / model.contextWindow) * 100))
    }
    const failed = !stopped && m.is_error
    if (failed) notice(this.host, 'error', errors || this.syntheticError || 'Claude hit an error and stopped.')
    if (!this.inTurn) return
    this.inTurn = false
    this.host.activity(null)
    if (this.restartWhenIdle) this.dispose()
    this.host.turnEnded(stopped ? 'stopped' : failed ? 'error' : 'done')
  }

  /** The saved session is gone (cleaned up, or another machine's). Keep the
   *  message, lose the memory, and say so. */
  private async startOver(): Promise<void> {
    const lines = this.unproven ?? []
    const child = this.child
    const { stopping } = this
    this.detach()
    killTree(child?.pid)
    this.opts.sessionId = null
    notice(this.host, 'warn', 'Claude no longer has the earlier conversation, so this is a fresh start. It cannot see the messages above.')
    if (stopping) return this.host.turnEnded('stopped')
    this.inTurn = true
    try {
      await this.start()
      for (const line of lines) this.write(line)
    } catch (e) {
      this.inTurn = false
      this.host.exited((e as Error).message)
    }
  }

  private onControlRequest(m: Json): void {
    const r = m.request ?? {}
    if (r.subtype === 'elicitation') return this.reply(m.request_id, { action: 'decline' })
    if (r.subtype !== 'can_use_tool') {
      this.write(
        JSON.stringify({
          type: 'control_response',
          response: { subtype: 'error', request_id: m.request_id, error: `AgentLoca does not handle ${r.subtype}` }
        })
      )
      return
    }
    const input: Json = r.input ?? {}
    const card = describeTool(this.opts.cwd, r.tool_name, input)
    const req: Omit<ApprovalRequest, 'agentId' | 'ts'> = {
      id: m.request_id,
      kind: 'tool',
      title: card.title,
      body: pretty(input),
      reason: r.decision_reason || undefined,
      canRemember: Boolean(r.permission_suggestions?.length)
    }
    let questions: Question[] | undefined
    if (card.tool === 'command') {
      Object.assign(req, { kind: 'command', title: 'Run a command', body: String(input.command ?? '') })
      // What the command is for beats "This command requires approval".
      req.reason = input.description || req.reason
    } else if (card.tool === 'edit') {
      req.kind = 'edit'
      req.diff = card.diff || undefined
      req.body = req.diff ? resolve(this.opts.cwd, String(input.file_path ?? '')) : pretty(input)
    } else if (r.tool_name === 'ExitPlanMode') Object.assign(req, { kind: 'plan', title: 'Approve this plan', body: String(input.plan ?? '') })
    else if (r.tool_name === 'AskUserQuestion' && Array.isArray(input.questions)) {
      questions = input.questions.map(
        (q: Json, i: number): Question => ({
          id: `q${i}`,
          header: q.header,
          question: q.question,
          options: (q.options ?? []).map((o: Json) => ({ label: o.label, description: o.description })),
          multi: Boolean(q.multiSelect),
          allowOther: true
        })
      )
      Object.assign(req, { kind: 'question', title: 'A question for you', body: '', questions, canRemember: false })
    }
    this.approvals.set(m.request_id, { request: r, questions })
    this.host.approval(req)
  }
}

// ─── Probe ─────────────────────────────────────────────────────────────────

/** Ask an idle CLI for its account, models and limits. No message is sent, so
 *  no tokens are spent. MCP servers are skipped to keep it quick. */
function interrogate(binary: string, env: NodeJS.ProcessEnv): Promise<{ init: Json | null; usage: Json | null }> {
  return new Promise((done) => {
    const out: { init: Json | null; usage: Json | null } = { init: null, usage: null }
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawnCli(binary, [...BASE_ARGS, '--strict-mcp-config', '--no-session-persistence'], { env })
    } catch {
      done(out)
      return
    }
    const finish = (): void => {
      clearTimeout(timer)
      killTree(child.pid)
      done(out)
    }
    const timer = setTimeout(finish, 12_000)
    child.on('error', finish)
    child.on('close', finish)
    let waiting = 2
    readLines(child.stdout, (line) => {
      try {
        const r = JSON.parse(line).response
        if (r?.request_id !== 'init' && r?.request_id !== 'usage') return
        out[r.request_id as 'init' | 'usage'] = r.response ?? null
        if (--waiting === 0) finish()
      } catch {
        /* not a protocol line */
      }
    })
    for (const [id, subtype] of [
      ['init', 'initialize'],
      ['usage', 'get_usage']
    ])
      child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: id, request: { subtype } })}\n`)
  })
}

export function claudeModels(list: Json[]): ModelOption[] {
  const def = list.find((m) => m.value === 'default')?.resolvedModel
  let marked = false
  return list
    .filter((m) => m.value !== 'default')
    .map((m) => {
      const isDefault = !marked && m.resolvedModel === def
      if (isDefault) marked = true
      return {
        id: m.value,
        label: m.displayName ?? m.value,
        hint: m.description || undefined,
        efforts: m.supportsEffort ? (m.supportedEffortLevels ?? []) : [],
        isDefault: isDefault || undefined,
        older: Boolean(m.overflow) || undefined
      }
    })
}

const titleCase = (s: string): string => s.replace(/\b[a-z]/g, (c) => c.toUpperCase())

export const claude: ProviderModule = {
  id: 'claude',
  find: (env) =>
    findBinary(
      env,
      'AGENTLOCA_CLAUDE_BIN',
      [env.USERPROFILE && join(env.USERPROFILE, '.local', 'bin', 'claude.exe')],
      ['claude.exe', 'claude.cmd']
    ),
  async probe(binary, env): Promise<ProbeResult> {
    const [version, status, info] = await Promise.all([
      versionOf(binary, env),
      runOnce(binary, ['auth', 'status'], env),
      interrogate(binary, env)
    ])
    let auth: Json = {}
    try {
      auth = JSON.parse(status.stdout)
    } catch {
      /* older CLI: the exit code still answers */
    }
    const signedIn = auth.loggedIn ?? status.code === 0
    const plan: string | undefined = info.init?.account?.subscriptionType ?? auth.subscriptionType
    return {
      version,
      signedIn,
      plan: plan ? titleCase(/claude/i.test(plan) ? plan : `Claude ${plan}`) : signedIn && /api_?key/i.test(auth.authMethod ?? '') ? 'API key' : null,
      models: claudeModels(info.init?.models ?? []),
      usage: usageWindows(info.usage?.rate_limits, 1),
      error: status.timedOut ? 'Claude did not answer in time.' : null
    }
  },
  create: (opts, host) => new ClaudeAdapter(opts, host),
  installCommand: 'irm https://claude.ai/install.ps1 | iex',
  loginArgs: ['auth', 'login'],
  apiKeyVars: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']
}
