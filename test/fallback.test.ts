import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFallback, recoveryModel, sameModel } from '../src/fallback.ts'

test('recovery reads the latest selected parent model and permits Neon as a replacement', async () => {
  const switches: any[] = []
  const selected = { providerID: 'other', id: 'gemini-4-neon', variant: 'high' }
  const ctx: any = { session: { get: async ({ sessionID }: any) => sessionID === 'parent' ? { model: selected } : { outcome: 'failed' }, switchModel: async (input: any) => { switches.push(input) } } }
  const fallback = createFallback(ctx)
  fallback.track('child', { providerID: 'test', id: 'glm-5.3-flash' }, { providerID: 'other', id: 'starting' }, 'parent')
  assert.equal(await fallback.recover('child'), true)
  assert.deepEqual(switches, [{ sessionID: 'child', model: selected }])
  assert.equal(await fallback.recover('child'), false)
  assert.equal(switches.length, 1)
})

for (const id of ['gemini-4-neon', 'glm-5.3-flash']) test(`failed ${id} execution switches once to the exact starting model`, async () => {
  const switches: any[] = []
  const ctx: any = { session: { get: async () => ({ outcome: 'failed' }), switchModel: async (input: any) => { switches.push(input) } } }
  const fallback = createFallback(ctx)
  const original = { providerID: 'test', id, variant: 'high' }
  const starting = { providerID: 'other', id: 'starting', variant: 'medium' }
  fallback.track('child', original, starting)
  assert.equal(await fallback.recover('child'), true)
  assert.deepEqual(switches, [{ sessionID: 'child', model: starting }])
  assert.equal(await fallback.recover('child'), false)
  assert.equal(switches.length, 1)
})

test('success, interruption and same-model fallback never switch', async () => {
  for (const outcome of ['succeeded', 'interrupted']) {
    let switches = 0
    const ctx: any = { session: { get: async () => ({ outcome }), switchModel: async () => { switches++ } } }
    const fallback = createFallback(ctx)
    const neon = { providerID: 'test', id: 'gemini-4-neon' }
    fallback.track('child', outcome === 'failed' ? { ...neon, id: 'other' } : neon, { ...neon, id: 'starting' })
    assert.equal(await fallback.recover('child'), false)
    fallback.track('same', neon, neon)
    assert.equal(await fallback.recover('same'), false)
    assert.equal(switches, 0)
  }
  let switches = 0
  const ctx: any = { session: { get: async () => ({ outcome: 'failed' }), switchModel: async () => { switches++ } } }
  const fallback = createFallback(ctx)
  const model = { providerID: 'test', id: 'glm-5.3-flash' }
  fallback.track('same', model, model)
  assert.equal(await fallback.recover('same'), false)
  assert.equal(switches, 0)
})

test('current parent selection wins even when it matches the routed planner', async () => {
  const switches: any[] = []
  const planner = { providerID: 'test', id: 'planner' }
  const starting = { providerID: 'other', id: 'starting', variant: 'medium' }
  const ctx: any = { session: { get: async ({ sessionID }: any) => sessionID === 'parent' ? { model: planner } : { outcome: 'failed' }, switchModel: async (input: any) => { switches.push(input) } } }
  const fallback = createFallback(ctx)
  fallback.track('child', { providerID: 'test', id: 'explorer' }, starting, 'parent')
  assert.equal(await fallback.recover('child'), true)
  assert.deepEqual(switches[0].model, planner)
})

test('failed fallback switch or capability validation is never retried', async () => {
  for (const valid of [false, true]) {
    let switches = 0
    const ctx: any = { session: { get: async () => ({ outcome: 'failed' }), switchModel: async () => { switches++; throw Error('unavailable') } } }
    const fallback = createFallback(ctx)
    fallback.track('child', { providerID: 'test', id: 'gemini-4-neon' }, { providerID: 'other', id: 'starting' })
    if (valid) await assert.rejects(fallback.recover('child', false, async () => valid), /unavailable/)
    else assert.equal(await fallback.recover('child', false, async () => valid), false)
    assert.equal(await fallback.recover('child'), false)
    assert.equal(switches, valid ? 1 : 0)
  }
})

test('forget during validation and explicit interruption prevent fallback', async () => {
  let switches = 0
  const ctx: any = { session: { get: async () => ({ outcome: 'failed' }), switchModel: async () => { switches++ } } }
  const fallback = createFallback(ctx)
  const neon = { providerID: 'test', id: 'gemini-4-neon' }
  const starting = { providerID: 'other', id: 'starting' }
  fallback.track('child', neon, starting)
  assert.equal(await fallback.recover('child', false, async () => { fallback.forget('child'); return true }), false)
  fallback.track('child', neon, starting)
  assert.equal(await fallback.recover('child', new Error('User cancelled execution')), false)
  ctx.session.get = async () => ({ outcome: 'interrupted' })
  assert.equal(await fallback.recover('child', true), false)
  assert.equal(switches, 0)
})

test('content-policy refusal, permission denial, and sibling cancellation never trigger model replacement', async () => {
  const mod = await import('../src/fallback.ts') as Record<string, any>
  assert.equal(typeof mod.isContentPolicy, 'function')
  assert.equal(mod.isContentPolicy({ type: 'provider.content-filter', message: 'Provider blocked the response' }), true)
  assert.equal(mod.isContentPolicy({ error: { type: 'provider.content-filter', message: 'sensitive_words_detected' } }), true)
  for (const nonPolicy of [
    { type: 'provider.rate-limit', status: 429, message: 'rate limited' },
    { type: 'provider.internal', status: 500, message: 'server error' },
    { type: 'provider.invalid-request', status: 400, message: 'bad request' },
    { type: 'refusal', message: 'refused' },
    { type: 'aborted', message: 'Step interrupted' },
    { type: 'permission.rejected', message: 'Permission denied' },
    { _tag: 'Permission.DeclinedError' },
    new Error('User interrupted'),
  ]) assert.equal(mod.isContentPolicy(nonPolicy), false)

  assert.equal(typeof mod.isPermissionDenial, 'function')
  for (const denied of [
    { _tag: 'Permission.DeclinedError' },
    { _tag: 'Permission.BlockedError', message: 'Permission denied: edit' },
    { _tag: 'Permission.CorrectedError', feedback: 'Use another path' },
    { type: 'permission.rejected', message: 'Permission denied: edit' },
    { error: { type: 'permission.rejected', message: 'Permission denied' } },
  ]) assert.equal(mod.isPermissionDenial(denied), true)

  for (const cancelled of [
    { type: 'aborted', message: 'Tool execution interrupted' },
    { type: 'aborted', message: 'Step interrupted' },
    { _tag: 'QuestionTool.CancelledError', message: 'Cancelled' },
  ]) assert.equal(mod.isInterruption(cancelled), true)

  const original = { providerID: 'test', id: 'primary' }
  const starting = { providerID: 'other', id: 'starting' }

  // Direct non-outage failures must not switch or consume fallback.
  for (const failure of [
    { type: 'provider.content-filter', message: 'Provider blocked the response' },
    { _tag: 'Permission.DeclinedError' },
    { type: 'permission.rejected', message: 'Permission denied' },
    { type: 'aborted', message: 'Tool execution interrupted' },
  ]) {
    let switches = 0
    const ctx: any = { session: { get: async () => ({ outcome: 'failed' }), switchModel: async () => { switches++ } } }
    const fallback = createFallback(ctx)
    fallback.track('child', original, starting)
    assert.equal(await fallback.recover('child', failure), false)
    assert.equal(switches, 0)
  }

  // Session context carrying idle/assistant policy refusal or permission rejection blocks recovery.
  for (const messages of [
    [{ type: 'user', text: 'go' }, { type: 'assistant', error: { type: 'provider.content-filter', message: 'blocked' }, content: [] }, { type: 'idle', outcome: 'failed', error: { type: 'provider.content-filter', message: 'blocked' } }],
    [{ type: 'user', text: 'go' }, { type: 'assistant', error: { type: 'permission.rejected', message: 'denied' }, content: [] }],
    [{ type: 'user', text: 'go' }, { type: 'assistant', content: [{ type: 'tool', state: { status: 'error', error: { type: 'aborted', message: 'Tool execution interrupted' } } }] }],
  ]) {
    let switches = 0
    const ctx: any = { session: { get: async () => ({ outcome: 'failed' }), context: async () => messages, switchModel: async () => { switches++ } } }
    const fallback = createFallback(ctx)
    fallback.track('child', original, starting)
    assert.equal(await fallback.recover('child'), false)
    assert.equal(switches, 0)
  }

  // Transient outage control: prior turn policy error does not block a later turn's 500 or incomplete-stream recovery.
  for (const transient of [
    { type: 'provider.internal', status: 500, message: 'Internal server error' },
    { type: 'provider.invalid-output', message: 'The provider response ended with an unknown finish reason.' },
  ]) {
    const switches: any[] = []
    const ctx: any = {
      session: {
        get: async () => ({ outcome: 'failed' }),
        context: async () => [
          { type: 'user', text: 'first' },
          { type: 'idle', outcome: 'failed', error: { type: 'provider.content-filter', message: 'old refusal' } },
          { type: 'user', text: 'rephrased' },
          { type: 'idle', outcome: 'failed', error: transient },
        ],
        switchModel: async (input: any) => { switches.push(input) },
      },
    }
    const fallback = createFallback(ctx)
    fallback.track('child', original, starting)
    assert.equal(await fallback.recover('child'), true)
    assert.deepEqual(switches, [{ sessionID: 'child', model: starting }])
  }
})
test('sameModel and recoveryModel treat omitted variant and default variant as the same model', async () => {
  const failed = { providerID: 'test', id: 'planner' }
  const starting = { providerID: 'test', id: 'fallback' }
  assert.equal(sameModel(failed, { providerID: 'test', id: 'planner', variant: 'default' }), true)
  assert.equal(sameModel(failed, { providerID: 'test', id: 'planner', variant: 'high' }), false)
  const ctx: any = {
    session: {
      get: async () => ({ model: { providerID: 'test', id: 'planner', variant: 'default' } }),
    },
  }
  assert.deepEqual(await recoveryModel(ctx, 'parent', failed, starting), starting)
})
