import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clipOutput, preflight, runCheck, MAX_SCREENSHOT_COUNT, MAX_SCREENSHOT_BYTES } from '../src/verify.ts'
import { EventEmitter } from 'node:events'
import type { Check } from '../src/model.ts'
import { mkdir, mkdtemp, writeFile, rm, utimes, symlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
const check: Check = { id: 'check', name: 'Test', adapter: 'command', command: 'test', policy: 'automated-required' }
test('non-Windows checks detach, kill the process group and fall back to child kill', async t => {
  t.mock.property(process, 'platform', 'linux')
  for (const fallback of [false, true]) {
    const calls: any[] = []; const child = new EventEmitter() as any; child.pid = 123
    child.kill = (signal: string) => { calls.push(['child', signal]); setImmediate(() => child.emit('close', 1)) }
    const kill = t.mock.method(process, 'kill', (pid: number, signal: string) => { calls.push([pid, signal]); if (fallback) throw Error('missing group'); setImmediate(() => child.emit('close', 1)); return true })
    const controller = new AbortController(); let options: any
    const importer = async () => ({ spawn: (_: string, input: any) => { options = input; return child } }) as any
    const result = runCheck('.', check, controller.signal, importer)
    await new Promise(resolve => setImmediate(resolve)); controller.abort()
    await assert.rejects(result, /abort/i)
    assert.equal(options.detached, true); assert.deepEqual(calls[0], [-123, 'SIGKILL'])
    assert.equal(calls.length, fallback ? 2 : 1)
    kill.mock.restore()
  }
})
test('exit resolves after two seconds when inherited pipes never close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const child = new EventEmitter() as any
  const result = runCheck('.', check, undefined, async () => ({ spawn: () => child }) as any)
  await new Promise(resolve => setImmediate(resolve)); child.emit('exit', 0)
  t.mock.timers.tick(2000)
  assert.equal((await result).result, 'passed')
})
test('abort kills the check and ignores stdin without creating a result', async () => {
  const controller = new AbortController(); const calls: any[] = []
  const child = new EventEmitter() as any; child.pid = 123; child.kill = () => setImmediate(() => child.emit('close', 1))
  const spawn = async () => ({ spawn: (...args: any[]) => {
    calls.push(args)
    if (calls.length === 1) return child
    setImmediate(() => child.emit('close', 1)); return new EventEmitter()
  } }) as any
  const result = runCheck('.', check, controller.signal, spawn)
  await new Promise(resolve => setImmediate(resolve)); controller.abort()
  await assert.rejects(result, /abort/i)
  assert.deepEqual(calls[0][1].stdio, ['ignore', 'pipe', 'pipe'])
  if (process.platform === 'win32') assert.deepEqual(calls[1].slice(0, 2), ['taskkill', ['/T', '/F', '/PID', '123']])
})
test('preflight guards missing child_process, missing directory and missing Playwright', async () => {
  const missing = await preflight('.', [check], async () => { throw Error('missing') })
  assert.equal(missing.childProcess, false); assert.equal(missing.checks[0].available, false)
  assert.equal((await preflight('./does-not-exist', [check])).checks[0].reason, 'directory unavailable')
  const requireFrom = (() => ({ resolve: () => { throw Error('missing') } })) as any
  assert.equal((await preflight('.', [{ ...check, adapter: 'playwright' }], undefined, requireFrom)).checks[0].reason, 'Playwright package unavailable')
  assert.equal((await preflight('.', [check])).checks[0].available, true)
})
function importer(code: number, output = '') {
  return async () => ({ spawn: () => {
    const child = new EventEmitter() as any; child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
    setImmediate(() => { child.stdout.emit('data', Buffer.from(output)); child.emit('close', code) })
    return child
  } }) as any
}
test('adapter records exit, head+tail output and no-screenshot unverified rather than pass', async () => {
  const big = 'HEAD_ROOT_ERROR\n' + 'x'.repeat(5000) + '\nTAIL_SUMMARY_LINE'
  const passed = await runCheck('.', check, undefined, importer(0, big))
  assert.equal(passed.result, 'passed'); assert.equal(passed.output?.length, 4000)
  assert.match(passed.output ?? '', /^HEAD_ROOT_ERROR/)
  assert.match(passed.output ?? '', /\.\.\.\[truncated\]\.\.\./)
  assert.match(passed.output ?? '', /TAIL_SUMMARY_LINE$/)
  assert.equal(clipOutput('short', 4000, 1200), 'short')
  assert.equal(clipOutput('0123456789abcdef', 10, 4), '0123456789')
  const clipped = clipOutput(big, 2400, 900)
  assert.equal(clipped.length, 2400)
  assert.match(clipped, /^HEAD_ROOT_ERROR/)
  assert.match(clipped, /TAIL_SUMMARY_LINE$/)
  assert.equal((await runCheck('.', check, undefined, importer(1))).result, 'failed')
  const empty = await runCheck('.', { ...check, adapter: 'playwright', screenshotDir: 'does-not-exist' }, undefined, importer(0))
  assert.equal(empty.result, 'unverified'); assert.equal(empty.reason, 'no screenshots produced')
})
test('Playwright collects only fresh PNGs and hashes bytes', async () => {
  await mkdir('.screenshots', { recursive: true })
  const directory = await mkdtemp(resolve('.screenshots', 'm4-adapter-'))
  try {
    await mkdir(join(directory, '.screenshots'))
    await writeFile(join(directory, '.screenshots', 'old.png'), 'old')
    await utimes(join(directory, '.screenshots', 'old.png'), 1, 1)
    const spawn = async () => ({ spawn: () => {
      const child = new EventEmitter() as any
      setImmediate(async () => { await writeFile(join(directory, '.screenshots', 'new.png'), 'png'); await utimes(join(directory, '.screenshots', 'new.png'), new Date(Date.now() + 1000), new Date(Date.now() + 1000)); child.emit('close', 0) })
      return child
    } }) as any
    const result = await runCheck(directory, { ...check, adapter: 'playwright' }, undefined, spawn)
    assert.equal(result.result, 'passed'); assert.equal(result.screenshots.length, 1); assert.equal(result.screenshots[0].bytes, 3); assert.match(result.screenshots[0].sha256, /^[a-f0-9]{64}$/)
  } finally { await rm(directory, { recursive: true }) }
})
test('Windows timeout requests taskkill for the process tree and records failure', async t => {
  if (process.platform !== 'win32') return
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls: any[] = []; const child = new EventEmitter() as any; child.pid = 123
  const spawn = async () => ({ spawn: (...args: any[]) => {
    calls.push(args)
    if (calls.length === 1) return child
    setImmediate(() => child.emit('close', 1))
    return new EventEmitter()
  } }) as any
  const result = runCheck('.', { ...check, timeoutMs: 10 }, undefined, spawn)
  await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(10)
  assert.equal((await result).reason, 'check timed out')
  assert.deepEqual(calls[1].slice(0, 2), ['taskkill', ['/T', '/F', '/PID', '123']])
})
test('Playwright fails loudly when screenshot count or total bytes exceed caps', async () => {
  await mkdir('.screenshots', { recursive: true })
  const directory = await mkdtemp(resolve('.screenshots', 'm7-caps-'))
  try {
    const dir = join(directory, '.screenshots')
    await mkdir(dir)
    const countSpawn = async () => ({ spawn: () => {
      const child = new EventEmitter() as any
      setImmediate(async () => {
        const future = new Date(Date.now() + 1000)
        for (let i = 0; i < MAX_SCREENSHOT_COUNT + 1; i++) {
          const file = join(dir, `shot-${i}.png`)
          await writeFile(file, 'png'); await utimes(file, future, future)
        }
        child.emit('close', 0)
      })
      return child
    } }) as any
    const overCount = await runCheck(directory, { ...check, adapter: 'playwright' }, undefined, countSpawn)
    assert.equal(overCount.result, 'failed')
    assert.deepEqual(overCount.screenshots, [])
    assert.match(overCount.reason ?? '', /screenshot cap exceeded: 41 files exceeds limit 40/)

    const bytesDir = join(directory, 'big-shots')
    await mkdir(bytesDir)
    const bytesSpawn = async () => ({ spawn: () => {
      const child = new EventEmitter() as any
      setImmediate(async () => {
        const future = new Date(Date.now() + 1000)
        const file = join(bytesDir, 'huge.png')
        await writeFile(file, Buffer.alloc(MAX_SCREENSHOT_BYTES + 1))
        await utimes(file, future, future)
        child.emit('close', 0)
      })
      return child
    } }) as any
    const overBytes = await runCheck(directory, { ...check, adapter: 'playwright', screenshotDir: 'big-shots' }, undefined, bytesSpawn)
    assert.equal(overBytes.result, 'failed')
    assert.deepEqual(overBytes.screenshots, [])
    assert.match(overBytes.reason ?? '', /screenshot cap exceeded: .* bytes exceeds limit/)
  } finally { await rm(directory, { recursive: true }) }
})
test('preflight resolves Playwright via junction/ancestor stat, external script dirs, npm scripts and createRequire targets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-pw-preflight-'))
  try {
    const appDir = join(root, 'app')
    const protoDir = join(appDir, 'design-prototype')
    const toolsPw = join(root, 'tools', 'playwright', 'node_modules', 'playwright')
    const skillScripts = join(root, 'skills', 'verify-ui', 'scripts')
    const skillPw = join(root, 'skills', 'verify-ui', 'node_modules', '@playwright', 'test')
    await mkdir(protoDir, { recursive: true })
    await mkdir(toolsPw, { recursive: true })
    await mkdir(skillScripts, { recursive: true })
    await mkdir(skillPw, { recursive: true })
    // package.json without index.js so Node createRequire.resolve('playwright') throws and exercises the stat fallback
    await writeFile(join(toolsPw, 'package.json'), JSON.stringify({ name: 'playwright', main: 'missing.js' }))
    await writeFile(join(skillPw, 'package.json'), JSON.stringify({ name: '@playwright/test', main: 'missing.js' }))
    await writeFile(join(root, 'tools', 'playwright', 'package.json'), JSON.stringify({ name: 'tools-playwright' }))
    await writeFile(join(skillScripts, 'verify-ui.mjs'), 'import { chromium } from "playwright";\n')
    await writeFile(join(protoDir, 'verify-review.mjs'), "import { createRequire } from 'node:module';\nconst r = createRequire(new URL('../../tools/playwright/package.json', import.meta.url));\n")
    await writeFile(join(appDir, 'package.json'), JSON.stringify({ name: 'app', scripts: { 'verify:ui': 'cd design-prototype && node verify-review.mjs' } }))

    // Unrelated command in a directory with no local Playwright still fails
    const missing = await preflight(appDir, [{ ...check, adapter: 'playwright', command: 'node missing.mjs' }])
    assert.equal(missing.checks[0].available, false)
    assert.equal(missing.checks[0].reason, 'Playwright package unavailable')

    // External script whose ancestor has node_modules/@playwright/test
    const viaSkill = await preflight(appDir, [{ ...check, adapter: 'playwright', command: `node "${join(skillScripts, 'verify-ui.mjs')}" http://localhost` }])
    assert.equal(viaSkill.checks[0].available, true)

    // Local script referencing shared tools/playwright/package.json via createRequire + cd / npm run
    const viaDirect = await preflight(appDir, [{ ...check, adapter: 'playwright', command: 'node design-prototype/verify-review.mjs' }])
    assert.equal(viaDirect.checks[0].available, true)
    const viaNpm = await preflight(appDir, [{ ...check, adapter: 'playwright', command: 'npm run verify:ui' }])
    assert.equal(viaNpm.checks[0].available, true)

    // A local runner can receive its shared Playwright import URL through argv.
    const sharedEntry = join(toolsPw, 'shared entry.mjs')
    await writeFile(sharedEntry, 'export const chromium = {};\n')
    const viaArgument = await preflight(appDir, [{ ...check, adapter: 'playwright', command: `node missing.mjs "${pathToFileURL(sharedEntry).href}"` }])
    assert.equal(viaArgument.checks[0].available, true, 'Shared Playwright file-URL arguments must be detected')
    const malformed = await preflight(appDir, [{ ...check, adapter: 'playwright', command: 'node missing.mjs file:///bad%ZZ.mjs' }])
    assert.equal(malformed.checks[0].reason, 'Playwright package unavailable')

    // Junction / symlink inside app/node_modules/playwright resolves via stat even when createRequire.resolve fails
    await mkdir(join(appDir, 'node_modules'), { recursive: true })
    await symlink(toolsPw, join(appDir, 'node_modules', 'playwright'), process.platform === 'win32' ? 'junction' : 'dir')
    const viaJunction = await preflight(appDir, [{ ...check, adapter: 'playwright', command: 'node missing.mjs' }])
    assert.equal(viaJunction.checks[0].available, true)
  } finally { await rm(root, { recursive: true, force: true }) }
})
test('runCheck resolves repo-relative cwd, resolves screenshotDir inside cwd, rejects traversal, and fails clearly when cwd is missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-verify-cwd-'))
  try {
    const pkgDir = join(root, 'packages', 'web')
    await mkdir(pkgDir, { recursive: true })
    await writeFile(join(pkgDir, 'marker.txt'), 'ok')
    const passed = await runCheck(root, {
      ...check,
      cwd: 'packages/web',
      command: `node -e "const fs=require('node:fs');console.log(process.cwd());if(!fs.existsSync('marker.txt'))process.exit(2)"`,
    })
    assert.equal(passed.result, 'passed')
    assert.ok(passed.output?.toLowerCase().includes(pkgDir.toLowerCase()))

    // Playwright relative screenshotDir resolves against resolved check.cwd
    const shotsScript = `node -e "const fs=require('node:fs');fs.mkdirSync('shots',{recursive:true});fs.writeFileSync('shots/page.png',Buffer.from([137,80,78,71,13,10,26,10,1]))"`
    const pwRes = await runCheck(root, {
      ...check,
      adapter: 'playwright',
      cwd: 'packages/web',
      screenshotDir: 'shots',
      command: shotsScript,
    })
    assert.equal(pwRes.result, 'passed')
    assert.equal(pwRes.screenshots.length, 1)
    assert.equal(pwRes.screenshots[0].path, join(pkgDir, 'shots', 'page.png'))

    // Missing cwd at runtime fails clearly with dedicated reason
    const missing = await runCheck(root, { ...check, cwd: 'packages/does-not-exist', command: 'node -e "process.exit(0)"' })
    assert.equal(missing.result, 'failed')
    assert.equal(missing.reason, 'check cwd not found: packages/does-not-exist')

    // Traversal and absolute paths are rejected cleanly
    const traversal = await runCheck(root, { ...check, cwd: '../escape', command: 'node -e "process.exit(0)"' })
    assert.equal(traversal.result, 'failed')
    assert.match(traversal.reason ?? '', /^invalid check cwd:/)

    const abs = await runCheck(root, { ...check, cwd: root, command: 'node -e "process.exit(0)"' })
    assert.equal(abs.result, 'failed')
    assert.match(abs.reason ?? '', /^invalid check cwd:/)

    // preflight rejects invalid cwd
    const badPreflight = await preflight(root, [{ ...check, cwd: '../escape' }])
    assert.equal(badPreflight.checks[0].available, false)
    assert.match(badPreflight.checks[0].reason ?? '', /^invalid check cwd:/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
