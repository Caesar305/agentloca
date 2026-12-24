import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import type { UpdateState } from '../src/shared/types.ts'
import { Updates } from '../src/main/updater.ts'

class Fake extends EventEmitter {
  autoDownload = false
  autoInstallOnAppQuit = false
  checks = 0
  installs: unknown[][] = []
  next: () => void = () => this.emit('update-not-available', {})
  async checkForUpdates(): Promise<void> {
    this.checks++
    this.next()
  }
  quitAndInstall(...args: unknown[]): void {
    this.installs.push(args)
  }
}

function setup(mayRestart = () => true) {
  const backend = new Fake()
  const seen: UpdateState[] = []
  return { backend, seen, updates: new Updates({ backend, emit: (s) => seen.push(s), mayRestart }) }
}
const quiet = (t: { mock: typeof import('node:test').mock }): void => void t.mock.method(console, 'error', () => {})

test('downloads by itself, installs on quit, says when it is ready', async () => {
  const { backend, seen, updates } = setup()
  assert.ok(backend.autoDownload && backend.autoInstallOnAppQuit)
  backend.next = () => backend.emit('update-available', { version: '2.0.0' })
  await updates.check()
  assert.deepEqual(updates.state, { status: 'downloading', version: '2.0.0' })
  await updates.check()
  assert.equal(backend.checks, 1, 'one download at a time')
  backend.emit('update-downloaded', { version: '2.0.0' })
  assert.deepEqual(seen.map((s) => s.status), ['checking', 'downloading', 'ready'])
  assert.equal(backend.installs.length, 0, 'never restarts on its own')
})

test('restarts only when an update is ready and the person agrees', async () => {
  let agree = false
  const { backend, updates } = setup(() => agree)
  updates.restart()
  assert.equal(backend.installs.length, 0, 'nothing to install')
  backend.emit('update-downloaded', { version: '2.0.0' })
  updates.restart()
  assert.equal(backend.installs.length, 0, 'said no')
  agree = true
  updates.restart()
  assert.deepEqual(backend.installs, [[true, true]], 'silent, and opens again')
})

test('a failed check is not the end: the next one works', async (t) => {
  quiet(t)
  const { backend, updates } = setup()
  backend.next = () => {
    backend.emit('error', new Error('offline'))
    throw new Error('offline')
  }
  await updates.check()
  assert.equal(updates.state.status, 'error')
  backend.next = () => backend.emit('update-not-available', {})
  await updates.check()
  assert.equal(updates.state.status, 'current')
})

test('a late error does not hide an update that is already here', (t) => {
  quiet(t)
  const { backend, updates } = setup()
  backend.emit('update-downloaded', { version: '2.0.0' })
  backend.emit('error', new Error('offline'))
  assert.equal(updates.state.status, 'ready')
})

test('off when this copy cannot update itself', async () => {
  const seen: UpdateState[] = []
  const updates = new Updates({ backend: null, emit: (s) => seen.push(s), mayRestart: () => true })
  updates.start()
  await updates.check()
  updates.restart()
  assert.equal(updates.state.status, 'off')
  assert.deepEqual(seen, [])
})
