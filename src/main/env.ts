import type { ProviderId } from '../shared/types.ts'
import type { ProviderModule } from './providers/adapter.ts'

/**
 * What the agents' CLIs inherit. Two jobs:
 *
 * 1. Drop whatever leaked in from the thing that launched us. A `claude` that
 *    sees CLAUDECODE thinks it is nested inside another session, and
 *    ELECTRON_RUN_AS_NODE breaks every Electron app an agent starts.
 * 2. With "subscriptions only" on, drop the vars that would make a CLI bill an
 *    API key instead of the plan.
 */
const LAUNCHER_LEAKS = new Set([
  'CLAUDECODE',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'CODEX_SANDBOX',
  'CODEX_SANDBOX_NETWORK_DISABLED',
  'CODEX_THREAD_ID',
  'CODEX_CI',
  'CODEX_INTERNAL_ORIGINATOR_OVERRIDE',
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_RENDERER_URL',
  'ELECTRON_CLI_ARGS',
  'ELECTRON_EXEC_PATH',
  'ELECTRON_MAJOR_VER',
  'ELECTRON_ENTRY',
  'ELECTRON_NO_ATTACH_CONSOLE',
  'NODE_ENV_ELECTRON_VITE',
  'INIT_CWD'
])

/** CLAUDE_CODE_* a person sets on purpose; the rest of the prefix is session state. */
const KEEP = new Set(['CLAUDE_CODE_GIT_BASH_PATH'])
const KEEP_WITH_KEYS = new Set(['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'])

export function childEnv(
  base: NodeJS.ProcessEnv,
  subscriptionOnly: boolean,
  providers: Record<ProviderId, Pick<ProviderModule, 'apiKeyVars'>>
): NodeJS.ProcessEnv {
  const keys = new Set(Object.values(providers).flatMap((p) => p.apiKeyVars.map((k) => k.toUpperCase())))
  // electron-vite sets NODE_ENV for its own build; agents should not run the
  // user's `npm install` under it.
  const viaDevServer = Object.keys(base).some((k) => k.toUpperCase() === 'NODE_ENV_ELECTRON_VITE')
  const out: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(base)) {
    const k = name.toUpperCase()
    if (LAUNCHER_LEAKS.has(k) || k.startsWith('NPM_')) continue
    if (viaDevServer && k === 'NODE_ENV') continue
    if (k.startsWith('CLAUDE_CODE_') && !KEEP.has(k) && !(KEEP_WITH_KEYS.has(k) && !subscriptionOnly)) continue
    if (subscriptionOnly && keys.has(k)) continue
    out[name] = value
  }
  return out
}
