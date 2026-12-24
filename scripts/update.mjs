// Does a released app really update itself? node scripts/update.mjs <empty folder>
//
// Builds two versions of a stand-in ("AgentLoca Update Test", its own id and
// data, so the real app is left alone), installs the older one, serves the
// newer one from this PC, and updates both ways: with the button, and by
// closing the app. Removes the stand-in afterwards. Run `npm run build` first.
// Add --reuse to test the versions already built in that folder.
import { execFile, execFileSync } from 'node:child_process'
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { _electron } from 'playwright-core'

const run = promisify(execFile)
if (!process.argv[2]) throw new Error('usage: node scripts/update.mjs <empty folder>')
const work = resolve(process.argv[2])
mkdirSync(work, { recursive: true })
const NAME = 'AgentLoca Update Test'
const ID = 'agentloca-updatetest'
const OLD = '0.0.1'
const NEW = '0.0.2'
const home = join(process.env.LOCALAPPDATA, 'Programs', ID)
const exe = join(home, `${NAME}.exe`)
const data = join(process.env.APPDATA, NAME)
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
delete env.AGENTLOCA_USER_DATA
const pwsh = (cmd) => execFileSync('pwsh', ['-NoProfile', '-Command', cmd], { encoding: 'utf8' }).trim()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (what, fn, ms = 60000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(500)) {
    const v = await fn()
    if (v) return v
  }
  throw new Error(`timed out waiting for ${what}`)
}
const version = () => (existsSync(exe) ? pwsh(`(Get-Item '${exe}').VersionInfo.ProductVersion`).replace(/^(\d+\.\d+\.\d+)\.0$/, '$1') : '')
const pids = () => pwsh(`Get-CimInstance Win32_Process | Where-Object ExecutablePath -eq '${exe}' | ForEach-Object ProcessId`).split(/\s+/).filter(Boolean)
const ok = (name) => console.log(`ok   ${name}`)

const feed = createServer((req, res) => {
  const file = join(work, NEW, basename(new URL(req.url, 'http://x').pathname))
  if (!existsSync(file)) return void res.writeHead(404).end()
  res.writeHead(200, { 'content-length': statSync(file).size })
  createReadStream(file).pipe(res)
})
const reuse = process.argv.includes('--reuse')
const port = reuse ? Number(new URL(JSON.parse(readFileSync(join(work, `${NEW}.json`), 'utf8')).publish.url).port) : 0
await new Promise((r) => feed.listen(port, '127.0.0.1', r))

const { build } = JSON.parse(readFileSync('package.json', 'utf8'))
await Promise.all(
  (reuse ? [] : [OLD, NEW]).map((v) => {
    const config = {
      ...build,
      appId: 'com.agentloca.updatetest',
      productName: NAME,
      directories: { ...build.directories, output: join(work, v) },
      extraMetadata: { name: ID, productName: NAME, version: v },
      nsis: { ...build.nsis, artifactName: 'test-setup-${version}.exe', createDesktopShortcut: false },
      publish: { provider: 'generic', url: `http://127.0.0.1:${feed.address().port}` }
    }
    writeFileSync(join(work, `${v}.json`), JSON.stringify(config))
    return run(process.execPath, ['node_modules/electron-builder/cli.js', '--win', '--publish', 'never', '--config', join(work, `${v}.json`)], { env })
  })
)
ok(reuse ? 'reusing the two versions' : 'built two versions')

const start = async () => {
  await run(join(work, OLD, `test-setup-${OLD}.exe`), ['/S'], { env })
  if (version() !== OLD) throw new Error(`expected ${OLD} installed, found "${version()}"`)
  const app = await _electron.launch({ executablePath: exe, env, timeout: 20000 })
  const page = await app.firstWindow()
  await page.waitForSelector('nav[aria-label=Agents]')
  return { app, page }
}
const ready = async (page) => {
  await page.evaluate(() => window.loca.checkForUpdate())
  await page.getByRole('button', { name: 'Restart to update' }).waitFor({ timeout: 60000 })
}

try {
  let { app, page } = await start()
  await page.evaluate((cwd) => window.loca.createAgent({ name: 'Ana', provider: 'claude', cwd, model: null, effort: null, autonomy: 'ask' }), work)
  await ready(page)
  ok('found and downloaded the new version by itself')
  await page.screenshot({ path: join(work, 'ready.png') })
  const gone = new Promise((r) => app.on('close', r))
  await page.getByRole('button', { name: 'Restart to update' }).click()
  await gone
  await until('the new version to open', () => version() === NEW && pids().length > 0)
  ok(`the button updated ${OLD} to ${NEW} and opened it again`)
  if (!readFileSync(join(data, 'agents.json'), 'utf8').includes('"Ana"')) throw new Error('the agent is gone')
  ok('agents survived')
  await sleep(3000)
  for (const pid of pids()) try { process.kill(Number(pid)) } catch { /* went with its parent */ }
  await until('it to close', () => !pids().length)

  ;({ app, page } = await start())
  await ready(page)
  await app.close()
  await until('the update on close', () => version() === NEW)
  await sleep(3000)
  if (pids().length) throw new Error('it opened again after being closed')
  ok('closing the app updated it too, and it stayed closed')
  console.log('all good')
} catch (err) {
  console.log(`FAIL ${err.message}`)
  process.exitCode = 1
} finally {
  feed.close()
  feed.closeAllConnections()
  for (const pid of pids()) try { process.kill(Number(pid)) } catch { /* gone */ }
  const un = join(home, `Uninstall ${NAME}.exe`)
  if (existsSync(un)) await run(un, ['/S'], { env }).catch(() => {})
  await until('the uninstall', () => !existsSync(exe), 20000).catch((e) => console.log(e.message))
  for (const d of [data, join(process.env.LOCALAPPDATA, `${ID}-updater`)]) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
}
