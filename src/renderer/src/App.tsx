import { useEffect } from 'react'
import { useStore } from './store'
import { Rail } from './components/Rail'
import { AgentHeader, WallHeader } from './components/Header'
import { Wall } from './components/Wall'
import { Welcome } from './components/Welcome'
import { NewAgentDialog } from './components/NewAgent'
import { SettingsDialog } from './components/Settings'
import { ChatView } from './components/chat'
import { TeamStrip } from './components/TeamStrip'
import { inOrder, teamId } from './lib/team'

export function App() {
  const ready = useStore((s) => s.ready)
  const agents = useStore((s) => s.agents)
  const currentId = useStore((s) => s.currentId)
  const view = useStore((s) => s.settings.view)
  const wallTeam = useStore((s) => s.wallTeam)
  const dialog = useStore((s) => s.dialog)
  const { init, setDialog } = useStore.getState()

  useEffect(() => {
    void init()
  }, [init])

  // Tell main what is on screen, so those agents never go unread or notify.
  const visible = !ready ? '' : view === 'wall' ? agents.filter((a) => !wallTeam || teamId(a) === wallTeam).map((a) => a.id).join() : (currentId ?? '')
  useEffect(() => {
    if (ready) void window.loca.setVisible(visible ? visible.split(',') : [])
  }, [ready, visible])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!e.ctrlKey || e.altKey || e.shiftKey) return
      const s = useStore.getState()
      if (e.key === 'n') s.setDialog({ kind: 'new-agent' })
      else if (e.key === 'g') s.setView(s.settings.view === 'wall' ? 'focus' : 'wall')
      else if (/^[1-9]$/.test(e.key)) {
        const a = inOrder(s.agents)[Number(e.key) - 1]
        if (a) s.open(a.id)
      } else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  if (!ready) return <div className="drag h-full" />

  const current = agents.find((a) => a.id === currentId)
  return (
    <div className="flex h-full">
      <Rail />
      <main className="flex min-w-0 flex-1 flex-col">
        {agents.length === 0 ? (
          <Welcome />
        ) : view === 'wall' ? (
          <>
            <WallHeader />
            <Wall />
          </>
        ) : current ? (
          <>
            <AgentHeader agent={current} />
            <TeamStrip agent={current} />
            <div className="min-h-0 flex-1">
              <ChatView key={current.id} agentId={current.id} />
            </div>
          </>
        ) : null}
      </main>
      {dialog?.kind === 'new-agent' && <NewAgentDialog provider={dialog.provider} parentId={dialog.parentId} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'settings' && <SettingsDialog onClose={() => setDialog(null)} />}
    </div>
  )
}
