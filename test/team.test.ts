import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Hub } from '../src/main/hub.ts'
import type { Adapter, AdapterHost, AdapterOptions, ProviderModule } from '../src/main/providers/adapter.ts'
import { Store } from '../src/main/store.ts'
import type { Delivery, TeamHost, TeamPort } from '../src/main/team-contract.ts'
import { messageLimit, startTeam, turnLimit } from '../src/main/team.ts'
import type { AgentView, Item, NewAgent, ProviderId, ProviderState, Sender } from '../src/shared/types.ts'
import { MAX_TEAM } from '../src/shared/types.ts'

const provider = (id: ProviderId, over: Partial<ProviderState> = {}): ProviderState => ({
  id,
  installed: true,
  binary: id,
  version: '1',
  auth: 'in',
  plan: null,
  models: [
    { id: `${id}-big`, label: 'Big', efforts: ['low', 'high'], isDefault: true },
    { id: `${id}-small`, label: 'Small', efforts: [] }
  ],
  usage: [],
  usageAt: null,
  error: null,
  ...over
})

interface Sent {
  to: string
  text: string
  from: string
  wake: boolean
}

class FakeHost implements TeamHost {
  list: AgentView[] = []
  sent: Sent[] = []
  notices: string[] = []
  stopped: string[] = []
  chats = new Map<string, Item[]>()
  halted = new Set<string>()
  cannotSteer = new Set<string>()
  broken = new Set<string>()
  states: Record<ProviderId, ProviderState> = {
    claude: provider('claude'),
    codex: provider('codex'),
    google: provider('google', { installed: false, auth: 'out' })
  }

  add(name: string, over: Partial<AgentView> = {}): AgentView {
    const a: AgentView = {
      id: `id-${name}`,
      name,
      provider: 'claude',
      cwd: tmpdir(),
      model: null,
      effort: null,
      autonomy: 'ask',
      control: false,
      createdAt: 0,
      lastActiveAt: 0,
      sessionId: null,
      parentId: null,
      status: 'idle',
      unread: false,
      approvals: [],
      queue: [],
      activity: null,
      turnStartedAt: null,
      contextPct: null,
      preview: '',
      ...over
    }
    this.list.push(a)
    return a
  }
  agent(id: string): AgentView | undefined {
    return this.list.find((a) => a.id === id)
  }
  agents(): AgentView[] {
    return this.list
  }
  provider(id: ProviderId): ProviderState {
    return this.states[id]
  }
  create(input: NewAgent): AgentView {
    return this.add(input.name, { ...input, parentId: input.parentId ?? null })
  }
  async deliver(toId: string, text: string, from: Sender, wake: boolean): Promise<Delivery> {
    const a = this.agent(toId)!
    if (wake && this.broken.has(toId)) throw new Error('Codex is not signed in.')
    this.sent.push({ to: a.name, text, from: from.name, wake })
    const wait = (): void => void a.queue.push({ id: String(this.sent.length), text, images: [], from })
    if (this.halted.has(toId)) return wait(), 'held'
    if (a.status === 'working') return this.cannotSteer.has(toId) ? (wait(), 'queued') : 'now'
    if (!wake) return wait(), 'queued'
    a.queue = []
    a.status = 'working'
    return 'now'
  }
  transcript(id: string): Item[] {
    return this.chats.get(id) ?? []
  }
  async stop(id: string): Promise<void> {
    this.stopped.push(id)
  }
  notice(id: string, level: string, text: string): void {
    this.notices.push(`${this.agent(id)!.name} ${level}: ${text}`)
  }
}

type Reply = { status: number; body: any }

function post(url: string, body: unknown, headers: Record<string, string> = {}, method = 'POST'): Promise<Reply> {
  const { hostname, port, pathname } = new URL(url)
  return new Promise((done, fail) => {
    const req = request({ hostname, port, path: pathname, method, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      let s = ''
      res.on('data', (d) => (s += d))
      res.on('end', () => done({ status: res.statusCode!, body: s ? JSON.parse(s) : null }))
    })
    req.on('error', fail)
    req.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body))
  })
}

const rpc = (port: TeamPort, agentId: string, method: string, params: object = {}): Promise<Reply> => {
  const ch = port.channelFor(agentId)
  return post(ch.url, { jsonrpc: '2.0', id: 1, method, params }, { authorization: `Bearer ${ch.token}` })
}

/** Call a tool; returns its text and whether it was refused. */
async function use(port: TeamPort, who: AgentView, name: string, args: object = {}): Promise<{ text: string; refused: boolean }> {
  const { status, body } = await rpc(port, who.id, 'tools/call', { name, arguments: args })
  assert.equal(status, 200)
  assert.ok(body.result, JSON.stringify(body))
  return { text: body.result.content[0].text, refused: body.result.isError }
}

async function setup(t: TestContext): Promise<{ host: FakeHost; port: TeamPort; dir: string }> {
  const host = new FakeHost()
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'loca-team-')))
  const port = await startTeam(host, join(dir, 'channel'))
  t.after(() => {
    port.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { host, port, dir }
}

const tick = (): Promise<void> => sleep(5)

test('only the right token on a local, non-browser request gets in', async (t) => {
  const { host, port } = await setup(t)
  const a = host.add('Ana')
  const { url, token } = port.channelFor(a.id)
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' }
  const auth = { authorization: `Bearer ${token}` }

  assert.equal((await post(url, ping, auth)).status, 200)
  assert.equal((await post(url, ping)).status, 401)
  assert.equal((await post(url, ping, { authorization: `Bearer ${token}x` })).status, 401)
  assert.equal((await post(url, ping, { ...auth, origin: 'http://localhost' })).status, 403)
  assert.equal((await post(url, ping, { ...auth, host: 'evil.example' })).status, 403)
  assert.equal((await post(url, ping, { ...auth, host: `evil.example:${new URL(url).port}` })).status, 403)
  assert.equal((await post(url.replace('/mcp', '/other'), ping, auth)).status, 404)
  assert.equal((await post(url, undefined, auth, 'GET')).status, 405)
  assert.equal((await post(url, undefined, auth, 'DELETE')).status, 405)
  assert.equal((await post(url, 'nope', auth)).status, 400)
  assert.equal((await post(url, `"${'x'.repeat(1024 * 1024)}"`, auth)).status, 413)

  assert.equal(port.channelFor(a.id).token, token, 'stable')
  const own = port.channelFor(a.id).dir
  assert.ok(existsSync(own))
  port.forget(a.id)
  assert.equal((await post(url, ping, auth)).status, 401, 'revoked')
  await sleep(50)
  assert.equal(existsSync(own), false)
})

test('speaks MCP', async (t) => {
  const { host, port } = await setup(t)
  const lead = host.add('Ana')
  const sub = host.add('Beto', { parentId: lead.id })
  const init = await rpc(port, lead.id, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} })
  assert.equal(init.body.result.protocolVersion, '2025-06-18')
  assert.equal((await rpc(port, lead.id, 'initialize', { protocolVersion: '1999-01-01' })).body.result.protocolVersion, '2025-11-25')

  const { url, token } = port.channelFor(lead.id)
  const note = await post(url, { jsonrpc: '2.0', method: 'notifications/initialized' }, { authorization: `Bearer ${token}` })
  assert.deepEqual(note, { status: 202, body: null })
  assert.equal((await rpc(port, lead.id, 'resources/list')).body.error.code, -32601)

  const names = async (a: AgentView): Promise<string[]> => (await rpc(port, a.id, 'tools/list')).body.result.tools.map((x: { name: string }) => x.name)
  assert.deepEqual(await names(lead), ['list_agents', 'spawn_agent', 'send_message', 'read_chat', 'stop_agent'])
  assert.deepEqual(await names(sub), ['list_agents', 'send_message', 'read_chat'])
  assert.ok((await rpc(port, sub.id, 'tools/call', { name: 'spawn_agent', arguments: {} })).body.error, 'not even by name')
})

test('the token decides who is asking', async (t) => {
  const { host, port } = await setup(t)
  const lead = host.add('Ana', { status: 'working', activity: 'Reading' })
  const sub = host.add('Beto', { parentId: lead.id, provider: 'codex', status: 'needs-you' })
  host.add('Zoe')

  const forLead = (await use(port, lead, 'list_agents')).text
  assert.match(forLead, /- Ana \(you, lead\): claude, working: Reading/)
  assert.match(forLead, /- Beto: codex, waiting for the user/)
  assert.match(forLead, new RegExp(`bring in ${MAX_TEAM - 1} more`))
  assert.match(forLead, /- claude: claude-big \(default\), thinking low\/high; claude-small/)
  assert.match(forLead, /- gemini: not available, not installed/)
  const forSub = (await use(port, sub, 'list_agents')).text
  assert.match(forSub, /- Beto \(you\)/)
  assert.doesNotMatch(forSub, /bring in/)
  assert.doesNotMatch(forLead + forSub, /Zoe/, 'other teams stay out of sight')
})

test('a lead brings in an agent with its own freedom, never more', async (t) => {
  const { host, port, dir } = await setup(t)
  const lead = host.add('Ana', { cwd: dir, autonomy: 'edits' })
  const r = await use(port, lead, 'spawn_agent', { name: 'Beto', brain: 'codex', task: 'Fix the tests', model: 'SMALL', autonomy: 'full' })
  assert.equal(r.refused, false, r.text)
  const beto = host.agent('id-Beto')!
  assert.deepEqual([beto.parentId, beto.provider, beto.autonomy, beto.cwd, beto.model, beto.effort], [lead.id, 'codex', 'edits', dir, 'codex-small', null])
  assert.deepEqual(host.sent, [{ to: 'Beto', text: 'Fix the tests', from: 'Ana', wake: true }])

  const no = async (args: object, why: RegExp): Promise<void> => {
    const x = await use(port, lead, 'spawn_agent', { name: 'Caro', brain: 'claude', task: 'x', ...args })
    assert.equal(x.refused, true, x.text)
    assert.match(x.text, why)
  }
  await no({ name: 'beto' }, /already a beto/)
  await no({ name: 'All' }, /already means something/)
  await no({ task: ' ' }, /task is missing/)
  await no({ brain: 'gemini' }, /not installed.*Available now: claude, codex/)
  await no({ brain: 'toString' }, /no brain called/)
  await no({ model: 'gpt-1' }, /Valid: claude-big, claude-small/)
  await no({ thinking: 'max' }, /Valid: low, high/)
  await no({ model: 'claude-small', thinking: 'low' }, /no thinking levels/)
  assert.equal(host.list.length, 2, 'refusals create nobody')

  for (let i = host.list.length - 1; i < MAX_TEAM; i++) assert.equal((await use(port, lead, 'spawn_agent', { name: `N${i}`, brain: 'claude', task: 'x' })).refused, false)
  await no({}, /team is full/)
})

test('an agent works in its lead’s folder or below, whatever the path says', async (t) => {
  const { host, port, dir } = await setup(t)
  const home = join(dir, 'Home')
  mkdirSync(join(home, 'app', 'src'), { recursive: true })
  mkdirSync(join(dir, 'Home-other'))
  mkdirSync(join(home, '..stuff'))
  writeFileSync(join(home, 'file.txt'), '')
  symlinkSync(join(dir, 'Home-other'), join(home, 'sneaky'), 'junction')
  const lead = host.add('Ana', { cwd: home })
  let n = 0
  const go = async (folder: string): Promise<{ text: string; refused: boolean; cwd?: string }> => {
    const name = `S${n++}`
    const r = await use(port, lead, 'spawn_agent', { name, brain: 'claude', task: 'x', folder })
    const made = host.agent(`id-${name}`)
    host.list = host.list.filter((a) => a !== made)
    return { ...r, cwd: made?.cwd }
  }
  assert.equal((await go('app/src')).cwd, join(home, 'app', 'src'))
  assert.equal((await go('.')).cwd, home)
  assert.equal((await go('..stuff')).cwd, join(home, '..stuff'))
  if (process.platform === 'win32') assert.equal((await go(join(home, 'app').toUpperCase())).cwd, join(home, 'app'))
  for (const bad of ['..', '../Home-other', join(dir, 'Home-other'), 'sneaky', 'app/../../Home-other']) {
    const r = await go(bad)
    assert.ok(r.refused && r.cwd === undefined, bad)
    assert.match(r.text, /outside your folder/)
  }
  assert.match((await go('nope')).text, /does not exist/)
  assert.match((await go('file.txt')).text, /is a file/)
})

test('messages stay on the team and say what happened', async (t) => {
  const { host, port } = await setup(t)
  const lead = host.add('Ana')
  const beto = host.add('Beto', { parentId: lead.id })
  const caro = host.add('Caro', { parentId: lead.id, provider: 'google' })
  host.add('Zoe')
  host.cannotSteer.add(caro.id)
  const say = (who: AgentView, to: string): Promise<{ text: string; refused: boolean }> => use(port, who, 'send_message', { to, text: 'hi' })

  assert.match((await say(beto, 'lead')).text, /Ana is starting on it/)
  assert.match((await say(beto, 'ana')).text, /Ana is reading it now/)
  assert.match((await say(beto, 'Caro')).text, /Caro is starting/)
  assert.match((await say(beto, 'Caro')).text, /Caro is busy and reads it when/)
  host.halted.add(beto.id)
  assert.match((await say(lead, 'Beto')).text, /user stopped Beto/)
  for (const [who, to, why] of [
    [beto, 'Zoe', /Nobody on your team is called Zoe. There is Ana, Caro/],
    [beto, 'Beto', /That is you/],
    [lead, 'lead', /You are the lead/],
    [host.agent('id-Zoe')!, 'Ana', /Nobody else/],
    [host.agent('id-Zoe')!, 'all', /Nobody else/]
  ] as const) {
    const r = await say(who, to)
    assert.ok(r.refused)
    assert.match(r.text, why)
  }
  host.broken.add(caro.id)
  caro.status = 'idle'
  const bad = await say(lead, 'Caro')
  assert.ok(bad.refused)
  assert.match(bad.text, /did not get it: Codex is not signed in/)
})

test('a lead’s message to all wakes everyone, a sub-agent’s wakes nobody', async (t) => {
  const { host, port } = await setup(t)
  const lead = host.add('Ana')
  const subs = ['Beto', 'Caro'].map((n) => host.add(n, { parentId: lead.id }))
  const fromSub = await use(port, subs[0], 'send_message', { to: 'all', text: 'I renamed utils.ts' })
  assert.match(fromSub.text, /Ana is idle and sees it the next time/)
  assert.deepEqual(host.list.map((a) => a.status), ['idle', 'idle', 'idle'])
  await use(port, lead, 'send_message', { to: 'all', text: 'Phase two' })
  assert.deepEqual(host.list.map((a) => a.status), ['idle', 'working', 'working'])
})

test('reading and stopping teammates', async (t) => {
  const { host, port } = await setup(t)
  const lead = host.add('Ana')
  const beto = host.add('Beto', { parentId: lead.id, status: 'working' })
  host.chats.set(beto.id, [
    { id: '1', ts: 0, kind: 'user', text: 'Fix it', from: { agentId: lead.id, name: 'Ana' } },
    { id: '2', ts: 0, kind: 'thinking', text: 'private' },
    { id: '3', ts: 0, kind: 'tool', tool: 'command', title: 'Run npm test', status: 'error' },
    { id: '4', ts: 0, kind: 'text', text: 'Two tests fail.' }
  ])
  assert.equal((await use(port, lead, 'read_chat', { agent: 'Beto' })).text, 'Ana to Beto: Fix it\n[Run npm test, error]\nBeto: Two tests fail.')
  assert.equal((await use(port, lead, 'read_chat', { agent: 'Beto', last: 1 })).text, 'Beto: Two tests fail.')
  host.chats.set(beto.id, Array.from({ length: 50 }, (_, i): Item => ({ id: String(i), ts: 0, kind: 'text', text: `${i} ${'y'.repeat(900)}` })))
  const long = (await use(port, lead, 'read_chat', { agent: 'Beto', last: 50 })).text
  assert.ok(long.length < 8_200 && long.startsWith('[older entries left out]') && long.includes('Beto: 49 '))

  assert.match((await use(port, lead, 'stop_agent', { agent: 'Beto' })).text, /Beto is stopping/)
  assert.deepEqual(host.stopped, [beto.id])
  port.turnEnded(beto.id, 'stopped', { agentId: lead.id, name: 'Ana' }, '')
  await tick()
  assert.equal(host.sent.length, 0, 'the lead knows, it did it')
})

test('a sub-agent’s result goes to its lead by itself', async (t) => {
  const { host, port } = await setup(t)
  const lead = host.add('Ana')
  const beto = host.add('Beto', { parentId: lead.id })
  const byAna = { agentId: lead.id, name: 'Ana' }
  const end = async (...args: ['done' | 'stopped' | 'error', Sender | null, string]): Promise<Sent | undefined> => {
    host.sent = []
    lead.status = 'idle'
    port.turnEnded(beto.id, ...args)
    await tick()
    assert.ok(host.sent.length <= 1)
    return host.sent[0]
  }
  assert.deepEqual(await end('done', byAna, 'All 12 tests pass.'), { to: 'Ana', text: 'Finished. My answer:\n\nAll 12 tests pass.', from: 'Beto', wake: true })
  assert.match((await end('done', byAna, '  '))!.text, /without a written answer/)
  assert.match((await end('error', byAna, 'Plan limit reached.'))!.text, /not finished\.\n\nPlan limit reached/)
  const stopped = await end('stopped', byAna, 'half')
  assert.ok(stopped!.wake === false && /user stopped me/.test(stopped!.text))
  assert.equal(await end('done', null, 'You asked me directly'), undefined, 'the person’s own turn is not reported')

  host.sent = []
  port.turnEnded(lead.id, 'done', { agentId: beto.id, name: 'Beto' }, 'thanks')
  await tick()
  assert.equal(host.sent.length, 0, 'a lead reports to nobody')

  host.broken.add(lead.id)
  assert.equal((await end('done', byAna, 'Kept'))!.wake, false, 'a lead that cannot start still gets it later')
})

test('agents cannot keep each other going without the person', async (t) => {
  const { host, port } = await setup(t)
  const lead = host.add('Ana')
  const beto = host.add('Beto', { parentId: lead.id })
  const caro = host.add('Caro', { parentId: lead.id })
  const other = host.add('Zoe')
  const zed = host.add('Zed', { parentId: other.id })
  // Endless politeness: Ana thanks Beto, Beto's answer goes back to Ana.
  let rounds = 0
  for (; rounds < 100; rounds++) {
    lead.status = 'idle'
    if (!/starting/.test((await use(port, lead, 'send_message', { to: 'Beto', text: 'Thanks!' })).text)) break
    beto.status = 'idle'
    port.turnEnded(beto.id, 'done', { agentId: lead.id, name: 'Ana' }, 'You are welcome!')
    await tick()
  }
  assert.equal(rounds, turnLimit(2) / 2)
  assert.deepEqual(host.notices, [`Ana warn: Paused after ${turnLimit(2)} automatic turns. Write anything here to let the team continue.`])

  // Busy agents are not handed anything that would start one more turn.
  caro.status = 'working'
  host.sent = []
  const r = await use(port, beto, 'send_message', { to: 'Caro', text: 'Later' })
  assert.match(r.text, /Not delivered yet.*End your turn/)
  assert.equal(host.sent.length, 0)
  caro.status = 'idle'
  port.turnEnded(caro.id, 'done', null, '')
  await tick()
  assert.deepEqual(host.sent, [{ to: 'Caro', text: 'Later', from: 'Beto', wake: false }])
  assert.equal(host.notices.length, 1, 'said once')
  assert.match((await use(port, other, 'send_message', { to: 'Zed', text: 'Go' })).text, /starting/, 'other teams go on')
  assert.equal(zed.status, 'working')

  // The person writes to the lead: the others wake up, with what was waiting.
  host.sent = []
  port.humanSpoke(lead.id)
  await tick()
  assert.deepEqual(host.sent.map((s) => [s.to, s.wake]), [['Beto', true], ['Caro', true]])
  assert.deepEqual([beto.status, caro.status], ['working', 'working'])
  assert.match((await use(port, beto, 'send_message', { to: 'lead', text: 'ok' })).text, /starting/)
})

test('two busy agents cannot chat forever inside their turns', async (t) => {
  const { host, port } = await setup(t)
  const lead = host.add('Ana', { status: 'working' })
  host.add('Beto', { parentId: lead.id, status: 'working' })
  for (let i = 0; i < messageLimit(1); i++) assert.equal((await use(port, lead, 'send_message', { to: 'Beto', text: 'hm' })).refused, false)
  const r = await use(port, lead, 'send_message', { to: 'Beto', text: 'hm' })
  assert.ok(r.refused)
  assert.match(r.text, /which is the limit/)
  port.humanSpoke(lead.id)
  assert.equal((await use(port, lead, 'send_message', { to: 'Beto', text: 'hm' })).refused, false)
})

test('waiting messages for a busy agent count as one more turn', async (t) => {
  const { host, port } = await setup(t)
  const lead = host.add('Ana', { status: 'working' })
  const gem = host.add('Gem', { parentId: lead.id, status: 'working' })
  host.cannotSteer.add(gem.id)
  for (let i = 0; i < turnLimit(1) + 5; i++) assert.match((await use(port, lead, 'send_message', { to: 'Gem', text: 'x' })).text, /busy/)
  assert.equal(host.notices.length, 0)
})

test('a hundred agents all get to work and report before the team pauses', async (t) => {
  const { host, port, dir } = await setup(t)
  const lead = host.add('Ana', { cwd: dir, status: 'working' })
  for (let i = 0; i < 100; i++) assert.equal((await use(port, lead, 'spawn_agent', { name: `N${i}`, brain: 'claude', task: 'x' })).refused, false)
  lead.status = 'idle'
  for (const sub of host.list.filter((a) => a.parentId)) {
    lead.status = sub.status = 'idle'
    port.turnEnded(sub.id, 'done', { agentId: lead.id, name: 'Ana' }, 'Did it.')
  }
  await tick()
  assert.equal(host.sent.filter((s) => s.to === 'Ana' && s.wake).length, 100)
  assert.match((await use(port, lead, 'send_message', { to: 'all', text: 'Round two' })).text, /N99 is starting/)
  assert.deepEqual(host.notices, [])
  // Nobody needs a hundred names in their system prompt.
  for (const a of host.list.slice(0, 2)) assert.match(port.channelFor(a.id).instructions(), /N11 \(Claude\).*and \d\d more, see list_agents/)
})

test('instructions fit the role an agent has right now', async (t) => {
  const { host, port } = await setup(t)
  const ana = host.add('Ana')
  const text = (a: AgentView): string => port.channelFor(a.id).instructions()
  assert.match(text(ana), /You are Ana.*You work on your own right now/)
  assert.match(text(ana), /Only do that when the user asks/)
  const beto = host.add('Beto', { parentId: ana.id, provider: 'codex' })
  assert.match(text(ana), /You lead a team: Beto \(Codex\)/)
  assert.match(text(beto), /You work for Ana \(Claude\)/)
  for (const a of [ana, beto]) assert.match(text(a), /never stands in for the user's approval/)
})

// ─── Against the real hub ──────────────────────────────────────────────────

class ScriptedAdapter implements Adapter {
  canSteer = true
  got: string[] = []
  opts: AdapterOptions
  host: AdapterHost
  constructor(opts: AdapterOptions, host: AdapterHost) {
    this.opts = opts
    this.host = host
  }
  async send(text: string): Promise<void> {
    this.got.push(text)
    this.host.turnStarted()
  }
  say(text: string): void {
    this.host.item({ id: `t${this.got.length}`, ts: Date.now(), kind: 'text', text })
    this.host.turnEnded('done')
  }
  async interrupt(): Promise<void> {
    this.host.turnEnded('stopped')
  }
  answer(): void {}
  configure(): void {}
  dispose(): void {}
}

test('hub and team together: spawn, work, report, wake', async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'loca-teamhub-')))
  const adapters: ScriptedAdapter[] = []
  const mod = (id: ProviderId): ProviderModule => ({
    id,
    find: () => id,
    probe: async () => ({ version: null, signedIn: true, plan: null, models: [], usage: [], error: null }),
    create: (opts, h) => {
      const a = new ScriptedAdapter(opts, h)
      adapters.push(a)
      return a
    },
    installCommand: '',
    loginArgs: [],
    apiKeyVars: []
  })
  const store = new Store(join(dir, 'data'))
  const hub = new Hub({
    store,
    providers: { claude: mod('claude'), codex: mod('codex'), google: mod('google') },
    provider: (id) => provider(id),
    recheck: async (id) => provider(id),
    usage: () => {},
    env: () => ({}),
    emit: () => {},
    notify: () => {}
  })
  const port = await startTeam(hub, join(dir, 'channel'))
  hub.attachTeam(port)
  t.after(async () => {
    hub.dispose()
    port.close()
    await sleep(20)
    rmSync(dir, { recursive: true, force: true })
  })

  const ana = hub.create({ name: 'Ana', provider: 'claude', cwd: dir, model: null, effort: null, autonomy: 'edits' }, true)
  await hub.send(ana.id, 'Get Beto to check the tests')
  const lead = adapters[0]
  assert.equal(lead.opts.channel?.token, port.channelFor(ana.id).token)

  const r = await use(port, ana, 'spawn_agent', { name: 'Beto', brain: 'codex', task: 'Run the tests' })
  assert.equal(r.refused, false, r.text)
  const beto = hub.agents().find((a) => a.name === 'Beto')!
  assert.deepEqual([beto.parentId, beto.autonomy, beto.status], [ana.id, 'edits', 'working'])
  const sub = adapters[1]
  assert.match(sub.got[0], /Message from Ana.*\nRun the tests/)

  lead.say('Beto is on it.')
  assert.equal(hub.agent(ana.id)!.status, 'idle')
  sub.say('All green.')
  await tick()
  assert.equal(hub.agent(ana.id)!.status, 'working', 'the report woke the lead')
  assert.match(lead.got[1], /Message from Beto[^]*Finished\. My answer:\n\nAll green\./)
  const last = hub.transcript(ana.id).at(-1)
  assert.ok(last?.kind === 'user' && last.from?.name === 'Beto')

  // Stopped by the person: the lead hears of it but stays asleep.
  lead.say('Tests are green.')
  await use(port, ana, 'send_message', { to: 'Beto', text: 'Again' })
  await hub.halt(beto.id)
  await tick()
  assert.equal(hub.agent(ana.id)!.status, 'idle')
  assert.match(hub.agent(ana.id)!.queue[0].text, /user stopped me/)
  assert.match((await use(port, ana, 'send_message', { to: 'Beto', text: 'Go on' })).text, /user stopped Beto/)
})
