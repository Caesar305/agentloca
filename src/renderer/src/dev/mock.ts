/**
 * An in-memory window.loca so the UI runs in a plain browser with no Electron,
 * no CLIs and no tokens. Dev only: main.tsx imports it behind import.meta.env.DEV.
 */
import type {
  AgentView,
  AppEvent,
  ImageRef,
  Item,
  LocaApi,
  ModelOption,
  NewAgent,
  ProviderState,
  Settings
} from '@shared/types'
import { DEFAULT_SETTINGS } from '@shared/types'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const now = Date.now()
const uid = (): string => crypto.randomUUID()
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

const ALL = ['low', 'medium', 'high', 'xhigh', 'max']
const m = (id: string, label: string, hint?: string, more: Partial<ModelOption> = {}): ModelOption => ({
  id,
  label,
  hint,
  efforts: ALL,
  ...more
})

const providers: ProviderState[] = [
  {
    id: 'claude',
    installed: true,
    binary: 'C:\\Users\\you\\.local\\bin\\claude.exe',
    version: '2.1.357',
    auth: 'in',
    plan: 'Claude Max',
    models: [
      m('opus', 'Opus 5.6', 'For complex work and everyday tasks', { isDefault: true }),
      m('fable', 'Fable 5.2', 'For your toughest challenges'),
      m('sonnet', 'Sonnet 5.6', 'Most efficient for simpler tasks'),
      m('haiku', 'Haiku 5.5', 'Fastest for quick answers'),
      m('claude-opus-5-5', 'Opus 5.5', undefined, { older: true }),
      m('claude-sonnet-5-5', 'Sonnet 5.5', undefined, { older: true })
    ],
    usage: [
      { label: '5h', usedPct: 22, resetsAt: now + 2 * HOUR },
      { label: 'Week', usedPct: 39, resetsAt: now + 4 * DAY }
    ],
    usageAt: now - 2 * MIN,
    error: null
  },
  {
    id: 'codex',
    installed: true,
    binary: 'C:\\Users\\you\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe',
    version: '0.177.4',
    auth: 'in',
    plan: 'ChatGPT Pro',
    models: [
      m('gpt-6.3-astra', 'GPT-6.3 Astra', 'Most capable', { isDefault: true, defaultEffort: 'medium' }),
      m('gpt-6.2-sol', 'GPT-6.2 Sol', 'Fast go-to', { defaultEffort: 'low' }),
      m('gpt-6-luna', 'GPT-6 Luna', 'Fast and light')
    ],
    usage: [{ label: 'Week', usedPct: 86, resetsAt: now + 1.5 * DAY }],
    usageAt: now - 9 * MIN,
    error: null
  },
  {
    id: 'google',
    installed: true,
    binary: 'C:\\Users\\you\\AppData\\Local\\agy\\bin\\agy.exe',
    version: '1.5.9',
    auth: 'in',
    plan: null,
    models: [
      m('gemini-4-neon', 'Gemini 4 Neon', 'Complex engineering work', {
        isDefault: true,
        efforts: ['low', 'medium', 'high', 'xhigh']
      }),
      m('gemini-4-carbon', 'Gemini 4 Carbon', undefined, { efforts: ['low', 'medium', 'high'] })
    ],
    usage: [],
    usageAt: null,
    error: null
  }
]

const base = (p: Partial<AgentView> & Pick<AgentView, 'id' | 'name' | 'provider'>): AgentView => ({
  cwd: 'C:\\Users\\you\\code\\storefront',
  model: null,
  effort: null,
  autonomy: 'ask',
  control: false,
  createdAt: now - 3 * DAY,
  lastActiveAt: now - HOUR,
  sessionId: null,
  parentId: null,
  status: 'idle',
  unread: false,
  approvals: [],
  queue: [],
  activity: null,
  turnStartedAt: null,
  contextPct: null,
  preview: '',
  ...p
})

const agents = new Map<string, AgentView>()
const items = new Map<string, Item[]>()

const add = (a: AgentView, list: Item[]): void => {
  agents.set(a.id, a)
  items.set(a.id, list)
}

let clock = now - 50 * MIN
const at = (): number => (clock += 20_000)

const DIFF = `--- a/src/checkout/total.ts
+++ b/src/checkout/total.ts
@@ -12,9 +12,12 @@ export function cartTotal(cart: Cart): Money {
   const subtotal = cart.lines.reduce((sum, l) => sum + l.price * l.qty, 0)
-  const tax = Math.round(subtotal * cart.taxRate)
-  return subtotal + tax - cart.discount
+  // Discounts come off before tax, or the receipt and the ledger disagree.
+  const taxable = Math.max(0, subtotal - cart.discount)
+  const tax = Math.round(taxable * cart.taxRate)
+  return taxable + tax
 }
`

const RAYO_BRIEF =
  'Checkout taxed the full subtotal and took the coupon off afterwards. Check whether `src/refunds` does the same. If it does, fix it, add tests, and report back.'
const LUZ_BRIEF = 'Coupons now come off before tax. Update `docs/pricing.md` to match, with one worked example.'
const RAYO_REPORT = `Refunds had the same bug. Fixed.

**What changed**

- \`refundAmount\` now takes the coupon share off before tax
- It never returns more than the customer paid
- Partial refunds round once, at the end

**Tests**

- 2 added, 6 passing

**Worth knowing**

- 14 refunds since October were 1 to 4 cents short
- I listed them in \`refunds-short.csv\` and changed nothing in the database`

add(
  base({
    id: 'a-nova',
    name: 'Nova',
    provider: 'claude',
    model: 'opus',
    effort: 'high',
    autonomy: 'edits',
    contextPct: 34,
    lastActiveAt: now - 1 * MIN,
    preview: 'Rayo found the same bug in refunds and fixed it.'
  }),
  [
    { id: uid(), ts: at(), kind: 'user', text: 'The order total is off by a few cents when a coupon is applied. Find it and fix it.' },
    { id: uid(), ts: at(), kind: 'thinking', text: 'Coupons change the taxable base. I should look at how the total is computed and compare it with the invoice code before touching anything.' },
    { id: uid(), ts: at(), kind: 'text', text: "I'll start with how the total is calculated." },
    { id: uid(), ts: at(), kind: 'tool', tool: 'search', title: 'Search for "discount"', input: 'discount', output: 'src/checkout/total.ts:14\nsrc/checkout/invoice.ts:41\ntest/total.test.ts:22', status: 'ok', durationMs: 240 },
    { id: uid(), ts: at(), kind: 'tool', tool: 'read', title: 'Read src/checkout/total.ts', input: 'src/checkout/total.ts', status: 'ok', durationMs: 30 },
    { id: uid(), ts: at(), kind: 'tool', tool: 'read', title: 'Read src/checkout/invoice.ts', input: 'src/checkout/invoice.ts', status: 'ok', durationMs: 28 },
    { id: uid(), ts: at(), kind: 'tool', tool: 'edit', title: 'Edit src/checkout/total.ts', input: 'src/checkout/total.ts', diff: DIFF, status: 'ok', durationMs: 90 },
    { id: uid(), ts: at(), kind: 'tool', tool: 'command', title: 'Run npm test -- total', input: 'npm test -- total', output: '> storefront@2.4.1 test\n> vitest run total\n\n ✓ test/total.test.ts (9 tests) 41ms\n\n Test Files  1 passed (1)\n      Tests  9 passed (9)\n   Duration  1.12s', status: 'ok', durationMs: 2310 },
    {
      id: uid(),
      ts: at(),
      kind: 'text',
      text: `Fixed. \`cartTotal\` taxed the full subtotal and took the coupon off afterwards, while the invoice did it the other way round.

| Cart | Before | After | Invoice |
|---|---:|---:|---:|
| $40.00, no coupon | $42.80 | $42.80 | $42.80 |
| $40.00, $5 off | $37.80 | $37.45 | $37.45 |
| $3.00, $5 off | -$1.79 | $0.00 | $0.00 |

The core of the change:

\`\`\`ts
const taxable = Math.max(0, subtotal - cart.discount)
const tax = Math.round(taxable * cart.taxRate)
return taxable + tax
\`\`\`

A coupon larger than the cart now gives **$0.00** instead of a negative total. All 9 tests in \`test/total.test.ts\` pass, including two I added for those cases.`
    },
    { id: uid(), ts: at(), kind: 'turn', outcome: 'done', durationMs: 74_000 },
    { id: uid(), ts: at(), kind: 'user', text: 'Nice. Get someone to check refunds for the same bug, and someone else to update the pricing docs.' },
    { id: uid(), ts: at(), kind: 'text', text: "I'll split this up: Rayo on the refund code, Luz on the docs." },
    { id: uid(), ts: at(), kind: 'tool', tool: 'agent', title: 'Bring in Rayo', input: RAYO_BRIEF, status: 'ok', durationMs: 900 },
    { id: uid(), ts: at(), kind: 'tool', tool: 'agent', title: 'Bring in Luz', input: LUZ_BRIEF, status: 'ok', durationMs: 850 },
    { id: uid(), ts: at(), kind: 'user', text: RAYO_REPORT, from: { agentId: 'a-rayo', name: 'Rayo' } },
    {
      id: uid(),
      ts: at(),
      kind: 'text',
      text: 'Rayo found the same bug in refunds and fixed it, with two new tests. Luz is still rewriting the pricing page. One thing for you to decide: 14 past refunds were a few cents short, and I have not touched those.'
    },
    { id: uid(), ts: at(), kind: 'turn', outcome: 'done', durationMs: 21_000 }
  ]
)

const NOVA = { agentId: 'a-nova', name: 'Nova' }
add(
  base({
    id: 'a-rayo',
    name: 'Rayo',
    provider: 'codex',
    model: 'gpt-6.2-sol',
    autonomy: 'edits',
    parentId: 'a-nova',
    contextPct: 9,
    lastActiveAt: now - 2 * MIN,
    preview: 'Refunds had the same bug. Fixed.'
  }),
  [
    { id: uid(), ts: at(), kind: 'user', text: RAYO_BRIEF, from: NOVA },
    { id: uid(), ts: at(), kind: 'tool', tool: 'read', title: 'Read src/refunds/amount.ts', input: 'src/refunds/amount.ts', status: 'ok', durationMs: 40 },
    { id: uid(), ts: at(), kind: 'tool', tool: 'edit', title: 'Edit src/refunds/amount.ts', input: 'src/refunds/amount.ts', status: 'ok', durationMs: 70 },
    { id: uid(), ts: at(), kind: 'tool', tool: 'command', title: 'Run npm test -- refunds', input: 'npm test -- refunds', output: 'Tests  6 passed (6)', status: 'ok', durationMs: 1900 },
    { id: uid(), ts: at(), kind: 'text', text: RAYO_REPORT },
    { id: uid(), ts: at(), kind: 'turn', outcome: 'done', durationMs: 48_000 }
  ]
)
add(
  base({
    id: 'a-luz',
    name: 'Luz',
    provider: 'google',
    model: 'gemini-4-neon',
    effort: 'medium',
    autonomy: 'edits',
    parentId: 'a-nova',
    status: 'working',
    activity: 'Editing docs/pricing.md',
    turnStartedAt: now - 70_000,
    lastActiveAt: now - 1 * MIN,
    preview: 'Rewriting the coupon section',
    queue: [{ id: uid(), text: 'Rayo changed refunds too, so cover those on the same page.', images: [], from: NOVA }]
  }),
  [
    { id: uid(), ts: at(), kind: 'user', text: LUZ_BRIEF, from: NOVA },
    { id: uid(), ts: at(), kind: 'text', text: 'The page still describes the old order of discount and tax. Rewriting the coupon section now.' },
    { id: uid(), ts: now - 8_000, kind: 'tool', tool: 'edit', title: 'Edit docs/pricing.md', input: 'docs/pricing.md', status: 'running' }
  ]
)

const streamId = uid()
add(
  base({
    id: 'a-rook',
    name: 'Rook',
    provider: 'codex',
    model: 'gpt-6.3-astra',
    effort: 'medium',
    autonomy: 'full',
    status: 'working',
    activity: 'Running npm run build',
    turnStartedAt: now - 95_000,
    contextPct: 61,
    lastActiveAt: now - 2 * MIN,
    preview: 'The bundle is 1.9 MB because the chart library is imported',
    queue: [{ id: uid(), text: 'When that is done, check the mobile layout too', images: [] }]
  }),
  [
    { id: uid(), ts: at(), kind: 'user', text: 'Get the main bundle under 500 KB.' },
    { id: uid(), ts: at(), kind: 'tool', tool: 'command', title: 'Run npx vite-bundle-visualizer', input: 'npx vite-bundle-visualizer --template raw-data', output: 'charts      1,204 KB\nreact-dom     132 KB\ndate-fns       78 KB', status: 'ok', durationMs: 8400 },
    { id: uid(), ts: at(), kind: 'tool', tool: 'command', title: 'Run npm outdated', input: 'npm outdated', output: 'npm error code E404', status: 'error', durationMs: 900 },
    { id: streamId, ts: at(), kind: 'text', text: 'The bundle is 1.9 MB because the chart library is imported on every page.', streaming: true },
    { id: uid(), ts: now - 12_000, kind: 'tool', tool: 'command', title: 'Run npm run build', input: 'npm run build', output: 'vite v8.4.5 building for production...\ntransforming...', status: 'running' }
  ]
)

add(
  base({
    id: 'a-juno',
    name: 'Juno',
    provider: 'claude',
    model: 'sonnet',
    status: 'needs-you',
    unread: true,
    turnStartedAt: now - 40_000,
    contextPct: 12,
    lastActiveAt: now - 3 * MIN,
    preview: 'Wants to run a command',
    cwd: 'C:\\Users\\you\\code\\api',
    approvals: [
      {
        id: 'ap-1',
        agentId: 'a-juno',
        ts: now - 30_000,
        kind: 'command',
        title: 'Run a command',
        body: 'docker compose down --volumes && docker compose up -d --build',
        reason: 'Rebuild the database container with the new schema',
        canRemember: true
      }
    ]
  }),
  [
    { id: uid(), ts: at(), kind: 'user', text: 'Reset the dev database and load the new schema.' },
    { id: uid(), ts: at(), kind: 'text', text: 'The compose file keeps Postgres data in a named volume, so I need to drop the volume and rebuild.' }
  ]
)

add(
  base({
    id: 'a-pixel',
    name: 'Pixel',
    provider: 'claude',
    model: 'fable',
    status: 'needs-you',
    turnStartedAt: now - 60_000,
    contextPct: 8,
    lastActiveAt: now - 5 * MIN,
    preview: 'Has a question for you',
    cwd: 'C:\\Users\\you\\code\\landing',
    approvals: [
      {
        id: 'ap-2',
        agentId: 'a-pixel',
        ts: now - 20_000,
        kind: 'question',
        title: 'Two questions before I start',
        body: '',
        canRemember: false,
        questions: [
          {
            id: 'q1',
            header: 'Layout',
            question: 'Which hero layout should I build?',
            multi: false,
            allowOther: true,
            options: [
              { label: 'Full-bleed photo', description: 'One image, headline over it' },
              { label: 'Split', description: 'Copy on the left, product on the right' }
            ]
          },
          {
            id: 'q2',
            header: 'Sections',
            question: 'Which sections go below it?',
            multi: true,
            allowOther: false,
            options: [{ label: 'Pricing' }, { label: 'Reviews' }, { label: 'FAQ' }]
          }
        ]
      }
    ]
  }),
  [{ id: uid(), ts: at(), kind: 'user', text: 'Redesign the landing page hero.' }]
)

add(
  base({
    id: 'a-ziggy',
    name: 'Ziggy',
    provider: 'google',
    model: 'gemini-4-neon',
    effort: 'high',
    status: 'error',
    unread: true,
    lastActiveAt: now - 12 * MIN,
    preview: 'Signed out of Google',
    cwd: 'C:\\Users\\you\\code\\docs'
  }),
  [
    { id: uid(), ts: at(), kind: 'user', text: 'Summarise the API docs into a one-page quick start.' },
    { id: uid(), ts: at(), kind: 'notice', level: 'warn', text: 'Skipped a command that needed permission: npm run docs' },
    { id: uid(), ts: at(), kind: 'notice', level: 'error', text: 'Gemini is signed out. Connect it again in Settings, then resend.' },
    { id: uid(), ts: at(), kind: 'turn', outcome: 'error', durationMs: 4_000 }
  ]
)

const REPLY = `Here's what I found.

1. The route reads \`req.query.page\` as a string, so \`"10" < "9"\`.
2. Nothing clamps the upper bound.

\`\`\`ts
const page = Math.max(1, Number(req.query.page) || 1)
\`\`\`

That one line covers both. Want me to add a test for page 10?`

export function installMock(): void {
  let settings: Settings = { ...DEFAULT_SETTINGS, recentCwds: ['C:\\Users\\you\\code\\storefront', 'C:\\Users\\you\\code\\api'] }
  const listeners = new Set<(e: AppEvent) => void>()
  const emit = (e: AppEvent): void => listeners.forEach((l) => l(structuredClone(e)))
  const stopped = new Set<string>()

  const patch = (id: string, p: Partial<AgentView>): void => {
    const a = agents.get(id)
    if (!a) return
    const next = { ...a, ...p }
    agents.set(id, next)
    emit({ type: 'agent', agent: next })
  }
  const put = (id: string, item: Item): void => {
    const list = items.get(id) ?? []
    const i = list.findIndex((x) => x.id === item.id)
    if (i < 0) list.push(item)
    else list[i] = item
    items.set(id, list)
    emit({ type: 'item', agentId: id, item })
  }

  async function reply(id: string): Promise<void> {
    stopped.delete(id)
    const started = Date.now()
    patch(id, { status: 'working', activity: 'Thinking', turnStartedAt: started, lastActiveAt: started })
    await wait(500)
    const tool: Item = { id: uid(), ts: Date.now(), kind: 'tool', tool: 'read', title: 'Read src/routes/list.ts', input: 'src/routes/list.ts', status: 'running' }
    put(id, tool)
    await wait(700)
    put(id, { ...tool, status: 'ok', durationMs: 700 })
    const text: Item = { id: uid(), ts: Date.now(), kind: 'text', text: '', streaming: true }
    put(id, text)
    let sent = ''
    for (const part of REPLY.match(/[\s\S]{1,5}/g) ?? []) {
      if (stopped.has(id) || !agents.has(id)) break
      sent += part
      const it = items.get(id)?.find((x) => x.id === text.id)
      if (it?.kind === 'text') it.text = sent
      emit({ type: 'delta', agentId: id, itemId: text.id, text: part })
      await wait(24)
    }
    put(id, { ...text, text: sent, streaming: false })
    const outcome = stopped.has(id) ? 'stopped' : 'done'
    put(id, { id: uid(), ts: Date.now(), kind: 'turn', outcome, durationMs: Date.now() - started })
    patch(id, { status: 'idle', activity: null, turnStartedAt: null, preview: 'That one line covers both.' })
    const [next, ...rest] = agents.get(id)?.queue ?? []
    if (next && outcome === 'done') {
      patch(id, { queue: rest })
      put(id, { id: uid(), ts: Date.now(), kind: 'user', text: next.text, images: next.images })
      void reply(id)
    }
  }

  const api: LocaApi = {
    boot: async () => ({
      agents: structuredClone([...agents.values()]),
      providers: structuredClone(providers),
      settings,
      homeDir: 'C:\\Users\\you',
      version: '0.1.0-mock',
      update: { status: 'ready', version: '0.2.0' }
    }),
    onEvent(cb) {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    transcript: async (id) => structuredClone(items.get(id) ?? []),
    async createAgent(input: NewAgent) {
      const a = base({ ...input, parentId: input.parentId ?? null, id: uid(), createdAt: Date.now(), lastActiveAt: Date.now() })
      add(a, [])
      emit({ type: 'agent', agent: a })
      return a
    },
    updateAgent: async (id, p) => patch(id, p),
    async removeAgent(id) {
      for (const a of agents.values()) if (a.parentId === id) patch(a.id, { parentId: null })
      agents.delete(id)
      items.delete(id)
      emit({ type: 'agent-removed', id })
    },
    async clearChat(id) {
      items.set(id, [])
      emit({ type: 'transcript-reset', agentId: id })
      patch(id, { status: 'idle', approvals: [], queue: [], preview: '', contextPct: null })
    },
    async send(id, text, images) {
      const a = agents.get(id)
      if (!a) return
      if (a.status === 'working' || a.status === 'needs-you') {
        patch(id, { queue: [...a.queue, { id: uid(), text, images }] })
        return
      }
      put(id, { id: uid(), ts: Date.now(), kind: 'user', text, images })
      void reply(id)
    },
    unqueue: async (id, q) => patch(id, { queue: (agents.get(id)?.queue ?? []).filter((x) => x.id !== q) }),
    async stop(id) {
      stopped.add(id)
      patch(id, { status: 'idle', activity: null, turnStartedAt: null, queue: [], approvals: [] })
    },
    async stopTeam(leadId) {
      for (const a of agents.values()) if (a.id === leadId || a.parentId === leadId) await api.stop(a.id)
    },
    async answer(id, approvalId, answer) {
      patch(id, { approvals: (agents.get(id)?.approvals ?? []).filter((x) => x.id !== approvalId), unread: false })
      if (answer.decision === 'deny')
        put(id, { id: uid(), ts: Date.now(), kind: 'notice', level: 'info', text: answer.message ? `You said no: ${answer.message}` : 'You said no.' })
      void reply(id)
    },
    setVisible: async (ids) => ids.forEach((id) => agents.get(id)?.unread && patch(id, { unread: false })),
    pickFolder: async () => 'C:\\Users\\you\\code\\new-project',
    openFolder: async () => {},
    openExternal: async (url) => void window.open(url, '_blank', 'noopener'),
    async saveImage(bytes, mime): Promise<ImageRef> {
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }))
      return { file: url, path: `C:\\mock\\${uid()}.png` }
    },
    pathForFile: (f) => `C:\\Users\\you\\Downloads\\${f.name}`,
    refreshProviders: async () => {},
    installProvider: async () => {},
    connectProvider: async () => {},
    async updateSettings(p) {
      settings = { ...settings, ...p }
      emit({ type: 'settings', settings })
    },
    checkForUpdate: async () => {},
    installUpdate: async () => {}
  }
  window.loca = api
}
