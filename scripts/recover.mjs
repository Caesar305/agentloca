// Does a dead window come back, with the agents still there?
//   node scripts/recover.mjs <empty folder> [AgentLoca.exe]   (default: the last build)
//
// Ends the page process of its own copy of the app, the way a stray kill or a
// crash would. No agent is started.
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { _electron } from 'playwright-core'

if (!process.argv[2]) throw new Error('usage: node scripts/recover.mjs <empty folder>')
const work = resolve(process.argv[2])
mkdirSync(work, { recursive: true })
const env = { ...process.env, AGENTLOCA_USER_DATA: join(work, 'data') }
delete env.ELECTRON_RUN_AS_NODE
const exe = process.argv[3]
const app = await _electron.launch({ ...(exe ? { executablePath: exe } : { args: ['.'] }), env, timeout: 20000 })
const page = await app.firstWindow()
await page.waitForSelector('nav[aria-label=Agents]')
await page.evaluate((cwd) => window.loca.createAgent({ provider: 'claude', cwd, model: null, effort: null, autonomy: 'ask', name: 'Ana' }), work)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const pid = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getOSProcessId())
/** Asked through the main process: Playwright's page does not outlive a crash. */
const showsAna = () =>
  app.evaluate(async ({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents
    if (wc.isCrashed() || wc.isLoading()) return false
    return wc.executeJavaScript(`!!document.querySelector('nav[aria-label=Agents]')?.innerText.includes('Ana')`)
  })
async function within(ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) if (await showsAna().catch(() => false)) return true // it can die mid-question
  return false
}
let bad = 0
const report = (ok, what) => {
  if (!ok) bad++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
}

for (let i = 1; i <= 3; i++) {
  const old = await pid()
  process.kill(old)
  await sleep(100)
  report((await within(6000)) && (await pid()) !== old, `window ended ${i} of 3: back, agent still listed`)
}
process.kill(await pid())
report(!(await within(2500)), 'a fourth time within a minute: stops trying')
const again = spawn(exe ?? join('node_modules', 'electron', 'dist', 'electron.exe'), exe ? [] : ['.'], { env, stdio: 'ignore' })
report(await within(8000), 'opening AgentLoca again brings it back')
if (again.exitCode === null) again.kill()
await app.close()
console.log(bad ? `${bad} failed` : 'all good')
process.exit(bad ? 1 : 0)
