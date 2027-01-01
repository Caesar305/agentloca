import { useEffect, useState } from 'react'

/** "0.4s", "12s", "1m 14s", "2h 5m". */
export function formatDuration(ms: number): string {
  if (ms < 950) return `${Math.max(0.1, Math.round(ms / 100) / 10)}s`
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const min = Math.floor(s / 60)
  if (min < 60) return s % 60 ? `${min}m ${s % 60}s` : `${min}m`
  return min % 60 ? `${Math.floor(min / 60)}h ${min % 60}m` : `${Math.floor(min / 60)}h`
}

/** "Jan 1, 8:32 AM", with the year once it is not this one. */
export function dateTime(ts: number, now = Date.now()): string {
  const d = new Date(ts)
  const year = d.getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric'
  return d.toLocaleString([], { month: 'short', day: 'numeric', year, hour: 'numeric', minute: '2-digit' })
}

/** "Friday, January 1, 2027 at 8:32:53 AM", for hovering. */
export const fullDateTime = (ts: number): string => new Date(ts).toLocaleString([], { dateStyle: 'full', timeStyle: 'medium' })

/** "now", "4m", "3h", "2d". */
export function timeAgo(ts: number, now = Date.now()): string {
  const min = Math.floor((now - ts) / 60_000)
  if (min < 1) return 'now'
  if (min < 60) return `${min}m`
  const h = Math.floor(min / 60)
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`
}

/** "in 40m", "in 3h", "in 2d"; "now" once passed. */
export function timeUntil(ts: number, now = Date.now()): string {
  const left = timeAgo(now, ts)
  return left === 'now' ? 'now' : `in ${left}`
}

/** Current time, ticking only while `active`. */
export function useNow(active: boolean, everyMs = 1000): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), everyMs)
    return () => clearInterval(t)
  }, [active, everyMs])
  return now
}
