// A scripted `agy`, written from https://antigravity.google/docs/cli/headless.
// Unlike the other two fakes this one was never compared with the real CLI.
import fs from 'node:fs'
import readline from 'node:readline'

const argv = process.argv.slice(2)
const flag = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : null)
const log = (o) => process.env.FAKE_LOG && fs.appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(o)}\n`)
const addDir = flag('--add-dir')
log({
  argv,
  mcp: addDir ? JSON.parse(fs.readFileSync(`${addDir}/.agents/mcp_config.json`, 'utf8')) : null,
  settings: flag('--settings') ? JSON.parse(fs.readFileSync(flag('--settings'), 'utf8')) : null
})
if (argv[0] === '--version') console.log('agy 1.6.2')
else if (argv[0] === 'login') process.exitCode = 0
else if (argv[0] === 'models')
  console.log(`gemini-4-neon-xhigh           Gemini Neon (XHigh)
gemini-4-neon-high            Gemini Neon (High)
gemini-4-neon-low             Gemini Neon (Low)
gemini-pro-orchestrator       Orchestrator (Carbon)
gemini-3.1-pro-high           Gemini 3.1 Pro (High)`)
else if (argv[0] === 'usage') console.log('Gemini models   5-hour limit   82% left   resets in 3h\nGemini models   Weekly limit   60% left   resets Mon\nClaude and GPT  Weekly limit   10% left')
else session()

function session() {
  const id = flag('--conversation') ?? 'conv-new'
  const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const step = (s) => out({ event: 'step_update', step_update: { conversation_id: id, ...s } })
  let i = 0
  let chain = Promise.resolve()
  out({ event: 'init', conversation_id: id, init: { cwd: process.cwd(), tools: [], permission_mode: 'request-review' } })
  readline
    .createInterface({ input: process.stdin })
    .on('line', (l) => {
      log(JSON.parse(l))
      chain = chain.then(() => turn(JSON.parse(l).message.content.toLowerCase()))
    })
    .on('close', () => chain.then(() => process.exit()))

  async function turn(text) {
    step({ step_index: i++, state: 'DONE', step_type: 'user_input' })
    let response = 'Hello there'
    if (text.includes('command')) {
      const n = i++
      const tool_info = { name: 'run_command', parameters: { CommandLine: 'echo hi' } }
      step({ step_index: n, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info })
      step({ step_index: n, state: 'DONE', step_type: 'tool', tool_name: 'run_command', duration_seconds: 0.07, tool_info: { ...tool_info, output: 'hi\r\n' } })
    }
    if (text.includes('denied')) {
      process.stderr.write('notice: run_command was denied: approval is unavailable in headless mode\n')
      await sleep(10)
    }
    if (text.includes('crash')) {
      process.stderr.write('panic: out of cheese\n')
      process.exit(3)
    }
    const n = i++
    step({ step_index: n, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Hello ' })
    if (text.includes('long')) await sleep(60_000)
    step({ step_index: n, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'there' })
    step({ step_index: n, state: 'DONE', step_type: 'agent_response' })
    const status = text.includes('fail') ? 'ERROR' : 'SUCCESS'
    out({ event: 'result', result: { conversation_id: id, status, response, ...(status === 'ERROR' ? { error: 'quota exhausted' } : {}) } })
  }
}
