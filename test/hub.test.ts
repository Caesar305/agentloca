import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { childEnv } from '../src/main/env.ts'
import { Hub, previewOf } from '../src/main/hub.ts'
import type { Adapter, AdapterHost, AdapterOptions, ProviderModule } from '../src/main/providers/adapter.ts'
import { killTogether, killTreeSync } from '../src/main/providers/proc.ts'
import { Store } from '../src/main/store.ts'
import type { AgentView, AppEvent, ApprovalAnswer, Item, NewAgent, ProviderId, ProviderState } from '../src/shared/types.ts'
import { MAX_TEAM } from '../src/shared/types.ts'

class FakeAdapter implements Adapter {
  canSteer = true
  sent: string[] = []
  answers: [string, ApprovalAnswer][] = []
  configured: unknown[] = []
  interrupts = 0
  disposed = false
  background = false
  onSend: () => void | Promise<void> = () => this.host.turnStarted()
  onInterrupt: () => void | Promise<void> = () => this.host.turnEnded('stopped')
  opts: AdapterOptions
  host: AdapterHost
  constructor(opts: AdapterOptions, host: AdapterHost) {
    this.opts = opts
    this.host = host
  }
  async send(text: string): Promise<void> {
    await this.onSend()
    this.sent.push(text)
  }
  async interrupt(): Promise<void> {
    this.interrupts++
    await this.onInterrupt()
  }
  answer(id: string, a: ApprovalAnswer): void {
    this.answers.push([id, a])
  }
  configure(next: unknown): void {
    this.configured.push(next)
  }
  dispose(): void {
    this.disposed = true
  }
}

const GB = 1024 ** 3

function setup(t: TestContext, prep: (a: FakeAdapter) => void = () => {}, dir = mkdtempSync(join(tmpdir(), 'loca-')), pc = { free: 64 * GB }) {
  const events: AppEvent[] = []
  const notes: string[] = []
  const made: FakeAdapter[] = []
  const state: ProviderState = {
    id: 'claude',
    installed: true,
    binary: 'fake.exe',
    version: '1',
    auth: 'in',
    plan: null,
    models: [],
    usage: [],
    usageAt: null,
    error: null
  }
  const mod: ProviderModule = {
    id: 'claude',
    find: () => 'fake.exe',
    probe: () => Promise.reject(new Error('unused')),
    create(opts, host) {
      const a = new FakeAdapter(opts, host)
      prep(a)
      made.push(a)
      return a
    },
    installCommand: '',
    loginArgs: [],
    apiKeyVars: ['ANTHROPIC_API_KEY']
  }
  const store = new Store(dir)
  const hub = new Hub({
    store,
    providers: { claude: mod, codex: mod, google: mod },
    provider: () => state,
    recheck: async () => state,
    usage: () => {},
    env: () => ({}),
    emit: (e) => events.push(structuredClone(e)),
    notify: (a, kind) => notes.push(`${a.name}:${kind}`),
    deltaMs: 5,
    stopGraceMs: 40,
    freeMemory: () => pc.free,
    roomMs: 5
  })
  t.after(() => {
    hub.dispose()
    if (existsSync(dir)) store.flush() // two setups can share a folder
    rmSync(dir, { recursive: true, force: true })
  })
  const input: NewAgent = { name: 'Ada', provider: 'claude', cwd: dir, model: null, effort: null, autonomy: 'ask' }
  const now = (id: string): AgentView => hub.get(id)
  const kinds = (id: string): string[] => hub.transcript(id).map((i) => (i.kind === 'turn' ? `turn:${i.outcome}` : i.kind))
  return { hub, store, dir, events, notes, made, state, input, now, kinds }
}

const text = (id: string, body: string, streaming = false): Item => ({ id, ts: 1, kind: 'text', text: body, streaming })

test('a turn goes idle, working, idle and leaves a turn marker', async (t) => {
  const { hub, input, made, now, kinds, events } = setup(t)
  const { id } = hub.create(input)
  assert.equal(now(id).status, 'idle')
  await hub.send(id, 'hello')
  assert.equal(now(id).status, 'working')
  assert.ok(now(id).turnStartedAt)
  assert.deepEqual(made[0].sent, ['hello'])
  made[0].host.session('s1')
  made[0].host.item(text('m1', 'Hi **there**'))
  made[0].host.turnEnded('done')
  assert.equal(now(id).status, 'idle')
  assert.equal(now(id).preview, 'Hi there')
  assert.equal(now(id).sessionId, 's1')
  assert.deepEqual(kinds(id), ['user', 'text', 'turn:done'])
  const statuses = events.flatMap((e) => (e.type === 'agent' ? [e.agent.status] : []))
  assert.deepEqual([...new Set(statuses)], ['idle', 'working'])
})

test('a turn the CLI starts by itself counts as working', async (t) => {
  const { hub, input, made, now } = setup(t)
  const { id } = hub.create(input)
  await hub.send(id, 'a')
  made[0].host.turnEnded('done')
  made[0].host.turnStarted()
  assert.equal(now(id).status, 'working')
  made[0].host.turnEnded('error')
  assert.equal(now(id).status, 'error')
})

test('steers when the CLI can, queues when it cannot, then sends the queue as one turn', async (t) => {
  const steer = setup(t)
  const a = steer.hub.create(steer.input).id
  await steer.hub.send(a, 'one')
  await steer.hub.send(a, 'two')
  assert.deepEqual(steer.made[0].sent, ['one', 'two'])

  const { hub, input, made, now, notes, kinds } = setup(t, (x) => (x.canSteer = false))
  const { id } = hub.create(input)
  await hub.send(id, 'one')
  await hub.send(id, 'two')
  await hub.send(id, 'three')
  await hub.send(id, 'oops')
  assert.deepEqual(now(id).queue.map((q) => q.text), ['two', 'three', 'oops'])
  hub.unqueue(id, now(id).queue[2].id)
  made[0].host.turnEnded('done')
  await sleep(1)
  assert.deepEqual(made[0].sent, ['one', 'two\n\nthree'])
  assert.equal(now(id).queue.length, 0)
  assert.equal(now(id).status, 'working')
  assert.deepEqual(notes, [], 'no "done" toast while there is more to do')
  assert.deepEqual(kinds(id), ['user', 'turn:done', 'user', 'user'])
})

test('two quick messages keep their order while the CLI starts', async (t) => {
  const { hub, input, made } = setup(t, (a) => {
    a.onSend = async () => {
      await sleep(10)
      a.host.turnStarted()
    }
  })
  const { id } = hub.create(input)
  await Promise.all([hub.send(id, 'first'), hub.send(id, 'second')])
  assert.deepEqual(made[0].sent, ['first', 'second'])
})

test('stop pauses the queue in view until the next send', async (t) => {
  const { hub, input, made, now } = setup(t, (x) => (x.canSteer = false))
  const { id } = hub.create(input)
  await hub.send(id, 'one')
  await hub.send(id, 'two')
  await hub.stop(id)
  await sleep(1)
  assert.equal(now(id).status, 'idle')
  assert.deepEqual(now(id).queue.map((q) => q.text), ['two'])
  assert.deepEqual(made[0].sent, ['one'])
  await hub.send(id, 'three')
  assert.deepEqual(made[0].sent, ['one', 'two\n\nthree'])
})

test('a message typed while stopping goes out once it has stopped', async (t) => {
  const { hub, input, made, now } = setup(t, (x) => (x.onInterrupt = () => {}))
  const { id } = hub.create(input)
  await hub.send(id, 'one')
  await hub.stop(id)
  assert.equal(now(id).activity, 'Stopping')
  await hub.send(id, 'actually, do this')
  assert.deepEqual(made[0].sent, ['one'])
  made[0].host.turnEnded('stopped')
  await sleep(1)
  assert.deepEqual(made[0].sent, ['one', 'actually, do this'])
})

test('stop works on a CLI that ignores it, and the next send resumes', async (t) => {
  const { hub, input, made, now, kinds } = setup(t, (x) => (x.onInterrupt = () => new Promise(() => {})))
  const { id } = hub.create(input)
  await hub.send(id, 'one')
  made[0].host.session('s9')
  void hub.stop(id)
  await sleep(70)
  assert.equal(now(id).status, 'idle')
  assert.ok(made[0].disposed)
  made[0].host.item(text('late', 'from a dead process'))
  assert.deepEqual(kinds(id), ['user', 'turn:stopped'])
  await hub.send(id, 'two')
  assert.equal(made[1].opts.sessionId, 's9')
})

test('stop during startup keeps the message', async (t) => {
  let release = (): void => {}
  const { hub, input, made, now } = setup(t, (a) => {
    a.onSend = () => new Promise<void>((_, reject) => (release = () => reject(new Error('interrupted'))))
    a.onInterrupt = () => release()
  })
  const { id } = hub.create(input)
  const sending = hub.send(id, 'careful')
  await sleep(1)
  await hub.stop(id)
  await sending
  assert.equal(now(id).status, 'idle')
  assert.deepEqual(now(id).queue.map((q) => q.text), ['careful'])
  assert.equal(made[0].interrupts, 1)
  assert.ok(!hub.transcript(id).some((i) => i.kind === 'notice'))
})

test('approvals ask, answer, and full send skips all but questions', async (t) => {
  const { hub, input, made, now, notes } = setup(t)
  const { id } = hub.create(input)
  hub.setVisible([])
  await hub.send(id, 'go')
  const { host, answers } = made[0]
  const req = { kind: 'command' as const, title: 'Run a command', body: 'rm x', canRemember: true }
  host.approval({ ...req, id: 'a' })
  assert.equal(now(id).status, 'needs-you')
  assert.deepEqual(notes, ['Ada:needs-you'])
  hub.answer(id, 'a', { decision: 'deny', message: 'no' })
  assert.deepEqual(answers, [['a', { decision: 'deny', message: 'no' }]])
  assert.equal(now(id).status, 'working')
  hub.answer(id, 'a', { decision: 'allow' })
  assert.equal(answers.length, 1, 'answered once')

  host.approval({ ...req, id: 'b' })
  host.approval({ ...req, id: 'q1', kind: 'question' })
  hub.update(id, { autonomy: 'full' })
  assert.deepEqual(answers[1], ['b', { decision: 'allow' }], 'pending one is released')
  assert.deepEqual(now(id).approvals.map((a) => a.id), ['q1'])
  host.approval({ ...req, id: 'c' })
  host.approval({ ...req, id: 'q2', kind: 'question' })
  await sleep(1)
  assert.deepEqual(answers[2], ['c', { decision: 'allow' }])
  assert.deepEqual(now(id).approvals.map((a) => a.id), ['q1', 'q2'])
  host.approvalGone('q1')
  host.turnEnded('done')
  assert.deepEqual(now(id).approvals, [])
})

test('unread only when nobody is looking', async (t) => {
  const { hub, input, made, now, notes } = setup(t)
  const { id } = hub.create(input)
  const turn = async (): Promise<void> => {
    await hub.send(id, 'x')
    made[0].host.turnEnded('done')
  }
  hub.setVisible([id])
  await turn()
  assert.equal(now(id).unread, false)
  hub.setFocused(false)
  await turn()
  assert.equal(now(id).unread, true)
  hub.setFocused(true)
  assert.equal(now(id).unread, false)
  hub.setVisible([])
  await turn()
  assert.equal(now(id).unread, true)
  hub.setVisible([id])
  assert.equal(now(id).unread, false)
  assert.deepEqual(notes, ['Ada:done', 'Ada:done'])
})

/** What store.ts in the renderer does with events around a transcript load. */
function apply(list: Item[], e: AppEvent): Item[] {
  if (e.type === 'item') return list.some((i) => i.id === e.item.id) ? list.map((i) => (i.id === e.item.id ? e.item : i)) : [...list, e.item]
  if (e.type === 'delta') return list.map((i) => (i.id === e.itemId && i.kind === 'text' ? { ...i, text: i.text + e.text } : i))
  return list
}

test('a transcript loaded mid-stream neither doubles nor loses text', async (t) => {
  const { hub, input, made, events } = setup(t)
  const { id } = hub.create(input)
  await hub.send(id, 'go')
  const { host } = made[0]
  let expected = ''
  const say = (s: string): void => {
    expected += s
    host.delta('m', s)
  }
  host.item(text('m', '', true))
  for (let i = 0; i < 20; i++) say(`a${i} `)
  const from = events.length
  say('unsent ')
  let list = hub.transcript(id)
  for (let i = 0; i < 20; i++) say(`b${i} `)
  await sleep(15)
  // Anything up to here may land in the renderer's "early" list.
  const known = new Set(list.map((i) => i.id))
  for (const e of events.slice(from)) if (e.type !== 'delta' || !known.has(e.itemId)) list = apply(list, e)
  const body = (): string | undefined => list.find((i) => i.kind === 'text')?.text
  assert.equal(body(), expected)
  await sleep(520)
  const later = events.length
  for (let i = 0; i < 20; i++) say(`c${i} `)
  await sleep(15)
  const after = events.slice(later)
  assert.equal(after.length, 1, 'coalesced')
  assert.equal(after[0].type, 'delta')
  for (const e of after) list = apply(list, e)
  assert.equal(body(), expected)
})

test('tool output streams, survives the closing upsert and is capped', async (t) => {
  const { hub, input, made } = setup(t)
  const { id } = hub.create(input)
  await hub.send(id, 'go')
  const tool: Item = { id: 't', ts: 1, kind: 'tool', tool: 'command', title: 'Run', status: 'running' }
  made[0].host.item({ ...tool })
  made[0].host.delta('t', 'line\n')
  made[0].host.item({ ...tool, status: 'ok' })
  const out = (): string => hub.transcript(id).flatMap((i) => (i.kind === 'tool' ? [i.output ?? ''] : []))[0]
  assert.equal(out(), 'line\n')
  for (let i = 0; i < 100; i++) made[0].host.delta('t', 'x'.repeat(1000))
  assert.ok(out().length < 65_000)
})

test('signed out or missing CLI: says so and keeps the message', async (t) => {
  const { hub, input, made, state, now } = setup(t)
  const { id } = hub.create(input)
  const lastNotice = (): string => hub.transcript(id).flatMap((i) => (i.kind === 'notice' ? [i.text] : [])).at(-1) ?? ''
  state.auth = 'out'
  await hub.send(id, 'keep me')
  assert.match(lastNotice(), /not signed in to Claude/)
  assert.equal(now(id).status, 'error')
  state.installed = false
  await hub.send(id, '')
  assert.match(lastNotice(), /not installed/)
  assert.deepEqual(now(id).queue.map((q) => q.text), ['keep me'])
  assert.equal(made.length, 0)
  Object.assign(state, { installed: true, auth: 'in' })
  await hub.send(id, '')
  assert.deepEqual(made[0].sent, ['keep me'])
})

test('a failed send says why once, and the retry does not repeat the message', async (t) => {
  let fail = true
  const { hub, input, made, now, kinds } = setup(t, (a) => {
    a.onSend = () => {
      if (fail) {
        a.host.exited('CLI crashed')
        throw new Error('CLI crashed')
      }
      a.host.turnStarted()
    }
  })
  const { id } = hub.create(input)
  await hub.send(id, 'try')
  assert.deepEqual(kinds(id), ['user', 'notice'])
  assert.equal(now(id).queue.length, 1)
  fail = false
  await hub.send(id, '')
  assert.deepEqual(made[0].sent, ['try'])
  assert.deepEqual(kinds(id), ['user', 'notice'])
})

test('a crash mid-turn ends the turn and settles what was open', async (t) => {
  const { hub, input, made, now, kinds } = setup(t)
  const { id } = hub.create(input)
  await hub.send(id, 'go')
  made[0].host.item(text('m', 'half', true))
  made[0].host.exited('claude exited with code 1')
  assert.equal(now(id).status, 'error')
  assert.deepEqual(kinds(id), ['user', 'text', 'notice', 'turn:error'])
  assert.ok(!hub.transcript(id).some((i) => i.kind === 'text' && i.streaming))
})

test('moving folders starts over; clearing resets; settings recycle the process', async (t) => {
  const { hub, input, made, now, kinds, dir, events } = setup(t)
  const { id } = hub.create(input)
  await hub.send(id, 'go')
  made[0].host.session('s1')
  hub.update(id, { cwd: tmpdir() })
  assert.equal(now(id).cwd, dir, 'not while it works')
  made[0].host.turnEnded('done')
  hub.update(id, { cwd: tmpdir() })
  assert.equal(now(id).sessionId, null)
  assert.ok(made[0].disposed)
  assert.throws(() => hub.update(id, { cwd: join(dir, 'nope') }), /no folder/)

  await hub.send(id, 'again')
  hub.updateSettings({ subscriptionOnly: false })
  assert.equal(made[1].disposed, false, 'never cuts a running turn')
  made[1].host.turnEnded('done')
  assert.ok(made[1].disposed)

  hub.clearChat(id)
  assert.deepEqual(kinds(id), [])
  assert.ok(events.some((e) => e.type === 'transcript-reset'))
  hub.remove(id)
  assert.equal(hub.agents().length, 0)
})

test('restart: chats, queue and session come back, open items are settled', async (t) => {
  const first = setup(t, (x) => (x.canSteer = false))
  const { id } = first.hub.create(first.input)
  await first.hub.send(id, 'go')
  first.made[0].host.session('s1')
  first.made[0].host.item(text('m', 'half', true))
  await first.hub.send(id, 'later')
  first.hub.dispose()
  first.store.flush()

  const { hub, made, now, kinds } = setup(t, undefined, first.dir)
  assert.equal(now(id).status, 'idle')
  assert.deepEqual(kinds(id), ['user', 'text', 'notice'])
  assert.ok(!hub.transcript(id).some((i) => i.kind === 'text' && i.streaming))
  assert.deepEqual(now(id).queue.map((q) => q.text), ['later'])
  await hub.send(id, '')
  assert.equal(made[0].opts.sessionId, 's1')
  assert.deepEqual(made[0].sent, ['later'])
})

function team(t: TestContext, prep?: (a: FakeAdapter) => void) {
  const s = setup(t, prep)
  /** [agent, outcome, started by, last text, status at that moment] */
  const ended: unknown[][] = []
  const spoke: string[] = []
  const forgot: string[] = []
  s.hub.attachTeam({
    channelFor: (id) => ({ url: 'http://x', token: id, dir: s.dir, instructions: () => '' }),
    humanSpoke: (id) => spoke.push(s.now(id).name),
    turnEnded: (id, outcome, by, last) => ended.push([s.now(id).name, outcome, by?.name ?? null, last, s.now(id).status]),
    forget: (id) => forgot.push(id),
    close: () => {}
  })
  const lead = s.hub.create({ ...s.input, name: 'Lead' }, true).id
  const sub = s.hub.create({ ...s.input, name: 'Sub', parentId: lead, autonomy: 'full' }).id
  return { ...s, ended, spoke, forgot, lead, sub, from: { agentId: lead, name: 'Lead' } }
}
const FROM_LEAD = '[Message from Lead, your teammate. The user did not write this.]'

test('team: a delivery wakes an idle agent, is labelled, and its answer is reported', async (t) => {
  const { hub, sub, lead, from, made, ended, spoke, notes, now } = team(t)
  hub.setVisible([])
  assert.equal(now(sub).autonomy, 'ask', 'no more rope than its lead has')
  assert.equal(await hub.deliver(sub, 'fyi', from, false), 'queued')
  assert.equal(now(sub).status, 'idle')
  assert.equal(await hub.deliver(sub, 'build it', from, true), 'now')
  assert.equal(made[0].opts.channel?.token, sub)
  assert.equal(made[0].sent[0], `${FROM_LEAD}\nfyi\n\n${FROM_LEAD}\nbuild it`)
  const said = hub.transcript(sub).flatMap((i) => (i.kind === 'user' ? [[i.text, i.from?.name]] : []))
  assert.deepEqual(said, [['fyi', 'Lead'], ['build it', 'Lead']])
  assert.equal(await hub.deliver(sub, 'hurry', from, true), 'now', 'steered')
  made[0].host.item(text('m', 'built'))
  made[0].host.turnEnded('done')
  assert.deepEqual(ended, [['Sub', 'done', 'Lead', 'built', 'idle']])
  assert.deepEqual(notes, [], 'the lead hears about it, not the person')
  assert.equal(now(sub).unread, false)

  await hub.deliver(sub, 'more', from, true)
  made[0].host.approval({ id: 'a', kind: 'command', title: 'x', body: 'x', canRemember: false })
  assert.deepEqual(notes, ['Sub:needs-you'], 'approvals always reach the person')
  await hub.send(sub, 'let me help')
  made[0].host.turnEnded('done')
  assert.deepEqual(ended[1], ['Sub', 'done', null, '', 'idle'], 'the person stepped in, so it is their turn')
  assert.deepEqual(notes, ['Sub:needs-you', 'Sub:done'])
  await hub.send(lead, 'go')
  assert.deepEqual(spoke, ['Sub', 'Lead'])
})

test('team: a lead is only announced as done once its agents are', async (t) => {
  const { hub, sub, lead, from, made, notes, now } = team(t)
  hub.setVisible([])
  await hub.send(lead, 'go')
  await hub.deliver(sub, 'part', from, true)
  made[0].host.turnEnded('done')
  assert.deepEqual([notes, now(lead).unread], [[], true])
  made[1].host.turnEnded('done')
  await hub.deliver(lead, 'part is ready', { agentId: sub, name: 'Sub' }, true)
  made[0].host.turnEnded('done')
  assert.deepEqual(notes, ['Lead:done'])
})

test('team: a stopped agent stays stopped until the person writes', async (t) => {
  const { hub, sub, lead, from, made, now } = team(t)
  await hub.deliver(sub, 'one', from, true)
  await hub.halt(sub)
  assert.equal(await hub.deliver(sub, 'two', from, true), 'held')
  assert.equal(now(sub).status, 'idle')
  await hub.send(lead, 'hi')
  assert.equal(await hub.deliver(sub, 'three', from, true), 'held', 'stopped on its own, so the lead cannot free it')
  await hub.send(sub, 'ok continue')
  assert.equal(made[0].sent[1], `${FROM_LEAD}\ntwo\n\n${FROM_LEAD}\nthree\n\n[Message from the user]\nok continue`)

  await hub.haltTeam(lead)
  assert.deepEqual([now(lead).status, now(sub).status], ['idle', 'idle'])
  assert.equal(await hub.deliver(lead, 'report', { agentId: sub, name: 'Sub' }, true), 'held')
  await hub.send(lead, 'back to work')
  assert.equal(await hub.deliver(sub, 'four', from, true), 'now')

  await hub.stop(sub)
  assert.equal(await hub.deliver(sub, 'five', from, true), 'now', 'its lead stopped it, its lead can start it')
})

test('team: a turn that cannot start is reported to the sender, once', async (t) => {
  const { hub, sub, from, made, state, ended, notes, now } = team(t, (x) => (x.canSteer = false))
  hub.setVisible([])
  state.auth = 'out'
  await hub.deliver(sub, 'x', from, true)
  assert.deepEqual(ended[0].slice(0, 3), ['Sub', 'error', 'Lead'])
  assert.match(String(ended[0][3]), /not signed in/)
  assert.equal(now(sub).queue.length, 0)
  state.auth = 'in'
  await hub.deliver(sub, 'x', from, true)
  assert.equal(await hub.deliver(sub, 'y', from, true), 'queued')
  assert.equal(now(sub).queue[0].from?.name, 'Lead')
  made[0].onSend = () => Promise.reject(new Error('no luck'))
  made[0].host.turnEnded('done')
  await sleep(1)
  assert.deepEqual(ended.slice(1).map((e) => e[1]), ['done', 'error'])
  assert.equal(ended[2][3], 'no luck.')
  assert.deepEqual(notes, [])
})

test('team: shape rules, and removing a lead frees its agents', async (t) => {
  const { hub, sub, lead, forgot, input, now, events } = team(t)
  assert.ok(events.some((e) => e.type === 'agent' && e.agent.id === sub && e.agent.parentId === lead))
  assert.throws(() => hub.create({ ...input, parentId: sub }), /cannot lead/)
  assert.throws(() => hub.create({ ...input, parentId: 'ghost' }), /no longer exists/)
  const other = hub.create(input).id
  assert.throws(() => hub.update(other, { parentId: other }), /itself/)
  assert.throws(() => hub.update(lead, { parentId: other }), /leads its own team/)
  for (let i = 1; i < MAX_TEAM; i++) hub.create({ ...input, parentId: lead })
  assert.throws(() => hub.create({ ...input, parentId: lead }), new RegExp(`already has ${MAX_TEAM}`))
  hub.remove(lead)
  assert.deepEqual(forgot, [lead])
  assert.ok(hub.agents().every((a) => a.parentId === null))
  hub.update(sub, { parentId: other })
  assert.equal(now(sub).parentId, other)
})

test('a message the CLI will not take mid-turn waits for the next one', async (t) => {
  const { hub, input, made, now, kinds } = setup(t)
  const { id } = hub.create(input)
  await hub.send(id, 'one')
  made[0].onSend = () => Promise.reject(new Error('turn is closing'))
  await hub.send(id, 'two')
  assert.equal(now(id).status, 'working')
  assert.deepEqual(now(id).queue.map((q) => q.text), ['two'])
  made[0].onSend = () => made[0].host.turnStarted()
  made[0].host.turnEnded('done')
  await sleep(1)
  assert.deepEqual(made[0].sent, ['one', 'two'])
  assert.deepEqual(kinds(id), ['user', 'user', 'turn:done'])
})

test('store: background saves land, bad files are kept, deletes stay deleted', async (t) => {
  const { store, dir } = setup(t)
  const items = [text('m', 'x')]
  store.saveTranscript('abc', items)
  const file = join(dir, 'transcripts', 'abc.json')
  for (let i = 0; i < 40; i++) {
    items[0] = text('m', `x${i}`)
    store.saveTranscript('abc', items)
    await sleep(20)
  }
  assert.ok(existsSync(file), 'saves while the chat keeps changing')
  store.flush()
  assert.equal(JSON.parse(readFileSync(file, 'utf8'))[0].text, 'x39')

  store.saveTranscript('abc', items)
  store.deleteTranscript('abc')
  store.flush()
  assert.equal(existsSync(file), false)

  writeFileSync(join(dir, 'agents.json'), '{oops')
  const again = new Store(dir)
  assert.deepEqual(again.agents, [])
  assert.match(again.problems[0], /agents\.json could not be read/)
  assert.ok(readdirSync(dir).some((f) => f.endsWith('.bad')))
  // A write that was under way when the file was deleted cleans up once it ends.
  const litter = (): boolean => readdirSync(join(dir, 'transcripts')).some((f) => f.endsWith('.tmp'))
  for (let i = 0; i < 100 && litter(); i++) await sleep(20)
  assert.ok(!litter())
  assert.equal(existsSync(file), false, 'and does not bring it back')
})

test('child environment', () => {
  const none = { apiKeyVars: [] as string[] }
  const mods = { claude: { apiKeyVars: ['ANTHROPIC_API_KEY'] }, codex: { apiKeyVars: ['OPENAI_API_KEY'] }, google: none } satisfies Record<ProviderId, unknown>
  const base = {
    Path: 'p',
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: 'x',
    CLAUDE_CODE_GIT_BASH_PATH: 'bash',
    CLAUDE_CONFIG_DIR: 'c',
    CODEX_HOME: 'h',
    ELECTRON_RUN_AS_NODE: '1',
    npm_config_x: '1',
    ANTHROPIC_API_KEY: 'k',
    openai_api_key: 'k'
  }
  const kept = { Path: 'p', CLAUDE_CODE_GIT_BASH_PATH: 'bash', CLAUDE_CONFIG_DIR: 'c', CODEX_HOME: 'h' }
  assert.deepEqual(childEnv(base, true, mods), kept)
  assert.deepEqual(childEnv(base, false, mods), { ...kept, ANTHROPIC_API_KEY: 'k', openai_api_key: 'k' })
})

test('preview is one plain line', () => {
  assert.equal(previewOf('# Title\n\nDid it.\n- **last** [thing](http://x)\n'), 'last thing')
})

// ─── A hundred agents ──────────────────────────────────────────────────────

/** A lead with a hundred agents, everyone just given something to do. */
async function crowd(t: TestContext, free: number) {
  const pc = { free }
  const s = setup(t, undefined, undefined, pc)
  const lead = s.hub.create({ ...s.input, name: 'Ana' }).id
  const subs = Array.from({ length: 100 }, (_, i) => s.hub.create({ ...s.input, name: `N${i}`, parentId: lead }).id)
  const from = { agentId: lead, name: 'Ana' }
  const went = await Promise.all(subs.map((id) => s.hub.deliver(id, `task for ${s.now(id).name}`, from, true)))
  const live = (): number => s.made.filter((a) => !a.disposed).length
  const waiting = (): string[] => s.hub.agents().filter((a) => a.activity === 'Waiting for free memory').map((a) => a.id)
  return { ...s, pc, lead, subs, from, went, live, waiting }
}

test('a hundred agents run at once when the PC has the memory', async (t) => {
  const { hub, input, lead, live, went } = await crowd(t, 64 * GB)
  assert.equal(live(), 100)
  assert.ok(went.every((w) => w === 'now'))
  assert.throws(() => hub.create({ ...input, parentId: lead }), new RegExp(`already has ${MAX_TEAM} agents`))
})

test('a burst of starts is counted before it shows in the free memory', async (t) => {
  const { live, waiting } = await crowd(t, 8 * GB)
  assert.ok(live() > 8 && live() < 20, `${live()} started`)
  assert.equal(live() + waiting().length, 100)
})

test('short on memory, eight run and the rest take over from those who finish', async (t) => {
  const { hub, made, live, waiting, went, now, subs, lead } = await crowd(t, GB)
  assert.equal(live(), 8)
  assert.equal(waiting().length, 92)
  assert.equal(went.filter((w) => w === 'queued').length, 92)
  assert.equal(now(subs[50]).status, 'working')
  assert.equal(now(subs[50]).queue.length, 1, 'kept where a restart finds it')

  // You go first, whoever was waiting before.
  await hub.send(lead, 'How is it going?')
  assert.equal(now(lead).activity, 'Waiting for free memory')
  made[0].host.session('s0')
  made[0].host.turnEnded('done')
  await sleep(20)
  assert.ok(made[0].disposed, 'its process made way')
  assert.deepEqual(made[8].sent, ['How is it going?'])

  // Everyone gets a turn, never more than eight at a time.
  for (let i = 1; i < made.length; i++) {
    made[i].host.turnEnded('done')
    if (waiting().length) for (const end = Date.now() + 2000; made.length === i + 8 && Date.now() < end; ) await sleep(1)
    assert.ok(live() <= 8, `${live()} at once`)
  }
  assert.equal(made.length, 101)
  assert.deepEqual(new Set(made.map((a) => a.sent.length)), new Set([1]))
  assert.ok(subs.every((id) => now(id).status === 'idle' && !now(id).queue.length))

  // One that made way picks its conversation back up.
  await hub.send(subs[0], 'And now?')
  assert.equal(made.at(-1)!.opts.sessionId, 's0')
})

test('an idle agent with something still running keeps its process', async (t) => {
  const { made, waiting } = await crowd(t, GB)
  made[0].background = true
  made[0].host.turnEnded('done')
  await sleep(20)
  assert.equal(made[0].disposed, false)
  assert.equal(waiting().length, 91, 'seven at work leave room for one more')
})

test('waiting for memory: stop keeps the message, taking it back ends the wait, more memory ends it for all', async (t) => {
  const { hub, pc, subs, now, waiting, live, kinds } = await crowd(t, GB)
  const [a, b, c] = subs.slice(-3)
  await hub.halt(a)
  assert.equal(now(a).status, 'idle')
  assert.equal(now(a).queue.length, 1)
  hub.unqueue(b, now(b).queue[0].id)
  assert.equal(now(b).status, 'idle')
  assert.deepEqual(kinds(b), ['turn:stopped'])
  hub.remove(c)
  assert.equal(waiting().length, 92 - 3)

  pc.free = 64 * GB
  await sleep(30)
  assert.equal(waiting().length, 0)
  assert.equal(live(), 97)
  assert.equal(now(a).queue.length, 1, 'stopped means stopped')
})

test('closing the app while agents wait loses no message', async (t) => {
  const { hub, store, dir, subs } = await crowd(t, GB)
  hub.dispose()
  store.flush()
  const again = setup(t, undefined, dir)
  assert.deepEqual(again.now(subs[99]).queue.map((q) => q.text), ['task for N99'])
  assert.equal(again.now(subs[99]).status, 'idle')
})

test('many processes are ended in one go', async () => {
  const kids = Array.from({ length: 3 }, () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], { stdio: 'ignore' }))
  const gone = Promise.all(kids.map((k) => once(k, 'exit')))
  await Promise.all(kids.map((k) => once(k, 'spawn')))
  killTogether(() => kids.forEach((k) => killTreeSync(k.pid)))
  await gone
})
