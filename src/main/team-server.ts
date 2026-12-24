import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * The channel's transport: an MCP server over Streamable HTTP, answering in
 * plain JSON (there is nothing to stream). It knows nothing about teams. The
 * bearer token says which agent is calling, so no tool takes a "who am I".
 *
 * Any program on this PC, and any web page through DNS rebinding, can reach a
 * loopback port. Hence: a random token per agent, no browser Origin, and a Host
 * that is really this machine.
 */

export interface ToolDef {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: Record<string, unknown>
}

/** Pictures go along for the model to look at. */
export interface ToolReply {
  text: string
  images: { data: string; mimeType: string }[]
}

export interface ToolBox {
  list(agentId: string): ToolDef[]
  /** Throw ToolError for anything the model can fix or should be told. */
  call(agentId: string, tool: string, args: Record<string, unknown>): Promise<string | ToolReply>
}

/** A refusal written for the model: says what is wrong and what to do. */
export class ToolError extends Error {}

export interface ChannelServer {
  url: string
  /** Same token every time for the same agent, until revoked. */
  tokenFor(agentId: string): string
  revoke(agentId: string): void
  close(): void
}

const BODY_CAP = 1024 * 1024
const DRAIN_CAP = 16 * BODY_CAP
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

const digest = (s: string): Buffer => createHash('sha256').update(s).digest()

interface Rpc {
  id?: string | number | null
  method?: unknown
  params?: Record<string, unknown>
}
type RpcReply = { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string } }

export async function startChannelServer(tools: ToolBox): Promise<ChannelServer> {
  const tokens = new Map<string, { token: string; hash: Buffer }>()

  const whoIs = (header: string | undefined): string | null => {
    const m = /^Bearer (\S+)$/i.exec(header ?? '')
    const given = digest(m?.[1] ?? '')
    let found: string | null = null
    // No early exit: the time taken says nothing about which token was close.
    for (const [id, t] of tokens) if (timingSafeEqual(given, t.hash)) found = id
    return found
  }

  const handle = async (agentId: string, msg: Rpc): Promise<RpcReply | null> => {
    const id = msg.id
    const ok = (result: unknown): RpcReply => ({ jsonrpc: '2.0', id: id ?? null, result })
    const fail = (code: number, message: string): RpcReply => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })
    if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
      // A reply to a request we never made. Nothing to say.
      if (msg && typeof msg === 'object' && ('result' in msg || 'error' in msg)) return null
      return fail(-32600, 'Not a JSON-RPC request')
    }
    if (id === undefined || id === null) return null
    const params = msg.params ?? {}
    switch (msg.method) {
      case 'initialize': {
        const asked = String(params.protocolVersion)
        return ok({
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'agentloca', title: 'AgentLoca team channel', version: '1.0.0' }
        })
      }
      case 'ping':
        return ok({})
      case 'tools/list':
        return ok({ tools: tools.list(agentId) })
      case 'tools/call': {
        const name = String(params.name)
        if (!tools.list(agentId).some((t) => t.name === name)) return fail(-32602, `There is no tool called ${name} for you`)
        const args = params.arguments
        try {
          const said = await tools.call(agentId, name, args && typeof args === 'object' ? (args as Record<string, unknown>) : {})
          const { text, images } = typeof said === 'string' ? { text: said, images: [] } : said
          return ok({ content: [{ type: 'text', text }, ...images.map((i) => ({ type: 'image', ...i }))], isError: false })
        } catch (err) {
          if (!(err instanceof ToolError)) console.error(`channel tool ${name} failed`, err)
          return ok({ content: [{ type: 'text', text: (err as Error).message }], isError: true })
        }
      }
      default:
        return fail(-32601, `Unknown method ${msg.method}`)
    }
  }

  const onRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const { port } = server.address() as AddressInfo
    const local = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]
    if (req.headers.origin !== undefined || !local.includes((req.headers.host ?? '').toLowerCase())) return end(res, 403)
    if ((req.url ?? '').split('?')[0] !== '/mcp') return end(res, 404)
    const agentId = whoIs(req.headers.authorization)
    if (!agentId) return end(res, 401)
    if (req.method !== 'POST') return end(res, 405, undefined, { allow: 'POST' })

    const body = await readBody(req)
    if (body === null) return end(res, 413)
    let msg: unknown
    try {
      msg = JSON.parse(body)
    } catch {
      return end(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Not valid JSON' } })
    }
    if (Array.isArray(msg)) {
      const replies = (await Promise.all(msg.map((m) => handle(agentId, m as Rpc)))).filter((r) => r !== null)
      return replies.length ? end(res, 200, replies) : end(res, 202)
    }
    const reply = await handle(agentId, msg as Rpc)
    return reply ? end(res, 200, reply) : end(res, 202)
  }

  const server = createServer((req, res) => {
    onRequest(req, res).catch((err) => {
      console.error('channel request failed', err)
      if (!res.headersSent) end(res, 500)
    })
  })
  // CLIs pool connections and go quiet for whole turns. The 5 s default closes
  // one just as they reuse it.
  server.keepAliveTimeout = 120_000
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    tokenFor(agentId) {
      let t = tokens.get(agentId)
      if (!t) {
        const token = randomBytes(32).toString('base64url')
        t = { token, hash: digest(token) }
        tokens.set(agentId, t)
      }
      return t.token
    },
    revoke(agentId) {
      tokens.delete(agentId)
    },
    close() {
      tokens.clear()
      server.close()
      server.closeAllConnections()
    }
  }
}

/**
 * null = over the cap. An oversized body is still read to the end, unkept:
 * answering while the client is mid-send resets the connection, and it sees
 * that instead of the 413. Past DRAIN_CAP we hang up anyway.
 */
async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > DRAIN_CAP) return null
    if (size <= BODY_CAP) chunks.push(chunk)
    else chunks.length = 0
  }
  return size > BODY_CAP ? null : Buffer.concat(chunks).toString('utf8')
}

function end(res: ServerResponse, status: number, json?: unknown, headers: Record<string, string> = {}): void {
  if (json === undefined) res.writeHead(status, headers).end()
  else res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(json))
}
