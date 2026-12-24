import type { LocaApi } from '@shared/types'

declare global {
  interface Window {
    loca: LocaApi
  }
}
