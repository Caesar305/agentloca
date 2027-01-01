import { memo, useRef, useState } from 'react'
import {
  Ban,
  Brain,
  Check,
  ChevronRight,
  CircleAlert,
  Copy,
  CornerUpRight,
  FilePen,
  FileText,
  Globe,
  Info,
  ListTodo,
  type LucideIcon,
  Monitor,
  Plug,
  Search,
  Terminal,
  TriangleAlert,
  Users,
  Wrench
} from 'lucide-react'
import clsx from 'clsx'
import type { NoticeItem, Sender, TextItem, ThinkingItem, ToolItem, ToolKind, TurnItem, UserItem } from '@shared/types'
import { PROVIDER_META } from '@shared/types'
import { useStore } from '@/store'
import { dateTime, formatDuration, fullDateTime, useNow } from '@/lib/time'
import { Popover } from '../Picker'
import { Diff } from './Diff'
import { imageSrc } from './files'
import { Markdown } from './Markdown'

const ICON: Record<ToolKind, LucideIcon> = {
  command: Terminal,
  edit: FilePen,
  read: FileText,
  search: Search,
  web: Globe,
  agent: Users,
  screen: Monitor,
  mcp: Plug,
  todo: ListTodo,
  other: Wrench
}

const Chevron = ({ open }: { open: boolean }) => (
  <ChevronRight
    size={13}
    aria-hidden
    className={clsx('shrink-0 text-ink-600 transition-transform', open && 'rotate-90')}
  />
)

/** When it was said. Hover for the weekday and the seconds. */
const Stamp = ({ ts, className }: { ts: number; className?: string }) => (
  <time
    dateTime={new Date(ts).toISOString()}
    title={fullDateTime(ts)}
    className={clsx('shrink-0 whitespace-nowrap text-xs tabular-nums text-ink-600', className)}
  >
    {dateTime(ts)}
  </time>
)

// ─── You ───────────────────────────────────────────────────────────────────

const LONG = 1400

/** A teammate said this, not you: it sits on their side of the chat. The name
 *  opens theirs. */
const TeammateRow = memo(function TeammateRow({ item, from }: { item: UserItem; from: Sender }) {
  const known = useStore((s) => s.agents.some((a) => a.id === from.agentId))
  const long = item.text.length > 1000 || item.text.trim().split('\n').length > 12
  const [open, setOpen] = useState(false)
  return (
    <div className="max-w-[92%] rounded-xl border border-ink-700/40 px-3.5 py-2">
      <div className="mb-1 flex items-baseline justify-between gap-4 text-xs text-ink-600">
        <span className="min-w-0 truncate">
          From{' '}
          {known ? (
            <button
              type="button"
              onClick={() => useStore.getState().open(from.agentId)}
              className="text-teal-400 hover:underline"
            >
              {from.name}
            </button>
          ) : (
            from.name
          )}
        </span>
        <Stamp ts={item.ts} />
      </div>
      <div className={clsx(long && !open && 'max-h-60 overflow-hidden')}>
        <Markdown text={item.text} />
      </div>
      {long && (
        <button type="button" onClick={() => setOpen(!open)} className="mt-1 text-[13px] text-teal-400 hover:underline">
          {open ? 'Show less' : 'Show all'}
        </button>
      )}
    </div>
  )
})

export const UserRow = memo(function UserRow({ item }: { item: UserItem }) {
  const long = item.text.length > LONG || item.text.split('\n').length > 18
  const [open, setOpen] = useState(false)
  if (item.from) return <TeammateRow item={item} from={item.from} />
  return (
    <div className="flex flex-col items-end">
      <div className="max-w-[85%] rounded-xl bg-ink-850 px-3.5 py-2 text-ink-300">
        {!!item.images?.length && (
          <div className="mb-1.5 mt-0.5 flex flex-wrap gap-1.5">
            {item.images.map((r) => (
              <img
                key={r.file}
                src={imageSrc(r)}
                alt="Attached image"
                className="max-h-40 max-w-full rounded-md border border-ink-700/25"
              />
            ))}
          </div>
        )}
        <div
          className={clsx(
            'selectable whitespace-pre-wrap [overflow-wrap:anywhere]',
            long && !open && 'max-h-64 overflow-hidden'
          )}
        >
          {item.text}
        </div>
        {long && (
          <button type="button" onClick={() => setOpen(!open)} className="mt-1 text-[13px] text-teal-400 hover:underline">
            {open ? 'Show less' : 'Show all'}
          </button>
        )}
      </div>
      <Stamp ts={item.ts} className="mr-1 mt-1" />
    </div>
  )
})

// ─── Agent text ────────────────────────────────────────────────────────────

function SendTo({ agentId, text, onOpen }: { agentId: string; text: string; onOpen: (open: boolean) => void }) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const agents = useStore((s) => s.agents)
  const others = agents.filter((a) => a.id !== agentId)
  if (others.length === 0) return null

  const toggle = (next: boolean): void => {
    setOpen(next)
    onOpen(next)
  }
  const send = (target: string): void => {
    const s = useStore.getState()
    const from = s.agents.find((a) => a.id === agentId)?.name ?? 'another agent'
    const had = s.drafts[target]?.text.trimEnd()
    const quoted = text.trim().replace(/^/gm, '> ')
    s.setDraft(target, { text: `${had ? `${had}\n\n` : ''}From ${from}:\n\n${quoted}\n\n` })
    toggle(false)
    s.open(target)
  }

  return (
    <>
      <button
        ref={anchor}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => toggle(!open)}
        className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-xs text-ink-500 hover:bg-ink-800 hover:text-ink-300"
      >
        <CornerUpRight size={12} aria-hidden />
        Send to…
      </button>
      {open && (
        <Popover anchor={anchor} align="end" onClose={() => toggle(false)}>
          <div
            role="menu"
            aria-label="Send to another agent"
            onKeyDown={(e) => {
              const rows = [...e.currentTarget.querySelectorAll('button')]
              const i = rows.indexOf(document.activeElement as HTMLButtonElement)
              if (e.key === 'ArrowDown') rows[(i + 1) % rows.length]?.focus()
              else if (e.key === 'ArrowUp') rows[(i - 1 + rows.length) % rows.length]?.focus()
              else if (e.key === 'Escape') {
                toggle(false)
                anchor.current?.focus()
              } else return
              e.preventDefault()
              e.stopPropagation()
            }}
          >
            {others.map((a, i) => (
              <button
                key={a.id}
                type="button"
                role="menuitem"
                autoFocus={i === 0}
                onClick={() => send(a.id)}
                className="flex w-full items-baseline justify-between gap-6 rounded-md px-2.5 py-1.5 text-left text-[13px] text-ink-300 outline-none hover:bg-ink-800 focus:bg-ink-800"
              >
                <span className="truncate">{a.name}</span>
                <span className="shrink-0 text-xs text-ink-600">{PROVIDER_META[a.provider].name}</span>
              </button>
            ))}
          </div>
        </Popover>
      )}
    </>
  )
}

/** `stamp` false when the line right below already gives the time. */
export const TextRow = memo(function TextRow({ item, agentId, stamp }: { item: TextItem; agentId: string; stamp: boolean }) {
  const [copied, setCopied] = useState(false)
  const [menu, setMenu] = useState(false)
  return (
    <div className="group relative">
      <Markdown text={item.text} streaming={item.streaming} />
      {!item.streaming && item.text.trim() && (
        <div
          className={clsx(
            'absolute right-0 top-0 flex rounded-md border border-ink-700/40 bg-ink-900 p-0.5 shadow-card transition-opacity',
            menu
              ? 'opacity-100'
              : 'pointer-events-none opacity-0 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100'
          )}
        >
          <button
            type="button"
            onClick={() =>
              void navigator.clipboard.writeText(item.text).then(() => {
                setCopied(true)
                setTimeout(() => setCopied(false), 1400)
              })
            }
            className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-xs text-ink-500 hover:bg-ink-800 hover:text-ink-300"
          >
            {copied ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
            {copied ? 'Copied' : 'Copy'}
          </button>
          <SendTo agentId={agentId} text={item.text} onOpen={setMenu} />
        </div>
      )}
      {stamp && !item.streaming && item.text.trim() && <Stamp ts={item.ts} className="mt-1 block" />}
    </div>
  )
})

// ─── Work ──────────────────────────────────────────────────────────────────

export const ThinkingRow = memo(function ThinkingRow({ item }: { item: ThinkingItem }) {
  const [open, setOpen] = useState(false)
  const has = item.text.trim().length > 0
  return (
    <div className="text-[13px] text-ink-600">
      <button
        type="button"
        disabled={!has}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex max-w-full items-center gap-2 rounded-md py-0.5 pr-2 enabled:hover:text-ink-400"
      >
        <Brain size={14} aria-hidden className={clsx('shrink-0', item.streaming && 'chat-pulse')} />
        <span className="shrink-0">{item.streaming ? 'Thinking' : 'Thought'}</span>
        {has && !open && <span className="truncate opacity-75">{item.text.trim().split('\n')[0]}</span>}
        {has && <Chevron open={open} />}
      </button>
      {open && (
        <div className="selectable mt-1 whitespace-pre-wrap border-l border-ink-700/25 pl-3 [overflow-wrap:anywhere]">
          {item.text.trim()}
        </div>
      )}
    </div>
  )
})

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

/** Paths and literal commands read better in mono; prose titles don't. */
function Title({ item }: { item: ToolItem }) {
  const cut = item.title.indexOf(' ')
  const rest = cut > 0 ? item.title.slice(cut + 1) : ''
  const literal =
    rest &&
    ((item.tool === 'command' && item.input?.startsWith(rest.replace(/(…|\.\.\.)$/, ''))) ||
      ((item.tool === 'edit' || item.tool === 'read') && !rest.includes(' ')))
  if (!literal) return <span className="truncate">{item.title}</span>
  return (
    <span className="truncate">
      {item.title.slice(0, cut)} <span className="font-mono text-[12px]">{rest}</span>
    </span>
  )
}

function Elapsed({ since }: { since: number }) {
  const now = useNow(true)
  const ms = now - since
  return ms < 2000 ? null : <span className="tabular-nums">{formatDuration(ms)}</span>
}

/** What the agent saw. Click for full size. Old pictures get cleaned up. */
function Picture({ item }: { item: ToolItem }) {
  const [big, setBig] = useState(false)
  const [gone, setGone] = useState(false)
  if (!item.image || gone) return null
  return (
    <button
      type="button"
      aria-label={big ? 'Make the picture smaller' : 'Make the picture bigger'}
      onClick={() => setBig(!big)}
      className="mb-1.5 ml-[22px] mt-1 block max-w-[calc(100%-22px)] overflow-hidden rounded-lg border border-ink-700/40 hover:border-teal-500/60"
    >
      <img
        src={imageSrc(item.image)}
        alt={`What the agent saw: ${item.title}`}
        loading="lazy"
        onError={() => setGone(true)}
        className={big ? 'block w-full' : 'block max-h-36 w-auto max-w-full'}
      />
    </button>
  )
}

export const ToolRow = memo(function ToolRow({ item }: { item: ToolItem }) {
  const [open, setOpen] = useState(false)
  const Icon = ICON[item.tool]
  const input = item.input && !item.title.endsWith(item.input) ? item.input : item.tool === 'command' ? item.input : undefined
  const output = open ? item.output?.replace(ANSI, '').trimEnd() : undefined
  const expandable = !!(input || item.diff || item.output)
  return (
    <div className="text-[13px]">
      <button
        type="button"
        disabled={!expandable}
        title={fullDateTime(item.ts)}
        aria-expanded={expandable ? open : undefined}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 rounded-md py-0.5 text-left text-ink-500 enabled:hover:text-ink-300"
      >
        <Icon size={14} aria-hidden className={clsx('shrink-0', item.status === 'running' && 'chat-pulse')} />
        <Title item={item} />
        {expandable && <Chevron open={open} />}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-2 text-xs text-ink-600">
          {item.status === 'running' && (
            <>
              <Elapsed since={item.ts} />
              Running
            </>
          )}
          {item.status === 'error' && <span className="text-bad">Failed</span>}
          {item.status === 'denied' && (
            <>
              <Ban size={12} aria-hidden /> Denied
            </>
          )}
          {item.status !== 'running' && item.durationMs !== undefined && item.durationMs >= 1000 && (
            <span className="tabular-nums">{formatDuration(item.durationMs)}</span>
          )}
        </span>
      </button>
      {open && (
        <div className="mb-1.5 mt-1 divide-y divide-ink-700/25 overflow-hidden rounded-lg border border-ink-700/25 bg-ink-900">
          {input && (
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap px-3 py-2 font-mono text-xs text-ink-300 [overflow-wrap:anywhere]">
              {input}
            </pre>
          )}
          {item.diff && <Diff text={item.diff} />}
          {output && (
            <pre className="max-h-72 overflow-auto px-3 py-2 font-mono text-xs leading-relaxed text-ink-500">{output}</pre>
          )}
        </div>
      )}
      <Picture item={item} />
    </div>
  )
})

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

function summary(tools: ToolItem[]): string {
  const n = (k: ToolKind): number => tools.filter((t) => t.tool === k).length
  const files = new Set(tools.filter((t) => t.tool === 'edit').map((t) => t.title)).size
  const parts: string[] = []
  if (n('read')) parts.push(`read ${count(n('read'), 'file', 'files')}`)
  if (n('search')) parts.push(count(n('search'), 'search', 'searches'))
  if (files) parts.push(`edited ${count(files, 'file', 'files')}`)
  if (n('command')) parts.push(`ran ${count(n('command'), 'command', 'commands')}`)
  if (n('screen')) parts.push(count(n('screen'), 'screen action', 'screen actions'))
  if (n('web')) parts.push(count(n('web'), 'web lookup', 'web lookups'))
  return parts.join(', ')
}

export type Step = ToolItem | ThinkingItem

/** A finished run of steps, folded to one line. */
export const StackRow = memo(
  function StackRow({ steps }: { steps: Step[] }) {
    const [open, setOpen] = useState(false)
    const tools = steps.filter((s) => s.kind === 'tool')
    const failed = tools.filter((t) => t.status === 'error').length
    return (
      <div className="text-[13px]">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex max-w-full items-center gap-2 rounded-md py-0.5 pr-2 text-ink-600 hover:text-ink-300"
        >
          <Chevron open={open} />
          <span className="shrink-0 text-ink-500">{count(tools.length, 'step', 'steps')}</span>
          <span className="truncate">{summary(tools)}</span>
          {failed > 0 && <span className="shrink-0 text-bad">{failed} failed</span>}
        </button>
        {open && (
          <div className="ml-1.5 mt-0.5 space-y-0.5 border-l border-ink-700/25 pl-3.5">
            {steps.map((s) => (s.kind === 'tool' ? <ToolRow key={s.id} item={s} /> : <ThinkingRow key={s.id} item={s} />))}
          </div>
        )}
      </div>
    )
  },
  (a, b) => a.steps.length === b.steps.length && a.steps.every((s, i) => s === b.steps[i])
)

// ─── Asides ────────────────────────────────────────────────────────────────

export const NoticeRow = memo(function NoticeRow({ item }: { item: NoticeItem }) {
  const Icon = item.level === 'error' ? CircleAlert : item.level === 'warn' ? TriangleAlert : Info
  return (
    <div
      role={item.level === 'error' ? 'alert' : undefined}
      className={clsx('flex gap-2 text-[13px]', item.level === 'error' ? 'text-bad' : 'text-ink-500')}
    >
      <Icon size={14} aria-hidden className="mt-[3px] shrink-0" />
      <span className="selectable min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{item.text}</span>
      <Stamp ts={item.ts} className="mt-0.5" />
    </div>
  )
})

const OUTCOME = { done: 'Done in', stopped: 'Stopped after', error: 'Failed after' } as const

export const TurnRow = memo(function TurnRow({ item }: { item: TurnItem }) {
  return (
    <div className="flex items-center gap-3 text-xs text-ink-600">
      <span className="tabular-nums">
        {OUTCOME[item.outcome]} {formatDuration(item.durationMs)}
      </span>
      <span className="h-px flex-1 bg-ink-700/25" />
      <Stamp ts={item.ts} />
    </div>
  )
})
