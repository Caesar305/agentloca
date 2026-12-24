import { memo, useMemo, useState } from 'react'

const FIRST = 400

const kind = (line: string): string | undefined => {
  if (line.startsWith('@@') || line.startsWith('+++') || line.startsWith('---')) return 'hunk'
  if (line.startsWith('+')) return 'add'
  if (line.startsWith('-')) return 'del'
  return undefined
}

/** Unified diff with coloured lines. Long ones say how much is hidden. */
export const Diff = memo(function Diff({ text, className }: { text: string; className?: string }) {
  const [all, setAll] = useState(false)
  const lines = useMemo(() => text.replace(/\r?\n$/, '').split(/\r?\n/), [text])
  const shown = all ? lines : lines.slice(0, FIRST)
  return (
    <div className={className}>
      <div className="diff selectable max-h-96 py-1.5" tabIndex={0} aria-label="Changes">
        <div>
          {shown.map((l, i) => (
            <span key={i} className={kind(l)}>
              {l || ' '}
            </span>
          ))}
        </div>
      </div>
      {shown.length < lines.length && (
        <button
          type="button"
          onClick={() => setAll(true)}
          className="w-full border-t border-ink-700/25 px-3 py-1.5 text-left text-xs text-teal-400 hover:bg-ink-850"
        >
          Show {lines.length - shown.length} more lines
        </button>
      )}
    </div>
  )
})
