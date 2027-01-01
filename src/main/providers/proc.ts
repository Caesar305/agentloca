import { execFile, spawn, spawnSync } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'

const WIN = process.platform === 'win32'

/** cmd.exe quoting for the .cmd shims npm installs. Only our own flags, ids and
 *  paths ever go in argv (user text always travels on stdin), so refusing the
 *  characters cmd would expand is safe and simpler than escaping them. */
function cmdQuote(arg: string): string {
  if (/[%!\r\n"]/.test(arg)) throw new Error(`Unsafe argument for a .cmd launcher: ${arg.slice(0, 60)}`)
  return `"${arg}"`
}

export function spawnCli(
  binary: string,
  args: string[],
  opts: { cwd?: string; env: NodeJS.ProcessEnv }
): ChildProcessWithoutNullStreams {
  const env = { ...opts.env }
  // Set when the app itself was started from an Electron-as-node shell. A CLI
  // that is itself Electron or node based must not inherit it.
  delete env.ELECTRON_RUN_AS_NODE
  const base = { cwd: opts.cwd, env, windowsHide: true, stdio: 'pipe' as const }
  let child: ChildProcessWithoutNullStreams
  if (/\.m?js$/i.test(binary)) child = spawn('node', [binary, ...args], base)
  else if (WIN && /\.(cmd|bat)$/i.test(binary))
    child = spawn([binary, ...args].map(cmdQuote).join(' '), { ...base, shell: true })
  else child = spawn(binary, args, base)
  // Writing to a CLI that just died raises EPIPE here; 'close' reports why.
  child.stdin.on('error', () => {})
  return child
}

/** Feeds complete lines to `onLine`, whatever the chunk boundaries. Returns a
 *  flush for a last line that arrived without its newline. */
export function readLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): () => void {
  // setEncoding installs a StringDecoder, so a character split across two
  // chunks is held back rather than mangled.
  stream.setEncoding('utf8')
  let parts: string[] = []
  const emit = (line: string): void => {
    const t = line.trim()
    if (t) onLine(t)
  }
  stream.on('data', (chunk: string | Buffer) => {
    const text = String(chunk)
    let from = 0
    let nl = text.indexOf('\n')
    while (nl >= 0) {
      parts.push(text.slice(from, nl))
      const line = parts.join('')
      parts = []
      emit(line)
      from = nl + 1
      nl = text.indexOf('\n', from)
    }
    if (from < text.length) parts.push(text.slice(from))
  })
  return () => {
    const rest = parts.join('')
    parts = []
    emit(rest)
  }
}

export function killTree(pid: number | undefined): void {
  if (!pid) return
  if (WIN) execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () => {})
  else killPosix(pid)
}

/** Blocks until the tree is gone: for dispose() and app quit, where an async
 *  kill would race the parent exiting and leave grandchildren behind. */
export function killTreeSync(pid: number | undefined): void {
  if (!pid) return
  if (together) together.push(pid)
  else if (WIN) spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, timeout: 5000 })
  else killPosix(pid)
}

let together: number[] | null = null

/** One taskkill takes 0.4 s, for one process or for many. So everything that
 *  `fn` ends with killTreeSync() goes in a single call. With wait false it does
 *  not block either, which is fine as long as the app stays open. */
export function killTogether(fn: () => void, wait = true): void {
  if (together) return fn()
  const pids: number[] = (together = [])
  try {
    fn()
  } finally {
    together = null
    const args = ['/T', '/F', ...pids.flatMap((pid) => ['/PID', String(pid)])]
    if (!WIN) pids.forEach(killPosix)
    else if (pids.length && wait) spawnSync('taskkill', args, { windowsHide: true, timeout: 20_000 })
    else if (pids.length) execFile('taskkill', args, { windowsHide: true }, () => {})
  }
}

function killPosix(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    /* already gone */
  }
}

const isFile = (p: string): boolean => {
  try {
    return existsSync(p) && statSync(p).isFile()
  } catch {
    return false
  }
}

/** Env override, then the vendor's own install location, then PATH. The vendor
 *  location comes first because a CLI installed while the app is running is not
 *  on this process's PATH yet. */
export function findBinary(
  env: NodeJS.ProcessEnv,
  overrideVar: string,
  known: (string | undefined)[],
  names: string[]
): string | null {
  const override = env[overrideVar]
  if (override) return isFile(override) ? override : null
  for (const p of known) if (p && isFile(p)) return p
  const path = env.PATH ?? env.Path ?? ''
  for (const dir of path.split(delimiter)) {
    if (!dir) continue
    for (const name of names) {
      const p = join(dir.replace(/^"|"$/g, ''), name)
      if (isFile(p)) return p
    }
  }
  return null
}

export interface RunResult {
  /** null = could not start, was killed, or timed out. */
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

/** Run to completion. Never rejects. */
export function runOnce(binary: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 10_000): Promise<RunResult> {
  return new Promise((resolve) => {
    const out: RunResult = { code: null, stdout: '', stderr: '', timedOut: false }
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawnCli(binary, args, { env })
    } catch (e) {
      resolve({ ...out, stderr: String(e) })
      return
    }
    const timer = setTimeout(() => {
      out.timedOut = true
      killTree(child.pid)
    }, timeoutMs)
    child.stdout.setEncoding('utf8').on('data', (d: string) => (out.stdout += d))
    child.stderr.setEncoding('utf8').on('data', (d: string) => (out.stderr += d))
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ ...out, stderr: out.stderr + e.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ...out, code: out.timedOut ? null : code })
    })
    child.stdin.end()
  })
}

/** Write a file a CLI is about to read, and return its path. */
export function put(path: string, content: string): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, { mode: 0o600 })
  return path
}

/** Team tools can wait on a teammate, far past the CLIs' own tool limits. */
export const CHANNEL_TIMEOUT_SEC = 900

export const versionOf = async (binary: string, env: NodeJS.ProcessEnv): Promise<string | null> =>
  /\d+\.\d+(?:\.\d+)?[\w.-]*/.exec((await runOnce(binary, ['--version'], env)).stdout)?.[0] ?? null

/** Keeps the last few KB of stderr, which is where a dying CLI says why. */
export class Tail {
  private text = ''
  push(s: string): void {
    this.text = (this.text + s).slice(-4000)
  }
  clear(): void {
    this.text = ''
  }
  get value(): string {
    // eslint-disable-next-line no-control-regex
    return this.text.replace(/\u001b\[[0-9;]*m/g, '').trim()
  }
}
