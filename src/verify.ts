import { stat, readdir, readFile } from 'node:fs/promises'
import { resolve, join, dirname, delimiter } from 'node:path'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import type { Check, Evidence } from './model.ts'

export type Preflight = { childProcess: boolean; checks: { checkID: string; available: boolean; reason?: string }[] }
export type CheckResult = Omit<Evidence, 'id' | 'recordID' | 'taskID' | 'checkID' | 'buildRunID'>
export const MAX_SCREENSHOT_COUNT = 40
export const MAX_SCREENSHOT_BYTES = 50 * 1024 * 1024
const OUTPUT_LIMIT = 4000
const OUTPUT_HEAD = 1200
const OUTPUT_MARKER = '\n...[truncated]...\n'
const PLAYWRIGHT_PKGS = ['playwright', '@playwright/test'] as const
export function clipOutput(text: string, limit = OUTPUT_LIMIT, head = OUTPUT_HEAD) {
  if (text.length <= limit) return text
  if (limit <= OUTPUT_MARKER.length) return text.slice(0, limit)
  const headLen = Math.min(head, Math.max(0, limit - OUTPUT_MARKER.length))
  const tailLen = Math.max(0, limit - headLen - OUTPUT_MARKER.length)
  return text.slice(0, headLen) + OUTPUT_MARKER + (tailLen ? text.slice(-tailLen) : '')
}
function tokenizeCommand(command: string): string[] {
  const tokens: string[] = []
  for (const match of command.matchAll(/"([^"]+)"|'([^']+)'|(\S+)/g)) {
    const value = match[1] ?? match[2] ?? match[3]
    if (value) tokens.push(value)
  }
  return tokens
}
async function hasPlaywrightInNodeModules(nodeModulesDir: string): Promise<boolean> {
  for (const name of PLAYWRIGHT_PKGS) {
    try { if ((await stat(join(nodeModulesDir, ...name.split('/'), 'package.json'))).isFile()) return true } catch {}
  }
  return false
}
async function hasPlaywrightFromDir(startDir: string): Promise<boolean> {
  let current = resolve(startDir)
  while (true) {
    if (await hasPlaywrightInNodeModules(join(current, 'node_modules'))) return true
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
}
async function readNpmScript(directory: string, tokens: string[]): Promise<string | undefined> {
  const bin = (tokens[0] ?? '').toLowerCase()
  if (!['npm', 'npm.cmd', 'pnpm', 'pnpm.cmd', 'yarn', 'yarn.cmd', 'bun', 'bun.exe'].includes(bin)) return undefined
  const name = tokens[1] === 'run' ? tokens[2] : tokens[1]
  if (!name || name.startsWith('-')) return undefined
  try {
    const pkg = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }
    return typeof pkg.scripts?.[name] === 'string' ? pkg.scripts[name] : undefined
  } catch { return undefined }
}
async function commandScriptFiles(directory: string, command: string, depth = 0): Promise<string[]> {
  const files: string[] = []
  let segDir = resolve(directory)
  for (const segment of command.split(/&&|\|\||;/)) {
    const tokens = tokenizeCommand(segment)
    if (!tokens.length) continue
    if (/^(?:cd|chdir|pushd|set-location)$/i.test(tokens[0])) {
      const target = tokens.slice(1).find(token => !token.startsWith('-') && !/^\/d$/i.test(token))
      if (target) segDir = resolve(segDir, target)
      continue
    }
    if (depth === 0) {
      const script = await readNpmScript(segDir, tokens)
      if (script) files.push(...await commandScriptFiles(segDir, script, 1))
    }
    for (const token of tokens) {
      if (!/\.(?:m?[jt]s|c[jt]s)$/i.test(token)) continue
      const candidate = resolve(segDir, token)
      try { if ((await stat(candidate)).isFile()) files.push(candidate) } catch {}
    }
  }
  return [...new Set(files)]
}
async function hasPlaywrightFallback(directory: string, command: string): Promise<boolean> {
  if (await hasPlaywrightFromDir(directory)) return true
  for (const entry of (process.env.NODE_PATH ?? '').split(delimiter)) {
    if (entry && await hasPlaywrightInNodeModules(entry)) return true
  }
  for (const file of await commandScriptFiles(directory, command)) {
    const fileDir = dirname(file)
    if (await hasPlaywrightFromDir(fileDir)) return true
    let text = ''
    try { text = (await readFile(file, 'utf8')).slice(0, 16384) } catch { continue }
    for (const match of text.matchAll(/['"`]([^'"`\r\n]*(?:package\.json|node_modules[\\/][^'"`\r\n]+))['"`]/g)) {
      const ref = match[1]
      if (!ref || /^https?:\/\//i.test(ref)) continue
      const clean = ref.startsWith('file://') ? decodeURIComponent(ref.replace(/^file:\/\/\/?(?=[a-z]:)/i, '').replace(/^file:\/\//i, '')) : ref
      const targetDir = clean.endsWith('package.json')
        ? dirname(resolve(fileDir, clean))
        : resolve(fileDir, clean.split(/node_modules/i)[0])
      if (await hasPlaywrightFromDir(targetDir)) return true
    }
  }
  return false
}
const childProcess = () => import('node:child_process')
export async function preflight(directory: string, checks: Check[], importer = childProcess, requireFrom = createRequire): Promise<Preflight> {
  let available = false
  try { await importer(); available = true } catch {}
  let exists = false
  try { exists = (await stat(directory)).isDirectory() } catch {}
  const results = await Promise.all(checks.map(async check => {
    let reason = !available ? 'child_process unavailable' : !exists ? 'directory unavailable' : ''
    if (!reason && check.adapter === 'playwright') {
      const require = requireFrom(resolve(directory, 'package.json'))
      let found = false
      for (const name of PLAYWRIGHT_PKGS) { try { require.resolve(name); found = true; break } catch {} }
      if (!found && requireFrom === createRequire) found = await hasPlaywrightFallback(directory, check.command)
      if (!found) reason = 'Playwright package unavailable'
    }
    return { checkID: check.id, available: !reason, ...(reason ? { reason } : {}) }
  }))
  return { childProcess: available, checks: results }
}
export async function runCheck(directory: string, check: Check, signal?: AbortSignal, importer = childProcess): Promise<CheckResult> {
  const startedAt = Date.now(); let output = ''; let head = ''; let tail = ''; let overflow = false; let timedOut = false
  const { spawn } = await importer()
  signal?.throwIfAborted()
  const exitCode = await new Promise<number>((done, reject) => {
    const child = spawn(check.command, { shell: true, cwd: directory, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...(process.platform !== 'win32' ? { detached: true } : {}) })
    const tailBudget = OUTPUT_LIMIT - OUTPUT_HEAD - OUTPUT_MARKER.length
    const append = (data: Buffer) => {
      const chunk = data.toString()
      if (!overflow) {
        output += chunk
        if (output.length > OUTPUT_LIMIT) {
          overflow = true
          head = output.slice(0, OUTPUT_HEAD)
          tail = output.slice(-tailBudget)
          output = ''
        }
      } else {
        tail = (tail + chunk).slice(-tailBudget)
      }
    }
    child.stdout?.on('data', append); child.stderr?.on('data', append)
    function kill() {
      if (process.platform === 'win32' && child.pid) {
        const kill = spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true })
        kill.on('error', reject)
      } else {
        try { if (!child.pid) throw Error('missing pid'); process.kill(-child.pid, 'SIGKILL') }
        catch { child.kill('SIGKILL') }
      }
    }
    const timer = setTimeout(() => { timedOut = true; kill() }, check.timeoutMs ?? 300000)
    const abort = () => { kill() }
    signal?.addEventListener('abort', abort, { once: true })
    let exitTimer: ReturnType<typeof setTimeout> | undefined
    function cleanup() { clearTimeout(timer); clearTimeout(exitTimer); signal?.removeEventListener('abort', abort) }
    child.on('error', error => { cleanup(); reject(error) })
    child.on('exit', code => { exitTimer = setTimeout(() => { cleanup(); done(code ?? -1) }, 2000) })
    child.on('close', code => { cleanup(); done(code ?? -1) })
  })
  signal?.throwIfAborted()
  const screenshots: Evidence['screenshots'] = []
  let capReason: string | undefined
  if (check.adapter === 'playwright' && exitCode === 0 && !timedOut) {
    const found: { path: string; bytes: number }[] = []
    async function collect(path: string) {
      let entries
      try { entries = await readdir(path, { withFileTypes: true }) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
      for (const entry of entries) {
        const file = join(path, entry.name)
        if (entry.isDirectory()) await collect(file)
        else if (entry.isFile() && /\.png$/i.test(entry.name)) {
          const info = await stat(file)
          if (info.mtimeMs >= startedAt - 20) found.push({ path: file, bytes: info.size })
        }
      }
    }
    await collect(resolve(directory, check.screenshotDir ?? '.screenshots'))
    found.sort((a, b) => a.path.localeCompare(b.path))
    const totalBytes = found.reduce((sum, item) => sum + item.bytes, 0)
    if (found.length > MAX_SCREENSHOT_COUNT) capReason = `screenshot cap exceeded: ${found.length} files exceeds limit ${MAX_SCREENSHOT_COUNT}`
    else if (totalBytes > MAX_SCREENSHOT_BYTES) capReason = `screenshot cap exceeded: ${totalBytes} bytes exceeds limit ${MAX_SCREENSHOT_BYTES}`
    else for (const item of found) screenshots.push({ path: item.path, sha256: createHash('sha256').update(await readFile(item.path)).digest('hex'), bytes: item.bytes })
  }
  const endedAt = Date.now()
  const finalOutput = overflow ? head + OUTPUT_MARKER + tail : output
  return { result: exitCode !== 0 || timedOut || capReason ? 'failed' : check.adapter === 'playwright' && !screenshots.length ? 'unverified' : 'passed', source: 'adapter', exitCode, output: finalOutput, screenshots,
    ...(timedOut ? { reason: 'check timed out' } : capReason ? { reason: capReason } : check.adapter === 'playwright' && !screenshots.length && exitCode === 0 ? { reason: 'no screenshots produced' } : {}), startedAt, endedAt, durationMs: endedAt - startedAt }
}
