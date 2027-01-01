import { create } from 'zustand'
import type { AgentView, AppEvent, ImageRef, Item, ProviderId, ProviderState, Settings, UpdateState } from '@shared/types'
import { DEFAULT_SETTINGS } from '@shared/types'

export interface Draft {
  text: string
  images: ImageRef[]
}
const EMPTY_DRAFT: Draft = { text: '', images: [] }

export type Dialog = null | { kind: 'new-agent'; provider?: ProviderId; parentId?: string } | { kind: 'settings' }

interface State {
  ready: boolean
  version: string
  homeDir: string
  update: UpdateState
  agents: AgentView[]
  providers: ProviderState[]
  settings: Settings
  /** Loaded transcripts by agent id. Missing = not loaded yet. */
  items: Record<string, Item[]>
  /** Unsent composer content, kept per agent so switching never loses it. */
  drafts: Record<string, Draft>
  currentId: string | null
  /** Lead whose team the wall is narrowed to. null = everyone. */
  wallTeam: string | null
  dialog: Dialog

  init(): Promise<void>
  open(id: string): void
  ensureTranscript(id: string): Promise<void>
  setDraft(id: string, patch: Partial<Draft>): void
  setDialog(d: Dialog): void
  setView(view: Settings['view']): void
}

const loading = new Set<string>()
/** Events that arrive while a transcript is loading, replayed onto it after. */
const early = new Map<string, AppEvent[]>()

/** Status updates on their way in. A big team sends hundreds a second, and each
 *  one on its own would redraw every list that shows agents. */
const updates = new Map<string, AgentView>()
const UPDATE_MS = 50

function applyToItems(list: Item[], e: AppEvent): Item[] {
  if (e.type === 'item') {
    const i = list.findLastIndex((x) => x.id === e.item.id)
    if (i < 0) return [...list, e.item]
    const next = list.slice()
    next[i] = e.item
    return next
  }
  if (e.type === 'delta') {
    const i = list.findLastIndex((x) => x.id === e.itemId)
    if (i < 0) return list
    const it = list[i]
    const next = list.slice()
    if (it.kind === 'text' || it.kind === 'thinking') next[i] = { ...it, text: it.text + e.text }
    else if (it.kind === 'tool') next[i] = { ...it, output: (it.output ?? '') + e.text }
    return next
  }
  if (e.type === 'transcript-reset') return []
  return list
}

export const useStore = create<State>((set, get) => ({
  ready: false,
  version: '',
  homeDir: '',
  update: { status: 'off', version: null },
  agents: [],
  providers: [],
  settings: DEFAULT_SETTINGS,
  items: {},
  drafts: {},
  currentId: null,
  wallTeam: null,
  dialog: null,

  async init() {
    window.loca.onEvent((e) => {
      switch (e.type) {
        case 'agent':
          // A new one goes in right away: whoever made it wants to open it.
          if (!get().agents.some((a) => a.id === e.agent.id)) {
            set((s) => ({ agents: [...s.agents, e.agent] }))
            break
          }
          if (!updates.size)
            setTimeout(() => {
              set((s) => ({ agents: s.agents.map((a) => updates.get(a.id) ?? a) }))
              updates.clear()
            }, UPDATE_MS)
          updates.set(e.agent.id, e.agent)
          break
        case 'agent-removed':
          set((s) => {
            const agents = s.agents.filter((a) => a.id !== e.id)
            const { [e.id]: _i, ...items } = s.items
            const { [e.id]: _d, ...drafts } = s.drafts
            const currentId = s.currentId === e.id ? (agents[0]?.id ?? null) : s.currentId
            return { agents, items, drafts, currentId, wallTeam: s.wallTeam === e.id ? null : s.wallTeam }
          })
          break
        case 'item':
        case 'delta':
        case 'transcript-reset':
          if (loading.has(e.agentId)) early.get(e.agentId)?.push(e)
          else
            set((s) => {
              const list = s.items[e.agentId]
              return list ? { items: { ...s.items, [e.agentId]: applyToItems(list, e) } } : s
            })
          break
        case 'provider':
          set((s) => ({ providers: s.providers.map((p) => (p.id === e.provider.id ? e.provider : p)) }))
          break
        case 'settings':
          set({ settings: e.settings })
          break
        case 'update':
          set({ update: e.update })
          break
        case 'open-agent':
          get().open(e.id)
          break
      }
    })
    const b = await window.loca.boot()
    const latest = [...b.agents].sort((x, y) => y.lastActiveAt - x.lastActiveAt)[0]
    set({ ...b, ready: true, currentId: latest?.id ?? null })
  },

  open(id) {
    if (!get().agents.some((a) => a.id === id)) return
    set({ currentId: id })
    if (get().settings.view !== 'focus') get().setView('focus')
  },

  async ensureTranscript(id) {
    if (get().items[id] || loading.has(id)) return
    loading.add(id)
    early.set(id, [])
    try {
      let list = await window.loca.transcript(id)
      // Main sends upserts whole, so replaying one already in the snapshot is
      // harmless. A replayed delta would double text, so only take those for
      // items the snapshot does not have yet.
      const known = new Set(list.map((x) => x.id))
      for (const e of early.get(id) ?? []) if (e.type !== 'delta' || !known.has(e.itemId)) list = applyToItems(list, e)
      set((s) => ({ items: { ...s.items, [id]: list } }))
    } finally {
      loading.delete(id)
      early.delete(id)
    }
  },

  setDraft(id, patch) {
    set((s) => ({ drafts: { ...s.drafts, [id]: { ...(s.drafts[id] ?? EMPTY_DRAFT), ...patch } } }))
  },
  setDialog(dialog) {
    set({ dialog })
  },
  setView(view) {
    set((s) => ({ settings: { ...s.settings, view } }))
    void window.loca.updateSettings({ view })
  }
}))

export const useDraft = (id: string): Draft => useStore((s) => s.drafts[id] ?? EMPTY_DRAFT)
export const useAgent = (id: string | null): AgentView | undefined =>
  useStore((s) => s.agents.find((a) => a.id === id))
export const useProvider = (id: ProviderId): ProviderState | undefined =>
  useStore((s) => s.providers.find((p) => p.id === id))
