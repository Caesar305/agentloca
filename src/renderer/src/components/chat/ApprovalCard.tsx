import { useEffect, useRef, useState } from 'react'
import { Check, ClipboardList, FilePen, type LucideIcon, MessageCircleQuestionMark, MousePointerClick, Terminal, Wrench } from 'lucide-react'
import clsx from 'clsx'
import type { ApprovalAnswer, ApprovalRequest, Question } from '@shared/types'
import { Diff } from './Diff'
import { Markdown } from './Markdown'

const ICON: Record<ApprovalRequest['kind'], LucideIcon> = {
  command: Terminal,
  edit: FilePen,
  tool: Wrench,
  plan: ClipboardList,
  question: MessageCircleQuestionMark,
  control: MousePointerClick
}

const primary =
  'rounded-md bg-teal-600 px-3 py-1 text-[13px] font-medium text-white hover:bg-teal-500 disabled:opacity-50 disabled:hover:bg-teal-600'
const quiet = 'rounded-md px-2.5 py-1 text-[13px] text-ink-400 hover:bg-ink-800 hover:text-ink-300 disabled:opacity-50'
const field =
  'min-w-0 flex-1 rounded-md border border-ink-700/60 bg-ink-900 px-2.5 py-1 text-[13px] text-ink-300 placeholder:text-ink-600 focus:border-teal-500 focus:outline-none'

/** Enter in the first moments is almost always meant for something else. */
const SETTLE_MS = 500

type Answers = Record<string, string[]>

function QuestionForm({
  questions,
  busy,
  onSubmit,
  onSkip
}: {
  questions: Question[]
  busy: boolean
  onSubmit: (a: Answers) => void
  onSkip: () => void
}) {
  const [picked, setPicked] = useState<Answers>({})
  const [typed, setTyped] = useState<Record<string, string>>({})
  // One plain question: the option is the answer, no second click.
  const oneTap = questions.length === 1 && !questions[0].multi

  const answerFor = (q: Question): string[] => {
    const other = typed[q.id]?.trim()
    if (q.multi) return [...(picked[q.id] ?? []), ...(other ? [other] : [])]
    return other ? [other] : (picked[q.id] ?? [])
  }
  const complete = questions.every((q) => answerFor(q).length > 0)
  const submit = (): void => {
    if (complete && !busy) onSubmit(Object.fromEntries(questions.map((q) => [q.id, answerFor(q)])))
  }
  const choose = (q: Question, label: string): void => {
    if (oneTap) return onSubmit({ [q.id]: [label] })
    if (!q.multi) setTyped((t) => ({ ...t, [q.id]: '' }))
    setPicked((p) => {
      const now = p[q.id] ?? []
      if (q.multi) return { ...p, [q.id]: now.includes(label) ? now.filter((l) => l !== label) : [...now, label] }
      return { ...p, [q.id]: [label] }
    })
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
      className="space-y-3.5"
    >
      {questions.map((q) => (
        <fieldset key={q.id} disabled={busy} className="min-w-0">
          <legend className="mb-1.5 text-ink-300">
            {q.question}
            {q.multi && <span className="ml-1.5 text-xs text-ink-600">Pick any</span>}
          </legend>
          <div className="flex flex-wrap gap-1.5">
            {q.options.map((o) => {
              const on = answerFor(q).includes(o.label)
              return (
                <button
                  key={o.label}
                  type="button"
                  aria-pressed={oneTap ? undefined : on}
                  onClick={() => choose(q, o.label)}
                  className={clsx(
                    'flex items-start gap-2 rounded-md border px-2.5 py-1.5 text-left text-[13px] transition-colors',
                    on
                      ? 'border-teal-500 bg-teal-500/10 text-ink-300'
                      : 'border-ink-700/40 bg-ink-900 text-ink-300 hover:border-teal-500/60 hover:bg-ink-850'
                  )}
                >
                  {on && <Check size={14} aria-hidden className="mt-[3px] shrink-0 text-teal-400" />}
                  <span>
                    {o.label}
                    {o.description && <span className="block text-xs text-ink-600">{o.description}</span>}
                  </span>
                </button>
              )
            })}
          </div>
          {(q.allowOther || q.options.length === 0) && (
            <div className={clsx('flex', q.options.length > 0 && 'mt-1.5')}>
              <input
                value={typed[q.id] ?? ''}
                onChange={(e) => setTyped((t) => ({ ...t, [q.id]: e.target.value }))}
                placeholder={q.options.length ? 'Something else' : 'Your answer'}
                aria-label={`Your own answer: ${q.question}`}
                className={field}
              />
            </div>
          )}
        </fieldset>
      ))}
      <div className="flex items-center gap-1.5">
        {(!oneTap || questions[0].allowOther || questions[0].options.length === 0) && (
          <button type="submit" disabled={!complete || busy} className={primary}>
            Send answer
          </button>
        )}
        <button type="button" disabled={busy} onClick={onSkip} className={quiet}>
          Skip
        </button>
      </div>
    </form>
  )
}

export function ApprovalCard({
  agentId,
  req,
  compact = false
}: {
  agentId: string
  req: ApprovalRequest
  compact?: boolean
}) {
  const card = useRef<HTMLElement>(null)
  const born = useRef(performance.now())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [redirect, setRedirect] = useState<string | null>(null)
  const Icon = ICON[req.kind]
  const plan = req.kind === 'plan'

  // Ready for Enter/Esc, but never at the cost of someone's typing.
  useEffect(() => {
    if (!compact && document.activeElement === document.body) card.current?.focus({ preventScroll: true })
  }, [compact])

  const answer = async (a: ApprovalAnswer): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await window.loca.answer(agentId, req.id, a)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }
  const deny = (): void => void answer({ decision: 'deny', message: redirect?.trim() || undefined })

  return (
    <section
      ref={card}
      tabIndex={0}
      aria-label={`Needs you: ${req.title}`}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || req.kind === 'question') return
        if (e.key === 'Enter' && !e.repeat && performance.now() - born.current > SETTLE_MS) {
          e.preventDefault()
          void answer({ decision: 'allow' })
        } else if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          deny()
        }
      }}
      className={clsx(
        'group/card rounded-xl border border-wait/45 bg-ink-900 focus-visible:outline-wait',
        compact ? 'p-2.5 text-[13px]' : 'p-3.5'
      )}
    >
      <header className="flex items-center gap-2 text-wait">
        <Icon size={15} aria-hidden className="shrink-0" />
        <h3 className="truncate font-medium">{req.title}</h3>
        {req.kind !== 'question' && !compact && (
          <span className="ml-auto hidden shrink-0 text-xs text-ink-600 group-focus/card:inline">
            Enter to allow, Esc to deny
          </span>
        )}
      </header>
      {req.reason && <p className="selectable mt-1 text-[13px] text-ink-500">{req.reason}</p>}

      {req.kind === 'question' && req.questions ? (
        <div className={clsx('mt-2.5', compact && 'max-h-72 overflow-y-auto')}>
          <QuestionForm
            questions={req.questions}
            busy={busy}
            onSubmit={(answers) => void answer({ decision: 'allow', answers })}
            onSkip={deny}
          />
        </div>
      ) : (
        <>
          {plan ? (
            <div
              tabIndex={0}
              aria-label="Plan"
              className={clsx(
                'mt-2.5 overflow-y-auto rounded-lg border border-ink-700/25 bg-ink-950 px-3.5 py-2.5',
                compact ? 'max-h-48' : 'max-h-[45vh]'
              )}
            >
              <Markdown text={req.body} />
            </div>
          ) : (
            <div className="mt-2.5 divide-y divide-ink-700/25 overflow-hidden rounded-lg border border-ink-700/25 bg-ink-950 empty:hidden">
              {req.body && (
                <pre
                  tabIndex={0}
                  className={clsx(
                    'overflow-auto whitespace-pre-wrap px-3 py-2 font-mono text-[12.5px] leading-relaxed text-ink-300 [overflow-wrap:anywhere]',
                    compact ? 'max-h-32' : 'max-h-64'
                  )}
                >
                  {req.body}
                </pre>
              )}
              {req.diff && <Diff text={req.diff} />}
            </div>
          )}

          {redirect === null ? (
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
              <button type="button" disabled={busy} onClick={() => void answer({ decision: 'allow' })} className={primary}>
                {plan ? 'Approve' : 'Allow'}
              </button>
              {req.kind === 'control' && <span className="order-last basis-full text-xs text-ink-600">Ctrl Alt Esc stops it at any time.</span>}
              {req.canRemember && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void answer({ decision: 'allow-session' })}
                  className="rounded-md border border-teal-500/50 px-2.5 py-1 text-[13px] text-teal-400 hover:bg-teal-500/10 disabled:opacity-50"
                >
                  Always this session
                </button>
              )}
              <button type="button" disabled={busy} onClick={deny} className={quiet}>
                {plan ? 'Keep planning' : 'Deny'}
              </button>
              <button type="button" disabled={busy} onClick={() => setRedirect('')} className={clsx(quiet, 'ml-auto')}>
                {plan ? 'Say what to change' : compact ? 'Redirect' : 'Deny and redirect'}
              </button>
            </div>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                deny()
              }}
              className="mt-2.5 flex items-center gap-1.5"
            >
              <input
                autoFocus
                value={redirect}
                onChange={(e) => setRedirect(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Escape') return
                  e.stopPropagation()
                  setRedirect(null)
                  card.current?.focus()
                }}
                placeholder="Tell it what to do instead"
                aria-label="Tell it what to do instead"
                className={field}
              />
              <button type="submit" disabled={busy || !redirect.trim()} className={primary}>
                Send
              </button>
              <button type="button" disabled={busy} onClick={() => setRedirect(null)} className={quiet}>
                Back
              </button>
            </form>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="mt-2 text-[13px] text-bad">
          That didn't go through: {error}
        </p>
      )}
    </section>
  )
}
