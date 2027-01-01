import { useState } from 'react'
import clsx from 'clsx'
import {
  Folder,
  FolderInput,
  FolderOpen,
  LayoutGrid,
  MessageSquare,
  MoreHorizontal,
  RotateCcw,
  Trash2,
  UserMinus,
  UserPlus,
  Users
} from 'lucide-react'
import type { AgentView } from '@shared/types'
import { PROVIDER_META } from '@shared/types'
import { MAX_TEAM } from '@shared/types'
import { useStore } from '../store'
import { subsOf, teamId } from '../lib/team'
import { folderName } from '../lib/folders'
import { Eyes, moodOf } from './Eyes'
import { Button, Confirm, Menu, Modal } from './ui'

/** Room for the native window buttons drawn over the top right corner. */
const CONTROLS = 'mr-[138px]'

function ViewSwitch() {
  const view = useStore((s) => s.settings.view)
  const setView = useStore((s) => s.setView)
  const opts = [
    { id: 'focus', label: 'Chat', icon: MessageSquare },
    { id: 'wall', label: 'Wall', icon: LayoutGrid }
  ] as const
  return (
    <div className={clsx('no-drag flex rounded-lg bg-ink-900 p-0.5', CONTROLS)} role="group" aria-label="View" title="Ctrl G">
      {opts.map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          type="button"
          aria-pressed={view === id}
          onClick={() => setView(id)}
          className={clsx(
            'flex h-6 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium',
            view === id ? 'bg-ink-800 text-ink-300' : 'text-ink-600 hover:text-ink-300'
          )}
        >
          <Icon size={13} /> {label}
        </button>
      ))}
    </div>
  )
}

export function EditableName({ agent, className }: { agent: AgentView; className?: string }) {
  const [editing, setEditing] = useState(false)
  const save = (v: string): void => {
    setEditing(false)
    const name = v.trim()
    if (name && name !== agent.name) void window.loca.updateAgent(agent.id, { name })
  }
  if (!editing)
    return (
      <button
        type="button"
        title="Rename"
        onClick={() => setEditing(true)}
        className={clsx('no-drag truncate rounded-md font-display font-semibold text-ink-300 hover:text-white', className)}
      >
        {agent.name}
      </button>
    )
  return (
    <input
      autoFocus
      aria-label="Agent name"
      defaultValue={agent.name}
      maxLength={40}
      onFocus={(e) => e.target.select()}
      onBlur={(e) => save(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
        if (e.key === 'Escape') setEditing(false)
      }}
      className={clsx('no-drag w-44 rounded-md bg-ink-800 px-1.5 font-display font-semibold text-ink-300 outline-none', className)}
    />
  )
}

export function AgentMenu({ agent }: { agent: AgentView }) {
  const [confirm, setConfirm] = useState<null | 'clear' | 'remove' | 'join'>(null)
  const agents = useStore((s) => s.agents)
  const subs = subsOf(agents, agent.id)
  const leads = agents.filter((a) => a.id !== agent.id && !a.parentId && subsOf(agents, a.id).length < MAX_TEAM)
  const addSub = (): void => useStore.getState().setDialog({ kind: 'new-agent', parentId: agent.id })
  const changeFolder = async (): Promise<void> => {
    const cwd = await window.loca.pickFolder(agent.cwd)
    if (cwd) await window.loca.updateAgent(agent.id, { cwd })
  }
  return (
    <span className="no-drag">
      <Menu
        label={`More for ${agent.name}`}
        trigger={<MoreHorizontal size={16} />}
        items={[
          ...(!agent.parentId && subs.length < MAX_TEAM
            ? [{ label: 'Add a sub-agent', icon: <UserPlus size={14} />, onSelect: addSub }]
            : []),
          ...(!agent.parentId && !subs.length && leads.length
            ? [{ label: 'Join a team', icon: <Users size={14} />, onSelect: () => setConfirm('join') }]
            : []),
          ...(agent.parentId
            ? [
                {
                  label: 'Leave the team',
                  icon: <UserMinus size={14} />,
                  onSelect: () => void window.loca.updateAgent(agent.id, { parentId: null })
                }
              ]
            : []),
          { label: 'Start fresh', icon: <RotateCcw size={14} />, onSelect: () => setConfirm('clear') },
          { label: 'Change folder', icon: <FolderInput size={14} />, onSelect: () => void changeFolder() },
          { label: 'Open folder', icon: <FolderOpen size={14} />, onSelect: () => void window.loca.openFolder(agent.id) },
          { label: 'Remove agent', icon: <Trash2 size={14} />, danger: true, onSelect: () => setConfirm('remove') }
        ]}
      />
      {confirm === 'clear' && (
        <Confirm
          title={`Start fresh with ${agent.name}?`}
          body="This clears the chat and the agent forgets the conversation. Files it changed stay as they are."
          action="Clear chat"
          onConfirm={() => void window.loca.clearChat(agent.id)}
          onClose={() => setConfirm(null)}
        />
      )}
      {confirm === 'remove' && (
        <Confirm
          title={`Remove ${agent.name}?`}
          body={`This stops the agent and deletes its chat from AgentLoca. Files it changed stay as they are.${
            subs.length ? ` ${subs.length > 8 ? `Its ${subs.length} agents` : subs.map((a) => a.name).join(', ')} will carry on without a lead.` : ''
          }`}
          action="Remove agent"
          onConfirm={() => void window.loca.removeAgent(agent.id)}
          onClose={() => setConfirm(null)}
        />
      )}
      {confirm === 'join' && (
        <Modal title={`Who does ${agent.name} work for?`} onClose={() => setConfirm(null)} width={420}>
          <div className="space-y-1.5">
            {leads.map((l) => (
              <Button
                key={l.id}
                variant="outline"
                className="h-11 w-full !justify-start gap-3"
                onClick={() => {
                  void window.loca.updateAgent(agent.id, { parentId: l.id })
                  setConfirm(null)
                }}
              >
                <Eyes provider={l.provider} mood={moodOf(l)} seed={l.id} width={28} />
                <span className="font-display font-semibold">{l.name}</span>
                <span className="text-xs text-ink-600">{PROVIDER_META[l.provider].name}</span>
              </Button>
            ))}
          </div>
        </Modal>
      )}
    </span>
  )
}

export function AgentHeader({ agent }: { agent: AgentView }) {
  return (
    <header className="drag flex h-12 flex-shrink-0 items-center gap-3 border-b border-ink-700/25 pl-5">
      <Eyes provider={agent.provider} mood={moodOf(agent)} seed={agent.id} width={30} />
      <EditableName agent={agent} className="text-base" />
      <span className="text-xs text-ink-600">{PROVIDER_META[agent.provider].name}</span>
      <button
        type="button"
        title={agent.cwd}
        onClick={() => void window.loca.openFolder(agent.id)}
        className="no-drag flex h-6 min-w-0 items-center gap-1.5 rounded-md px-1.5 text-xs text-ink-500 hover:bg-ink-850 hover:text-ink-300"
      >
        <Folder size={13} className="flex-shrink-0" />
        <span className="truncate">{folderName(agent.cwd)}</span>
      </button>
      <span className="flex-1" />
      <AgentMenu agent={agent} />
      <ViewSwitch />
    </header>
  )
}

export function WallHeader() {
  const all = useStore((s) => s.agents)
  const wallTeam = useStore((s) => s.wallTeam)
  const leads = all.filter((a) => subsOf(all, a.id).length > 0)
  const agents = all.filter((a) => !wallTeam || teamId(a) === wallTeam)
  const tab = (id: string | null, label: string): React.ReactNode => (
    <button
      key={id ?? 'all'}
      type="button"
      aria-pressed={wallTeam === id}
      onClick={() => useStore.setState({ wallTeam: id })}
      className={clsx(
        'no-drag h-7 rounded-md px-2 font-display text-[15px] font-semibold',
        wallTeam === id ? 'text-ink-300' : 'text-ink-600 hover:text-ink-300'
      )}
    >
      {label}
    </button>
  )
  const working = agents.filter((a) => a.status === 'working').length
  const waiting = agents.filter((a) => a.approvals.length > 0).length
  return (
    <header className="drag flex h-12 flex-shrink-0 items-center gap-4 pl-5 text-[13px]">
      <div role="group" aria-label="Show" className="-ml-2 flex items-center">
        {tab(null, 'Everyone')}
        {leads.map((l) => tab(l.id, `${l.name}'s team`))}
      </div>
      {(working > 0 || waiting === 0) && <span className="text-ink-600">{working ? `${working} working` : 'All quiet'}</span>}
      {waiting > 0 && <span className="text-wait">{waiting === 1 ? '1 needs you' : `${waiting} need you`}</span>}
      <span className="flex-1" />
      <ViewSwitch />
    </header>
  )
}
