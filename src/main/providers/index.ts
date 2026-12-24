import type { ProviderId } from '../../shared/types.ts'
import type { ProviderModule } from './adapter.ts'
import { claude } from './claude.ts'
import { codex } from './codex.ts'
import { google } from './google.ts'

export const providers: Record<ProviderId, ProviderModule> = { claude, codex, google }
