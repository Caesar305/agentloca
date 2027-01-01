// A scripted `codex app-server`. Shapes copied from a live 0.177.4 session.
import fs from 'node:fs'
import readline from 'node:readline'

const argv = process.argv.slice(2)
const log = (o) => process.env.FAKE_LOG && fs.appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(o)}\n`)
log({ argv, token: process.env.AGENTLOCA_CHANNEL_TOKEN ?? null })
if (argv[0] === '--version') {
  console.log('codex-cli 0.177.4')
  process.exit()
}
if (argv[0] === 'login') {
  console.log('Logged in using ChatGPT')
  process.exit()
}

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let threadId = null
let turn = null
let reqId = 0
let turnNo = 0
const waiting = new Map()
const note = (method, params) => out({ method, params: { threadId, ...params } })
const ask = (method, params) =>
  new Promise((r) => {
    const id = reqId++
    waiting.set(id, r)
    out({ id, method, params: { threadId, turnId: turn.id, startedAtMs: Date.now(), ...params } })
  })
const windows = { limitId: 'codex', primary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: 1798342705 }, secondary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1798342705 } }

readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l)
  log(m)
  if (m.method === undefined) return waiting.get(m.id)?.(m.result ?? { error: m.error })
  const ok = (result) => out({ id: m.id, result })
  const fail = (message) => out({ id: m.id, error: { code: -32600, message } })
  switch (m.method) {
    case 'initialize':
      return ok({ userAgent: 'fake' })
    case 'account/read':
      return ok({ account: { type: 'chatgpt', planType: 'plus' } })
    case 'account/rateLimits/read':
      return ok({ rateLimits: windows, rateLimitsByLimitId: { codex: windows } })
    case 'model/list':
      return ok({
        data: [
          { id: 'gpt-6.3-astra', model: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', description: 'Best', hidden: false, isDefault: true, upgrade: null, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] },
          { id: 'secret', model: 'secret', displayName: 'Hidden', hidden: true, supportedReasoningEfforts: [] }
        ]
      })
    case 'thread/start':
      threadId = 'thread-new'
      return ok({ thread: { id: threadId }, model: 'gpt-6.3-astra', reasoningEffort: 'medium' })
    case 'thread/resume':
      if (m.params.threadId.startsWith('gone')) return fail(`no rollout found for thread id ${m.params.threadId}`)
      threadId = m.params.threadId
      return ok({ thread: { id: threadId }, model: 'gpt-6.3-astra', reasoningEffort: 'medium' })
    case 'turn/start': {
      let stop
      const halted = new Promise((r) => (stop = r))
      turn = { id: `turn-${process.pid}-${++turnNo}`, stop, halted, steers: [] }
      const t = { id: turn.id, status: 'inProgress', items: [] }
      ok({ turn: t })
      note('turn/started', { turn: t })
      return void run(m.params.input.find((i) => i.type === 'text')?.text.toLowerCase() ?? '', m.params)
    }
    case 'turn/steer':
      if (!turn || m.params.expectedTurnId !== turn.id) return fail('no active turn to steer')
      turn.steers.push(m.params.input[0].text)
      return ok({ turnId: turn.id })
    case 'turn/interrupt':
      turn?.stop()
      return ok({})
  }
}).on('close', () => process.exit())

const end = (status, error = null) => {
  const { id } = turn
  turn = null
  note('thread/tokenUsage/updated', { turnId: id, tokenUsage: { last: { totalTokens: 64600 }, modelContextWindow: 258400 } })
  note('account/rateLimits/updated', { rateLimits: windows })
  note('turn/completed', { turn: { id, status, error, items: [] } })
}
const say = async (text) => {
  const id = `msg_${process.pid}_${Math.random()}`
  note('item/started', { item: { type: 'agentMessage', id, text: '' } })
  for (const delta of text.match(/\S+\s*/g)) {
    note('item/agentMessage/delta', { itemId: id, delta })
    await sleep(1)
  }
  note('item/completed', { item: { type: 'agentMessage', id, text } })
}
const PWSH = '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command '

async function run(text) {
  if (text.includes('command')) {
    const command = `${PWSH}"Get-Content notes.txt; echo 'hi'"`
    const item = { type: 'commandExecution', id: 'exec-1', command, cwd: process.cwd(), status: 'inProgress', commandActions: [{ type: 'unknown', command: "Get-Content notes.txt; echo 'hi'" }] }
    note('item/started', { item })
    const a = await ask('item/commandExecution/requestApproval', { itemId: item.id, command, cwd: process.cwd(), availableDecisions: ['accept', { acceptWithExecpolicyAmendment: {} }, 'cancel'] })
    const yes = a.decision !== 'decline'
    if (yes) note('item/commandExecution/outputDelta', { itemId: item.id, delta: 'hi\r\n' })
    note('item/completed', { item: { ...item, status: yes ? 'completed' : 'declined', aggregatedOutput: yes ? 'hi\r\n' : null, exitCode: 0, durationMs: 42 } })
    await sleep(15)
    await say([yes ? 'Ran it.' : 'Skipped.', ...turn.steers].join(' '))
  } else if (text.includes('edit')) {
    const changes = [{ path: `${process.cwd()}\\src\\a.ts`, kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-old\n+new\n' }]
    const item = { type: 'fileChange', id: 'patch-1', changes, status: 'inProgress' }
    note('item/started', { item })
    const a = await ask('item/fileChange/requestApproval', { itemId: item.id })
    note('item/completed', { item: { ...item, status: a.decision.startsWith('accept') ? 'completed' : 'declined' } })
    await say(`Decision ${a.decision}.`)
  } else if (text.includes('question')) {
    const a = await ask('item/tool/requestUserInput', { itemId: 'q', isBlocking: true, questions: [{ id: 'color', header: 'Color', question: 'Red or Blue?', isOther: true, options: [{ label: 'Red', description: 'r' }, { label: 'Blue', description: 'b' }] }] })
    await say(`You said ${a.answers.color.answers.join(',')}`)
  } else if (text.includes('odd')) {
    const a = await ask('item/tool/call', { itemId: 'x' })
    const b = await ask('mcpServer/elicitation/request', { serverName: 'forms', mode: 'form', message: 'Fill this in', _meta: null })
    await say(`${a.error.code} ${b.action}`)
  } else if (text.includes('team')) {
    const item = { type: 'mcpToolCall', id: 'mcp-1', server: 'loca', tool: 'send_message', arguments: { to: 'Reviewer', message: 'Look at a.ts' }, status: 'inProgress' }
    note('item/started', { item })
    note('item/completed', { item: { ...item, status: 'completed', result: { content: [{ type: 'text', text: 'delivered' }] } } })
    await say('Done.')
  } else if (text.includes('long')) {
    await say('Working on it')
    while (!turn.steers.length) if ((await Promise.race([turn.halted.then(() => 'stop'), sleep(5)])) === 'stop') return end('interrupted')
    await say(`Heard: ${turn.steers.join(' ')}`)
  } else if (text.includes('server')) {
    const item = { type: 'commandExecution', id: 'exec-2', command: 'npm run dev', processId: '7', status: 'inProgress', commandActions: [] }
    note('item/started', { item })
    setTimeout(() => note('item/completed', { item: { ...item, status: 'completed', exitCode: 0 } }), 40)
  } else if (text.includes('crash')) {
    note('item/started', { item: { type: 'commandExecution', id: 'exec-9', command: 'npm test', status: 'inProgress', commandActions: [] } })
    process.stderr.write('panic: out of cheese\n')
    await sleep(10)
    process.exit(3)
  } else if (text.includes('limit')) {
    return end('failed', { message: 'Try again at 3 PM.', codexErrorInfo: 'usageLimitExceeded' })
  } else {
    note('item/reasoning/summaryTextDelta', { itemId: 'r1', delta: 'Hmm', summaryIndex: 0 })
    note('item/reasoning/summaryTextDelta', { itemId: 'r1', delta: 'Right', summaryIndex: 1 })
    note('item/completed', { item: { type: 'reasoning', id: 'r1', summary: ['Hmm', 'Right'], content: [] } })
    await say('Hello there, ünïcode friend')
  }
  end('completed')
}
