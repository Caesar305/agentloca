// Can a real mouse reach every control?
//   node scripts/clicks.mjs <empty folder> [AgentLoca.exe]   (default: the last build)
//
// Areas marked as window drag handles swallow clicks, whatever is drawn on top
// of them, and Playwright's own clicks skip that step. So this asks Windows
// what it would do with a click on each control (WM_NCHITTEST). The mouse is
// never moved, and no agent is started.
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { _electron } from 'playwright-core'

const work = resolve(process.argv[2] ?? '')
if (!process.argv[2]) throw new Error('usage: node scripts/clicks.mjs <empty folder>')
mkdirSync(work, { recursive: true })
const probe = join(work, 'hit.ps1')
writeFileSync(
  probe,
  `param([long]$Hwnd, [string]$Points)
Add-Type -Namespace W -Name U -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern System.IntPtr SetThreadDpiAwarenessContext(System.IntPtr c);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool ClientToScreen(System.IntPtr h, int[] p);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern System.IntPtr SendMessage(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l);
'@
[void][W.U]::SetThreadDpiAwarenessContext([IntPtr]-4)
($Points -split ';' | ForEach-Object {
  $p = [int[]]($_ -split ',')
  [void][W.U]::ClientToScreen([IntPtr]$Hwnd, $p)
  [W.U]::SendMessage([IntPtr]$Hwnd, 0x84, [IntPtr]0, [IntPtr](($p[1] -shl 16) -bor ($p[0] -band 0xffff))).ToInt64()
}) -join ','`
)

const env = { ...process.env, AGENTLOCA_USER_DATA: join(work, 'data') }
delete env.ELECTRON_RUN_AS_NODE
const app = await _electron.launch({ ...(process.argv[3] ? { executablePath: process.argv[3] } : { args: ['.'] }), env, timeout: 20000 })
const page = await app.firstWindow()
await page.waitForSelector('nav[aria-label=Agents]')
const hwnd = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getNativeWindowHandle().readBigInt64LE().toString())

let bad = 0
async function check(where) {
  await page.waitForTimeout(400) // drag areas reach Windows a frame or two late
  const spots = await page.evaluate(() => {
    const root = [...document.querySelectorAll('dialog[open]')].at(-1) ?? document
    return [...root.querySelectorAll('button, input, textarea, select, a[href], [role=menuitem], [role=option]')].flatMap((el) => {
      const r = el.getBoundingClientRect()
      const x = r.x + r.width / 2
      const y = r.y + r.height / 2
      const top = document.elementFromPoint(x, y)
      if (!r.width || !top || !(el.contains(top) || top.contains(el))) return []
      const k = devicePixelRatio
      return [{ name: (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 40), at: `${Math.round(x * k)},${Math.round(y * k)}` }]
    })
  })
  const out = execFileSync('pwsh', ['-NoProfile', '-File', probe, '-Hwnd', hwnd, '-Points', spots.map((s) => s.at).join(';')], { encoding: 'utf8' })
  const hits = out.trim().split(',').map(Number)
  const lost = spots.filter((_, i) => hits[i] !== 1).map((s) => s.name)
  if (!spots.length || hits.length !== spots.length) throw new Error(`${where}: no usable answer (${out})`)
  if (lost.length) bad++
  console.log(`${lost.length ? 'FAIL' : 'ok  '} ${where}: ${spots.length - lost.length} of ${spots.length} clickable${lost.length ? `. Dead: ${lost.join(' | ')}` : ''}`)
}

await check('welcome')
await page.keyboard.press('Control+n')
await page.waitForSelector('dialog[open]')
await check('new agent, first run')
await page.keyboard.press('Escape')
await page.getByRole('button', { name: 'Settings', exact: true }).click()
await page.waitForSelector('dialog[open]')
await check('settings, first run')
await page.keyboard.press('Escape')

// The same with a lead and a sub-agent on screen, in the smallest window.
await page.evaluate(async (cwd) => {
  const a = { provider: 'claude', cwd, model: null, effort: null, autonomy: 'ask' }
  const lead = await window.loca.createAgent({ ...a, name: 'Ana' })
  await window.loca.createAgent({ ...a, name: 'Beto', provider: 'codex', parentId: lead.id })
}, work)
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 600))
await page.getByRole('navigation').getByText('Ana', { exact: true }).click()
await check('chat')
await page.locator('header [aria-haspopup=menu]').first().click()
await check('agent menu')
await page.keyboard.press('Escape')
await page.keyboard.press('Control+n')
await page.waitForSelector('dialog[open]')
await check('new agent, small window')
await page.keyboard.press('Escape')
await page.keyboard.press('Control+g')
await check('wall')
await app.close()
console.log(bad ? `${bad} screens have dead controls` : 'all good')
process.exit(bad ? 1 : 0)
