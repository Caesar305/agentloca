import { useStore } from '../store'
import { Mark } from './Eyes'
import { ProviderCards } from './Providers'

export function Welcome() {
  const providers = useStore((s) => s.providers)
  const setDialog = useStore((s) => s.setDialog)
  return (
    <div className="relative flex h-full flex-col items-center justify-center px-8 pb-16">
      <div className="drag absolute inset-x-0 top-0 h-12" />
      <Mark width={112} />
      <h1 className="mt-8 font-display text-4xl font-bold tracking-tight text-ink-300">Who are we putting to work?</h1>
      <p className="mt-3 max-w-md text-center text-ink-500">
        Pick a brain to make your first agent. Each one runs on the plan you already pay for and gets its own chat.
      </p>
      <div className="mt-8 w-full max-w-xl">
        <ProviderCards providers={providers} value={null} onPick={(provider) => setDialog({ kind: 'new-agent', provider })} />
      </div>
    </div>
  )
}
