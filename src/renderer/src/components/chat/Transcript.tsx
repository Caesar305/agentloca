import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown } from 'lucide-react'
import clsx from 'clsx'
import type { AgentView, Item } from '@shared/types'
import { useAgent, useStore } from '@/store'
import { formatDuration, useNow } from '@/lib/time'
import { NoticeRow, StackRow, type Step, TextRow, ThinkingRow, ToolRow, TurnRow, UserRow } from './rows'

type Row = { key: string; item: Item } | { key: string; steps: Step[] }

/** Foldable work. Bringing in or messaging a teammate is news, so it never folds. */
const isStep = (it: Item): it is Step => (it.kind === 'tool' && it.tool !== 'agent') || it.kind === 'thinking'
const isLive = (it: Step): boolean => (it.kind === 'tool' ? it.status === 'running' : !!it.streaming)
/** Steps left unfolded at the live end of a turn. */
const TAIL = 3

/** Folds each finished run of steps. At the live end the last few stay open so
 *  you can watch the work happen. */
function toRows(items: Item[], live: boolean): Row[] {
  const rows: Row[] = []
  const fold = (steps: Step[]): void => {
    if (steps.filter((s) => s.kind === 'tool').length >= 2) rows.push({ key: `stack:${steps[0].id}`, steps })
    else for (const s of steps) rows.push({ key: s.id, item: s })
  }
  let i = 0
  while (i < items.length) {
    const it = items[i]
    if (!isStep(it)) {
      rows.push({ key: it.id, item: it })
      i++
      continue
    }
    const run: Step[] = []
    let next = items[i]
    while (next && isStep(next)) {
      // Claude signs its reasoning without showing it, which leaves blanks.
      if (next.kind === 'tool' || next.text.trim() || next.streaming) run.push(next)
      next = items[++i]
    }
    const firstLive = run.findIndex(isLive)
    let cut = run.length
    if (live && i >= items.length) cut = Math.max(0, run.length - TAIL)
    if (firstLive >= 0) cut = Math.min(cut, firstLive)
    fold(run.slice(0, cut))
    for (const s of run.slice(cut)) rows.push({ key: s.id, item: s })
  }
  return rows
}

function RowView({ row, next, agentId }: { row: Row; next: Row | undefined; agentId: string }) {
  if ('steps' in row) return <StackRow steps={row.steps} />
  const it = row.item
  switch (it.kind) {
    case 'user':
      return <UserRow item={it} />
    case 'text':
      return <TextRow item={it} agentId={agentId} stamp={!(next && 'item' in next && next.item.kind === 'turn')} />
    case 'thinking':
      return <ThinkingRow item={it} />
    case 'tool':
      return <ToolRow item={it} />
    case 'notice':
      return <NoticeRow item={it} />
    case 'turn':
      return <TurnRow item={it} />
  }
}

const tight = (row: Row | undefined): boolean => !!row && ('steps' in row || row.item.kind === 'tool' || row.item.kind === 'thinking')

/** `quiet` when the step right above already says what is running. */
function Working({ agent, quiet }: { agent: AgentView; quiet: boolean }) {
  const now = useNow(true)
  return (
    <div className="flex items-center gap-2 text-[13px] text-ink-500" role="status">
      <span className="chat-pulse size-1.5 shrink-0 rounded-full bg-ink-500" aria-hidden />
      <span className="truncate">{(!quiet && agent.activity) || 'Working'}</span>
      {agent.turnStartedAt && (
        <span className="shrink-0 tabular-nums text-ink-600">{formatDuration(now - agent.turnStartedAt)}</span>
      )}
    </div>
  )
}

export function Transcript({ agentId, compact = false }: { agentId: string; compact?: boolean }) {
  const agent = useAgent(agentId)
  const items = useStore((s) => s.items[agentId])
  const ensure = useStore((s) => s.ensureTranscript)
  const page = compact ? 40 : 160
  const [limit, setLimit] = useState(page)
  const [away, setAway] = useState(false)
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const lastTop = useRef(0)

  useEffect(() => {
    if (!items) ensure(agentId).catch((err: unknown) => console.error('transcript', agentId, err))
  }, [agentId, items, ensure])

  const live = agent?.status === 'working' || agent?.status === 'needs-you'
  const rows = useMemo(() => toRows(items ?? [], live), [items, live])
  const last = items?.at(-1)
  const shown = rows.length > limit ? rows.slice(-limit) : rows

  const toBottom = useCallback(() => {
    const el = scroller.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    lastTop.current = el.scrollTop
  }, [])

  const gapNow = (): number => {
    const el = scroller.current
    return el ? el.scrollHeight - el.scrollTop - el.clientHeight : 0
  }

  // Follow growth from any cause: new rows, streaming, a taller composer.
  useLayoutEffect(() => {
    if (!scroller.current || !content.current) return
    const follow = (): void => {
      if (stick.current) toBottom()
      else setAway(gapNow() > 80)
    }
    const ro = new ResizeObserver(follow)
    ro.observe(scroller.current)
    ro.observe(content.current)
    follow()
    return () => ro.disconnect()
  }, [toBottom])

  const onScroll = (): void => {
    const el = scroller.current
    if (!el) return
    const gap = gapNow()
    const up = el.scrollTop < lastTop.current
    if (up && gap > 4) stick.current = false
    else if ((!up && gap < 24) || gap <= 1) stick.current = true
    lastTop.current = el.scrollTop
    setAway(!stick.current && gap > 80)
  }

  // Your own message always brings you back to the end.
  const lastUser = items?.findLast((x) => x.kind === 'user' && !x.from)?.id
  const seenUser = useRef(lastUser)
  useLayoutEffect(() => {
    if (lastUser && seenUser.current && lastUser !== seenUser.current) {
      stick.current = true
      toBottom()
    }
    seenUser.current = lastUser
  }, [lastUser, toBottom])

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scroller}
        onScroll={onScroll}
        // Let go on the wheel itself. The first smooth-scroll tick can be a
        // single pixel, and streaming would snap back before it adds up.
        onWheel={(e) => {
          if (e.deltaY < 0) stick.current = false
        }}
        className="h-full overflow-y-auto overflow-x-hidden"
      >
        <div
          ref={content}
          role="log"
          aria-label={`Chat with ${agent?.name ?? 'agent'}`}
          aria-live="off"
          className={clsx('mx-auto', compact ? 'px-3 py-3 text-[13px]' : 'max-w-[808px] px-6 pb-6 pt-5')}
        >
          {rows.length > shown.length && (
            <button
              type="button"
              onClick={() => setLimit((n) => n + page * 2)}
              className="mb-4 w-full rounded-md py-1.5 text-[13px] text-teal-400 hover:bg-ink-900"
            >
              Show earlier messages
            </button>
          )}
          {shown.map((row, i) => (
            <div
              key={row.key}
              className={clsx('chat-row', i > 0 && (tight(row) && tight(shown[i - 1]) ? 'pt-1' : compact ? 'pt-2.5' : 'pt-4'))}
            >
              <RowView row={row} next={shown[i + 1]} agentId={agentId} />
            </div>
          ))}
          {agent?.status === 'working' && (
            <div className={compact ? 'pt-2.5' : 'pt-4'}>
              <Working agent={agent} quiet={last?.kind === 'tool' && last.status === 'running'} />
            </div>
          )}
        </div>
      </div>
      {away && (
        <button
          type="button"
          onClick={() => {
            stick.current = true
            setAway(false)
            toBottom()
          }}
          className="absolute bottom-3 left-1/2 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-ink-700/40 bg-ink-850 px-3 py-1 text-[13px] text-teal-400 shadow-card hover:bg-ink-800"
        >
          <ArrowDown size={13} aria-hidden />
          Jump to latest
        </button>
      )}
    </div>
  )
}
