import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFallback } from '../src/fallback.ts'

test('failed Neon execution switches once to the exact starting model, never retries Neon', async () => {
  const switches: any[] = []
  const ctx: any = { session: { get: async () => ({ outcome: 'failed' }), switchModel: async (input: any) => { switches.push(input) } } }
  const fallback = createFallback(ctx)
  const original = { providerID: 'test', id: 'gemini-4-neon', variant: 'high' }
  const starting = { providerID: 'other', id: 'starting', variant: 'medium' }
  fallback.track('child', original, starting)
  assert.equal(await fallback.recover('child'), true)
  assert.deepEqual(switches, [{ sessionID: 'child', model: starting }])
  assert.equal(await fallback.recover('child'), false)
  assert.equal(switches.length, 1)
})

test('success, interruption, non-Neon and same-model fallback never switch', async () => {
  for (const outcome of ['succeeded', 'interrupted', 'failed']) {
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
