import { memo, useEffect, useRef } from 'react'
import clsx from 'clsx'
import { Plus, Square } from 'lucide-react'
import type { AgentView } from '@shared/types'
import { MAX_TEAM } from '@shared/types'
import { useStore } from '../store'
import { teamId, teamOf } from '../lib/team'
import { Eyes, moodOf } from './Eyes'

/** On a bigger team the tabs leave out what each agent is doing. It changes all
 *  the time, and every change would push the open tab along the strip. */
const ROOM_FOR_NOTES = 9

const Tab = memo(function Tab({ agent: a, on, notes }: { agent: AgentView; on: boolean; notes: boolean }) {
  const tab = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (on) tab.current?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }, [on])
  const note = a.approvals.length ? 'needs you' : notes && a.status === 'working' ? (a.activity ?? 'thinking') : ''
  return (
    <button
      ref={tab}
      type="button"
      role="tab"
      aria-selected={on}
      onClick={() => useStore.getState().open(a.id)}
      className={clsx(
        'flex h-8 max-w-60 flex-shrink-0 items-center gap-2 rounded-lg px-2.5 text-[13px]',
        on ? 'bg-ink-800 text-ink-300' : 'text-ink-500 hover:bg-ink-850 hover:text-ink-300'
      )}
    >
      <span className="offscreen-idle h-[14px] w-6 flex-shrink-0">
        <Eyes provider={a.provider} mood={moodOf(a)} seed={a.id} width={24} />
      </span>
      <span className="font-display font-semibold">{a.name}</span>
      {!a.parentId && <span className="text-xs text-ink-600">lead</span>}
      {note && !on && (
        <span className={clsx('min-w-0 truncate text-xs', a.approvals.length ? 'text-wait' : 'text-ink-600')}>{note}</span>
      )}
    </button>
  )
})

/** The lead and its sub-chats as tabs. Same strip whichever one you're in. */
export function TeamStrip({ agent }: { agent: AgentView }) {
  const agents = useStore((s) => s.agents)
  const { setDialog } = useStore.getState()
  const team = teamOf(agents, agent)
  if (team.length < 2) return null
  const busy = team.some((a) => a.status === 'working' || a.status === 'needs-you')
  return (
    <div className="flex h-11 flex-shrink-0 items-center gap-1 border-b border-ink-700/25 px-3">
      <div
        role="tablist"
        aria-label="Team"
        // An ordinary mouse wheel only scrolls up and down.
        onWheel={(e) => {
          if (!e.deltaX) e.currentTarget.scrollLeft += e.deltaY
        }}
        className="flex min-w-0 items-center gap-1 overflow-x-auto"
      >
        {team.map((a) => (
          <Tab key={a.id} agent={a} on={a.id === agent.id} notes={team.length <= ROOM_FOR_NOTES} />
        ))}
      </div>
      {team.length <= MAX_TEAM && (
        <button
          type="button"
          aria-label="Add a sub-agent"
          title="Add a sub-agent"
          onClick={() => setDialog({ kind: 'new-agent', parentId: teamId(agent) })}
          className="grid h-8 w-8 flex-shrink-0 place-items-center rounded-lg text-ink-600 hover:bg-ink-850 hover:text-ink-300"
        >
          <Plus size={15} />
        </button>
      )}
      <span className="flex-1" />
      {busy && (
        <button
          type="button"
          onClick={() => void window.loca.stopTeam(teamId(agent))}
          className="flex h-7 flex-shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-bad hover:bg-bad/15"
        >
          <Square size={11} fill="currentColor" /> Stop team
        </button>
      )}
    </div>
  )
}
