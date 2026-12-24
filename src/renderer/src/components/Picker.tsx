import { type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown } from 'lucide-react'
import clsx from 'clsx'

/** Floating panel anchored to a button. Portalled, so no scroller clips it.
 *  Opens down, or up when there is more room there. */
export function Popover({
  anchor,
  align = 'start',
  onClose,
  children
}: {
  anchor: RefObject<HTMLElement | null>
  align?: 'start' | 'end'
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose

  useLayoutEffect(() => {
    const el = ref.current
    const a = anchor.current?.getBoundingClientRect()
    if (!el || !a) return
    const gap = 6
    const edge = 8
    const below = window.innerHeight - a.bottom - gap - edge
    const above = a.top - gap - edge
    el.style.minWidth = `${a.width}px`
    const up = el.scrollHeight > below && above > below
    el.style.maxHeight = `${Math.min(420, up ? above : below)}px`
    const { width, height } = el.getBoundingClientRect()
    const left = align === 'end' ? a.right - width : a.left
    el.style.left = `${Math.max(edge, Math.min(left, window.innerWidth - width - edge))}px`
    el.style.top = `${up ? a.top - gap - height : a.bottom + gap}px`
  }, [anchor, align])

  useEffect(() => {
    const outside = (e: Event): void => {
      const t = e.target as Node
      if (!ref.current?.contains(t) && !anchor.current?.contains(t)) close.current()
    }
    const gone = (): void => close.current()
    document.addEventListener('pointerdown', outside, true)
    window.addEventListener('resize', gone)
    window.addEventListener('blur', gone)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('resize', gone)
      window.removeEventListener('blur', gone)
    }
  }, [anchor])

  return createPortal(
    <div
      ref={ref}
      className="no-drag fixed z-[100] flex max-w-[340px] flex-col overflow-y-auto rounded-lg border border-ink-700/40 bg-ink-900 p-1 shadow-modal"
    >
      {children}
    </div>,
    // Inside a modal <dialog> everything outside it is inert.
    anchor.current?.closest('dialog') ?? document.body
  )
}

export interface PickerOption {
  id: string
  label: string
  hint?: string
  /** Options sharing a section sit under one divider, in the order given. */
  section?: string
  danger?: boolean
}

export function Picker({
  value,
  options,
  onChange,
  label,
  align = 'start',
  size = 'sm'
}: {
  value: string
  options: PickerOption[]
  onChange: (id: string) => void
  /** Accessible name, e.g. "Model". */
  label: string
  align?: 'start' | 'end'
  /** sm: quiet, for toolbars. md: a full-width field, for forms. */
  size?: 'sm' | 'md'
}) {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const trigger = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const typed = useRef({ text: '', at: 0 })
  const base = useId()

  const selected = options.findIndex((o) => o.id === value)
  const current = options[selected]

  const show = (): void => {
    if (options.length === 0) return
    setActive(Math.max(0, selected))
    setOpen(true)
  }
  const hide = (refocus: boolean): void => {
    setOpen(false)
    if (refocus) trigger.current?.focus()
  }
  const pick = (i: number): void => {
    hide(true)
    if (options[i] && options[i].id !== value) onChange(options[i].id)
  }

  useEffect(() => {
    if (open) list.current?.focus({ preventScroll: true })
  }, [open])
  useEffect(() => {
    if (open) document.getElementById(`${base}-${active}`)?.scrollIntoView({ block: 'nearest' })
  }, [open, active, base])

  const onListKey = (e: React.KeyboardEvent): void => {
    const last = options.length - 1
    let handled = true
    if (e.key === 'ArrowDown') setActive((i) => (i >= last ? 0 : i + 1))
    else if (e.key === 'ArrowUp') setActive((i) => (i <= 0 ? last : i - 1))
    else if (e.key === 'Home') setActive(0)
    else if (e.key === 'End') setActive(last)
    else if (e.key === 'Enter' || (e.key === ' ' && !typed.current.text)) pick(active)
    else if (e.key === 'Escape') hide(true)
    else if (e.key === 'Tab') hide(true)
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const t = typed.current
      const now = performance.now()
      t.text = now - t.at > 700 ? e.key : t.text + e.key
      t.at = now
      const hit = options.findIndex((o) => o.label.toLowerCase().startsWith(t.text.toLowerCase()))
      if (hit >= 0) setActive(hit)
    } else handled = false
    if (handled) {
      e.preventDefault()
      // Esc here closes the list, not the dialog behind it.
      e.stopPropagation()
    }
  }

  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${label}: ${current?.label ?? 'none'}`}
        title={current?.hint ? `${label}: ${current.hint}` : label}
        onClick={() => (open ? hide(true) : show())}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            show()
          }
        }}
        className={clsx(
          'no-drag inline-flex min-w-0 items-center gap-1 rounded-md transition-colors',
          size === 'sm' && 'h-7 px-2 text-[12.5px]',
          size === 'md' && 'h-9 w-full justify-between border border-ink-700/60 bg-ink-800 px-3 text-sm',
          current?.danger
            ? 'bg-bad/10 text-bad hover:bg-bad/20'
            : size === 'sm'
              ? 'text-ink-500 hover:bg-ink-800 hover:text-ink-300'
              : 'text-ink-300 hover:border-ink-700'
        )}
      >
        <span className="truncate">{current?.label ?? label}</span>
        <ChevronDown size={13} className="shrink-0 opacity-70" aria-hidden />
      </button>
      {open && (
        <Popover anchor={trigger} align={align} onClose={() => hide(false)}>
          <div
            ref={list}
            role="listbox"
            tabIndex={-1}
            aria-label={label}
            aria-activedescendant={`${base}-${active}`}
            onKeyDown={onListKey}
            className="outline-none"
          >
            {options.map((o, i) => (
              <div key={o.id}>
                {o.section && o.section !== options[i - 1]?.section && (
                  <div
                    className={clsx(
                      'px-2.5 pb-1 pt-2 text-[11.5px] text-ink-600',
                      i > 0 && 'mt-1 border-t border-ink-700/25'
                    )}
                  >
                    {o.section}
                  </div>
                )}
                <div
                  id={`${base}-${i}`}
                  role="option"
                  aria-selected={o.id === value}
                  onPointerMove={() => i !== active && setActive(i)}
                  onClick={() => pick(i)}
                  className={clsx(
                    'flex cursor-pointer items-start gap-2 rounded-md px-2.5 py-1.5',
                    i === active && 'bg-ink-800'
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className={clsx('text-[13px]', o.danger ? 'text-bad' : 'text-ink-300')}>{o.label}</div>
                    {o.hint && <div className="text-xs leading-snug text-ink-600">{o.hint}</div>}
                  </div>
                  <Check
                    size={14}
                    aria-hidden
                    className={clsx('mt-0.5 shrink-0 text-teal-400', o.id !== value && 'invisible')}
                  />
                </div>
              </div>
            ))}
          </div>
        </Popover>
      )}
    </>
  )
}
