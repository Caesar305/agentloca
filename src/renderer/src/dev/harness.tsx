/** Chat components alone against the mock: /src/dev/harness.html?agent=a-nova
 *  Add &tiles=1 for 420px compact tiles. Dev only, never bundled. */
import { createRoot } from 'react-dom/client'
import '../index.css'
import { ApprovalCard, ChatView, Composer, Transcript } from '../components/chat'
import { useStore } from '../store'
import { installMock } from './mock'

const q = new URLSearchParams(location.search)
installMock()
Object.assign(window, { store: useStore })

function Harness() {
  const { ready, currentId, agents } = useStore()
  if (!ready) return null
  if (!q.has('tiles')) return <div className="flex h-full">{currentId && <ChatView agentId={currentId} />}</div>
  return (
    <div className="flex h-full flex-wrap gap-3 p-3">
      {agents.map((a) => (
        <div key={a.id} className="flex h-[430px] w-[420px] flex-col rounded-xl border border-ink-700/25">
          <Transcript agentId={a.id} compact />
          <div className="space-y-2 p-2">
            {a.approvals.map((r) => (
              <ApprovalCard key={r.id} agentId={a.id} req={r} compact />
            ))}
            <Composer agentId={a.id} compact />
          </div>
        </div>
      ))}
    </div>
  )
}

void useStore.getState().init().then(() => {
  const id = q.get('agent')
  if (id) useStore.setState({ currentId: id })
  createRoot(document.getElementById('root')!).render(<Harness />)
})
