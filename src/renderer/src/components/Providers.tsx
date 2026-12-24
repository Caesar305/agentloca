import clsx from 'clsx'
import type { ProviderId, ProviderState } from '@shared/types'
import { PROVIDER_META } from '@shared/types'
import { Eyes } from './Eyes'
import { Button } from './ui'

export const isReady = (p: ProviderState | undefined): boolean => !!p?.installed && p.auth === 'in'

export function providerLine(p: ProviderState): string {
  if (p.auth === 'checking') return 'Checking'
  if (!p.installed) return `Works with ${PROVIDER_META[p.id].plan}`
  if (p.auth === 'out') return 'Installed, not signed in'
  return p.plan ?? 'Connected'
}

/** Install or sign in. Both hand off to the vendor's own tool in a terminal. */
export function ProviderAction({ p, variant = 'outline' }: { p: ProviderState; variant?: 'primary' | 'outline' }) {
  if (p.auth === 'checking' || isReady(p)) return null
  return p.installed ? (
    <Button variant={variant} onClick={() => void window.loca.connectProvider(p.id)}>
      Sign in
    </Button>
  ) : (
    <Button variant={variant} onClick={() => void window.loca.installProvider(p.id)}>
      Install
    </Button>
  )
}

/** The three brains, side by side. */
export function ProviderCards({
  providers,
  value,
  onPick
}: {
  providers: ProviderState[]
  value: ProviderId | null
  onPick: (id: ProviderId) => void
}) {
  return (
    <div className="grid grid-cols-3 gap-2.5" role="group" aria-label="Brain">
      {providers.map((p) => {
        const ready = isReady(p)
        const on = value === p.id
        return (
          <div
            key={p.id}
            className={clsx(
              'relative flex flex-col items-center rounded-xl border px-3 pt-5 pb-4 text-center transition-colors',
              on ? 'border-teal-500 bg-ink-850' : 'border-ink-700/40 bg-ink-950 hover:border-ink-700'
            )}
          >
            <Eyes provider={p.id} seed={p.id} width={48} mood={!ready ? 'off' : on ? 'unread' : 'idle'} />
            <button
              type="button"
              aria-pressed={on}
              onClick={() => onPick(p.id)}
              className="mt-3 rounded font-display text-[15px] font-semibold text-ink-300 after:absolute after:inset-0 after:rounded-xl"
            >
              {PROVIDER_META[p.id].name}
            </button>
            <span className="mt-0.5 text-xs text-ink-600">{providerLine(p)}</span>
            {!ready && p.auth !== 'checking' && (
              <span className="relative z-10 mt-3">
                <ProviderAction p={p} />
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}
