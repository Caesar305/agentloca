import { useState } from 'react'
import type { AgentView } from '@shared/types'
import { useAgent, useStore } from '@/store'
import { ApprovalCard } from './ApprovalCard'
import { Composer } from './Composer'
import { attachFiles } from './files'
import { Transcript } from './Transcript'

const STARTERS = [
  { label: 'Explain this project', text: 'Give me a tour of this project: what it does, how it is laid out, and how to run it.' },
  { label: 'Find a bug', text: 'Look for a real bug in this code. Show me where it is and how you would fix it before changing anything.' },
  { label: 'Review my changes', text: 'Review my uncommitted changes. Tell me what could break and what you would change.' },
  { label: 'Plan a feature', text: 'I want to add a feature. Ask me what you need to know, then write a short plan before touching any code.\n\nThe feature: ' }
]

function Empty({ agent }: { agent: AgentView }) {
  const setDraft = useStore((s) => s.setDraft)
  const folder = agent.cwd.split(/[\\/]/).filter(Boolean).pop() ?? agent.cwd
  return (
    <div className="grid min-h-0 flex-1 place-items-center overflow-y-auto px-6">
      <div className="w-full max-w-[460px] py-8">
        <h2 className="font-display text-2xl font-semibold text-ink-300">What should {agent.name} do?</h2>
        <p className="mt-1 text-ink-500">
          Working in <span className="font-mono text-[13px] text-ink-400">{folder}</span>. Type below, or start with one of
          these.
        </p>
        <div className="mt-5 divide-y divide-ink-700/25 border-y border-ink-700/25">
          {STARTERS.map((s) => (
            <button
              key={s.label}
              type="button"
              onClick={() => {
                setDraft(agent.id, { text: s.text })
                requestAnimationFrame(() => {
                  const box = document.querySelector<HTMLTextAreaElement>('[data-chat] textarea')
                  box?.focus()
                  box?.setSelectionRange(s.text.length, s.text.length)
                })
              }}
              className="block w-full px-1 py-2 text-left text-teal-400 hover:bg-ink-900"
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

function Chat({ agent }: { agent: AgentView }) {
  const blank = useStore((s) => s.items[agent.id]?.length === 0)
  const [error, setError] = useState<string | null>(null)
  return (
    <div
      data-chat
      className="flex h-full min-h-0 flex-1 flex-col"
      onDragOver={(e) => e.dataTransfer.types.includes('Files') && e.preventDefault()}
      onDrop={(e) => {
        if (e.dataTransfer.files.length === 0) return
        e.preventDefault()
        setError(null)
        attachFiles(agent.id, [...e.dataTransfer.files]).catch((err: Error) => setError(err.message))
      }}
    >
      {blank && agent.status === 'idle' ? <Empty agent={agent} /> : <Transcript agentId={agent.id} />}
      <div className="mx-auto w-full max-w-[808px] shrink-0 space-y-2 px-6 pb-4 pt-1">
        {agent.approvals.map((r) => (
          <ApprovalCard key={r.id} agentId={agent.id} req={r} />
        ))}
        {error && (
          <p role="alert" className="text-[13px] text-bad">
            Couldn't attach that: {error}
          </p>
        )}
        <Composer agentId={agent.id} />
      </div>
    </div>
  )
}

/** One agent's chat, full size. Keyed so scroll and focus start fresh per agent. */
export function ChatView({ agentId }: { agentId: string }) {
  const agent = useAgent(agentId)
  return agent ? <Chat key={agentId} agent={agent} /> : null
}
