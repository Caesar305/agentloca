import { mkdirSync, realpathSync, statSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { AgentView, Item, ModelOption, ProviderId, ProviderState, Sender } from '../shared/types.ts'
import { MAX_TEAM, PROVIDER_IDS, PROVIDER_META } from '../shared/types.ts'
import type { TeamHost, TeamPort } from './team-contract.ts'
import { roleOf, teamInstructions } from './team-instructions.ts'
import { type ToolBox, type ToolDef, ToolError, startChannelServer } from './team-server.ts'

/**
 * How agents work together. A team is a lead plus the agents that report to it.
 * Agents reach each other through the tools below; the hub does the delivering.
 *
 * What keeps it from running away:
 * - Turns that agents start for each other are counted per team. At the limit
 *   nobody is woken any more until the person writes to someone on the team.
 * - Messages are counted too. Two agents that are both mid-turn can talk
 *   without starting a turn, so the first count alone would miss them.
 * - A sub-agent's message to everyone wakes nobody, or one "all" would set off
 *   a reply to all from every teammate.
 */

/** Both grow with the team: each agent needs a few turns to get anything done. */
export const turnLimit = (agents: number): number => Math.max(40, agents * 5)
export const messageLimit = (agents: number): number => Math.max(150, agents * 15)
const TEXT_CAP = 50_000
const CHAT_CAP = 8_000

type Brain = 'claude' | 'codex' | 'gemini'
const PROVIDER_OF: Record<Brain, ProviderId> = { claude: 'claude', codex: 'codex', gemini: 'google' }
const BRAIN_OF: Record<ProviderId, Brain> = { claude: 'claude', codex: 'codex', google: 'gemini' }
const RESERVED = ['lead', 'all', 'me', 'user', 'you']

/** What the agents of one team did on their own since the person last wrote. */
interface Budget {
  turns: number
  messages: number
  warned: boolean
  /** Busy agents with a message waiting: that is one more turn, once. */
  nextTurn: Set<string>
  /** Agents left asleep by the limit, and who wanted to wake them. */
  asleep: Map<string, Sender>
  /** For agents busy when the limit hit. Handing it over now would start
   *  another turn, so it waits here until theirs ends. */
  later: { toId: string; text: string; from: Sender }[]
}

/** `waiting` = it starts once the PC has memory for it, `paused` = the limit
 *  held it back. */
type Posted = 'started' | 'waiting' | 'reading' | 'queued' | 'held' | 'paused'

const str = (description: string, extra: object = {}): object => ({ type: 'string', description, ...extra })
const tool = (name: string, title: string, description: string, properties: object, required: string[], readOnly = false): ToolDef => ({
  name,
  title,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { title, readOnlyHint: readOnly, destructiveHint: false, openWorldHint: false }
})

const LIST = tool(
  'list_agents',
  'See the team',
  'Who is on your team, what each one is doing and where. For a lead, also which brains and models can be brought in right now.',
  {},
  [],
  true
)
const SPAWN = tool(
  'spawn_agent',
  'Bring in an agent',
  'Bring in a new agent that works for you in its own chat, and give it its first task. It starts right away and runs next to you. Its final answer comes to you by itself, so do not wait for it. It gets the same permissions you have.',
  {
    name: str('Short name for it, not used by anyone on the team'),
    brain: str('What it runs on', { enum: Object.keys(PROVIDER_OF) }),
    task: str('Everything it needs to know. It cannot see your chat: give the goal, the files, the constraints and what to report back.'),
    folder: str('Where it works: your folder or one inside it. Leave out for your own folder.'),
    model: str('A model from list_agents. Leave out for the default.'),
    thinking: str('A thinking level from list_agents. Leave out for the default.')
  },
  ['name', 'brain', 'task']
)
const SEND = tool(
  'send_message',
  'Message a teammate',
  'Say something to an agent on your team. An idle one starts working on it, a busy one reads it at its next step or when its turn ends. Replies come to you by themselves. Do not use it for thanks or acknowledgements.',
  {
    to: str("A teammate's name, 'lead', or 'all'. A sub-agent's message to 'all' does not wake idle teammates."),
    text: str('The message. They cannot see your chat, so include what they need.')
  },
  ['to', 'text']
)
const READ = tool(
  'read_chat',
  "Read a teammate's chat",
  "The latest messages and steps in a teammate's chat. For when a report is not enough, not for checking progress over and over.",
  {
    agent: str("The teammate's name, or 'lead'"),
    last: { type: 'integer', minimum: 1, maximum: 100, description: 'How many entries, newest last. 20 if left out.' }
  },
  ['agent'],
  true
)
const STOP = tool(
  'stop_agent',
  'Stop an agent',
  'Interrupt an agent that works for you. It keeps its chat, and you can give it something else with send_message.',
  { agent: str("The agent's name") },
  ['agent']
)

const busy = (a: AgentView): boolean => a.status === 'working' || a.status === 'needs-you'
const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()
const clip = (s: string, cap: number, note: string): string => (s.length <= cap ? s : `${s.slice(0, cap)}\n\n[${note}]`)

/** More tools for some agents, on the same channel. */
export interface ExtraTools extends ToolBox {
  instructions(agentId: string): string
}

/** `dir` holds one folder per agent, for CLIs that take their config from files. */
export async function startTeam(host: TeamHost, dir: string, extra?: ExtraTools): Promise<TeamPort> {
  const team = new Team(host)
  const server = await startChannelServer(
    extra
      ? {
          list: (id) => [...team.list(id), ...extra.list(id)],
          call: (id, name, args) => (extra.list(id).some((t) => t.name === name) ? extra : team).call(id, name, args)
        }
      : team
  )
  return {
    channelFor(agentId) {
      const own = join(dir, agentId)
      mkdirSync(own, { recursive: true })
      return { url: server.url, token: server.tokenFor(agentId), instructions: () => [team.instructions(agentId), extra?.instructions(agentId)].filter(Boolean).join('\n\n'), dir: own }
    },
    humanSpoke: (agentId) => team.humanSpoke(agentId),
    turnEnded: (...args) => team.turnEnded(...args),
    forget(agentId) {
      server.revoke(agentId)
      team.forget(agentId)
      // Its CLI may take a moment to let go. Leftovers hold only a dead token.
      rm(join(dir, agentId), { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
    },
    close() {
      team.closed = true
      server.close()
    }
  }
}

class Team implements ToolBox {
  closed = false
  private readonly host: TeamHost
  /** By lead id. */
  private readonly budgets = new Map<string, Budget>()
  /** Stopped by their lead, so their end is no news to it. */
  private readonly stoppedByLead = new Set<string>()

  constructor(host: TeamHost) {
    this.host = host
  }

  // ─── What the hub tells us ───────────────────────────────────────────────

  instructions(agentId: string): string {
    const me = this.host.agent(agentId)
    return me ? teamInstructions(me, this.team(me)) : ''
  }

  humanSpoke(agentId: string): void {
    const me = this.host.agent(agentId)
    if (!me) return
    const leadId = me.parentId ?? me.id
    const old = this.budgets.get(leadId)
    this.budgets.delete(leadId)
    if (!old) return
    // After the hub has sent the person's own message: that one goes first,
    // and takes everything queued for this agent along with it.
    this.soon(async () => {
      for (const { toId, text, from } of old.later) {
        old.asleep.delete(toId)
        await this.report(toId, text, from)
      }
      for (const [toId, from] of old.asleep) {
        const a = this.host.agent(toId)
        if (toId !== agentId && a?.queue.length && !busy(a)) await this.report(toId, 'The user is back, so carry on with what is waiting for you.', from)
      }
    })
  }

  turnEnded(agentId: string, outcome: 'done' | 'stopped' | 'error', startedBy: Sender | null, lastText: string): void {
    const me = this.host.agent(agentId)
    const byLead = this.stoppedByLead.delete(agentId)
    if (!me) return
    const budget = this.budgets.get(me.parentId ?? me.id)
    budget?.nextTurn.delete(agentId)
    if (budget?.later.some((m) => m.toId === agentId)) {
      const mine = budget.later.filter((m) => m.toId === agentId)
      budget.later = budget.later.filter((m) => m.toId !== agentId)
      // Not from inside the hub's own turn end: it would run them right away.
      this.soon(async () => {
        for (const m of mine) await this.report(m.toId, m.text, m.from)
      })
    }

    if (!me.parentId || !startedBy) return
    const text = clip(lastText.trim(), TEXT_CAP, 'Cut here because it is very long. read_chat has the rest.')
    const from = { agentId: me.id, name: me.name }
    if (outcome === 'done') void this.report(me.parentId, text ? `Finished. My answer:\n\n${text}` : 'Finished, without a written answer. Look at the files or use read_chat to see what I did.', from)
    else if (outcome === 'error') void this.report(me.parentId, `An error ended my turn, so this is not finished.${text ? `\n\n${text}` : ''}`, from)
    else if (!byLead) void this.report(me.parentId, 'The user stopped me before I was finished. Leave this alone until the user says otherwise.', from, false)
  }

  forget(agentId: string): void {
    this.budgets.delete(agentId)
    this.stoppedByLead.delete(agentId)
    for (const b of this.budgets.values()) {
      b.nextTurn.delete(agentId)
      b.asleep.delete(agentId)
      b.later = b.later.filter((m) => m.toId !== agentId)
    }
  }

  // ─── Tools ───────────────────────────────────────────────────────────────

  list(agentId: string): ToolDef[] {
    const me = this.host.agent(agentId)
    if (!me) return []
    return me.parentId ? [LIST, SEND, READ] : [LIST, SPAWN, SEND, READ, STOP]
  }

  async call(agentId: string, name: string, args: Record<string, unknown>): Promise<string> {
    const me = this.host.agent(agentId)
    if (!me) throw new ToolError('You are no longer part of AgentLoca. End your turn.')
    switch (name) {
      case 'list_agents':
        return this.listAgents(me)
      case 'spawn_agent':
        return this.spawn(me, args)
      case 'send_message':
        return this.sendMessage(me, args)
      case 'read_chat':
        return this.readChat(me, args)
      case 'stop_agent':
        return this.stopAgent(me, args)
      default:
        throw new ToolError(`There is no tool called ${name}.`)
    }
  }

  private listAgents(me: AgentView): string {
    const team = this.team(me)
    const role = roleOf(me, team)
    const lines = team.map((a) => {
      const tags = [a.id === me.id && 'you', !a.parentId && team.length > 1 && 'lead'].filter(Boolean)
      const doing = { idle: 'idle', working: a.activity ? `working: ${a.activity}` : 'working', 'needs-you': 'waiting for the user to approve something', error: 'stopped on an error' }[a.status]
      return `- ${a.name}${tags.length ? ` (${tags.join(', ')})` : ''}: ${BRAIN_OF[a.provider]}, ${doing}, in ${a.cwd}`
    })
    if (role === 'sub') return lines.join('\n')

    const free = MAX_TEAM - (team.length - 1)
    const brains = PROVIDER_IDS.map((id) => {
      const p = this.host.provider(id)
      const why = notReady(p)
      if (why) return `- ${BRAIN_OF[id]}: not available, ${why}`
      const models = p!.models.filter((m) => !m.older)
      return `- ${BRAIN_OF[id]}${models.length ? `: ${models.map(modelLine).join('; ')}` : ''}`
    })
    return `${team.length > 1 ? lines.join('\n') : `${lines[0]}\nNobody works for you yet.`}\n\nYou can bring in ${free === 0 ? 'nobody else, the team is full' : `${free} more`}. Brains:\n${brains.join('\n')}`
  }

  private async spawn(me: AgentView, args: Record<string, unknown>): Promise<string> {
    const team = this.team(me)
    if (me.parentId) throw new ToolError(`Only a lead can bring in agents. Tell ${this.nameOf(me.parentId)} what you need with send_message.`)
    if (team.length - 1 >= MAX_TEAM) throw new ToolError(`Your team is full (${MAX_TEAM} agents). Give the next task to one you have with send_message.`)

    const name = need(args, 'name').replace(/\s+/g, ' ')
    if (name.length > 40) throw new ToolError('That name is too long. Use 40 characters or fewer.')
    if (RESERVED.includes(name.toLowerCase())) throw new ToolError(`"${name}" already means something here. Pick another name.`)
    if (team.some((a) => same(a.name, name))) throw new ToolError(`There is already a ${name} on your team. Pick another name, or use send_message to give ${name} the task.`)
    const task = need(args, 'task')
    if (task.length > TEXT_CAP) throw new ToolError(`That task is too long (${TEXT_CAP} characters at most). Put the details in a file and point to it.`)

    const brain = need(args, 'brain').toLowerCase() as Brain
    const ready = PROVIDER_IDS.filter((id) => !notReady(this.host.provider(id))).map((id) => BRAIN_OF[id])
    const choices = ready.length ? `Available now: ${ready.join(', ')}.` : 'No brain is available right now. Tell the user to check Settings.'
    if (!Object.hasOwn(PROVIDER_OF, brain)) throw new ToolError(`There is no brain called ${brain}. ${choices}`)
    const provider = this.host.provider(PROVIDER_OF[brain])
    const why = notReady(provider)
    if (why) throw new ToolError(`${brain} is not available: ${why}. ${choices}`)
    const { model, effort } = pickModel(brain, provider!, opt(args, 'model'), opt(args, 'thinking'))
    const cwd = insideFolder(me.cwd, opt(args, 'folder'))

    const agent = this.host.create({ name, provider: PROVIDER_OF[brain], cwd, model, effort, autonomy: me.autonomy, parentId: me.id })
    let how: Posted
    try {
      how = await this.post(agent.id, task, { agentId: me.id, name: me.name }, true)
    } catch (err) {
      throw new ToolError(`${name} is on your team but could not start: ${(err as Error).message} Once that is fixed, give it the task with send_message.`)
    }
    if (how === 'paused') return `${name} is on your team, but ${PAUSED(name)}`
    if (how === 'waiting') return `${name} (${brain}) is on your team and has the task. ${WAITING} Its final answer comes to you by itself, so do not wait for it.`
    return `${name} (${brain}) is working on it in ${cwd}. Its final answer comes to you by itself. When you have nothing else to do, end your turn instead of waiting.`
  }

  private async sendMessage(me: AgentView, args: Record<string, unknown>): Promise<string> {
    const to = need(args, 'to')
    const text = need(args, 'text')
    if (text.length > TEXT_CAP) throw new ToolError(`That message is too long (${TEXT_CAP} characters at most). Put the details in a file and point to it.`)
    const everyone = to.toLowerCase() === 'all'
    const targets = everyone ? this.team(me).filter((a) => a.id !== me.id) : [this.find(me, to)]
    if (!targets.length) throw new ToolError('Nobody else is on your team yet.')

    const budget = this.budget(me)
    if (budget.messages + targets.length > messageLimit(this.team(me).length - 1))
      throw new ToolError(`Your team has sent ${budget.messages} messages since the user last wrote, which is the limit. Do not send more. Finish with what you have and end your turn.`)
    budget.messages += targets.length

    // One agent telling everyone something is news, not a new job for each.
    const wake = !everyone || !me.parentId
    const from = { agentId: me.id, name: me.name }
    const results = await Promise.all(
      targets.map(async (a) => {
        try {
          return { ok: true, text: outcome(a.name, await this.post(a.id, text, from, wake), wake) }
        } catch (err) {
          return { ok: false, text: `${a.name} did not get it: ${(err as Error).message}` }
        }
      })
    )
    const said = results.map((r) => r.text).join('\n')
    if (results.every((r) => !r.ok)) throw new ToolError(said)
    return said
  }

  private readChat(me: AgentView, args: Record<string, unknown>): string {
    const a = this.find(me, need(args, 'agent'))
    const n = args.last === undefined || args.last === null ? 20 : Number(args.last)
    if (!Number.isInteger(n) || n < 1) throw new ToolError('last must be a whole number, 1 or more.')
    const lines = this.host
      .transcript(a.id)
      .map((it) => chatLine(a.name, it))
      .filter((l) => l !== null)
      .slice(-Math.min(n, 100))
    if (!lines.length) return `${a.name}'s chat is empty.`
    // Newest first until the cap, so what is dropped is the oldest.
    const kept: string[] = []
    let size = 0
    for (const line of lines.reverse()) {
      if (size + line.length > CHAT_CAP) {
        if (!kept.length) kept.push(line.slice(0, CHAT_CAP))
        kept.push('[older entries left out]')
        break
      }
      kept.push(line)
      size += line.length + 1
    }
    return kept.reverse().join('\n')
  }

  private async stopAgent(me: AgentView, args: Record<string, unknown>): Promise<string> {
    const a = this.find(me, need(args, 'agent'))
    if (me.parentId || a.parentId !== me.id) throw new ToolError(`You can only stop agents that work for you, and ${a.name} does not.`)
    if (!busy(a)) return `${a.name} is not working on anything right now.`
    this.stoppedByLead.add(a.id)
    await this.host.stop(a.id)
    return `${a.name} is stopping. Its chat is still there, and send_message gives it something new.`
  }

  // ─── Delivery ────────────────────────────────────────────────────────────

  /** Hand a message to the hub, within the team's budget. */
  private async post(toId: string, text: string, from: Sender, wake: boolean): Promise<Posted> {
    const target = this.host.agent(toId)
    if (!target) throw new Error('That agent is gone.')
    const budget = this.budget(target)
    const wasBusy = busy(target)
    if (!wake) {
      const how = await this.host.deliver(toId, text, from, false)
      return how === 'now' ? 'reading' : how
    }

    if (budget.turns >= turnLimit(this.team(target).length - 1)) {
      if (!budget.warned) {
        budget.warned = true
        this.host.notice(target.parentId ?? target.id, 'warn', `Paused after ${budget.turns} automatic turns. Write anything here to let the team continue.`)
      }
      if (wasBusy) budget.later.push({ toId, text, from })
      else {
        budget.asleep.set(toId, from)
        await this.host.deliver(toId, text, from, false)
      }
      return 'paused'
    }

    // Counted before the wait, so a burst of messages cannot slip past.
    if (!wasBusy) budget.turns++
    const how = await this.host.deliver(toId, text, from, true)
    if (how === 'held') {
      if (!wasBusy) budget.turns--
    } else if (how === 'queued' && wasBusy && !budget.nextTurn.has(toId)) {
      budget.nextTurn.add(toId)
      budget.turns++
    }
    if (how === 'queued' && !wasBusy) return 'waiting'
    return how === 'now' ? (wasBusy ? 'reading' : 'started') : how
  }

  /** A message nobody is waiting to hear the fate of. */
  private async report(toId: string, text: string, from: Sender, wake = true): Promise<void> {
    if (this.closed) return
    try {
      await this.post(toId, text, from, wake)
    } catch {
      // It could not start, and its own chat says why. Leave the message for
      // when it can.
      if (this.host.agent(toId)) await this.host.deliver(toId, text, from, false).catch(() => {})
    }
  }

  private soon(fn: () => Promise<void>): void {
    setImmediate(() => {
      if (!this.closed) void fn()
    })
  }

  // ─── Who is who ──────────────────────────────────────────────────────────

  /** The lead first, then its agents in the order they joined. */
  private team(me: AgentView): AgentView[] {
    const leadId = me.parentId ?? me.id
    const all = this.host.agents()
    return [...all.filter((a) => a.id === leadId), ...all.filter((a) => a.parentId === leadId)]
  }

  private budget(member: AgentView): Budget {
    const leadId = member.parentId ?? member.id
    let b = this.budgets.get(leadId)
    if (!b) {
      b = { turns: 0, messages: 0, warned: false, nextTurn: new Set(), asleep: new Map(), later: [] }
      this.budgets.set(leadId, b)
    }
    return b
  }

  private nameOf(id: string): string {
    return this.host.agent(id)?.name ?? 'your lead'
  }

  /** A teammate by name. Never finds anyone outside the team. */
  private find(me: AgentView, name: string): AgentView {
    const team = this.team(me)
    const others = team.filter((a) => a.id !== me.id)
    if (same(name, 'lead')) {
      if (!me.parentId) throw new ToolError('You are the lead. Use the name of an agent on your team.')
      return team[0]
    }
    const hits = others.filter((a) => same(a.name, name))
    if (hits.length === 1) return hits[0]
    if (hits.length > 1) throw new ToolError(`${hits.length} teammates are called ${name}. Ask the user to rename one.`)
    if (same(me.name, name)) throw new ToolError('That is you.')
    throw new ToolError(others.length ? `Nobody on your team is called ${name}. There is ${others.map((a) => a.name).join(', ')}.` : 'Nobody else is on your team yet.')
  }
}

// ─── Wording ───────────────────────────────────────────────────────────────

const PAUSED = (name: string): string =>
  `the team has run too many turns on its own, so ${name} reads this after the user writes again. Do not send more. End your turn.`
const WAITING = 'This PC is short on memory right now, so it starts by itself as soon as another agent is done.'

function outcome(name: string, how: Posted, wake: boolean): string {
  switch (how) {
    case 'started':
      return `${name} is starting on it.`
    case 'waiting':
      return `${name} has it. ${WAITING}`
    case 'reading':
      return `${name} is reading it now.`
    case 'queued':
      return wake ? `${name} is busy and reads it when its current turn ends.` : `${name} is idle and sees it the next time it starts working.`
    case 'held':
      return `The user stopped ${name}, so it does not read this until the user writes to it. Do not work around that.`
    case 'paused':
      return `Not delivered yet: ${PAUSED(name)}`
  }
}

function chatLine(name: string, it: Item): string | null {
  const body = (s: string): string => clip(s.trim(), 2_000, 'cut')
  switch (it.kind) {
    case 'user':
      return `${it.from ? it.from.name : 'User'} to ${name}: ${body(it.text)}`
    case 'text':
      return it.text.trim() ? `${name}: ${body(it.text)}` : null
    case 'tool':
      return `[${it.title}${it.status === 'ok' ? '' : `, ${it.status}`}]`
    case 'notice':
      return it.level === 'info' ? null : `[${it.level}: ${body(it.text)}]`
    default:
      return null
  }
}

function modelLine(m: ModelOption): string {
  return `${m.id}${m.isDefault ? ' (default)' : ''}${m.efforts.length ? `, thinking ${m.efforts.join('/')}` : ''}`
}

// ─── Checking what the model asked for ─────────────────────────────────────

function opt(args: Record<string, unknown>, key: string): string | null {
  const v = args[key]
  if (v === undefined || v === null || v === '') return null
  if (typeof v !== 'string') throw new ToolError(`${key} must be text.`)
  return v.trim() || null
}

function need(args: Record<string, unknown>, key: string): string {
  const v = opt(args, key)
  if (!v) throw new ToolError(`${key} is missing.`)
  return v
}

function notReady(p: ProviderState | undefined): string | null {
  if (p?.auth === 'checking') return 'AgentLoca is still checking it, try again in a few seconds'
  if (!p?.installed) return 'not installed on this PC'
  if (p.auth !== 'in') return `the user is not signed in to ${PROVIDER_META[p.id].name}`
  return null
}

function pickModel(brain: Brain, p: ProviderState, model: string | null, thinking: string | null): { model: string | null; effort: string | null } {
  const hit = model === null ? null : p.models.find((m) => same(m.id, model) || same(m.label, model))
  if (hit === undefined) throw new ToolError(`${brain} has no model called ${model}. ${p.models.length ? `Valid: ${p.models.map((m) => m.id).join(', ')}.` : ''} Or leave model out for the default.`)
  if (thinking === null) return { model: hit?.id ?? null, effort: null }
  const uses = hit ?? p.models.find((m) => m.isDefault) ?? p.models[0]
  const level = uses?.efforts.find((e) => same(e, thinking))
  if (!level) throw new ToolError(uses?.efforts.length ? `${uses.id} has no thinking level called ${thinking}. Valid: ${uses.efforts.join(', ')}.` : `${uses?.id ?? brain} has no thinking levels. Leave thinking out.`)
  return { model: hit?.id ?? null, effort: level }
}

/** The lead's folder or one inside it, with links and `..` resolved first. */
function insideFolder(base: string, wanted: string | null): string {
  if (!wanted) return base
  const target = resolve(base, wanted)
  let root: string
  let real: string
  try {
    root = realpathSync.native(base)
    real = realpathSync.native(target)
  } catch {
    throw new ToolError(`The folder ${target} does not exist. Create it first, or leave folder out to use yours.`)
  }
  // path.relative ignores case on Windows, like the file system does.
  const rel = relative(root, real)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new ToolError(`${target} is outside your folder. An agent you bring in works in ${base} or a folder inside it.`)
  if (!statSync(real).isDirectory()) throw new ToolError(`${target} is a file, not a folder.`)
  // The resolved path, so swapping a link later changes nothing.
  return rel ? real : base
}
