import { useMemo, useState } from 'react'
import { FolderOpen } from 'lucide-react'
import type { Autonomy, ProviderId } from '@shared/types'
import { MAX_TEAM, PROVIDER_META } from '@shared/types'
import { useStore } from '../store'
import { folderName, sameFolder } from '../lib/folders'
import { freshName } from '../lib/names'
import { subsOf } from '../lib/team'
import { Picker } from './Picker'
import { CONTROL_OPTIONS, autonomyOptions } from './chat/Composer'
import { ProviderCards, isReady } from './Providers'
import { Button, Field, Modal, inputClass } from './ui'

const DEFAULT = '__default__'

export function NewAgentDialog({
  provider: preset,
  parentId: presetParent,
  onClose
}: {
  provider?: ProviderId
  parentId?: string
  onClose: () => void
}) {
  const providers = useStore((s) => s.providers)
  const agents = useStore((s) => s.agents)
  const settings = useStore((s) => s.settings)
  const homeDir = useStore((s) => s.homeDir)

  const [provider, setProvider] = useState<ProviderId>(preset ?? settings.lastProvider)
  const [name, setName] = useState(() => freshName(agents.map((a) => a.name)))
  const [parentId, setParentId] = useState<string | null>(presetParent ?? null)
  const lead = agents.find((a) => a.id === parentId)
  const leads = agents.filter((a) => !a.parentId && subsOf(agents, a.id).length < MAX_TEAM)
  const [cwd, setCwd] = useState(lead?.cwd ?? settings.recentCwds[0] ?? homeDir)
  const [model, setModel] = useState<string | null>(settings.lastModel[provider] ?? null)
  const [effort, setEffort] = useState<string | null>(settings.lastEffort[provider] ?? null)
  const [autonomy, setAutonomy] = useState<Autonomy>(lead?.autonomy ?? settings.lastAutonomy)
  const [control, setControl] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const p = providers.find((x) => x.id === provider)
  const ready = isReady(p)
  const picked = p?.models.find((m) => m.id === model) ?? p?.models.find((m) => m.isDefault) ?? p?.models[0]
  const efforts = picked?.efforts ?? []
  const roommates = agents.filter((a) => sameFolder(a.cwd, cwd))
  const recents = useMemo(() => settings.recentCwds.filter((c) => !sameFolder(c, cwd)).slice(0, 4), [settings.recentCwds, cwd])

  const choose = (id: ProviderId): void => {
    setProvider(id)
    setModel(settings.lastModel[id] ?? null)
    setEffort(settings.lastEffort[id] ?? null)
  }

  const create = async (): Promise<void> => {
    if (!ready || busy) return
    setBusy(true)
    try {
      const a = await window.loca.createAgent({
        name: name.trim() || freshName(agents.map((x) => x.name)),
        provider,
        cwd,
        model: model && p?.models.some((m) => m.id === model) ? model : null,
        effort: effort && efforts.includes(effort) ? effort : null,
        autonomy,
        control,
        parentId
      })
      useStore.setState((s) => (s.agents.some((x) => x.id === a.id) ? {} : { agents: [...s.agents, a] }))
      onClose()
      useStore.getState().open(a.id)
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e))
      setBusy(false)
    }
  }

  return (
    <Modal title={lead ? `New sub-agent for ${lead.name}` : 'New agent'} onClose={onClose} width={620}>
      <form
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault()
          void create()
        }}
      >
        <ProviderCards providers={providers} value={provider} onPick={choose} />

        <div className="grid grid-cols-[200px_1fr] gap-4">
          <Field label="Name">
            <input
              data-autofocus
              aria-label="Name"
              className={inputClass}
              value={name}
              maxLength={40}
              onFocus={(e) => e.target.select()}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field
            label="Works in"
            hint={
              roommates.length > 0
                ? `${roommates.length > 8 ? `${roommates.length} agents` : roommates.map((a) => a.name).join(', ')} ${roommates.length === 1 ? 'works' : 'work'} here too, so they can edit the same files.`
                : undefined
            }
          >
            <button
              type="button"
              title={cwd}
              onClick={async () => {
                const dir = await window.loca.pickFolder(cwd)
                if (dir) setCwd(dir)
              }}
              className={`${inputClass} flex items-center gap-2 text-left hover:border-ink-700`}
            >
              <FolderOpen size={14} className="flex-shrink-0 text-ink-600" />
              <span className="truncate">{cwd}</span>
            </button>
            {recents.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {recents.map((c) => (
                  <button
                    key={c}
                    type="button"
                    title={c}
                    onClick={() => setCwd(c)}
                    className="h-6 max-w-40 truncate rounded-md bg-ink-800 px-2 text-xs text-ink-400 hover:text-ink-300"
                  >
                    {folderName(c)}
                  </button>
                ))}
              </div>
            )}
          </Field>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {leads.length > 0 && (
            <Picker
              label="Works for"
              value={parentId ?? DEFAULT}
              options={[
                { id: DEFAULT, label: 'On its own', hint: 'Can still bring in its own sub-agents' },
                ...leads.map((l) => ({ id: l.id, label: `Works for ${l.name}`, hint: 'Reports back and can message the team' }))
              ]}
              onChange={(v) => setParentId(v === DEFAULT ? null : v)}
            />
          )}
          <Picker
            label="Model"
            value={picked?.id ?? DEFAULT}
            options={
              p?.models.length
                ? p.models.map((m) => ({ id: m.id, label: m.label, hint: m.hint, section: m.older ? 'Older' : undefined }))
                : [{ id: DEFAULT, label: 'Default model' }]
            }
            onChange={(v) => setModel(v === DEFAULT ? null : v)}
          />
          {efforts.length > 0 && (
            <Picker
              label="Thinking"
              value={effort && efforts.includes(effort) ? effort : DEFAULT}
              options={[
                { id: DEFAULT, label: 'Default thinking' },
                ...efforts.map((e) => ({ id: e, label: `${e[0].toUpperCase()}${e.slice(1)} thinking` }))
              ]}
              onChange={(v) => setEffort(v === DEFAULT ? null : v)}
            />
          )}
          <Picker
            label="How much it can do alone"
            value={autonomy}
            options={autonomyOptions(provider)}
            onChange={(v) => setAutonomy(v as Autonomy)}
          />
          <Picker
            label="Screen, mouse and keyboard"
            value={control ? 'on' : 'off'}
            options={CONTROL_OPTIONS}
            onChange={(v) => setControl(v === 'on')}
          />
        </div>

        {error && <p className="text-[13px] text-bad">{error}</p>}
        <div className="flex items-center justify-end gap-3">
          {!ready && p?.auth !== 'checking' && (
            <span className="text-xs text-ink-500">
              {p?.installed ? 'Sign in to' : 'Install'} {PROVIDER_META[provider].name} first
            </span>
          )}
          <Button type="submit" disabled={!ready || busy}>
            Put {name.trim() || 'it'} to work
          </Button>
        </div>
      </form>
    </Modal>
  )
}
