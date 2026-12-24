import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { X } from 'lucide-react'

export function Button({
  variant = 'primary',
  className,
  ...props
}: React.ComponentProps<'button'> & { variant?: 'primary' | 'ghost' | 'outline' | 'danger' }) {
  return (
    <button
      type="button"
      className={clsx(
        'inline-flex h-8 items-center justify-center gap-1.5 rounded-lg px-3 text-[13px] font-medium whitespace-nowrap transition-colors',
        'disabled:opacity-40',
        variant === 'primary' && 'bg-teal-500 text-ink-950 enabled:hover:bg-teal-400 enabled:active:bg-teal-600',
        variant === 'ghost' && 'text-ink-400 enabled:hover:bg-ink-800 enabled:hover:text-ink-300',
        variant === 'outline' &&
          'border border-ink-700/50 bg-ink-900 text-ink-300 enabled:hover:border-ink-700 enabled:hover:bg-ink-850',
        variant === 'danger' && 'bg-bad/15 text-bad ring-1 ring-bad/30 enabled:hover:bg-bad/25',
        className
      )}
      {...props}
    />
  )
}

export function IconButton({ label, className, ...props }: React.ComponentProps<'button'> & { label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={clsx(
        'grid h-7 w-7 flex-shrink-0 place-items-center rounded-md text-ink-600 transition-colors hover:bg-ink-800 hover:text-ink-300',
        className
      )}
      {...props}
    />
  )
}

export const inputClass =
  'h-9 w-full rounded-lg border border-ink-700/60 bg-ink-950 px-3 text-[13px] text-ink-300 placeholder:text-ink-600 focus:border-teal-500 focus:outline-none'

export function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <div className="text-[13px] font-medium text-ink-300">{label}</div>
      {children}
      {hint && <div className="text-xs text-ink-600">{hint}</div>}
    </div>
  )
}

export function Toggle({
  checked,
  onChange,
  label,
  hint
}: {
  checked: boolean
  onChange: (v: boolean) => void
  label: string
  hint?: string
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="flex w-full items-start gap-3 rounded-lg px-2 py-2 text-left hover:bg-ink-850"
    >
      <span
        className={clsx(
          'mt-0.5 flex h-5 w-9 flex-shrink-0 items-center rounded-full p-0.5 transition-colors',
          checked ? 'bg-teal-500' : 'bg-ink-700'
        )}
      >
        <span className={clsx('h-4 w-4 rounded-full bg-white transition-transform', checked && 'translate-x-4')} />
      </span>
      <span className="min-w-0">
        <span className="block text-[13px] text-ink-300">{label}</span>
        {hint && <span className="mt-0.5 block text-xs text-ink-600">{hint}</span>}
      </span>
    </button>
  )
}

/**
 * Native <dialog>: focus trap, Esc and inert background come for free.
 * `no-drag` is not optional: Windows gives clicks to a drag area even when a
 * dialog covers it. scripts/clicks.mjs checks this.
 */
export function Modal({
  title,
  onClose,
  children,
  width = 560
}: {
  title: string
  onClose: () => void
  children: React.ReactNode
  width?: number
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    if (!d || d.open) return
    d.showModal()
    // showModal focuses the first button (Close); hand it to the real target.
    d.querySelector<HTMLElement>('[data-autofocus]')?.focus()
  }, [])
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      onMouseDown={(e) => {
        if (e.target === ref.current) onClose()
      }}
      className="no-drag m-auto max-h-[88vh] max-w-[calc(100vw-48px)] overflow-visible rounded-2xl border border-ink-700/40 bg-ink-900 p-0 text-ink-400 shadow-modal backdrop:bg-black/65"
      style={{ width }}
    >
      <div className="flex max-h-[88vh] flex-col">
        <div className="flex items-center justify-between px-6 pt-5 pb-3">
          <h2 className="font-display text-lg font-semibold text-ink-300">{title}</h2>
          <IconButton label="Close" onClick={onClose}>
            <X size={16} />
          </IconButton>
        </div>
        <div className="min-h-0 overflow-y-auto px-6 pb-6">{children}</div>
      </div>
    </dialog>
  )
}

export function Confirm({
  title,
  body,
  action,
  onConfirm,
  onClose
}: {
  title: string
  body: string
  action: string
  onConfirm: () => void
  onClose: () => void
}) {
  return (
    <Modal title={title} onClose={onClose} width={420}>
      <p className="text-[13px]">{body}</p>
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="danger"
          data-autofocus
          onClick={() => {
            onConfirm()
            onClose()
          }}
        >
          {action}
        </Button>
      </div>
    </Modal>
  )
}

export interface MenuItem {
  label: string
  icon: React.ReactNode
  danger?: boolean
  onSelect: () => void
}

export function Menu({ label, trigger, items }: { label: string; trigger: React.ReactNode; items: MenuItem[] }) {
  const [open, setOpen] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  const pop = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ top: 0, left: 0 })

  useLayoutEffect(() => {
    if (!open || !btn.current || !pop.current) return
    const b = btn.current.getBoundingClientRect()
    const p = pop.current.getBoundingClientRect()
    setPos({ top: b.bottom + 4, left: Math.max(8, Math.min(b.left, window.innerWidth - p.width - 8)) })
    pop.current.querySelector('button')?.focus()
  }, [open])
  useEffect(() => {
    if (!open) return
    const close = (e: Event): void => {
      if (!pop.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('blur', close)
    }
  }, [open])

  const move = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      setOpen(false)
      btn.current?.focus()
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const all = [...(pop.current?.querySelectorAll('button') ?? [])]
    const i = all.indexOf(document.activeElement as HTMLButtonElement)
    all[(i + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]?.focus()
  }

  return (
    <>
      <button
        ref={btn}
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="grid h-7 w-7 place-items-center rounded-md text-ink-600 hover:bg-ink-800 hover:text-ink-300"
      >
        {trigger}
      </button>
      {open &&
        createPortal(
          <div
            ref={pop}
            role="menu"
            onKeyDown={move}
            style={pos}
            className="no-drag fixed z-50 min-w-48 rounded-xl border border-ink-700/40 bg-ink-850 p-1 shadow-modal"
          >
            {items.map((it) => (
              <button
                key={it.label}
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false)
                  it.onSelect()
                }}
                className={clsx(
                  'flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] outline-none',
                  it.danger ? 'text-bad hover:bg-bad/15 focus:bg-bad/15' : 'text-ink-300 hover:bg-ink-800 focus:bg-ink-800'
                )}
              >
                {it.icon}
                {it.label}
              </button>
            ))}
          </div>,
          document.body
        )}
    </>
  )
}
