import type { AgentView, Item, NewAgent, ProviderState, Sender } from '../shared/types.ts'
import type { TeamChannel } from './providers/adapter.ts'

/**
 * The seam between the hub (who runs agents) and the team (who lets them talk).
 * team.ts implements TeamPort and the channel's tools on top of TeamHost.
 * hub.ts implements TeamHost and calls TeamPort. Neither imports the other.
 *
 * Wiring, in index.ts:
 *   const team = await startTeam(hub, join(userData, 'channel'))  // team.ts
 *   hub.attachTeam(team)
 */

/**
 * now    - it is reading it: a turn started, or the running one was steered
 * queued - it reads it when its current turn ends
 * held   - the person stopped this agent, so it reads it when they next write
 */
export type Delivery = 'now' | 'queued' | 'held'

export interface TeamHost {
  agent(id: string): AgentView | undefined
  agents(): AgentView[]
  provider(id: ProviderState['id']): ProviderState | undefined
  create(input: NewAgent): AgentView
  /** Say something to an agent as another agent. Shows in its chat with
   *  `from`. With wake false an idle agent is left idle and the message is
   *  queued for its next turn. Never restarts an agent the person stopped. */
  deliver(toId: string, text: string, from: Sender, wake: boolean): Promise<Delivery>
  transcript(id: string): Item[]
  stop(id: string): Promise<void>
  notice(id: string, level: 'info' | 'warn' | 'error', text: string): void
}

export interface TeamPort {
  /** How this agent's CLI reaches the channel. Stable for the app's lifetime. */
  channelFor(agentId: string): TeamChannel
  /** The person wrote to this agent: resets the team's automatic-turn budget. */
  humanSpoke(agentId: string): void
  /** Called after status and transcript are final. `startedBy` is who caused
   *  the turn, null for the person. `lastText` is the agent's final answer. */
  turnEnded(agentId: string, outcome: 'done' | 'stopped' | 'error', startedBy: Sender | null, lastText: string): void
  /** Agent gone: revoke its token. */
  forget(agentId: string): void
  close(): void
}
