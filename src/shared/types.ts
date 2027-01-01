/**
 * The contract. Main, preload and renderer all build against this file, so
 * change a shape here first. Types and plain constants only: it is imported by
 * the sandboxed renderer and by `node --test` directly.
 */

export type ProviderId = 'claude' | 'codex' | 'google'
export const PROVIDER_IDS: ProviderId[] = ['claude', 'codex', 'google']

/** How much rope an agent gets. One dial for all three CLIs. */
export type Autonomy = 'ask' | 'edits' | 'full'

export type AgentStatus = 'idle' | 'working' | 'needs-you' | 'error'

export interface ModelOption {
  /** What the CLI takes. */
  id: string
  label: string
  hint?: string
  /** Thinking levels this model accepts, low to high. Empty = no dial. */
  efforts: string[]
  defaultEffort?: string
  isDefault?: boolean
  /** Previous generation: listed under a divider. */
  older?: boolean
}

export interface UsageWindow {
  /** "5h", "Week" ... */
  label: string
  /** 0-100. */
  usedPct: number
  /** Epoch ms. */
  resetsAt: number | null
}

export interface ProviderState {
  id: ProviderId
  installed: boolean
  binary: string | null
  version: string | null
  auth: 'checking' | 'in' | 'out'
  /** Plan name as the CLI reports it, e.g. "Claude Max". */
  plan: string | null
  models: ModelOption[]
  usage: UsageWindow[]
  /** Epoch ms of the last usage reading. */
  usageAt: number | null
  error: string | null
}

export interface Agent {
  id: string
  name: string
  provider: ProviderId
  cwd: string
  /** null = the CLI's own default. */
  model: string | null
  effort: string | null
  autonomy: Autonomy
  /** May see the screen and use the mouse and keyboard. Only the person
   *  switches this on. */
  control: boolean
  createdAt: number
  lastActiveAt: number
  /** The CLI's own conversation id, used to resume after a restart. */
  sessionId: string | null
  /** The lead this agent works for. null = a lead itself, or on its own.
   *  Teams are one level deep: an agent with a parent has no children. */
  parentId: string | null
}

/** Who sent a message, when it was another agent and not the person. */
export interface Sender {
  agentId: string
  name: string
}

export interface QueuedMessage {
  id: string
  text: string
  images: ImageRef[]
  from?: Sender
}

/** Agent plus everything live about it. This is what the renderer holds. */
export interface AgentView extends Agent {
  status: AgentStatus
  /** Finished or asked for something while you were looking elsewhere. */
  unread: boolean
  approvals: ApprovalRequest[]
  queue: QueuedMessage[]
  /** What it is doing right now, e.g. "Running npm test". */
  activity: string | null
  /** Epoch ms the current turn started. */
  turnStartedAt: number | null
  /** 0-100 of the model's context window. */
  contextPct: number | null
  /** One line for the rail: tail of the last message. */
  preview: string
}

export interface ImageRef {
  /** File name inside the app's attachments folder; render as loca://attachment/<file>. */
  file: string
  /** Absolute path on disk, for the CLI. */
  path: string
}

// ─── Transcript ────────────────────────────────────────────────────────────

export type ToolKind = 'command' | 'edit' | 'read' | 'search' | 'web' | 'agent' | 'screen' | 'mcp' | 'todo' | 'other'
export type ToolStatus = 'running' | 'ok' | 'error' | 'denied'

interface ItemBase {
  id: string
  ts: number
}
export interface UserItem extends ItemBase {
  kind: 'user'
  text: string
  images?: ImageRef[]
  /** Set when a teammate said it. */
  from?: Sender
}
export interface TextItem extends ItemBase {
  kind: 'text'
  text: string
  streaming?: boolean
}
export interface ThinkingItem extends ItemBase {
  kind: 'thinking'
  text: string
  streaming?: boolean
}
export interface ToolItem extends ItemBase {
  kind: 'tool'
  tool: ToolKind
  /** Short human line: "Run npm test", "Edit src/app.ts". */
  title: string
  /** Literal command, or pretty-printed input. */
  input?: string
  /** Unified diff text for edits. */
  diff?: string
  output?: string
  /** What the agent saw. Old ones are cleaned up, so the file may be gone. */
  image?: ImageRef
  status: ToolStatus
  durationMs?: number
}
export interface NoticeItem extends ItemBase {
  kind: 'notice'
  level: 'info' | 'warn' | 'error'
  text: string
}
export type TurnOutcome = 'done' | 'stopped' | 'error'
export interface TurnItem extends ItemBase {
  kind: 'turn'
  outcome: TurnOutcome
  durationMs: number
}
export type Item = UserItem | TextItem | ThinkingItem | ToolItem | NoticeItem | TurnItem

// ─── Approvals ─────────────────────────────────────────────────────────────

export interface QuestionOption {
  label: string
  description?: string
}
export interface Question {
  id: string
  header?: string
  question: string
  options: QuestionOption[]
  multi: boolean
  /** Free text allowed. */
  allowOther: boolean
}
export interface ApprovalRequest {
  id: string
  agentId: string
  ts: number
  kind: 'command' | 'edit' | 'tool' | 'plan' | 'question' | 'control'
  /** "Run a command", "Edit src/app.ts" ... */
  title: string
  /** The literal payload, never a summary: the exact command, input or plan. */
  body: string
  diff?: string
  reason?: string
  /** "Always this session" is possible. */
  canRemember: boolean
  questions?: Question[]
}
export interface ApprovalAnswer {
  decision: 'allow' | 'allow-session' | 'deny'
  /** Told to the agent on deny. */
  message?: string
  /** Question id -> chosen labels / typed text. */
  answers?: Record<string, string[]>
}

// ─── App ───────────────────────────────────────────────────────────────────

export interface Settings {
  /** Strip API keys from the CLIs' environment so they bill the plan, not a key. */
  subscriptionOnly: boolean
  /** Windows notifications when an agent finishes or needs you. */
  notify: boolean
  view: 'focus' | 'wall'
  recentCwds: string[]
  /** Last picks, used to prefill the next new agent. */
  lastProvider: ProviderId
  lastAutonomy: Autonomy
  lastModel: Partial<Record<ProviderId, string | null>>
  lastEffort: Partial<Record<ProviderId, string | null>>
}

export interface NewAgent {
  name: string
  provider: ProviderId
  cwd: string
  model: string | null
  effort: string | null
  autonomy: Autonomy
  control?: boolean
  parentId?: string | null
}
export type AgentPatch = Partial<Pick<Agent, 'name' | 'cwd' | 'model' | 'effort' | 'autonomy' | 'control' | 'parentId'>>

/** The app's own updates. `version` is the new one, while there is one. */
export interface UpdateState {
  /** off = this copy cannot update itself, e.g. running from source. */
  status: 'off' | 'checking' | 'current' | 'downloading' | 'ready' | 'error'
  version: string | null
}

export interface Boot {
  agents: AgentView[]
  providers: ProviderState[]
  settings: Settings
  homeDir: string
  version: string
  update: UpdateState
}

export type AppEvent =
  | { type: 'agent'; agent: AgentView }
  | { type: 'agent-removed'; id: string }
  /** Upsert by item id. */
  | { type: 'item'; agentId: string; item: Item }
  /** Append to `text` (text/thinking) or `output` (tool). */
  | { type: 'delta'; agentId: string; itemId: string; text: string }
  | { type: 'transcript-reset'; agentId: string }
  | { type: 'provider'; provider: ProviderState }
  | { type: 'settings'; settings: Settings }
  | { type: 'update'; update: UpdateState }
  /** A notification was clicked. */
  | { type: 'open-agent'; id: string }

/** window.loca */
export interface LocaApi {
  boot(): Promise<Boot>
  onEvent(cb: (e: AppEvent) => void): () => void

  transcript(agentId: string): Promise<Item[]>
  createAgent(input: NewAgent): Promise<AgentView>
  updateAgent(id: string, patch: AgentPatch): Promise<void>
  /** Removing a lead sets its sub-agents free, it does not delete them. */
  removeAgent(id: string): Promise<void>
  /** Fresh conversation, same agent. */
  clearChat(id: string): Promise<void>

  send(id: string, text: string, images: ImageRef[]): Promise<void>
  unqueue(id: string, queueId: string): Promise<void>
  stop(id: string): Promise<void>
  /** Stop a lead and everyone working for it. */
  stopTeam(leadId: string): Promise<void>
  answer(agentId: string, approvalId: string, answer: ApprovalAnswer): Promise<void>
  /** Agents on screen right now: they never go unread. */
  setVisible(agentIds: string[]): Promise<void>

  pickFolder(startIn?: string): Promise<string | null>
  openFolder(agentId: string): Promise<void>
  openExternal(url: string): Promise<void>
  saveImage(bytes: ArrayBuffer, mime: string): Promise<ImageRef>
  /** Absolute path of a dropped file. */
  pathForFile(file: File): string

  refreshProviders(id?: ProviderId): Promise<void>
  /** Opens a terminal running the vendor's official installer. */
  installProvider(id: ProviderId): Promise<void>
  /** Opens a terminal running the vendor's own login. */
  connectProvider(id: ProviderId): Promise<void>
  updateSettings(patch: Partial<Settings>): Promise<void>
  checkForUpdate(): Promise<void>
  /** Restart into the downloaded version. Asks first if agents are working. */
  installUpdate(): Promise<void>
}

/** Sub-agents one lead can have. */
export const MAX_TEAM = 100

export const DEFAULT_SETTINGS: Settings = {
  subscriptionOnly: true,
  notify: true,
  view: 'focus',
  recentCwds: [],
  lastProvider: 'claude',
  lastAutonomy: 'ask',
  lastModel: {},
  lastEffort: {}
}

export const PROVIDER_META: Record<ProviderId, { name: string; vendor: string; plan: string; hue: string }> = {
  claude: { name: 'Claude', vendor: 'Anthropic', plan: 'Claude Pro or Max', hue: '#e8825c' },
  codex: { name: 'Codex', vendor: 'OpenAI', plan: 'ChatGPT Plus or Pro', hue: '#c9d1d9' },
  google: { name: 'Gemini', vendor: 'Google', plan: 'Google AI Pro or Ultra', hue: '#6ea8fe' }
}

export const AUTONOMY_META: Record<Autonomy, { label: string; hint: string }> = {
  ask: { label: 'Ask first', hint: 'Checks with you before it edits files or runs commands' },
  edits: { label: 'Auto-edit', hint: 'Edits files on its own, asks before riskier commands' },
  full: { label: 'Full send', hint: 'Does everything without asking' }
}
