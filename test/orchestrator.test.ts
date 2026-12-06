import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Plugin } from '@opencode/plugin'
import { Tool } from '@opencode/schema/tool'
import { setup, evaluateApproval } from '../src/server.ts'
import { captureWorkspaceSnapshot, diffWorkspaceSnapshots, createOrchestrator, formatParentNotice } from '../src/orchestrator.ts'
import { createStore } from '../src/store.ts'
import { memoryStorage } from './helpers.ts'
import { preflight, runCheck } from '../src/verify.ts'
import type { Check } from '../src/model.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, writeFile, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { createHash } from 'node:crypto'
const execFileAsync = promisify(execFile)

const done = { outcome: 'done', summary: 'Built', checks: [{ command: 'npm test', result: 'passed' }] }
const approve = { verdict: 'approve', summary: 'Reviewed', findings: [], inspected: [] }
const changes = { verdict: 'changes', summary: 'Fix needed', findings: [{ severity: 'major', text: 'Add the missing assertion' }] }
const tick = () => new Promise(resolve => setImmediate(resolve))
async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 100; i++) { if (await check()) return; await tick() }
  assert.fail('Orchestration did not reach the expected state')
}
async function harness(options: object = {}, storage = memoryStorage(), adapter = { preflight, runCheck }, directory = '/project') {
  const created: any[] = []; const prompts: any[] = []; const synthetics: any[] = []; const interrupts: string[] = []; const assertions: any[] = []; const events: any[] = []
  const waits = new Map<string, () => void>()
  const toolHooks = new Map<string, ((input: any) => void)[]>()
  const sessionHooks = new Map<string, ((input: any) => void)[]>()
  let handlers: any; let tool: any; let evaluateHook: any; let deny = false; let promptFailure = false; let syntheticFailure = false; let hangingInterrupt = false; let hangingGet = false; let workerGets = 0
  let hold = false; let allow: () => void = () => {}
  const tokens = { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 4 } }
  const ctx = { storage, location: { directory, project: { id: 'project' } }, options: { roles: { builder: { providerID: 'test', id: 'build', variant: 'medium' }, reviewer: { providerID: 'test', id: 'review', variant: 'high' } }, ...options },
    model: { list: async () => ({ data: [{ id: 'review', providerID: 'test', capabilities: { input: ['text'] } }] }) },
    command: { transform: async () => ({ dispose: async () => {} }) },
    tool: {
      transform: async (edit: any) => { edit({ add: (value: any) => { if (value.name === 'relay_report') tool = value } }); return { dispose: async () => {} } },
      hook: async (name: string, fn: any) => {
        const list = toolHooks.get(name) ?? []; list.push(fn); toolHooks.set(name, list)
        return { dispose: async () => { const current = toolHooks.get(name); if (current) toolHooks.set(name, current.filter(item => item !== fn)) } }
      },
    },
    permission: { hook: async (_: string, fn: any) => { evaluateHook = fn; return { dispose: async () => {} } }, list: async () => [], reply: async () => {}, assert: async (input: any) => { assertions.push(input); if (deny) throw { _tag: 'Permission.DeclinedError' }; if (hold) await new Promise<void>(resolve => { allow = resolve }) } },
    rpc: { register: async (_: unknown, value: any) => { handlers = value; return { dispose: async () => {}, events: { emit: async (_: string, event: any) => { events.push(event) } } } } },
    session: {
      update: async () => {},
      hook: async (name: string, fn: any) => {
        const list = sessionHooks.get(name) ?? []; list.push(fn); sessionHooks.set(name, list)
        return { dispose: async () => { const current = sessionHooks.get(name); if (current) sessionHooks.set(name, current.filter(item => item !== fn)) } }
      },
      create: async (input: any) => { const id = `worker-${created.length + 1}`; created.push({ ...input, id }); return { id } },
      get: async ({ sessionID }: { sessionID: string }) => { if (sessionID.startsWith('worker-')) { workerGets++; if (hangingGet) await new Promise(() => {}) }; return { projectID: 'project', location: { directory }, tokens } },
      prompt: async (input: any) => { prompts.push(input); if (promptFailure) throw Error('expected prompt failure') },
      synthetic: async (input: any) => { synthetics.push(input); if (syntheticFailure) throw Error('parent session unavailable') },
      wait: async ({ sessionID }: any) => new Promise<void>(resolve => { waits.set(sessionID, resolve) }),
      interrupt: async ({ sessionID }: any) => { interrupts.push(sessionID); if (hangingInterrupt) await new Promise(() => {}); waits.get(sessionID)?.(); return { interrupted: true } },
    },
  } as unknown as Plugin.Context
  const dispose = await setup(ctx, adapter)
  const context = { error: (type: string, message: string, data: object) => ({ type, message, data }) }
  const call = (method: string, input: object) => handlers[method](input, context)
  const store = createStore(storage, { directory, projectID: 'project' })
  async function plan(count = 1, checks: Check[] = []) {
    let record = await call('createRecord', { title: 'Plan', sessionID: 'parent' })
    for (let i = 0; i < count; i++) record = await call('mutate', { recordID: record.id, expectedRevision: record.revision, op: { type: 'addTask', title: `Task ${i + 1}` } })
    for (const check of checks) record = await call('mutate', { recordID: record.id, expectedRevision: record.revision, op: { type: 'addCheck', check } })
    await call('requestApproval', { recordID: record.id, expectedRevision: record.revision, kind: 'plan' })
    await until(async () => (await store.get(record.id)).phase === 'approved')
    return store.get(record.id)
  }
  const mutate = async (id: string, op: object) => call('mutate', { recordID: id, expectedRevision: (await store.get(id)).revision, op })
  const report = (sessionID: string, input: unknown) => tool.execute(input, { sessionID })
  async function finish(index: number, reportInput?: unknown) {
    const id = created[index].id
    await until(async () => waits.has(id))
    if (reportInput) await report(id, reportInput)
    waits.get(id)!()
    await tick()
  }
  function activity(sessionID: string, kind: 'execute.before' | 'execute.after' | 'context' | 'model.request' | 'http.response' = 'execute.before') {
    const list = kind.startsWith('execute.') ? toolHooks.get(kind) : sessionHooks.get(kind)
    for (const fn of list ?? []) fn({ sessionID })
  }
  return { ctx, store, storage, call, plan, mutate, report, finish, activity, created, prompts, synthetics, interrupts, assertions, events, tokens, dispose, evaluate: (event: any) => evaluateHook(event), hold: () => { hold = true }, allow: () => allow(), deny: () => { deny = true }, failPrompt: () => { promptFailure = true }, failSynthetic: () => { syntheticFailure = true }, hangInterrupt: () => { hangingInterrupt = true }, hangGet: () => { hangingGet = true }, workerGets: () => workerGets }
}

for (const id of ['gemini-4-neon', 'glm-5.3-flash']) test(`${id} failed outcome falls back before the missing-report nudge and records the actual model`, async t => {
  const neon = { providerID: 'test', id, variant: 'high' }
  const starting = { providerID: 'other', id: 'starting', variant: 'medium' }
  const h = await harness({ roles: { builder: neon, reviewer: { providerID: 'test', id: 'review' } } })
  const switches: any[] = []
  ;(h.ctx.session as any).switchModel = async (input: any) => { switches.push(input) }
  t.mock.method(h.ctx.model, 'list', async () => ({ data: [{ ...starting, enabled: true, capabilities: { tools: true, input: ['text', 'image'] }, variants: [{ id: 'medium' }] }] }) as any)
  const get = h.ctx.session.get
  t.mock.method(h.ctx.session, 'get', async (input: any) => ({ ...await get(input), outcome: switches.length ? 'succeeded' : 'failed' }) as any)
  const record = await h.plan()
  await h.store.write(record.id, record.revision, current => { current.plannerSession = { previousModel: starting, tokensAtStart: h.tokens } })
  await h.mutate(record.id, { type: 'start' })
  await h.finish(0)
  await until(async () => h.prompts.length === 2)
  assert.deepEqual(switches, [{ sessionID: h.created[0].id, model: starting }])
  assert.match(h.prompts[1].text, /previous model failed/)
  assert.ok(h.synthetics.some(notice => notice.sessionID === 'parent' && /builder.*switched/.test(notice.text) && notice.text.includes(`test/${id} (high)`) && notice.text.includes('other/starting (medium)')))
  assert.doesNotMatch(h.prompts[1].text, /You finished without calling/)
  await h.finish(0, done)
  await until(async () => h.created.length === 2)
  assert.deepEqual((await h.store.listRuns(record.id))[0].model, starting)
  await h.finish(1, approve)
  await h.dispose()
})

const requiredCheck: Check = { id: 'check', name: 'Browser', adapter: 'playwright', command: 'npm test', policy: 'automated-required' }
for (const stage of ['prompt', 'wait', 'nudge', 'outcome']) test(`worker ${stage} interruption is not a model failure or automatic retry`, async t => {
  t.mock.method(console, 'error', () => {})
  const h = await harness()
  const prompt = h.ctx.session.prompt
  let calls = 0
  t.mock.method(h.ctx.session, 'prompt', async (input: Parameters<typeof prompt>[0]) => {
    calls++
    if (stage === 'prompt' || (stage === 'nudge' && calls === 2)) throw new DOMException('User interrupted', 'AbortError')
    await prompt(input)
  })
  t.mock.method(h.ctx.session, 'wait', async () => { if (stage === 'wait') throw new DOMException('User interrupted', 'AbortError') })
  const get = h.ctx.session.get
  t.mock.method(h.ctx.session, 'get', async (input: Parameters<typeof get>[0]) => ({ ...await get(input), outcome: stage === 'nudge' ? 'succeeded' : 'interrupted' }) as any)
  const record = await h.plan()
  await h.mutate(record.id, { type: 'start' })
  await until(async () => (await h.store.get(record.id)).phase === 'interrupted')
  const run = (await h.store.listRuns(record.id)).at(-1)!
  assert.notEqual(run.modelFailure, true)
  assert.equal(run.status, 'interrupted')
  assert.equal(calls, stage === 'nudge' ? 2 : 1)
  await until(async () => h.synthetics.length > 0)
  assert.ok(h.synthetics.every(notice => !/working chat model|model replacement|model stopped/.test(notice.text)))
  await h.dispose()
})
for (const role of ['builder', 'reviewer', 'reviewer-after-report']) test(`failed ${role} resumes the same stage and session on a newly selected model`, async t => {
  t.mock.method(console, 'error', () => {})
  const broken = { providerID: 'test', id: 'glm-5.3-flash' }
  const replacement = { providerID: 'other', id: 'replacement', variant: 'high' }
  let checkRuns = 0
  const adapter = { preflight: async (_: string, checks: Check[]) => ({ childProcess: true, checks: checks.map(check => ({ checkID: check.id, available: true })) }), runCheck: async () => { checkRuns++; return passed } }
  const h = await harness({ roles: { builder: broken, reviewer: { ...broken, id: 'review-broken' } } }, memoryStorage(), adapter)
  const switches: any[] = []
  let selected = broken
  let failing = false
  ;(h.ctx.session as any).switchModel = async (input: any) => { switches.push(input) }
  const get = h.ctx.session.get
  t.mock.method(h.ctx.session, 'get', async (input: any) => ({ ...await get(input), ...(input.sessionID === 'parent' ? { model: selected } : { outcome: failing ? 'failed' : 'succeeded' }) }) as any)
  t.mock.method(h.ctx.model, 'list', async () => ({ data: [broken, { ...broken, id: 'review-broken' }, replacement].map(model => ({ ...model, enabled: true, capabilities: { tools: true, input: ['text', 'image'] }, variants: [{ id: 'high' }] })) }) as any)
  let failAfterReport = false
  const wait = h.ctx.session.wait
  t.mock.method(h.ctx.session, 'wait', async (input: Parameters<typeof wait>[0]) => { await wait(input); if (failAfterReport) throw Error('transport failed after report') })
  const record = await h.plan(3, [{ ...requiredCheck, adapter: 'command' }])
  await h.mutate(record.id, { type: 'start' })
  await h.finish(0, done)
  await h.finish(1, approve)
  await until(async () => (await h.store.get(record.id)).tasks[0].status === 'completed' && h.created.length === 3)
  if (role !== 'builder') { await h.finish(2, done); await until(async () => h.created.length === 4) }
  const index = role !== 'builder' ? 3 : 2
  if (role !== 'builder') selected = { ...broken, id: 'review-broken' }
  failing = true
  failAfterReport = role === 'reviewer-after-report'
  await h.finish(index, failAfterReport ? approve : undefined)
  await until(async () => (await h.store.get(record.id)).phase === 'interrupted')
  assert.equal((await h.store.listRuns(record.id)).at(-1)!.modelFailure, true)
  await until(async () => h.synthetics.some(notice => /No further automatic model replacement/.test(notice.text)))
  const stopped = h.synthetics.find(notice => /No further automatic model replacement/.test(notice.text))
  assert.match(stopped.text, role === 'builder' ? /builder stopped on test\/glm-5.3-flash/ : /reviewer stopped on test\/review-broken/)
  assert.match(stopped.text, /\/relay-resume/)
  assert.match(stopped.text, /Saved role settings are unchanged/)
  const interrupted = await h.store.get(record.id)
  await h.store.write(record.id, interrupted.revision, current => { current.tasks[1].fixCycles = 1 })
  const before = await h.store.get(record.id)
  const count = h.created.length
  const checksBefore = checkRuns
  selected = replacement
  failing = false
  failAfterReport = false
  await h.mutate(record.id, { type: 'resume' })
  await until(async () => h.prompts.at(-1)?.text.includes('Continue the existing task and conversation after a model failure'))
  assert.equal(h.created.length, count)
  assert.deepEqual(switches.at(-1), { sessionID: h.created[index].id, model: replacement })
  assert.ok(h.synthetics.some(notice => notice.text.includes(`Relay ${role === 'builder' ? 'builder' : 'reviewer'} switched`) && notice.text.includes('other/replacement (high)')))
  const run = (await h.store.listRuns(record.id)).at(-1)!
  assert.equal(run.role, role === 'builder' ? 'builder' : 'reviewer')
  assert.equal(run.sessionID, h.created[index].id)
  assert.deepEqual(run.model, replacement)
  const after = await h.store.get(record.id)
  assert.deepEqual(after.tasks[0], before.tasks[0])
  assert.equal(after.tasks[1].fixCycles, 1)
  assert.equal(after.tasks[2].status, 'pending')
  assert.deepEqual(after.approvals, before.approvals)
  if (role !== 'builder') assert.equal(checkRuns, checksBefore)
  assert.equal((h.ctx.options as any).roles.builder.id, 'glm-5.3-flash')
  await h.finish(index, role !== 'builder' ? approve : done)
  if (role === 'builder') { await until(async () => h.created.length === count + 1); await h.finish(count, approve) }
  await until(async () => h.created.length === count + (role === 'builder' ? 2 : 1))
  await h.finish(h.created.length - 1, done)
  await until(async () => h.created.length === count + (role === 'builder' ? 3 : 2))
  await h.finish(h.created.length - 1, approve)
  await until(async () => (await h.store.get(record.id)).tasks.every(task => task.status === 'completed'))
  await h.dispose()
})
test('builder includes earlier failed attempts and reviewer reads effective widths at launch', async () => {
  const h = await harness()
  const record = await h.plan()
  await h.mutate(record.id, { type: 'start' })
  assert.match(h.prompts[0].text, /every check attempt.*including earlier failures.*maximum 20/)
  await h.storage.set('relay/config', { version: 1, widths: [480, 1600], updatedAt: 'now' })
  await h.finish(0, done)
  await until(async () => h.prompts.length === 2)
  assert.match(h.prompts[1].text, /effective screenshot widths are 480, 1600/)
  assert.match(h.prompts[1].text, /Enforce coverage of these widths across the attached screenshots/)
  assert.match(h.prompts[1].text, /Raise a major finding when an affected width has no attached screenshot/)
  assert.match(h.prompts[1].text, /Never require more saved PNGs than Relay's screenshot cap \(max 40 PNGs per check \/ 40 PNGs combined per review\)/)
  assert.match(h.prompts[1].text, /reject a multi-script suite for using representative captures to stay within the cap when full viewport\/theme assertions still run/)
  await h.mutate(record.id, { type: 'cancel' })
})
const passed = { result: 'passed' as const, source: 'adapter' as const, output: 'Passed', exitCode: 0, screenshots: [], startedAt: 1, endedAt: 2, durationMs: 1 }
test('withdraw prevents late sign-off and manual evidence; unbound manual accepts a validated input session', async () => {
  for (const manual of [false, true]) {
    const adapter = { preflight: async (_: string, checks: Check[]) => ({ childProcess: false, checks: checks.map(check => ({ checkID: check.id, available: false, reason: 'child_process unavailable' })) }), runCheck: async () => passed }
    const h = await harness({}, memoryStorage(), adapter)
    const p = await h.plan(1, manual ? [{ ...requiredCheck, policy: 'manual-allowed' }] : [])
    await h.mutate(p.id, { type: 'start' }); await h.finish(0, done)
    if (manual) await until(async () => (await h.store.get(p.id)).phase === 'interrupted')
    else { await h.finish(1, approve); await until(async () => (await h.store.get(p.id)).tasks.every(task => task.status === 'completed')) }
    let record = await h.store.get(p.id)
    if (manual) record = await h.store.write(record.id, record.revision, current => { delete current.sessionID })
    h.hold()
    const input = { id: record.id, revision: record.revision, taskID: record.tasks[0].id, checkID: 'check', note: 'Checked', sessionID: 'parent' }
    const work = manual ? h.call('recordManual', input) : h.call('signOff', { recordID: record.id, expectedRevision: record.revision })
    await until(async () => Boolean((await h.call('getSnapshot', { recordID: record.id })).pendingApproval))
    await tick()
    const pending = await h.call('getSnapshot', { recordID: record.id })
    const blocker = await h.store.create('Queue blocker')
    let release!: () => void
    const blocked = h.store.write(blocker.id, blocker.revision, async () => { await new Promise<void>(resolve => { release = resolve }) })
    await tick(); h.allow(); await tick()
    await h.call('withdrawApproval', { recordID: record.id, key: pending.pendingApproval.key })
    release(); await blocked
    assert.equal((await work).type, 'approval_withdrawn')
    assert.deepEqual(await h.store.get(record.id), record)
    if (manual) assert.equal((await h.store.listEvidence(record.id)).some(item => item.result === 'manually verified'), false)
  }
})
for (const action of ['interrupt', 'cancel']) test(`${action} aborts a check, discards its evidence and interrupt can resume`, async () => {
  let signal: AbortSignal | undefined; let calls = 0
  const adapter = { preflight: async (_: string, checks: Check[]) => ({ childProcess: true, checks: checks.map(check => ({ checkID: check.id, available: true })) }), runCheck: async (_: string, __: Check, value?: AbortSignal) => {
    calls++; signal = value
    if (calls > 1) return passed
    return new Promise<typeof passed>((_, reject) => value!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
  } }
  const h = await harness({}, memoryStorage(), adapter); const p = await h.plan(1, [requiredCheck]); await h.mutate(p.id, { type: 'start' }); await h.finish(0, done)
  await until(async () => Boolean(signal))
  await h.mutate(p.id, action === 'interrupt' ? { type: action, reason: 'Pause' } : { type: action })
  assert.equal(signal!.aborted, true); await tick(); assert.equal((await h.store.listEvidence(p.id)).length, 0)
  if (action === 'interrupt') { await h.mutate(p.id, { type: 'resume' }); await until(async () => h.created.length === 2); assert.equal(calls, 2); await h.mutate(p.id, { type: 'cancel' }) }
})
for (const missing of [false, true]) test(`screenshot ${missing ? 'missing' : 'hash mismatch'} blocks attachment`, async () => {
  const adapter = { preflight: async (_: string, checks: Check[]) => ({ childProcess: true, checks: checks.map(check => ({ checkID: check.id, available: true })) }), runCheck: async () => ({ ...passed, screenshots: [{ path: missing ? 'missing-screenshot.png' : 'package.json', sha256: 'wrong', bytes: 1 }] }) }
  const h = await harness({}, memoryStorage(), adapter)
  await h.storage.set('relay/image-probes/' + encodeURIComponent(JSON.stringify(['test', 'review', 'high'])), { status: 'verified' })
  const p = await h.plan(1, [requiredCheck]); await h.mutate(p.id, { type: 'start' }); await h.finish(0, done)
  await until(async () => (await h.store.get(p.id)).phase === 'interrupted')
  assert.equal((await h.store.get(p.id)).interruptReason, 'escalated: screenshot changed after check'); assert.equal(h.created.length, 1)
})
for (const reason of ['child_process unavailable', 'Playwright package unavailable']) test(`required ${reason} pauses before reviewer and resumes with plugin evidence`, async () => {
  let available = false
  const adapter = { preflight: async (_: string, checks: Check[]) => ({ childProcess: reason !== 'child_process unavailable' || available, checks: checks.map(check => ({ checkID: check.id, available, reason })) }), runCheck: async () => ({ ...passed, startedAt: Date.now(), endedAt: Date.now() + 1 }) }
  const h = await harness({}, memoryStorage(), adapter); const p = await h.plan(1, [requiredCheck])
  await h.mutate(p.id, { type: 'start' }); await h.finish(0, done)
  await until(async () => (await h.store.get(p.id)).phase === 'interrupted')
  assert.equal(h.created.length, 1); assert.equal((await h.store.get(p.id)).interruptReason, 'verification unavailable: Browser')
  assert.deepEqual((await h.call('listEvidence', { id: p.id })).map((item: any) => item.result), ['unverified'])
  available = true; await h.mutate(p.id, { type: 'resume' }); await until(async () => h.created.length === 2)
  assert.match(h.prompts[1].text, /plugin-run/); assert.match(h.prompts[1].text, /do not prove interactions or accessibility/)
  const runs = await h.store.listRuns(p.id); assert.equal(runs[1].evidenceIDs?.length, 1)
  await h.finish(1, approve); await until(async () => (await h.store.get(p.id)).tasks[0].status === 'completed')
  const r = await h.store.get(p.id)
  assert.equal((await h.call('signOff', { recordID: r.id, expectedRevision: r.revision })).phase, 'completed')
})
test('manual unavailable pauses, denied permission writes nothing, and accepted manual stays distinct', async () => {
  const adapter = { preflight: async (_: string, checks: Check[]) => ({ childProcess: false, checks: checks.map(check => ({ checkID: check.id, available: false, reason: 'child_process unavailable' })) }), runCheck: async () => passed }
  const h = await harness({}, memoryStorage(), adapter); const p = await h.plan(1, [{ ...requiredCheck, policy: 'manual-allowed' }])
  assert.equal(h.assertions[0].metadata.checkCount, 1)
  assert.deepEqual(h.assertions[0].metadata.checks, [{ name: 'Browser', command: 'npm test' }])
  await h.mutate(p.id, { type: 'start' }); await h.finish(0, done)
  await until(async () => (await h.store.get(p.id)).phase === 'interrupted')
  let r = await h.store.get(p.id)
  assert.equal(r.interruptReason, 'manual verification required: Browser')
  r = await h.call('recordManual', { id: p.id, revision: r.revision, taskID: p.tasks[0].id, checkID: 'check', note: 'Exercised interactions' })
  assert.equal(h.assertions.at(-1).action, 'relay.verify')
  assert.equal(h.assertions.at(-1).metadata.taskTitle, 'Task 1')
  assert.equal(h.assertions.at(-1).metadata.note, 'Exercised interactions')
  assert.deepEqual(h.assertions.at(-1).resources, [`${p.id}@${r.revision - 1}:${p.tasks[0].id}:check`])
  const evaluation = { action: 'relay.verify', effect: 'allow' as 'allow' | 'ask', message: '' }; evaluateApproval(evaluation); assert.equal(evaluation.effect, 'ask')
  await h.mutate(p.id, { type: 'resume' }); await until(async () => h.created.length === 2)
  assert.match(h.prompts[1].text, /manually verified by user/)
  assert.equal((await h.store.listEvidence(p.id)).at(-1)!.result, 'manually verified')
  await h.mutate(p.id, { type: 'cancel' })
  const denied = await harness({}, memoryStorage(), adapter); const d = await denied.plan(1, [{ ...requiredCheck, policy: 'manual-allowed' }])
  await denied.mutate(d.id, { type: 'start' }); await denied.finish(0, done)
  await until(async () => (await denied.store.get(d.id)).phase === 'interrupted'); denied.deny()
  const before = await denied.store.get(d.id)
  assert.equal((await denied.call('recordManual', { id: d.id, revision: before.revision, taskID: d.tasks[0].id, checkID: 'check', note: 'Checked' })).type, 'approval_denied')
  assert.deepEqual(await denied.store.get(d.id), before); assert.equal((await denied.store.listEvidence(d.id)).length, 1)
})
test('failed checks consume a fix cycle, include output and never offer manual; exhaustion escalates', async () => {
  const adapter = { preflight: async (_: string, checks: Check[]) => ({ childProcess: true, checks: checks.map(check => ({ checkID: check.id, available: true })) }), runCheck: async () => ({ ...passed, result: 'failed' as const, output: 'x'.repeat(2100) + 'Assertion failed', exitCode: 1 }) }
  const h = await harness({ limits: { maxFixCycles: 1 } }, memoryStorage(), adapter); const p = await h.plan(1, [{ ...requiredCheck, policy: 'manual-allowed' }])
  await h.mutate(p.id, { type: 'start' }); await h.finish(0, done)
  await until(async () => h.created.length === 2)
  assert.equal(h.created[1].title, 'Relay build: Task 1'); assert.match(h.prompts[1].text, /Failed check Browser/); assert.match(h.prompts[1].text, /Assertion failed/)
  assert.equal((await h.store.get(p.id)).tasks[0].fixCycles, 1)
  await h.finish(1, done); await until(async () => (await h.store.get(p.id)).phase === 'interrupted')
  assert.equal((await h.store.get(p.id)).interruptReason, 'escalated: fix cycles exhausted')
})
test('screenshots with unavailable reviewer image input escalate instead of launching review', async () => {
  const adapter = { preflight: async (_: string, checks: Check[]) => ({ childProcess: true, checks: checks.map(check => ({ checkID: check.id, available: true })) }), runCheck: async () => ({ ...passed, screenshots: [{ path: 'not-read.png', sha256: 'hash', bytes: 1 }] }) }
  const h = await harness({}, memoryStorage(), adapter); const p = await h.plan(1, [requiredCheck])
  await h.mutate(p.id, { type: 'start' }); await h.finish(0, done)
  await until(async () => (await h.store.get(p.id)).phase === 'interrupted')
  assert.equal((await h.store.get(p.id)).interruptReason, 'escalated: screenshot review unavailable'); assert.equal(h.created.length, 1)
})
for (const inspected of ['all', 'missing', 'absent', 'many', 'no-report']) test(`review receives every screenshot and ${inspected} inspected names enforce completion`, async () => {
  await mkdir('.screenshots', { recursive: true })
  const directory = await mkdtemp(resolve('.screenshots', 'm4-inline-'))
  try {
    const path = join(directory, 'page.png'); await writeFile(path, Buffer.from('png'))
    const hash = createHash('sha256').update('png').digest('hex')
    const images = [{ path, sha256: hash, bytes: 3 }]
    if (inspected === 'many') for (let index = 0; index < 11; index++) { const extra = join(directory, `page-${index}.png`); await writeFile(extra, Buffer.from('png')); images.push({ path: extra, sha256: hash, bytes: 3 }) }
    const adapter = { preflight: async (_: string, checks: Check[]) => ({ childProcess: true, checks: checks.map(check => ({ checkID: check.id, available: true })) }), runCheck: async () => ({ ...passed, screenshots: images }) }
    const h = await harness({}, memoryStorage(), adapter)
    await h.storage.set('relay/image-probes/' + encodeURIComponent(JSON.stringify(['test', 'review', 'high'])), { status: 'verified' })
    const p = await h.plan(1, [requiredCheck]); await h.mutate(p.id, { type: 'start' }); await h.finish(0, done)
    for (let attempt = 0; attempt < 200 && h.prompts.length !== 2; attempt++) await new Promise(resolve => setTimeout(resolve, 1))
    assert.equal(h.prompts.length, 2)
    assert.equal(h.prompts[1].files.length, images.length)
    assert.deepEqual(h.prompts[1].files[0], { uri: 'data:image/png;base64,cG5n', source: { type: 'inline' }, name: `page.png ${hash}` })
    assert.match(h.prompts[1].text, /Inspect every attached screenshot/)
    assert.deepEqual((await h.store.listRuns(p.id))[1].evidenceIDs, (await h.store.listEvidence(p.id)).map(item => item.id))
    const complete = ['all', 'many'].includes(inspected)
    const report = { ...approve, inspected: complete ? h.prompts[1].files.map((file: any) => file.name).concat('extra ignored') : [] } as { inspected?: string[] }
    if (inspected === 'absent') delete report.inspected
    await h.finish(1, inspected === 'no-report' ? undefined : report)
    if (!complete) {
      await until(async () => h.prompts.length === 3)
      await h.finish(1)
    }
    await until(async () => { const record = await h.store.get(p.id); return record.tasks[0].status === (complete ? 'completed' : 'blocked') })
    const record = await h.store.get(p.id)
    if (!complete) { assert.equal(record.phase, 'interrupted'); assert.equal(record.interruptReason, inspected === 'no-report' ? 'escalated: no report' : 'escalated: screenshot inspection incomplete') }
    await h.mutate(p.id, { type: 'cancel' })
  } finally { await rm(directory, { recursive: true }) }
})
test('run-time unverified pauses and a long-running adapter leaves interrupt queue free', async () => {
  let finish!: (value: any) => void
  const adapter = { preflight: async (_: string, checks: Check[]) => ({ childProcess: true, checks: checks.map(check => ({ checkID: check.id, available: true })) }), runCheck: async () => new Promise<typeof passed>(resolve => { finish = resolve }) }
  const h = await harness({}, memoryStorage(), adapter); const p = await h.plan(1, [requiredCheck])
  await h.mutate(p.id, { type: 'start' }); await h.finish(0, done); await until(async () => Boolean(finish))
  assert.equal((await h.mutate(p.id, { type: 'interrupt', reason: 'Pause during check' })).phase, 'interrupted')
  finish(passed); await tick(); await tick()
  assert.equal((await h.store.listEvidence(p.id)).length, 0); assert.equal(h.created.length, 1)
  const empty = { ...adapter, runCheck: async () => ({ ...passed, result: 'unverified' as const, reason: 'no screenshots produced' }) }
  const second = await harness({}, memoryStorage(), empty); const plan = await second.plan(1, [requiredCheck])
  await second.mutate(plan.id, { type: 'start' }); await second.finish(0, done)
  await until(async () => (await second.store.get(plan.id)).phase === 'interrupted')
  assert.equal((await second.store.get(plan.id)).interruptReason, 'verification unavailable: Browser')
})

test('successful build/review records audit tokens and requires explicit permission sign-off', async () => {
  const h = await harness(); const plan = await h.plan()
  await h.mutate(plan.id, { type: 'start' })
  await h.finish(0, done)
  await until(async () => h.created.length === 2)
  assert.equal(h.created[0].parentID, 'parent'); assert.deepEqual(h.created[0].location, { directory: '/project' })
  assert.equal(h.created[0].title, 'Relay build: Task 1')
  for (const [index, role] of ['builder', 'reviewer'].entries()) {
    const input = h.created[index]
    assert.deepEqual(input.model, { providerID: 'test', id: index ? 'review' : 'build', variant: index ? 'high' : 'medium' })
    assert.deepEqual(input.permissions, [
      ...['subagent', 'question', 'relay.approve', 'relay.signoff', 'relay.verify', 'relay.configure', 'relay_config_set', 'relay_plan_add', 'relay_plan_submit', 'relay_plan_cancel', 'relay_status', 'relay_explore'].map(action => ({ action, resource: '*', effect: 'deny' })),
      { action: 'shell', resource: '*opencode*', effect: 'deny' },
      ...(role === 'reviewer' ? ['edit', 'write', 'patch', 'apply_patch', 'multiedit', 'shell'].map(action => ({ action, resource: '*', effect: 'deny' })) : []),
    ])
  }
  assert.match(h.prompts[1].text, /self-reported, unverified/)
  await h.finish(1, approve)
  await until(async () => (await h.store.get(plan.id)).tasks[0].status === 'completed')
  let record = await h.store.get(plan.id)
  assert.equal(record.phase, 'running'); assert.equal(record.approvals.length, 1)
  assert.equal((await h.mutate(record.id, { type: 'complete' })).type, 'approval_required')
  const runs = await h.call('listRuns', { recordID: record.id })
  assert.equal(runs.length, 2)
  for (const run of runs) {
    assert.equal(run.status, 'reported'); assert.deepEqual(run.tokens, h.tokens); assert.ok(run.endedAt); assert.ok(run.durationMs >= 0); assert.equal(run.attempt, 1)
    assert.ok([...h.storage.data.keys()].some(key => key === `relay/runs/project/${record.id}/${run.id}`))
  }
  record = await h.call('signOff', { recordID: record.id, expectedRevision: record.revision })
  assert.equal(record.phase, 'completed'); assert.equal(h.assertions.at(-1).action, 'relay.signoff')
  assert.deepEqual(h.assertions.at(-1).resources, [`${record.id}@${record.revision - 1}`])
  assert.equal(record.approvals.length, 1)
  const evaluated = { action: 'relay.signoff', effect: 'allow' as 'allow' | 'ask', metadata: h.assertions.at(-1).metadata, message: '' }
  evaluateApproval(evaluated); assert.equal(evaluated.effect, 'ask'); assert.match(evaluated.message, /^Sign off Plan\? 1 tasks completed, revision \d+\.$/)
  await h.dispose()
})
test('review findings carry into the next build prompt and consume exactly one fix cycle', async () => {
  const h = await harness(); const p = await h.plan(); await h.mutate(p.id, { type: 'start' })
  await h.finish(0, done); await until(async () => h.created.length === 2)
  await h.finish(1, changes); await until(async () => h.created.length === 3)
  assert.match(h.prompts[2].text, /Add the missing assertion/)
  assert.equal((await h.store.get(p.id)).tasks[0].fixCycles, 1)
  await h.finish(2, done); await until(async () => h.created.length === 4)
  await h.finish(3, approve); await until(async () => (await h.store.get(p.id)).tasks[0].status === 'completed')
  assert.deepEqual((await h.store.listRuns(p.id)).map(run => run.attempt), [1, 1, 2, 2])
})
test('exhausted fixes escalate; user unblocks while interrupted and repeated failure escalates again', async () => {
  const h = await harness({ limits: { maxFixCycles: 0 } }); const p = await h.plan(); await h.mutate(p.id, { type: 'start' })
  await h.finish(0, done); await until(async () => h.created.length === 2)
  await h.finish(1, changes); await until(async () => (await h.store.get(p.id)).phase === 'interrupted')
  assert.equal((await h.store.get(p.id)).interruptReason, 'escalated: fix cycles exhausted')
  await h.mutate(p.id, { type: 'setTaskStatus', taskID: p.tasks[0].id, status: 'pending' })
  await h.mutate(p.id, { type: 'resume' }); await h.finish(2, { ...done, outcome: 'blocked' })
  await until(async () => (await h.store.get(p.id)).phase === 'interrupted')
  assert.equal((await h.store.get(p.id)).interruptReason, 'escalated: builder blocked')
  assert.equal((await h.store.get(p.id)).tasks[0].fixCycles, 0)
})
test('no report escalates and manual status/owner edits while running are rejected unchanged', async () => {
  const h = await harness(); const p = await h.plan(); await h.mutate(p.id, { type: 'start' })
  const before = await h.store.get(p.id)
  for (const op of [{ type: 'setTaskStatus', taskID: p.tasks[0].id, status: 'completed' }, { type: 'assignTask', taskID: p.tasks[0].id, owner: { role: 'reviewer' } }]) assert.equal((await h.mutate(p.id, op)).type, 'invalid_op')
  assert.deepEqual(await h.store.get(p.id), before)
  await h.finish(0)
  await until(async () => h.prompts.length === 2)
  assert.match(h.prompts[1].text, /without calling relay_report/)
  await h.finish(0)
  await until(async () => (await h.store.get(p.id)).phase === 'interrupted')
  assert.equal((await h.store.get(p.id)).interruptReason, 'escalated: no report')
  assert.equal((await h.store.get(p.id)).tasks[0].status, 'blocked')
  assert.equal((await h.store.listRuns(p.id))[0].status, 'failed')
})
test('maxRunningTasks keeps slots through review and schedules pending work after completion', async () => {
  const h = await harness({ limits: { maxRunningTasks: 2 } }); const p = await h.plan(3); await h.mutate(p.id, { type: 'start' })
  assert.equal(h.created.length, 2)
  await h.finish(0, done); await until(async () => h.created.length === 3)
  assert.equal((await h.store.get(p.id)).tasks.filter(task => task.status === 'running').length, 2)
  await h.finish(2, approve); await until(async () => h.created.length === 4)
  assert.equal((await h.store.get(p.id)).tasks.filter(task => task.status === 'running').length, 2)
  await h.mutate(p.id, { type: 'cancel' })
})
for (const action of ['interrupt', 'cancel']) test(`${action} interrupts active sessions, rejects late reports and resume starts fresh attempts`, async () => {
  const h = await harness(); const p = await h.plan(); await h.mutate(p.id, { type: 'start' })
  await until(async () => h.prompts.length === 1)
  await h.mutate(p.id, action === 'interrupt' ? { type: action, reason: 'Pause' } : { type: action })
  assert.deepEqual(h.interrupts, ['worker-1'])
  await assert.rejects(h.report('worker-1', done), /invalid_op/)
  const run = (await h.store.listRuns(p.id))[0]
  assert.equal(run.status, action === 'cancel' ? 'cancelled' : 'interrupted'); assert.ok(run.endedAt)
  if (action === 'interrupt') {
    await h.mutate(p.id, { type: 'resume' }); assert.equal(h.created.length, 2)
    assert.equal((await h.store.listRuns(p.id))[1].attempt, 2); assert.equal((await h.store.get(p.id)).tasks[0].fixCycles, 0)
    await h.mutate(p.id, { type: 'cancel' })
  }
})
test('sign-off denial leaves the entire persisted record unchanged and never prompts before eligibility', async () => {
  const h = await harness(); const p = await h.plan(); const calls = h.assertions.length
  assert.equal((await h.call('signOff', { recordID: p.id, expectedRevision: p.revision })).type, 'invalid_op'); assert.equal(h.assertions.length, calls)
  await h.mutate(p.id, { type: 'start' }); await h.finish(0, done); await until(async () => h.created.length === 2); await h.finish(1, approve)
  await until(async () => (await h.store.get(p.id)).tasks[0].status === 'completed')
  const before = await h.store.get(p.id); h.deny()
  assert.equal((await h.call('signOff', { recordID: p.id, expectedRevision: before.revision })).type, 'approval_denied')
  assert.deepEqual(await h.store.get(p.id), before)
})
test('report tool rejects nonworkers, wrong role, malformed, extra authority fields and duplicate reports', async () => {
  const h = await harness(); const p = await h.plan(); await h.mutate(p.id, { type: 'start' })
  for (const [session, input] of [['parent', done], ['worker-1', approve], ['worker-1', { ...done, approval: true }], ['worker-1', { ...done, summary: 1 }], ['worker-1', { ...done, checks: [{ command: 'x', result: 'unknown' }] }]] as const) await assert.rejects(h.report(session, input), /invalid_op/)
  assert.equal((await h.store.listRuns(p.id))[0].report, undefined)
  await assert.rejects(h.report('worker-1', { ...done, inspected: [] }), /invalid_op/)
  await h.report('worker-1', done); await assert.rejects(h.report('worker-1', done), /invalid_op/)
  assert.equal((await h.store.get(p.id)).phase, 'running'); assert.equal((await h.store.get(p.id)).approvals.length, 1)
  await h.finish(0); await until(async () => h.created.length === 2)
  await assert.rejects(h.report('worker-2', done), /invalid_op/)
  await h.mutate(p.id, { type: 'cancel' })
})
test('registered relay_report wrapper rejects a non-worker with SDK Tool.Error', async () => {
  const h = await harness(); const p = await h.plan(); const before = await h.store.get(p.id)
  await assert.rejects(h.report('not-a-worker', done), (failure: unknown) => failure instanceof Tool.Error && failure._tag === 'Tool.Error' && failure.message === 'invalid_op')
  assert.deepEqual(await h.store.get(p.id), before)
  assert.deepEqual(await h.store.listRuns(p.id), [])
  await h.dispose()
})
test('a never-resolving host interrupt releases the record queue after ten seconds', async t => {
  const logs = t.mock.method(console, 'error', () => {})
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = await harness(); const p = await h.plan(); await h.mutate(p.id, { type: 'start' }); h.hangInterrupt()
  let settled = false
  const cancelling = h.mutate(p.id, { type: 'cancel' }).then(result => { settled = true; return result })
  await until(async () => h.interrupts.length === 1)
  assert.equal((await h.store.listRuns(p.id))[0].status, 'cancelled')
  t.mock.timers.tick(9999); await tick(); assert.equal(settled, false)
  t.mock.timers.tick(1)
  assert.equal((await cancelling).phase, 'cancelled')
  await assert.rejects(h.report('worker-1', done), (failure: unknown) => failure instanceof Tool.Error && failure.message === 'invalid_op')
  assert.equal((await h.store.listRuns(p.id))[0].report, undefined)
  assert.equal(logs.mock.callCount(), 1)
  assert.equal(logs.mock.calls[0].arguments[0], 'Relay worker interrupt failed')
  assert.equal((logs.mock.calls[0].arguments[2] as Error).message, 'Worker interrupt timed out after 10 seconds')
  await h.dispose()
})
test('launch storage failure cannot wedge the queue on a never-resolving cleanup interrupt', async t => {
  const logs = t.mock.method(console, 'error', () => {})
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const storage = memoryStorage()
  const h = await harness({}, { ...storage, set: async (key, value) => { if (key.startsWith('relay/runs/')) throw Error('expected run storage failure'); await storage.set(key, value) } })
  const p = await h.plan(); h.hangInterrupt()
  let settled = false
  const starting = h.mutate(p.id, { type: 'start' }).then(result => { settled = true; return result })
  await until(async () => h.interrupts.length === 1)
  t.mock.timers.tick(9999); await tick(); assert.equal(settled, false)
  t.mock.timers.tick(1)
  assert.equal((await starting).interruptReason, 'escalated: worker launch failed: expected run storage failure')
  assert.equal((await h.mutate(p.id, { type: 'setTaskStatus', taskID: p.tasks[0].id, status: 'pending' })).tasks[0].status, 'pending')
  assert.equal((await h.mutate(p.id, { type: 'cancel' })).phase, 'cancelled')
  assert.equal(logs.mock.callCount(), 2)
  assert.equal(logs.mock.calls[0].arguments[0], 'Relay unstarted worker interrupt failed')
  assert.equal(logs.mock.calls[1].arguments[0], 'Relay worker launch failed')
  assert.deepEqual(await h.store.listRuns(p.id), [])
  await h.dispose()
})
test('a never-resolving end-session get finishes without tokens and releases the queue', async t => {
  const logs = t.mock.method(console, 'error', () => {})
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = await harness(); const p = await h.plan(); await h.mutate(p.id, { type: 'start' }); h.hangGet()
  await h.finish(0, { ...done, outcome: 'blocked' })
  await until(async () => h.workerGets() === 1)
  t.mock.timers.tick(9999); await tick()
  assert.equal((await h.store.listRuns(p.id))[0].status, 'active')
  t.mock.timers.tick(1)
  await until(async () => (await h.store.get(p.id)).phase === 'interrupted')
  const run = (await h.store.listRuns(p.id))[0]
  assert.equal(run.status, 'reported'); assert.equal(run.tokens, undefined); assert.ok(run.endedAt)
  assert.equal((await h.mutate(p.id, { type: 'cancel' })).phase, 'cancelled')
  assert.equal(logs.mock.callCount(), 1)
  assert.equal(logs.mock.calls[0].arguments[0], 'Relay worker tokens unavailable')
  assert.equal((logs.mock.calls[0].arguments[2] as Error).message, 'Worker tokens timed out after 10 seconds')
  await h.dispose()
})
test('reports truncate Unicode text and item counts within caps', async () => {
  const h = await harness(); const p = await h.plan(); await h.mutate(p.id, { type: 'start' })
  await h.report('worker-1', { ...done, summary: '😀'.repeat(5000), checks: Array.from({ length: 30 }, () => ({ command: '😀'.repeat(600), result: 'passed' })) })
  const report = (await h.store.listRuns(p.id))[0].report!
  assert.equal(Array.from(report.summary).length, 4000); assert.match(report.summary, / \(truncated\)$/)
  assert.ok('checks' in report); assert.equal(report.checks.length, 20); assert.equal(Array.from(report.checks[0].command).length, 500)
  await h.finish(0); await until(async () => h.created.length === 2)
  await h.report('worker-2', { ...changes, summary: '😀'.repeat(5000), findings: Array.from({ length: 30 }, () => ({ text: '😀'.repeat(600), severity: 'major' })), inspected: Array.from({ length: 60 }, () => '😀'.repeat(400)) })
  const review = (await h.store.listRuns(p.id))[1].report!
  assert.equal(Array.from(review.summary).length, 4000); assert.ok('findings' in review); assert.equal(review.findings.length, 20)
  assert.equal(Array.from(review.findings[0].text).length, 500); assert.match(review.findings[0].text, / \(truncated\)$/)
  assert.equal(review.inspected?.length, 50); assert.equal(Array.from(review.inspected![0]).length, 300); assert.match(review.inspected![0], / \(truncated\)$/)
  await h.mutate(p.id, { type: 'cancel' })
})
test('resume retains review stage and does not consume a fix cycle', async () => {
  const h = await harness(); const p = await h.plan(); await h.mutate(p.id, { type: 'start' })
  await h.finish(0, done); await until(async () => h.created.length === 2)
  await h.mutate(p.id, { type: 'interrupt', reason: 'Review pause' })
  await h.mutate(p.id, { type: 'resume' })
  const run = (await h.store.listRuns(p.id))[2]
  assert.equal(run.stage, 'review'); assert.equal(run.role, 'reviewer'); assert.equal(run.attempt, 2)
  assert.equal((await h.store.get(p.id)).tasks[0].fixCycles, 0)
  await h.mutate(p.id, { type: 'cancel' })
})
test('startup interrupts stored active workers without launching anything; explicit resume increments attempt', async () => {
  const first = await harness(); const p = await first.plan(); await first.mutate(p.id, { type: 'start' })
  const h = await harness({}, first.storage)
  assert.equal(h.created.length, 0); assert.deepEqual(h.interrupts, ['worker-1'])
  assert.equal((await h.store.get(p.id)).interruptReason, 'server_restart'); assert.equal((await h.store.listRuns(p.id))[0].status, 'interrupted')
  await tick(); assert.equal(h.created.length, 0)
  await h.mutate(p.id, { type: 'resume' }); assert.equal(h.created.length, 1)
  assert.equal((await h.store.listRuns(p.id))[1].attempt, 2)
  await h.mutate(p.id, { type: 'cancel' })
})
test('worker prompt failure is logged once and escalated with clean expected stderr', async t => {
  const logs = t.mock.method(console, 'error', () => {})
  const h = await harness(); const p = await h.plan(); h.failPrompt(); await h.mutate(p.id, { type: 'start' })
  await until(async () => (await h.store.get(p.id)).phase === 'interrupted')
  assert.equal((await h.store.get(p.id)).interruptReason, 'escalated: worker failed: expected prompt failure')
  assert.equal(logs.mock.callCount(), 1); assert.equal(logs.mock.calls[0].arguments[0], 'Relay worker failed')
})
test('reviewer escalates when combined screenshots exceed per-review count or byte caps', async () => {
  await mkdir('.screenshots', { recursive: true })
  const directory = await mkdtemp(resolve('.screenshots', 'm7-review-cap-'))
  try {
    const png = Buffer.from('png')
    const pngHash = createHash('sha256').update(png).digest('hex')
    const smallFile = join(directory, 'small.png')
    await writeFile(smallFile, png)
    const big = Buffer.alloc(26 * 1024 * 1024)
    const bigHash = createHash('sha256').update(big).digest('hex')
    const bigFile = join(directory, 'big.png')
    await writeFile(bigFile, big)

    const countAdapter = {
      preflight: async (_: string, checks: Check[]) => ({ childProcess: true, checks: checks.map(c => ({ checkID: c.id, available: true })) }),
      runCheck: async () => ({ ...passed, screenshots: Array.from({ length: 21 }, () => ({ path: smallFile, sha256: pngHash, bytes: png.length })) }),
    }
    const h1 = await harness({}, memoryStorage(), countAdapter)
    await h1.storage.set('relay/image-probes/' + encodeURIComponent(JSON.stringify(['test', 'review', 'high'])), { status: 'verified' })
    const p1 = await h1.plan(1, [
      { id: 'c1', name: 'Browser 1', adapter: 'playwright', command: 'npm test', policy: 'automated-required' },
      { id: 'c2', name: 'Browser 2', adapter: 'playwright', command: 'npm test', policy: 'automated-required' },
    ])
    await h1.mutate(p1.id, { type: 'start' }); await h1.finish(0, done)
    await until(async () => (await h1.store.get(p1.id)).phase === 'interrupted')
    assert.match((await h1.store.get(p1.id)).interruptReason ?? '', /escalated: screenshot cap exceeded: 42 files exceeds limit 40/)

    const byteAdapter = {
      preflight: async (_: string, checks: Check[]) => ({ childProcess: true, checks: checks.map(c => ({ checkID: c.id, available: true })) }),
      runCheck: async () => ({ ...passed, screenshots: [{ path: bigFile, sha256: bigHash, bytes: big.length }] }),
    }
    const h2 = await harness({}, memoryStorage(), byteAdapter)
    await h2.storage.set('relay/image-probes/' + encodeURIComponent(JSON.stringify(['test', 'review', 'high'])), { status: 'verified' })
    const p2 = await h2.plan(1, [
      { id: 'c1', name: 'Browser 1', adapter: 'playwright', command: 'npm test', policy: 'automated-required' },
      { id: 'c2', name: 'Browser 2', adapter: 'playwright', command: 'npm test', policy: 'automated-required' },
    ])
    await h2.mutate(p2.id, { type: 'start' }); await h2.finish(0, done)
    for (let i = 0; i < 200 && (await h2.store.get(p2.id)).phase !== 'interrupted'; i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.match((await h2.store.get(p2.id)).interruptReason ?? '', /escalated: screenshot cap exceeded: .* bytes exceeds limit/)
  } finally { await rm(directory, { recursive: true }) }
})
test('final-gate checks skip intermediate tasks, serialize parallel final review and pass sign-off', async () => {
  const ran: string[] = []
  const adapter = {
    preflight: async (_: string, checks: Check[]) => ({ childProcess: true, checks: checks.map(c => ({ checkID: c.id, available: true })) }),
    runCheck: async (_dir: string, check: Check) => { ran.push(check.id); return { ...passed } },
  }
  const h = await harness({ limits: { maxRunningTasks: 2 } }, memoryStorage(), adapter)
  const p = await h.plan(2, [
    { id: 'unit', name: 'Unit', adapter: 'command', command: 'npm test', policy: 'automated-required', scope: 'task' },
    { id: 'final', name: 'Final', adapter: 'command', command: 'npm run e2e', policy: 'automated-required', scope: 'final' },
  ])
  await h.mutate(p.id, { type: 'start' })
  // Both builders start in parallel (worker-1, worker-2)
  await until(async () => h.created.length === 2)
  // Task 1 finishes build and enters review (worker-3) with only 'unit' check
  await h.finish(0, done)
  await until(async () => h.created.length === 3)
  assert.deepEqual(ran, ['unit'])
  // Task 2 finishes build while task 1 is still reviewing; task 2's review must defer until task 1 completes
  await h.finish(1, done)
  await tick()
  assert.equal(h.created.length, 3)
  assert.deepEqual(ran, ['unit'])
  // Task 1 approves and completes -> task 2 becomes final task, runs both 'unit' and 'final', enters review (worker-4)
  await h.finish(2, approve)
  await until(async () => h.created.length === 4)
  assert.deepEqual(ran, ['unit', 'unit', 'final'])
  await h.finish(3, approve)
  await until(async () => (await h.store.get(p.id)).tasks.every(task => task.status === 'completed'))
  const current = await h.store.get(p.id)
  const completed = await h.store.signOff(current.id, current.revision, async () => {})
  assert.equal(completed.phase, 'completed')
})
test('builder file-scope gate enforces allowedPaths in permission hook, notifies prompts and clears on finish', async () => {
  const h = await harness()
  let record = await h.call('createRecord', { title: 'Scoped plan', sessionID: 'parent' })
  record = await h.call('mutate', { recordID: record.id, expectedRevision: record.revision, op: { type: 'addTask', title: 'Update styles', allowedPaths: ['src/styles/', 'src/app.ts'] } })
  await h.call('requestApproval', { recordID: record.id, expectedRevision: record.revision, kind: 'plan' })
  await until(async () => (await h.store.get(record.id)).phase === 'approved')
  await h.mutate(record.id, { type: 'start' })
  await until(async () => h.created.length === 1)
  const builderID = h.created[0].id
  assert.match(h.prompts[0].text, /File scope restriction: only modify files matching src\/styles\/, src\/app\.ts\./)

  const ok = { sessionID: builderID, action: 'edit', resources: ['/project/src/styles/main.css'], effect: 'allow' as string, message: '' }
  h.evaluate(ok); assert.equal(ok.effect, 'allow')

  const denied = { sessionID: builderID, action: 'write', resources: ['/project/src/other.ts'], effect: 'allow' as string, message: '' }
  h.evaluate(denied); assert.equal(denied.effect, 'deny'); assert.match(denied.message, /Out-of-scope file edit blocked/)

  const escape = { sessionID: builderID, action: 'patch', resources: ['../outside.ts'], effect: 'allow' as string, message: '' }
  h.evaluate(escape); assert.equal(escape.effect, 'deny')

  const missing = { sessionID: builderID, action: 'edit', resources: [], effect: 'allow' as string, message: '' }
  h.evaluate(missing); assert.equal(missing.effect, 'deny')

  const read = { sessionID: builderID, action: 'read', resources: ['/project/package.json'], effect: 'allow' as string, message: '' }
  h.evaluate(read); assert.equal(read.effect, 'allow')

  const otherSession = { sessionID: 'parent', action: 'edit', resources: ['/project/src/other.ts'], effect: 'allow' as string, message: '' }
  h.evaluate(otherSession); assert.equal(otherSession.effect, 'allow')

  await h.finish(0, done)
  await until(async () => h.created.length === 2)
  assert.match(h.prompts[1].text, /Task file scope: src\/styles\/, src\/app\.ts\. Flag any file modified outside these paths as a major finding\./)

  // Builder scope map entry is cleaned up once the builder session finishes
  const afterFinish = { sessionID: builderID, action: 'edit', resources: ['/project/src/other.ts'], effect: 'allow' as string, message: '' }
  h.evaluate(afterFinish); assert.equal(afterFinish.effect, 'allow')
})
test('blocked-task recovery resets fixCycles on resume and retryTasks, and driveNow interrupts deadlocked runs', async () => {
  const h = await harness({ limits: { maxFixCycles: 1 } })
  const p = await h.plan(2)
  await h.mutate(p.id, { type: 'start' })
  // Exhaust fix cycles on task 1 (build -> changes -> fix build -> changes -> blocked + interrupted)
  await h.finish(0, done); await until(async () => h.created.length === 2)
  await h.finish(1, changes); await until(async () => h.created.length === 3)
  await h.finish(2, done); await until(async () => h.created.length === 4)
  await h.finish(3, changes); await until(async () => (await h.store.get(p.id)).phase === 'interrupted')
  let current = await h.store.get(p.id)
  assert.equal(current.tasks[0].status, 'blocked')
  assert.equal(current.tasks[0].fixCycles, 1)

  // Put task 2 as completed so 0 pending tasks remain; resume auto-retries task 1 with fresh fixCycles
  current = await h.store.write(p.id, current.revision, next => { next.tasks[1].status = 'completed' })
  await h.mutate(p.id, { type: 'resume' })
  await until(async () => h.created.length === 5)
  current = await h.store.get(p.id)
  assert.equal(current.phase, 'running')
  assert.equal(current.tasks[0].status, 'running')
  assert.equal(current.tasks[0].fixCycles, 0)

  // Task 1 gets a full fresh fix cycle before blocking again
  await h.finish(4, done); await until(async () => h.created.length === 6)
  await h.finish(5, changes); await until(async () => h.created.length === 7)
  assert.equal((await h.store.get(p.id)).tasks[0].fixCycles, 1)
  await h.finish(6, done); await until(async () => h.created.length === 8)
  await h.finish(7, approve); await until(async () => (await h.store.get(p.id)).tasks.every(t => t.status === 'completed'))
  assert.equal((await h.store.get(p.id)).phase, 'running')

  // Simulate a deadlocked running state (0 pending/running, 1 blocked): retryTasks rescues and driveNow auto-interrupts if still deadlocked
  current = await h.store.get(p.id)
  await h.store.write(p.id, current.revision, next => {
    next.phase = 'running'
    next.tasks[0].status = 'blocked'
  })
  // Trigger drive via a no-op resume? Better: task 2 completes while task 1 is blocked -> driveNow auto-interrupts
  current = await h.store.get(p.id)
  await h.store.write(p.id, current.revision, next => {
    next.phase = 'interrupted'
    next.tasks[0].status = 'blocked'
    next.tasks[1].status = 'pending'
  })
  await h.mutate(p.id, { type: 'resume' })
  await until(async () => h.created.length === 9)
  await h.finish(8, done); await until(async () => h.created.length === 10)
  await h.finish(9, approve); await until(async () => (await h.store.get(p.id)).phase === 'interrupted')
  assert.equal((await h.store.get(p.id)).interruptReason, 'escalated: 1 blocked task remaining')

  // Retry the single blocked task directly from interrupted
  await h.mutate(p.id, { type: 'retryTasks', taskID: p.tasks[0].id })
  await until(async () => h.created.length === 11)
  assert.equal((await h.store.get(p.id)).phase, 'running')
  await h.mutate(p.id, { type: 'cancel' })
})
test('changed-file manifest captures added/modified/deleted + out-of-scope paths in non-git and git workspaces', async () => {
  const nonGitDir = await mkdtemp(join(tmpdir(), 'relay-manifest-fs-'))
  const gitDir = await mkdtemp(join(tmpdir(), 'relay-manifest-git-'))
  try {
    await mkdir(join(nonGitDir, 'src'), { recursive: true })
    await mkdir(join(nonGitDir, 'node_modules'), { recursive: true })
    await mkdir(join(nonGitDir, '.backups'), { recursive: true })
    await mkdir(join(nonGitDir, '.screenshots'), { recursive: true })
    await writeFile(join(nonGitDir, 'src', 'app.ts'), 'export const a = 1\n')
    await writeFile(join(nonGitDir, 'src', 'old.ts'), 'export const old = true\n')

    const h = await harness({}, memoryStorage(), { preflight, runCheck }, nonGitDir)
    let record = await h.call('createRecord', { title: 'Manifest check', sessionID: 'parent' })
    record = await h.call('mutate', { recordID: record.id, expectedRevision: record.revision, op: { type: 'addTask', title: 'Edit src files', allowedPaths: ['src/'] } })
    await h.call('requestApproval', { recordID: record.id, expectedRevision: record.revision, kind: 'plan' })
    await until(async () => (await h.store.get(record.id)).phase === 'approved')
    await h.mutate(record.id, { type: 'start' })
    await until(async () => h.created.length === 1)

    // Simulate builder modifying, adding, deleting files plus writing ignored dirs and an out-of-scope file
    await writeFile(join(nonGitDir, 'src', 'app.ts'), 'export const a = 2\n')
    await writeFile(join(nonGitDir, 'src', 'new.ts'), 'export const b = 3\n')
    await unlink(join(nonGitDir, 'src', 'old.ts'))
    await mkdir(join(nonGitDir, 'outside'), { recursive: true })
    await writeFile(join(nonGitDir, 'outside', 'leak.ts'), 'export const leak = true\n')
    await writeFile(join(nonGitDir, 'node_modules', 'pkg.js'), 'module.exports = 1\n')
    await writeFile(join(nonGitDir, '.backups', 'snap.txt'), 'backup\n')
    await writeFile(join(nonGitDir, '.screenshots', 'shot.png'), 'png\n')

    await h.finish(0, done)
    for (let i = 0; i < 200 && h.created.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(h.created.length, 2)
    const reviewPrompt = h.prompts[1].text as string
    assert.match(reviewPrompt, /Changed-file manifest \(plugin-verified, source: fs\):/)
    assert.match(reviewPrompt, /Added: .*src\/new\.ts/)
    assert.match(reviewPrompt, /Modified: src\/app\.ts/)
    assert.match(reviewPrompt, /Deleted: src\/old\.ts/)
    assert.match(reviewPrompt, /Out of allowedPaths scope: outside\/leak\.ts/)
    assert.doesNotMatch(reviewPrompt, /node_modules|snap\.txt|shot\.png/)
    await h.mutate(record.id, { type: 'cancel' })

    // Git repository capture and diff
    await execFileAsync('git', ['init'], { cwd: gitDir, windowsHide: true })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitDir, windowsHide: true })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: gitDir, windowsHide: true })
    await mkdir(join(gitDir, 'src'), { recursive: true })
    await writeFile(join(gitDir, 'src', 'keep.ts'), 'v1\n')
    await writeFile(join(gitDir, 'src', 'remove.ts'), 'rm\n')
    await execFileAsync('git', ['add', '.'], { cwd: gitDir, windowsHide: true })
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: gitDir, windowsHide: true })

    const before = await captureWorkspaceSnapshot(gitDir)
    assert.equal(before?.mode, 'git')
    await writeFile(join(gitDir, 'src', 'keep.ts'), 'v2\n')
    await writeFile(join(gitDir, 'src', 'added.ts'), 'new\n')
    await unlink(join(gitDir, 'src', 'remove.ts'))
    await mkdir(join(gitDir, '.screenshots'), { recursive: true })
    await writeFile(join(gitDir, '.screenshots', 'ignore.png'), 'png\n')
    const after = await captureWorkspaceSnapshot(gitDir)
    assert.equal(after?.mode, 'git')
    const manifest = await diffWorkspaceSnapshots(gitDir, before!, after!)
    assert.equal(manifest.source, 'git')
    assert.deepEqual(manifest.added, ['src/added.ts'])
    assert.deepEqual(manifest.modified, ['src/keep.ts'])
    assert.deepEqual(manifest.deleted, ['src/remove.ts'])
  } finally {
    await rm(nonGitDir, { recursive: true, force: true })
    await rm(gitDir, { recursive: true, force: true })
  }
})
test('builder offline-test guidance, pragmatic vs strict reviewMode, and re-review ratchet rule on fix cycles', async () => {
  // Default pragmatic mode
  const h = await harness({ limits: { maxFixCycles: 2 } })
  const p = await h.plan(1)
  await h.mutate(p.id, { type: 'start' })
  await until(async () => h.created.length === 1)
  assert.match(h.prompts[0].text, /Newly added test suites must run offline and deterministically by default/)
  assert.match(h.prompts[0].text, /opt-in via an explicit environment flag and skipped by default/)
  assert.match(h.prompts[0].text, /Capture the minimum representative screenshots needed for visual review rather than redundant frames/)
  assert.match(h.prompts[0].text, /max 40 PNGs and 50 MiB per check; 40 PNGs \/ 50 MiB combined per review/)

  await h.finish(0, done)
  await until(async () => h.created.length === 2)
  const initialReview = h.prompts[1].text as string
  assert.match(initialReview, /Review mode: pragmatic\./)
  assert.doesNotMatch(initialReview, /Re-review ratchet/)

  await h.finish(1, changes)
  await until(async () => h.created.length === 3)
  await h.finish(2, done)
  await until(async () => h.created.length === 4)
  const reReview = h.prompts[3].text as string
  assert.match(reReview, /Re-review ratchet rule \(fix cycle 1\):/)
  assert.match(reReview, /Do NOT introduce brand-new speculative edge-case findings/)
  await h.mutate(p.id, { type: 'cancel' })

  // Strict reviewMode
  const hStrict = await harness({ reviewMode: 'strict' })
  const pStrict = await hStrict.plan(1)
  await hStrict.mutate(pStrict.id, { type: 'start' })
  await until(async () => hStrict.created.length === 1)
  await hStrict.finish(0, done)
  await until(async () => hStrict.created.length === 2)
  assert.match(hStrict.prompts[1].text, /Review mode: strict\./)
  assert.doesNotMatch(hStrict.prompts[1].text, /Review mode: pragmatic\./)
  await hStrict.mutate(pStrict.id, { type: 'cancel' })
})
test('preflight runs only opted-in task-scoped invariant checks before build 1, interrupts early on failure/unavailability and skips non-preflight checks', async () => {
  const ran: string[] = []
  let failPreflight = true
  let unavailable = false
  const adapter = {
    preflight: async (_: string, checks: Check[]) => ({ childProcess: true, checks: checks.map(c => ({ checkID: c.id, available: !unavailable, reason: unavailable ? 'tool missing' : undefined })) }),
    runCheck: async (_dir: string, check: Check) => {
      ran.push(check.id)
      if (check.id === 'pre' && failPreflight) return { ...passed, result: 'failed' as const, exitCode: 1, output: 'dirty precondition' }
      return { ...passed }
    },
  }
  const h = await harness({}, memoryStorage(), adapter)
  const p = await h.plan(1, [
    { id: 'pre', name: 'Clean tree', adapter: 'command', command: 'npm run precheck', policy: 'automated-required', scope: 'task', preflight: true },
    { id: 'unit', name: 'Unit tests', adapter: 'command', command: 'npm test', policy: 'automated-required', scope: 'task' },
  ])
  // Failing preflight interrupts before spawning any builder and leaves task pending with fixCycles = 0
  await h.mutate(p.id, { type: 'start' })
  await until(async () => (await h.store.get(p.id)).phase === 'interrupted')
  assert.equal(h.created.length, 0)
  assert.deepEqual(ran, ['pre'])
  let current = await h.store.get(p.id)
  assert.match(current.interruptReason ?? '', /^preflight failed: Clean tree/)
  assert.equal(current.tasks[0].status, 'pending')
  assert.equal(current.tasks[0].fixCycles, 0)

  // Unavailable preflight interrupts with preflight unavailable reason
  unavailable = true
  await h.mutate(p.id, { type: 'resume' })
  await until(async () => (await h.store.get(p.id)).phase === 'interrupted')
  assert.equal(h.created.length, 0)
  assert.match((await h.store.get(p.id)).interruptReason ?? '', /^preflight unavailable: Clean tree/)

  // Once preflight passes, builder launches and normal post-build verifyTask runs both checks
  unavailable = false
  failPreflight = false
  await h.mutate(p.id, { type: 'resume' })
  await until(async () => h.created.length === 1)
  assert.deepEqual(ran, ['pre', 'pre'])
  await h.finish(0, done)
  await until(async () => h.created.length === 2)
  assert.deepEqual(ran, ['pre', 'pre', 'pre', 'unit'])
  await h.mutate(p.id, { type: 'cancel' })
})
test('one-shot recovery nudge rescues missing relay_report and incomplete screenshot inspection in-session', async () => {
  await mkdir('.screenshots', { recursive: true })
  const dir = await mkdtemp(resolve('.screenshots', 'nudge-'))
  try {
    const imgPath = join(dir, 'view.png'); await writeFile(imgPath, Buffer.from('png'))
    const hash = createHash('sha256').update('png').digest('hex')
    const adapter = {
      preflight: async (_: string, checks: Check[]) => ({ childProcess: true, checks: checks.map(c => ({ checkID: c.id, available: true })) }),
      runCheck: async () => ({ ...passed, screenshots: [{ path: imgPath, sha256: hash, bytes: 3 }] }),
    }
    const h = await harness({}, memoryStorage(), adapter)
    await h.storage.set('relay/image-probes/' + encodeURIComponent(JSON.stringify(['test', 'review', 'high'])), { status: 'verified' })
    const p = await h.plan(1, [requiredCheck])
    await h.mutate(p.id, { type: 'start' })
    // Builder finishes turn 1 without calling relay_report -> gets 1 nudge -> reports done on turn 2
    await h.finish(0)
    await until(async () => h.prompts.length === 2)
    assert.match(h.prompts[1].text, /without calling relay_report/)
    await h.finish(0, done)
    // Reviewer launches with attached screenshot, reports with empty inspected -> gets 1 nudge -> re-reports with full inspected list
    await until(async () => h.created.length === 2 && h.prompts.length === 3)
    const exactName = h.prompts[2].files[0].name
    await h.finish(1, { ...approve, inspected: [] })
    await until(async () => h.prompts.length === 4)
    assert.match(h.prompts[3].text, /missing required inspected screenshot/)
    await h.finish(1, { ...approve, inspected: [exactName] })
    await until(async () => (await h.store.get(p.id)).tasks[0].status === 'completed')
    assert.equal(h.created.length, 2)
    await h.mutate(p.id, { type: 'cancel' })
  } finally { await rm(dir, { recursive: true, force: true }) }
})
test('pragmatic mode auto-approves minor-only changes verdicts (allowing sign-off) while strict mode still loops', async () => {
  const minorOnly = { verdict: 'changes', summary: 'Small polish note', findings: [{ severity: 'minor', text: 'Consider renaming helper' }], inspected: [] }
  // Pragmatic (default)
  const h = await harness({ limits: { maxFixCycles: 0 } })
  const p = await h.plan(1)
  await h.mutate(p.id, { type: 'start' })
  await h.finish(0, done)
  await until(async () => h.created.length === 2)
  await h.finish(1, minorOnly)
  await until(async () => (await h.store.get(p.id)).tasks[0].status === 'completed')
  const runs = await h.store.listRuns(p.id)
  const reviewReport = runs[1].report as any
  assert.equal(reviewReport.verdict, 'approve')
  assert.match(reviewReport.summary, /\[pragmatic: minor-only findings auto-approved\]/)
  assert.equal(reviewReport.findings.length, 1)
  // Sign-off succeeds because persisted verdict is 'approve'
  const current = await h.store.get(p.id)
  const signed = await h.call('signOff', { recordID: p.id, expectedRevision: current.revision, sessionID: 'parent' })
  assert.equal(signed.phase, 'completed')

  // Strict mode still treats minor-only changes as requesting changes
  const hStrict = await harness({ reviewMode: 'strict', limits: { maxFixCycles: 1 } })
  const pStrict = await hStrict.plan(1)
  await hStrict.mutate(pStrict.id, { type: 'start' })
  await hStrict.finish(0, done)
  await until(async () => hStrict.created.length === 2)
  await hStrict.finish(1, minorOnly)
  await until(async () => hStrict.created.length === 3)
  assert.equal((await hStrict.store.get(pStrict.id)).tasks[0].fixCycles, 1)
  await hStrict.mutate(pStrict.id, { type: 'cancel' })
})
test('workerTimeoutMs watchdog interrupts hung worker and escalates; retry hint and head+tail check output reach builder', async () => {
  const hTimeout = await harness({ limits: { workerTimeoutMs: 40 } })
  const pTimeout = await hTimeout.plan(1)
  await hTimeout.mutate(pTimeout.id, { type: 'start' })
  for (let i = 0; i < 50 && (await hTimeout.store.get(pTimeout.id)).phase !== 'interrupted'; i++) await new Promise(resolve => setTimeout(resolve, 10))
  const timedRecord = await hTimeout.store.get(pTimeout.id)
  assert.equal(timedRecord.interruptReason, 'escalated: worker timed out')
  assert.equal(timedRecord.tasks[0].status, 'blocked')
  assert.ok(hTimeout.interrupts.includes(hTimeout.created[0].id))

  // Retry with human steering hint -> injected into builder prompt and cleared on build completion
  await hTimeout.mutate(pTimeout.id, { type: 'retryTasks', taskID: timedRecord.tasks[0].id, hint: 'Skip slow integration probe' })
  await until(async () => hTimeout.prompts.length === 2)
  assert.match(hTimeout.prompts[1].text, /Human retry guidance:\nSkip slow integration probe/)
  await hTimeout.finish(1, done)
  await until(async () => hTimeout.created.length === 3)
  assert.equal((await hTimeout.store.get(pTimeout.id)).tasks[0].retryHint, undefined)
  await hTimeout.mutate(pTimeout.id, { type: 'cancel' })

  // Failed check output preserves BOTH head and tail in builder retry prompt
  const bigOutput = 'ROOT_COMPILE_ERROR_LINE_1\n' + 'z'.repeat(3500) + '\nFINAL_FAILURE_SUMMARY'
  let firstRun = true
  const adapter = {
    preflight: async (_: string, checks: Check[]) => ({ childProcess: true, checks: checks.map(c => ({ checkID: c.id, available: true })) }),
    runCheck: async () => firstRun ? (firstRun = false, { ...passed, result: 'failed' as const, exitCode: 1, output: bigOutput }) : { ...passed },
  }
  const hOut = await harness({}, memoryStorage(), adapter)
  const pOut = await hOut.plan(1, [{ id: 'tsc', name: 'Typecheck', adapter: 'command', command: 'npm run typecheck', policy: 'automated-required' }])
  await hOut.mutate(pOut.id, { type: 'start' })
  await hOut.finish(0, done)
  await until(async () => hOut.created.length === 2)
  assert.match(hOut.prompts[1].text, /ROOT_COMPILE_ERROR_LINE_1/)
  assert.match(hOut.prompts[1].text, /FINAL_FAILURE_SUMMARY/)
  await hOut.mutate(pOut.id, { type: 'cancel' })
})
test('removed failed check does not crash next builder prompt and pragmatic note survives 4000-char summaries', async () => {
  const adapter = {
    preflight: async (_: string, checks: Check[]) => ({ childProcess: true, checks: checks.map(c => ({ checkID: c.id, available: true })) }),
    runCheck: async () => ({ ...passed, result: 'failed' as const, exitCode: 1, output: 'broken command' }),
  }
  const h = await harness({ limits: { maxFixCycles: 0 } }, memoryStorage(), adapter)
  const p = await h.plan(1, [{ id: 'bad', name: 'Bad check', adapter: 'command', command: 'npm run typo', policy: 'automated-required' }])
  await h.mutate(p.id, { type: 'start' })
  await h.finish(0, done)
  await until(async () => (await h.store.get(p.id)).phase === 'interrupted')
  // Remove the failed check mid-flight, re-approve, and retry -> builder must launch cleanly without crashing
  await h.mutate(p.id, { type: 'removeCheck', checkID: 'bad' })
  const draft = await h.store.get(p.id)
  await h.call('requestApproval', { recordID: p.id, expectedRevision: draft.revision, kind: 'plan' })
  await until(async () => (await h.store.get(p.id)).phase === 'approved')
  await h.mutate(p.id, { type: 'retryTasks', hint: 'Check removed' })
  await until(async () => h.created.length === 2)
  assert.match(h.prompts[1].text, /Human retry guidance:\nCheck removed/)
  // Long 4000-char minor-only summary in pragmatic mode still retains the auto-approval tag
  await h.finish(1, done)
  await until(async () => h.created.length === 3)
  await h.finish(2, { verdict: 'changes', summary: 'x'.repeat(3995), findings: [{ severity: 'minor', text: 'tiny nit' }], inspected: [] })
  await until(async () => (await h.store.get(p.id)).tasks[0].status === 'completed')
  const runs = await h.store.listRuns(p.id)
  const reviewReport = runs.findLast(r => r.stage === 'review')!.report as any
  assert.equal(reviewReport.verdict, 'approve')
  assert.match(reviewReport.summary, /\[pragmatic: minor-only findings auto-approved\]$/)
  assert.ok(reviewReport.summary.length <= 4000)
  await h.mutate(p.id, { type: 'cancel' })
})
test('inactivity watchdog resets on tool and model activity and only times out genuinely idle workers', async () => {
  const h = await harness({ limits: { workerTimeoutMs: 120 } })
  const p = await h.plan(2)
  await h.mutate(p.id, { type: 'start' })
  await until(async () => h.created.length === 1)
  const workerID = h.created[0].id
  const kinds = ['execute.before', 'execute.after', 'context', 'model.request', 'http.response', 'execute.before'] as const
  for (const kind of kinds) {
    await new Promise(resolve => setTimeout(resolve, 40))
    h.activity(workerID, kind)
  }
  // 240ms elapsed (> 2x 120ms timeout) with steady activity -> worker must still be alive
  assert.equal(h.interrupts.length, 0)
  assert.equal((await h.store.get(p.id)).phase, 'running')
  await h.finish(0, done)
  await until(async () => h.created.length === 2)
  await h.finish(1, approve)
  // Task 2 launches; no activity arrives -> inactivity watchdog interrupts after ~120ms
  await until(async () => h.created.length === 3)
  for (let i = 0; i < 60 && (await h.store.get(p.id)).phase !== 'interrupted'; i++) await new Promise(resolve => setTimeout(resolve, 10))
  const current = await h.store.get(p.id)
  assert.equal(current.phase, 'interrupted')
  assert.equal(current.interruptReason, 'escalated: worker timed out')
  assert.equal(current.tasks[0].status, 'completed')
  assert.equal(current.tasks[1].status, 'blocked')
  assert.ok(h.interrupts.includes(h.created[2].id))
  // Late activity after stop must not throw or re-arm anything
  h.activity(h.created[2].id, 'execute.after')
  await h.dispose()
})
test('parent session is notified on escalate, preflight failure, verification unavailable, and completion', async t => {
  // 1. Escalate notification includes blocked task title, interruptionMessage wording, and exact reason
  const hEsc = await harness()
  const pEsc = await hEsc.plan(1)
  await hEsc.mutate(pEsc.id, { type: 'start' })
  await hEsc.finish(0, { outcome: 'blocked', summary: 'Cannot reach API', checks: [] })
  await until(async () => (await hEsc.store.get(pEsc.id)).phase === 'interrupted')
  assert.equal(hEsc.synthetics.length, 1)
  assert.equal(hEsc.synthetics[0].sessionID, 'parent')
  assert.equal(hEsc.synthetics[0].delivery, 'steer')
  assert.match(hEsc.synthetics[0].description, /Relay interrupted: Plan/)
  assert.match(hEsc.synthetics[0].text, /Blocked task #1: Task 1/)
  assert.match(hEsc.synthetics[0].text, /Needs your attention: builder blocked\./)
  assert.match(hEsc.synthetics[0].text, /Details: Builder reported: Cannot reach API/)
  assert.match(hEsc.synthetics[0].text, /Reason: escalated: builder blocked/)
  assert.match(hEsc.synthetics[0].text, /Options:/)
  assert.match(hEsc.synthetics[0].text, /\/relay-retry 1 <hint>/)
  await hEsc.dispose()

  // 2. Preflight failure notification includes task title, preflight wording, and exact reason
  const preflightAdapter = {
    preflight: async (_: string, checks: Check[]) => ({ childProcess: true, checks: checks.map(c => ({ checkID: c.id, available: true })) }),
    runCheck: async () => ({ ...passed, result: 'failed' as const, exitCode: 2, output: 'Dirty tree' }),
  }
  const hPre = await harness({}, memoryStorage(), preflightAdapter)
  const pPre = await hPre.plan(1, [{ id: 'pre', name: 'Clean check', adapter: 'command', command: 'npm run lint', policy: 'automated-required', preflight: true }])
  await hPre.mutate(pPre.id, { type: 'start' })
  await until(async () => (await hPre.store.get(pPre.id)).phase === 'interrupted')
  assert.equal(hPre.synthetics.length, 1)
  assert.equal(hPre.synthetics[0].sessionID, 'parent')
  assert.match(hPre.synthetics[0].text, /Task #1: Task 1/)
  assert.match(hPre.synthetics[0].text, /Details: Dirty tree/)
  assert.match(hPre.synthetics[0].text, /Preflight check failed before build: Clean check \(exit 2\)\./)
  assert.match(hPre.synthetics[0].text, /Reason: preflight failed: Clean check \(exit 2\)/)
  assert.match(hPre.synthetics[0].text, /\/relay-edit-check <check#> \| <field=value>/)
  await hPre.dispose()

  // 3. Verification unavailable notification
  const unavailAdapter = {
    preflight: async (_: string, checks: Check[]) => ({ childProcess: false, checks: checks.map(c => ({ checkID: c.id, available: false, reason: 'Playwright missing' })) }),
    runCheck: async () => passed,
  }
  const hUnavail = await harness({}, memoryStorage(), unavailAdapter)
  const pUnavail = await hUnavail.plan(1, [requiredCheck])
  await hUnavail.mutate(pUnavail.id, { type: 'start' })
  await hUnavail.finish(0, done)
  await until(async () => (await hUnavail.store.get(pUnavail.id)).phase === 'interrupted')
  assert.equal(hUnavail.synthetics.length, 1)
  assert.match(hUnavail.synthetics[0].text, /Task #1: Task 1/)
  assert.match(hUnavail.synthetics[0].text, /Verification unavailable: Browser\./)
  assert.match(hUnavail.synthetics[0].text, /Reason: verification unavailable: Browser/)
  assert.match(hUnavail.synthetics[0].text, /\/relay-edit-check 1 \| <field=value>/)
  await hUnavail.dispose()

  // 4. Completion notifications: all tasks ready for sign-off + completed on signOff (deduped across finally refresh)
  const hDone = await harness()
  const pDone = await hDone.plan(1)
  await hDone.mutate(pDone.id, { type: 'start' })
  await hDone.finish(0, done)
  await until(async () => hDone.created.length === 2)
  await hDone.finish(1, approve)
  await until(async () => (await hDone.store.get(pDone.id)).tasks[0].status === 'completed')
  assert.equal(hDone.synthetics.length, 1)
  assert.match(hDone.synthetics[0].description, /Relay ready for sign-off: Plan/)
  assert.match(hDone.synthetics[0].text, /finished all 1 task.*\/relay-signoff/)
  const readyRecord = await hDone.store.get(pDone.id)
  const signed = await hDone.call('signOff', { recordID: pDone.id, expectedRevision: readyRecord.revision, sessionID: 'parent' })
  assert.equal(signed.phase, 'completed')
  assert.equal(hDone.synthetics.length, 2)
  assert.match(hDone.synthetics[1].description, /Relay completed: Plan/)
  assert.match(hDone.synthetics[1].text, /completed \(1 task signed off\)/)
  await hDone.dispose()

  // 5. Failing parent notification is caught and logged without breaking state persistence
  const errors: unknown[][] = []
  t.mock.method(console, 'error', (...args: unknown[]) => { errors.push(args) })
  const hErr = await harness()
  hErr.failSynthetic()
  const pErr = await hErr.plan(1)
  await hErr.mutate(pErr.id, { type: 'start' })
  await hErr.finish(0, { outcome: 'blocked', summary: 'Blocked', checks: [] })
  await until(async () => (await hErr.store.get(pErr.id)).phase === 'interrupted')
  await tick()
  assert.equal((await hErr.store.get(pErr.id)).tasks[0].status, 'blocked')
  assert.equal(hErr.synthetics.length, 1)
  assert.ok(errors.some(args => String(args[0]).includes('Relay parent notification failed')))
  await hErr.dispose()
})
test('parent notifications dedupe by record+revision, notify on server_restart, and suppress user cancel and manual interrupt', async () => {
  // User-initiated manual interrupt and cancel must not notify
  const hUser = await harness()
  const pInt = await hUser.plan(1)
  await hUser.mutate(pInt.id, { type: 'start' })
  await hUser.mutate(pInt.id, { type: 'interrupt', reason: 'User paused' })
  assert.equal((await hUser.store.get(pInt.id)).phase, 'interrupted')
  assert.equal(hUser.synthetics.length, 0)
  await hUser.mutate(pInt.id, { type: 'cancel' })
  assert.equal((await hUser.store.get(pInt.id)).phase, 'cancelled')
  assert.equal(hUser.synthetics.length, 0)

  // Cancel directly from running must not notify
  const pCancel = await hUser.plan(1)
  await hUser.mutate(pCancel.id, { type: 'start' })
  await hUser.mutate(pCancel.id, { type: 'cancel' })
  assert.equal((await hUser.store.get(pCancel.id)).phase, 'cancelled')
  assert.equal(hUser.synthetics.length, 0)
  await hUser.dispose()

  // Startup server_restart reconciliation notifies parent session once with /relay-resume guidance
  const storage = memoryStorage()
  const hBoot1 = await harness({}, storage)
  const pRun = await hBoot1.plan(1)
  await hBoot1.mutate(pRun.id, { type: 'start' })
  await hBoot1.dispose()
  const hBoot2 = await harness({}, storage)
  const recovered = await hBoot2.store.get(pRun.id)
  assert.equal(recovered.phase, 'interrupted')
  assert.equal(recovered.interruptReason, 'server_restart')
  assert.equal(hBoot2.synthetics.length, 1)
  assert.match(hBoot2.synthetics[0].text, /server restarted/i)
  assert.match(hBoot2.synthetics[0].text, /\/relay-resume/)
  await hBoot2.dispose()

  // Direct dedupe check by record.id + record.revision
  const sent: any[] = []
  const store = createStore(memoryStorage(), { directory: '/project', projectID: 'project' })
  const fakeCtx = {
    storage: memoryStorage(),
    options: {},
    session: { synthetic: async (input: any) => { sent.push(input) } },
  } as unknown as Plugin.Context
  const orch = createOrchestrator(fakeCtx, store, { models: {}, limits: { maxTasks: 20, maxRunningTasks: 1, maxFixCycles: 2, workerTimeoutMs: 1800000 }, widths: [1280, 390], enableProbe: false, autoStart: true, explorer: true, brainstormFirst: true, reviewMode: 'pragmatic', source: 'defaults', errors: [] } as any, async () => {})
  const base = await store.create('Dedupe', 'parent')
  const interrupted = { ...base, phase: 'interrupted' as const, revision: 5, interruptReason: 'escalated: screenshot cap exceeded: 41 files exceeds limit 40' }
  orch.notifyTransition(interrupted, 'interrupted')
  orch.notifyTransition(interrupted, 'interrupted')
  await tick()
  assert.equal(sent.length, 1)
  assert.match(formatParentNotice(interrupted, 'interrupted').text, /screenshot cap exceeded: 41 files exceeds limit 40/)
  // Same record with new revision notifies once more
  orch.notifyTransition({ ...interrupted, revision: 6 }, 'interrupted')
  await tick()
  assert.equal(sent.length, 2)
  // server_restart also notifies once per revision
  orch.notifyTransition({ ...interrupted, revision: 7, interruptReason: 'server_restart' }, 'interrupted')
  orch.notifyTransition({ ...interrupted, revision: 7, interruptReason: 'server_restart' }, 'interrupted')
  await tick()
  assert.equal(sent.length, 3)
})

test('hardening: failedChecks include reason/exitCode, .relay ignored in manifest, model pre-flight rejects disabled models, error sanitizer scrubs secrets, and reviewer major findings surface in parent alert', async t => {
  // 1. failedChecks prompt includes reason and exitCode (e.g. screenshot cap exceeded on exit 0)
  let checkRun = 0
  const capAdapter = {
    preflight: async (_: string, checks: Check[]) => ({ childProcess: true, checks: checks.map(c => ({ checkID: c.id, available: true })) }),
    runCheck: async () => {
      checkRun++
      if (checkRun === 1) return { ...passed, result: 'failed' as const, exitCode: 0, output: 'All 5 tests passed', reason: 'screenshot cap exceeded: 41 files exceeds limit 40' }
      return { ...passed }
    },
  }
  const hCap = await harness({ limits: { maxFixCycles: 1 } }, memoryStorage(), capAdapter)
  const pCap = await hCap.plan(1, [{ id: 'ui', name: 'UI Check', adapter: 'playwright', command: 'node check.mjs', policy: 'automated-required' }])
  await hCap.mutate(pCap.id, { type: 'start' })
  await hCap.finish(0, done)
  await until(async () => hCap.created.length === 2)
  assert.match(hCap.prompts[1].text, /Failed check UI Check \(screenshot cap exceeded: 41 files exceeds limit 40, exit 0\):/)
  assert.match(hCap.prompts[1].text, /All 5 tests passed/)
  // Now fail via reviewer major finding on fix cycle 1 -> exhaust fix cycles -> parent notice contains reviewer major findings
  await hCap.finish(1, done)
  await until(async () => hCap.created.length === 3)
  await hCap.finish(2, changes)
  await until(async () => (await hCap.store.get(pCap.id)).phase === 'interrupted')
  assert.equal(hCap.synthetics.length, 1)
  assert.match(hCap.synthetics[0].text, /Details: Reviewer major finding: Add the missing assertion/)
  assert.match(hCap.synthetics[0].text, /\/relay-retry 1 <hint>/)
  await hCap.dispose()

  // 2. .relay directory is ignored by non-git workspace snapshot
  const tmp = await mkdtemp(join(tmpdir(), 'relay-ignore-dotrelay-'))
  try {
    await mkdir(join(tmp, '.relay', 'reports'), { recursive: true })
    await writeFile(join(tmp, 'app.ts'), 'export const x = 1\n')
    const before = await captureWorkspaceSnapshot(tmp)
    await writeFile(join(tmp, '.relay', 'reports', 'relay-1.md'), '# Export\n')
    const after = await captureWorkspaceSnapshot(tmp)
    const diff = await diffWorkspaceSnapshots(tmp, before!, after!)
    assert.deepEqual(diff.added, [])
    assert.deepEqual(diff.modified, [])
    assert.deepEqual(diff.deleted, [])
  } finally { await rm(tmp, { recursive: true, force: true }) }

  // 3. Disabled model pre-flight escalates with actionable message and notifies parent with /relay-configure option
  const disabledStorage = memoryStorage()
  const disabledSynthetics: any[] = []
  const disabledCtx = {
    storage: disabledStorage,
    location: { directory: '/project', project: { id: 'project' } },
    options: { roles: { builder: { providerID: 'test', id: 'off-model' }, reviewer: { providerID: 'test', id: 'review' } } },
    model: { list: async () => ({ data: [{ id: 'off-model', providerID: 'test', enabled: false, capabilities: { tools: true, input: ['text'] } }] }) },
    command: { transform: async () => ({ dispose: async () => {} }) },
    tool: { transform: async () => ({ dispose: async () => {} }) },
    permission: { hook: async () => ({ dispose: async () => {} }), assert: async () => {} },
    rpc: { register: async (_: unknown, handlers: any) => { (disabledCtx as any)._handlers = handlers; return { dispose: async () => {}, events: { emit: async () => {} } } } },
    session: {
      update: async () => {},
      get: async () => ({ projectID: 'project', location: { directory: '/project' } }),
      synthetic: async (input: any) => { disabledSynthetics.push(input) },
      create: async () => { assert.fail('disabled model should fail before creating session') },
    },
  } as unknown as Plugin.Context
  const disposeDisabled = await setup(disabledCtx)
  const rpc = (disabledCtx as any)._handlers
  const ctxErr = { error: (type: string, message: string, data: object) => ({ type, message, data }) }
  let rec = await rpc.createRecord({ title: 'Disabled Model', sessionID: 'parent' }, ctxErr)
  rec = await rpc.mutate({ recordID: rec.id, expectedRevision: rec.revision, op: { type: 'addTask', title: 'Build' } }, ctxErr)
  await rpc.requestApproval({ recordID: rec.id, expectedRevision: rec.revision, kind: 'plan' }, ctxErr)
  const dStore = createStore(disabledStorage, { directory: '/project', projectID: 'project' })
  await until(async () => (await dStore.get(rec.id)).phase === 'approved')
  const latest = await dStore.get(rec.id)
  await rpc.mutate({ recordID: latest.id, expectedRevision: latest.revision, op: { type: 'start' } }, ctxErr)
  await until(async () => (await dStore.get(rec.id)).phase === 'interrupted')
  const failed = await dStore.get(rec.id)
  assert.match(failed.interruptReason ?? '', /builder model is disabled/)
  assert.ok(disabledSynthetics.some(s => /\/relay-configure/.test(s.text) && /test\/off-model is disabled/.test(s.text)))
  await disposeDisabled()

  // 4. Error sanitizer scrubs auth tokens and local paths from escalated worker errors
  t.mock.method(console, 'error', () => {})
  const scrubStorage = memoryStorage()
  const scrubSynthetics: any[] = []
  const scrubCtx = {
    storage: scrubStorage,
    location: { directory: '/project', project: { id: 'project' } },
    options: { roles: { builder: { providerID: 'test', id: 'build' }, reviewer: { providerID: 'test', id: 'review' } } },
    model: { list: async () => ({ data: [{ id: 'build', providerID: 'test', enabled: true, capabilities: { tools: true, input: ['text'] } }] }) },
    command: { transform: async () => ({ dispose: async () => {} }) },
    tool: { transform: async () => ({ dispose: async () => {} }) },
    permission: { hook: async () => ({ dispose: async () => {} }), assert: async () => {} },
    rpc: { register: async (_: unknown, handlers: any) => { (scrubCtx as any)._handlers = handlers; return { dispose: async () => {}, events: { emit: async () => {} } } } },
    session: {
      update: async () => {},
      get: async () => ({ projectID: 'project', location: { directory: '/project' } }),
      synthetic: async (input: any) => { scrubSynthetics.push(input) },
      create: async () => ({ id: 'w-scrub' }),
      prompt: async () => { throw Error('401 Unauthorized Bearer sk-secret-token-12345 at C:\\Work\\alice\\secret.json') },
      wait: async () => {},
      interrupt: async () => ({ interrupted: true }),
    },
  } as unknown as Plugin.Context
  const disposeScrub = await setup(scrubCtx)
  const sRpc = (scrubCtx as any)._handlers
  let sRec = await sRpc.createRecord({ title: 'Scrub', sessionID: 'parent' }, ctxErr)
  sRec = await sRpc.mutate({ recordID: sRec.id, expectedRevision: sRec.revision, op: { type: 'addTask', title: 'Build' } }, ctxErr)
  await sRpc.requestApproval({ recordID: sRec.id, expectedRevision: sRec.revision, kind: 'plan' }, ctxErr)
  const sStore = createStore(scrubStorage, { directory: '/project', projectID: 'project' })
  await until(async () => (await sStore.get(sRec.id)).phase === 'approved')
  const sLatest = await sStore.get(sRec.id)
  await sRpc.mutate({ recordID: sLatest.id, expectedRevision: sLatest.revision, op: { type: 'start' } }, ctxErr)
  await until(async () => (await sStore.get(sRec.id)).phase === 'interrupted')
  const sFailed = await sStore.get(sRec.id)
  assert.doesNotMatch(sFailed.interruptReason ?? '', /sk-secret-token-12345|Work\\alice/)
  assert.match(sFailed.interruptReason ?? '', /401 Unauthorized/)
  assert.match(sFailed.interruptReason ?? '', /\[redacted\]/)
  await disposeScrub()
})

test('reviewer prompt hardens allowedPaths blocking rule, injects sanitized pending tasks (present, >10 capped, omitted), and narrows Playwright screenshot scope to rendered web UI', async () => {
  // 1. Present pending tasks (filtering completed/current/blocked, sanitizing + truncating to 140 chars, including allowedPaths) + allowedPaths rule + narrowed screenshot rule
  const h1 = await harness()
  let r1 = await h1.call('createRecord', { title: 'Reviewer Hardening', sessionID: 'parent' })
  r1 = await h1.call('mutate', { recordID: r1.id, expectedRevision: r1.revision, op: { type: 'addTask', title: 'Completed setup' } })
  r1 = await h1.call('mutate', { recordID: r1.id, expectedRevision: r1.revision, op: { type: 'addTask', title: 'Update warning dialog in extension.js (no rendered web UI changed)', allowedPaths: ['src/extension.js'] } })
  const noisyTitle = `Add\nintegration\u202etests\t${'x'.repeat(160)}`
  r1 = await h1.call('mutate', { recordID: r1.id, expectedRevision: r1.revision, op: { type: 'addTask', title: noisyTitle, allowedPaths: ['test/integration.test.ts', 'src/helper.ts'] } })
  r1 = await h1.call('mutate', { recordID: r1.id, expectedRevision: r1.revision, op: { type: 'addTask', title: 'Blocked side task' } })
  r1 = await h1.call('mutate', { recordID: r1.id, expectedRevision: r1.revision, op: { type: 'addTask', title: 'Update release docs' } })
  await h1.call('requestApproval', { recordID: r1.id, expectedRevision: r1.revision, kind: 'plan' })
  await until(async () => (await h1.store.get(r1.id)).phase === 'approved')
  const preStart = await h1.store.get(r1.id)
  await h1.store.write(r1.id, preStart.revision, next => {
    next.tasks[0].status = 'completed'
  })
  await h1.mutate(r1.id, { type: 'start' })
  await until(async () => h1.created.length === 1)
  assert.doesNotMatch(h1.prompts[0].text, /Remaining pending plan tasks:/)
  // Mark task #4 blocked after start (start auto-unblocks pre-existing blocked tasks)
  const running1 = await h1.store.get(r1.id)
  await h1.store.write(r1.id, running1.revision, next => {
    next.tasks[3].status = 'blocked'
  })

  await h1.finish(0, done)
  await until(async () => h1.created.length === 2)
  const review1 = h1.prompts[1].text as string
  // allowedPaths rule preserves existing prefix and forbids blocking edits outside allowedPaths
  assert.match(review1, /Task file scope: src\/extension\.js\. Flag any file modified outside these paths as a major finding\./)
  assert.match(review1, /Builder edits outside allowedPaths are blocked, so NEVER issue a blocking \(major\) finding requiring edits outside allowedPaths\./)
  // Pending tasks section includes only pending non-current tasks with 1-based task #, sanitized 140-char title, and allowedPaths when set
  assert.match(review1, /Remaining pending plan tasks:\n/)
  const expectedTruncated = `Add integration tests ${'x'.repeat(115)}...`
  assert.equal(Array.from(expectedTruncated).length, 140)
  assert.ok(review1.includes(`- #3: ${expectedTruncated} (allowedPaths: test/integration.test.ts, src/helper.ts)`))
  assert.ok(review1.includes('- #5: Update release docs\n'))
  assert.doesNotMatch(review1, /- #1:/)
  assert.doesNotMatch(review1, /- #2:/)
  assert.doesNotMatch(review1, /- #4:/)
  assert.doesNotMatch(review1, /\u202e/)
  assert.match(review1, /Do NOT issue blocking \(major\) findings that duplicate tests or follow-up work already scheduled in a downstream pending task\./)
  // Narrowed Playwright screenshot rule: rendered browser/webview HTML/CSS/DOM ONLY, excluding native host APIs and tasks noting no rendered web UI changed
  assert.match(review1, /For rendered browser\/webview UI changes ONLY \(tasks that actually modify rendered browser\/webview HTML, CSS, or DOM markup\), the effective screenshot widths are 1280, 390\./)
  assert.match(review1, /Enforce coverage of these widths across the attached screenshots\./)
  assert.match(review1, /Raise a major finding when an affected width has no attached screenshot\./)
  assert.match(review1, /Do NOT require Playwright screenshots for native host APIs \(such as VS Code vscode\.window\.showWarningMessage\/showErrorMessage\/showQuickPick or CLI prompts, even inside mixed files like extension\.js\) or tasks noting no rendered web UI changed\./)
  await h1.mutate(r1.id, { type: 'cancel' })
  await h1.dispose()

  // 2. More than 10 pending tasks are capped at 10 with "(+N more)"
  const h2 = await harness()
  const r2 = await h2.plan(13)
  await h2.mutate(r2.id, { type: 'start' })
  await until(async () => h2.created.length === 1)
  await h2.finish(0, done)
  await until(async () => h2.created.length === 2)
  const review2 = h2.prompts[1].text as string
  assert.match(review2, /Remaining pending plan tasks:\n/)
  assert.ok(review2.includes('- #2: Task 2'))
  assert.ok(review2.includes('- #11: Task 11'))
  assert.ok(!review2.includes('- #12: Task 12'))
  assert.ok(!review2.includes('- #13: Task 13'))
  assert.ok(review2.includes('\n(+2 more)\n'))
  await h2.mutate(r2.id, { type: 'cancel' })
  await h2.dispose()

  // 3. Omitted when no other pending tasks exist (single task or remaining tasks completed/blocked)
  const h3 = await harness()
  const r3 = await h3.plan(2)
  const cur3 = await h3.store.get(r3.id)
  await h3.store.write(r3.id, cur3.revision, next => { next.tasks[1].status = 'completed' })
  await h3.mutate(r3.id, { type: 'start' })
  await until(async () => h3.created.length === 1)
  await h3.finish(0, done)
  await until(async () => h3.created.length === 2)
  const review3 = h3.prompts[1].text as string
  assert.doesNotMatch(review3, /Remaining pending plan tasks:/)
  assert.doesNotMatch(review3, /downstream pending task/)
  await h3.mutate(r3.id, { type: 'cancel' })
  await h3.dispose()
})

test('worker content-policy refusal stops without model replacement, continuation nudge, or modelFailure flag', async t => {
  t.mock.method(console, 'error', () => {})
  const primary = { providerID: 'test', id: 'build', variant: 'medium' }
  const starting = { providerID: 'other', id: 'starting', variant: 'high' }
  const h = await harness({ roles: { builder: primary, reviewer: { providerID: 'test', id: 'review' } } })
  const switches: any[] = []
  ;(h.ctx.session as any).switchModel = async (input: any) => { switches.push(input) }
  t.mock.method(h.ctx.model, 'list', async () => ({ data: [primary, starting].map(model => ({ ...model, enabled: true, capabilities: { tools: true, input: ['text', 'image'] }, variants: model.variant ? [{ id: model.variant }] : [] })) }) as any)
  const get = h.ctx.session.get
  t.mock.method(h.ctx.session, 'get', async (input: any) => ({ ...await get(input), ...(input.sessionID.startsWith('worker-') ? { outcome: 'failed' } : { model: starting }) }) as any)
  ;(h.ctx.session as any).context = async () => [
    { type: 'user', text: 'Build task' },
    { type: 'assistant', error: { type: 'provider.content-filter', message: 'Provider blocked the response' }, content: [] },
    { type: 'idle', outcome: 'failed', error: { type: 'provider.content-filter', message: 'Provider blocked the response' } },
  ]
  const record = await h.plan(2)
  const approvalsBefore = structuredClone(record.approvals)
  await h.store.write(record.id, record.revision, current => { current.plannerSession = { previousModel: starting, tokensAtStart: h.tokens } })
  await h.mutate(record.id, { type: 'start' })
  await h.finish(0)
  await until(async () => (await h.store.get(record.id)).phase === 'interrupted')
  await until(async () => h.synthetics.length > 0)
  const after = await h.store.get(record.id)
  const runs = await h.store.listRuns(record.id)
  assert.deepEqual(switches, [])
  assert.equal(h.created.length, 1)
  assert.equal(h.prompts.length, 1)
  assert.equal(runs.length, 1)
  assert.notEqual(runs[0].modelFailure, true)
  assert.equal(runs[0].status, 'failed')
  assert.equal(after.interruptReason, 'escalated: worker stopped on content policy')
  assert.deepEqual(after.approvals, approvalsBefore)
  assert.match(h.synthetics[0].text, /content-policy grounds/i)
  assert.match(h.synthetics[0].text, /rephrase/i)
  assert.doesNotMatch(h.synthetics[0].text, /Select a working chat model|switched from/i)
  await h.dispose()
})

for (const scenario of ['permission-declined-outcome', 'permission-rejected-context', 'permission-declined-throw', 'parallel-sibling-cancelled', 'interrupted-stream-backoff'] as const) test(`worker ${scenario} does not switch models, repeat work, or bypass approvals`, async t => {
  t.mock.method(console, 'error', () => {})
  const primary = { providerID: 'test', id: 'build', variant: 'medium' }
  const starting = { providerID: 'other', id: 'starting', variant: 'high' }
  const h = await harness({ roles: { builder: primary, reviewer: { providerID: 'test', id: 'review' } } })
  const switches: any[] = []
  ;(h.ctx.session as any).switchModel = async (input: any) => { switches.push(input) }
  t.mock.method(h.ctx.model, 'list', async () => ({ data: [primary, starting].map(model => ({ ...model, enabled: true, capabilities: { tools: true, input: ['text', 'image'] }, variants: model.variant ? [{ id: model.variant }] : [] })) }) as any)
  const get = h.ctx.session.get
  t.mock.method(h.ctx.session, 'get', async (input: any) => ({
    ...await get(input),
    ...(input.sessionID.startsWith('worker-')
      ? { outcome: scenario === 'permission-rejected-context' ? 'failed' : 'interrupted' }
      : { model: starting }),
  }) as any)
  ;(h.ctx.session as any).context = async () => {
    if (scenario === 'permission-rejected-context') return [{ type: 'user', text: 'Build' }, { type: 'assistant', error: { type: 'permission.rejected', message: 'Permission denied: edit' }, content: [] }, { type: 'idle', outcome: 'failed', error: { type: 'permission.rejected', message: 'Permission denied: edit' } }]
    if (scenario === 'parallel-sibling-cancelled') return [{ type: 'user', text: 'Build' }, { type: 'assistant', error: { type: 'aborted', message: 'Step interrupted' }, content: [{ type: 'tool', id: 't1', name: 'edit', state: { status: 'error', error: { type: 'aborted', message: 'The user declined this tool call' } } }, { type: 'tool', id: 't2', name: 'shell', state: { status: 'error', error: { type: 'aborted', message: 'Tool execution interrupted' } } }] }, { type: 'idle', outcome: 'interrupted' }]
    if (scenario === 'interrupted-stream-backoff') return [{ type: 'user', text: 'Build' }, { type: 'assistant', error: { type: 'aborted', message: 'Step interrupted' }, content: [] }, { type: 'idle', outcome: 'interrupted' }]
    return [{ type: 'user', text: 'Build' }, { type: 'idle', outcome: 'interrupted' }]
  }
  if (scenario === 'permission-declined-throw') {
    t.mock.method(h.ctx.session, 'prompt', async () => { throw { _tag: 'Permission.DeclinedError' } })
  }
  const record = await h.plan(2)
  const approvalsBefore = structuredClone(record.approvals)
  await h.store.write(record.id, record.revision, current => { current.plannerSession = { previousModel: starting, tokensAtStart: h.tokens } })
  await h.mutate(record.id, { type: 'start' })
  if (scenario !== 'permission-declined-throw') await h.finish(0)
  await until(async () => (await h.store.get(record.id)).phase === 'interrupted')
  await until(async () => h.synthetics.length > 0)
  const after = await h.store.get(record.id)
  const runs = await h.store.listRuns(record.id)
  assert.deepEqual(switches, [])
  assert.equal(h.created.length, 1)
  assert.equal(h.prompts.length, scenario === 'permission-declined-throw' ? 0 : 1)
  assert.equal(runs.length, 1)
  assert.notEqual(runs[0].modelFailure, true)
  assert.equal(runs[0].status, 'interrupted')
  assert.deepEqual(after.approvals, approvalsBefore)
  assert.ok(h.synthetics.every(notice => !/Select a working chat model|model replacement|model stopped/i.test(notice.text)))
  await h.dispose()
})

test('transient worker 500 outage control still uses one-shot recovery and preserves completed work and approvals', async t => {
  const primary = { providerID: 'test', id: 'build', variant: 'medium' }
  const starting = { providerID: 'other', id: 'starting', variant: 'high' }
  const h = await harness({ roles: { builder: primary, reviewer: { providerID: 'test', id: 'review' } } })
  const switches: any[] = []
  ;(h.ctx.session as any).switchModel = async (input: any) => { switches.push(input) }
  t.mock.method(h.ctx.model, 'list', async () => ({ data: [primary, starting].map(model => ({ ...model, enabled: true, capabilities: { tools: true, input: ['text', 'image'] }, variants: model.variant ? [{ id: model.variant }] : [] })) }) as any)
  const get = h.ctx.session.get
  t.mock.method(h.ctx.session, 'get', async (input: any) => ({ ...await get(input), ...(input.sessionID.startsWith('worker-') ? { outcome: switches.length ? 'succeeded' : 'failed' } : { model: starting }) }) as any)
  ;(h.ctx.session as any).context = async () => switches.length
    ? [{ type: 'user', text: 'Continue' }, { type: 'idle', outcome: 'succeeded' }]
    : [{ type: 'user', text: 'Build' }, { type: 'idle', outcome: 'failed', error: { type: 'provider.internal', status: 500, message: 'Internal server error' } }]
  const record = await h.plan(1)
  const approvalsBefore = structuredClone(record.approvals)
  await h.store.write(record.id, record.revision, current => { current.plannerSession = { previousModel: starting, tokensAtStart: h.tokens } })
  await h.mutate(record.id, { type: 'start' })
  await h.finish(0)
  await until(async () => h.prompts.length === 2)
  assert.deepEqual(switches, [{ sessionID: h.created[0].id, model: starting }])
  await h.finish(0, done)
  await until(async () => h.created.length === 2)
  await h.finish(1, approve)
  await until(async () => (await h.store.get(record.id)).tasks[0].status === 'completed')
  assert.deepEqual((await h.store.get(record.id)).approvals, approvalsBefore)
  await h.dispose()
})
