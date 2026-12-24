import type { ImageRef } from '@shared/types'
import { useStore } from '@/store'

/** The mock hands out blob: URLs; the app serves its attachments folder. */
export const imageSrc = (ref: ImageRef): string =>
  ref.file.startsWith('blob:') ? ref.file : `loca://attachment/${encodeURIComponent(ref.file)}`

const draftOf = (id: string) => useStore.getState().drafts[id] ?? { text: '', images: [] }

/** Images become attachments. Anything else goes in as its quoted path. */
export async function attachFiles(agentId: string, files: File[]): Promise<void> {
  for (const file of files) {
    if (/^image\/(png|jpe?g|gif|webp)$/.test(file.type)) {
      const ref = await window.loca.saveImage(await file.arrayBuffer(), file.type)
      const d = draftOf(agentId)
      useStore.getState().setDraft(agentId, { images: [...d.images, ref] })
    } else {
      const path = window.loca.pathForFile(file)
      if (!path) continue
      const { text } = draftOf(agentId)
      const gap = text && !/\s$/.test(text) ? ' ' : ''
      useStore.getState().setDraft(agentId, { text: `${text}${gap}"${path}" ` })
    }
  }
}
