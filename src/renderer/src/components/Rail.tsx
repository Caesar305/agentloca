import { memo, useEffect, useRef } from 'react'
import clsx from 'clsx'
import { Plus, RotateCw, Settings2 } from 'lucide-react'
import type { AgentView, ProviderState } from '@shared/types'
import { PROVIDER_META } from '@shared/types'
import { useStore } from '../store'
import { inOrder } from '../lib/team'
import { Eyes, Mark, moodOf } from './Eyes'
import { Button, IconButton } from './ui'

function subline(a: AgentView): { text: string; tone: string } {
  if (a.approvals.length) return { text: a.approvals[0].title, tone: 'text-wait' }
  if (a.status === 'working') return { text: a.activity ?? 'Thinking', tone: 'text-ink-500' }
  if (a.status === 'error') return { text: a.preview || 'Hit an error', tone: 'text-bad' }
  return { text: a.preview || 'Ready', tone: a.unread ? 'text-ink-400' : 'text-ink-600' }
}

const AgentRow = memo(function AgentRow({ agent, index, active }: { agent: AgentView; index: number; active: boolean }) {
  const sub = subline(agent)
  const row = useRef<HTMLButtonElement>(null)
  // Opened from the team strip or a link, it can be far down the list.
  useEffect(() => {
    if (active) row.current?.scrollIntoView({ block: 'nearest' })
  }, [active])
  return (
    <button
      ref={row}
      type="button"
      aria-current={active}
      onClick={() => useStore.getState().open(agent.id)}
      className={clsx(
        'group offscreen-idle relative flex w-full items-center rounded-xl text-left transition-colors',
        agent.parentId ? 'gap-2.5 py-1.5 pr-3 pl-9' : 'gap-3 px-3 py-2.5',
        active ? 'bg-ink-800' : 'hover:bg-ink-850'
      )}
    >
      {agent.parentId && <span aria-hidden className="absolute -top-px bottom-0 left-[22px] w-px bg-ink-700/40" />}
      <Eyes provider={agent.provider} mood={moodOf(agent)} seed={agent.id} width={agent.parentId ? 26 : 34} />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span
            className={clsx(
              'min-w-0 flex-1 truncate font-display leading-tight',
              agent.parentId ? 'text-[13px]' : 'text-[15px]',
              agent.unread ? 'font-bold text-white' : 'font-semibold text-ink-300'
            )}
          >
            {agent.name}
          </span>
          {agent.unread && <span className="h-1.5 w-1.5 self-center rounded-full bg-white" aria-label="Unread" />}
          {index < 9 && (
            <kbd className="hidden font-mono text-[10px] text-ink-600 group-hover:inline">Ctrl {index + 1}</kbd>
          )}
        </span>
        <span className={clsx('mt-0.5 block truncate text-xs', sub.tone)}>{sub.text}</span>
      </span>
    </button>
  )
})

function resetText(at: number | null): string {
  if (!at) return ''
  const d = new Date(at)
  const soon = at - Date.now() < 20 * 3600_000
  return `, resets ${soon ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : d.toLocaleDateString([], { weekday: 'short', hour: 'numeric' })}`
}

/** How much of each plan is left. The tightest window is the one that bites. */
function Fuel({ p }: { p: ProviderState }) {
  const meta = PROVIDER_META[p.id]
  const setDialog = useStore((s) => s.setDialog)
  const tight = [...p.usage].sort((a, b) => b.usedPct - a.usedPct)[0]
  const ready = p.installed && p.auth === 'in'
  return (
    <button
      type="button"
      onClick={() => setDialog({ kind: 'settings' })}
      title={
        tight
          ? p.usage.map((u) => `${u.label}: ${Math.round(u.usedPct)}% used${resetText(u.resetsAt)}`).join('\n')
          : `${meta.name} connection`
      }
      className="flex h-7 w-full items-center gap-2.5 rounded-md px-2 text-xs hover:bg-ink-850"
    >
      <span className="w-12 text-left text-ink-500">{meta.name}</span>
      {ready && tight ? (
        <>
          <span className="h-1 flex-1 overflow-hidden rounded-full bg-ink-800">
            <span
              className={clsx('block h-full rounded-full', tight.usedPct >= 90 ? 'bg-bad' : 'bg-ink-500')}
              style={{ width: `${Math.max(2, Math.min(100, tight.usedPct))}%` }}
            />
          </span>
          <span className="w-16 text-right text-ink-600 tabular-nums">{Math.round(tight.usedPct)}% used</span>
        </>
      ) : (
        <span className={clsx('flex-1 text-right', ready || p.auth === 'checking' ? 'text-ink-600' : 'text-teal-400')}>
          {p.auth === 'checking' ? 'Checking' : ready ? 'Connected' : p.installed ? 'Sign in' : 'Set up'}
        </span>
      )}
    </button>
  )
}

export function Rail() {
  const agents = useStore((s) => s.agents)
  const providers = useStore((s) => s.providers)
  const currentId = useStore((s) => s.currentId)
  const view = useStore((s) => s.settings.view)
  const setDialog = useStore((s) => s.setDialog)
  const update = useStore((s) => s.update)
  return (
    <nav aria-label="Agents" className="flex w-[264px] flex-shrink-0 flex-col border-r border-ink-700/25 bg-ink-900">
      <div className="drag flex h-12 items-center gap-2.5 px-5">
        <Mark />
        <span className="font-display text-[17px] font-bold tracking-tight text-ink-300">AgentLoca</span>
      </div>
      <div className="px-3 pt-1 pb-3">
        <Button className="w-full" onClick={() => setDialog({ kind: 'new-agent' })} title="Ctrl N">
          <Plus size={15} /> New agent
        </Button>
      </div>
      <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2">
        {inOrder(agents).map((a, i) => (
          <AgentRow key={a.id} agent={a} index={i} active={view === 'focus' && a.id === currentId} />
        ))}
      </div>
      {update.status === 'ready' && (
        <div className="p-3 pt-2">
          <Button
            variant="outline"
            className="w-full"
            onClick={() => void window.loca.installUpdate()}
            title={`Version ${update.version} is ready. It also goes in when you close AgentLoca.`}
          >
            <RotateCw size={14} /> Restart to update
          </Button>
        </div>
      )}
      <div className="flex items-end gap-1 border-t border-ink-700/25 p-2">
        <div className="min-w-0 flex-1">
          {providers.map((p) => (
            <Fuel key={p.id} p={p} />
          ))}
        </div>
        <IconButton label="Settings" onClick={() => setDialog({ kind: 'settings' })}>
          <Settings2 size={15} />
        </IconButton>
      </div>
    </nav>
  )
}
