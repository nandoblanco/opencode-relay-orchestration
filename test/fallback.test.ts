import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFallback } from '../src/fallback.ts'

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
