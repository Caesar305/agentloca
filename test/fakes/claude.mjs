// A scripted `claude`. Message shapes copied from a live 2.1.357 session.
import fs from 'node:fs'
import readline from 'node:readline'

const argv = process.argv.slice(2)
const flag = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : null)
const log = (o) => process.env.FAKE_LOG && fs.appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(o)}\n`)
log({ argv, token: process.env.AGENTLOCA_CHANNEL_TOKEN ?? null })

if (argv[0] === '--version') {
  console.log('2.1.357 (Claude Code)')
  process.exit()
}
if (argv[0] === 'auth') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' }))
  process.exit()
}

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)
const session = flag('--resume') ?? 'sess-new'
let n = 0
let turn = null
const waiting = new Map()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ev = (event) => out({ type: 'stream_event', event, session_id: session, parent_tool_use_id: null })

if (session.startsWith('gone')) {
  readline.createInterface({ input: process.stdin }).on('line', (l) => {
    if (JSON.parse(l).type !== 'user') return
    process.stderr.write(`No conversation found with session ID: ${session}\n`)
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: session, errors: [`No conversation found with session ID: ${session}`] })
    process.exit(1)
  })
} else {
  readline.createInterface({ input: process.stdin }).on('line', (l) => {
    log(JSON.parse(l))
    void onLine(JSON.parse(l))
  }).on('close', () => process.exit())
}

async function onLine(m) {
  if (m.type === 'control_response') return waiting.get(m.response.request_id)?.(m.response.response)
  if (m.type === 'control_request') {
    const ok = (response) => out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } })
    if (m.request.subtype === 'initialize')
      return ok({
        account: { subscriptionType: 'Claude Max' },
        models: [
          { value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default (recommended)', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
          { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6', description: 'For complex work', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
          { value: 'claude-haiku-4-5', resolvedModel: 'claude-haiku-4-5', displayName: 'Haiku 4.5', overflow: true }
        ]
      })
    if (m.request.subtype === 'get_usage')
      return ok({ rate_limits: { five_hour: null, seven_day: { utilization: 39, resets_at: '2026-12-28T02:00:00+00:00' } } })
    if (m.request.subtype === 'interrupt') {
      ok({ still_queued: [] })
      turn?.stop()
      return
    }
    return ok(null)
  }
  if (m.type !== 'user') return
  const text = m.message.content.find((c) => c.type === 'text')?.text ?? ''
  if (turn) return turn.steer(text)
  await runTurn(text, m)
}

function message() {
  const id = `msg_${process.pid}_${++n}`
  let i = -1
  ev({ type: 'message_start', message: { id, model: 'claude-haiku-5-5', usage: { input_tokens: 1000, cache_read_input_tokens: 99000 } } })
  const final = (c) => out({ type: 'assistant', message: { id, model: 'claude-haiku-5-5', content: [c] }, parent_tool_use_id: null, uuid: `u${n}-${i}` })
  return {
    async say(type, text) {
      i++
      ev({ type: 'content_block_start', index: i, content_block: { type, [type]: '' } })
      for (const w of text.match(/\S+\s*/g)) {
        ev({ type: 'content_block_delta', index: i, delta: { type: `${type}_delta`, [type]: w } })
        await sleep(1)
      }
      final({ type, [type]: text })
      ev({ type: 'content_block_stop', index: i })
    },
    tool(name, input) {
      i++
      const tid = `toolu_${process.pid}_${n}_${i}`
      ev({ type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: tid, name, input: {} } })
      final({ type: 'tool_use', id: tid, name, input })
      ev({ type: 'content_block_stop', index: i })
      return tid
    }
  }
}
const permit = (tool_name, input, tool_use_id, extra = {}) =>
  new Promise((r) => {
    const request_id = `perm-${process.pid}-${tool_use_id}`
    waiting.set(request_id, r)
    out({ type: 'control_request', request_id, request: { subtype: 'can_use_tool', tool_name, input, tool_use_id, ...extra } })
  })
const result = (tool_use_id, content, extra = {}, top = {}) =>
  out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id, content, ...extra }] }, parent_tool_use_id: null, ...top })
const done = (extra = {}) => {
  turn = null
  out({ type: 'result', subtype: 'success', is_error: false, session_id: session, modelUsage: { 'claude-haiku-5-5': { contextWindow: 1000000 } }, ...extra })
}

async function runTurn(text, m) {
  out({ type: 'system', subtype: 'init', session_id: session, tools: [] })
  let stopped = null
  const steers = []
  const halted = new Promise((r) => (stopped = r))
  turn = { stop: stopped, steer: (t) => steers.push(t) }
  const words = text.toLowerCase()

  if (words.includes('image')) {
    await message().say('text', `got ${m.message.content.map((c) => c.source?.media_type ?? c.type).join(',')}`)
  } else if (words.includes('write')) {
    const input = { file_path: `${process.cwd()}\\notes.txt`, content: 'one\ntwo\n' }
    const id = message().tool('Write', input)
    const a = await permit('Write', input, id, { permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] })
    if (a.behavior === 'allow')
      result(id, 'File created', {}, { tool_use_result: { type: 'create', filePath: input.file_path, structuredPatch: [] } })
    else result(id, a.message, { is_error: true })
    await message().say('text', a.behavior === 'allow' ? 'Done.' : 'Skipped.')
  } else if (words.includes('question')) {
    const input = { questions: [{ question: 'Red or Blue?', header: 'Color', options: [{ label: 'Red', description: 'r' }, { label: 'Blue', description: 'b' }], multiSelect: false }] }
    const id = message().tool('AskUserQuestion', input)
    const a = await permit('AskUserQuestion', input, id)
    result(id, 'answered')
    await message().say('text', `You said ${a.updatedInput?.answers?.['Red or Blue?']}`)
  } else if (words.includes('subagent')) {
    const id = message().tool('Task', { description: 'Look around', prompt: 'look' })
    out({ type: 'assistant', parent_tool_use_id: id, message: { id: 'sub', content: [{ type: 'text', text: 'INNER' }, { type: 'tool_use', id: 'inner', name: 'Read', input: { file_path: `${process.cwd()}\\a.ts` } }] } })
    out({ type: 'user', parent_tool_use_id: id, message: { content: [{ type: 'tool_result', tool_use_id: 'inner', content: 'x' }] } })
    result(id, [{ type: 'text', text: 'Found it' }])
    await message().say('text', 'Done.')
  } else if (words.includes('team')) {
    const id = message().tool('mcp__loca__spawn_agent', { name: 'Reviewer', provider: 'codex', task: 'Review the diff' })
    result(id, 'ok')
    await message().say('text', 'Done.')
  } else if (words.includes('permission')) {
    const input = { command: 'npm test', description: 'Run tests' }
    const id = message().tool('Bash', input)
    void permit('Bash', input, id, { decision_reason: 'This command requires approval' })
    await halted
    out({ type: 'control_cancel_request', request_id: `perm-${process.pid}-${id}` })
    result(id, "The user doesn't want to proceed with this tool use. The tool use was rejected. STOP what you are doing", { is_error: true })
    return done({ subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools' })
  } else if (words.includes('long')) {
    const msg = message()
    await msg.say('text', 'Working on it')
    while (!steers.length) if ((await Promise.race([halted.then(() => 'stop'), sleep(5)])) === 'stop')
      return done({ subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming' })
    await message().say('text', `Heard: ${steers.join(' ')}`)
  } else if (words.includes('crash')) {
    message().tool('Bash', { command: 'npm test' })
    process.stderr.write('panic: out of cheese\n')
    await sleep(10)
    process.exit(3)
  } else if (words.includes('limit')) {
    const said = "You've hit your weekly limit"
    out({ type: 'assistant', error: 'rate_limit', message: { id: 'x', model: '<synthetic>', content: [{ type: 'text', text: said }] }, parent_tool_use_id: null })
    return done({ is_error: true, result: said })
  } else {
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.12, resetsAt: 1798423200 }, seven_day: { utilization: 0.38, resetsAt: 1798423200 } } } })
    const msg = message()
    await msg.say('thinking', 'Let me think')
    await msg.say('text', 'Hello there, ünïcode friend')
  }
  const background = words.includes('background')
  if (background) out({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1', task_type: 'local_bash' }] })
  done()
  if (background) {
    await sleep(20)
    out({ type: 'system', subtype: 'background_tasks_changed', tasks: [] })
    await runTurn('hi')
  }
}
