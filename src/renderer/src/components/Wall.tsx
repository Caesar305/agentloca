import { memo, useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import { Maximize2, Send } from 'lucide-react'
import type { AgentView } from '@shared/types'
import { useStore } from '../store'
import { inOrder, teamId } from '../lib/team'
import { ApprovalCard, Composer, Transcript } from './chat'
import { AgentMenu, EditableName } from './Header'
import { Eyes, moodOf } from './Eyes'
import { Button, IconButton } from './ui'

/** Tiles drawn straight away. The rest follow as they come near. */
const FIRST_TILES = 9

const Tile = memo(function Tile({ agent, index }: { agent: AgentView; index: number }) {
  const tile = useRef<HTMLElement>(null)
  const [near, setNear] = useState(index < FIRST_TILES)
  // A chat costs the same to keep up to date whether or not you can see it.
  useEffect(() => {
    const el = tile.current!
    const seen = new IntersectionObserver((es) => setNear(es.at(-1)!.isIntersecting), { root: el.parentElement, rootMargin: '400px 0px' })
    seen.observe(el)
    return () => seen.disconnect()
  }, [])
  return (
    <section
      ref={tile}
      aria-label={agent.name}
      className={clsx(
        'flex min-h-[300px] min-w-0 flex-col overflow-hidden rounded-xl border bg-ink-900',
        agent.approvals.length ? 'border-wait/60' : 'border-ink-700/25'
      )}
    >
      {near && <TileBody agent={agent} />}
    </section>
  )
})

function TileBody({ agent }: { agent: AgentView }) {
  const lead = useStore((s) => s.agents.find((a) => a.id === agent.parentId)?.name)
  return (
    <>
      <div className="flex h-11 flex-shrink-0 items-center gap-2.5 border-b border-ink-700/25 pr-2 pl-3">
        <Eyes provider={agent.provider} mood={moodOf(agent)} seed={agent.id} width={28} />
        <EditableName agent={agent} className="max-w-[45%] flex-shrink-0 text-sm" />
        <span className="min-w-0 flex-1 truncate text-xs text-ink-600">
          {agent.status === 'working' ? (agent.activity ?? 'Thinking') : lead ? `works for ${lead}` : ''}
        </span>
        <AgentMenu agent={agent} />
        <IconButton label={`Open ${agent.name}`} onClick={() => useStore.getState().open(agent.id)}>
          <Maximize2 size={14} />
        </IconButton>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <Transcript agentId={agent.id} compact />
      </div>
      {agent.approvals[0] && (
        <div className="max-h-[55%] overflow-y-auto px-2 pt-2">
          <ApprovalCard key={agent.approvals[0].id} agentId={agent.id} req={agent.approvals[0]} compact />
        </div>
      )}
      <div className="p-2">
        <Composer agentId={agent.id} compact />
      </div>
    </>
  )
}

/** One message, many agents. */
function Broadcast({ agents }: { agents: AgentView[] }) {
  const [text, setText] = useState('')
  const [off, setOff] = useState<Set<string>>(new Set())
  const targets = agents.filter((a) => !off.has(a.id))
  const send = (): void => {
    const msg = text.trim()
    if (!msg || !targets.length) return
    for (const a of targets) void window.loca.send(a.id, msg, [])
    setText('')
  }
  const toggle = (id: string): void =>
    setOff((s) => {
      const n = new Set(s)
      if (!n.delete(id)) n.add(id)
      return n
    })
  return (
    <div className="flex flex-shrink-0 items-center gap-3 px-4 pt-1 pb-4">
      <div className="flex min-w-0 flex-shrink items-center gap-1 overflow-x-auto" role="group" aria-label="Who gets it">
        {agents.map((a) => (
          <button
            key={a.id}
            type="button"
            aria-pressed={!off.has(a.id)}
            onClick={() => toggle(a.id)}
            className={clsx(
              'h-7 rounded-md px-2 text-xs whitespace-nowrap',
              off.has(a.id) ? 'text-ink-600 line-through hover:bg-ink-850' : 'bg-ink-800 text-ink-300 hover:bg-ink-850'
            )}
          >
            {a.name}
          </button>
        ))}
      </div>
      <input
        value={text}
        aria-label="Message several agents"
        placeholder="Tell them all at once"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) send()
        }}
        className="h-9 min-w-48 flex-1 rounded-lg border border-ink-700/60 bg-ink-900 px-3 text-[13px] text-ink-300 placeholder:text-ink-600 focus:border-teal-500 focus:outline-none"
      />
      <Button className="h-9" disabled={!text.trim() || !targets.length} onClick={send}>
        <Send size={14} /> Send to {targets.length}
      </Button>
    </div>
  )
}

export function Wall() {
  const all = useStore((s) => s.agents)
  const wallTeam = useStore((s) => s.wallTeam)
  const agents = inOrder(all).filter((a) => !wallTeam || teamId(a) === wallTeam)
  const n = agents.length
  const cols = n === 1 ? 1 : n <= 4 ? 2 : 3
  return (
    <>
      <div
        className="grid min-h-0 flex-1 gap-3 overflow-y-auto px-4 pb-3"
        style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridAutoRows: n <= cols * 2 ? 'minmax(300px, 1fr)' : '380px' }}
      >
        {agents.map((a, i) => (
          <Tile key={a.id} agent={a} index={i} />
        ))}
      </div>
      {n > 1 && <Broadcast agents={agents} />}
    </>
  )
}
