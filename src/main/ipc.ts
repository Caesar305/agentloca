import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { app, dialog, ipcMain, shell } from 'electron'
import type { AgentPatch, ApprovalAnswer, Autonomy, Boot, ImageRef, NewAgent, ProviderId, Settings } from '../shared/types.ts'
import { AUTONOMY_META, PROVIDER_IDS } from '../shared/types.ts'
import type { Connections } from './connections.ts'
import type { Hub } from './hub.ts'
import type { Store } from './store.ts'
import type { Updates } from './updater.ts'

export const ATTACHMENT = /^[\w-]+\.(png|jpg|gif|webp)$/
const IMAGE_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp'
}
const MAX_IMAGE = 20 * 1024 * 1024
const MAX_TEXT = 2_000_000

// ─── Checks at the boundary ────────────────────────────────────────────────

function bad(what: string): never {
  throw new Error(`Invalid ${what}`)
}
const str = (v: unknown, what: string, max = 4096): string => (typeof v === 'string' && v.length <= max ? v : bad(what))
const optStr = (v: unknown, what: string): string | null => (v === null || v === undefined ? null : str(v, what, 200))
const obj = (v: unknown, what: string): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(what)
const providerId = (v: unknown): ProviderId => (PROVIDER_IDS.includes(v as ProviderId) ? (v as ProviderId) : bad('provider'))
const autonomy = (v: unknown): Autonomy =>
  typeof v === 'string' && Object.hasOwn(AUTONOMY_META, v) ? (v as Autonomy) : bad('autonomy')
const strings = (v: unknown, what: string): string[] => (Array.isArray(v) ? v.map((x) => str(x, what)) : bad(what))

function newAgent(v: unknown): NewAgent {
  const o = obj(v, 'agent')
  return {
    name: str(o.name, 'name', 80),
    provider: providerId(o.provider),
    cwd: str(o.cwd, 'folder'),
    model: optStr(o.model, 'model'),
    effort: optStr(o.effort, 'effort'),
    autonomy: autonomy(o.autonomy),
    control: o.control === true,
    parentId: optStr(o.parentId, 'lead')
  }
}

function agentPatch(v: unknown): AgentPatch {
  const o = obj(v, 'change')
  const p: AgentPatch = {}
  if (o.name !== undefined) p.name = str(o.name, 'name', 80)
  if (o.cwd !== undefined) p.cwd = str(o.cwd, 'folder')
  if (o.model !== undefined) p.model = optStr(o.model, 'model')
  if (o.effort !== undefined) p.effort = optStr(o.effort, 'effort')
  if (o.autonomy !== undefined) p.autonomy = autonomy(o.autonomy)
  if (o.control !== undefined) p.control = o.control === true
  if (o.parentId !== undefined) p.parentId = optStr(o.parentId, 'lead')
  return p
}

function approvalAnswer(v: unknown): ApprovalAnswer {
  const o = obj(v, 'answer')
  const { decision } = o
  if (decision !== 'allow' && decision !== 'allow-session' && decision !== 'deny') bad('decision')
  const a: ApprovalAnswer = { decision }
  if (o.message !== undefined) a.message = str(o.message, 'message', 20_000)
  if (o.answers !== undefined)
    a.answers = Object.fromEntries(Object.entries(obj(o.answers, 'answers')).map(([k, x]) => [k, strings(x, 'answer')]))
  return a
}

function settingsPatch(v: unknown): Partial<Settings> {
  const o = obj(v, 'settings')
  const p: Partial<Settings> = {}
  if (typeof o.subscriptionOnly === 'boolean') p.subscriptionOnly = o.subscriptionOnly
  if (typeof o.notify === 'boolean') p.notify = o.notify
  if (o.view === 'focus' || o.view === 'wall') p.view = o.view
  if (o.recentCwds !== undefined) p.recentCwds = strings(o.recentCwds, 'folders').slice(0, 8)
  if (o.lastProvider !== undefined) p.lastProvider = providerId(o.lastProvider)
  if (o.lastAutonomy !== undefined) p.lastAutonomy = autonomy(o.lastAutonomy)
  for (const key of ['lastModel', 'lastEffort'] as const) {
    if (o[key] === undefined) continue
    p[key] = Object.fromEntries(Object.entries(obj(o[key], key)).map(([id, x]) => [providerId(id), optStr(x, key)]))
  }
  return p
}

export function openWeb(url: string): void {
  try {
    const { protocol } = new URL(url)
    if (protocol === 'https:' || protocol === 'http:') void shell.openExternal(url)
  } catch {
    /* not a URL */
  }
}

// ─── Handlers ──────────────────────────────────────────────────────────────

export function registerIpc(deps: { win: () => BrowserWindow | null; hub: Hub; connections: Connections; store: Store; updates: Updates }): void {
  const { win, hub, connections, store, updates } = deps

  const handle = (name: string, fn: (...args: unknown[]) => unknown): void => {
    ipcMain.handle(`loca:${name}`, (e: IpcMainInvokeEvent, ...args: unknown[]) => {
      if (e.senderFrame !== win()?.webContents.mainFrame) throw new Error('Not allowed')
      return fn(...args)
    })
  }

  const images = (v: unknown): ImageRef[] =>
    (Array.isArray(v) ? v : bad('images')).map((x) => {
      const file = str(obj(x, 'image').file, 'image', 200)
      if (!ATTACHMENT.test(file)) bad('image')
      // Never trust a path from the renderer: a CLI is going to read it.
      return { file, path: join(store.attachmentsDir, file) }
    })

  handle(
    'boot',
    (): Boot => ({
      agents: hub.agents(),
      providers: connections.list(),
      settings: store.settings,
      homeDir: app.getPath('home'),
      version: app.getVersion(),
      update: updates.state
    })
  )
  handle('transcript', (id) => hub.transcript(str(id, 'agent')))
  handle('createAgent', (input) => hub.create(newAgent(input), true))
  handle('updateAgent', (id, patch) => hub.update(str(id, 'agent'), agentPatch(patch)))
  handle('removeAgent', (id) => hub.remove(str(id, 'agent')))
  handle('clearChat', (id) => hub.clearChat(str(id, 'agent')))

  handle('send', (id, text, imgs) => {
    // Answer once it is accepted, not once the CLI has started: what goes
    // wrong after this point shows up in the chat.
    const to = str(id, 'agent')
    hub.get(to)
    void hub.send(to, str(text, 'message', MAX_TEXT), images(imgs)).catch((err) => console.error('send failed', err))
  })
  handle('unqueue', (id, queueId) => hub.unqueue(str(id, 'agent'), str(queueId, 'message')))
  handle('stop', (id) => hub.halt(str(id, 'agent')))
  handle('stopTeam', (id) => hub.haltTeam(str(id, 'agent')))
  handle('answer', (id, approvalId, a) => hub.answer(str(id, 'agent'), str(approvalId, 'request'), approvalAnswer(a)))
  handle('setVisible', (ids) => hub.setVisible(strings(ids, 'agents')))

  handle('pickFolder', async (startIn) => {
    const w = win()
    if (!w) return null
    const r = await dialog.showOpenDialog(w, {
      title: 'Pick a folder',
      buttonLabel: 'Use this folder',
      properties: ['openDirectory', 'createDirectory'],
      ...(startIn === undefined ? {} : { defaultPath: str(startIn, 'folder') })
    })
    return r.canceled ? null : (r.filePaths[0] ?? null)
  })
  handle('openFolder', async (id) => {
    const problem = await shell.openPath(hub.get(str(id, 'agent')).cwd)
    if (problem) throw new Error(problem)
  })
  handle('openExternal', (url) => openWeb(str(url, 'link', 8192)))
  handle('saveImage', async (bytes, mime): Promise<ImageRef> => {
    const ext = Object.hasOwn(IMAGE_EXT, String(mime)) ? IMAGE_EXT[String(mime)] : bad('image type')
    if (!(bytes instanceof ArrayBuffer) && !ArrayBuffer.isView(bytes)) bad('image')
    const data = ArrayBuffer.isView(bytes)
      ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : Buffer.from(bytes as ArrayBuffer)
    if (!data.length || data.length > MAX_IMAGE) throw new Error('Images can be up to 20 MB.')
    const file = `${randomUUID()}.${ext}`
    const path = join(store.attachmentsDir, file)
    await writeFile(path, data)
    return { file, path }
  })

  handle('refreshProviders', (id) => connections.refresh(id === undefined ? undefined : providerId(id)))
  handle('installProvider', (id) => connections.install(providerId(id)))
  handle('connectProvider', (id) => connections.connect(providerId(id)))
  handle('updateSettings', (patch) => hub.updateSettings(settingsPatch(patch)))
  handle('checkForUpdate', () => updates.check())
  handle('installUpdate', () => updates.restart())
}
