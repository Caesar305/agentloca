// Computer control on the real screen. IT TAKES THE MOUSE: hands off while it runs.
//   node scripts/control.mjs <empty folder>          clicks, typing, dragging on its own test window (about 15 s)
//   node scripts/control.mjs <empty folder> --ai     the same, then a real Claude and Codex fill in a form by sight
//
// Everything happens in a test window of its own. Move the mouse and the first
// part stops; Ctrl Alt Esc stops an agent. With --ai the agents are told to look
// at that window only, but they can see the screen, and it uses your plans.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { _electron } from 'playwright-core'

if (!process.argv[2]) throw new Error('usage: node scripts/control.mjs <empty folder> [--ai]')
const work = resolve(process.argv[2])
mkdirSync(work, { recursive: true })
const { WindowsDesktop } = await import(pathToFileURL(resolve('src/main/control/desktop.ts')).href)
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const TITLE = 'AgentLoca control test'

let bad = 0
const report = (ok, what, more = '') => {
  if (!ok) bad++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || !more ? '' : `: ${more}`}`)
}

// ─── A window to practise on ───────────────────────────────────────────────

const page = `<!doctype html><meta charset="utf-8"><title>${TITLE}</title>
<style>body{margin:0;font:18px "Segoe UI";background:#fff;color:#111;height:100vh;overflow:hidden;position:relative}
body>*{position:absolute} button,input{font:inherit;padding:8px 14px} #list{overflow:auto;border:1px solid #999}
#patch{width:60px;height:60px;background:rgb(0,160,80)} #drop{border:2px dashed #888} #box{background:#36c;color:#fff}</style>
<div style="left:20px;top:14px" id="say">Hands off the mouse</div>
<label style="left:20px;top:60px">Name <input id="name" style="width:420px" spellcheck="false"></label>
<label style="left:20px;top:120px"><input id="agree" type="checkbox" style="width:20px;height:20px"> I agree</label>
<button id="save" style="left:200px;top:112px">Save</button>
<div id="code" style="left:320px;top:120px;font-weight:600"></div>
<div id="patch" style="left:820px;top:20px"></div>
<div id="list" style="left:20px;top:180px;width:300px;height:200px"><div style="height:3000px">Scroll here</div></div>
<div id="box" style="left:400px;top:200px;width:70px;height:70px"></div>
<div id="drop" style="left:640px;top:200px;width:180px;height:150px"></div>
<script>
const $ = (id) => document.getElementById(id); window.log = []
for (const t of ['click','dblclick','contextmenu']) addEventListener(t, (e) => { e.type === 'contextmenu' && e.preventDefault(); log.push([t, e.clientX, e.clientY, e.target.id]) }, true)
addEventListener('keydown', (e) => log.push(['down', e.code, e.repeat])); addEventListener('keyup', (e) => log.push(['up', e.code]))
let from = null
$('box').onmousedown = (e) => (from = [e.clientX - $('box').offsetLeft, e.clientY - $('box').offsetTop])
addEventListener('mousemove', (e) => { if (from) { $('box').style.left = e.clientX - from[0] + 'px'; $('box').style.top = e.clientY - from[1] + 'px' } })
addEventListener('mouseup', () => (from = null))
$('save').onclick = () => { window.saved = { name: $('name').value, agree: $('agree').checked }; $('code').textContent = $('agree').checked && $('name').value ? 'Saved. Code: ' + window.secret : 'Fill in the name and tick the box first' }
</script>`
writeFileSync(join(work, 'target.html'), page)
writeFileSync(
  join(work, 'target.cjs'),
  `const { app, BrowserWindow } = require('electron')
app.setPath('userData', ${JSON.stringify(join(work, 'target-data'))})
app.whenReady().then(() => new BrowserWindow({ width: 940, height: 460, x: 160, y: 140, useContentSize: true, autoHideMenuBar: true, alwaysOnTop: true }).loadFile(${JSON.stringify(join(work, 'target.html'))}))`
)
const target = await _electron.launch({ args: [join(work, 'target.cjs')], env, timeout: 20000 })
const pc = new WindowsDesktop(work, process.pid)
let app = null

try {
  const p = await target.firstWindow()
  await p.waitForSelector('#box')
  const targetPid = await target.evaluate(() => process.pid)
  for (const n of [3, 2, 1]) {
    await p.evaluate((n) => (document.getElementById('say').textContent = `Hands off the mouse. Starting in ${n}`), n)
    await sleep(1000)
  }
  await p.evaluate(() => (document.getElementById('say').textContent = 'Testing. Move the mouse to stop.'))

  const w = (await pc.windows()).find((x) => x.title === TITLE)
  report(!!w, 'finds the window in the list')
  await pc.switchTo(w.id)
  report((await pc.window(w.id)).front, 'brings it to the front')

  // Where the page is on the real screen, in real pixels.
  const { x: ox, y: oy, k } = await target.evaluate(({ BrowserWindow, screen }) => {
    const b = BrowserWindow.getAllWindows()[0]
    const r = screen.dipToScreenRect(b, b.getContentBounds())
    return { x: r.x, y: r.y, k: screen.getDisplayMatching(b.getBounds()).scaleFactor }
  })
  const at = (x, y) => [Math.round(ox + x * k), Math.round(oy + y * k)]
  const mid = async (id) => p.evaluate((id) => { const r = document.getElementById(id).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] }, id)
  const log = () => p.evaluate(() => window.log.splice(0))
  let last = null
  const handsOff = async () => {
    const c = await target.evaluate(({ screen }) => screen.dipToScreenPoint(screen.getCursorScreenPoint()))
    if (last && Math.hypot(c.x - last[0], c.y - last[1]) > 4) throw new Error('You moved the mouse, so the test stopped.')
  }
  const click = async (id, button = 'left', times = 1) => {
    await handsOff()
    const [x, y] = await mid(id)
    last = at(x, y)
    await pc.click(...last, w.id, button, times)
    await sleep(120)
    return [x, y]
  }
  const near = (e, [x, y]) => e && Math.abs(e[1] - x) <= 1 && Math.abs(e[2] - y) <= 1

  const area = { x: at(0, 0)[0], y: at(0, 0)[1], width: Math.round(940 * k), height: Math.round(460 * k) }
  const shot = await pc.capture(area, { width: 940, height: 460 })
  const colour = await target.evaluate(({ nativeImage }, b64) => {
    const i = nativeImage.createFromBuffer(Buffer.from(b64, 'base64'))
    const px = i.getBitmap()
    const o = (50 * i.getSize().width + 850) * 4
    return [px[o + 2], px[o + 1], px[o]]
  }, shot.jpeg.toString('base64'))
  report(Math.abs(colour[0]) < 12 && Math.abs(colour[1] - 160) < 12 && Math.abs(colour[2] - 80) < 12, 'the picture shows the right thing in the right place', String(colour))

  let m = await click('agree')
  let l = await log()
  report(near(l[0], m) && l[0][3] === 'agree' && (await p.isChecked('#agree')), 'click lands on the exact pixel', JSON.stringify([l, m]))
  m = await click('patch', 'right')
  l = await log()
  report(l[0]?.[0] === 'contextmenu' && near(l[0], m), 'right click', JSON.stringify(l))
  await click('patch', 'left', 2)
  report((await log()).some((e) => e[0] === 'dblclick'), 'double click')

  await click('name')
  const words = 'Hello, World! {[~^%+]} C:\\temp "ok" äß€ 你好 😀'
  const front = await pc.type(words, null)
  await sleep(150)
  report((await p.inputValue('#name')) === words, 'types every character as it is', await p.inputValue('#name'))
  report(front === w.id, 'knows which window got the text')
  for (const keys of [['ctrl', 'a'], ['delete']]) await pc.keyDown(keys).finally(() => pc.keyUp(keys))
  await sleep(100)
  report((await p.inputValue('#name')) === '', 'key combinations')
  await pc.type('abc', null)
  for (const keys of [['shift', 'left'], ['x']]) await pc.keyDown(keys).finally(() => pc.keyUp(keys))
  await sleep(100)
  report((await p.inputValue('#name')) === 'abx', 'shift with an arrow key selects', await p.inputValue('#name'))
  await log()
  await pc.keyDown(['w'])
  await sleep(300)
  await pc.keyUp(['w'])
  await sleep(80)
  l = await log()
  report(l[0]?.[0] === 'down' && l[0][1] === 'KeyW' && l.at(-1)[0] === 'up', 'holds a key down, with the code games read', JSON.stringify(l))

  await handsOff()
  last = at(170, 280)
  await pc.scroll(...last, w.id, 0, -3)
  await sleep(300)
  report((await p.evaluate(() => document.getElementById('list').scrollTop)) > 100, 'scrolls')
  await handsOff()
  last = at(730, 275)
  await pc.drag(...at(435, 235), ...last, w.id)
  await sleep(150)
  const box = await mid('box')
  report(Math.hypot(box[0] - 730, box[1] - 275) < 4, 'drags', String(box))

  // The rules that keep an agent out of AgentLoca, with this window as "ours".
  const guarded = new WindowsDesktop(work, targetPid)
  await log()
  const refused = async (fn) => fn().then(() => 'it went through', (e) => (/own window/.test(e.message) ? '' : e.message))
  const c = await refused(() => guarded.click(...at(850, 50), null, 'left', 1))
  report(!c, 'will not click in its own app', c)
  const t = await refused(() => guarded.type('no', null))
  report(!t, 'will not type in its own app', t)
  const kd = await refused(() => guarded.keyDown(['enter']))
  report(!kd, 'will not press keys in its own app', kd)
  report((await log()).length === 0, 'and nothing got through')
  report(!(await guarded.windows()).some((x) => x.id === w.id), 'its own window is not listed')
  guarded.dispose()

  // ─── Real agents ─────────────────────────────────────────────────────────

  if (process.argv.includes('--ai')) {
    await p.evaluate(() => (document.getElementById('say').textContent = 'Agents are using this window'))
    const folder = join(work, 'project')
    mkdirSync(folder, { recursive: true })
    app = await _electron.launch({ args: ['.'], env: { ...env, AGENTLOCA_USER_DATA: join(work, `data-${Date.now()}`) }, timeout: 20000 })
    const ui = await app.firstWindow()
    await ui.waitForSelector('nav[aria-label=Agents]')
    await ui.waitForFunction(async () => (await window.loca.boot()).providers.filter((x) => x.auth === 'in').length >= 2, null, { timeout: 30000 })
    for (const provider of ['claude', 'codex']) {
      const secret = String(Math.floor(100000 + Math.random() * 900000))
      await p.evaluate((s) => { window.secret = s; window.saved = null; document.getElementById('name').value = ''; document.getElementById('agree').checked = false; document.getElementById('code').textContent = '' }, secret)
      const id = await ui.evaluate(async ([provider, cwd]) => (await window.loca.createAgent({ name: provider === 'claude' ? 'Vera' : 'Milo', provider, cwd, model: null, effort: 'low', autonomy: 'ask', control: true })).id, [provider, folder])
      await ui.evaluate(([id, title]) => window.loca.send(id, `Use only your screen tools. Go to the window called "${title}" and look at nothing else. Put "blue whale" in the Name field, tick "I agree", and click Save. The window then shows a code. Reply with just that code.`, []), [id, TITLE])
      const started = Date.now()
      let asked = 0
      let a
      let hidden = null
      for (;;) {
        a = await ui.evaluate(async (id) => (await window.loca.boot()).agents.find((x) => x.id === id), id)
        for (const r of a.approvals) {
          // Yes to the mouse and keyboard, no to anything else.
          if (r.kind === 'control') asked++
          await ui.evaluate(([id, r, d]) => window.loca.answer(id, r, { decision: d }), [id, r.id, r.kind === 'control' ? 'allow' : 'deny'])
        }
        const bar = hidden === null && (await app.evaluate(({ BrowserWindow, screen }) => { const b = BrowserWindow.getAllWindows().find((x) => x.getTitle() === 'AgentLoca control' && x.isVisible()); return b ? screen.dipToScreenRect(null, b.getBounds()) : null }))
        if (bar) {
          const s = await pc.capture(bar, { width: bar.width, height: bar.height })
          hidden = await app.evaluate(({ nativeImage }, b64) => { const px = nativeImage.createFromBuffer(Buffer.from(b64, 'base64')).getBitmap(); for (let i = 0; i < px.length; i += 4) if (px[i] < 65 && px[i + 1] < 70 && px[i + 2] > 205) return false; return true }, s.jpeg.toString('base64'))
        }
        if (a.status === 'idle' || a.status === 'error' || Date.now() - started > 150000) break
        await sleep(300)
      }
      const items = await ui.evaluate((id) => window.loca.transcript(id), id)
      const said = items.findLast((i) => i.kind === 'text')?.text ?? items.findLast((i) => i.kind === 'notice')?.text ?? '(nothing)'
      const saved = await p.evaluate(() => window.saved)
      const shots = items.filter((i) => i.kind === 'tool' && i.image).length
      const who = provider === 'claude' ? 'Claude' : 'Codex'
      report(saved?.name === 'blue whale' && saved.agree, `${who} filled in the form (${Math.round((Date.now() - started) / 1000)} s, ${items.filter((i) => i.kind === 'tool').length} steps)`, JSON.stringify(saved))
      report(said.includes(secret), `${who} read the code off the screen`, said.slice(0, 200))
      report(asked === 1, `${who} asked for the mouse once`, `asked ${asked} times`)
      report(shots > 0, `${who}'s pictures are in the chat`)
      report(hidden === true, 'the banner was up, and not in the picture', String(hidden))
      report((await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)) === 1, 'the banner is gone when the turn ends')
      if (a.status === 'working') await ui.evaluate((id) => window.loca.stop(id), id)
    }
  }
} catch (err) {
  bad++
  console.log(`FAIL ${err.message}`)
} finally {
  pc.dispose()
  await app?.close().catch(() => {})
  await target.close().catch(() => {})
}
console.log(bad ? `${bad} failed` : 'all good')
process.exit(bad ? 1 : 0)
