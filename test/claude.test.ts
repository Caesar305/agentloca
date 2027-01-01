import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { claude, describeTool } from '../src/main/providers/claude.ts'
import { Rig, arg, fake, closeAll } from './harness.ts'

describe('claude', { concurrency: 6, timeout: 30_000 }, () => {
  after(closeAll)

  it('streams thinking and text once each, reports session, usage and context', async () => {
    const r = new Rig(claude, fake('claude'))
    await r.adapter.send('hi', [])
    await r.turnsDone(1)
    assert.deepEqual(r.turns, ['done'])
    assert.deepEqual(r.items.map((i) => [i.kind, 'text' in i && i.text]), [
      ['thinking', 'Let me think'],
      ['text', 'Hello there, ünïcode friend']
    ])
    assert.ok(r.items.every((i) => !('streaming' in i && i.streaming)))
    assert.equal(r.session, 'sess-new')
    assert.deepEqual(r.usage.map((u) => [u.label, u.usedPct]), [['5h', 12], ['Week', 38]])
    assert.equal(r.usage[0].resetsAt, 1798423200000)
    assert.equal(r.pct, 10)
    r.close()
  })

  it('keeps one process across turns and never collides item ids', async () => {
    const r = new Rig(claude, fake('claude'))
    await r.adapter.send('hi', [])
    await r.turnsDone(1)
    await r.adapter.send('hi', [])
    await r.turnsDone(2)
    assert.equal(r.launches().length, 1)
    assert.equal(r.texts().length, 2)
    r.close()
  })

  it('asks before a write, shows the diff, and allows it', async () => {
    const r = new Rig(claude, fake('claude'))
    writeFileSync(join(r.cwd, 'notes.txt'), 'one\n')
    await r.adapter.send('write', [])
    const a = await r.approval()
    assert.equal(a.kind, 'edit')
    assert.equal(a.title, 'Write notes.txt')
    assert.match(a.diff!, /^--- a\/notes\.txt\n\+\+\+ b\/notes\.txt\n@@ -1,1 \+1,2 @@\n one\n\+two\n$/)
    assert.ok(a.canRemember)
    r.adapter.answer(a.id, { decision: 'allow-session' })
    await r.turnsDone(1)
    assert.equal(r.tools()[0].status, 'ok')
    const reply = r.log().find((l) => l.type === 'control_response').response.response
    assert.equal(reply.behavior, 'allow')
    assert.equal(reply.updatedPermissions[0].mode, 'acceptEdits')
    r.close()
  })

  it('denies with the reason', async () => {
    const r = new Rig(claude, fake('claude'))
    await r.adapter.send('write', [])
    r.adapter.answer((await r.approval()).id, { decision: 'deny', message: 'use docs/' })
    await r.turnsDone(1)
    assert.equal(r.tools()[0].status, 'denied')
    assert.equal(r.tools()[0].output, 'use docs/')
    assert.deepEqual(r.texts(), ['Skipped.'])
    r.close()
  })

  it('relays questions and answers', async () => {
    const r = new Rig(claude, fake('claude'))
    await r.adapter.send('question', [])
    const a = await r.approval()
    assert.equal(a.kind, 'question')
    assert.deepEqual(a.questions![0].options.map((o) => o.label), ['Red', 'Blue'])
    r.adapter.answer(a.id, { decision: 'allow', answers: { [a.questions![0].id]: ['Blue'] } })
    await r.turnsDone(1)
    assert.deepEqual(r.texts(), ['You said Blue'])
    r.close()
  })

  it('steers a running turn', async () => {
    const r = new Rig(claude, fake('claude'))
    await r.adapter.send('long', [])
    await r.until('text', () => r.texts()[0] === 'Working on it')
    await r.adapter.send('faster', [])
    await r.turnsDone(1)
    assert.deepEqual(r.turns, ['done'])
    assert.equal(r.texts()[1], 'Heard: faster')
    r.close()
  })

  it('stops without calling it an error, and withdraws open approvals', async () => {
    const r = new Rig(claude, fake('claude'))
    await r.adapter.send('permission', [])
    const a = await r.approval()
    assert.deepEqual([a.kind, a.body, a.reason], ['command', 'npm test', 'Run tests'])
    await r.adapter.interrupt()
    await r.turnsDone(1)
    assert.deepEqual([r.turns, r.gone, r.notices(), r.tools()[0].output], [['stopped'], [a.id], [], 'Stopped.'])
    await r.adapter.send('hi', [])
    await r.turnsDone(2)
    assert.equal(r.turns[1], 'done')
    assert.equal(r.launches().length, 1)
    r.close()
  })

  it('survives a crash mid-turn and resumes on the next message', async () => {
    const r = new Rig(claude, fake('claude'))
    await r.adapter.send('crash', [])
    await r.until('exit', () => r.exits.length)
    assert.deepEqual(r.exits, ['panic: out of cheese'])
    assert.equal(r.tools()[0].status, 'error')
    await r.adapter.send('hi', [])
    await r.turnsDone(1)
    assert.deepEqual(r.turns, ['done'])
    assert.equal(arg(r.launches()[1], '--resume'), 'sess-new')
    r.close()
  })

  it('starts fresh, and says so, when the saved session is gone', async () => {
    const r = new Rig(claude, fake('claude'), { sessionId: 'gone-1' })
    await r.adapter.send('hi', [])
    await r.turnsDone(1)
    assert.deepEqual(r.turns, ['done'])
    assert.equal(r.notices().length, 1)
    assert.match(r.notices()[0], /^warn: .*fresh start/)
    assert.deepEqual(r.texts(), ['Hello there, ünïcode friend'])
    assert.equal(r.session, 'sess-new')
    assert.deepEqual(r.exits, [])
    r.close()
  })

  it('applies settings live, without a restart', async () => {
    const r = new Rig(claude, fake('claude'), { effort: 'low' })
    await r.adapter.send('hi', [])
    await r.turnsDone(1)
    r.adapter.configure({ model: 'opus', effort: null, autonomy: 'full' })
    await r.adapter.send('hi', [])
    await r.turnsDone(2)
    const asked = r.log().flatMap((l) => (l.type === 'control_request' ? [l.request] : []))
    assert.deepEqual(asked.slice(1), [
      { subtype: 'set_permission_mode', mode: 'acceptEdits' },
      { subtype: 'set_model', model: 'opus' },
      { subtype: 'apply_flag_settings', settings: { effortLevel: null } }
    ])
    assert.equal(r.launches().length, 1)
    assert.ok(!r.launches()[0].some((a) => /dangerous|bypass/i.test(a)))
    r.close()
  })

  it('shows a plan limit once', async () => {
    const r = new Rig(claude, fake('claude'))
    await r.adapter.send('limit', [])
    await r.turnsDone(1)
    assert.deepEqual([r.turns, r.texts(), r.notices()], [['error'], [], ["error: You've hit your weekly limit"]])
    r.close()
  })

  it('notices a turn Claude starts on its own', async () => {
    const r = new Rig(claude, fake('claude'))
    await r.adapter.send('background', [])
    await r.turnsDone(2)
    assert.deepEqual(r.leftRunning, [true, false])
    assert.equal(r.started, 2)
    r.close()
  })

  it('keeps subagent chatter out of the transcript', async () => {
    const r = new Rig(claude, fake('claude'))
    await r.adapter.send('subagent', [])
    await r.turnsDone(1)
    assert.deepEqual(r.texts(), ['Done.'])
    assert.deepEqual(r.tools().map((t) => [t.tool, t.title, t.output]), [['agent', 'Subagent: Look around', 'Found it']])
    assert.ok(r.activity.includes('Subagent: Reading a.ts'))
    r.close()
  })

  it('sends images as base64 blocks', async () => {
    const r = new Rig(claude, fake('claude'))
    const path = join(r.dir, 'x.jpg')
    writeFileSync(path, 'jpg')
    await r.adapter.send('image', [{ file: 'x.jpg', path }])
    await r.turnsDone(1)
    assert.deepEqual(r.texts(), ['got image/jpeg,text'])
    r.close()
  })

  it('joins the team channel without exposing the token', async () => {
    const r = new Rig(claude, fake('claude'), {}, true)
    await r.adapter.send('team', [])
    await r.turnsDone(1)
    const { argv, token } = r.log()[0]
    assert.equal(token, 'tok-123')
    assert.ok(!JSON.stringify(argv).includes('tok-123'))
    assert.ok(!argv.includes('--strict-mcp-config'))
    assert.equal(arg(argv, '--allowedTools'), 'mcp__loca')
    assert.equal(readFileSync(arg(argv, '--append-system-prompt-file')!, 'utf8'), 'You are on a team.')
    assert.deepEqual(JSON.parse(readFileSync(arg(argv, '--mcp-config')!, 'utf8')).mcpServers.loca, {
      type: 'http',
      url: 'http://127.0.0.1:4242/mcp',
      headers: { Authorization: 'Bearer ${AGENTLOCA_CHANNEL_TOKEN}' }
    })
    assert.deepEqual(r.tools().map((t) => [t.tool, t.title, t.input]), [['agent', 'Bring in Reviewer', 'Review the diff']])
    r.close()
  })

  it('rejects send when the CLI cannot start', async () => {
    const r = new Rig(claude, join(import.meta.dirname, 'nope.exe'))
    await assert.rejects(r.adapter.send('hi', []), /Could not start Claude/)
    assert.deepEqual([r.started, r.exits], [0, []])
    r.close()
  })

  it('probes account, models and usage', async () => {
    const p = await claude.probe(fake('claude'), process.env)
    assert.deepEqual([p.version, p.signedIn, p.plan, p.error], ['2.1.357', true, 'Claude Max', null])
    assert.deepEqual(p.models.map((m) => [m.id, m.isDefault, m.older, m.efforts.length]), [
      ['opus', true, undefined, 2],
      ['claude-haiku-4-5', undefined, true, 0]
    ])
    assert.deepEqual(p.usage.map((u) => [u.label, u.usedPct]), [['Week', 39]])
  })

  it('titles tools the way a person would', () => {
    const t = (name: string, input: any): string => describeTool('C:\\code\\app', name, input).title
    assert.equal(t('Bash', { command: 'npm test\nnpm run x' }), 'Run npm test…')
    assert.equal(t('Read', { file_path: 'C:\\code\\app\\src\\a.ts', offset: 10, limit: 5 }), 'Read src/a.ts (lines 10-14)')
    assert.equal(t('Grep', { pattern: 'foo', path: 'src' }), 'Search for foo in src')
    assert.equal(t('mcp__claude_ai_Gmail__send_mail', {}), 'claude ai Gmail: send mail')
    assert.equal(t('mcp__loca__list_agents', {}), 'Check on the team')
    assert.equal(t('mcp__loca__read_chat', { agent: 'Ana' }), "Read Ana's chat")
    assert.equal(t('mcp__loca__stop_agent', { agent: 'Ana' }), 'Stop Ana')
  })
})
