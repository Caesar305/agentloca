import type {
  ApprovalAnswer,
  ApprovalRequest,
  Autonomy,
  ImageRef,
  Item,
  ModelOption,
  ProviderId,
  TurnOutcome,
  UsageWindow
} from '../../shared/types.ts'

/**
 * One adapter = one agent's conversation with one vendor CLI. The adapter owns
 * the process and the wire protocol. The hub (hub.ts) owns everything else:
 * status, queueing, approval policy, transcript, persistence.
 *
 * No Electron imports anywhere under providers/, so `node --test` runs it.
 */
export interface AdapterHost {
  /** Upsert a transcript item by id. */
  item(item: Item): void
  /** Append to a text/thinking item's text or a tool item's output. */
  delta(itemId: string, text: string): void
  /** A turn is running. Safe to call repeatedly. Turns can start on their own
   *  (a Claude background task finishing), so this is event driven. */
  turnStarted(): void
  turnEnded(outcome: TurnOutcome): void
  approval(req: Omit<ApprovalRequest, 'agentId' | 'ts'>): void
  /** The CLI withdrew a request (interrupt, timeout). */
  approvalGone(id: string): void
  session(id: string): void
  usage(windows: UsageWindow[]): void
  contextPct(pct: number): void
  activity(text: string | null): void
  /** The process died. `error` is null when we asked for it. The adapter must
   *  be reusable: the next send() starts a new process and resumes. */
  exited(error: string | null): void
}

export interface AdapterOptions {
  binary: string
  cwd: string
  model: string | null
  effort: string | null
  autonomy: Autonomy
  sessionId: string | null
  env: NodeJS.ProcessEnv
  /** The team channel: an MCP server (Streamable HTTP) on loopback. Every CLI
   *  gets it under the server name `loca`, its tools pre-approved. */
  channel: TeamChannel | null
}

export interface TeamChannel {
  url: string
  /** Identifies this agent to the channel. Pass it to the CLI through the
   *  environment (CHANNEL_TOKEN_VAR), never on the command line. */
  token: string
  /** Standing instructions on working as a team, added to the CLI's own system
   *  prompt. Read when a process starts; may change between processes. */
  instructions(): string
  /** App-owned folder for this agent, for CLIs that only take config from
   *  files. Never write channel config into the user's project or home. */
  dir: string
}
export const CHANNEL_TOKEN_VAR = 'AGENTLOCA_CHANNEL_TOKEN'
export const CHANNEL_NAME = 'loca'

export interface Adapter {
  /** True when send() during a turn reaches that same turn. When false the hub
   *  queues the message until turnEnded. */
  readonly canSteer: boolean
  /** Something it started outlives its turn (a dev server, a watcher). Ending
   *  the process would end that too. */
  readonly background?: boolean
  /** Start the process if needed, then start a turn or steer the running one.
   *  Rejects when the message could not be delivered. */
  send(text: string, images: ImageRef[]): Promise<void>
  interrupt(): Promise<void>
  answer(approvalId: string, answer: ApprovalAnswer): void
  /** New model/effort/autonomy. Apply live when the CLI can, else restart the
   *  process at the next idle moment and resume. Never drops a running turn. */
  configure(next: Pick<AdapterOptions, 'model' | 'effort' | 'autonomy'>): void
  /** Kill the whole process tree. Synchronous enough for app quit. */
  dispose(): void
}

export interface ProbeResult {
  version: string | null
  signedIn: boolean
  plan: string | null
  models: ModelOption[]
  usage: UsageWindow[]
  error: string | null
}

export interface ProviderModule {
  id: ProviderId
  /** First existing binary, or null. Checks AGENTLOCA_<ID>_BIN, then the
   *  vendor's install location, then PATH. */
  find(env: NodeJS.ProcessEnv): string | null
  /** Login, plan, models, usage. Spends no tokens. Never throws. */
  probe(binary: string, env: NodeJS.ProcessEnv): Promise<ProbeResult>
  create(opts: AdapterOptions, host: AdapterHost): Adapter
  /** PowerShell run in a visible terminal. */
  installCommand: string
  /** Args for the vendor's own interactive login. */
  loginArgs: string[]
  /** Env vars that would switch the CLI from the plan to a paid key. */
  apiKeyVars: string[]
}
