import { RefreshCw } from 'lucide-react'
import type { UpdateState } from '@shared/types'
import { PROVIDER_META } from '@shared/types'
import { useStore } from '../store'
import { Eyes } from './Eyes'
import { ProviderAction, isReady, providerLine } from './Providers'
import { IconButton, Modal, Toggle } from './ui'

function updateLine({ status, version }: UpdateState): string {
  switch (status) {
    case 'off':
      return ''
    case 'checking':
      return 'Checking for updates'
    case 'current':
      return 'Up to date'
    case 'downloading':
      return `Downloading ${version}`
    case 'ready':
      return `${version} is ready and goes in when you close the app`
    case 'error':
      return 'Could not get updates. It tries again later.'
  }
}

export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const providers = useStore((s) => s.providers)
  const settings = useStore((s) => s.settings)
  const version = useStore((s) => s.version)
  const update = useStore((s) => s.update)
  return (
    <Modal title="Settings" onClose={onClose}>
      <div className="flex items-center justify-between">
        <h3 className="text-[13px] font-medium text-ink-300">Your plans</h3>
        <IconButton label="Check again" onClick={() => void window.loca.refreshProviders()}>
          <RefreshCw size={14} />
        </IconButton>
      </div>
      <ul className="mt-1 divide-y divide-ink-700/20 rounded-xl border border-ink-700/30 bg-ink-950">
        {providers.map((p) => (
          <li key={p.id} className="flex items-center gap-4 px-4 py-3">
            <Eyes provider={p.id} seed={p.id} mood={isReady(p) ? 'unread' : 'off'} />
            <div className="min-w-0 flex-1">
              <div className="font-display text-[15px] font-semibold text-ink-300">{PROVIDER_META[p.id].name}</div>
              <div className="truncate text-xs text-ink-600">
                {providerLine(p)}
                {p.version && `, CLI ${p.version}`}
              </div>
              {p.error && <div className="mt-0.5 text-xs text-bad">{p.error}</div>}
            </div>
            <ProviderAction p={p} />
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-ink-600">
        Sign-in happens in each company's own tool. AgentLoca never sees your password or tokens.
      </p>

      <div className="-mx-2 mt-5 space-y-1">
        <Toggle
          checked={settings.subscriptionOnly}
          onChange={(subscriptionOnly) => void window.loca.updateSettings({ subscriptionOnly })}
          label="Only use my subscriptions"
          hint="Hides any API keys on this PC from the agents, so nothing gets billed per use."
        />
        <Toggle
          checked={settings.notify}
          onChange={(notify) => void window.loca.updateSettings({ notify })}
          label="Notify me"
          hint="When an agent finishes or needs you and you're looking at something else."
        />
      </div>
      <div className="mt-4 flex h-7 items-center gap-3 text-xs text-ink-600">
        <span role="status" className="min-w-0 flex-1 truncate">
          AgentLoca {version}
          {update.status !== 'off' && `. ${updateLine(update)}`}
        </span>
        {(update.status === 'current' || update.status === 'error') && (
          <button
            type="button"
            onClick={() => void window.loca.checkForUpdate()}
            className="h-7 rounded-md px-2 font-medium text-teal-400 hover:bg-ink-800"
          >
            Check for updates
          </button>
        )}
        {update.status === 'ready' && (
          <button
            type="button"
            onClick={() => void window.loca.installUpdate()}
            className="h-7 rounded-md px-2 font-medium text-teal-400 hover:bg-ink-800"
          >
            Restart now
          </button>
        )}
      </div>
    </Modal>
  )
}
