/**
 * Drives the built app end to end. Run `npm run build` first.
 *   node scripts/e2e.mjs <empty work folder> [screenshot folder]
 * Uses your real Claude and Codex logins with their cheapest models: a few
 * tiny turns, plus a two-agent team. App data goes to a throwaway folder, never your real one.
 */
import { _electron } from 'playwright-core'
import electronPath from 'electron'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const work = resolve(process.argv[2])
const shots = process.argv[3] && resolve(process.argv[3])
const dirs = { data: join(work, 'data'), claude: join(work, 'claude'), codex: join(work, 'codex') }
for (const d of [...Object.values(dirs), ...(shots ? [shots] : [])]) mkdirSync(d, { recursive: true })

const env = { ...process.env, AGENTLOCA_USER_DATA: dirs.data }
delete env.ELECTRON_RUN_AS_NODE
let failed = 0
const check = (name, ok, extra = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? `  (${extra})` : ''}`)
}
const launch = async () => {
  const app = await _electron.launch({ executablePath: electronPath, args: [resolve(import.meta.dirname, '..')], env })
  const page = await app.firstWindow()
  page.on('pageerror', (e) => check('no page errors', false, e.message))
  await page.waitForSelector('nav[aria-label=Agents]', { timeout: 15000 })
  return { app, page }
}
const until = async (what, fn, ms = 45000) => {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 150))
  }
}
const boot = (page) => page.evaluate(() => window.loca.boot())
const agent = async (page, id) => (await boot(page)).agents.find((a) => a.id === id)
const items = (page, id) => page.evaluate((x) => window.loca.transcript(x), id)
const send = (page, id, text) => page.evaluate(([a, b]) => window.loca.send(a, b, []), [id, text])
const shot = async (page, name) => shots && (await page.screenshot({ path: join(shots, `${name}.png`) }))
const lastText = (list) => list.findLast((i) => i.kind === 'text')?.text ?? ''
const idle = (page, id) => until('idle', async () => { const a = await agent(page, id); return a.status === 'idle' || a.status === 'error' ? a : null })

let { app, page } = await launch()
try {
  await shot(page, '1-welcome')
  const b = await until('providers', async () => { const x = await boot(page); return x.providers.every((p) => p.auth !== 'checking') ? x : null }, 20000)
  for (const p of b.providers) console.log(`     ${p.id}: installed=${p.installed} auth=${p.auth} plan=${p.plan} models=${p.models.length} usage=${p.usage.map((u) => `${u.label} ${Math.round(u.usedPct)}%`)}`)

  const make = (name, provider, model, effort, autonomy) =>
    page.evaluate((x) => window.loca.createAgent(x), { name, provider, cwd: dirs[provider], model, effort, autonomy })
  const codexModel = b.providers.find((p) => p.id === 'codex').models.find((m) => /luna/i.test(m.id))?.id ?? null
  const c = await make('Chispa', 'claude', 'haiku', 'low', 'ask')
  const x = await make('Rayo', 'codex', codexModel, 'low', 'ask')

  // Both at once, each stopping to ask, each approved from the UI contract.
  await Promise.all([
    send(page, c.id, 'Use the Write tool to create note.txt containing exactly: loca. Then reply with the single word done.'),
    send(page, x.id, 'Create a file note.txt containing exactly: loca. Then reply with the single word done.')
  ])
  const approve = async (id) => {
    const a = await until('an approval', async () => { const v = await agent(page, id); return v.approvals.length ? v : null })
    check(`${a.name} asked first`, a.status === 'needs-you', a.approvals[0].title)
    check(`${a.name} has not touched the file yet`, !existsSync(join(a.cwd, 'note.txt')))
    return a
  }
  const [ca, xa] = await Promise.all([approve(c.id), approve(x.id)])
  await page.keyboard.press('Control+g')
  await page.waitForTimeout(600)
  await shot(page, '2-wall-approvals')
  const drain = async (id) => {
    for (;;) {
      const a = await until('idle or approval', async () => { const v = await agent(page, id); return v.approvals.length || v.status !== 'working' ? v : null })
      if (!a.approvals.length) return a
      await page.evaluate(([i, r]) => window.loca.answer(i, r, { decision: 'allow' }), [id, a.approvals[0].id])
    }
  }
  await Promise.all([drain(ca.id), drain(xa.id)])
  for (const a of [c, x]) {
    const f = join(dirs[a.provider], 'note.txt')
    check(`${a.name} wrote the file after approval`, existsSync(f) && readFileSync(f, 'utf8').trim() === 'loca')
    check(`${a.name} answered`, /done/i.test(lastText(await items(page, a.id))))
  }

  // Stop mid-answer, then keep going in the same conversation.
  await Promise.all([c, x].map((a) => send(page, a.id, 'Write a 900 word story about a crab. Plain text, no tools.')))
  await Promise.all([c, x].map((a) => until('streaming', async () => (await items(page, a.id)).some((i) => i.kind === 'text' && i.streaming && i.text.length > 40))))
  await shot(page, '3-wall-streaming')
  await Promise.all([c, x].map((a) => page.evaluate((i) => window.loca.stop(i), a.id)))
  for (const a of [c, x]) {
    await idle(page, a.id)
    const t = (await items(page, a.id)).findLast((i) => i.kind === 'turn')
    check(`${a.name} stopped on request`, t?.outcome === 'stopped', t?.outcome)
  }

  // A Claude lead brings in a Codex sub-agent, hears back, and follows up.
  mkdirSync(join(work, 'team'), { recursive: true })
  const lead = await page.evaluate((x) => window.loca.createAgent(x), { name: 'Jefa', provider: 'claude', cwd: join(work, 'team'), model: 'haiku', effort: 'low', autonomy: 'full' })
  await send(page, lead.id,
    `Bring in one sub-agent named Socio on codex${codexModel ? ` with model ${codexModel}` : ''} and low thinking. Its task: create secret.txt containing one random four digit number and report the number. ` +
    'When its report arrives, send Socio a message asking it to double that number and answer with only the result. When that answer arrives, tell me: RESULT <number> <doubled>.')
  const final = await until('the lead to sum up', async () => {
    const l = await items(page, lead.id)
    return (await agent(page, lead.id)).status !== 'working' && l.findLast((i) => i.kind === 'text' && /RESULT\W+\d{4}\W+\d+/.test(i.text))
  }, 150000)
  const team = (await boot(page)).agents.filter((a) => a.parentId === lead.id)
  const secret = Number(readFileSync(join(work, 'team', 'secret.txt'), 'utf8').trim())
  const [, n, doubled] = final.text.match(/RESULT\W+(\d{4})\W+(\d+)/).map(Number)
  check('the lead has one Codex sub-agent', team.length === 1 && team[0].provider === 'codex' && team[0].name === 'Socio')
  check('the sub-agent did the work and the lead heard back', n === secret && doubled === secret * 2, `${final.text.slice(0, 60)} / file says ${secret}`)
  const heard = (l, from) => l.filter((i) => i.kind === 'user' && i.from?.name === from).length
  check('messages went both ways', heard(await items(page, team[0].id), 'Jefa') === 2 && heard(await items(page, lead.id), 'Socio') === 2,
    `sub heard ${heard(await items(page, team[0].id), 'Jefa')}, lead heard ${heard(await items(page, lead.id), 'Socio')}`)
  await page.evaluate(() => window.loca.updateSettings({ view: 'wall' }))
  await page.waitForTimeout(600)
  await shot(page, '5-team')

  // Quit, reopen: history is there and the CLI resumes the same conversation.
  const before = (await items(page, c.id)).length
  await app.close()
  ;({ app, page } = await launch())
  check('chat history survived a restart', (await items(page, c.id)).length >= before)
  await Promise.all([c, x].map((a) => send(page, a.id, 'What was the name of the file you created earlier? Reply with only the file name.')))
  for (const a of [c, x]) {
    await idle(page, a.id)
    check(`${a.name} remembers after a restart`, /note\.txt/.test(lastText(await items(page, a.id))), lastText(await items(page, a.id)).slice(0, 80))
  }
  await page.evaluate((i) => window.loca.updateSettings({ view: 'focus' }), c.id)
  await page.waitForTimeout(500)
  await shot(page, '4-chat')
} catch (e) {
  check('run finished', false, e.message)
  await shot(page, 'error').catch(() => {})
} finally {
  await app.close().catch(() => {})
}
console.log(failed ? `${failed} failed` : 'all good')
process.exit(failed ? 1 : 0)
