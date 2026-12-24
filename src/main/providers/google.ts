import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { ApprovalAnswer, Autonomy, ImageRef, ModelOption, UsageWindow } from '../../shared/types.ts'
import type { Adapter, AdapterHost, AdapterOptions, ProbeResult, ProviderModule, TeamChannel } from './adapter.ts'
import { CHANNEL_NAME } from './adapter.ts'
import type { Card } from './format.ts'
import { ToolCards, clampPct, mcpCard, newId, notice, oneLine, pretty, showPath } from './format.ts'
import { CHANNEL_TIMEOUT_SEC, Tail, findBinary, killTree, killTreeSync, put, readLines, runOnce, spawnCli, versionOf } from './proc.ts'

/**
 * Gemini through Google's Antigravity CLI (`agy`), the client that replaced
 * Gemini CLI for personal plans. Headless stream-json: prompts in on stdin,
 * events out, one process for the conversation.
 *
 * What it cannot do shapes this file. It has no approval channel (a tool that
 * needs consent is refused and a notice goes to stderr), no steering, and no
 * interrupt, so Stop ends the process and the next message resumes by id.
 */

type Json = Record<string, any>

/**
 * "Ask first" is plan mode, on purpose. agy has no flag for its own ask-first
 * mode: left unset, headless runs in `auto` (v1.5.7+), which edits files and
 * runs commands without asking. Plan mode reads and proposes, nothing more.
 */
const MODE: Record<Autonomy, string[]> = {
  ask: ['--mode', 'plan'],
  edits: ['--mode', 'accept-edits', '--disable-slash-commands'],
  full: ['--dangerously-skip-permissions', '--disable-slash-commands']
}

// ─── Models ────────────────────────────────────────────────────────────────

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']
const SUFFIX = new RegExp(`^(.+)-(${LEVELS.join('|')})$`)

/**
 * agy bakes the thinking level into the slug (gemini-4-neon-high). The app has
 * a separate dial, so a family becomes one option whose id ends in "-*".
 */
export function googleModels(listing: string): ModelOption[] {
  const families = new Map<string, ModelOption>()
  for (const line of listing.split(/\r?\n/)) {
    const m = /^\s*([a-z0-9][\w.-]*)\s{2,}(\S.*?)\s*$/i.exec(line)
    if (!m) continue
    const [, slug, name] = m
    const s = SUFFIX.exec(slug)
    if (!s) {
      families.set(slug, { id: slug, label: name, efforts: [] })
      continue
    }
    const id = `${s[1]}-*`
    const f = families.get(id) ?? { id, label: name.replace(/\s*\([^)]*\)$/, ''), efforts: [] }
    f.efforts.push(s[2])
    families.set(id, f)
  }
  const list = [...families.values()]
  for (const f of list) {
    f.efforts.sort((a, b) => LEVELS.indexOf(a) - LEVELS.indexOf(b))
    if (f.efforts.length) f.defaultEffort = f.efforts.includes('high') ? 'high' : f.efforts.at(-1)
    if (/^gemini-[123][.-]/.test(f.id)) f.older = true
  }
  const top = list.find((f) => f.id === 'gemini-4-neon-*') ?? list.find((f) => !f.older)
  if (top) top.isDefault = true
  return list
}

/** Filled by probe(): which levels each family really has. */
let known: ModelOption[] = []

export function modelArgs(model: string | null, effort: string | null): string[] {
  if (!model) return effort ? ['--effort', effort] : []
  if (!model.endsWith('-*')) return ['--model', model]
  const f = known.find((m) => m.id === model)
  const level = effort && (!f || f.efforts.includes(effort)) ? effort : (f?.defaultEffort ?? 'high')
  return ['--model', `${model.slice(0, -1)}${level}`]
}

// ─── Presentation ──────────────────────────────────────────────────────────

const pick = (p: Json, ...keys: string[]): string => {
  for (const k of keys) if (typeof p[k] === 'string' && p[k]) return p[k]
  return ''
}

/** Only run_command's shape is documented, so match other tools by what their
 *  name says and fall back to the plain name. */
function describeTool(cwd: string, name: string, p: Json): Card {
  const command = pick(p, 'CommandLine', 'command', 'Command')
  if (command) return { tool: 'command', title: `Run ${oneLine(command)}`, input: command }
  const input = Object.keys(p).length ? pretty(p) : undefined
  const file = pick(p, 'AbsolutePath', 'TargetFile', 'file_path', 'path', 'File', 'Path', 'DirectoryPath', 'SearchPath')
  const shown = file ? showPath(cwd, file) : ''
  const query = pick(p, 'Query', 'query', 'Pattern', 'pattern')
  const words = name.replace(/_/g, ' ')
  const mcp = /^(?:mcp_+)?(loca|(?<=mcp_+)[^_]+)[_/.]+(.+)$/i.exec(name)
  if (mcp) return mcpCard(mcp[1], mcp[2], p)
  if (/web|url|browser/i.test(name)) return { tool: 'web', title: query ? `Search the web for ${oneLine(query)}` : `Fetch ${oneLine(pick(p, 'Url', 'url') || words)}`, input }
  if (/write|edit|replace|create|patch/i.test(name)) return { tool: 'edit', title: `Edit ${shown || 'a file'}`, input }
  if (/search|grep|find|glob|list/i.test(name)) return { tool: 'search', title: query ? `Search for ${oneLine(query, 60)}` : `List ${shown || 'files'}`, input }
  if (/view|read/i.test(name)) return { tool: 'read', title: `Read ${shown || 'a file'}`, input }
  return { tool: 'other', title: words.charAt(0).toUpperCase() + words.slice(1), input }
}

// ─── Team channel ──────────────────────────────────────────────────────────

/**
 * Built from Google's docs and untested against a real agy.
 *
 * agy has no per-run MCP flag. It reads servers from its global config or from
 * `.agents/mcp_config.json` in a workspace folder, and `--add-dir` adds one of
 * those. So the channel lives in an extra folder the app owns, with a
 * session-only settings overlay that pre-approves its tools. The docs mention
 * no ${VAR} expansion, hence the literal token, in that folder only.
 */
const channelConfig = (channel: TeamChannel): string => join(channel.dir, 'agy', '.agents', 'mcp_config.json')

function channelArgs(channel: TeamChannel, env: NodeJS.ProcessEnv, warn: (text: string) => void): string[] {
  const server = {
    serverUrl: channel.url,
    headers: { Authorization: `Bearer ${channel.token}` },
    timeoutSeconds: CHANNEL_TIMEOUT_SEC
  }
  put(channelConfig(channel), JSON.stringify({ mcpServers: { [CHANNEL_NAME]: server } }))
  const args = ['--add-dir', join(channel.dir, 'agy')]
  // Nothing says whether --settings merges with the user's file or replaces
  // keys in it. Handing over the merged rules is right either way; guessing
  // could drop someone's deny rules.
  const own = join(env.USERPROFILE ?? env.HOME ?? '', '.gemini', 'antigravity-cli', 'settings.json')
  let permissions: Json = {}
  try {
    if (existsSync(own)) permissions = JSON.parse(readFileSync(own, 'utf8').replace(/^\ufeff/, '')).permissions ?? {}
  } catch {
    warn('Your Antigravity settings file could not be read, so this agent may not be able to talk to its team.')
    return args
  }
  const allow = [...(permissions.allow ?? []), `mcp(${CHANNEL_NAME}/*)`]
  return [...args, '--settings', put(join(channel.dir, 'agy-settings.json'), JSON.stringify({ permissions: { ...permissions, allow } }))]
}

const DENIAL = /permission|denied|approv|not allowed|--dangerously-skip-permissions/i

// ─── Adapter ───────────────────────────────────────────────────────────────

class GoogleAdapter implements Adapter {
  readonly canSteer = false
  private readonly opts: AdapterOptions
  private readonly host: AdapterHost
  private readonly cards: ToolCards
  private readonly stderr = new Tail()
  private child: ChildProcessWithoutNullStreams | null = null
  private inTurn = false
  /** Team instructions the next message has to carry: agy has no flag for them. */
  private preamble = ''
  private restartWhenIdle = false
  /** Makes step ids unique: step_index restarts with the process. */
  private turnKey = ''
  private readonly text = new Map<number, { ts: number; text: string }>()
  private spoke = false
  private warned = false

  constructor(opts: AdapterOptions, host: AdapterHost) {
    this.opts = { ...opts }
    this.host = host
    this.cards = new ToolCards(host)
  }

  async send(text: string, images: ImageRef[]): Promise<void> {
    if (this.inTurn) throw new Error('Gemini cannot take a message while it is working.')
    // The stream accepts text blocks only, but the agent can open files.
    const content = images.length ? `${text}\n\nAttached images (open these files to see them):\n${images.map((i) => i.path).join('\n')}` : text
    if (!this.child) await this.start()
    this.turnKey = newId('g')
    this.text.clear()
    this.spoke = false
    this.warned = false
    this.inTurn = true
    const message = { content: this.preamble + content }
    this.preamble = ''
    this.child!.stdin.write(`${JSON.stringify({ event: 'user', message })}\n`)
    this.host.turnStarted()
    this.host.activity('Thinking')
  }

  async interrupt(): Promise<void> {
    if (!this.child || !this.inTurn) return
    const { child } = this
    this.detach()
    killTree(child.pid)
    this.finishTexts()
    this.cards.closeAll('Stopped.')
    this.host.activity(null)
    this.host.turnEnded('stopped')
  }

  answer(_approvalId: string, _answer: ApprovalAnswer): void {
    /* agy never asks */
  }

  /** All of it is fixed at launch: relaunch at the next idle moment. */
  configure(next: Pick<AdapterOptions, 'model' | 'effort' | 'autonomy'>): void {
    const o = this.opts
    if (o.model === next.model && o.effort === next.effort && o.autonomy === next.autonomy) return
    Object.assign(o, { model: next.model, effort: next.effort, autonomy: next.autonomy })
    if (!this.child) return
    if (this.inTurn) this.restartWhenIdle = true
    else this.dispose()
  }

  dispose(): void {
    const { child } = this
    this.detach()
    killTreeSync(child?.pid)
  }

  private start(): Promise<void> {
    const { binary, cwd, env, model, effort, autonomy, sessionId, channel } = this.opts
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', ...MODE[autonomy], ...modelArgs(model, effort)]
    if (sessionId) args.push('--conversation', sessionId)
    this.preamble = ''
    if (channel) {
      args.push(...channelArgs(channel, env, (text) => notice(this.host, 'warn', text)))
      this.preamble = `<team-instructions>\n${channel.instructions()}\n</team-instructions>\n\n`
    }
    this.stderr.clear()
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
      this.onEvent(m)
    })
    const flushErr = readLines(child.stderr, (line) => {
      if (this.child !== child) return
      this.stderr.push(`${line}\n`)
      // Also after the turn: stderr can trail the result it explains.
      if (DENIAL.test(line)) this.onDenied()
    })
    child.on('close', (code) => {
      if (this.child !== child) return
      flush()
      flushErr()
      if (this.child === child) this.onExit(code)
    })
    return new Promise((ok, fail) => {
      child.once('spawn', ok)
      child.once('error', (e) => {
        if (this.child === child) this.detach()
        fail(new Error(`Could not start Gemini: ${e.message}`))
      })
    })
  }

  private detach(): void {
    // The one file that holds the token goes with the process.
    if (this.child && this.opts.channel) rmSync(channelConfig(this.opts.channel), { force: true })
    this.child = null
    this.inTurn = false
    this.restartWhenIdle = false
  }

  private onDenied(): void {
    if (this.warned) return
    this.warned = true
    notice(
      this.host,
      'warn',
      this.opts.autonomy === 'ask'
        ? 'Gemini wanted to change something and was blocked. Its CLI cannot ask you from here, so on "Ask first" it only reads and plans. Switch to Auto-edit or Full send to let it work.'
        : 'Gemini was blocked from doing something that needs your approval, and its CLI cannot ask you from here. Switch to Full send if you want it to go ahead.'
    )
  }

  private onExit(code: number | null): void {
    const { inTurn } = this
    const why = this.stderr.value
    this.detach()
    this.finishTexts()
    this.cards.closeAll('Gemini exited before this finished.')
    // exited() also ends the running turn, so no turnEnded() here.
    const signedOut = /authentication required/i.test(why)
    this.host.exited(
      code === 0 && !inTurn ? null : signedOut ? 'Gemini is signed out. Connect it again in Settings.' : why || `Gemini exited unexpectedly (code ${code}).`
    )
  }

  private finishTexts(): void {
    for (const [i, t] of this.text) this.host.item({ id: `${this.turnKey}:${i}`, ts: t.ts, kind: 'text', text: t.text })
    this.text.clear()
  }

  private onEvent(m: Json): void {
    const id = m.conversation_id ?? m.step_update?.conversation_id ?? m.result?.conversation_id
    if (id && id !== this.opts.sessionId) {
      this.opts.sessionId = id
      this.host.session(id)
    }
    if (m.event === 'step_update') this.onStep(m.step_update ?? {})
    else if (m.event === 'result') this.onResult(m.result ?? {})
  }

  private onStep(s: Json): void {
    if (!this.inTurn) return
    const id = `${this.turnKey}:${s.step_index}`
    const done = s.state === 'DONE'
    if (s.step_type === 'agent_response') {
      const t = this.text.get(s.step_index)
      const delta: string = s.text_delta ?? ''
      if (!t) {
        if (!delta) return
        this.spoke = true
        const ts = Date.now()
        if (!done) this.text.set(s.step_index, { ts, text: delta })
        this.host.item({ id, ts, kind: 'text', text: delta, ...(done ? {} : { streaming: true }) })
        this.host.activity(done ? 'Thinking' : 'Writing')
        return
      }
      t.text += delta
      if (!done) return this.host.delta(id, delta)
      this.text.delete(s.step_index)
      this.host.item({ id, ts: t.ts, kind: 'text', text: t.text })
      this.host.activity('Thinking')
      return
    }
    if (s.subagent_info) {
      const names = (s.subagent_info.subagents ?? []).map((a: Json) => a.role || a.type_name).filter(Boolean)
      if (!this.cards.get(id)) this.cards.start(id, { tool: 'agent', title: `Subagent: ${names.join(', ') || 'working'}` })
      if (done) this.cards.finish(id, { status: 'ok' })
      return
    }
    if (s.step_type !== 'tool') return
    const info: Json = s.tool_info ?? {}
    if (!this.cards.get(id)) this.cards.start(id, describeTool(this.opts.cwd, info.name ?? s.tool_name ?? 'tool', info.parameters ?? {}))
    if (!done) return
    const error = info.error?.message
    const denied = error && DENIAL.test(`${info.error.type} ${error}`)
    if (denied) this.onDenied()
    this.cards.finish(id, {
      status: denied ? 'denied' : info.error ? 'error' : 'ok',
      output: [info.output && (typeof info.output === 'string' ? info.output : pretty(info.output)), error].filter(Boolean).join('\n'),
      ...(typeof s.duration_seconds === 'number' ? { durationMs: Math.round(s.duration_seconds * 1000) } : {})
    })
    this.host.activity('Thinking')
  }

  private onResult(r: Json): void {
    if (!this.inTurn) return
    this.finishTexts()
    const ok = !r.status || r.status === 'SUCCESS'
    const stopped = r.status === 'CANCELED' || r.status === 'INTERRUPTED'
    if (ok && !this.spoke && r.response?.trim())
      this.host.item({ id: `${this.turnKey}:final`, ts: Date.now(), kind: 'text', text: r.response })
    this.cards.closeAll(stopped ? 'Stopped.' : 'Did not finish.')
    if (!ok && !stopped) notice(this.host, 'error', r.error || this.stderr.value || `Gemini stopped with status ${r.status}.`)
    this.inTurn = false
    this.host.activity(null)
    if (this.restartWhenIdle) this.dispose()
    this.host.turnEnded(ok ? 'done' : stopped ? 'stopped' : 'error')
  }
}

// ─── Probe ─────────────────────────────────────────────────────────────────

/** `agy usage` prints a row per limit with the share left. Its layout is not
 *  documented, so a row counts only if it plainly states all three facts. */
export function googleUsage(text: string): UsageWindow[] {
  const out: UsageWindow[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!/gemini/i.test(line)) continue
    const label = /week/i.test(line) ? 'Week' : /\b(5|five)[\s-]?h/i.test(line) ? '5h' : null
    const pct = /(\d+(?:\.\d+)?)\s*%/.exec(line)
    if (!label || !pct || out.some((w) => w.label === label)) continue
    out.push({ label, usedPct: clampPct(/used/i.test(line) ? Number(pct[1]) : 100 - Number(pct[1])), resetsAt: null })
  }
  return out
}

export const google: ProviderModule = {
  id: 'google',
  find: (env) =>
    findBinary(env, 'AGENTLOCA_GOOGLE_BIN', [env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe')], ['agy.exe', 'agy.cmd']),
  async probe(binary, env): Promise<ProbeResult> {
    const [version, status, models, usage] = await Promise.all([
      versionOf(binary, env),
      runOnce(binary, ['login', '--status'], env),
      runOnce(binary, ['models'], env, 15_000),
      runOnce(binary, ['usage'], env, 15_000)
    ])
    if (models.code === 0) known = googleModels(models.stdout)
    return {
      version,
      signedIn: status.code === 0,
      plan: null,
      models: known,
      usage: usage.code === 0 ? googleUsage(usage.stdout) : [],
      error: status.timedOut ? 'Gemini did not answer in time.' : null
    }
  },
  create: (opts, host) => new GoogleAdapter(opts, host),
  installCommand: 'irm https://antigravity.google/cli/install.ps1 | iex',
  loginArgs: ['login'],
  apiKeyVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'AGY_ADC_AUTH']
}
