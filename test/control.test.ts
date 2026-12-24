import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Control, type ControlHost, type ControlOptions } from '../src/main/control/control.ts'
import { type Desktop, FocusMoved, type Rect, type ScreenInfo, type WindowInfo } from '../src/main/control/desktop.ts'
import { Hub } from '../src/main/hub.ts'
import type { AdapterHost, AdapterOptions, ProviderModule } from '../src/main/providers/adapter.ts'
import { mcpCard } from '../src/main/providers/format.ts'
import { PICTURE_CAP, Store } from '../src/main/store.ts'
import { startTeam } from '../src/main/team.ts'
import type { ToolReply } from '../src/main/team-server.ts'
import type { AgentView, ApprovalAnswer, ApprovalRequest, ProviderId, ProviderState } from '../src/shared/types.ts'

const NOTEPAD: WindowInfo = { id: '77', title: 'notes.txt - Notepad', app: 'notepad', x: 1000, y: 100, width: 1200, height: 800, front: true, minimized: false }

/** A PC that writes down what was done to it. */
class FakePc implements Desktop {
  did: string[] = []
  all: ScreenInfo[] = [{ x: 0, y: 0, width: 5120, height: 1440, primary: true }]
  open: WindowInfo[] = [{ ...NOTEPAD }]
  shots: Rect[] = []
  /** Runs before every typed batch. */
  onType: (n: number) => void = () => {}
  private batches = 0

  screens = async (): Promise<ScreenInfo[]> => this.all
  windows = async (): Promise<WindowInfo[]> => this.open
  async window(id: string): Promise<WindowInfo> {
    const w = this.open.find((x) => x.id === id)
    if (!w) throw new Error('That window is gone. Call list_windows again.')
    return w
  }
  async capture(area: Rect, size: { width: number; height: number }) {
    this.shots.push(area)
    const front = this.open.find((w) => w.front)
    return { jpeg: Buffer.from(`${size.width}x${size.height}`), front: front ? { id: front.id, title: front.title } : null }
  }
  move = async (x: number, y: number): Promise<void> => void this.did.push(`move ${x},${y}`)
  click = async (x: number, y: number, expect: string | null, button: string, times: number): Promise<void> => void this.did.push(`${button} x${times} ${x},${y} in ${expect}`)
  drag = async (x: number, y: number, a: number, b: number): Promise<void> => void this.did.push(`drag ${x},${y} to ${a},${b}`)
  scroll = async (x: number, y: number, _e: string | null, dx: number, dy: number): Promise<void> => void this.did.push(`scroll ${x},${y} by ${dx},${dy}`)
  async type(text: string, expect: string | null): Promise<string> {
    this.onType(++this.batches)
    const front = this.open.find((w) => w.front)!.id
    if (expect && front !== expect) throw new FocusMoved()
    this.did.push(`type ${text}`)
    return front
  }
  keyDown = async (keys: string[]): Promise<void> => void this.did.push(`down ${keys.join('+')}`)
  keyUp = async (keys: string[]): Promise<void> => void this.did.push(`up ${keys.join('+')}`)
  switchTo = async (id: string): Promise<void> => void this.did.push(`switch ${id}`)
  dispose(): void {}
}

class FakeHost implements ControlHost {
  list: AgentView[] = []
  asked: string[] = []
  pictures: string[] = []
  halted: string[] = []
  running = new Set<string>()
  answer: () => Promise<ApprovalAnswer> = async () => ({ decision: 'allow' })

  add(name: string, over: Partial<AgentView> = {}): string {
    this.list.push({ id: name, name, control: true, autonomy: 'full', ...over } as AgentView)
    this.running.add(name)
    return name
  }
  agent = (id: string): AgentView | undefined => this.list.find((a) => a.id === id)
  agents = (): AgentView[] => this.list
  mayAct = (id: string): boolean => this.running.has(id)
  ask(id: string, req: Omit<ApprovalRequest, 'id' | 'agentId' | 'ts'>): Promise<ApprovalAnswer> {
    this.asked.push(`${id}: ${req.title}`)
    return this.answer()
  }
  picture = (id: string): void => void this.pictures.push(id)
  update = (id: string, patch: { control: boolean }): void => void Object.assign(this.agent(id)!, patch)
  halt = async (id: string): Promise<void> => void this.halted.push(id)
}

function setup(opts: ControlOptions = {}) {
  const host = new FakeHost()
  const pc = new FakePc()
  const who: (string | null)[] = []
  const control = new Control(host, pc, { settleMs: 0, changed: (a) => void who.push(a?.name ?? null), ...opts })
  const call = async (id: string, name: string, args: Record<string, unknown> = {}): Promise<ToolReply> => {
    const r = await control.call(id, name, args)
    return typeof r === 'string' ? { text: r, images: [] } : r
  }
  return { host, pc, who, control, call }
}
const size = (r: ToolReply): string => Buffer.from(r.images[0].data, 'base64').toString()

test('the tools are only there for agents the person switched it on for', async () => {
  const { host, pc, control, call } = setup()
  host.add('On')
  host.add('Off', { control: false })
  assert.equal(control.list('On').length, 7)
  assert.deepEqual(control.list('Off'), [])
  assert.equal(control.instructions('Off'), '')
  assert.match(control.instructions('On'), /Never type passwords/)
  await assert.rejects(call('Off', 'screenshot'), /switched off for you/)
  assert.deepEqual(pc.shots, [])
})

test('positions in a shrunk picture land on the right real pixel', async () => {
  const { host, pc, call } = setup()
  host.add('Ana')
  const whole = await call('Ana', 'screenshot')
  assert.equal(size(whole), '1568x441')
  assert.match(whole.text, /shrunk to 31%/)
  await call('Ana', 'mouse', { action: 'click', x: 0, y: 0 })
  await call('Ana', 'mouse', { action: 'click', x: 1567, y: 440 })
  await call('Ana', 'mouse', { action: 'click', x: 784, y: 220 })
  assert.deepEqual(pc.did, ['left x1 1,1 in null', 'left x1 5118,1438 in null', 'left x1 2561,720 in null'])
})

test('a window picture has its own positions, and follows the window', async () => {
  const { host, pc, call } = setup()
  host.add('Ana')
  const r = await call('Ana', 'switch_window', { window: '77' })
  assert.equal(size(r), '1200x800')
  assert.doesNotMatch(r.text, /shrunk/)
  await call('Ana', 'mouse', { action: 'double_click', x: 10, y: 20 })
  Object.assign(pc.open[0], { x: 2000, y: 300 })
  await call('Ana', 'screenshot', { window: '77' })
  await call('Ana', 'mouse', { action: 'right_click', x: 10, y: 20 })
  assert.deepEqual(pc.did, ['switch 77', 'left x2 1010,120 in 77', 'right x1 2010,320 in 77'])
})

test('zooming in gives finer positions in the same place', async () => {
  const { host, pc, call } = setup()
  host.add('Ana')
  await call('Ana', 'screenshot')
  const r = await call('Ana', 'screenshot', { zoom: { x: 300, y: 100, width: 200, height: 100 } })
  const [area] = pc.shots.slice(-1)
  assert.ok(Math.abs(area.x - 980) < 4 && Math.abs(area.width - 650) < 6, JSON.stringify(area))
  assert.equal(size(r), `${area.width}x${area.height}`)
  await call('Ana', 'mouse', { action: 'click', x: 5, y: 7, look: false })
  assert.deepEqual(pc.did, [`left x1 ${area.x + 5},${area.y + 7} in null`])
})

test('it has to look before it clicks, and inside the picture', async () => {
  const { host, pc, control, call } = setup()
  host.add('Ana')
  await assert.rejects(call('Ana', 'mouse', { action: 'click', x: 1, y: 1 }), /not looked yet/)
  await call('Ana', 'screenshot')
  await assert.rejects(call('Ana', 'mouse', { action: 'click', x: 1568, y: 1 }), /outside the last picture, which is 1568x441/)
  await assert.rejects(call('Ana', 'mouse', { action: 'click', x: 'left', y: 1 }), /x must be a number/)
  await assert.rejects(call('Ana', 'mouse', { action: 'smash', x: 1, y: 1 }), /no mouse action called smash/)
  control.release('Ana')
  await assert.rejects(call('Ana', 'mouse', { action: 'click', x: 1, y: 1 }), /not looked yet/)
  assert.deepEqual(pc.did, [])
})

test('a window over the edge of the screen is cut off, not misplaced', async () => {
  const { host, pc, call } = setup()
  host.add('Ana')
  Object.assign(pc.open[0], { x: -100, y: 1000, width: 600, height: 800 })
  assert.equal(size(await call('Ana', 'screenshot', { window: '77' })), '500x440')
  await call('Ana', 'mouse', { action: 'click', x: 0, y: 0 })
  assert.deepEqual(pc.did, ['left x1 0,1000 in 77'])
})

test('without Full send it asks once per turn, and touches nothing before the answer', async () => {
  const { host, pc, control, call } = setup()
  host.add('Ana', { autonomy: 'edits' })
  await call('Ana', 'screenshot')
  assert.deepEqual(host.asked, [], 'looking is free')
  const first = await call('Ana', 'mouse', { action: 'click', x: 1, y: 1 })
  assert.deepEqual(host.asked, ['Ana: Let Ana use your mouse and keyboard?'])
  assert.match(first.text, /said yes\. Nothing was done yet/)
  assert.equal(first.images.length, 1)
  assert.deepEqual(pc.did, [])
  await call('Ana', 'mouse', { action: 'click', x: 1, y: 1 })
  await call('Ana', 'type_text', { text: 'hi' })
  assert.equal(host.asked.length, 1)
  assert.equal(pc.did.length, 2)
  control.release('Ana')
  await call('Ana', 'screenshot')
  await call('Ana', 'mouse', { action: 'click', x: 1, y: 1 })
  assert.equal(host.asked.length, 2, 'a new turn asks again')
})

test('a no counts for the whole turn', async () => {
  const { host, pc, call } = setup()
  host.add('Ana', { autonomy: 'ask' })
  host.answer = async () => ({ decision: 'deny', message: 'use the CLI' })
  await assert.rejects(call('Ana', 'press_keys', { keys: 'enter' }), /said no\. They wrote: use the CLI/)
  await assert.rejects(call('Ana', 'type_text', { text: 'x' }), /said no to that this turn/)
  assert.equal(host.asked.length, 1)
  assert.deepEqual(pc.did, [])
})

test('an answer that comes after the turn was stopped does nothing', async () => {
  const { host, pc, control, call } = setup()
  host.add('Ana', { autonomy: 'ask' })
  let yes!: (a: ApprovalAnswer) => void
  host.answer = () => new Promise((r) => (yes = r))
  const waiting = call('Ana', 'press_keys', { keys: 'enter' })
  await sleep(5)
  control.release('Ana')
  yes({ decision: 'allow' })
  await assert.rejects(waiting, /user stopped this/)
  assert.deepEqual(pc.did, [])
})

test('one agent at a time, until its turn ends or it goes quiet', async () => {
  const { host, pc, who, control, call } = setup({ freeMs: 40 })
  host.add('Ana')
  host.add('Beto')
  await call('Ana', 'press_keys', { keys: 'ctrl+s', look: false })
  await assert.rejects(call('Beto', 'press_keys', { keys: 'enter' }), /Ana is using the mouse and keyboard/)
  await call('Beto', 'screenshot')
  control.release('Ana')
  await call('Beto', 'press_keys', { keys: 'enter', look: false })
  await sleep(80)
  await call('Ana', 'press_keys', { keys: 'tab', look: false })
  assert.deepEqual(who, ['Ana', null, 'Beto', null, 'Ana'])
  assert.deepEqual(pc.did.filter((d) => d.startsWith('down')), ['down ctrl+s', 'down enter', 'down tab'])
})

test('two agents that act at the same moment do not both get the mouse', async () => {
  const { host, pc, call } = setup()
  host.add('Ana')
  host.add('Beto')
  const r = await Promise.allSettled([call('Ana', 'type_text', { text: 'a'.repeat(60) }), call('Beto', 'type_text', { text: 'b'.repeat(60) })])
  assert.deepEqual(r.map((x) => x.status), ['fulfilled', 'rejected'])
  assert.equal(pc.did.join('').includes('b'), false)
})

test('stop cuts typing off halfway', async () => {
  const { host, pc, control, call } = setup()
  host.add('Ana')
  pc.onType = (n) => {
    if (n === 2) void control.stopAll()
  }
  await assert.rejects(call('Ana', 'type_text', { text: 'x'.repeat(500) }), /switched off/)
  assert.equal(pc.did.length, 2)
  assert.deepEqual(host.halted, ['Ana'])
  assert.equal(host.agent('Ana')!.control, false)
})

test('stop switches it off for everyone and frees the mouse', async () => {
  const { host, who, control, call } = setup()
  host.add('Ana')
  host.add('Beto')
  await call('Ana', 'press_keys', { keys: 'enter', look: false })
  await control.stopAll()
  assert.deepEqual(who, ['Ana', null])
  assert.deepEqual(host.halted, ['Ana'], 'an agent that was not using it carries on')
  assert.deepEqual(control.list('Beto'), [])
})

test('a held key always comes back up', async () => {
  const { host, pc, control, call } = setup()
  host.add('Ana')
  const holding = call('Ana', 'press_keys', { keys: 'W', hold_ms: 5000 })
  await sleep(30)
  const t = Date.now()
  control.release('Ana')
  await assert.rejects(holding, /user stopped this/)
  assert.ok(Date.now() - t < 1000)
  assert.deepEqual(pc.did, ['down w', 'up w'])
  pc.keyDown = async () => {
    throw new Error('Windows blocked the input.')
  }
  await assert.rejects(call('Ana', 'press_keys', { keys: 'shift+a' }), /blocked/)
  assert.equal(pc.did.at(-1), 'up shift+a')
})

test('typing stops when another window comes to the front', async () => {
  const { host, pc, call } = setup()
  host.add('Ana')
  pc.onType = (n) => {
    if (n === 3) pc.open = [{ ...NOTEPAD, id: '88', title: 'Slack' }]
  }
  await assert.rejects(call('Ana', 'type_text', { text: 'y'.repeat(200) }), /after 48 of 200 characters/)
})

test('a closed window falls back to the whole screen and says so', async () => {
  const { host, pc, call } = setup()
  host.add('Ana')
  await call('Ana', 'switch_window', { window: '77' })
  pc.open = []
  const r = await call('Ana', 'press_keys', { keys: 'alt+f4' })
  assert.match(r.text, /window is gone now, so this is the whole screen/)
  assert.equal(size(r), '1568x441')
  await assert.rejects(call('Ana', 'switch_window', { window: '99' }).then(() => call('Ana', 'screenshot', { window: '99' })), /window is gone/)
})

// ─── With the real hub and channel ─────────────────────────────────────────

function app(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'loca-control-'))
  const store = new Store(dir)
  const made: { opts: AdapterOptions; host: AdapterHost }[] = []
  const mod = (id: ProviderId): ProviderModule => ({
    id,
    find: () => id,
    probe: async () => ({ version: '1', signedIn: true, plan: null, models: [], usage: [], error: null }),
    create(opts, host) {
      made.push({ opts, host })
      return { canSteer: true, send: async () => host.turnStarted(), interrupt: async () => host.turnEnded('stopped'), answer() {}, configure() {}, dispose() {} }
    },
    installCommand: '',
    loginArgs: [],
    apiKeyVars: []
  })
  const state = (id: ProviderId): ProviderState => ({ id, installed: true, binary: id, version: '1', auth: 'in', plan: null, models: [], usage: [], usageAt: null, error: null })
  const hub = new Hub({
    store,
    providers: { claude: mod('claude'), codex: mod('codex'), google: mod('google') },
    provider: state,
    recheck: async (id) => state(id),
    usage() {},
    env: () => process.env,
    emit() {},
    notify() {}
  })
  const pc = new FakePc()
  const control = new Control(hub, pc, { settleMs: 0 })
  hub.attachControl(control)
  const team = startTeam(hub, join(dir, 'channel'), control).then((x) => (hub.attachTeam(x), x))
  t.after(async () => {
    hub.dispose()
    control.dispose()
    ;(await team).close()
    store.flush()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const rpc = async (id: string, method: string, params: object = {}): Promise<any> => {
    const { url, token } = (await team).channelFor(id)
    const r = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    return (await r.json()).result
  }
  const names = async (id: string): Promise<string[]> => (await rpc(id, 'tools/list')).tools.map((x: { name: string }) => x.name)
  const make = (name: string, over = {}): AgentView => hub.create({ name, provider: 'claude', cwd: dir, model: null, effort: null, autonomy: 'full', ...over }, true)
  return { dir, store, hub, pc, made, team, rpc, names, make }
}
const until = async (ok: () => unknown): Promise<void> => {
  for (const end = Date.now() + 5000; !ok(); await sleep(3)) if (Date.now() > end) throw new Error('timed out')
}

test('only the person can switch it on: a lead cannot hand it to its agents', async (t) => {
  const { hub, team, names, make } = app(t)
  await team
  const lead = make('Lead', { control: true })
  const sub = hub.create({ name: 'Sub', provider: 'codex', cwd: lead.cwd, model: null, effort: null, autonomy: 'full', control: true, parentId: lead.id })
  assert.equal(sub.control, false)
  assert.ok((await names(lead.id)).includes('screenshot'))
  assert.ok((await names(lead.id)).includes('spawn_agent'))
  assert.ok(!(await names(sub.id)).includes('screenshot'))
  hub.update(sub.id, { control: true })
  assert.ok((await names(sub.id)).includes('mouse'))
  assert.match((await team).channelFor(sub.id).instructions(), /# This computer/)
})

test('pictures reach the model and the chat, and leave with the chat', async (t) => {
  const { store, hub, team, made, rpc, make } = app(t)
  await team
  const a = make('Ana', { control: true })
  await hub.send(a.id, 'look')
  const step = { id: 't1', ts: 1, kind: 'tool', status: 'running', ...mcpCard('loca', 'screenshot', {}) } as const
  made[0].host.item(step)
  const r = await rpc(a.id, 'tools/call', { name: 'screenshot', arguments: {} })
  assert.deepEqual(r.content.map((c: { type: string }) => c.type), ['text', 'image'])
  assert.equal(r.content[1].mimeType, 'image/jpeg')
  made[0].host.item({ ...step, status: 'ok', output: '[image]' })
  const shown = (): any => hub.transcript(a.id).find((i) => i.id === 't1')
  await until(() => shown().image)
  assert.equal(shown().status, 'ok')
  assert.ok(existsSync(shown().image.path))
  hub.clearChat(a.id)
  assert.deepEqual(readdirSync(store.attachmentsDir), [])
})

test('old pictures make room for new ones', async (t) => {
  const { store } = app(t)
  for (let i = 0; i < PICTURE_CAP + 5; i++) await store.savePicture('a', Buffer.from(String(i)))
  await store.savePicture('b', Buffer.from('other'))
  assert.equal(readdirSync(store.attachmentsDir).length, PICTURE_CAP + 1)
  store.deletePictures('a')
  assert.equal(readdirSync(store.attachmentsDir).length, 1)
})

test('the question shows in the chat, and pressing Stop there answers it', async (t) => {
  const { hub, team, pc, rpc, make } = app(t)
  await team
  const a = make('Ana', { control: true, autonomy: 'ask' })
  await hub.send(a.id, 'go')
  const waiting = rpc(a.id, 'tools/call', { name: 'press_keys', arguments: { keys: 'enter' } })
  await until(() => hub.get(a.id).status === 'needs-you')
  assert.equal(hub.get(a.id).approvals[0].kind, 'control')
  await hub.halt(a.id)
  assert.equal((await waiting).isError, true)
  assert.deepEqual(hub.get(a.id).approvals, [])
  assert.deepEqual(pc.did, [])

  await hub.send(a.id, 'again')
  const second = rpc(a.id, 'tools/call', { name: 'press_keys', arguments: { keys: 'enter' } })
  await until(() => hub.get(a.id).approvals.length)
  hub.answer(a.id, hub.get(a.id).approvals[0].id, { decision: 'allow' })
  assert.match((await second).content[0].text, /said yes/)
  await rpc(a.id, 'tools/call', { name: 'press_keys', arguments: { keys: 'enter' } })
  assert.deepEqual(pc.did, ['down enter', 'up enter'])
})

test('an agent whose turn is over cannot touch anything', async (t) => {
  const { hub, team, made, pc, rpc, make } = app(t)
  await team
  const a = make('Ana', { control: true })
  await hub.send(a.id, 'go')
  made[0].host.turnEnded('done')
  const r = await rpc(a.id, 'tools/call', { name: 'press_keys', arguments: { keys: 'enter' } })
  assert.equal(r.isError, true)
  assert.deepEqual(pc.did, [])
})

test('switching it on mid-turn restarts the CLI after the turn, not during it', async (t) => {
  const { hub, team, made, make } = app(t)
  await team
  const a = make('Ana')
  await hub.send(a.id, 'go')
  hub.update(a.id, { control: true })
  assert.equal(hub.get(a.id).status, 'working')
  assert.equal(made.length, 1)
  made[0].host.turnEnded('done')
  await hub.send(a.id, 'more')
  assert.equal(made.length, 2)
})

test('agents saved before this existed do not have it', async (t) => {
  const { dir, store, make } = app(t)
  make('Ana')
  delete (store.agents[0] as Partial<(typeof store.agents)[0]>).control
  store.flush()
  assert.equal(new Store(dir).agents[0].control, false)
})
