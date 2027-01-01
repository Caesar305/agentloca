// Does the window keep up with a lead and 100 agents, all working?
//   npm run build; node scripts/crowd.mjs <empty folder>
//
// The chats are made up and their updates are sent straight to the window, so
// no CLI is started. Prints frames per second and the longest freeze.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { _electron } from 'playwright-core'

if (!process.argv[2]) throw new Error('usage: node scripts/crowd.mjs <empty folder>')
const work = resolve(process.argv[2])
const data = join(work, 'data')
mkdirSync(join(data, 'transcripts'), { recursive: true })

const BRAINS = ['claude', 'codex', 'google']
const agent = (id, name, i, parentId = null) => ({
  id, name, provider: BRAINS[i % 3], cwd: work, model: null, effort: null, autonomy: 'ask', control: false, createdAt: i, lastActiveAt: parentId ? i : 1e6,
  sessionId: null, parentId, unread: false, contextPct: 20, preview: 'Ready when you are', queue: [], running: false, halted: null
})
const agents = [agent('lead', 'Ana', 0), ...Array.from({ length: 100 }, (_, i) => agent(`s${i}`, `Worker ${i + 1}`, i, 'lead')), agent('solo', 'Zoe', 0)]
const words = 'Checked the parser, fixed two edge cases and **ran the tests**. All green so far.\n\n- one\n- two\n\n'
for (const a of agents) {
  const items = Array.from({ length: 60 }, (_, i) =>
    i % 3 === 0
      ? { id: `${a.id}-${i}`, ts: i, kind: 'user', text: `Do part ${i}` }
      : i % 3 === 1
        ? { id: `${a.id}-${i}`, ts: i, kind: 'tool', tool: 'command', title: 'Run npm test', status: 'ok', output: 'ok\n'.repeat(20) }
        : { id: `${a.id}-${i}`, ts: i, kind: 'text', text: words.repeat(3) }
  )
  writeFileSync(join(data, 'transcripts', `${a.id}.json`), JSON.stringify(items))
}
writeFileSync(join(data, 'agents.json'), JSON.stringify(agents))

const none = join(work, 'none.exe')
const env = { ...process.env, AGENTLOCA_USER_DATA: data, AGENTLOCA_CLAUDE_BIN: none, AGENTLOCA_CODEX_BIN: none, AGENTLOCA_GOOGLE_BIN: none }
delete env.ELECTRON_RUN_AS_NODE
const app = await _electron.launch({ args: ['.'], env, timeout: 20000 })
const page = await app.firstWindow()
await page.waitForSelector('nav[aria-label=Agents]')
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1400, 900))

// Everyone streams an answer and changes what it is doing twice a second.
const views = await page.evaluate(async () => (await window.loca.boot()).agents)
await app.evaluate(({ BrowserWindow }, views) => {
  const { webContents } = BrowserWindow.getAllWindows()[0]
  const send = (e) => webContents.send('loca:event', e)
  let n = 0
  globalThis.crowd = setInterval(() => {
    n++
    views.forEach((a, k) => {
      if (n === 1) send({ type: 'item', agentId: a.id, item: { id: `${a.id}-live`, ts: Date.now(), kind: 'text', text: 'Working. ', streaming: true } })
      else if ((n + k) % 2 === 0) send({ type: 'delta', agentId: a.id, itemId: `${a.id}-live`, text: 'and some more words ' })
      if ((n + k) % 5 === 0) send({ type: 'agent', agent: { ...a, status: 'working', activity: n % 2 ? 'Thinking' : 'Running npm test', turnStartedAt: Date.now() - 1000 * n } })
    })
  }, 100)
}, views)

let bad = 0
async function measure(where) {
  await page.waitForTimeout(1500)
  const { fps, worst } = await page.evaluate(
    () =>
      new Promise((done) => {
        const start = performance.now()
        let last = start
        let worst = 0
        let frames = 0
        const tick = (now) => {
          worst = Math.max(worst, now - last)
          last = now
          frames++
          if (now - start < 3000) requestAnimationFrame(tick)
          else done({ fps: Math.round(frames / ((now - start) / 1000)), worst: Math.round(worst) })
        }
        requestAnimationFrame(tick)
      })
  )
  const ok = fps >= 25 && worst < 300
  if (!ok) bad++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${where}: ${fps} fps, longest freeze ${worst} ms`)
  await page.screenshot({ path: join(work, `${where}.png`) })
}

await measure('lead')
const t = Date.now()
await page.getByRole('navigation').getByText('Worker 90', { exact: true }).click()
await page.waitForSelector('[role=tab][aria-selected=true]:has-text("Worker 90")')
console.log(`     opened the 90th agent in ${Date.now() - t} ms`)
await measure('agent-90')
const inView = await page.evaluate(() =>
  ['[role=tab][aria-selected=true]', 'nav [aria-current=true]'].every((s) => {
    const el = document.querySelector(s)
    const [a, b] = [el.getBoundingClientRect(), el.parentElement.getBoundingClientRect()]
    return a.left >= b.left - 1 && a.right <= b.right + 1 && a.top >= b.top - 1 && a.bottom <= b.bottom + 1
  })
)
if (!inView) bad++
console.log(`${inView ? 'ok  ' : 'FAIL'} the open agent is in view in both lists`)
await page.keyboard.press('Control+g')
await measure('wall')
await app.evaluate(() => clearInterval(globalThis.crowd))
await app.close()
process.exit(bad ? 1 : 0)
