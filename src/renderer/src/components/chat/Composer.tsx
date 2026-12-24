import { useEffect, useRef, useState } from 'react'
import { ArrowUp, ListPlus, Paperclip, Square, X } from 'lucide-react'
import clsx from 'clsx'
import type { AgentView, Autonomy, ProviderState } from '@shared/types'
import { AUTONOMY_META, PROVIDER_META } from '@shared/types'
import { useAgent, useDraft, useProvider, useStore } from '@/store'
import { Picker, type PickerOption } from '../Picker'
import { attachFiles, imageSrc } from './files'

const EFFORT: Record<string, string> = { xhigh: 'Extra high' }
const effortLabel = (e: string): string => EFFORT[e] ?? e.charAt(0).toUpperCase() + e.slice(1)

const GEMINI_ASK = "Gemini's CLI can't ask from here, so it only reads and plans"

export function autonomyOptions(provider: AgentView['provider']): PickerOption[] {
  return (Object.keys(AUTONOMY_META) as Autonomy[]).map((id) => ({
    id,
    label: AUTONOMY_META[id].label,
    hint: provider === 'google' && id === 'ask' ? GEMINI_ASK : AUTONOMY_META[id].hint,
    danger: id === 'full'
  }))
}

export const CONTROL_OPTIONS: PickerOption[] = [
  { id: 'off', label: 'No screen control', hint: 'Works with files, commands and the web' },
  { id: 'on', label: 'Can use my computer', hint: 'Sees your screen and uses your mouse and keyboard. Ctrl Alt Esc stops it.', danger: true }
]

function Dials({ agent, provider }: { agent: AgentView; provider: ProviderState | undefined }) {
  const models = provider?.models ?? []
  const fallback = models.find((m) => m.isDefault) ?? models[0]
  const model = models.find((m) => m.id === agent.model) ?? (agent.model ? undefined : fallback)
  const efforts = model?.efforts ?? []
  const update = window.loca.updateAgent

  const modelOptions: PickerOption[] = [
    { id: '', label: 'Default model', hint: fallback && `Right now that is ${fallback.label}` },
    ...models.map((m) => ({ id: m.id, label: m.label, hint: m.hint, section: m.older ? 'Older' : undefined }))
  ]
  // A saved model the CLI no longer lists still has to show as what it is.
  if (agent.model && !models.some((m) => m.id === agent.model)) modelOptions.push({ id: agent.model, label: agent.model })

  return (
    <>
      <Picker
        label="Model"
        value={agent.model ?? ''}
        options={modelOptions}
        onChange={(id) => {
          const next = models.find((m) => m.id === id) ?? fallback
          const keep = !agent.effort || next?.efforts.includes(agent.effort)
          void update(agent.id, { model: id || null, ...(keep ? {} : { effort: null }) })
        }}
      />
      {efforts.length > 0 && (
        <Picker
          label="Thinking"
          value={agent.effort ?? ''}
          options={[
            {
              id: '',
              label: 'Default thinking',
              hint: model?.defaultEffort && `Right now that is ${effortLabel(model.defaultEffort).toLowerCase()}`
            },
            ...efforts.map((e) => ({ id: e, label: effortLabel(e) }))
          ]}
          onChange={(id) => void update(agent.id, { effort: id || null })}
        />
      )}
      <Picker
        label="Permissions"
        value={agent.autonomy}
        options={autonomyOptions(agent.provider)}
        onChange={(id) => void update(agent.id, { autonomy: id as Autonomy })}
      />
      <Picker
        label="Screen, mouse and keyboard"
        value={agent.control ? 'on' : 'off'}
        options={CONTROL_OPTIONS}
        onChange={(id) => void update(agent.id, { control: id === 'on' })}
      />
    </>
  )
}

function Connect({ provider }: { provider: ProviderState }) {
  const { name } = PROVIDER_META[provider.id]
  const [opened, setOpened] = useState(false)
  if (provider.auth === 'checking' || (provider.installed && provider.auth === 'in')) return null
  const act = provider.installed ? window.loca.connectProvider : window.loca.installProvider
  return (
    <div className="mb-2 flex items-center gap-3 rounded-lg border border-ink-700/25 bg-ink-900 px-3 py-1.5 text-[13px]">
      <span className="min-w-0 flex-1">
        {opened
          ? 'Finish in the terminal that opened, then come back.'
          : provider.installed
            ? `${name} is signed out.`
            : `${name} isn't installed yet.`}
      </span>
      <button
        type="button"
        onClick={() => {
          setOpened(true)
          void act(provider.id)
        }}
        className="shrink-0 text-teal-400 hover:underline"
      >
        {provider.installed ? 'Sign in' : 'Install'}
      </button>
    </div>
  )
}

export function Composer({ agentId, compact = false }: { agentId: string; compact?: boolean }) {
  const agent = useAgent(agentId)
  const provider = useProvider(agent?.provider ?? 'claude')
  const draft = useDraft(agentId)
  const setDraft = useStore((s) => s.setDraft)
  const box = useRef<HTMLTextAreaElement>(null)
  const file = useRef<HTMLInputElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [over, setOver] = useState(false)

  useEffect(() => {
    setError(null)
    const el = box.current
    if (compact || !el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
    el.scrollTop = el.scrollHeight
  }, [agentId, compact])

  if (!agent) return null
  const busy = agent.status === 'working' || agent.status === 'needs-you'
  const steers = agent.provider !== 'google'
  const empty = !draft.text.trim() && draft.images.length === 0
  const sendLabel = !busy ? 'Send' : steers ? 'Add to this turn' : 'Queue for next turn'

  const attach = (files: File[]): void => {
    if (files.length === 0) return
    attachFiles(agentId, files).catch((err: Error) => setError(`Couldn't attach that: ${err.message}`))
    if (!compact) box.current?.focus()
  }
  const send = async (): Promise<void> => {
    if (empty) return
    const sent = draft
    setError(null)
    setDraft(agentId, { text: '', images: [] })
    try {
      await window.loca.send(agentId, sent.text.trim(), sent.images)
    } catch (err) {
      // Put it back, in front of anything typed since.
      const now = useStore.getState().drafts[agentId]
      setDraft(agentId, {
        text: [sent.text, now?.text].filter(Boolean).join('\n\n'),
        images: [...sent.images, ...(now?.images ?? [])]
      })
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const stop = busy && (
    <button
      type="button"
      onClick={() => void window.loca.stop(agentId)}
      title="Stop"
      aria-label={`Stop ${agent.name}`}
      className="grid size-7 shrink-0 place-items-center rounded-md bg-bad/15 text-bad hover:bg-bad/25"
    >
      <Square size={12} fill="currentColor" aria-hidden />
    </button>
  )
  const submit = (
    <button
      type="button"
      onClick={() => void send()}
      disabled={empty}
      title={sendLabel}
      aria-label={sendLabel}
      className="grid size-7 shrink-0 place-items-center rounded-md bg-teal-600 text-white hover:bg-teal-500 disabled:bg-ink-800 disabled:text-ink-600"
    >
      {busy && !steers ? <ListPlus size={15} aria-hidden /> : <ArrowUp size={15} aria-hidden />}
    </button>
  )

  return (
    <div>
      {provider && <Connect provider={provider} />}
      {agent.queue.length > 0 && (
        <ul className="mb-2 space-y-1" aria-label="Queued messages">
          {agent.queue.map((q) => (
            <li
              key={q.id}
              className="flex items-center gap-2 rounded-lg border border-ink-700/25 bg-ink-900 py-1 pl-3 pr-1 text-[13px]"
            >
              <span className="shrink-0 text-ink-600">{q.from ? `From ${q.from.name}` : 'Up next'}</span>
              <span className="min-w-0 flex-1 truncate" title={q.text}>
                {q.text || `${q.images.length} image${q.images.length === 1 ? '' : 's'}`}
              </span>
              <button
                type="button"
                onClick={() => void window.loca.unqueue(agentId, q.id)}
                aria-label="Remove from queue"
                className="grid size-6 shrink-0 place-items-center rounded text-ink-600 hover:bg-ink-800 hover:text-ink-300"
              >
                <X size={13} aria-hidden />
              </button>
            </li>
          ))}
          {(agent.status === 'idle' || agent.status === 'error') && (
            <li className="flex items-center justify-between pl-3 text-[13px] text-ink-600">
              Goes out with your next message.
              <button
                type="button"
                onClick={() => void window.loca.send(agentId, '', [])}
                className="h-7 rounded-md px-2 font-medium text-teal-400 hover:bg-ink-800"
              >
                Send now
              </button>
            </li>
          )}
        </ul>
      )}

      <div
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes('Files')) return
          e.preventDefault()
          e.stopPropagation()
          setOver(true)
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false)
        }}
        onDrop={(e) => {
          setOver(false)
          if (e.dataTransfer.files.length === 0) return
          e.preventDefault()
          e.stopPropagation()
          attach([...e.dataTransfer.files])
        }}
        className={clsx(
          'border bg-ink-900 transition-colors focus-within:border-teal-500/70',
          over ? 'border-teal-500' : 'border-ink-700/40',
          compact ? 'flex items-end gap-1 rounded-lg p-1' : 'rounded-xl p-2'
        )}
      >
        <div className="min-w-0 flex-1">
          {draft.images.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-1.5 pb-1.5 pt-1">
              {draft.images.map((r) => (
                <div key={r.file} className="relative">
                  <img
                    src={imageSrc(r)}
                    alt="Attached image"
                    className={clsx('rounded-md border border-ink-700/40 object-cover', compact ? 'size-9' : 'size-14')}
                  />
                  <button
                    type="button"
                    onClick={() => setDraft(agentId, { images: draft.images.filter((x) => x.file !== r.file) })}
                    aria-label="Remove image"
                    className="absolute -right-1.5 -top-1.5 grid size-[18px] place-items-center rounded-full border border-ink-700/60 bg-ink-800 text-ink-400 hover:text-ink-300"
                  >
                    <X size={11} aria-hidden />
                  </button>
                </div>
              ))}
            </div>
          )}
          <textarea
            ref={box}
            rows={1}
            value={draft.text}
            onChange={(e) => setDraft(agentId, { text: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void send()
              }
            }}
            onPaste={(e) => {
              const files = [...e.clipboardData.files]
              if (files.length === 0) return
              e.preventDefault()
              attach(files)
            }}
            placeholder={busy ? (steers ? 'Add something while it works' : 'Queue the next message') : `Message ${agent.name}`}
            aria-label={`Message ${agent.name}`}
            className={clsx(
              'block w-full resize-none bg-transparent text-ink-300 [field-sizing:content] placeholder:text-ink-600 focus:outline-none',
              compact ? 'max-h-24 px-2 py-1 text-[13px]' : 'max-h-[40vh] min-h-11 px-2 py-1.5'
            )}
          />
        </div>
        {compact ? (
          <>
            {stop}
            {submit}
          </>
        ) : (
          <div className="mt-1 flex items-center gap-0.5">
            <input
              ref={file}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                attach([...(e.target.files ?? [])])
                e.target.value = ''
              }}
            />
            <button
              type="button"
              onClick={() => file.current?.click()}
              title="Add images or files"
              aria-label="Add images or files"
              className="grid size-7 shrink-0 place-items-center rounded-md text-ink-500 hover:bg-ink-800 hover:text-ink-300"
            >
              <Paperclip size={14} aria-hidden />
            </button>
            <Dials agent={agent} provider={provider} />
            <span className="ml-auto" />
            {agent.contextPct !== null && (
              <span
                className="shrink-0 px-2 text-xs tabular-nums text-ink-600"
                title="How much of the model's memory this chat uses"
              >
                {Math.round(agent.contextPct)}% context
              </span>
            )}
            <span className="flex shrink-0 gap-1.5">
              {stop}
              {submit}
            </span>
          </div>
        )}
      </div>
      {error && (
        <p role="alert" className="mt-1.5 px-1 text-[13px] text-bad">
          {error}
        </p>
      )}
      {!compact && agent.provider === 'google' && agent.autonomy === 'ask' && (
        <p className="mt-1.5 px-1 text-xs text-ink-600">{GEMINI_ASK}. Pick Auto-edit to let it change files.</p>
      )}
    </div>
  )
}
