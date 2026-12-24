import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { renderBlocks } from '@/lib/markdown'

const Block = memo(function Block({ html }: { html: string }) {
  return <div dangerouslySetInnerHTML={{ __html: html }} />
})

/** Latest value, at most once per frame, while `active`. */
function useFrame(value: string, active: boolean): string {
  const [shown, setShown] = useState(value)
  const latest = useRef(value)
  const frame = useRef(0)
  useEffect(() => {
    latest.current = value
    if (active && !frame.current)
      frame.current = requestAnimationFrame(() => {
        frame.current = 0
        setShown(latest.current)
      })
  }, [value, active])
  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current)
      frame.current = 0
    },
    []
  )
  return active ? shown : value
}

function onClick(e: React.MouseEvent): void {
  const target = e.target as HTMLElement
  const link = target.closest('a')
  if (link) {
    e.preventDefault()
    const href = link.getAttribute('href') ?? ''
    if (/^(https?:|mailto:)/i.test(href)) void window.loca.openExternal(href)
    return
  }
  const copy = target.closest<HTMLButtonElement>('button[data-copy]')
  if (copy) {
    const code = copy.closest('.md-code')?.querySelector('code')?.textContent ?? ''
    void navigator.clipboard.writeText(code).then(() => {
      copy.textContent = 'Copied'
      setTimeout(() => (copy.textContent = 'Copy'), 1400)
    })
  }
}

export const Markdown = memo(function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const shown = useFrame(text, streaming)
  const blocks = useMemo(() => renderBlocks(shown), [shown])
  return (
    <div className="md selectable" onClick={onClick} onAuxClick={onClick}>
      {blocks.map((html, i) => (
        <Block key={i} html={html} />
      ))}
    </div>
  )
})
