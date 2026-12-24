import { useId } from 'react'
import type { AgentView, ProviderId } from '@shared/types'
import { PROVIDER_META } from '@shared/types'

export type Mood = 'idle' | 'unread' | 'working' | 'needs-you' | 'error' | 'off'

export const moodOf = (a: AgentView): Mood => (a.status === 'idle' ? (a.unread ? 'unread' : 'idle') : a.status)

/** Slightly mismatched sizes, picked from the agent id, so no two look alike. */
const BUILDS = [
  [10, 8.4],
  [8.4, 10],
  [9.4, 9.4],
  [10.4, 7.6],
  [7.6, 10.4]
] as const

function buildFor(seed: string): readonly [number, number] {
  let h = 0
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) | 0
  return BUILDS[Math.abs(h) % BUILDS.length]
}

function Eye({ cx, r, clip, className }: { cx: number; r: number; clip: string; className: string }) {
  const k = r * 0.36
  return (
    <g className={className}>
      <clipPath id={clip}>
        <circle cx={cx} cy={12} r={r} />
      </clipPath>
      <g clipPath={`url(#${clip})`}>
        <circle className="white" cx={cx} cy={12} r={r} />
        <circle className="pupil" cx={cx} cy={12} r={r * 0.4} />
        <path className="cross" d={`M${cx - k} ${12 - k}l${2 * k} ${2 * k}m0 ${-2 * k}l${-2 * k} ${2 * k}`} />
        <rect className="lid" x={cx - r} y={0} width={2 * r} height={24} />
      </g>
    </g>
  )
}

export function Eyes({
  provider,
  mood,
  seed,
  width = 34
}: {
  provider: ProviderId
  mood: Mood
  seed: string
  width?: number
}) {
  const id = useId()
  const [a, b] = buildFor(seed)
  const live = mood !== 'needs-you' && mood !== 'error' && mood !== 'off'
  return (
    <svg
      className="eyes"
      data-mood={mood}
      viewBox="0 0 44 24"
      width={width}
      height={(width * 24) / 44}
      style={live ? ({ '--hue': PROVIDER_META[provider].hue } as React.CSSProperties) : undefined}
      aria-hidden
    >
      <Eye cx={11} r={a} clip={`${id}a`} className="eye-a" />
      <Eye cx={33} r={b} clip={`${id}b`} className="eye-b" />
    </svg>
  )
}

/** The mark: one eye on you, one eye gone. */
export function Mark({ width = 26 }: { width?: number }) {
  return (
    <svg viewBox="0 0 44 24" width={width} height={(width * 24) / 44} aria-hidden className="flex-shrink-0">
      <circle cx={11} cy={12} r={10.4} fill="#e6edf3" />
      <circle cx={13.4} cy={11} r={4.2} fill="#0d1117" />
      <circle cx={33} cy={12} r={10.4} fill="#f21a03" />
      <path d={SPIRAL} fill="none" stroke="#0d1117" strokeWidth={2.1} strokeLinecap="round" />
    </svg>
  )
}

/** Two and a bit turns of an Archimedean spiral centred on the right eye. */
export const SPIRAL = (() => {
  let d = ''
  const turns = 2.25
  for (let i = 0; i <= 72; i++) {
    const t = i / 72
    const ang = t * turns * 2 * Math.PI
    const r = t * 7.6
    d += `${i ? 'L' : 'M'}${(33 + r * Math.cos(ang)).toFixed(2)} ${(12 + r * Math.sin(ang)).toFixed(2)}`
  }
  return d
})()
