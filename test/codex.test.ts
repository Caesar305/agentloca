import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { codex, innerCommand } from '../src/main/providers/codex.ts'
import { Rig, fake, closeAll } from './harness.ts'

const params = (r: Rig, method: string): any[] => r.log().flatMap((l) => (l.method === method ? [l.params] : []))

describe('codex', { concurrency: 6, timeout: 30_000 }, () => {
  after(closeAll)

  it('streams reasoning and text once each, reports session, usage and context', async () => {
    const r = new Rig(codex, fake('codex'))
    await r.adapter.send('hi', [])
    await r.turnsDone(1)
    assert.deepEqual(r.items.map((i) => [i.kind, 'text' in i && i.text]), [
      ['thinking', 'Hmm\n\nRight'],
      ['text', 'Hello there, ünïcode friend']
    ])
    assert.deepEqual([r.turns, r.started, r.session, r.pct], [['done'], 1, 'thread-new', 25])
    assert.deepEqual(r.usage.map((u) => [u.label, u.usedPct]), [['Week', 7], ['5h', 20]])
    r.close()
  })

  it('shows the literal command for approval and the inner one on the card', async () => {
    const r = new Rig(codex, fake('codex'))
    await r.adapter.send('command', [])
    const a = await r.approval()
    assert.equal(a.kind, 'command')
    assert.match(a.body, /^"C:\\Program Files\\PowerShell\\7\\pwsh\.exe" -Command /)
    r.adapter.answer(a.id, { decision: 'allow-session' })
    await r.turnsDone(1)
    const [t] = r.tools()
    assert.deepEqual([t.title, t.status, t.output, t.durationMs], ["Run Get-Content notes.txt; echo 'hi'", 'ok', 'hi\r\n', 42])
    // Codex offered no session option here, so the adapter remembers it.
    await r.adapter.send('command', [])
    await r.turnsDone(2)
    assert.equal(r.approvals.length, 1)
    r.close()
  })

  it('declines, and passes on why', async () => {
    const r = new Rig(codex, fake('codex'))
    await r.adapter.send('command', [])
    r.adapter.answer((await r.approval()).id, { decision: 'deny', message: 'too risky' })
    await r.turnsDone(1)
    assert.equal(r.tools()[0].status, 'denied')
    assert.deepEqual(r.texts(), ['Skipped. too risky'])
    r.close()
  })

  it('shows the diff for a file change', async () => {
    const r = new Rig(codex, fake('codex'))
    await r.adapter.send('edit', [])
    const a = await r.approval()
    assert.deepEqual([a.kind, a.title], ['edit', 'Edit src/a.ts'])
    assert.equal(a.diff, '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n')
    r.adapter.answer(a.id, { decision: 'allow-session' })
    await r.turnsDone(1)
    assert.deepEqual(r.texts(), ['Decision acceptForSession.'])
    r.close()
  })

  it('relays questions, refuses what it cannot show', async () => {
    const r = new Rig(codex, fake('codex'))
    await r.adapter.send('question', [])
    const a = await r.approval()
    r.adapter.answer(a.id, { decision: 'allow', answers: { color: ['Blue'] } })
    await r.turnsDone(1)
    await r.adapter.send('odd', [])
    await r.turnsDone(2)
    assert.deepEqual(r.texts(), ['You said Blue', '-32601 decline'])
    assert.match(r.notices()[0], /^warn: forms asked for input/)
    r.close()
  })

  it('steers and stops', async () => {
    const r = new Rig(codex, fake('codex'))
    await r.adapter.send('long', [])
    await r.until('text', () => r.texts()[0] === 'Working on it')
    await r.adapter.send('faster', [])
    await r.turnsDone(1)
    assert.equal(r.texts()[1], 'Heard: faster')
    await r.adapter.send('long', [])
    await r.until('text', () => r.texts()[2] === 'Working on it')
    await r.adapter.interrupt()
    await r.turnsDone(2)
    assert.deepEqual([r.turns, r.notices(), r.launches().length], [['done', 'stopped'], [], 1])
    r.close()
  })

  it('knows when a command outlives its turn', async () => {
    const r = new Rig(codex, fake('codex'))
    await r.adapter.send('server', [])
    await r.turnsDone(1)
    assert.deepEqual(r.leftRunning, [true])
    await r.until('the command to exit', () => !r.adapter.background)
    r.close()
  })

  it('survives a crash mid-turn and resumes the thread', async () => {
    const r = new Rig(codex, fake('codex'))
    await r.adapter.send('crash', [])
    await r.until('exit', () => r.exits.length)
    assert.deepEqual(r.exits, ['panic: out of cheese'])
    assert.equal(r.tools()[0].status, 'error')
    await r.adapter.send('hi', [])
    await r.turnsDone(1)
    assert.deepEqual([params(r, 'thread/resume')[0].threadId, params(r, 'thread/resume')[0].excludeTurns], ['thread-new', true])
    r.close()
  })

  it('starts fresh, and says so, when the saved thread is gone', async () => {
    const r = new Rig(codex, fake('codex'), { sessionId: 'gone-1' })
    await r.adapter.send('hi', [])
    await r.turnsDone(1)
    assert.match(r.notices()[0], /^warn: .*fresh start/)
    assert.deepEqual([r.turns, r.session], [['done'], 'thread-new'])
    r.close()
  })

  it('sends model, thinking and permissions with each turn', async () => {
    const r = new Rig(codex, fake('codex'))
    await r.adapter.send('hi', [])
    await r.turnsDone(1)
    r.adapter.configure({ model: 'gpt-6-sol', effort: 'high', autonomy: 'full' })
    await r.adapter.send('hi', [])
    await r.turnsDone(2)
    r.adapter.configure({ model: null, effort: null, autonomy: 'edits' })
    await r.adapter.send('hi', [])
    await r.turnsDone(3)
    assert.deepEqual(
      params(r, 'turn/start').map((p) => [p.model, p.effort, p.approvalPolicy, p.sandboxPolicy.type]),
      [
        ['gpt-6.3-astra', 'medium', 'untrusted', 'workspaceWrite'],
        ['gpt-6-sol', 'high', 'never', 'dangerFullAccess'],
        ['gpt-6.3-astra', 'medium', 'on-request', 'workspaceWrite']
      ]
    )
    assert.equal(r.launches().length, 1)
    r.close()
  })

  it('explains a plan limit', async () => {
    const r = new Rig(codex, fake('codex'))
    await r.adapter.send('limit', [])
    await r.turnsDone(1)
    assert.deepEqual([r.turns, r.notices()], [['error'], ['error: Your ChatGPT plan has hit its Codex limit. Try again at 3 PM.']])
    r.close()
  })

  it('joins the team channel without exposing the token', async () => {
    const r = new Rig(codex, fake('codex'), {}, true)
    await r.adapter.send('team', [])
    await r.turnsDone(1)
    const { argv, token } = r.log()[0]
    assert.equal(token, 'tok-123')
    assert.deepEqual(argv.filter((a: string) => a !== '-c'), [
      'app-server',
      "mcp_servers.loca.url='http://127.0.0.1:4242/mcp'",
      "mcp_servers.loca.bearer_token_env_var='AGENTLOCA_CHANNEL_TOKEN'",
      'mcp_servers.loca.tool_timeout_sec=900',
      "mcp_servers.loca.default_tools_approval_mode='approve'"
    ])
    assert.equal(params(r, 'thread/start')[0].developerInstructions, 'You are on a team.')
    assert.deepEqual(r.tools().map((t) => [t.tool, t.title, t.input, t.output]), [['agent', 'Message Reviewer', 'Look at a.ts', 'delivered']])
    r.close()
  })

  it('rejects send when the CLI cannot start', async () => {
    const r = new Rig(codex, `${import.meta.dirname}\\nope.exe`)
    await assert.rejects(r.adapter.send('hi', []), /Could not start Codex/)
    assert.deepEqual([r.started, r.exits], [0, []])
    r.close()
  })

  it('probes account, models and usage', async () => {
    const p = await codex.probe(fake('codex'), process.env)
    assert.deepEqual([p.version, p.signedIn, p.plan, p.error], ['0.177.4', true, 'ChatGPT Plus', null])
    assert.deepEqual(p.models.map((m) => [m.id, m.isDefault, m.defaultEffort, m.efforts]), [['gpt-6.3-astra', true, 'medium', ['low', 'medium']]])
    assert.deepEqual(p.usage.map((u) => u.label), ['Week', '5h'])
  })

  it('unwraps a shell command only when it is the whole command', () => {
    const wrap = '"C:\\\\Program Files\\\\pwsh.exe" -Command "git status"'
    assert.equal(innerCommand(wrap, [{ command: 'git status' }]), 'git status')
    assert.equal(innerCommand('pwsh.exe -Command "git status; rm -r x"', [{ command: 'git status' }]), 'pwsh.exe -Command "git status; rm -r x"')
    assert.equal(innerCommand(wrap, [{ command: 'git' }, { command: 'status' }]), wrap)
  })
})
