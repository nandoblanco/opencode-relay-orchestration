import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Plugin } from '@opencode/plugin'
import { setup, promptTitle } from '../src/server.ts'
import { registerPlanner, plannerTools, parsePlainRelayCommand, relayCommands } from '../src/planner.ts'
import { createStore, StoreError } from '../src/store.ts'
import { memoryStorage } from './helpers.ts'
import { plannerTokensMessage } from '../src/view.ts'

const tick = () => new Promise(resolve => setImmediate(resolve))
for (const explorer of [true, false]) test(`planner prompt effective exploration=${explorer} and configured widths`, async () => {
  const h = await harness()
  await h.storage.set('relay/config', { version: 1, roles: { explorer: { providerID: 'test', id: 'explore' } }, explorer, widths: [768, 1440], updatedAt: 'now' })
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'UI task' } })
  const text = h.prompts[0].text
  assert.equal(text.includes('Call relay_explore for codebase questions before adding tasks'), explorer)
  assert.equal(text.includes('Read files directly only when the path is already known'), explorer)
  assert.match(text, /default saved Playwright screenshots strictly to the configured effective widths \(768, 1440\)/)
  assert.match(text, /scope "task" \(run after every task\); set scope: "final"/)
  assert.match(text, /^Brainstorm and plan the following task using Relay record/)
  assert.match(text, /PHASE 1: BRAINSTORM FIRST \(REQUIRED BEFORE ANY PLAN TOOLS\)/)
  assert.match(text, /Do NOT call relay_plan_add or relay_plan_submit yet/)
  assert.match(text, /already supplied a concrete plan or explicitly asks to skip brainstorming.*Draft as-is/)
  assert.match(text, /PHASE 2: DRAFT AND SUBMIT PLAN \(ONLY AFTER USER CONFIRMS DIRECTION\)/)
  assert.match(text, /already satisfied, do not submit; call relay_plan_cancel/)
})
test('planner prompt disables brainstorm-first when brainstormFirst is false', async () => {
  const h = await harness()
  await h.storage.set('relay/config', { version: 1, brainstormFirst: false, updatedAt: 'now' })
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Concrete task' } })
  const text = h.prompts[0].text
  assert.match(text, /^Plan the following task using Relay record/)
  assert.doesNotMatch(text, /PHASE 1: BRAINSTORM FIRST/)
  assert.match(text, /ambiguous, conflicting, or high-risk, call the question tool to clarify/)
})
test('planner draft cancel sanitizes reason, withdraws pending approval, restores and unlocks', async t => {
  t.mock.method(console, 'error', () => {})
  const h = await harness(false, true)
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Already done' } })
  await h.invoke('relay_plan_add', { tasks: ['Task'] })
  await h.invoke('relay_plan_submit'); await tick()
  const result = await h.invoke('relay_plan_cancel', { reason: '  Already\n\u202edone  ' })
  h.reject(); await tick()
  const record = (await h.store.list())[0]
  assert.equal(record.phase, 'cancelled'); assert.equal(record.cancelReason, 'Already done')
  assert.match(result.content, /Cancelled: Already done/)
  assert.match((await h.invoke('relay_status')).content, /Cancelled: Already done/)
  assert.equal((await h.call('getSnapshot', { recordID: record.id })).approvalResult.outcome, 'withdrawn')
  assert.deepEqual(h.switches, ['planner', 'original']); assert.deepEqual(h.permissions, [])
})
test('planner cancel rejects invalid reason and non-draft, accepts 500 sanitized characters', async () => {
  const h = await harness()
  assert.equal(h.tools.get('relay_plan_cancel').input.properties.reason.maxLength, 500)
  assert.match(h.tools.get('relay_plan_cancel').input.properties.reason.description, /max 500 characters/)
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Cancel limits' } })
  for (const reason of [' \u202e\n ', 'x'.repeat(501)]) await assert.rejects(h.invoke('relay_plan_cancel', { reason }), /1 to 500/)
  const record = (await h.store.list())[0]
  await h.store.write(record.id, record.revision, current => { current.phase = 'approved' })
  await assert.rejects(h.invoke('relay_plan_cancel', { reason: 'Done' }), /Only a draft/)
  const current = await h.store.get(record.id)
  await h.store.write(record.id, current.revision, current => { current.phase = 'draft' })
  await h.invoke('relay_plan_cancel', { reason: 'x'.repeat(500) })
  assert.equal((await h.store.get(record.id)).cancelReason!.length, 500)
})
for (const mode of ['valid', 'no-model', 'no-session-model', 'switch-failure', 'create-failure', 'session-override']) test(`planner model ${mode}`, async t => {
  t.mock.method(console, 'error', () => {})
  const store = createStore(memoryStorage(), { directory: '/project', projectID: 'project' })
  const events: string[] = []; let command: any
  const model = { providerID: 'test', id: 'planner', variant: 'high' }
  const ctx = { options: { roles: { builder: { providerID: 'test', id: 'build' }, reviewer: { providerID: 'test', id: 'review' } } }, command: { transform: async (edit: any) => { edit({ add: (value: any) => { if (value.name === 'relay') command = value } }); return { dispose: async () => {} } } }, tool: { transform: async () => ({ dispose: async () => {} }) },
    session: { get: async () => ({ ...(mode === 'no-session-model' ? {} : { model: { providerID: 'test', id: 'original' } }), tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 3, write: 0 } } }), switchModel: async ({ model }: any) => { events.push(`switch:${model.id}`); if (mode === 'switch-failure') throw Error('switch failed') }, prompt: async () => { events.push('prompt') } },
  } as unknown as Plugin.Context
  if (mode === 'create-failure') t.mock.method(store, 'create', async () => { throw Error('create failed') })
  await registerPlanner(ctx, { store, snapshot: record => record, changed: work => work, validateSession: async () => {}, cleanTitle: promptTitle, isWorker: () => false, pending: () => false, model: mode === 'no-model' ? undefined : model, requestPlan: async () => { throw Error('unused') } })
  const work = command.execute({ sessionID: 'parent', prompt: { text: mode === 'session-override' ? '--session-model Task' : 'Task' } })
  if (mode === 'create-failure') {
    await assert.rejects(work, /create failed/)
    assert.equal((await store.list()).length, 0)
    assert.deepEqual(events, ['switch:planner', 'switch:original'])
  } else {
    await work
    assert.deepEqual(events, ['no-model', 'no-session-model', 'session-override'].includes(mode) ? ['prompt'] : ['switch:planner', 'prompt'])
    const tracking = (await store.list())[0].plannerSession!
    assert.equal(tracking.model?.id, mode === 'no-session-model' ? undefined : mode === 'valid' ? 'planner' : 'original')
    assert.equal(tracking.previousModel?.id, mode === 'no-session-model' ? undefined : 'original'); assert.equal(tracking.tokensAtStart.input, 1)
    if (mode === 'no-session-model') assert.ok(tracking.restoredAt)
    assert.equal((await store.list()).length, 1)
  }
})
for (const plain of [false, true]) test(`session-model recovery preserves draft and starting variant, plain=${plain}`, async () => {
  const h = await harness(false, true)
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Keep existing task' } })
  await h.invoke('relay_plan_add', { tasks: ['Existing task'] })
  let record = (await h.store.list())[0]
  await h.store.updatePlanner(record.id, tracking => { tracking.previousModel = { providerID: 'test', id: 'original', variant: 'high' } })
  const get = h.ctx.session.get
  h.ctx.session.get = async input => ({ ...await get(input), model: { providerID: 'test', id: 'planner' } })
  const selected: unknown[] = []
  const switchModel = h.ctx.session.switchModel
  h.ctx.session.switchModel = async input => { selected.push(input.model); return switchModel(input) }
  if (plain) assert.match(await h.sendPrompt('/relay --session-model'), /Continue brainstorming and planning Relay draft/)
  else await h.command().execute({ sessionID: 'parent', prompt: { text: '--session-model' } })
  record = await h.store.get(record.id)
  assert.deepEqual(selected, [{ providerID: 'test', id: 'original', variant: 'high' }])
  assert.equal((await h.store.list()).length, 1)
  assert.equal(record.tasks.length, 1)
  assert.equal(record.tasks[0].title, 'Existing task')
  assert.deepEqual(record.plannerSession!.model, record.plannerSession!.previousModel)
  assert.ok(record.plannerSession!.restoredAt)
  assert.equal((h.ctx.options as any).roles.planner.id, 'planner')
  await h.invoke('relay_plan_cancel', { reason: 'Test complete' })
  assert.deepEqual(h.switches, ['planner', 'original'])
})
for (const plain of [false, true]) for (const variantOnly of [false, true]) test(`session-model recovery honors a new selection instead of restoring startup, plain=${plain}, variantOnly=${variantOnly}`, async () => {
  const h = await harness(false, true)
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Keep my draft' } })
  await h.invoke('relay_plan_add', { tasks: ['Keep task'] })
  const selected = variantOnly ? { providerID: 'test', id: 'planner', variant: 'low' } : { providerID: 'other', id: 'replacement', variant: 'high' }
  const get = h.ctx.session.get
  h.ctx.session.get = async input => ({ ...await get(input), model: selected })
  if (plain) await h.sendPrompt('/relay --session-model')
  else await h.command().execute({ sessionID: 'parent', prompt: { text: '--session-model' } })
  const record = (await h.store.list())[0]
  assert.deepEqual(record.plannerSession!.model, selected)
  assert.equal(record.plannerSession!.previousModel!.id, 'original')
  assert.equal(record.tasks[0].title, 'Keep task')
  assert.equal((h.ctx.options as any).roles.planner.id, 'planner')
  await h.invoke('relay_plan_cancel', { reason: 'Test complete' })
  assert.equal(h.switches.at(-1), selected.id)
})
test('plain session-model override creates a clean title without changing configured planner', async () => {
  const h = await harness(false, true)
  assert.match(await h.sendPrompt('/relay --session-model\nUse my current model'), /^Brainstorm and plan/)
  const record = (await h.store.list())[0]
  assert.equal(record.title, 'Use my current model')
  assert.equal(record.plannerSession!.model!.id, 'original')
  assert.deepEqual(h.switches, [])
  assert.equal((h.ctx.options as any).roles.planner.id, 'planner')
})
for (const mode of ['missing-model', 'approved', 'pending', 'switch-failure']) test(`session-model recovery rejects ${mode} without changing the draft`, async t => {
  t.mock.method(console, 'error', () => {})
  const h = await harness(false, true)
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Recovery guards' } })
  await h.invoke('relay_plan_add', { tasks: ['Existing task'] })
  const record = (await h.store.list())[0]
  if (mode === 'missing-model') {
    await h.store.updatePlanner(record.id, tracking => { delete tracking.previousModel })
    const get = h.ctx.session.get
    t.mock.method(h.ctx.session, 'get', async (input: Parameters<typeof get>[0]) => ({ ...await get(input), model: undefined }))
  }
  if (mode === 'approved') await h.store.write(record.id, record.revision, current => { current.phase = 'approved' })
  if (mode === 'pending') { await h.invoke('relay_plan_submit'); await tick() }
  if (mode === 'switch-failure') t.mock.method(h.ctx.session, 'switchModel', async () => { throw Error('switch failed') })
  const before = await h.store.get(record.id)
  await assert.rejects(h.command().execute({ sessionID: 'parent', prompt: { text: '--session-model' } }), mode === 'missing-model' ? /No different selected or captured starting model/ : mode === 'switch-failure' ? /switch failed/ : /requires a draft/)
  assert.deepEqual(await h.store.get(record.id), before)
  assert.equal(h.prompts.length, 1)
  if (mode === 'pending') { h.reject(); await tick() }
})
test('session-model recovery without a draft does not switch models or create records', async () => {
  const h = await harness(false, true)
  await assert.rejects(h.command().execute({ sessionID: 'parent', prompt: { text: '--session-model' } }), /No active Relay record/)
  assert.deepEqual(h.switches, [])
  assert.deepEqual(h.prompts, [])
  assert.deepEqual(await h.store.list(), [])
})
for (const mode of ['success', 'missing', 'abort', 'timeout', 'neon', 'glm', 'abort-error', 'interrupted-outcome']) test(`explorer ${mode}: read-only child, bounded wait and tokens`, async t => {
  if (mode === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] })
  const store = createStore(memoryStorage(), { directory: '/project', projectID: 'project' }); const record = await store.create('Explore', 'parent')
  const tools = new Map<string, any>(); const children: any[] = []; const prompts: any[] = []; const interrupted: string[] = []; const controller = new AbortController()
  let explorerCommand: any
  const notices: string[] = []
  const ctx = { command: { transform: async (edit: any) => { edit({ add: (value: any) => { explorerCommand = value } }); return { dispose: async () => {} } } }, tool: { transform: async (edit: any) => { edit({ add: (value: any) => tools.set(value.name, value) }); return { dispose: async () => {} } } },
    session: { create: async (input: any) => { children.push(input); return { id: 'explorer-child' } }, prompt: async (input: any) => { prompts.push(input) }, wait: async () => { if (mode !== 'success') await new Promise(() => {}) }, context: async () => [{ type: 'assistant', content: [{ type: 'text', text: 'old answer' }] }, { type: 'assistant', content: [{ type: 'text', text: 'x'.repeat(8100) }] }], get: async () => ({ tokens: { input: 10, output: 20, reasoning: 3, cache: { read: 4, write: 5 } } }), interrupt: async ({ sessionID }: any) => { interrupted.push(sessionID) } },
  } as unknown as Plugin.Context
  const switches: any[] = []
  if (mode === 'abort-error' || mode === 'interrupted-outcome') {
    t.mock.method(console, 'error', () => {})
    t.mock.method(ctx.session, 'wait', async () => {})
    if (mode === 'abort-error') t.mock.method(ctx.session, 'prompt', async () => { throw new DOMException('User interrupted', 'AbortError') })
    const get = ctx.session.get
    t.mock.method(ctx.session, 'get', async () => ({ ...await get({ sessionID: 'explorer-child' }), outcome: 'interrupted' }) as any)
  }
  if (mode === 'neon' || mode === 'glm') {
    await store.write(record.id, record.revision, current => { current.plannerSession = { previousModel: { providerID: 'other', id: 'starting', variant: 'high' }, tokensAtStart: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } })
    const get = ctx.session.get
    t.mock.method(ctx.session, 'get', async (input: any) => ({ ...await get(input), outcome: switches.length ? 'succeeded' : 'failed' }) as any)
    t.mock.method(ctx.session, 'wait', async () => {})
    ;(ctx.session as any).switchModel = async (input: any) => { switches.push(input) }
  }
  await registerPlanner(ctx, { store, notifyAlert: (_session, _key, _description, text) => { notices.push(text) }, snapshot: record => record, changed: work => work, validateSession: async () => {}, cleanTitle: promptTitle, isWorker: id => id === 'worker', pending: () => false, explorer: mode === 'missing' ? undefined : { providerID: 'test', id: mode === 'neon' ? 'gemini-4-neon' : 'explore' }, requestPlan: async () => record })
  const invoke = (name: string, sessionID = 'parent') => tools.get(name).execute({ question: 'Investigate read-only' }, { sessionID, signal: controller.signal })
  await assert.rejects(invoke('relay_explore', 'worker'), /workers and probes/)
  const work = invoke('relay_explore')
  if (mode === 'abort-error' || mode === 'interrupted-outcome') void work.catch(() => {})
  if (mode === 'missing') { await assert.rejects(work, /No explorer model configured/); assert.equal(children.length, 0); return }
  await tick()
  assert.equal(children[0].parentID, 'parent'); assert.deepEqual(children[0].model, { providerID: 'test', id: mode === 'neon' ? 'gemini-4-neon' : 'explore' }); assert.equal(children[0].location.directory, '/project')
  for (const name of ['edit', 'write', 'shell', 'subagent', 'question', 'relay.approve', 'relay.signoff', 'relay.verify', ...plannerTools, 'relay_report']) assert.ok(children[0].permissions.some((rule: any) => rule.action === name && rule.resource === '*' && rule.effect === 'deny'))
  assert.ok(children[0].permissions.some((rule: any) => rule.action === 'shell' && rule.resource === '*opencode*'))
  for (const name of plannerTools) await assert.rejects(invoke(name, 'explorer-child'), /including explorers/)
  await assert.rejects(explorerCommand.execute({ sessionID: 'explorer-child', prompt: { text: 'Must not create' } }), /workers and probes/)
  if (mode === 'abort') controller.abort()
  if (mode === 'timeout') t.mock.timers.tick(600000)
  if (mode === 'success' || mode === 'neon' || mode === 'glm') {
    const result = await work; assert.equal(result.content.split('\n\nTokens:')[0].length, 8000); assert.match(result.content, /\(truncated\)/); assert.match(result.content, /Tokens: input 10, output 20, reasoning 3, cache read 4, cache write 5/); assert.match(prompts[0].text, /read-only/)
    assert.deepEqual(interrupted, [])
    if (mode === 'neon' || mode === 'glm') { assert.equal(prompts.length, 2); assert.deepEqual(switches, [{ sessionID: 'explorer-child', model: { providerID: 'other', id: 'starting', variant: 'high' } }]) }
    assert.equal(notices.length, mode === 'success' ? 0 : 1)
    if (mode !== 'success') assert.match(notices[0], /explorer switched.*other\/starting \(high\)/)
  } else { await assert.rejects(work, /abort|interrupt/.test(mode) ? /Explorer interrupted|Explorer could not complete/ : /timed out after 10 minutes/); assert.deepEqual(interrupted, ['explorer-child']) }
  if (['abort', 'timeout', 'abort-error', 'interrupted-outcome'].includes(mode)) assert.equal(notices.length, 0)
})
for (const stage of ['prompt', 'wait', 'context', 'get']) test(`explorer ${stage} failure interrupts the child without leaking errors`, async t => {
  t.mock.method(console, 'error', () => {})
  const store = createStore(memoryStorage(), { directory: '/project', projectID: 'project' }); const record = await store.create('Explore', 'parent')
  let tool: any; const interrupted: string[] = []; const notices: string[] = []
  const ctx = { command: { transform: async () => ({ dispose: async () => {} }) }, tool: { transform: async (edit: any) => { edit({ add: (value: any) => { if (value.name === 'relay_explore') tool = value } }); return { dispose: async () => {} } } }, session: {
    create: async () => ({ id: 'explorer-failure' }), prompt: async () => { if (stage === 'prompt') throw Error('private transport details') }, wait: async () => { if (stage === 'wait') throw Error('private wait details') }, context: async () => { if (stage === 'context') throw Error('private context details'); return [{ type: 'assistant', content: [{ type: 'text', text: 'Answer' }] }] }, get: async () => { throw Error('private token details') }, interrupt: async ({ sessionID }: any) => { interrupted.push(sessionID) },
  } } as unknown as Plugin.Context
  await registerPlanner(ctx, { store, notifyAlert: (_session, _key, _description, text) => { notices.push(text) }, snapshot: record => record, changed: work => work, validateSession: async () => {}, cleanTitle: promptTitle, isWorker: () => false, pending: () => false, explorer: { providerID: 'test', id: 'explore' }, requestPlan: async () => record })
  await assert.rejects(tool.execute({ question: 'Read only' }, { sessionID: 'parent', signal: new AbortController().signal }), /Explorer could not complete\. Inspect its child session before retrying\./)
  assert.deepEqual(interrupted, ['explorer-failure'])
  assert.equal(notices.length, 1)
  assert.match(notices[0], /explorer stopped.*test\/explore/)
  assert.match(notices[0], /retry relay_explore/)
  assert.doesNotMatch(notices[0], /private/)
})
async function harness(staleStart = false, plannerModel = false, restoreFailure = false, roles?: Record<string, unknown>, directory = '/project') {
  const storage = memoryStorage(); const tools = new Map<string, any>(); const prompts: any[] = []; const created: any[] = []; const synthetics: any[] = []
  const switches: string[] = []
  const permissions: any[] = []; const commands = new Map<string, any>(); const events: any[] = []
  let command: any; let handlers: any; let allow!: () => void; let reject!: (error: object) => void; let promptHook: any
  let approvedReads = 0
  const ctx = { storage: { ...storage, get: async (key: string) => {
    const value = await storage.get(key) as any
    if (staleStart && value?.phase === 'approved' && ++approvedReads === 2) { value.revision++; await storage.set(key, value) }
    return value
  } }, options: { enableProbe: true, roles: roles ?? { builder: { providerID: 'test', id: 'build' }, reviewer: { providerID: 'test', id: 'review' }, ...(plannerModel ? { planner: { providerID: 'test', id: 'planner' } } : {}) } }, location: { directory, project: { id: 'project' } },
    command: { transform: async (edit: any) => { edit({ add: (value: any) => { commands.set(value.name, value); if (value.name === 'relay') command = value } }); return { dispose: async () => {} } } },
    tool: { transform: async (edit: any) => { edit({ add: (value: any) => tools.set(value.name, value) }); return { dispose: async () => {} } } },
    permission: { hook: async () => ({ dispose: async () => {} }), list: async () => [], reply: async () => {}, assert: async () => new Promise<void>((resolve, fail) => { allow = resolve; reject = fail }) },
    rpc: { register: async (_: unknown, value: any) => { handlers = value; return { dispose: async () => {}, events: { emit: async (_: string, event: any) => { events.push(event) } } } } },
    model: { list: async () => ({ data: [{ id: 'build', name: 'Build', providerID: 'test', status: 'active', capabilities: { tools: true, input: ['text', 'image'] }, limit: { context: 1000 }, variants: [] }] }) },
    session: { hook: async (name: string, fn: any) => { if (name === 'prompt') promptHook = fn; return { dispose: async () => { if (name === 'prompt') promptHook = undefined } } }, update: async (input: any) => { if (input.permissions) permissions.splice(0, permissions.length, ...input.permissions) }, get: async () => ({ projectID: 'project', location: { directory }, permissions: structuredClone(permissions), model: { providerID: 'test', id: 'original' }, tokens: { input: prompts.length * 10, output: prompts.length * 2, reasoning: 0, cache: { read: prompts.length * 3, write: 0 } } }), switchModel: async ({ model }: any) => { switches.push(model.id); if (restoreFailure && model.id === 'original') throw Error('restore failed') }, prompt: async (input: any) => { prompts.push(input) }, create: async (input: any) => { const id = `child-${created.length}`; created.push({ ...input, id }); return { id } }, wait: async () => new Promise(() => {}), interrupt: async () => {} },
  } as unknown as Plugin.Context
  const hooks = new Map<string, any>()
  ;(ctx.session as any).synthetic = async (input: any) => { synthetics.push(input) }
  const hook = ctx.session.hook
  ;(ctx.session as any).hook = async (name: string, fn: any) => { hooks.set(name, fn); return hook(name as any, fn) }
  const dispose = await setup(ctx)
  const context = { error: (type: string, message: string) => ({ type, message }) }
  const store = createStore(storage, { directory, projectID: 'project' })
  return { hooks, ctx, synthetics, storage, commands, permissions, events, dispose, store, tools, prompts, created, switches, command: () => command, sendPrompt: async (text: string, sessionID = 'parent') => { const input = { sessionID, prompt: { text } }; await promptHook(input); return input.prompt.text }, call: (name: string, input: object) => handlers[name](input, context), invoke: (name: string, input = {}, sessionID = 'parent') => tools.get(name).execute(input, { sessionID }), allow: () => allow(), reject: () => reject({ _tag: 'Permission.DeclinedError' }) }
}
for (const id of ['gemini-4-neon', 'glm-5.3-flash']) test(`${id} planner retry falls back after failed execution without repeating plan tools`, async t => {
  const h = await harness()
  const neon = { providerID: 'test', id, variant: 'high' }
  await h.storage.set('relay/config', { version: 1, roles: { planner: neon }, updatedAt: 'now' })
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Fallback test' } })
  const get = h.ctx.session.get
  t.mock.method(h.ctx.session, 'get', async (input: any) => ({ ...await get(input), outcome: 'failed' }) as any)
  t.mock.method(h.ctx.session, 'wait', async () => {})
  const input: any = { sessionID: 'parent', model: neon, error: { type: 'refusal', message: 'refused' }, attempt: 1, decision: { retry: true, delay: 0 } }
  await h.hooks.get('retry')(input)
  for (let i = 0; i < 20 && h.prompts.length < 2; i++) await tick()
  assert.deepEqual(input.decision, { retry: false })
  assert.deepEqual(h.switches, [id, 'original'])
  assert.ok(h.synthetics.some(notice => notice.sessionID === 'parent' && /planner.*switched/.test(notice.text) && notice.text.includes(`test/${id} (high)`) && notice.text.includes('test/original')))
  assert.match(h.prompts[1].text, /Preserve user decisions and existing tasks/)
  assert.equal((await h.store.list())[0].tasks.length, 0)
  for (let i = 0; i < 20 && !h.synthetics.some(notice => /planner stopped/.test(notice.text)); i++) await tick()
  assert.equal(h.synthetics.filter(notice => /planner stopped/.test(notice.text)).length, 1)
  assert.match(h.synthetics.find(notice => /planner stopped/.test(notice.text)).text, /test\/original/)
  await h.hooks.get('retry')(input)
  await tick()
  assert.equal(h.prompts.length, 2)
  await h.dispose()
})
test('planner with no different model announces stop without sending another prompt', async t => {
  const h = await harness()
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'No replacement available' } })
  const get = h.ctx.session.get
  t.mock.method(h.ctx.session, 'get', async (input: Parameters<typeof get>[0]) => ({ ...await get(input), outcome: 'failed' }) as any)
  t.mock.method(h.ctx.session, 'wait', async () => {})
  const input: any = { sessionID: 'parent', model: { providerID: 'test', id: 'original' }, decision: { retry: true } }
  await h.hooks.get('retry')(input)
  for (let i = 0; i < 20 && !h.synthetics.length; i++) await tick()
  assert.equal(h.prompts.length, 1)
  assert.equal(h.synthetics.length, 1)
  assert.match(h.synthetics[0].text, /planner stopped on test\/original/)
  assert.match(h.synthetics[0].text, /\/relay --session-model/)
  await h.hooks.get('retry')(input)
  for (let i = 0; i < 10; i++) await tick()
  assert.equal(h.synthetics.length, 1)
  await h.dispose()
})
test('planner replacement failure notifies the parent with a recovery command and no transport details', async t => {
  t.mock.method(console, 'error', () => {})
  const h = await harness(false, true)
  t.mock.method(h.ctx.session, 'prompt', async () => { throw Error('private transport details') })
  await assert.rejects(h.command().execute({ sessionID: 'parent', prompt: { text: 'Fail both models' } }), /draft was retained/)
  const notices = h.synthetics.filter(notice => /planner.*stopped/.test(notice.text))
  assert.equal(notices.length, 1)
  assert.match(notices[0].text, /test\/original/)
  assert.match(notices[0].text, /\/relay --session-model/)
  assert.match(notices[0].text, /Saved role settings.*unchanged/)
  assert.doesNotMatch(notices[0].text, /private transport/)
  await h.dispose()
})
test('failed notification delivery does not block planner model recovery', async t => {
  t.mock.method(console, 'error', () => {})
  const h = await harness(false, true)
  t.mock.method(h.ctx.session, 'synthetic', async () => { throw Error('parent unavailable') })
  const prompt = h.ctx.session.prompt
  let attempts = 0
  t.mock.method(h.ctx.session, 'prompt', async (input: Parameters<typeof prompt>[0]) => { if (!attempts++) throw Error('model failed'); return prompt(input) })
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Continue despite alert failure' } })
  assert.equal(attempts, 2)
  assert.deepEqual(h.switches, ['planner', 'original'])
  assert.equal((await h.store.list())[0].phase, 'draft')
  await h.dispose()
})
test('planner user interruption does not announce a stopped model', async t => {
  t.mock.method(console, 'error', () => {})
  const h = await harness(false, true)
  t.mock.method(h.ctx.session, 'prompt', async () => { throw Error('user interrupted execution') })
  await assert.rejects(h.command().execute({ sessionID: 'parent', prompt: { text: 'Stop this turn' } }), /draft was retained/)
  assert.equal(h.synthetics.length, 0)
  await h.dispose()
})
test('planner replacement interruption does not announce a stopped model', async t => {
  t.mock.method(console, 'error', () => {})
  const h = await harness(false, true)
  let attempts = 0
  t.mock.method(h.ctx.session, 'prompt', async () => { if (!attempts++) throw Error('model failed'); throw new DOMException('User interrupted', 'AbortError') })
  await assert.rejects(h.command().execute({ sessionID: 'parent', prompt: { text: 'Interrupt replacement' } }), /draft was retained/)
  assert.equal(h.synthetics.filter(notice => /planner stopped/.test(notice.text)).length, 0)
  assert.equal(h.synthetics.filter(notice => /planner switched/.test(notice.text)).length, 1)
  await h.dispose()
})
test('planner returning to an earlier model announces its new stopped attempt', async t => {
  t.mock.method(console, 'error', () => {})
  const h = await harness()
  let selected = { providerID: 'test', id: 'original' }
  const get = h.ctx.session.get
  t.mock.method(h.ctx.session, 'get', async (input: Parameters<typeof get>[0]) => ({ ...await get(input), model: selected }) as any)
  t.mock.method(h.ctx.session, 'prompt', async () => { throw Error('model failed') })
  await assert.rejects(h.command().execute({ sessionID: 'parent', prompt: { text: 'First failure' } }), /draft was retained/)
  for (const id of ['replacement', 'original']) {
    selected = { providerID: 'test', id }
    await assert.rejects(h.command().execute({ sessionID: 'parent', prompt: { text: '--session-model' } }), /draft was retained/)
  }
  assert.equal(h.synthetics.filter(notice => /planner stopped on test\/original/.test(notice.text)).length, 2)
  assert.match(h.synthetics.at(-1).text, /planner stopped on test\/original/)
  await h.dispose()
})
test('configure command facts and permission denial preserve storage; allow round-trips global JSON', async t => {
  const h = await harness()
  const list = h.ctx.model.list
  t.mock.method(h.ctx.model, 'list', async () => {
    const result = await list({})
    return { ...result, data: [...result.data, { ...result.data[0], id: 'text-model', name: 'Text model', capabilities: { ...result.data[0].capabilities, input: ['text'] } }] }
  })
  const updates: any[] = []
  t.mock.method(h.ctx.session, 'update', async (input: any) => { updates.push(input) })
  await h.commands.get('relay-configure').execute({ sessionID: 'parent', prompt: { text: '' } })
  assert.match(h.prompts[0].text, /question tool once with all 12 questions batched together in its questions array \(4 jobs \+ 8 settings\)/)
  assert.match(h.prompts[0].text, /planner, builder, reviewer \(image yes only\), explorer/)
  assert.match(h.prompts[0].text, /screenshot widths \(offer "1280, 390 \(Recommended\)", "1440, 1280, 390", "1440, 390", allowing the automatic write-in for 1-4 integers 320-3840; default \[1280, 390\]\)/)
  assert.match(h.prompts[0].text, /brainstorm before drafting on\/off, review mode \(pragmatic\/strict, default pragmatic\), worker inactivity timeout in minutes/)
  assert.match(h.prompts[0].text, /top 3 candidates.*\(Recommended\).*automatic write-in/)
  assert.equal(h.prompts[0].text.split('test/build |').length - 1, 1)
  assert.equal(h.prompts[0].text.split('test/text-model |').length - 1, 1)
  assert.match(h.prompts[0].text, /test\/build \|.*image yes/)
  assert.match(h.prompts[0].text, /test\/text-model \|.*image no/)
  assert.match(h.prompts[0].text, /Reviewer requires image yes\./)
  assert.match(h.prompts[0].text, /test\/build.*context 1000/)
  const denied = h.invoke('relay_config_set', { widths: [390], explorer: false })
  await tick(); h.reject(); await assert.rejects(denied, /Settings not saved: permission was denied\./)
  assert.equal(await h.storage.get('relay/config'), undefined)
  assert.deepEqual(updates[0].permissions, [{ action: 'shell', resource: '*opencode*', effect: 'deny' }])
  assert.deepEqual(updates[1].permissions, [])
  const accepted = h.invoke('relay_config_set', { widths: [390], explorer: false, autoStart: false, brainstormFirst: false, reviewMode: 'strict' })
  await tick(); h.allow(); await accepted
  const saved = await h.storage.get('relay/config') as any
  assert.equal(saved.version, 1); assert.deepEqual(saved.widths, [390]); assert.equal(saved.autoStart, false); assert.equal(saved.brainstormFirst, false); assert.equal(saved.reviewMode, 'strict')
  const report = await h.call('validateConfig', {})
  assert.match(report.source, /^saved /); assert.match(report.summary, /auto-start off/); assert.match(report.summary, /brainstorm off/); assert.match(report.summary, /review strict/); assert.equal(report.brainstormFirst, false); assert.equal(report.reviewMode, 'strict')
})
test('configure prompt explicitly reports empty and text-only reviewer availability', async t => {
  const h = await harness()
  const list = h.ctx.model.list
  const textOnly = t.mock.method(h.ctx.model, 'list', async () => {
    const result = await list({})
    return { ...result, data: result.data.map(model => ({ ...model, capabilities: { ...model.capabilities, input: ['text'] } })) }
  })
  await h.commands.get('relay-configure').execute({ sessionID: 'parent', prompt: { text: '' } })
  assert.match(h.prompts[0].text, /image no/)
  assert.match(h.prompts[0].text, /No image-capable models are available for reviewer\./)
  textOnly.mock.restore()
  t.mock.method(h.ctx.model, 'list', async () => ({ data: [] }))
  await h.commands.get('relay-configure').execute({ sessionID: 'parent', prompt: { text: '' } })
  assert.match(h.prompts[1].text, /Available models\n\(none\)/)
})
test('saved planner model and autoStart false take effect without restart', async () => {
  const h = await harness()
  await h.storage.set('relay/config', { version: 1, roles: { planner: { providerID: 'test', id: 'changed' } }, autoStart: false, updatedAt: 'now' })
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'New model' } })
  assert.deepEqual(h.switches, ['changed'])
  assert.match(h.prompts[0].text, /Approval saves the plan without starting work/)
  assert.doesNotMatch(h.prompts[0].text, /start the approved tasks automatically/)
  await h.invoke('relay_plan_add', { tasks: ['No automatic builder'] })
  await h.invoke('relay_plan_submit'); await tick(); h.allow(); await tick(); await tick()
  assert.equal((await h.store.list())[0].phase, 'approved'); assert.equal(h.created.length, 0)
  const status = (await h.invoke('relay_status')).content
  assert.match(status, /planner: test\/changed/); assert.match(status, /saved now/)
  assert.match(status, /Choose Start in the panel or TUI/)
})
test('orchestrator reads changed saved builder model at launch without restart', async () => {
  const h = await harness()
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Live config models' } })
  await h.invoke('relay_plan_add', { tasks: ['Launch changed builder'] })
  await h.storage.set('relay/config', { version: 1, roles: { builder: { providerID: 'test', id: 'new-builder' } }, updatedAt: 'now' })
  await h.invoke('relay_plan_submit'); await tick(); h.allow(); await tick(); await tick()
  assert.equal(h.created[0].model.id, 'new-builder')
})
test('active-record lockdown adds only shell deny and removes it on terminal', async t => {
  const h = await harness()
  const updates: any[] = []
  t.mock.method(h.ctx.session, 'update', async (input: any) => { updates.push(input) })
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Lock' } })
  assert.deepEqual(updates[0].permissions, [{ action: 'shell', resource: '*opencode*', effect: 'deny' }])
  const record = (await h.store.list())[0]
  await h.call('mutate', { recordID: record.id, expectedRevision: record.revision, op: { type: 'cancel' } })
  assert.deepEqual(updates.at(-1).permissions, [])
})
test('persisted lockdown ownership removes a lock after plugin reload', async t => {
  const h = await harness()
  await h.storage.set('relay/lockdown/parent', { owned: true })
  const updates: any[] = []
  t.mock.method(h.ctx.session, 'update', async (input: any) => { updates.push(input) })
  const record = await h.store.create('Existing draft', 'parent')
  await h.call('mutate', { recordID: record.id, expectedRevision: record.revision, op: { type: 'cancel' } })
  assert.deepEqual(updates.at(-1).permissions, [])
  assert.equal(await h.storage.get('relay/lockdown/parent'), undefined)
})
for (const userDeny of [false, true]) test(`lockdown preserves existing and newly added user rules; matching user deny=${userDeny}`, async () => {
  const h = await harness()
  const original = { action: 'edit', resource: 'keep/*', effect: 'ask' }
  const matching = { action: 'shell', resource: '*opencode*', effect: 'deny' }
  h.permissions.push(original, ...(userDeny ? [matching] : []))
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Preserve rules' } })
  assert.equal(Boolean(await h.storage.get('relay/lockdown/parent')), !userDeny)
  const added = { action: 'write', resource: 'later/*', effect: 'deny' }
  h.permissions.push(added)
  const record = (await h.store.list())[0]
  await h.call('mutate', { recordID: record.id, expectedRevision: record.revision, op: { type: 'cancel' } })
  assert.deepEqual(h.permissions, [original, ...(userDeny ? [matching] : []), added])
})
for (const mode of ['update', 'gone']) test(`lockdown ${mode} failure does not block mutations, events or pending cleanup`, async t => {
  t.mock.method(console, 'error', () => {})
  const h = await harness()
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Failure isolation' } })
  await h.invoke('relay_plan_add', { tasks: ['Pending test'] })
  await h.invoke('relay_plan_submit'); await tick()
  const record = (await h.store.list())[0]
  if (mode === 'update') t.mock.method(h.ctx.session, 'update', async () => { throw Error('update failed') })
  else t.mock.method(h.ctx.session, 'get', async () => { throw { _tag: 'SessionNotFoundError' } })
  const before = h.events.length
  const result = await h.call('mutate', { recordID: record.id, expectedRevision: record.revision, op: { type: 'cancel' } })
  assert.equal(result.phase, 'cancelled'); assert.ok(h.events.length > before)
  h.reject(); await tick()
  assert.equal((await h.call('getSnapshot', { recordID: record.id })).pendingApproval, undefined)
  if (mode === 'gone') assert.equal(await h.storage.get('relay/lockdown/parent'), undefined)
})
test('failed lockdown acquisition does not block creation or emit', async t => {
  t.mock.method(console, 'error', () => {})
  const h = await harness()
  t.mock.method(h.ctx.session, 'update', async () => { throw Error('update failed') })
  const record = await h.call('createRecord', { title: 'Still saved', sessionID: 'parent' })
  assert.equal(record.phase, 'draft'); assert.equal(h.events.at(-1).recordID, record.id)
})
test('failed acquire leaves no ownership and the next changed event retries the lock', async t => {
  t.mock.method(console, 'error', () => {})
  const h = await harness()
  const update = h.ctx.session.update; let calls = 0
  t.mock.method(h.ctx.session, 'update', async (input: Parameters<typeof update>[0]) => {
    if (++calls === 1) throw Error('acquire failed')
    await update(input)
  })
  const record = await h.call('createRecord', { title: 'Retry lock', sessionID: 'parent' })
  assert.equal(await h.storage.get('relay/lockdown/parent'), undefined)
  assert.deepEqual(h.permissions, [])
  await h.call('mutate', { recordID: record.id, expectedRevision: record.revision, op: { type: 'addTask', title: 'Retry acquisition' } })
  assert.equal(calls, 2)
  assert.deepEqual(await h.storage.get('relay/lockdown/parent'), { owned: true })
  assert.deepEqual(h.permissions, [{ action: 'shell', resource: '*opencode*', effect: 'deny' }])
})
test('user matching deny added after a failed acquire survives release', async t => {
  t.mock.method(console, 'error', () => {})
  const h = await harness()
  const mock = t.mock.method(h.ctx.session, 'update', async () => { throw Error('acquire failed') })
  const record = await h.call('createRecord', { title: 'User deny', sessionID: 'parent' })
  assert.equal(await h.storage.get('relay/lockdown/parent'), undefined)
  mock.mock.restore()
  const deny = { action: 'shell', resource: '*opencode*', effect: 'deny' }
  h.permissions.push(deny)
  const changed = await h.call('mutate', { recordID: record.id, expectedRevision: record.revision, op: { type: 'addTask', title: 'Observe user rule' } })
  assert.equal(await h.storage.get('relay/lockdown/parent'), undefined)
  await h.call('mutate', { recordID: record.id, expectedRevision: changed.revision, op: { type: 'cancel' } })
  assert.deepEqual(h.permissions, [deny])
  assert.equal(await h.storage.get('relay/lockdown/parent'), undefined)
})
test('configure denial is not masked by failed unlock and double configure is rejected', async t => {
  t.mock.method(console, 'error', () => {})
  const h = await harness()
  const request = h.invoke('relay_config_set', { widths: [390] })
  await tick()
  await assert.rejects(h.invoke('relay_config_set', { widths: [1280] }), /already pending/)
  t.mock.method(h.ctx.session, 'update', async () => { throw Error('unlock failed') })
  h.reject(); await assert.rejects(request, /Settings not saved: permission was denied\./)
  assert.equal(await h.storage.get('relay/config'), undefined)
})
test('stale configure approval cannot overwrite a newer config; updatedAt is stamped after approval', async t => {
  const h = await harness()
  const first = h.invoke('relay_config_set', { widths: [390] }); await tick()
  const newer = { version: 1, widths: [1280], updatedAt: 'newer' }
  await h.storage.set('relay/config', newer)
  h.allow(); await assert.rejects(first, /changed while approval was pending/)
  assert.deepEqual(await h.storage.get('relay/config'), newer)
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const second = h.invoke('relay_config_set', { widths: [390] }); await tick()
  t.mock.timers.tick(5000); h.allow(); await second
  assert.equal((await h.storage.get('relay/config') as any).updatedAt, new Date(6000).toISOString())
})
test('worker cannot run configure command; explorer false returns a readable disabled error', async () => {
  const h = await harness()
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Worker guard' } })
  await h.invoke('relay_plan_add', { tasks: ['Task'] }); await h.invoke('relay_plan_submit')
  await tick(); h.allow(); await tick(); await tick()
  await assert.rejects(h.commands.get('relay-configure').execute({ sessionID: h.created[0].id, prompt: { text: '' } }), /workers and probes/)
  await h.storage.set('relay/config', { version: 1, explorer: false, updatedAt: 'now' })
  await assert.rejects(h.invoke('relay_explore', { question: 'Read' }), /explorer is disabled/)
})
test('restart reconciliation releases an owned lock on an already completed record', async () => {
  const h = await harness()
  const record = await h.store.create('Restart terminal', 'parent')
  await h.store.write(record.id, record.revision, current => { current.phase = 'completed' })
  h.permissions.push({ action: 'shell', resource: '*opencode*', effect: 'deny' })
  await h.storage.set('relay/lockdown/parent', { owned: true })
  await h.dispose()
  await setup(h.ctx)
  assert.deepEqual(h.permissions, [])
  assert.equal(await h.storage.get('relay/lockdown/parent'), undefined)
})
test('prompt failure restores through the shared lifecycle once and retains a readable draft error', async t => {
  t.mock.method(console, 'error', () => {})
  const h = await harness(false, true)
  t.mock.method(h.ctx.session, 'prompt', async () => { throw Error('private transport failure') })
  await assert.rejects(h.command().execute({ sessionID: 'parent', prompt: { text: 'Fail prompt' } }), /Could not start the Relay planner.*draft was retained/)
  const record = (await h.store.list())[0]
  assert.ok(record.plannerSession!.restoredAt)
  await h.call('mutate', { recordID: record.id, expectedRevision: record.revision, op: { type: 'cancel' } })
  assert.deepEqual(h.switches, ['planner', 'original'])
})
test('concurrent prompt failure and cancellation restore exactly once', async t => {
  t.mock.method(console, 'error', () => {})
  const h = await harness(false, true)
  let release!: () => void
  const switchModel = h.ctx.session.switchModel
  t.mock.method(h.ctx.session, 'switchModel', async (input: Parameters<typeof switchModel>[0]) => { await switchModel(input); if (input.model.id === 'original') await new Promise<void>(resolve => { release = resolve }) })
  t.mock.method(h.ctx.session, 'prompt', async () => { throw Error('prompt failed') })
  const command = h.command().execute({ sessionID: 'parent', prompt: { text: 'Concurrent restore' } })
  await tick()
  const record = (await h.store.list())[0]
  const cancelled = h.call('mutate', { recordID: record.id, expectedRevision: record.revision, op: { type: 'cancel' } })
  await tick(); release(); await Promise.all([command, cancelled])
  assert.equal((await h.store.list())[0].phase, 'cancelled')
  assert.deepEqual(h.switches, ['planner', 'original'])
})
for (const mode of ['reject', 'timeout']) test(`terminal planner token capture ${mode} renders unavailable`, async t => {
  t.mock.method(console, 'error', () => {})
  const h = await harness(false, true)
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Token failure' } })
  const record = (await h.store.list())[0]
  const get = h.ctx.session.get; let reads = 0
  t.mock.method(h.ctx.session, 'get', async (input: Parameters<typeof get>[0]) => { if (++reads > 1) return get(input); if (mode === 'reject') throw Error('get failed'); return await new Promise<never>(() => {}) })
  if (mode === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] })
  const closing = h.call('mutate', { recordID: record.id, expectedRevision: record.revision, op: { type: 'cancel' } })
  await tick()
  if (mode === 'timeout') t.mock.timers.tick(10000)
  await closing
  const end = await h.store.get(record.id)
  assert.equal(end.plannerSession!.tokensAtEnd, undefined)
  assert.equal(plannerTokensMessage(end), 'Planner session tokens: unavailable')
})
for (const submit of [false, true]) for (const fail of [false, true]) test(`planner restores once on ${submit ? 'submit then cancel' : 'draft cancel'}, failure=${fail}`, async t => {
  const errors = t.mock.method(console, 'error', () => {})
  const h = await harness(false, true, fail)
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Track planner' } })
  assert.deepEqual(h.switches, ['planner'])
  if (submit) {
    await h.invoke('relay_plan_add', { tasks: ['Task'] })
    await h.invoke('relay_plan_submit')
    assert.deepEqual(h.switches, ['planner', 'original'])
  }
  const before = (await h.store.list())[0]
  await h.call('mutate', { recordID: before.id, expectedRevision: before.revision, op: { type: 'cancel' } })
  if (submit) { h.reject(); await tick() }
  const end = await h.store.get(before.id)
  assert.equal(end.phase, 'cancelled'); assert.ok(end.plannerSession!.restoredAt)
  assert.equal(end.plannerSession!.tokensAtEnd!.input, 10)
  assert.deepEqual(h.switches, ['planner', 'original'])
  if (fail) assert.ok(errors.mock.calls.some(call => call.arguments[0] === 'Relay planner model restore failed'))
})
test('completed sign-off captures planner tokens and restores once', async () => {
  const h = await harness(false, true)
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Complete planner tracking' } })
  let record = (await h.store.list())[0]
  record = await h.store.write(record.id, record.revision, current => {
    current.phase = 'running'
    current.tasks = [{ id: 'task', title: 'Done', status: 'completed', fixCycles: 0, updatedAt: current.updatedAt }]
    current.approvals = [{ kind: 'plan', revision: current.revision, planRevision: current.planRevision, approvedAt: current.updatedAt, source: 'permission-assert' }]
  })
  const closing = h.call('signOff', { recordID: record.id, expectedRevision: record.revision })
  await tick(); h.allow(); await closing
  const completed = await h.store.get(record.id)
  assert.equal(completed.phase, 'completed')
  assert.equal(completed.plannerSession!.tokensAtEnd!.input, 10)
  assert.deepEqual(h.permissions, [])
  assert.equal(await h.storage.get('relay/lockdown/parent'), undefined)
  assert.deepEqual(h.switches, ['planner', 'original'])
})
test('relay command binds a cleaned capped record and delivers planner instructions; duplicate rejected', async () => {
  const h = await harness()
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'A\n\u202e' + 'x'.repeat(600) }, delivery: 'next' })
  assert.ok(h.prompts[0].text.includes('A\n\u202e' + 'x'.repeat(600)))
  const record = (await h.store.list())[0]
  assert.equal(record.sessionID, 'parent'); assert.equal(Array.from(record.title).length, 500); assert.doesNotMatch(record.title, /[\n\u202e]/)
  assert.equal(h.prompts.length, 1); assert.equal(h.prompts[0].sessionID, 'parent'); assert.match(h.prompts[0].text, /relay_plan_add/); assert.match(h.prompts[0].text, /relay_plan_submit/); assert.match(h.prompts[0].text, /Do not edit files/)
  await assert.rejects(h.command().execute({ sessionID: 'parent', prompt: { text: 'Duplicate' } }), /already owns an active/)
  assert.equal((await h.store.list()).length, 1)
})
test('planner adds valid tasks/checks, rejects invalid check before writes and enforces draft and pending', async () => {
  const h = await harness(); await h.command().execute({ sessionID: 'parent', prompt: { text: 'Task' } })
  const check = { name: 'Tests', command: 'npm test', adapter: 'command', policy: 'automated-required' }
  await assert.rejects(h.invoke('relay_plan_add', { tasks: ['No partial invalid check'], checks: [{ ...check, command: 'bad\ncommand' }] }), /Invalid check "Tests".*Control and format characters/)
  assert.equal((await h.store.list())[0].tasks.length, 0)
  await h.invoke('relay_plan_add', { tasks: ['Build'], checks: [check] })
  let record = (await h.store.list())[0]
  assert.equal(record.tasks.length, 1); assert.equal(record.checks.length, 1); assert.ok(record.checks[0].id)
  await assert.rejects(h.invoke('relay_plan_add', { checks: [check] }), /Duplicate check name: Tests/)
  const pending = await h.invoke('relay_plan_submit'); await tick(); assert.match(pending.content, /Waiting for approval/)
  assert.match((await h.invoke('relay_status')).content, /Waiting for approval/)
  await assert.rejects(h.invoke('relay_plan_add', { tasks: ['Blocked'] }), /already waiting/)
  await h.call('withdrawApproval', { recordID: record.id, key: `${record.id}@${record.revision}` }); h.reject(); await tick()
  assert.match((await h.invoke('relay_status')).content, /Approval request withdrawn/)
  record = await h.store.approve(record.id, record.revision, async () => {})
  await assert.rejects(h.invoke('relay_plan_add', { tasks: ['Approved blocked'] }), /not available/)
})
test('submit starts and launches builder only on approved settlement', async t => {
  t.mock.method(console, 'error', () => {})
  for (const outcome of ['approved', 'rejected', 'withdrawn', 'stale']) {
    const h = await harness(); await h.command().execute({ sessionID: 'parent', prompt: { text: outcome } }); await h.invoke('relay_plan_add', { tasks: ['Build'] })
    const record = (await h.store.list())[0]
    await h.invoke('relay_plan_submit'); await tick()
    if (outcome === 'withdrawn') await h.call('withdrawApproval', { recordID: record.id, key: `${record.id}@${record.revision}` })
    if (outcome === 'stale') await h.store.mutate(record.id, record.revision, { type: 'addTask', title: 'External plan change' })
    if (outcome === 'rejected') h.reject(); else h.allow()
    await tick(); await tick()
    const snapshot = await h.call('getSnapshot', { recordID: record.id })
    assert.equal(snapshot.approvalResult.outcome, outcome)
    assert.equal(h.created.length, outcome === 'approved' ? 1 : 0)
    if (outcome === 'approved') {
      assert.equal(snapshot.phase, 'running')
      for (const name of plannerTools) { assert.ok(h.created[0].permissions.some((rule: any) => rule.action === name && rule.effect === 'deny')); await assert.rejects(h.invoke(name, {}, h.created[0].id), /workers and probes/) }
    } else assert.equal(snapshot.phase, 'draft')
  }
})
test('worker probe structurally cannot call any planner tool', async () => {
  const h = await harness()
  await h.call('probeWorkerSession', { parentSessionID: 'parent', model: { id: 'build', providerID: 'test' } })
  for (const name of plannerTools) await assert.rejects(h.invoke(name, {}, h.created[0].id), /workers and probes/)
  await assert.rejects(h.command().execute({ sessionID: h.created[0].id, prompt: { text: 'Worker command' } }), /workers and probes/)
})
test('empty relay input and submitting an empty plan are readable errors', async () => {
  const h = await harness()
  await assert.rejects(h.command().execute({ sessionID: 'parent', prompt: { text: ' \n\t ' } }), /nonempty task description/)
  assert.equal((await h.store.list()).length, 0)
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Empty plan' } })
  await assert.rejects(h.invoke('relay_plan_submit'), /Add at least one task before submitting/)
})
test('planner tools select the newest active session record', async () => {
  const h = await harness()
  const older = await h.store.create('Older', 'parent'); const newer = await h.store.create('Newest', 'parent')
  await h.store.write(older.id, older.revision, record => { record.createdAt = '2026-01-01T00:00:00Z' })
  await h.store.write(newer.id, newer.revision, record => { record.createdAt = '2026-02-01T00:00:00Z' })
  await h.invoke('relay_plan_add', { tasks: ['Only newest'] })
  assert.equal((await h.store.get(older.id)).tasks.length, 0); assert.equal((await h.store.get(newer.id)).tasks.length, 1)
  assert.match((await h.invoke('relay_status')).content, /\nNewest\n/)
})
test('autoStart stale revision logs failure but retains approved result for manual start', async t => {
  const logs = t.mock.method(console, 'error', () => {})
  const h = await harness(true)
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Stale start' } }); await h.invoke('relay_plan_add', { tasks: ['Build'] })
  const record = (await h.store.list())[0]
  await h.invoke('relay_plan_submit'); await tick(); h.allow(); await tick(); await tick()
  const snapshot = await h.call('getSnapshot', { recordID: record.id })
  assert.equal(snapshot.phase, 'approved'); assert.equal(snapshot.approvalResult.outcome, 'approved'); assert.equal(snapshot.approvals.length, 1); assert.equal(h.created.length, 0)
  assert.ok(logs.mock.calls.some(call => String(call.arguments[0]).includes('could not auto-start') && (call.arguments[2] as StoreError).code === 'stale_revision'))
})
test('planner task and check limits explain how to correct input', async () => {
  const h = await harness(); await h.command().execute({ sessionID: 'parent', prompt: { text: 'Limits' } })
  let record = (await h.store.list())[0]
  record = await h.store.write(record.id, record.revision, current => {
    current.tasks = Array.from({ length: 200 }, (_, index) => ({ id: `task-${index}`, title: 'Task', status: 'pending', fixCycles: 0, updatedAt: current.updatedAt }))
    current.checks = Array.from({ length: 20 }, (_, index) => ({ id: `check-${index}`, name: `Check ${index}`, command: 'npm test', adapter: 'command', policy: 'automated-required' }))
  })
  await assert.rejects(h.invoke('relay_plan_add', { tasks: ['Extra'] }), /Task limit \(200\) reached/)
  await assert.rejects(h.invoke('relay_plan_add', { checks: [{ name: 'Extra', command: 'npm test', adapter: 'command', policy: 'automated-required' }] }), /Check limit \(20\) reached/)
})
test('planner tools reject both worker and image-probe identities before record lookup', async () => {
  const tools = new Map<string, any>(); const store = createStore(memoryStorage(), { directory: '/project', projectID: 'project' })
  const ctx = { command: { transform: async () => ({ dispose: async () => {} }) }, tool: { transform: async (edit: any) => { edit({ add: (value: any) => tools.set(value.name, value) }); return { dispose: async () => {} } } } } as unknown as Plugin.Context
  await registerPlanner(ctx, { store, snapshot: record => record, changed: work => work, validateSession: async () => { assert.fail('Worker must be rejected before validation') }, cleanTitle: promptTitle, isWorker: id => ['worker', 'image-probe'].includes(id), pending: () => false, requestPlan: async () => { throw Error('Must not submit') } })
  for (const sessionID of ['worker', 'image-probe']) for (const name of plannerTools) await assert.rejects(tools.get(name).execute({}, { sessionID }), /workers and probes/)
})
test('plan add retries stale revision once and never retries other failures', async () => {
  const storage = memoryStorage(); const store = createStore(storage, { directory: '/project', projectID: 'project' }); const record = await store.create('Retry', 'parent')
  const tools = new Map<string, any>(); let calls = 0
  const ctx = { command: { transform: async () => ({ dispose: async () => {} }) }, tool: { transform: async (edit: any) => { edit({ add: (value: any) => tools.set(value.name, value) }); return { dispose: async () => {} } } } } as unknown as Plugin.Context
  await registerPlanner(ctx, { store: { ...store, mutate: async (...args: Parameters<typeof store.mutate>) => { calls++; if (calls === 1) { await store.mutate(record.id, 1, { type: 'addTask', title: 'Concurrent' }); throw new StoreError('stale_revision', 2) }; return store.mutate(...args) } }, snapshot: record => record, changed: work => work, validateSession: async () => {}, cleanTitle: promptTitle, isWorker: () => false, pending: () => false, requestPlan: async () => record })
  await tools.get('relay_plan_add').execute({ tasks: ['Retried'] }, { sessionID: 'parent' })
  assert.equal(calls, 2); assert.deepEqual((await store.get(record.id)).tasks.map(task => task.title), ['Concurrent', 'Retried'])
})
test('relay_plan_add accepts scoped task objects and rejects invalid allowedPaths before writing', async () => {
  const h = await harness()
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Scoped tasks' } })
  await assert.rejects(h.invoke('relay_plan_add', { tasks: ['Safe', { title: 'Bad', allowedPaths: ['../escape.ts'] }] }), /traverse parent directories/i)
  assert.equal((await h.store.list())[0].tasks.length, 0)
  await h.invoke('relay_plan_add', { tasks: ['Unscoped', { title: 'Scoped', allowedPaths: ['./src\\report.ts', 'test/*.ts'] }] })
  const tasks = (await h.store.list())[0].tasks
  assert.equal(tasks.length, 2)
  assert.equal(tasks[0].allowedPaths, undefined)
  assert.deepEqual(tasks[1].allowedPaths, ['src/report.ts', 'test/*.ts'])
})
test('/relay fails fast before creating a draft when builder or reviewer models are not configured', async () => {
  const empty = await harness(false, false, false, {})
  await assert.rejects(
    empty.command().execute({ sessionID: 'parent', prompt: { text: 'Ship feature' } }),
    /Relay models are not configured for: builder, reviewer\. Run \/relay-configure before running \/relay\./,
  )
  assert.equal((await empty.store.list()).length, 0)
  assert.deepEqual(empty.prompts, [])
  assert.deepEqual(empty.switches, [])
  const partial = await harness(false, false, false, { builder: { providerID: 'test', id: 'build' } })
  await assert.rejects(
    partial.command().execute({ sessionID: 'parent', prompt: { text: 'Ship feature' } }),
    /Relay models are not configured for: reviewer\. Run \/relay-configure before running \/relay\./,
  )
  assert.equal((await partial.store.list()).length, 0)
  assert.deepEqual(partial.prompts, [])
  const ready = await harness(false, false, false, { builder: { providerID: 'test', id: 'build' }, reviewer: { providerID: 'test', id: 'review' } })
  await ready.command().execute({ sessionID: 'parent', prompt: { text: 'Ship feature' } })
  assert.equal((await ready.store.list()).length, 1)
  assert.equal(ready.prompts.length, 1)
  assert.deepEqual(ready.switches, [])
})
test('parsePlainRelayCommand matches multi-line Relay slash commands and ignores ordinary prompts', () => {
  assert.deepEqual(parsePlainRelayCommand('/relay Build app\n\nLine 2'), { name: 'relay', args: 'Build app\n\nLine 2' })
  assert.deepEqual(parsePlainRelayCommand('  /relay\nSpec body'), { name: 'relay', args: 'Spec body' })
  assert.deepEqual(parsePlainRelayCommand('/relay'), { name: 'relay', args: '' })
  assert.deepEqual(parsePlainRelayCommand('/relay-configure'), { name: 'relay-configure', args: '' })
  assert.deepEqual(parsePlainRelayCommand('/relay-status'), { name: 'relay-status', args: '' })
  assert.deepEqual(parsePlainRelayCommand('/relay-start'), { name: 'relay-start', args: '' })
  assert.deepEqual(parsePlainRelayCommand('/relay-withdraw'), { name: 'relay-withdraw', args: '' })
  assert.deepEqual(parsePlainRelayCommand('/relay-cancel No longer needed'), { name: 'relay-cancel', args: 'No longer needed' })
  assert.deepEqual(parsePlainRelayCommand('/relay-signoff'), { name: 'relay-signoff', args: '' })
  assert.equal(parsePlainRelayCommand('Please run /relay Build app'), undefined)
  assert.equal(parsePlainRelayCommand('/relays are cool'), undefined)
  assert.equal(parsePlainRelayCommand('/relay-unknown'), undefined)
})
test('plain-text prompt hook handles mobile /relay, /relay-configure, /relay-status, /relay-withdraw, /relay-start and /relay-cancel', async t => {
  t.mock.method(console, 'error', () => {})
  const h = await harness(false, true)
  await h.storage.set('relay/config', { version: 1, autoStart: false, updatedAt: 'now' })
  assert.equal(await h.sendPrompt('Regular chat message'), 'Regular chat message')
  assert.match(await h.sendPrompt('/relay-configure'), /Configure Relay for this user\./)
  assert.match(await h.sendPrompt('/relay-status'), /No active Relay record belongs to this session\./)
  const rewritten = await h.sendPrompt('/relay Spec is locked\n\nBuild portal\nWith rooms')
  assert.match(rewritten, /^Brainstorm and plan the following task using Relay record/)
  assert.match(rewritten, /Spec is locked\n\nBuild portal\nWith rooms/)
  assert.deepEqual(h.switches, ['planner'])
  assert.equal((await h.store.list()).length, 1)
  assert.match(await h.sendPrompt('/relay-status'), /Spec is locked Build portal With rooms/)
  await h.invoke('relay_plan_add', { tasks: ['Build UI'] })
  await h.invoke('relay_plan_submit'); await tick()
  assert.match(await h.sendPrompt('/relay-withdraw'), /Relay command \/relay-withdraw succeeded\./)
  h.reject(); await tick()
  await assert.rejects(h.sendPrompt('/relay-withdraw'), /No pending Relay approval to withdraw\./)
  await h.invoke('relay_plan_submit'); await tick()
  h.allow(); await tick()
  assert.equal((await h.store.list())[0].phase, 'approved')
  assert.match(await h.sendPrompt('/relay-start'), /Relay command \/relay-start succeeded\./)
  assert.equal((await h.store.list())[0].phase, 'running')
  assert.match(await h.sendPrompt('/relay-cancel Stopping from mobile'), /Relay command \/relay-cancel succeeded\./)
  assert.equal((await h.store.list())[0].phase, 'cancelled')
  await h.sendPrompt('/relay Second draft')
  assert.match(await h.sendPrompt('/relay-cancel Draft no longer needed'), /Cancelled: Draft no longer needed/)
  assert.equal((await h.store.list()).find(item => item.title === 'Second draft')?.cancelReason, 'Draft no longer needed')
})
test('plain-text /relay-signoff fails fast before eligibility and opens non-blocking sign-off prompt when eligible', async () => {
  const h = await harness()
  await h.sendPrompt('/relay Ship portal')
  await h.invoke('relay_plan_add', { tasks: ['Build UI'] })
  const draft = (await h.store.list())[0]
  await assert.rejects(h.sendPrompt('/relay-signoff'), /not available for the selected record/i)
  await h.store.write(draft.id, draft.revision, record => {
    record.phase = 'running'
    record.tasks[0].status = 'completed'
  })
  await h.store.createRun({ recordID: draft.id, taskID: draft.tasks[0].id, role: 'reviewer', stage: 'review', attempt: 1, sessionID: 'rev-1', model: { providerID: 'test', id: 'review' }, status: 'reported', startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:01:00.000Z', report: { summary: 'Looks good', verdict: 'approve', findings: [] } })
  const reply = await h.sendPrompt('/relay-signoff')
  assert.match(reply, /Relay sign-off permission prompt opened/)
  assert.equal((await h.store.get(draft.id)).phase, 'running')
  h.allow(); await tick()
  assert.equal((await h.store.get(draft.id)).phase, 'completed')
})
test('all 24 GUI/TUI Relay commands are registered in command picker and parsed in plain-text hook', async () => {
  const h = await harness()
  assert.equal(relayCommands.length, 24)
  for (const def of relayCommands) {
    assert.ok(h.commands.has(def.name), `missing registered command /${def.name}`)
    assert.deepEqual(parsePlainRelayCommand(`/${def.name}`), { name: def.name, args: '' })
  }
})
test('full GUI-to-chat parity commands work via slash command picker and plain chat', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-chat-parity-'))
  try {
    const h = await harness(false, false, false, undefined, dir)
    await h.commands.get('relay-new').execute({ sessionID: 'parent', prompt: { text: 'Chat parity build' } })
    assert.match(h.prompts.at(-1).text, /Relay command \/relay-new succeeded\./)
    assert.equal((await h.store.list()).length, 1)
    assert.equal(h.switches.length, 0)

    assert.match(await h.sendPrompt('/relay-add-task Build page | src/index.html, src/app.js'), /Relay command \/relay-add-task succeeded\./)
    assert.deepEqual((await h.store.list())[0].tasks[0].allowedPaths, ['src/index.html', 'src/app.js'])

    assert.match(await h.sendPrompt('/relay-add-check Visual check | node verify.mjs | playwright | manual-allowed | final'), /Relay command \/relay-add-check succeeded\./)
    assert.match(await h.sendPrompt('/relay-add-check Lint | npm run lint | command | automated-required'), /Relay command \/relay-add-check succeeded\./)
    assert.equal((await h.store.list())[0].checks.length, 2)
    assert.match(await h.sendPrompt('/relay-remove-check Lint'), /Relay command \/relay-remove-check succeeded\./)
    assert.equal((await h.store.list())[0].checks.length, 1)

    await h.commands.get('relay-set-task-status').execute({ sessionID: 'parent', prompt: { text: '1 blocked' } })
    assert.equal((await h.store.list())[0].tasks[0].status, 'blocked')
    await h.commands.get('relay-set-task-status').execute({ sessionID: 'parent', prompt: { text: '1 pending' } })
    assert.match(await h.sendPrompt('/relay-assign-task 1 builder'), /Relay command \/relay-assign-task succeeded\./)
    assert.equal((await h.store.list())[0].tasks[0].owner?.role, 'builder')

    await h.commands.get('relay-approve').execute({ sessionID: 'parent', prompt: { text: '' } })
    await tick(); h.allow(); await tick()
    assert.equal((await h.store.list())[0].phase, 'approved')

    await h.commands.get('relay-start').execute({ sessionID: 'parent', prompt: { text: '' } })
    assert.equal((await h.store.list())[0].phase, 'running')

    await h.commands.get('relay-interrupt').execute({ sessionID: 'parent', prompt: { text: 'Need manual check' } })
    let record = (await h.store.list())[0]
    assert.equal(record.phase, 'interrupted')

    record = await h.store.write(record.id, record.revision, next => {
      next.phase = 'interrupted'
      next.interruptReason = 'manual verification required: Visual check'
      next.tasks[0].status = 'running'
      next.tasks[0].owner = { role: 'reviewer' }
    })
    const future = new Date(Date.now() + 5000).toISOString()
    const buildRun = await h.store.createRun({ recordID: record.id, taskID: record.tasks[0].id, role: 'builder', stage: 'build', attempt: 2, sessionID: 'bld-1', model: { providerID: 'test', id: 'build' }, status: 'reported', startedAt: future, endedAt: future, report: { outcome: 'done', summary: 'Built UI', checks: [] } })
    await h.store.createEvidence({ recordID: record.id, taskID: record.tasks[0].id, checkID: record.checks[0].id, buildRunID: buildRun.id, result: 'unverified', source: 'adapter', reason: 'Playwright unavailable', screenshots: [], startedAt: 1000, endedAt: 2000, durationMs: 1000 })
    const manualReply = await h.sendPrompt('/relay-manual-verify Verified desktop and mobile in local browser')
    assert.match(manualReply, /Relay manual verification permission prompt opened/)
    h.allow(); await tick()
    const evidence = await h.store.listEvidence(record.id)
    assert.equal(evidence.at(-1)?.source, 'permission-assert')
    assert.equal(evidence.at(-1)?.result, 'manually verified')

    await h.commands.get('relay-resume').execute({ sessionID: 'parent', prompt: { text: '' } })
    assert.equal((await h.store.list())[0].phase, 'running')

    assert.match(await h.sendPrompt('/relay-audit'), /Chat parity build: running/)
    const exportedReply = await h.sendPrompt('/relay-export')
    assert.match(exportedReply, /\.relay\/reports\/relay-[0-9a-f-]{8}\.md/)
    const reportPath = join(dir, '.relay', 'reports', `relay-${record.id.slice(0, 8)}.md`)
    assert.match(await readFile(reportPath, 'utf8'), /# Chat parity build/)

    assert.match(await h.sendPrompt('/relay-validate-config'), /Limits: 1 running tasks, 2 fix cycles/)
    await h.commands.get('relay-validate-config').execute({ sessionID: 'parent', prompt: { text: '' } })
    assert.match(h.prompts.at(-1).text, /builder: test\/build/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('/relay-manual-verify and /relay-probe-image report actionable errors when ineligible or disabled', async () => {
  const h = await harness()
  await h.sendPrompt('/relay-new Check errors')
  await assert.rejects(h.sendPrompt('/relay-manual-verify Checked'), /No manual verification check is currently waiting/)
  await assert.rejects(h.sendPrompt('/relay-set-task-status 99 completed'), /Usage: \/relay-set-task-status/)
  await assert.rejects(h.sendPrompt('/relay-assign-task 1 unknown'), /Usage: \/relay-assign-task/)
  await assert.rejects(h.sendPrompt('/relay-remove-check missing'), /Usage: \/relay-remove-check/)
})
test('/relay-retry and /relay-resume unblock tasks, reset fixCycles and rescue deadlocked running records', async () => {
  const h = await harness()
  await h.sendPrompt('/relay-new Retry parity')
  await h.sendPrompt('/relay-add-task First task')
  await h.sendPrompt('/relay-add-task Second task')
  await h.commands.get('relay-approve').execute({ sessionID: 'parent', prompt: { text: '' } })
  await tick(); h.allow(); await tick()
  await h.commands.get('relay-start').execute({ sessionID: 'parent', prompt: { text: '' } })
  let record = (await h.store.list())[0]
  // Simulate a deadlocked running record with 0 running tasks and 2 blocked tasks at maxed fixCycles
  record = await h.store.write(record.id, record.revision, next => {
    next.phase = 'running'
    next.tasks[0].status = 'blocked'; next.tasks[0].fixCycles = 2; next.tasks[0].owner = { role: 'builder' }
    next.tasks[1].status = 'blocked'; next.tasks[1].fixCycles = 2; next.tasks[1].owner = { role: 'reviewer' }
  })
  // Retry a single blocked task by number even while phase === 'running' (deadlocked); orchestrator immediately launches builder
  assert.match(await h.sendPrompt('/relay-retry 2'), /Relay command \/relay-retry succeeded\./)
  record = (await h.store.list())[0]
  assert.equal(record.phase, 'running')
  assert.equal(record.tasks[0].status, 'blocked')
  assert.equal(record.tasks[1].status, 'running')
  assert.equal(record.tasks[1].fixCycles, 0)
  assert.equal(record.tasks[1].owner?.role, 'builder')

  // Interrupt and block both, then /relay-resume auto-retries all blocked tasks (maxRunningTasks=1 starts task 1 and queues task 2)
  record = await h.store.write(record.id, record.revision, next => {
    next.phase = 'interrupted'
    next.interruptReason = 'escalated: fix cycles exhausted'
    next.tasks[0].status = 'blocked'; next.tasks[0].fixCycles = 2
    next.tasks[1].status = 'blocked'; next.tasks[1].fixCycles = 2
  })
  assert.match(await h.sendPrompt('/relay-resume'), /Relay command \/relay-resume succeeded\./)
  record = (await h.store.list())[0]
  assert.equal(record.phase, 'running')
  assert.deepEqual(record.tasks.map(t => [t.status, t.fixCycles]), [['running', 0], ['pending', 0]])
  await assert.rejects(h.sendPrompt('/relay-retry'), /No blocked tasks to retry/)
})
test('planner prompt includes small-task sizing, explicit non-goals, preflight guidance and reviewMode in status/config', async () => {
  const h = await harness()
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Build a markdown parser' } })
  const plannerPrompt = h.prompts.at(-1).text as string
  assert.match(plannerPrompt, /1 focused concern \/ 1-2 files per task when practical, targeting ~5-10 minutes of builder work/)
  assert.match(plannerPrompt, /Never bundle an entire multi-feature milestone or phase into one task/)
  assert.match(plannerPrompt, /explicit non-goals and scope boundaries on heuristic, parser, or checker tasks/)
  assert.match(plannerPrompt, /preflight: true only on task-scoped read-only precondition\/invariant checks/)
  assert.match(plannerPrompt, /set repo-relative cwd on the check instead of using --prefix or cd workarounds/)
  assert.match(plannerPrompt, /Keep deferred scope: "final" checks limited to commands whose CLI flags are verified/)
  assert.match(plannerPrompt, /default saved Playwright screenshots strictly to the configured effective widths \(1280, 390\)/)
  assert.match(plannerPrompt, /Separate viewport assertions from saved screenshots/)
  assert.match(plannerPrompt, /max 40 PNGs \/ 50 MiB per check, 40 PNGs \/ 50 MiB combined per review/)
  assert.match(plannerPrompt, /opt-in via --matrix or --all/)
  assert.match(plannerPrompt, /Never write task descriptions that demand a default screenshot matrix whose total PNG count would exceed 40 per check or 40 combined across a review/)
  assert.match(await h.sendPrompt('/relay-configure'), /worker inactivity timeout in minutes \(1-60, default 30; resets on tool\/model activity/)

  assert.match(await h.sendPrompt('/relay-validate-config'), /review pragmatic/)
  const saving = h.invoke('relay_config_set', { reviewMode: 'strict' }); await tick(); h.allow(); await saving
  assert.match(await h.sendPrompt('/relay-validate-config'), /review strict/)
  const status = (await h.invoke('relay_status')).content
  assert.match(status, /review strict/)
})
test('/relay-retry with hint, /relay-set-task-scope, and workerTimeoutMs config work via chat commands', async () => {
  const h = await harness()
  const cfg = h.invoke('relay_config_set', { limits: { workerTimeoutMs: 600000 } })
  await tick(); h.allow(); await cfg
  assert.match(await h.sendPrompt('/relay-validate-config'), /Worker timeout: 10m/)

  await h.sendPrompt('/relay-new Scope and hint')
  await h.sendPrompt('/relay-add-task Fix parser | src/parser.ts')
  assert.deepEqual((await h.store.list())[0].tasks[0].allowedPaths, ['src/parser.ts'])

  // Update and clear task scope via /relay-set-task-scope
  assert.match(await h.sendPrompt('/relay-set-task-scope 1 src/parser.ts, src/types.ts'), /Relay command \/relay-set-task-scope succeeded\./)
  assert.deepEqual((await h.store.list())[0].tasks[0].allowedPaths, ['src/parser.ts', 'src/types.ts'])
  await h.sendPrompt('/relay-set-task-scope 1 clear')
  assert.equal((await h.store.list())[0].tasks[0].allowedPaths, undefined)

  // Approve, start, block, then retry with a steering hint
  await h.commands.get('relay-approve').execute({ sessionID: 'parent', prompt: { text: '' } })
  await tick(); h.allow(); await tick()
  await h.commands.get('relay-start').execute({ sessionID: 'parent', prompt: { text: '' } })
  let record = (await h.store.list())[0]
  record = await h.store.write(record.id, record.revision, next => {
    next.phase = 'interrupted'
    next.tasks[0].status = 'blocked'; next.tasks[0].fixCycles = 2
  })
  assert.match(await h.sendPrompt('/relay-retry 1 Use local fixture instead of HTTP'), /Relay command \/relay-retry succeeded\./)
  record = (await h.store.list())[0]
  assert.equal(record.tasks[0].retryHint, 'Use local fixture instead of HTTP')
  assert.equal(record.tasks[0].status, 'running')
  assert.equal(record.tasks[0].fixCycles, 0)
  await assert.rejects(h.sendPrompt('/relay-set-task-scope 99 src/a.ts'), /Usage: \/relay-set-task-scope/)
})
test('/relay-edit-check, relay_plan_add cwd validation, command lint, and status Working directory output', async () => {
  const h = await harness()
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Multi-package workspace' } })
  // relay_plan_add rejects npm --prefix ... pack and traversal cwd with actionable messages
  await assert.rejects(
    h.invoke('relay_plan_add', {
      tasks: [{ title: 'Build CLI' }],
      checks: [{ name: 'Pack CLI', adapter: 'command', command: 'npm --prefix packages/cli pack --dry-run', policy: 'automated-required', scope: 'final' }],
    }),
    /npm --prefix \.\.\. pack.*cwd/,
  )
  await assert.rejects(
    h.invoke('relay_plan_add', {
      tasks: [{ title: 'Build CLI' }],
      checks: [{ name: 'Pack CLI', adapter: 'command', command: 'npm pack --dry-run', cwd: '../escape', policy: 'automated-required' }],
    }),
    /Invalid check cwd.*traverse parent directories/,
  )
  // relay_plan_add accepts repo-relative cwd and /relay-status renders Working directory
  await h.invoke('relay_plan_add', {
    tasks: [{ title: 'Build CLI' }],
    checks: [{ name: 'Pack CLI', adapter: 'command', command: 'npm pack --dry-run', cwd: 'packages/cli', policy: 'automated-required', scope: 'final' }],
  })
  assert.equal((await h.store.list())[0].checks[0].cwd, 'packages/cli')
  const statusWithCwd = (await h.invoke('relay_status')).content
  assert.match(statusWithCwd, /Working directory: packages\/cli/)

  // /relay-edit-check edits fields in draft by index and clears cwd with empty value
  assert.match(await h.sendPrompt('/relay-edit-check 1 | command=npm pack --dry-run ./packages/cli | cwd= | policy=manual-allowed'), /Relay command \/relay-edit-check succeeded\./)
  let record = (await h.store.list())[0]
  assert.equal(record.checks[0].command, 'npm pack --dry-run ./packages/cli')
  assert.equal(record.checks[0].cwd, undefined)
  assert.equal(record.checks[0].policy, 'manual-allowed')

  // /relay-edit-check works in interrupted phase by check name and sets cwd
  await h.commands.get('relay-approve').execute({ sessionID: 'parent', prompt: { text: '' } })
  await tick(); h.allow(); await tick()
  await h.commands.get('relay-start').execute({ sessionID: 'parent', prompt: { text: '' } })
  record = (await h.store.list())[0]
  record = await h.store.write(record.id, record.revision, next => {
    next.phase = 'interrupted'
    next.interruptReason = 'check cwd not found: packages/old'
  })
  assert.match(await h.sendPrompt('/relay-edit-check Pack CLI | cwd=packages/cli | command=npm pack --dry-run'), /Relay command \/relay-edit-check succeeded\./)
  record = (await h.store.list())[0]
  assert.equal(record.phase, 'draft')
  assert.equal(record.checks[0].cwd, 'packages/cli')
  assert.equal(record.checks[0].command, 'npm pack --dry-run')

  // /relay-edit-check rejects npm --prefix ... pack and unknown fields cleanly
  await assert.rejects(h.sendPrompt('/relay-edit-check 1 | command=npm --prefix packages/cli pack'), /npm --prefix \.\.\. pack/)
  await assert.rejects(h.sendPrompt('/relay-edit-check 1 | bogus=123'), /Unknown check field "bogus"/)
  await assert.rejects(h.sendPrompt('/relay-edit-check 99 | cwd=packages/cli'), /Usage: \/relay-edit-check/)
})
for (const brainstormFirst of [true, false]) test(`planner prompt enforces co-located tests and rendered-UI-only Playwright screenshots (brainstormFirst=${brainstormFirst})`, async () => {
  const h = await harness()
  await h.storage.set('relay/config', { version: 1, brainstormFirst, updatedAt: 'now' })
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Add extension warning dialog and helper logic' } })
  const text = h.prompts[0].text as string
  assert.equal(text.includes('PHASE 1: BRAINSTORM FIRST'), brainstormFirst)
  assert.doesNotMatch(text, /-> integration\/tests/)
  assert.match(text, /-> cross-task integration\/e2e suite/)
  assert.match(text, /Co-locate unit and regression tests with behavior-change tasks and include matching test paths \(such as tests\/\*\* or test\/\*\*\) in allowedPaths/)
  assert.match(text, /instead of splitting regression tests into a later task while locking out test edits on the behavior task/)
  assert.match(text, /reserve separate later test tasks only for cross-task integration\/e2e suites after behavior tasks include their own unit tests/)
  assert.match(text, /Playwright screenshots apply only when a task modifies rendered browser\/webview HTML, CSS, or DOM markup/)
  assert.match(text, /never for native host API calls like VS Code vscode\.window\.showWarningMessage\/showErrorMessage\/showQuickPick, CLI prompts, or backend\/logic edits, even inside mixed files like extension\.js/)
  assert.match(text, /explicitly note in task descriptions when no rendered web UI changed so reviewers do not require screenshots/)
})
test('planner retry hook stops on provider.content-filter without switching models or continuing', async t => {
  const h = await harness()
  const neon = { providerID: 'test', id: 'gemini-4-neon', variant: 'high' }
  await h.storage.set('relay/config', { version: 1, roles: { planner: neon }, updatedAt: 'now' })
  await h.command().execute({ sessionID: 'parent', prompt: { text: 'Policy refusal test' } })
  const get = h.ctx.session.get
  t.mock.method(h.ctx.session, 'get', async (input: any) => ({ ...await get(input), outcome: 'failed' }) as any)
  t.mock.method(h.ctx.session, 'wait', async () => {})
  const input: any = { sessionID: 'parent', model: neon, error: { type: 'provider.content-filter', message: 'Provider blocked the response' }, attempt: 1, decision: { retry: true, delay: 0 } }
  await h.hooks.get('retry')(input)
  for (let i = 0; i < 10; i++) await tick()
  assert.deepEqual(input.decision, { retry: false })
  assert.deepEqual(h.switches, ['gemini-4-neon'])
  assert.equal(h.prompts.length, 1)
  assert.equal(h.synthetics.length, 1)
  assert.equal(h.synthetics[0].resume, false)
  assert.match(h.synthetics[0].text, /content-policy grounds/i)
  assert.match(h.synthetics[0].text, /rephrase/i)
  assert.doesNotMatch(h.synthetics[0].text, /Select a working chat model|switched from/i)
  await h.dispose()
})
test('planner retry hook and prompt catch do not recover on permission denial or sibling cancellation', async t => {
  t.mock.method(console, 'error', () => {})
  for (const error of [
    { type: 'permission.rejected', message: 'Permission denied: read' },
    { type: 'aborted', message: 'Tool execution interrupted' },
  ]) {
    const h = await harness(false, true)
    await h.command().execute({ sessionID: 'parent', prompt: { text: 'Non-outage retry error' } })
    const get = h.ctx.session.get
    t.mock.method(h.ctx.session, 'get', async (input: any) => ({ ...await get(input), outcome: 'interrupted' }) as any)
    t.mock.method(h.ctx.session, 'wait', async () => {})
    const input: any = { sessionID: 'parent', model: { providerID: 'test', id: 'planner' }, error, attempt: 1, decision: { retry: true, delay: 0 } }
    await h.hooks.get('retry')(input)
    for (let i = 0; i < 10; i++) await tick()
    assert.deepEqual(input.decision, { retry: false })
    assert.deepEqual(h.switches, ['planner'])
    assert.equal(h.prompts.length, 1)
    assert.equal(h.synthetics.length, 0)
    await h.dispose()
  }
  // Prompt catch with Permission.DeclinedError must not fall back or notify model outage.
  const hDenied = await harness(false, true)
  t.mock.method(hDenied.ctx.session, 'prompt', async () => { throw { _tag: 'Permission.DeclinedError' } })
  await assert.rejects(hDenied.command().execute({ sessionID: 'parent', prompt: { text: 'Declined prompt' } }), /draft was retained/)
  assert.equal(hDenied.prompts.length, 0)
  assert.equal(hDenied.synthetics.length, 0)
  await hDenied.dispose()
})
test('explorer stops without model replacement on content-policy refusal, permission denial, and sibling cancellation', async t => {
  t.mock.method(console, 'error', () => {})
  for (const scenario of ['policy-context', 'policy-retry', 'permission-denied', 'sibling-cancelled'] as const) {
    const h = await harness(false, true)
    await h.storage.set('relay/config', { version: 1, roles: { planner: { providerID: 'test', id: 'planner' }, explorer: { providerID: 'test', id: 'explore' } }, updatedAt: 'now' })
    await h.command().execute({ sessionID: 'parent', prompt: { text: `Explore ${scenario}` } })
    const switchesBefore = h.switches.length
    const promptsBefore = h.prompts.length
    let childID = ''
    const create = h.ctx.session.create
    t.mock.method(h.ctx.session, 'create', async (input: any) => { const created = await create(input); childID = created.id; return created })
    const get = h.ctx.session.get
    t.mock.method(h.ctx.session, 'get', async (input: any) => ({
      ...await get(input),
      ...(input.sessionID === childID ? { outcome: scenario === 'permission-denied' || scenario === 'sibling-cancelled' ? 'interrupted' : 'failed' } : {}),
    }) as any)
    t.mock.method(h.ctx.session, 'wait', async ({ sessionID }: any) => {
      if (sessionID === childID && scenario === 'policy-retry') {
        const retryInput: any = { sessionID: childID, model: { providerID: 'test', id: 'explore' }, error: { type: 'provider.content-filter', message: 'sensitive_words_detected' }, attempt: 1, decision: { retry: true, delay: 0 } }
        await h.hooks.get('retry')(retryInput)
        assert.deepEqual(retryInput.decision, { retry: false })
      }
    })
    ;(h.ctx.session as any).context = async ({ sessionID }: any) => {
      if (sessionID !== childID) return []
      if (scenario === 'policy-context') return [{ type: 'user', text: 'q' }, { type: 'idle', outcome: 'failed', error: { type: 'provider.content-filter', message: 'Provider blocked the response' } }]
      if (scenario === 'permission-denied') return [{ type: 'user', text: 'q' }, { type: 'assistant', error: { type: 'permission.rejected', message: 'Permission denied: read' }, content: [] }]
      if (scenario === 'sibling-cancelled') return [{ type: 'user', text: 'q' }, { type: 'assistant', error: { type: 'aborted', message: 'Step interrupted' }, content: [{ type: 'tool', state: { status: 'error', error: { type: 'aborted', message: 'Tool execution interrupted' } } }] }]
      return [{ type: 'user', text: 'q' }]
    }
    const call = h.tools.get('relay_explore').execute({ question: 'Check policy handling' }, { sessionID: 'parent', signal: new AbortController().signal })
    await assert.rejects(call, scenario.startsWith('policy') ? /content-policy grounds/i : /interrupted|permission was denied/i)
    assert.equal(h.switches.length, switchesBefore)
    assert.equal(h.prompts.length, promptsBefore + 1)
    if (scenario.startsWith('policy')) {
      assert.equal(h.synthetics.length, 1)
      assert.match(h.synthetics[0].text, /explorer stopped because.*content-policy grounds/i)
      assert.doesNotMatch(h.synthetics[0].text, /Select a working chat model|switched from/i)
    } else {
      assert.equal(h.synthetics.length, 0)
    }
    await h.dispose()
  }
})
test('relay_explore persists child session IDs without bumping revision and /relay-audit emits opencode://session links', async () => {
  const h = await harness()
  await h.storage.set('relay/config', { version: 1, roles: { builder: { providerID: 'test', id: 'build' }, reviewer: { providerID: 'test', id: 'review' }, explorer: { providerID: 'test', id: 'explore' } }, updatedAt: 'now' })
  const create = h.ctx.session.create
  let nextID = 0
  ;(h.ctx.session as any).create = async (input: any) => { const created = await create(input); return { ...created, id: `ses_explore_${++nextID}` } }
  ;(h.ctx.session as any).context = async () => [{ type: 'assistant', content: [{ type: 'text', text: 'Found report.ts' }] }]
  ;(h.ctx.session as any).wait = async () => {}
  const baseGet = h.ctx.session.get
  ;(h.ctx.session as any).get = async (input: any) => ({ ...await baseGet(input), outcome: 'succeeded' })

  await h.command().execute({ sessionID: 'ses_parent_01', prompt: { text: 'Audit deep links' } })
  const before = (await h.store.list())[0]
  await h.tools.get('relay_explore').execute({ question: 'Where are reports generated?' }, { sessionID: 'ses_parent_01', signal: new AbortController().signal })
  const after = await h.store.get(before.id)
  assert.equal(after.revision, before.revision)
  assert.equal(after.planRevision, before.planRevision)
  assert.deepEqual(after.explorerSessions, ['ses_explore_1'])

  await h.store.createRun({ recordID: after.id, taskID: 't1', stage: 'build', role: 'builder', model: { providerID: 'test', id: 'build' }, sessionID: 'ses_worker_01', attempt: 1, status: 'reported', startedAt: after.createdAt })
  const auditPrompt = await h.sendPrompt('/relay-audit', 'ses_parent_01')
  assert.ok(auditPrompt.includes('planner: ses_parent_01 (opencode://session/ses_parent_01)'))
  assert.ok(auditPrompt.includes('explorer: ses_explore_1 (opencode://session/ses_explore_1)'))
  assert.ok(auditPrompt.includes('builder: ses_worker_01 (opencode://session/ses_worker_01)'))
  assert.match(auditPrompt, /does not unarchive archived sessions/i)
  await h.dispose()
})
