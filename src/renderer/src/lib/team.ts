import type { AgentView } from '@shared/types'

/** The lead's id for anyone on a team, the agent's own id otherwise. */
export const teamId = (a: AgentView): string => a.parentId ?? a.id

/** Leads in creation order, each followed by its sub-agents. */
export function inOrder(agents: AgentView[]): AgentView[] {
  const ids = new Set(agents.map((a) => a.id))
  const out: AgentView[] = []
  for (const a of agents) {
    if (a.parentId && ids.has(a.parentId)) continue
    out.push(a, ...agents.filter((c) => c.parentId === a.id))
  }
  return out
}

export const subsOf = (agents: AgentView[], id: string): AgentView[] => agents.filter((a) => a.parentId === id)

/** Lead first, then its sub-agents. Just the agent itself when it is alone. */
export const teamOf = (agents: AgentView[], a: AgentView): AgentView[] =>
  inOrder(agents).filter((x) => teamId(x) === teamId(a))
