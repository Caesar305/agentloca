import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { google, googleUsage } from '../src/main/providers/google.ts'
import { Rig, arg, fake, closeAll } from './harness.ts'

const said = (r: Rig): string[] => r.log().flatMap((l) => (l.event === 'user' ? [l.message.content] : []))

// The fake follows Google's docs. None of this has met a real agy.
describe('google', { concurrency: 6, timeout: 30_000 }, () => {
  after(closeAll)

  it('streams, keeps one process, and never collides item ids', async () => {
    const r = new Rig(google, fake('agy'))
    await r.adapter.send('hi', [])
    await r.turnsDone(1)
    await r.adapter.send('command', [])
    await r.turnsDone(2)
    assert.deepEqual([r.turns, r.texts(), r.session], [['done', 'done'], ['Hello there', 'Hello there'], 'conv-new'])
    assert.deepEqual(r.tools().map((t) => [t.title, t.status, t.output, t.durationMs]), [['Run echo hi', 'ok', 'hi\r\n', 70]])
    assert.equal(r.launches().length, 1)
    r.close()
  })

  it('never lets Ask first fall through to an editing mode', async () => {
    const r = new Rig(google, fake('agy'))
    await r.adapter.send('hi', [])
    await r.turnsDone(1)
    assert.equal(arg(r.launches()[0], '--mode'), 'plan')
    r.close()
  })

  it('stops by ending the process and resumes the conversation', async () => {
    const r = new Rig(google, fake('agy'))
    await r.adapter.send('long', [])
    await r.until('text', () => r.texts().length)
    await assert.rejects(r.adapter.send('more', []))
    await r.adapter.interrupt()
    assert.deepEqual([r.turns, r.exits], [['stopped'], []])
    await r.adapter.send('hi', [])
    await r.turnsDone(2)
    assert.equal(arg(r.launches()[1], '--conversation'), 'conv-new')
    r.close()
  })

  it('relaunches with new settings, but only once idle', async () => {
    const r = new Rig(google, fake('agy'), { model: 'gemini-4-neon-*', effort: 'low', autonomy: 'edits' })
    await r.adapter.send('hi', [])
    r.adapter.configure({ model: 'gemini-4-neon-*', effort: null, autonomy: 'full' })
    await r.turnsDone(1)
    assert.deepEqual(r.turns, ['done'])
    await r.adapter.send('hi', [])
    await r.turnsDone(2)
    const [a, b] = r.launches()
    assert.deepEqual([arg(a, '--model'), arg(a, '--mode')], ['gemini-4-neon-low', 'accept-edits'])
    assert.equal(arg(b, '--model'), 'gemini-4-neon-high')
    assert.ok(b.includes('--dangerously-skip-permissions') && !a.includes('--dangerously-skip-permissions'))
    r.close()
  })

  it('explains a silent denial, a failure and a crash', async () => {
    const r = new Rig(google, fake('agy'))
    await r.adapter.send('denied', [])
    await r.turnsDone(1)
    await r.until('the warning', () => r.notices().length)
    assert.match(r.notices()[0], /^warn: .*Ask first/)
    await r.adapter.send('fail', [])
    await r.turnsDone(2)
    assert.equal(r.notices()[1], 'error: quota exhausted')
    await r.adapter.send('crash', [])
    await r.until('exit', () => r.exits.length)
    assert.match(r.exits[0]!, /out of cheese/)
    r.close()
  })

  it('joins the team channel on top of the user own rules, and cleans up the token', async () => {
    const r = new Rig(google, fake('agy'), {}, true)
    const own = join(r.dir, '.gemini', 'antigravity-cli')
    mkdirSync(own, { recursive: true })
    writeFileSync(join(own, 'settings.json'), JSON.stringify({ permissions: { deny: ['read_file(.env)'], allow: ['command(git)'] } }))
    await r.adapter.send('hi', [])
    await r.turnsDone(1)
    const first = r.log()[0]
    assert.ok(!JSON.stringify(first.argv).includes('tok-123'))
    assert.deepEqual(first.mcp.mcpServers.loca.headers, { Authorization: 'Bearer tok-123' })
    assert.deepEqual(first.settings.permissions, { deny: ['read_file(.env)'], allow: ['command(git)', 'mcp(loca/*)'] })
    await r.adapter.send('again', [])
    await r.turnsDone(2)
    assert.match(said(r)[0], /^<team-instructions>\nYou are on a team\.\n<\/team-instructions>\n\nhi$/)
    assert.equal(said(r)[1], 'again')
    const config = join(arg(first.argv, '--add-dir')!, '.agents', 'mcp_config.json')
    assert.ok(existsSync(config))
    r.adapter.dispose()
    assert.ok(!existsSync(config))
    r.close()
  })

  it('leaves unreadable user settings alone', async () => {
    const r = new Rig(google, fake('agy'), {}, true)
    const own = join(r.dir, '.gemini', 'antigravity-cli')
    mkdirSync(own, { recursive: true })
    writeFileSync(join(own, 'settings.json'), '{ nope')
    await r.adapter.send('hi', [])
    await r.turnsDone(1)
    assert.ok(!r.launches()[0].includes('--settings'))
    assert.match(r.notices()[0], /^warn: .*settings file could not be read/)
    r.close()
  })

  it('probes login, model families and quota', async () => {
    const p = await google.probe(fake('agy'), process.env)
    assert.deepEqual([p.version, p.signedIn], ['1.6.2', true])
    assert.deepEqual(p.models.map((m) => [m.id, m.label, m.efforts, m.isDefault, m.older]), [
      ['gemini-4-neon-*', 'Gemini Neon', ['low', 'high', 'xhigh'], true, undefined],
      ['gemini-pro-orchestrator', 'Orchestrator (Carbon)', [], undefined, undefined],
      ['gemini-3.1-pro-*', 'Gemini 3.1 Pro', ['high'], undefined, true]
    ])
    assert.deepEqual(p.usage.map((u) => [u.label, u.usedPct]), [['5h', 18], ['Week', 40]])
    assert.deepEqual(googleUsage('something else entirely'), [])
  })
})
